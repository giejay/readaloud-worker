// EPUB text extraction and position -> sentence mapping for spoiler-safe AI.
//
// Reads both EPUB 2 and EPUB 3 (and .readaloud.epub with sync.json) directly
// from the ZIP archive using Node built-ins, caches the parsed index under
// DATA_DIR/ai/<itemId>/text-index.json, and resolves positions in priority order:
//   1. sentence=<id> (exact sentence id, bare or href#id)
//   2. cfi=<epubcfi(...)> (exact to the paragraph/element on the page)
//   3. time=<seconds> (mapped through readaloud/sync.json)
//   4. fraction=<0..1> (last resort, with a 1-page safety margin)

import { existsSync } from "node:fs"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { basename, join, posix } from "node:path"
import { inflateRawSync } from "node:zlib"

import { HttpError } from "../http-error.mjs"
import { config } from "../config.mjs"

const INDEX_VERSION = 1
const SYNC_HREF = "readaloud/sync.json"
// ~1 paperback page (~300 words) subtracted from fraction-based positions so
// coarse percentages never leak a spoiler from the next page.
const FRACTION_MARGIN_CHARS = 1800
const MEMORY_CACHE_LIMIT = 10

const memoryCache = new Map() // key => bookIndex
const inFlightLoads = new Map() // key => Promise<bookIndex>
let aiDataDir = join(config.dataDir, "ai")

/** Override cache root (for tests). */
export function setAiDataDir(dir) {
  aiDataDir = dir
  memoryCache.clear()
  inFlightLoads.clear()
}

function assertSafeItemId(itemId) {
  if (typeof itemId !== "string" || !itemId || itemId === "." || itemId === ".." || !/^[A-Za-z0-9._-]+$/.test(itemId)) {
    throw new HttpError(400, "invalid itemId")
  }
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader (handles standard EPUB archives, stored & deflate)
// ---------------------------------------------------------------------------

export function openZip(buf) {
  // Locate End of Central Directory (signature 0x06054b50) within last 64 KB
  const minPos = Math.max(0, buf.length - 65557)
  let eocd = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd === -1) throw new Error("not a valid ZIP/EPUB archive (missing EOCD)")

  const cdEntries = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = new Map()

  let pos = cdOffset
  for (let i = 0; i < cdEntries && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.toString("utf-8", pos + 46, pos + 46 + nameLen)
    entries.set(name, { name, method, compSize, localOffset })
    pos += 46 + nameLen + extraLen + commentLen
  }

  function readBuffer(name) {
    const entry = entries.get(name) ?? entries.get(decodeURIComponentSafe(name))
    if (!entry) return null
    const off = entry.localOffset
    if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error(`corrupt ZIP entry: ${name}`)
    const localNameLen = buf.readUInt16LE(off + 26)
    const localExtraLen = buf.readUInt16LE(off + 28)
    const dataStart = off + 30 + localNameLen + localExtraLen
    const slice = buf.subarray(dataStart, dataStart + entry.compSize)
    if (entry.method === 0) return slice
    if (entry.method === 8) return inflateRawSync(slice)
    throw new Error(`unsupported ZIP compression method ${entry.method} for ${name}`)
  }

  function readText(name) {
    const b = readBuffer(name)
    return b ? b.toString("utf-8") : null
  }

  return { entries, readBuffer, readText }
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

// ---------------------------------------------------------------------------
// Lightweight XML / XHTML helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
}

export function decodeEntities(str) {
  return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === "#") {
      const cp = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
    }
    return NAMED_ENTITIES[code] ?? m
  })
}

function parseAttrs(raw) {
  const attrs = {}
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m
  while ((m = re.exec(raw))) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? "")
  }
  return attrs
}

function cleanText(raw) {
  return decodeEntities(raw).replace(/\s+/g, " ").trim()
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
])
const SKIP_TAGS = new Set(["script", "style", "head", "noscript", "svg", "math"])
const BLOCK_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote",
  "pre", "dt", "dd", "figcaption", "tr", "td", "th", "article", "section", "div",
])

