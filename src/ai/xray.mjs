// Incremental, spoiler-free X-Ray entity extraction (people, places, terms).
//
// Each completed chapter's cumulative entity snapshot is stored inside
// DATA_DIR/ai/<itemId>/chapters/<n>.json under the `xray` field and shared
// across all users. At reader position P:
//   - starts from the last completed chapter's cached snapshot;
//   - merges an in-memory delta from the current partial chapter (strictly <= P);
//   - counts exact mentions strictly in sentences 0..P;
//   - translates descriptions into the caller's UI language if needed.

import { HttpError } from "../http-error.mjs"
import { resolvePosition, sliceUpTo } from "./book-text.mjs"
import { readChapterRecord, updateChapterRecord } from "./chapters.mjs"
import { complete } from "./provider.mjs"
import { resolveOutputLanguage } from "./recap.mjs"
import { getAiSettings } from "./settings.mjs"
import { checkBudget, recordUsage } from "./usage.mjs"

const XRAY_VERSION = 1
const CATEGORIES = ["people", "places", "terms"]
const MIN_CHAPTER_WORDS = 25
const MIN_PARTIAL_WORDS = 50
const MAX_CHUNK_WORDS = 9000
const MEMORY_CACHE_LIMIT = 50

const inFlightChapterXray = new Map() // `${itemId}:${fp}:${chapterIndex}` => Promise<XrayRecord>
const prepJobs = new Map() // `${itemId}:${fp}:${completedCount}` => PrepState
const partialCache = new Map() // cacheKey => EntitiesMap
const responseCache = new Map() // cacheKey => ReadyResponse

/** Clear in-memory caches (for tests). */
export function clearXrayCaches() {
  inFlightChapterXray.clear()
  prepJobs.clear()
  partialCache.clear()
  responseCache.clear()
}

export function emptyEntities() {
  return { people: [], places: [], terms: [] }
}

function cloneEntities(entities) {
  return {
    people: (entities?.people ?? []).map((e) => ({ ...e, aliases: [...(e.aliases ?? [])] })),
    places: (entities?.places ?? []).map((e) => ({ ...e, aliases: [...(e.aliases ?? [])] })),
    terms: (entities?.terms ?? []).map((e) => ({ ...e, aliases: [...(e.aliases ?? [])] })),
  }
}

function rememberLru(map, key, value) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > MEMORY_CACHE_LIMIT) {
    map.delete(map.keys().next().value)
  }
}

function normalizeName(s) {
  return String(s ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
}

function slugify(s) {
  return normalizeName(s)
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "entry"
}

function languageDisplayName(code) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code
  } catch {
    return code
  }
}

/**
 * Parses a JSON entity delta `{ people, places, terms }` returned by an LLM,
 * stripping optional markdown fences. Returns `null` if the output is not a
 * valid JSON object (so transient/malformed responses are never cached).
 */
export function parseXrayDelta(rawText) {
  const trimmed = String(rawText ?? "").trim()
  if (!trimmed) return null

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fence ? fence[1].trim() : trimmed

  const tries = [candidate]
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start !== -1 && end > start) tries.push(candidate.slice(start, end + 1))

  for (const t of tries) {
    try {
      const obj = JSON.parse(t)
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const out = emptyEntities()
        for (const cat of CATEGORIES) {
          const list = Array.isArray(obj[cat]) ? obj[cat] : []
          for (const item of list) {
            if (!item || typeof item.name !== "string" || !item.name.trim()) continue
            const name = item.name.trim()
            const aliases = Array.isArray(item.aliases)
              ? item.aliases.map((a) => String(a ?? "").trim()).filter((a) => a && normalizeName(a) !== normalizeName(name))
              : []
            const description = typeof item.description === "string" ? item.description.trim() : ""
            if (!description) continue
            out[cat].push({ name, aliases, description })
          }
        }
        return out
      }
    } catch {
      // keep trying
    }
  }
  return null
}

/**
 * Merges a chapter's entity delta onto the previous cumulative snapshot without
 * mutating `prev`. Preserves the earliest `firstChapterIndex`/`firstChapterTitle`.
 */
