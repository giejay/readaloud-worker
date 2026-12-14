// Shared per-chapter summaries cached under DATA_DIR/ai/<itemId>/chapters/<n>.json.
// Summaries are computed once per book (invalidated if the EPUB fingerprint changes)
// and shared across all users and devices. Phase 3 (X-Ray) stores incremental
// entity data alongside these chapter files.

import { existsSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { config } from "../config.mjs"
import { HttpError } from "../http-error.mjs"
import { complete } from "./provider.mjs"
import { checkBudget, recordUsage } from "./usage.mjs"

const CHAPTER_CACHE_VERSION = 1
// Skip trivial front-matter / divider pages (cover, copyright, bare "Chapter 1")
const MIN_CHAPTER_WORDS = 25
// Keep each LLM prompt comfortably within context limits (~10k words ≈ 13-15k tokens)
const MAX_CHUNK_WORDS = 9000

let aiDataDir = join(config.dataDir, "ai")
const inFlightChapter = new Map() // `${itemId}:${chapterIndex}` => Promise<ChapterSummary>
const chapterWriteLocks = new Map() // path => Promise

/** Override cache root (for tests). */
export function setChaptersDataDir(dir) {
  aiDataDir = dir
  inFlightChapter.clear()
  chapterWriteLocks.clear()
}

export function getChaptersDataDir() {
  return aiDataDir
}

function assertSafeItemId(itemId) {
  if (typeof itemId !== "string" || !itemId || itemId === "." || itemId === ".." || !/^[A-Za-z0-9._-]+$/.test(itemId)) {
    throw new HttpError(400, "invalid itemId")
  }
}

export function chapterCachePath(itemId, chapterIndex) {
  assertSafeItemId(itemId)
  return join(aiDataDir, itemId, "chapters", `${chapterIndex}.json`)
}

/** Reads the raw chapters/<n>.json record if its fingerprint matches, or null. */
export async function readChapterRecord(itemId, chapterIndex, fingerprint) {
  const path = chapterCachePath(itemId, chapterIndex)
  if (!existsSync(path)) return null
  try {
    const data = JSON.parse(await readFile(path, "utf-8"))
    if (data.version === CHAPTER_CACHE_VERSION && data.fingerprint === fingerprint) {
      return data
    }
  } catch {
    // corrupt cache file; will be regenerated
  }
  return null
}

/** Reads a chapter cache entry only if it already has a chapter summary (or skipped flag). */
export async function readCachedChapterSummary(itemId, chapterIndex, fingerprint) {
  const data = await readChapterRecord(itemId, chapterIndex, fingerprint)
  if (!data) return null
  if (data.skipped === true || (typeof data.summary === "string" && data.summary.length > 0)) {
    return data
  }
  return null
}

/**
 * Atomically merges `patch` into `chapters/<n>.json`, preserving sibling fields
 * (e.g. `summary` written by Recap and `xray` written by X-Ray) without races.
 */
export async function updateChapterRecord(itemId, chapterIndex, fingerprint, patch) {
  const path = chapterCachePath(itemId, chapterIndex)
  const prev = chapterWriteLocks.get(path) ?? Promise.resolve()
  let result
  const next = prev.then(async () => {
    const existing = (await readChapterRecord(itemId, chapterIndex, fingerprint)) ?? {
      version: CHAPTER_CACHE_VERSION,
      fingerprint,
      chapterIndex,
    }
    const merged = { ...existing, ...patch, version: CHAPTER_CACHE_VERSION, fingerprint, chapterIndex }
    await mkdir(join(path, ".."), { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(tmp, JSON.stringify(merged, null, 2))
    await rename(tmp, path)
    result = merged
  })
  const settled = next.catch(() => {})
  chapterWriteLocks.set(path, settled)
  try {
    await next
    return result
  } finally {
    if (chapterWriteLocks.get(path) === settled) chapterWriteLocks.delete(path)
  }
}

async function writeChapterCache(itemId, chapterIndex, record) {
  return updateChapterRecord(itemId, chapterIndex, record.fingerprint, record)
}

/** Joins the chapter's sentences into plain text. */
export function chapterText(bookIndex, chapter) {
  if (!chapter || chapter.sentenceCount <= 0) return ""
  return bookIndex.sentences
    .slice(chapter.startSentence, chapter.endSentence + 1)
    .map((s) => s.text)
    .join(" ")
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

async function summarizeTextChunk({ bookTitle, chapterTitle, text, partLabel, signal, completeFn }) {
  const system =
    "You summarize single book chapters for a spoiler-free reading companion. " +
    "Write a concise, factual summary (3-5 sentences) covering key plot events, character actions, decisions, and revelations strictly present in the provided excerpt. " +
    "Do not speculate or include information from outside the excerpt. Plain text only, no bullet points or headings."

  const heading = partLabel ? `${chapterTitle} (${partLabel})` : chapterTitle
  const userMsg = `Book: ${bookTitle}\nSection: ${heading}\n\nExcerpt:\n${text}`

  return completeFn({
    system,
    messages: [{ role: "user", content: userMsg }],
    maxTokens: 1000,
    temperature: 0.2,
    signal,
  })
}

/**
 * Returns the cached summary for one chapter, generating and persisting it on
 * a cache miss. Concurrent calls for the same chapter share one LLM request.
 */
export async function ensureChapterSummary(
  { itemId, bookTitle, bookIndex, chapter, user, signal },
  deps = {},
) {
  const completeFn = deps.complete ?? complete
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const checkBudgetFn = deps.checkBudget ?? checkBudget

  const cached = await readCachedChapterSummary(itemId, chapter.index, bookIndex.fingerprint)
  if (cached) return cached

  const key = `${itemId}:${bookIndex.fingerprint}:${chapter.index}`
  if (inFlightChapter.has(key)) return inFlightChapter.get(key)

  const task = (async () => {
    const existing = await readCachedChapterSummary(itemId, chapter.index, bookIndex.fingerprint)
    if (existing) return existing

    if (chapter.wordCount < MIN_CHAPTER_WORDS) {
      const skipped = {
        version: CHAPTER_CACHE_VERSION,
        fingerprint: bookIndex.fingerprint,
        chapterIndex: chapter.index,
        title: chapter.title,
        wordCount: chapter.wordCount,
        skipped: true,
        summary: "",
        generatedAt: new Date().toISOString(),
        model: null,
      }
      await writeChapterCache(itemId, chapter.index, skipped)
      return skipped
    }

    const chapterSentences = bookIndex.sentences.slice(chapter.startSentence, chapter.endSentence + 1)
    const chunks = splitIntoWordChunks(chapterSentences, MAX_CHUNK_WORDS)

    let totalInput = 0
    let totalOutput = 0
    let modelUsed = null
    let summaryText = ""

    if (chunks.length === 1) {
      if (user) checkBudgetFn(user)
      const res = await summarizeTextChunk({
        bookTitle,
        chapterTitle: chapter.title,
        text: chunks[0],
        signal,
        completeFn,
      })
      summaryText = res.text.trim()
      totalInput += res.usage?.inputTokens ?? 0
      totalOutput += res.usage?.outputTokens ?? 0
      modelUsed = res.model
    } else {
      const partSummaries = []
      for (let i = 0; i < chunks.length; i++) {
        if (user) checkBudgetFn(user)
        const res = await summarizeTextChunk({
          bookTitle,
          chapterTitle: chapter.title,
          text: chunks[i],
          partLabel: `part ${i + 1} of ${chunks.length}`,
          signal,
          completeFn,
        })
        partSummaries.push(res.text.trim())
        totalInput += res.usage?.inputTokens ?? 0
        totalOutput += res.usage?.outputTokens ?? 0
        modelUsed = res.model
      }
      if (user) checkBudgetFn(user)
      const merged = await completeFn({
        system:
          "Merge these sequential partial summaries of a single book chapter into one cohesive, factual 4-6 sentence summary. Plain text only, no headings or bullets.",
        messages: [{ role: "user", content: `Book: ${bookTitle}\nChapter: ${chapter.title}\n\n${partSummaries.join("\n\n")}` }],
        maxTokens: 1200,
        temperature: 0.2,
        signal,
      })
      summaryText = merged.text.trim()
      totalInput += merged.usage?.inputTokens ?? 0
      totalOutput += merged.usage?.outputTokens ?? 0
      modelUsed = merged.model || modelUsed
    }

    await recordUsageFn({
      user,
      feature: "summarize",
      inputTokens: totalInput,
      outputTokens: totalOutput,
    })

    if (!summaryText) {
      throw new HttpError(502, `AI provider returned an empty summary for "${chapter.title}"`)
    }

    const record = {
      version: CHAPTER_CACHE_VERSION,
      fingerprint: bookIndex.fingerprint,
      chapterIndex: chapter.index,
      title: chapter.title,
      wordCount: chapter.wordCount,
      skipped: false,
      summary: summaryText,
      generatedAt: new Date().toISOString(),
      model: modelUsed,
    }
    await writeChapterCache(itemId, chapter.index, record)
    return record
  })()

  inFlightChapter.set(key, task)
  try {
    return await task
  } finally {
    inFlightChapter.delete(key)
  }
}

/**
 * Checks which of `chapters` already have valid cached summaries.
 * Returns `{ cached: Map<number, ChapterSummary>, missing: Chapter[] }`.
 */
export async function inspectChapterCache(itemId, bookIndex, chapters) {
  const cached = new Map()
  const missing = []
  for (const ch of chapters) {
    const rec = await readCachedChapterSummary(itemId, ch.index, bookIndex.fingerprint)
    if (rec) cached.set(ch.index, rec)
    else missing.push(ch)
  }
  return { cached, missing }
}

/**
 * Ensures all `chapters` up to a target position have cached summaries,
 * calling `onProgress({ done, total, chapterTitle })` after each chapter.
 */
export async function ensureChapterSummaries(
  { itemId, bookTitle, bookIndex, chapters, user, signal, onProgress },
  deps = {},
) {
  const results = []
  const total = chapters.length
  let done = 0

  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i]
    signal?.throwIfAborted()
    onProgress?.({ done, total, chapterTitle: chapter.title })
    const summary = await ensureChapterSummary(
      { itemId, bookTitle, bookIndex, chapter, user, signal },
      deps,
    )
    results.push(summary)
    done++
    onProgress?.({ done, total, chapterTitle: chapters[i + 1]?.title || chapter.title })
  }

  return results
}
