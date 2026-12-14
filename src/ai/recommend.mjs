// "What next?" library recommendation engine.
//
// Builds and caches book cards (+ optional embeddings) in
// DATA_DIR/ai/library-index.json. For each request:
//   1. Filters candidates in code (visible libraries, unread, short < 8h, language).
//   2. Handles pure "Next in a series" deterministically with zero AI calls.
//   3. Ranks candidates by embedding similarity (if configured) or lexical/taste overlap.
//   4. Sends the top ~40 candidates + user taste signals to the LLM to re-rank and
//      write a one-line reason for each pick, accepting ONLY real library itemIds.

import { existsSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { getLibraries, getLibraryItems, getUserProfile, normalizeLanguage } from "../abs.mjs"
import { config } from "../config.mjs"
import { HttpError } from "../http-error.mjs"
import { complete, embed } from "./provider.mjs"
import { resolveOutputLanguage } from "./recap.mjs"
import { getAiSettings, requireAiAccess } from "./settings.mjs"
import { checkBudget, recordUsage } from "./usage.mjs"

const INDEX_VERSION = 1
const USER_VISIBILITY_TTL_MS = 5 * 60_000
const SHORT_MAX_SECONDS = 8 * 3600
const ABANDONED_AGE_MS = 60 * 86_400_000
const TOP_CANDIDATES = 40
const EMBED_BATCH_SIZE = 32

let indexFile = join(config.dataDir, "ai", "library-index.json")
let indexCache = null // { version, items: Record<itemId, BookCard> }
const userVisibleCache = new Map() // `${userId}:${libId}` => { fetchedAt, ids: Set<string> }
let saveLock = Promise.resolve()

/** Override index storage path (for tests). */
export function setLibraryIndexPath(filePath) {
  indexFile = filePath
  indexCache = null
  userVisibleCache.clear()
}

function emptyIndex() {
  return { version: INDEX_VERSION, items: {} }
}

async function loadIndex() {
  if (indexCache) return indexCache
  if (!existsSync(indexFile)) {
    indexCache = emptyIndex()
    return indexCache
  }
  try {
    const parsed = JSON.parse(await readFile(indexFile, "utf-8"))
    if (parsed?.version === INDEX_VERSION && parsed.items && typeof parsed.items === "object") {
      indexCache = {
        version: INDEX_VERSION,
        items: parsed.items,
      }
      return indexCache
    }
  } catch {
    // rebuild on corrupt index
  }
  indexCache = emptyIndex()
  return indexCache
}

async function saveIndex(idx) {
  const target = indexFile
  const payload = JSON.stringify(idx)
  const write = async () => {
    await mkdir(join(target, ".."), { recursive: true })
    const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(tmp, payload)
    await rename(tmp, target)
  }
  const run = saveLock.then(write, write)
  saveLock = run.catch(() => {})
  await run
}

/** Normalizes series entries from an ABS item into [{ name, sequence, seqNum }]. */
export function parseSeriesList(meta) {
  const out = []
  if (Array.isArray(meta?.series) && meta.series.length > 0) {
    for (const s of meta.series) {
      const name = String(s?.name ?? "").trim()
      if (!name) continue
      const sequence = s?.sequence != null ? String(s.sequence).trim() : ""
      const seqNum = parseFloat(sequence)
      out.push({ name, sequence, seqNum: Number.isFinite(seqNum) ? seqNum : null })
    }
  } else if (meta?.seriesName) {
    // Fallback string like "Dune #1, Another Series #2"
    for (const part of String(meta.seriesName).split(",")) {
      const m = /^(.+?)(?:\s*#\s*([0-9.]+))?$/.exec(part.trim())
      if (!m || !m[1].trim()) continue
      const sequence = m[2] ?? ""
      const seqNum = parseFloat(sequence)
      out.push({ name: m[1].trim(), sequence, seqNum: Number.isFinite(seqNum) ? seqNum : null })
    }
  }
  return out
}

function stripHtml(text) {
  return String(text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Converts a raw Audiobookshelf book libraryItem into a compact cached book card. */
export function buildBookCard(item) {
  const media = item.media ?? {}
  const meta = media.metadata ?? {}
  const title = String(meta.title ?? item.relPath ?? item.id).trim()
  const author = String(
    meta.authorName ?? (meta.authors ?? []).map((a) => a.name).filter(Boolean).join(", "),
  ).trim()
  const series = parseSeriesList(meta)
  const genres = (meta.genres ?? []).map((g) => String(g).trim()).filter(Boolean)
  const tags = (media.tags ?? []).map((t) => String(t).trim()).filter(Boolean)
  const description = stripHtml(meta.description).slice(0, 800)
  const duration = Math.round(Number(media.duration) || 0)
  const language = normalizeLanguage(meta.language) || ""
  const publishedYear = meta.publishedYear ? String(meta.publishedYear).trim() : ""

  const cardText = [
    `${title}${author ? ` by ${author}` : ""}`,
    series.length ? `Series: ${series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(", ")}` : "",
    genres.length ? `Genres: ${genres.join(", ")}` : "",
    tags.length ? `Tags: ${tags.join(", ")}` : "",
    description,
  ]
    .filter(Boolean)
    .join(". ")

  return {
    itemId: item.id,
    libraryId: item.libraryId ?? "",
    title,
    author,
    series,
    genres,
    tags,
    language,
    duration,
    publishedYear,
    description,
    cardText,
    updatedAt: Number(item.updatedAt) || 0,
    embeddingModel: null,
    embedding: null,
  }
}

/**
 * Refreshes the shared book-card + embedding cache while keeping item visibility
 * strictly scoped to what the calling user's token can see in Audiobookshelf.
 */
export async function syncLibraryIndex({ token, user, libraryId }, deps = {}) {
  const getLibsFn = deps.getLibraries ?? getLibraries
  const getItemsFn = deps.getLibraryItems ?? getLibraryItems
  const embedFn = deps.embed ?? embed
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const settings = deps.settings ?? getAiSettings()

  const idx = await loadIndex()
  const allLibs = await getLibsFn(token)
  const bookLibs = allLibs.filter((l) => l.mediaType === "book" && (!libraryId || l.id === libraryId))
  const userKey = user?.id || token || "anon"

  let dirty = false
  const now = Date.now()
  const visibleIds = new Set()

  for (const lib of bookLibs) {
    const cacheKey = `${userKey}:${lib.id}`
    const cachedVis = userVisibleCache.get(cacheKey)
    if (cachedVis && now - cachedVis.fetchedAt < USER_VISIBILITY_TTL_MS) {
      for (const id of cachedVis.ids) {
        if (idx.items[id]) visibleIds.add(id)
      }
      continue
    }

    const rawItems = await getItemsFn(lib.id, token)
    const seen = new Set()
    for (const raw of rawItems) {
      if (raw.mediaType && raw.mediaType !== "book") continue
      seen.add(raw.id)
      visibleIds.add(raw.id)
      const prev = idx.items[raw.id]
      const updatedAt = Number(raw.updatedAt) || 0
      if (prev && prev.updatedAt === updatedAt && prev.libraryId === lib.id) continue
      const card = buildBookCard({ ...raw, libraryId: raw.libraryId || lib.id })
      // Preserve existing embedding if cardText didn't change
      if (prev && prev.cardText === card.cardText && prev.embedding && prev.embeddingModel) {
        card.embedding = prev.embedding
        card.embeddingModel = prev.embeddingModel
      }
      idx.items[raw.id] = card
      dirty = true
    }

    // Only admins see the full library and may prune deleted items safely
    if (user && ["root", "admin"].includes(user.type)) {
      for (const [id, card] of Object.entries(idx.items)) {
        if (card.libraryId === lib.id && !seen.has(id)) {
          delete idx.items[id]
          dirty = true
        }
      }
    }

    userVisibleCache.set(cacheKey, { fetchedAt: now, ids: seen })
  }

  const cards = [...visibleIds].map((id) => idx.items[id]).filter(Boolean)

  // Compute missing embeddings in batches when an embedding model is configured
  const embModel = settings.embeddingModel
  if (embModel && settings.provider !== "anthropic") {
    const needEmbed = cards.filter((c) => c.embeddingModel !== embModel || !Array.isArray(c.embedding))
    for (let i = 0; i < needEmbed.length; i += EMBED_BATCH_SIZE) {
      const batch = needEmbed.slice(i, i + EMBED_BATCH_SIZE)
      try {
        const res = await embedFn(
          batch.map((c) => c.cardText),
          settings,
        )
        if (res.usage?.inputTokens) {
          await recordUsageFn({ user, feature: "recommend", inputTokens: res.usage.inputTokens, outputTokens: 0 })
        }
        for (let j = 0; j < batch.length; j++) {
          if (Array.isArray(res.embeddings?.[j])) {
            batch[j].embedding = res.embeddings[j]
            batch[j].embeddingModel = embModel
            dirty = true
          }
        }
      } catch (err) {
        // Embeddings are optional; degrade cleanly to lexical/taste ranking
        console.warn("Embedding batch failed, falling back to non-embedding ranking:", err.message)
        break
      }
    }
  }

  if (dirty) await saveIndex(idx)
  return cards
}

/** Builds per-user taste signals from Audiobookshelf mediaProgress. */
export function buildUserTaste(mediaProgress, cardsById, now = Date.now()) {
  const finished = []
  const inProgress = []
  const abandoned = []
  const progressByItem = new Map()

  for (const p of mediaProgress ?? []) {
    if (!p?.libraryItemId || p.episodeId) continue
    progressByItem.set(p.libraryItemId, p)
    const card = cardsById.get(p.libraryItemId)
    if (!card) continue
    const prog = Number(p.progress) || 0
    const lastUpdate = Number(p.finishedAt || p.lastUpdate) || 0
    if (p.isFinished || prog >= 0.95) {
      finished.push({ card, progress: p, lastUpdate })
    } else if (prog >= 0.05) {
      if (prog < 0.45 && lastUpdate > 0 && now - lastUpdate > ABANDONED_AGE_MS) {
        abandoned.push({ card, progress: p, lastUpdate })
      } else {
        inProgress.push({ card, progress: p, lastUpdate })
      }
    }
  }

  finished.sort((a, b) => b.lastUpdate - a.lastUpdate)
  inProgress.sort((a, b) => b.lastUpdate - a.lastUpdate)
  abandoned.sort((a, b) => b.lastUpdate - a.lastUpdate)

  const genreCounts = new Map()
  const authorCounts = new Map()
  for (const { card } of finished) {
    for (const g of card.genres) genreCounts.set(g.toLowerCase(), (genreCounts.get(g.toLowerCase()) || 0) + 1)
    if (card.author) authorCounts.set(card.author.toLowerCase(), (authorCounts.get(card.author.toLowerCase()) || 0) + 1)
  }

  const lastBook = finished[0]?.card ?? inProgress[0]?.card ?? null

  return {
    progressByItem,
    finished,
    inProgress,
    abandoned,
    lastBook,
    topGenres: [...genreCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([g]) => g),
    topAuthors: [...authorCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([a]) => a),
  }
}

/**
 * Deterministic "Next in a series" finder (zero AI tokens).
 * Finds series where the user finished (or nearly finished) a book and returns
 * the immediate next unread volume in the library.
 */
export function findNextInSeries(cards, taste) {
  const bySeries = new Map()
  for (const card of cards) {
    for (const s of card.series ?? []) {
      const key = s.name.toLowerCase()
      if (!bySeries.has(key)) bySeries.set(key, { name: s.name, books: [] })
      bySeries.get(key).books.push({ card, seqNum: s.seqNum, sequence: s.sequence })
    }
  }

  const results = []
  const seenItems = new Set()

  for (const { name, books } of bySeries.values()) {
    let maxReadSeq = -Infinity
    let latestReadAt = 0
    for (const entry of books) {
      const p = taste.progressByItem.get(entry.card.itemId)
      const isRead = Boolean(p && (p.isFinished || (Number(p.progress) || 0) >= 0.85))
      if (isRead && entry.seqNum !== null) {
        if (entry.seqNum > maxReadSeq) maxReadSeq = entry.seqNum
        latestReadAt = Math.max(latestReadAt, Number(p.finishedAt || p.lastUpdate) || 0)
      }
    }
    if (maxReadSeq === -Infinity) continue

    const nextUnread = books
      .filter((b) => {
        if (b.seqNum === null || b.seqNum <= maxReadSeq) return false
        const p = taste.progressByItem.get(b.card.itemId)
        return !p || (!p.isFinished && (Number(p.progress) || 0) < 0.05)
      })
      .sort((a, b) => a.seqNum - b.seqNum)[0]

    if (nextUnread && !seenItems.has(nextUnread.card.itemId)) {
      seenItems.add(nextUnread.card.itemId)
      results.push({
        itemId: nextUnread.card.itemId,
        title: nextUnread.card.title,
        author: nextUnread.card.author,
        series: nextUnread.sequence ? `${name} #${nextUnread.sequence}` : name,
        duration: nextUnread.card.duration,
        reason: `Next in ${name}${nextUnread.sequence ? ` (#${nextUnread.sequence})` : ""}`,
        _sortTime: latestReadAt,
      })
    }
  }

  return results
    .sort((a, b) => b._sortTime - a._sortTime || a.title.localeCompare(b.title))
    .map(({ _sortTime, ...rest }) => rest)
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom > 0 ? dot / denom : 0
}

function averageVectors(vectors) {
  if (!vectors.length) return null
  const dim = vectors[0].length
  const acc = new Array(dim).fill(0)
  let count = 0
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== dim) continue
    for (let i = 0; i < dim; i++) acc[i] += v[i]
    count++
  }
  if (!count) return null
  return acc.map((x) => x / count)
}

function lexicalScore(card, queryTokens, taste, likeLast) {
  let score = 0
  const hay = card.cardText.toLowerCase()
  for (const tok of queryTokens) {
    if (hay.includes(tok)) score += 2
  }
  for (const g of card.genres) {
    if (taste.topGenres.includes(g.toLowerCase())) score += 1.2
  }
  if (card.author && taste.topAuthors.includes(card.author.toLowerCase())) score += 1.5
  if (likeLast && taste.lastBook) {
    const lastGenres = new Set(taste.lastBook.genres.map((g) => g.toLowerCase()))
    for (const g of card.genres) if (lastGenres.has(g.toLowerCase())) score += 2.5
    if (card.author && card.author.toLowerCase() === taste.lastBook.author.toLowerCase()) score += 2
  }
  return score
}

function formatHours(seconds) {
  if (!seconds || seconds <= 0) return "unknown length"
  const h = seconds / 3600
  return h < 1 ? `${Math.max(1, Math.round(seconds / 60))}m` : `${h.toFixed(1)}h`
}

function languageDisplayName(code) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code
  } catch {
    return code
  }
}

export function parseRecommendationJson(rawText, validIds) {
  const trimmed = String(rawText ?? "").trim()
  if (!trimmed) return []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fence ? fence[1].trim() : trimmed

  const tries = [candidate]
  const objStart = candidate.indexOf("{")
  const objEnd = candidate.lastIndexOf("}")
  if (objStart !== -1 && objEnd > objStart) tries.push(candidate.slice(objStart, objEnd + 1))
  const arrStart = candidate.indexOf("[")
  const arrEnd = candidate.lastIndexOf("]")
  if (arrStart !== -1 && arrEnd > arrStart) tries.push(candidate.slice(arrStart, arrEnd + 1))

  for (const t of tries) {
    try {
      const parsed = JSON.parse(t)
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.recommendations) ? parsed.recommendations : Array.isArray(parsed?.items) ? parsed.items : null
      if (!list) continue
      const seen = new Set()
      const out = []
      for (const item of list) {
        const id = String(item?.itemId ?? item?.id ?? "").trim()
        if (!id || !validIds.has(id) || seen.has(id)) continue
        seen.add(id)
        out.push({
          itemId: id,
          reason: String(item?.reason ?? "").trim(),
        })
      }
      return out
    } catch {
      // keep trying
    }
  }
  return []
}