export function mergeEntityDelta(prev, delta, { chapterIndex, chapterTitle }) {
  const next = cloneEntities(prev)

  for (const cat of CATEGORIES) {
    const existingList = next[cat]
    for (const incoming of delta?.[cat] ?? []) {
      const incKeys = new Set([normalizeName(incoming.name), ...(incoming.aliases ?? []).map(normalizeName)].filter(Boolean))
      const match = existingList.find((e) => {
        if (incKeys.has(normalizeName(e.name))) return true
        return (e.aliases ?? []).some((a) => incKeys.has(normalizeName(a)))
      })

      if (match) {
        // Merge aliases (including incoming.name if it differs from canonical name)
        const aliasMap = new Map()
        for (const a of [...(match.aliases ?? []), ...(incoming.aliases ?? []), incoming.name]) {
          const norm = normalizeName(a)
          if (norm && norm !== normalizeName(match.name) && !aliasMap.has(norm)) {
            aliasMap.set(norm, a.trim())
          }
        }
        match.aliases = [...aliasMap.values()]
        if (incoming.description) match.description = incoming.description
      } else {
        const baseId = `${cat}:${slugify(incoming.name)}`
        let id = baseId
        let n = 2
        while (existingList.some((e) => e.id === id)) id = `${baseId}-${n++}`
        existingList.push({
          id,
          name: incoming.name,
          aliases: [...new Set((incoming.aliases ?? []).filter((a) => normalizeName(a) !== normalizeName(incoming.name)))],
          description: incoming.description,
          firstChapterIndex: chapterIndex,
          firstChapterTitle: chapterTitle,
        })
      }
    }
  }

  return next
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Counts exact case-insensitive word-boundary mentions of `entity` (name +
 * aliases) across sentences strictly up to the reader's position.
 */
export function countEntityMentions(textSoFar, entity) {
  const terms = [entity.name, ...(entity.aliases ?? [])]
    .map((t) => String(t ?? "").trim())
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length)
  if (!terms.length || !textSoFar) return 0

  const pattern = terms.map(escapeRegExp).join("|")
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, "giu")
  let count = 0
  while (re.exec(textSoFar) !== null) count++
  return count
}

function attachMentionsAndSort(entities, sentencesUpToPos) {
  const fullText = sentencesUpToPos.map((s) => s.text).join("\n")
  const out = emptyEntities()
  for (const cat of CATEGORIES) {
    out[cat] = (entities?.[cat] ?? [])
      .map((e) => ({
        id: e.id,
        name: e.name,
        aliases: [...(e.aliases ?? [])],
        description: e.description,
        mentions: countEntityMentions(fullText, e),
        firstChapterIndex: e.firstChapterIndex,
        firstChapterTitle: e.firstChapterTitle,
      }))
      .sort((a, b) => b.mentions - a.mentions || a.firstChapterIndex - b.firstChapterIndex || a.name.localeCompare(b.name))
  }
  return out
}

function compactKnownForPrompt(entities) {
  const compact = {}
  for (const cat of CATEGORIES) {
    compact[cat] = (entities?.[cat] ?? []).map((e) => ({
      name: e.name,
      ...(e.aliases?.length ? { aliases: e.aliases } : {}),
      description: e.description,
    }))
  }
  return JSON.stringify(compact)
}

function splitIntoWordChunks(sentences, maxWords) {
  const chunks = []
  let current = []
  let words = 0
  for (const s of sentences) {
    if (current.length > 0 && words + s.wordCount > maxWords) {
      chunks.push(current.join(" "))
      current = []
      words = 0
    }
    current.push(s.text)
    words += s.wordCount
  }
  if (current.length > 0) chunks.push(current.join(" "))
  return chunks
}

async function extractDeltaFromText({ bookTitle, sectionTitle, text, priorEntities, langName, user, signal }, deps) {
  const completeFn = deps.complete ?? complete
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const checkBudgetFn = deps.checkBudget ?? checkBudget

  const system =
    "You maintain a strictly spoiler-free X-Ray glossary (people, places, terms) for a book. " +
    "Rely ONLY on the provided excerpt and the existing glossary from earlier chapters—NEVER use outside knowledge of later events in the book. " +
    `Write descriptions in ${langName} (1-2 concise factual sentences each, accurate as of this excerpt only). ` +
    "Return ONLY a JSON object with keys \"people\", \"places\", \"terms\". Each value is an array of objects: " +
    "{\"name\": \"...\", \"aliases\": [\"...\"], \"description\": \"...\"}. " +
    "Include ONLY entities that are newly introduced in this excerpt OR existing entities whose role/status meaningfully changed in this excerpt. " +
    "Focus on notable characters, named locations, and important world-specific terms or concepts; skip trivial background mentions. " +
    "Return empty arrays if nothing notable appears."

  const userMsg = [
    `Book: ${bookTitle}`,
    `Section: ${sectionTitle}`,
    `Known entities before this section:\n${compactKnownForPrompt(priorEntities)}`,
    `\nExcerpt:\n${text}`,
  ].join("\n")

  if (user) checkBudgetFn(user)
  const res = await completeFn({
    system,
    messages: [{ role: "user", content: userMsg }],
    maxTokens: 900,
    temperature: 0.2,
    json: true,
    signal,
  })

  await recordUsageFn({
    user,
    feature: "xray",
    inputTokens: res.usage?.inputTokens ?? 0,
    outputTokens: res.usage?.outputTokens ?? 0,
  })

  const delta = parseXrayDelta(res.text)
  if (!delta) {
    throw new HttpError(502, `AI provider returned invalid X-Ray JSON for "${sectionTitle}"`)
  }
  return { delta, model: res.model }
}