/**
 * Parses an XHTML document's <body> into a lightweight DOM tree so we can:
 *  - extract exact synced <span id="..."> sentences in reading order,
 *  - segment plain EPUB paragraphs into sentences, and
 *  - compute accurate EPUB CFI element paths (/4/2/10...) for every sentence.
 */
function parseBodyTree(xhtml) {
  // Strip comments, processing instructions, doctype, CDATA wrappers
  const stripped = xhtml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")

  const bodyStartMatch = /<body\b[^>]*>/i.exec(stripped)
  const bodyEndIdx = stripped.search(/<\/body\s*>/i)
  const bodyContent = bodyStartMatch
    ? stripped.slice(bodyStartMatch.index + bodyStartMatch[0].length, bodyEndIdx >= 0 ? bodyEndIdx : undefined)
    : stripped

  const root = { tag: "body", attrs: {}, children: [], cfiSteps: [4] }
  const stack = [root]

  const tokenRe = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^<>]*?)?)(\/?)\s*>|([^<]+)/g
  let m
  let skipDepth = 0

  while ((m = tokenRe.exec(bodyContent))) {
    const [, closing, rawTag, rawAttrs, selfClose, text] = m
    if (text !== undefined) {
      if (skipDepth === 0) {
        stack[stack.length - 1].children.push({ text })
      }
      continue
    }

    const tag = rawTag.toLowerCase()
    if (closing) {
      if (SKIP_TAGS.has(tag) && skipDepth > 0) {
        skipDepth--
        continue
      }
      if (skipDepth > 0) continue
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i
          break
        }
      }
      continue
    }

    const isSelfClose = Boolean(selfClose) || VOID_TAGS.has(tag)
    if (skipDepth > 0) {
      if (SKIP_TAGS.has(tag) && !isSelfClose) skipDepth++
      continue
    }

    const parent = stack[stack.length - 1]
    // Count element children of parent (EPUB CFI counts 1-based elements as even numbers: 2, 4, 6...)
    let elemCount = 0
    for (const c of parent.children) if (c.tag) elemCount++

    if (SKIP_TAGS.has(tag)) {
      // Preserve a placeholder child so browser DOM element indices (CFI steps) stay aligned
      parent.children.push({ tag, attrs: {}, children: [], cfiSteps: [...parent.cfiSteps, (elemCount + 1) * 2], skipped: true })
      if (!isSelfClose) skipDepth++
      continue
    }

    const node = {
      tag,
      attrs: parseAttrs(rawAttrs || ""),
      children: [],
      cfiSteps: [...parent.cfiSteps, (elemCount + 1) * 2],
    }
    parent.children.push(node)
    if (!isSelfClose) stack.push(node)
  }

  return root
}

function innerText(node) {
  if (node.skipped) return ""
  if (node.text !== undefined) return decodeEntities(node.text)
  if (node.tag === "br") return " "
  let out = ""
  for (const child of node.children) out += innerText(child)
  return out
}

function hasSyncedDescendant(node, syncIds) {
  if (!syncIds || syncIds.size === 0) return false
  for (const child of node.children) {
    if (!child.tag) continue
    if (child.attrs.id && syncIds.has(child.attrs.id)) return true
    if (hasSyncedDescendant(child, syncIds)) return true
  }
  return false
}

function hasBlockChild(node) {
  return node.children.some((c) => c.tag && BLOCK_TAGS.has(c.tag))
}

function splitSentences(text, language) {
  const cleaned = text.replace(/\s+/g, " ").trim()
  if (!cleaned) return []
  try {
    const seg = new Intl.Segmenter(language || "en", { granularity: "sentence" })
    const out = []
    for (const part of seg.segment(cleaned)) {
      const s = part.segment.trim()
      if (s) out.push(s)
    }
    return out.length > 0 ? out : [cleaned]
  } catch {
    return cleaned.split(/(?<=[.!?])\s+/).filter(Boolean)
  }
}

function countWords(text) {
  const m = text.match(/[\p{L}\p{N}]+/gu)
  return m ? m.length : 0
}

/**
 * Extracts ordered sentences from a spine chapter body.
 * When `syncMap` (id -> { start, end }) is provided for this href, synced span
 * elements keep their exact ids and timings.
 */