/**
 * Generates personalized "What next?" book recommendations from the user's own library.
 *
 * Chips supported:
 *   - "unread" (default when chips omitted or explicitly included)
 *   - "short" (< 8h)
 *   - "series" (next in a series — deterministic, 0 AI calls when used without a prompt)
 *   - "like_last" (similar to most recently finished/read book)
 */
export async function recommendBooks(
  { prompt = "", chips = [], limit = 6, libraryId = null, language = "en", token, user, signal },
  deps = {},
) {
  const getProfileFn = deps.getUserProfile ?? getUserProfile
  const completeFn = deps.complete ?? complete
  const embedFn = deps.embed ?? embed
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const checkBudgetFn = deps.checkBudget ?? checkBudget
  const requireAccessFn = deps.requireAiAccess ?? requireAiAccess
  const settings = deps.settings ?? getAiSettings()

  const cleanPrompt = String(prompt ?? "").trim()
  const chipSet = new Set((Array.isArray(chips) ? chips : []).map((c) => String(c).toLowerCase().trim()))
  const cappedLimit = Math.max(1, Math.min(15, parseInt(limit, 10) || 6))
  const langCode = resolveOutputLanguage(language)

  const [cards, profile] = await Promise.all([
    deps.cards ? Promise.resolve(deps.cards) : syncLibraryIndex({ token, user, libraryId }, deps),
    getProfileFn(token),
  ])

  const cardsById = new Map(cards.map((c) => [c.itemId, c]))
  const taste = buildUserTaste(profile?.mediaProgress ?? [], cardsById)

  // Pure "Next in a series" needs NO AI!
  const seriesOnly = chipSet.has("series") && !cleanPrompt && !chipSet.has("like_last")
  if (seriesOnly) {
    let nexts = findNextInSeries(cards, taste)
    if (chipSet.has("short")) nexts = nexts.filter((c) => c.duration > 0 && c.duration <= SHORT_MAX_SECONDS)
    return {
      items: nexts.slice(0, cappedLimit),
      totalCandidates: nexts.length,
      usedAi: false,
      language: langCode,
    }
  }

  // LLM-powered recommendation: enforce AI access & budget
  requireAccessFn(user, "recommend")

  // Filter candidates in code
  const unreadOnly = chipSet.has("unread") || !chipSet.has("include_read")
  const shortOnly = chipSet.has("short")
  const likeLast = chipSet.has("like_last")

  let candidates = cards.filter((card) => {
    const p = taste.progressByItem.get(card.itemId)
    if (unreadOnly && p && (p.isFinished || (Number(p.progress) || 0) >= 0.05)) return false
    if (shortOnly && (card.duration <= 0 || card.duration > SHORT_MAX_SECONDS)) return false
    return true
  })

  if (chipSet.has("series")) {
    const seriesIds = new Set(findNextInSeries(cards, taste).map((s) => s.itemId))
    const seriesCandidates = candidates.filter((c) => seriesIds.has(c.itemId))
    if (seriesCandidates.length > 0) candidates = seriesCandidates
  }

  const totalCandidates = candidates.length
  if (totalCandidates === 0) {
    return { items: [], totalCandidates: 0, usedAi: false, language: langCode }
  }

  // Pre-rank to top ~40 candidates (embeddings if configured, else lexical/taste)
  let ranked = candidates
  const embModel = settings.embeddingModel
  const hasEmbeddings = Boolean(embModel && candidates.some((c) => c.embeddingModel === embModel && Array.isArray(c.embedding)))

  if (hasEmbeddings) {
    const queryParts = []
    if (cleanPrompt) queryParts.push(cleanPrompt)
    if (likeLast && taste.lastBook) queryParts.push(`Similar to: ${taste.lastBook.cardText}`)

    let queryVec = null
    if (queryParts.length > 0) {
      try {
        const res = await embedFn([queryParts.join("\n")], settings, undefined, signal)
        if (res.usage?.inputTokens) {
          await recordUsageFn({ user, feature: "recommend", inputTokens: res.usage.inputTokens, outputTokens: 0 })
        }
        queryVec = res.embeddings?.[0] ?? null
      } catch {
        queryVec = null
      }
    }
    const likedVec = averageVectors(
      taste.finished.slice(0, 10).map((f) => f.card.embedding).filter((v) => Array.isArray(v)),
    )
    const abandonedVec = averageVectors(
      taste.abandoned.slice(0, 5).map((a) => a.card.embedding).filter((v) => Array.isArray(v)),
    )

    ranked = candidates
      .map((card) => {
        let score = 0
        if (queryVec && card.embedding) score += 0.65 * cosineSimilarity(queryVec, card.embedding)
        if (likedVec && card.embedding) score += 0.35 * cosineSimilarity(likedVec, card.embedding)
        if (abandonedVec && card.embedding) score -= 0.15 * cosineSimilarity(abandonedVec, card.embedding)
        return { card, score }
      })
      .sort((a, b) => b.score - a.score)
      .map((x) => x.card)
  } else {
    const queryTokens = cleanPrompt
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t.length >= 3)
    ranked = candidates
      .map((card) => ({ card, score: lexicalScore(card, queryTokens, taste, likeLast) }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.card)
  }

  const topPool = ranked.slice(0, TOP_CANDIDATES)
  const validIds = new Set(topPool.map((c) => c.itemId))

  const langName = languageDisplayName(langCode)
  const system =
    "You recommend books strictly from the provided library candidate list. " +
    `Write each one-line reason in ${langName}. ` +
    "You MUST ONLY return itemId values that appear verbatim in the candidate list—never invent books or IDs. " +
    `Pick up to ${cappedLimit} strong matches, ordered best first. ` +
    'Return ONLY a valid JSON object: {"recommendations": [{"itemId": "...", "reason": "One short sentence why this fits."}]}.'

  const tasteLines = []
  if (taste.lastBook) tasteLines.push(`Most recent book: ${taste.lastBook.title}${taste.lastBook.author ? ` by ${taste.lastBook.author}` : ""}`)
  if (taste.finished.length > 0) {
    tasteLines.push(
      "Recently finished: " +
        taste.finished.slice(0, 8).map((f) => `${f.card.title} (${f.card.genres.slice(0, 2).join("/") || "book"})`).join("; "),
    )
  }
  if (taste.abandoned.length > 0) {
    tasteLines.push("Abandoned/put down: " + taste.abandoned.slice(0, 5).map((a) => a.card.title).join("; "))
  }
  if (taste.topGenres.length > 0) tasteLines.push(`Favourite genres: ${taste.topGenres.join(", ")}`)

  const candidateLines = topPool.map((c) => {
    const ser = c.series.length ? ` | series: ${c.series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(", ")}` : ""
    const gen = c.genres.length ? ` | genres: ${c.genres.slice(0, 4).join(", ")}` : ""
    const desc = c.description ? ` | ${c.description.slice(0, 220)}` : ""
    return `- [${c.itemId}] ${c.title}${c.author ? ` — ${c.author}` : ""} (${formatHours(c.duration)})${ser}${gen}${desc}`
  })

  const userMsg = [
    cleanPrompt ? `Reader request: ${cleanPrompt}` : "Reader request: Pick great next reads matching my taste.",
    likeLast && taste.lastBook ? `Preference: Similar in mood/style to "${taste.lastBook.title}".` : "",
    shortOnly ? "Preference: Short books (under 8 hours)." : "",
    tasteLines.length ? `\nReader history:\n${tasteLines.join("\n")}` : "",
    `\nLibrary candidates (${topPool.length} of ${totalCandidates}):\n${candidateLines.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n")

  if (user) checkBudgetFn(user)
  const res = await completeFn({
    system,
    messages: [{ role: "user", content: userMsg }],
    maxTokens: Math.min(3000, Math.max(1200, cappedLimit * 150)),
    temperature: 0.4,
    json: true,
    signal,
  })

  await recordUsageFn({
    user,
    feature: "recommend",
    inputTokens: res.usage?.inputTokens ?? 0,
    outputTokens: res.usage?.outputTokens ?? 0,
  })

  const picks = parseRecommendationJson(res.text, validIds).slice(0, cappedLimit)
  if (picks.length === 0 && topPool.length > 0) {
    throw new HttpError(502, "AI provider returned no valid recommendations from your library")
  }
  const items = picks.map((p) => {
    const card = cardsById.get(p.itemId)
    return {
      itemId: card.itemId,
      title: card.title,
      author: card.author,
      series: card.series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(", "),
      duration: card.duration,
      reason: p.reason || "Matches your reading history.",
    }
  })

  return {
    items,
    totalCandidates,
    usedAi: true,
    language: langCode,
    model: res.model,
  }
}