/** Reads a cached X-Ray snapshot for chapter `chapterIndex`, or null if missing. */
export async function readCachedChapterXray(itemId, chapterIndex, fingerprint) {
  const rec = await readChapterRecord(itemId, chapterIndex, fingerprint)
  if (rec?.xray?.version === XRAY_VERSION && rec.xray.entities) {
    return rec.xray
  }
  return null
}

/**
 * Ensures cached cumulative X-Ray snapshots exist for every chapter in `chapters`
 * (in ascending order, since each chapter builds incrementally on the previous one).
 */
export async function ensureChapterXrays(
  { itemId, bookTitle, bookIndex, chapters, user, signal, onProgress },
  deps = {},
) {
  const snapshotLang = bookIndex.language || "en"
  const langName = languageDisplayName(snapshotLang)
  let currentEntities = emptyEntities()
  const total = chapters.length
  let done = 0

  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i]
    signal?.throwIfAborted()
    onProgress?.({ done, total, chapterTitle: chapter.title })

    const cached = await readCachedChapterXray(itemId, chapter.index, bookIndex.fingerprint)
    if (cached) {
      currentEntities = cached.entities
      done++
      onProgress?.({ done, total, chapterTitle: chapters[i + 1]?.title || chapter.title })
      continue
    }

    const key = `${itemId}:${bookIndex.fingerprint}:${chapter.index}`
    let xrayRec
    if (inFlightChapterXray.has(key)) {
      xrayRec = await inFlightChapterXray.get(key)
    } else {
      const priorSnapshot = currentEntities
      const task = (async () => {
        const recheck = await readCachedChapterXray(itemId, chapter.index, bookIndex.fingerprint)
        if (recheck) return recheck

        if (chapter.wordCount < MIN_CHAPTER_WORDS) {
          const rec = {
            version: XRAY_VERSION,
            language: snapshotLang,
            model: null,
            skipped: true,
            generatedAt: new Date().toISOString(),
            entities: cloneEntities(priorSnapshot),
          }
          await updateChapterRecord(itemId, chapter.index, bookIndex.fingerprint, { title: chapter.title, wordCount: chapter.wordCount, xray: rec })
          return rec
        }

        const chapterSentences = bookIndex.sentences.slice(chapter.startSentence, chapter.endSentence + 1)
        const chunks = splitIntoWordChunks(chapterSentences, MAX_CHUNK_WORDS)
        let running = cloneEntities(priorSnapshot)
        let modelUsed = null

        for (let c = 0; c < chunks.length; c++) {
          const sectionTitle = chunks.length > 1 ? `${chapter.title} (part ${c + 1} of ${chunks.length})` : chapter.title
          const { delta, model } = await extractDeltaFromText(
            { bookTitle, sectionTitle, text: chunks[c], priorEntities: running, langName, user, signal },
            deps,
          )
          running = mergeEntityDelta(running, delta, { chapterIndex: chapter.index, chapterTitle: chapter.title })
          modelUsed = model || modelUsed
        }

        const rec = {
          version: XRAY_VERSION,
          language: snapshotLang,
          model: modelUsed,
          skipped: false,
          generatedAt: new Date().toISOString(),
          entities: running,
        }
        await updateChapterRecord(itemId, chapter.index, bookIndex.fingerprint, { title: chapter.title, wordCount: chapter.wordCount, xray: rec })
        return rec
      })()

      inFlightChapterXray.set(key, task)
      try {
        xrayRec = await task
      } finally {
        inFlightChapterXray.delete(key)
      }
    }

    currentEntities = xrayRec.entities
    done++
    onProgress?.({ done, total, chapterTitle: chapters[i + 1]?.title || chapter.title })
  }

  return { entities: currentEntities, snapshotLang }
}