function extractChapterSentences(bodyNode, { href, chapterIndex, syncMap, language }) {
  const syncIds = syncMap ? new Set(syncMap.keys()) : null
  const out = []

  function walk(node) {
    if (node.skipped || node.text !== undefined) return

    // Exact read-along sentence element
    if (node.attrs.id && syncIds?.has(node.attrs.id)) {
      const text = cleanText(innerText(node))
      if (text) {
        const timing = syncMap.get(node.attrs.id)
        out.push({
          id: node.attrs.id,
          href,
          chapterIndex,
          text,
          cfiSteps: node.cfiSteps,
          start: timing?.start ?? null,
          end: timing?.end ?? null,
        })
      }
      return
    }

    // If this block contains synced spans or nested block elements, keep descending
    if (hasSyncedDescendant(node, syncIds) || hasBlockChild(node)) {
      // Collect any direct inline text segments that sit between child blocks
      let inlineBuf = ""
      const flushInline = () => {
        const t = cleanText(inlineBuf)
        inlineBuf = ""
        if (!t) return
        for (const s of splitSentences(t, language)) {
          out.push({ id: null, href, chapterIndex, text: s, cfiSteps: node.cfiSteps, start: null, end: null })
        }
      }
      for (const child of node.children) {
        if (child.text !== undefined) {
          inlineBuf += child.text
        } else if (BLOCK_TAGS.has(child.tag) || (child.attrs.id && syncIds?.has(child.attrs.id)) || hasSyncedDescendant(child, syncIds) || hasBlockChild(child)) {
          flushInline()
          walk(child)
        } else {
          inlineBuf += innerText(child)
        }
      }
      flushInline()
      return
    }

    // Leaf block element (no nested blocks, no synced spans): segment into sentences
    if (BLOCK_TAGS.has(node.tag) || node.tag === "body") {
      const text = cleanText(innerText(node))
      if (!text) return
      const parts = splitSentences(text, language)
      for (let i = 0; i < parts.length; i++) {
        out.push({
          id: i === 0 && node.attrs.id ? node.attrs.id : null,
          href,
          chapterIndex,
          text: parts[i],
          cfiSteps: node.cfiSteps,
          start: null,
          end: null,
        })
      }
    }
  }

  walk(bodyNode)
  return out
}

// ---------------------------------------------------------------------------
// EPUB metadata, OPF, TOC & sync.json parsing
// ---------------------------------------------------------------------------

function resolveHref(baseDir, href) {
  const clean = decodeURIComponentSafe(href.split("#")[0])
  if (!baseDir || baseDir === ".") return posix.normalize(clean)
  return posix.normalize(posix.join(baseDir, clean))
}

function parseTocTitles(zip, opfDir, manifest, spineTocId) {
  const titles = new Map() // normalized zip path => title

  // 1. EPUB 3 nav document (properties contains "nav")
  const navItem = Object.values(manifest).find((m) => /\bnav\b/.test(m.properties || ""))
  if (navItem) {
    const navPath = resolveHref(opfDir, navItem.href)
    const navDir = posix.dirname(navPath)
    const navXml = zip.readText(navPath)
    if (navXml) {
      const tocSection = /<nav\b[^>]*epub:type=["'][^"']*\btoc\b[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i.exec(navXml)?.[1] ?? navXml
      const linkRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
      let m
      while ((m = linkRe.exec(tocSection))) {
        const target = resolveHref(navDir, m[1])
        const label = cleanText(m[2].replace(/<[^>]+>/g, ""))
        if (target && label && !titles.has(target)) titles.set(target, label)
      }
    }
  }

  // 2. EPUB 2 NCX fallback
  const ncxItem = (spineTocId && manifest[spineTocId]) || Object.values(manifest).find((m) => m.mediaType === "application/x-dtbncx+xml")
  if (ncxItem) {
    const ncxPath = resolveHref(opfDir, ncxItem.href)
    const ncxDir = posix.dirname(ncxPath)
    const ncxXml = zip.readText(ncxPath)
    if (ncxXml) {
      const pointRe = /<navPoint\b[\s\S]*?<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src=["']([^"']+)["']/gi
      let m
      while ((m = pointRe.exec(ncxXml))) {
        const label = cleanText(m[1].replace(/<[^>]+>/g, ""))
        const target = resolveHref(ncxDir, m[2])
        if (target && label && !titles.has(target)) titles.set(target, label)
      }
    }
  }

  return titles
}

function firstHeadingText(bodyNode) {
  for (const child of bodyNode.children) {
    if (!child.tag) continue
    if (/^h[1-3]$/.test(child.tag)) {
      const t = cleanText(innerText(child))
      if (t) return t
    }
    const nested = firstHeadingText(child)
    if (nested) return nested
  }
  return null
}

/**
 * Parses an EPUB buffer into a structured chapter & sentence index.
 * Pure function on a Buffer so tests can call it directly without touching disk.
 */
export function extractEpubIndex(buf, { fingerprint = "", defaultLanguage = "en" } = {}) {
  const zip = openZip(buf)
  const containerXml = zip.readText("META-INF/container.xml")
  if (!containerXml) throw new Error("EPUB missing META-INF/container.xml")

  const opfPath = /full-path=["']([^"']+)["']/i.exec(containerXml)?.[1]
  if (!opfPath) throw new Error("EPUB container.xml missing rootfile full-path")

  const opfXml = zip.readText(opfPath)
  if (!opfXml) throw new Error(`EPUB missing OPF file at ${opfPath}`)
  const opfDir = posix.dirname(opfPath)

  // Language from dc:language
  const langMatch = /<dc:language\b[^>]*>([^<]+)<\/dc:language>/i.exec(opfXml)
  const language = langMatch ? cleanText(langMatch[1]).split(/[-_]/)[0].toLowerCase() : defaultLanguage

  // Manifest
  const manifest = {}
  const itemRe = /<item\b([^>]+?)\/?>/gi
  let m
  while ((m = itemRe.exec(opfXml))) {
    const attrs = parseAttrs(m[1])
    if (attrs.id && attrs.href) {
      manifest[attrs.id] = {
        id: attrs.id,
        href: attrs.href,
        mediaType: attrs["media-type"] || "",
        properties: attrs.properties || "",
      }
    }
  }

  // Spine
  const spineMatch = /<spine\b([^>]*)>([\s\S]*?)<\/spine>/i.exec(opfXml)
  if (!spineMatch) throw new Error("EPUB OPF missing <spine>")
  const spineAttrs = parseAttrs(spineMatch[1])
  const spineItems = []
  const itemrefRe = /<itemref\b([^>]+?)\/?>/gi
  while ((m = itemrefRe.exec(spineMatch[2]))) {
    const attrs = parseAttrs(m[1])
    if (!attrs.idref || !manifest[attrs.idref]) continue
    const item = manifest[attrs.idref]
    spineItems.push({
      spineIndex: spineItems.length,
      id: item.id,
      href: item.href,
      path: resolveHref(opfDir, item.href),
    })
  }

  // Sync map (if read-along EPUB)
  let sync = null
  const syncItem = Object.values(manifest).find((item) => item.href === SYNC_HREF || item.href.endsWith(`/${SYNC_HREF}`))
  const syncPath = syncItem ? resolveHref(opfDir, syncItem.href) : resolveHref(opfDir, SYNC_HREF)
  const syncRaw = zip.readText(syncPath) ?? zip.readText(SYNC_HREF)
  if (syncRaw) {
    try {
      sync = JSON.parse(syncRaw)
    } catch {
      sync = null
    }
  }

  // Group sync timings by normalized href and raw href
  const syncByHref = new Map()
  if (Array.isArray(sync?.items)) {
    for (const s of sync.items) {
      const norm = resolveHref(opfDir, s.href)
      for (const key of [s.href, norm]) {
        if (!syncByHref.has(key)) syncByHref.set(key, new Map())
        syncByHref.get(key).set(s.id, { start: s.start, end: s.end })
      }
    }
  }

  const tocTitles = parseTocTitles(zip, opfDir, manifest, spineAttrs.toc)

  const chapters = []
  const sentences = []
  let charCursor = 0
  let totalWords = 0

  for (const sp of spineItems) {
    const xhtml = zip.readText(sp.path)
    if (!xhtml) continue
    const body = parseBodyTree(xhtml)
    const chapterIndex = chapters.length
    const syncMap = syncByHref.get(sp.href) ?? syncByHref.get(sp.path) ?? null
    const rawSentences = extractChapterSentences(body, {
      href: sp.href,
      chapterIndex,
      syncMap,
      language,
    })

    const startSentence = sentences.length
    let chapterWords = 0
    let chapterChars = 0

    for (const s of rawSentences) {
      const wc = countWords(s.text)
      const charStart = charCursor
      const charEnd = charCursor + s.text.length
      charCursor = charEnd + 1 // +1 for inter-sentence space
      chapterWords += wc
      chapterChars += s.text.length
      totalWords += wc
      sentences.push({
        index: sentences.length,
        id: s.id,
        chapterIndex,
        spineIndex: sp.spineIndex,
        href: sp.href,
        text: s.text,
        cfiSteps: s.cfiSteps,
        charStart,
        charEnd,
        wordCount: wc,
        start: s.start,
        end: s.end,
      })
    }

    const title = tocTitles.get(sp.path) || firstHeadingText(body) || `Section ${chapterIndex + 1}`
    chapters.push({
      index: chapterIndex,
      spineIndex: sp.spineIndex,
      href: sp.href,
      title,
      startSentence,
      endSentence: sentences.length - 1,
      sentenceCount: sentences.length - startSentence,
      wordCount: chapterWords,
      charCount: chapterChars,
    })
  }

  return {
    version: INDEX_VERSION,
    fingerprint,
    language,
    hasSync: Boolean(sync?.items?.length),
    totalChars: charCursor,
    totalWords,
    chapters,
    sentences,
  }
}

/** Loads (or builds and caches) a book's text index from disk. */
export async function loadBookIndex(itemId, epubPath, { defaultLanguage = config.defaultLanguage } = {}) {
  assertSafeItemId(itemId)
  const st = await stat(epubPath)
  const fingerprint = `${basename(epubPath)}:${st.size}:${Math.floor(st.mtimeMs)}`
  const cacheKey = `${itemId}:${fingerprint}`

  if (memoryCache.has(cacheKey)) return memoryCache.get(cacheKey)
  if (inFlightLoads.has(cacheKey)) return inFlightLoads.get(cacheKey)

  const task = (async () => {
    const cachePath = join(aiDataDir, itemId, "text-index.json")
    if (existsSync(cachePath)) {
      try {
        const cached = JSON.parse(await readFile(cachePath, "utf-8"))
        if (cached.version === INDEX_VERSION && cached.fingerprint === fingerprint) {
          remember(cacheKey, cached)
          return cached
        }
      } catch {
        // rebuild on corrupt cache
      }
    }

    const buf = await readFile(epubPath)
    const index = extractEpubIndex(buf, { fingerprint, defaultLanguage })

    await mkdir(join(aiDataDir, itemId), { recursive: true })
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(tmp, JSON.stringify(index))
    await rename(tmp, cachePath)

    remember(cacheKey, index)
    return index
  })()

  inFlightLoads.set(cacheKey, task)
  try {
    return await task
  } finally {
    inFlightLoads.delete(cacheKey)
  }
}

function remember(key, value) {
  if (memoryCache.has(key)) memoryCache.delete(key)
  memoryCache.set(key, value)
  if (memoryCache.size > MEMORY_CACHE_LIMIT) {
    memoryCache.delete(memoryCache.keys().next().value)
  }
}

// ---------------------------------------------------------------------------
// Position parsing & resolution (sentence -> cfi -> time -> fraction)
// ---------------------------------------------------------------------------

/**
 * Parses a position descriptor from either a query string ("sentence=s12",
 * "cfi=epubcfi(...)", "time=123.4", "fraction=0.42") or an object
 * `{ sentence?, cfi?, time?, fraction? }`.
 */
export function parsePosition(input) {
  if (!input) return {}
  if (typeof input === "object") {
    return {
      sentence: input.sentence ? String(input.sentence).trim() : undefined,
      cfi: input.cfi ? String(input.cfi).trim() : undefined,
      time: input.time !== undefined && input.time !== null && input.time !== "" ? Number(input.time) : undefined,
      fraction: input.fraction !== undefined && input.fraction !== null && input.fraction !== "" ? Number(input.fraction) : undefined,
    }
  }
  const raw = String(input).trim()
  const eq = raw.indexOf("=")
  if (eq === -1) {
    if (raw.startsWith("epubcfi(")) return { cfi: raw }
    const num = Number(raw)
    if (Number.isFinite(num)) return num >= 0 && num <= 1 ? { fraction: num } : { time: num }
    return { sentence: raw }
  }
  const key = raw.slice(0, eq).trim().toLowerCase()
  const val = raw.slice(eq + 1).trim()
  if (key === "sentence") return { sentence: val }
  if (key === "cfi") return { cfi: val }
  if (key === "time") return { time: Number(val) }
  if (key === "fraction") return { fraction: Number(val) }
  throw new HttpError(400, `unknown position kind "${key}"; use sentence=, cfi=, time= or fraction=`)
}

/**
 * Parses an EPUB CFI such as `epubcfi(/6/14[ch1]!/4/2/10[p5]/1:0)` or a range
 * CFI `epubcfi(/6/14!/4/2,/10/1:0,/12/1:4)` into `{ spineIndex, steps, ids }`.
 */
export function parseEpubCfi(cfi) {
  const m = /^epubcfi\((.+)\)$/.exec(String(cfi ?? "").trim())
  if (!m) return null
  let inner = m[1]
  // Range CFI: combine common parent + start subpath ("parent,start,end")
  const parts = inner.split(",")
  if (parts.length >= 2) inner = parts[0] + parts[1]

  const bang = inner.indexOf("!")
  if (bang === -1) return null
  const spinePart = inner.slice(0, bang)
  const docPart = inner.slice(bang + 1)

  const spineNums = [...spinePart.matchAll(/\/(\d+)/g)].map((x) => parseInt(x[1], 10))
  if (spineNums.length < 2) return null
  // Standard OPF spine path is /6/<2*(spineIndex+1)>
  const spineStep = spineNums[spineNums.length - 1]
  const spineIndex = Math.floor(spineStep / 2) - 1
  if (spineIndex < 0) return null

  const steps = []
  const ids = []
  const stepRe = /\/(\d+)(?:\[([^\]]+)\])?/g
  let sm
  while ((sm = stepRe.exec(docPart))) {
    const n = parseInt(sm[1], 10)
    // Even numbers are element steps; odd numbers are text-node steps
    if (n % 2 === 0) steps.push(n)
    if (sm[2]) ids.push(sm[2])
  }

  return { spineIndex, steps, ids }
}