async function inspectXrayCache(itemId, bookIndex, chapters) {
  let cachedCount = 0
  let lastCached = null
  let firstMissing = null
  for (const ch of chapters) {
    const rec = await readCachedChapterXray(itemId, ch.index, bookIndex.fingerprint)
    if (rec && !firstMissing) {
      cachedCount++
      lastCached = rec
    } else if (!firstMissing) {
      firstMissing = ch
    }
  }
  return { cachedCount, lastCached, firstMissing }
}

function startOrGetPrepJob({ itemId, bookTitle, bookIndex, completedChapters, user }, deps) {
  const key = `${itemId}:${bookIndex.fingerprint}:${completedChapters.length}`
  const existing = prepJobs.get(key)
  if (existing) {
    if (existing.error) {
      prepJobs.delete(key)
      throw existing.error
    }
    return existing
  }

  const state = {
    done: 0,
    total: completedChapters.length,
    currentChapterTitle: completedChapters[0]?.title || "",
    error: null,
  }

  state.promise = ensureChapterXrays(
    {
      itemId,
      bookTitle,
      bookIndex,
      chapters: completedChapters,
      user,
      onProgress: ({ done, total, chapterTitle }) => {
        state.done = done
        state.total = total
        state.currentChapterTitle = chapterTitle
      },
    },
    deps,
  )
    .then(() => {
      prepJobs.delete(key)
    })
    .catch((err) => {
      state.error = err
      const t = setTimeout(() => {
        if (prepJobs.get(key) === state) prepJobs.delete(key)
      }, 30_000)
      t.unref?.()
    })

  prepJobs.set(key, state)
  return state
}

async function translateEntityDescriptions(entities, targetLangCode, { user, signal }, deps) {
  const all = [...entities.people, ...entities.places, ...entities.terms]
  if (all.length === 0) return entities

  const completeFn = deps.complete ?? complete
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const checkBudgetFn = deps.checkBudget ?? checkBudget
  const langName = languageDisplayName(targetLangCode)

  const inputMap = {}
  for (const e of all) inputMap[e.id] = e.description

  if (user) checkBudgetFn(user)
  const res = await completeFn({
    system:
      `Translate the values of this JSON object into ${langName}. ` +
      "Keep the exact same JSON keys and preserve character/place names as written. Return ONLY a valid JSON object.",
    messages: [{ role: "user", content: JSON.stringify(inputMap) }],
    maxTokens: Math.min(2000, Math.max(400, all.length * 60)),
    temperature: 0.1,
    json: true,
    signal,
  })

  await recordUsageFn({
    user,
    feature: "xray",
    inputTokens: res.usage?.inputTokens ?? 0,
    outputTokens: res.usage?.outputTokens ?? 0,
  })

  let translated = null
  try {
    const raw = String(res.text ?? "").trim()
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
    const candidate = fence ? fence[1].trim() : raw
    const s = candidate.indexOf("{")
    const e = candidate.lastIndexOf("}")
    translated = JSON.parse(s !== -1 && e > s ? candidate.slice(s, e + 1) : candidate)
  } catch {
    return { entities, translatedOk: false }
  }

  const out = cloneEntities(entities)
  for (const cat of CATEGORIES) {
    for (const item of out[cat]) {
      if (typeof translated?.[item.id] === "string" && translated[item.id].trim()) {
        item.description = translated[item.id].trim()
      }
    }
  }
  return { entities: out, translatedOk: true }
}

/**
 * Builds the spoiler-free X-Ray glossary up to `posInput`.
 *
 * - `cachedOnly: true` returns already-cached entities with 0 LLM calls (for
 *   reader long-press lookup).
 * - `prepare: "async"` returns `{ status: "preparing", done, total, currentChapterTitle }`
 *   while completed chapters are extracted on first use.
 */
export async function generateXray(
  { book, bookIndex, posInput, language = "en", prepare = "sync", cachedOnly = false, user, signal },
  deps = {},
) {
  if (!bookIndex) {
    throw new HttpError(422, "This book has no EPUB for X-Ray", "no-epub")
  }

  const settings = deps.settings ?? getAiSettings()
  const langCode = resolveOutputLanguage(language)
  const position = resolvePosition(bookIndex, posInput)
  const slice = sliceUpTo(bookIndex, position.sentenceIndex)
  const completedChapters = slice.completedChapters
  const sentencesUpToPos = bookIndex.sentences.slice(0, position.sentenceIndex + 1)

  const bucket = Math.floor(position.sentenceIndex / 10)
  const respKey = [
    book.itemId,
    bookIndex.fingerprint,
    settings.provider || "",
    settings.model || "",
    position.chapterIndex,
    bucket,
    langCode,
  ].join("|")

  if (responseCache.has(respKey)) {
    return responseCache.get(respKey)
  }

  const { cachedCount, lastCached, firstMissing } = await inspectXrayCache(book.itemId, bookIndex, completedChapters)

  if (cachedOnly) {
    if (!lastCached && completedChapters.length > 0) {
      return {
        status: "uncached",
        spoilerSafe: true,
        language: bookIndex.language || "en",
        position,
        ...emptyEntities(),
        cachedChapters: cachedCount,
        totalChapters: bookIndex.chapters.length,
      }
    }
    const base = lastCached?.entities ?? emptyEntities()
    const partialKey = [book.itemId, bookIndex.fingerprint, settings.provider || "", settings.model || "", position.chapterIndex, bucket].join("|")
    const merged = partialCache.get(partialKey) ?? base
    const ranked = attachMentionsAndSort(merged, sentencesUpToPos)
    return {
      status: lastCached || partialCache.has(partialKey) ? "ready" : "uncached",
      spoilerSafe: true,
      language: lastCached?.language || bookIndex.language || "en",
      position,
      ...ranked,
      cachedChapters: cachedCount,
      totalChapters: bookIndex.chapters.length,
    }
  }

  // If completed chapters still need extraction and caller wants async progress
  if (firstMissing && prepare === "async") {
    const job = startOrGetPrepJob(
      { itemId: book.itemId, bookTitle: book.title, bookIndex, completedChapters, user },
      deps,
    )
    const done = Math.max(cachedCount, job.done)
    return {
      status: "preparing",
      done,
      total: completedChapters.length,
      currentChapterTitle: job.currentChapterTitle || firstMissing.title,
      position,
    }
  }

  let baseEntities = emptyEntities()
  let snapshotLang = bookIndex.language || "en"
  if (completedChapters.length > 0) {
    if (!firstMissing && lastCached) {
      baseEntities = lastCached.entities
      snapshotLang = lastCached.language || snapshotLang
    } else {
      const built = await ensureChapterXrays(
        { itemId: book.itemId, bookTitle: book.title, bookIndex, chapters: completedChapters, user, signal },
        deps,
      )
      baseEntities = built.entities
      snapshotLang = built.snapshotLang
    }
  }

  // Merge the current partial chapter (strictly <= sentenceIndex), cached in memory
  let mergedEntities = cloneEntities(baseEntities)
  const partialWords = slice.currentChapterText.split(/\s+/).filter(Boolean).length
  if (partialWords >= MIN_PARTIAL_WORDS) {
    const partialKey = [
      book.itemId,
      bookIndex.fingerprint,
      settings.provider || "",
      settings.model || "",
      position.chapterIndex,
      bucket,
    ].join("|")

    if (partialCache.has(partialKey)) {
      mergedEntities = cloneEntities(partialCache.get(partialKey))
    } else {
      const currentChapter = bookIndex.chapters[position.chapterIndex]
      const { delta } = await extractDeltaFromText(
        {
          bookTitle: book.title,
          sectionTitle: `${currentChapter.title} (in progress)`,
          text: slice.currentChapterText.slice(0, 45_000),
          priorEntities: mergedEntities,
          langName: languageDisplayName(snapshotLang),
          user,
          signal,
        },
        deps,
      )
      mergedEntities = mergeEntityDelta(mergedEntities, delta, {
        chapterIndex: currentChapter.index,
        chapterTitle: currentChapter.title,
      })
      rememberLru(partialCache, partialKey, mergedEntities)
    }
  }

  // Translate descriptions if user's UI language differs from the cached snapshot language
  let outputEntities = mergedEntities
  let cacheable = true
  if (langCode !== snapshotLang) {
    const tr = await translateEntityDescriptions(mergedEntities, langCode, { user, signal }, deps)
    outputEntities = tr.entities
    cacheable = tr.translatedOk
  }

  const ranked = attachMentionsAndSort(outputEntities, sentencesUpToPos)
  const result = {
    status: "ready",
    spoilerSafe: true,
    language: cacheable ? langCode : snapshotLang,
    position,
    ...ranked,
    cachedChapters: completedChapters.length,
    totalChapters: bookIndex.chapters.length,
  }

  if (cacheable) rememberLru(responseCache, respKey, result)
  return result
}