function compareSteps(a, b) {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return a.length - b.length
}

/**
 * Resolves a position to a sentence index using the priority order from Issue #1:
 *   1. sentence=<id>
 *   2. cfi=<epubcfi(...)>
 *   3. time=<seconds>
 *   4. fraction=<0..1> (with 1-page safety margin)
 */
export function resolvePosition(bookIndex, posInput) {
  const { sentences, chapters, totalChars } = bookIndex
  if (!sentences.length) {
    throw new HttpError(422, "this EPUB contains no readable text")
  }

  const pos = parsePosition(posInput)

  // 1. Sentence ID (exact)
  if (pos.sentence) {
    const [hrefPart, idPart] = pos.sentence.includes("#") ? pos.sentence.split("#") : [null, pos.sentence]
    const match = sentences.find((s) => s.id === idPart && (!hrefPart || s.href === hrefPart))
    if (match) {
      return buildResolved(bookIndex, match.index, "sentence", true)
    }
  }

  // 2. EPUB CFI (exact to paragraph / element on the visible page)
  if (pos.cfi) {
    const parsed = parseEpubCfi(pos.cfi)
    if (parsed) {
      // Check any explicit [id] assertion inside the CFI first
      for (const id of [...parsed.ids].reverse()) {
        const byId = sentences.find((s) => s.spineIndex === parsed.spineIndex && s.id === id)
        if (byId) return buildResolved(bookIndex, byId.index, "cfi", true)
      }

      const chapter = chapters.find((c) => c.spineIndex === parsed.spineIndex)
      if (chapter && chapter.sentenceCount > 0) {
        if (parsed.steps.length === 0) {
          return buildResolved(bookIndex, chapter.startSentence, "cfi", true)
        }
        // First sentence at or after the CFI's element path in this spine section
        for (let i = chapter.startSentence; i <= chapter.endSentence; i++) {
          if (compareSteps(sentences[i].cfiSteps, parsed.steps) >= 0) {
            return buildResolved(bookIndex, i, "cfi", true)
          }
        }
        return buildResolved(bookIndex, chapter.endSentence, "cfi", true)
      }
      // Spine section had no text (e.g. cover/title page): pick last sentence before it
      const prevChapter = [...chapters].reverse().find((c) => c.spineIndex < parsed.spineIndex && c.sentenceCount > 0)
      if (prevChapter) return buildResolved(bookIndex, prevChapter.endSentence, "cfi", true)
      return buildResolved(bookIndex, 0, "cfi", true)
    }
  }

  // 3. Audio playback time (mapped through sync.json)
  if (Number.isFinite(pos.time) && pos.time >= 0) {
    const synced = sentences.filter((s) => typeof s.start === "number")
    if (synced.length > 0) {
      synced.sort((a, b) => a.start - b.start)
      let lo = 0
      let hi = synced.length - 1
      let found = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (synced[mid].start <= pos.time) {
          found = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      const target = found >= 0 ? synced[found].index : synced[0].index
      return buildResolved(bookIndex, target, "time", true)
    }
  }

  // 4. Progress fraction (last resort, with 1-page safety margin)
  if (Number.isFinite(pos.fraction)) {
    const frac = Math.min(1, Math.max(0, pos.fraction))
    // If completely finished (>= 99.9%), include the full book; else subtract 1 page
    const rawTarget = frac * totalChars
    const safeTarget = frac >= 0.999 ? totalChars : Math.max(0, rawTarget - FRACTION_MARGIN_CHARS)
    let lo = 0
    let hi = sentences.length - 1
    let found = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (sentences[mid].charStart <= safeTarget) {
        found = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return buildResolved(bookIndex, found, "fraction", false)
  }

  throw new HttpError(400, "could not resolve position; pass sentence=, cfi=, time= (with sync map) or fraction=")
}

function buildResolved(bookIndex, sentenceIndex, method, exact) {
  const sentence = bookIndex.sentences[sentenceIndex]
  const chapter = bookIndex.chapters[sentence.chapterIndex]
  const progress = bookIndex.totalChars > 0 ? +(sentence.charEnd / bookIndex.totalChars).toFixed(4) : 0
  return {
    sentenceIndex,
    chapterIndex: sentence.chapterIndex,
    chapterTitle: chapter?.title ?? "",
    method,
    exact,
    progress,
    sentence: {
      id: sentence.id,
      href: sentence.href,
      text: sentence.text,
      start: sentence.start,
      end: sentence.end,
    },
  }
}

/**
 * Slices the book strictly up to `sentenceIndex` (inclusive) so downstream AI
 * features (Recap, X-Ray, Ask) can never see text ahead of the reader's position.
 */
export function sliceUpTo(bookIndex, sentenceIndex, { recentWords = 600 } = {}) {
  const clamped = Math.max(0, Math.min(sentenceIndex, bookIndex.sentences.length - 1))
  const current = bookIndex.sentences[clamped]
  const currentChapter = bookIndex.chapters[current.chapterIndex]

  const completedChapters = bookIndex.chapters.filter((c) => c.index < current.chapterIndex && c.sentenceCount > 0)

  const currentChapterSentences = bookIndex.sentences.slice(currentChapter.startSentence, clamped + 1)
  const currentChapterText = currentChapterSentences.map((s) => s.text).join(" ")

  // Collect the last ~recentWords strictly up to clamped
  const recent = []
  let words = 0
  for (let i = clamped; i >= 0 && words < recentWords; i--) {
    const s = bookIndex.sentences[i]
    recent.push(s.text)
    words += s.wordCount
  }
  recent.reverse()

  return {
    sentenceIndex: clamped,
    chapterIndex: current.chapterIndex,
    chapterTitle: currentChapter.title,
    completedChapters,
    currentChapterText,
    recentText: recent.join(" "),
  }
}
