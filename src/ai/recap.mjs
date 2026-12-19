// Spoiler-free "Previously on…" recap generator.
//
// Builds two sections strictly from text BEFORE the reader's position:
//   - "previously": the story so far from shared cached chapter summaries
//   - "whereYouLeftOff": a closer refresh of the last ~2 pages (~600 words)
//
// Supports synchronous generation (returns 200) and async chapter preparation
// (returns 202 with live progress while chapter summaries are built the first time).

import { HttpError } from "../http-error.mjs"
import { ensureChapterSummaries, inspectChapterCache } from "./chapters.mjs"
import { parsePosition, resolvePosition, sliceUpTo } from "./book-text.mjs"
import { complete } from "./provider.mjs"
import { getAiSettings } from "./settings.mjs"
import { checkBudget, recordUsage } from "./usage.mjs"

const RECAP_CACHE_LIMIT = 50
const RECENT_WORDS_SHORT = 550
const RECENT_WORDS_LONG = 900
const MAX_EARLIER_CHAPTER_CHARS = 12_000

const recapCache = new Map() // key => recapResult
const prepJobs = new Map() // `${itemId}:${fingerprint}:${chapterIndex}` => PrepState

/** Clear in-memory caches (for tests). */
export function clearRecapCaches() {
  recapCache.clear()
  prepJobs.clear()
}

export function resolveOutputLanguage(queryLang, acceptLanguage) {
  const raw = (queryLang || acceptLanguage || "en").split(",")[0].split(";")[0].trim()
  if (!raw) return "en"
  try {
    return new Intl.Locale(raw.replace("_", "-")).language || "en"
  } catch {
    return "en"
  }
}

function languageDisplayName(code) {
  try {
    const dn = new Intl.DisplayNames(["en"], { type: "language" })
    return dn.of(code) || code
  } catch {
    return code
  }
}

function rememberRecap(key, value) {
  if (recapCache.has(key)) recapCache.delete(key)
  recapCache.set(key, value)
  if (recapCache.size > RECAP_CACHE_LIMIT) {
    recapCache.delete(recapCache.keys().next().value)
  }
}

/**
 * Extracts a JSON-escaped string value for `key` even when the overall JSON
 * object was truncated before its closing quote/brace.
 */
function extractPartialJsonString(text, key) {
  const re = new RegExp(`"${key}"\\s*:\\s*"`)
  const m = re.exec(text)
  if (!m) return ""
  let i = m.index + m[0].length
  let raw = ""
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\") {
      if (i + 1 >= text.length) break
      raw += ch + text[i + 1]
      i += 2
      continue
    }
    if (ch === '"') break
    raw += ch
    i++
  }
  try {
    return JSON.parse(`"${raw}"`).trim()
  } catch {
    return raw.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim()
  }
}

/**
 * Extracts `{ previously, whereYouLeftOff }` from an LLM JSON response, falling
 * back cleanly if the model wrapped JSON in code fences, was truncated, or
 * returned plain prose. Never exposes raw JSON syntax to the UI.
 */
export function parseRecapJson(rawText) {
  const trimmed = String(rawText ?? "").trim()
  if (!trimmed) return { previously: "", whereYouLeftOff: "" }

  // Strip optional ```json ... ``` fences
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fence ? fence[1].trim() : trimmed

  // Try direct JSON parse, or extract the first {...} object
  const tries = [candidate]
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start !== -1 && end > start) tries.push(candidate.slice(start, end + 1))

  for (const t of tries) {
    try {
      const obj = JSON.parse(t)
      if (obj && (typeof obj.previously === "string" || typeof obj.whereYouLeftOff === "string")) {
        return {
          previously: String(obj.previously ?? "").trim(),
          whereYouLeftOff: String(obj.whereYouLeftOff ?? "").trim(),
        }
      }
    } catch {
      // keep trying
    }
  }

  // Truncated / slightly malformed JSON object: extract known string fields cleanly
  if (/"previously"\s*:|"whereYouLeftOff"\s*:/.test(candidate)) {
    const previously = extractPartialJsonString(candidate, "previously")
    const whereYouLeftOff = extractPartialJsonString(candidate, "whereYouLeftOff")
    if (previously || whereYouLeftOff) {
      return { previously, whereYouLeftOff }
    }
  }

  // Plain-text fallback
  const parts = trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
  if (parts.length >= 2) {
    return {
      previously: parts.slice(0, -1).join("\n\n"),
      whereYouLeftOff: parts.at(-1),
    }
  }
  return { previously: trimmed, whereYouLeftOff: "" }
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
    finished: false,
  }

  state.promise = ensureChapterSummaries(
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
      state.finished = true
      prepJobs.delete(key)
    })
    .catch((err) => {
      state.error = err
      // keep error briefly so the polling client receives it on the next poll
      const t = setTimeout(() => {
        if (prepJobs.get(key) === state) prepJobs.delete(key)
      }, 30_000)
      t.unref?.()
    })

  prepJobs.set(key, state)
  return state
}

function buildRecapPrompts({ book, length, format, langName, chapterSummaries, earlierInChapter, recentText, position }) {
  const isLong = length === "long"
  const isSpoken = format === "spoken"

  const styleRules = isSpoken
    ? "Write for audio listening while driving: natural spoken prose, 2-4 concise sentences total, no markdown, no bullet points, no headings."
    : isLong
      ? 'For "previously", write 2-3 cohesive paragraphs covering key plot arcs, character relationships, and unresolved tensions. For "whereYouLeftOff", write 1 detailed paragraph (4-6 sentences) refreshing the exact scene just before the reader stopped.'
      : 'For "previously", write 1 concise paragraph (3-5 sentences) summarizing the story so far. For "whereYouLeftOff", write 2-3 sentences refreshing the immediate scene where the reader stopped.'

  const system =
    "You are Lectern, a strictly spoiler-free reading companion. " +
    "You MUST rely ONLY on the provided chapter summaries and excerpts—never draw on outside knowledge of later events in the book. " +
    `Write your entire response in ${langName}. ` +
    `${styleRules} ` +
    'Return ONLY a valid JSON object with two string fields: {"previously": "...", "whereYouLeftOff": "..."}. ' +
    "Do not include markdown formatting, headings, or bullet lists inside the values."

  const parts = [`Book: ${book.title}${book.author ? ` by ${book.author}` : ""}`]
  parts.push(`Current section: ${position.chapterTitle} (${Math.round(position.progress * 100)}% through the book)`)

  if (chapterSummaries.length > 0) {
    parts.push(
      "\nCompleted chapters so far:\n" +
        chapterSummaries.map((c) => `- ${c.title}: ${c.summary}`).join("\n"),
    )
  } else {
    parts.push("\nNo earlier chapters completed yet (reader is still in the opening section).")
  }

  if (earlierInChapter) {
    parts.push(`\nEarlier in the current section (${position.chapterTitle}):\n${earlierInChapter}`)
  }

  parts.push(`\nImmediate text right before where the reader stopped:\n${recentText}`)

  return { system, userMsg: parts.join("\n") }
}

/**
 * Generates a spoiler-free recap for a book at `posInput`.
 *
 * When `prepare === "async"` and completed chapters still need to be summarized,
 * starts background summarization and returns `{ status: "preparing", done, total, currentChapterTitle, position }`.
 * Otherwise returns `{ status: "ready", previously, whereYouLeftOff, spoilerSafe, ... }`.
 */
export async function generateRecap(
  { book, bookIndex, posInput, length = "short", format = "text", language = "en", prepare = "sync", user, signal, onStep },
  deps = {},
) {
  const completeFn = deps.complete ?? complete
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const checkBudgetFn = deps.checkBudget ?? checkBudget
  const settings = deps.settings ?? getAiSettings()

  const normLength = length === "long" ? "long" : "short"
  const normFormat = format === "spoken" ? "spoken" : "text"
  const langCode = resolveOutputLanguage(language)
  const langName = languageDisplayName(langCode)

  // Audio-only book without an EPUB
  if (!bookIndex) {
    if (!settings.allowNoEpubRecap) {
      throw new HttpError(422, "This book has no EPUB for a spoiler-safe recap", "no-epub")
    }
    return generateNoEpubRecap(
      { book, posInput, length: normLength, format: normFormat, langCode, langName, user, signal },
      { completeFn, recordUsageFn, checkBudgetFn },
    )
  }

  const position = resolvePosition(bookIndex, posInput)
  const recentWords = normLength === "long" ? RECENT_WORDS_LONG : RECENT_WORDS_SHORT
  const slice = sliceUpTo(bookIndex, position.sentenceIndex, { recentWords })

  // Right at the very start of the book: no need to call an LLM
  const wordsSoFar = bookIndex.sentences
    .slice(0, position.sentenceIndex + 1)
    .reduce((acc, s) => acc + s.wordCount, 0)
  if (wordsSoFar < 30 && slice.completedChapters.length === 0) {
    return {
      status: "ready",
      spoilerSafe: true,
      warning: null,
      length: normLength,
      format: normFormat,
      language: langCode,
      position,
      previously: "",
      whereYouLeftOff: slice.recentText
        ? `You are right at the beginning of ${book.title}.`
        : `You have not started ${book.title} yet.`,
      cachedChapters: 0,
      totalChapters: bookIndex.chapters.length,
    }
  }

  // Check in-memory recap cache first (bucketed by ~5 sentences so small jitter hits cache)
  const cacheKey = [
    book.itemId,
    bookIndex.fingerprint,
    settings.provider || "",
    settings.model || "",
    position.chapterIndex,
    Math.floor(position.sentenceIndex / 5),
    normLength,
    normFormat,
    langCode,
  ].join("|")
  if (recapCache.has(cacheKey)) {
    return recapCache.get(cacheKey)
  }

  // Ensure all completed chapters before the current chapter are summarized and cached
  const completedChapters = slice.completedChapters
  const { cached, missing } = await inspectChapterCache(book.itemId, bookIndex, completedChapters)

  if (missing.length > 0 && prepare === "async") {
    const job = startOrGetPrepJob(
      { itemId: book.itemId, bookTitle: book.title, bookIndex, completedChapters, user },
      deps,
    )
    const done = Math.max(cached.size, job.done)
    return {
      status: "preparing",
      done,
      total: completedChapters.length,
      position,
    }
  }

  // Progress counts only the chapters that still need a summary; cached ones pass instantly.
  const missingIndexes = new Set(missing.map((c) => c.index))
  const summaries =
    missing.length === 0
      ? completedChapters.map((c) => cached.get(c.index))
      : await ensureChapterSummaries(
          {
            itemId: book.itemId,
            bookTitle: book.title,
            bookIndex,
            chapters: completedChapters,
            user,
            signal,
            onProgress: onStep
              ? ({ done }) => {
                  const missingDone = completedChapters.slice(0, done).filter((c) => missingIndexes.has(c.index)).length
                  const next = completedChapters.slice(done).find((c) => missingIndexes.has(c.index))
                  onStep("chapters", { done: missingDone, total: missing.length, chapterTitle: next?.title || "" })
                }
              : undefined,
          },
          deps,
        )

  const usableSummaries = summaries.filter((s) => s && !s.skipped && s.summary)

  // Separate the earlier part of the current chapter from the last ~2 pages
  let earlierInChapter = ""
  if (slice.currentChapterText.length > slice.recentText.length + 200) {
    const rawEarlier = slice.currentChapterText.slice(0, Math.max(0, slice.currentChapterText.length - slice.recentText.length)).trim()
    if (rawEarlier.length > MAX_EARLIER_CHAPTER_CHARS) {
      const tail = rawEarlier.slice(-MAX_EARLIER_CHAPTER_CHARS)
      const firstSpace = tail.indexOf(" ")
      earlierInChapter = "…" + (firstSpace > 0 && firstSpace < 100 ? tail.slice(firstSpace + 1) : tail)
    } else {
      earlierInChapter = rawEarlier
    }
  }

  if (user) checkBudgetFn(user)
  onStep?.("writing")
  const { system, userMsg } = buildRecapPrompts({
    book,
    length: normLength,
    format: normFormat,
    langName,
    chapterSummaries: usableSummaries,
    earlierInChapter,
    recentText: slice.recentText,
    position,
  })

  const res = await completeFn({
    system,
    messages: [{ role: "user", content: userMsg }],
    // Generous ceiling so thinking/reasoning models never truncate mid-JSON
    maxTokens: normFormat === "spoken" ? 700 : normLength === "long" ? 2800 : 1600,
    temperature: 0.3,
    json: true,
    signal,
  })

  await recordUsageFn({
    user,
    feature: "recap",
    inputTokens: res.usage?.inputTokens ?? 0,
    outputTokens: res.usage?.outputTokens ?? 0,
  })

  const parsed = parseRecapJson(res.text)
  if (!parsed.previously && !parsed.whereYouLeftOff) {
    throw new HttpError(502, "AI provider returned an empty recap")
  }
  const result = {
    status: "ready",
    spoilerSafe: true,
    warning: null,
    length: normLength,
    format: normFormat,
    language: langCode,
    model: res.model,
    position,
    previously: parsed.previously,
    whereYouLeftOff: parsed.whereYouLeftOff,
    cachedChapters: completedChapters.length,
    totalChapters: bookIndex.chapters.length,
  }

  rememberRecap(cacheKey, result)
  return result
}

async function generateNoEpubRecap(
  { book, posInput, length, format, langCode, langName, user, signal },
  { completeFn, recordUsageFn, checkBudgetFn },
) {
  const pos = parsePosition(posInput)
  let progress = 0
  if (Number.isFinite(pos.fraction)) progress = Math.min(1, Math.max(0, pos.fraction))
  else if (Number.isFinite(pos.time) && book.duration > 0) progress = Math.min(1, Math.max(0, pos.time / book.duration))

  const pct = Math.round(progress * 100)
  if (user) checkBudgetFn(user)

  const style =
    format === "spoken"
      ? "Write 2-4 natural spoken sentences suitable for listening aloud, with no markdown."
      : length === "long"
        ? 'Write 2-3 paragraphs for "previously" and 1 paragraph for "whereYouLeftOff".'
        : 'Write 1 concise paragraph for "previously" and 2-3 sentences for "whereYouLeftOff".'

  const system =
    "You are a reading companion helping a listener remember a book they paused. " +
    "You do NOT have the book's text; carefully avoid spoilers beyond roughly the stated progress percentage, and be conservative if unsure. " +
    `Write your entire response in ${langName}. ${style} ` +
    'Return ONLY a valid JSON object: {"previously": "...", "whereYouLeftOff": "..."}.'

  const userMsg = [
    `Book: ${book.title}`,
    book.author ? `Author: ${book.author}` : "",
    book.series ? `Series: ${book.series}` : "",
    book.description ? `Blurb: ${book.description.slice(0, 600)}` : "",
    `Listener progress: roughly ${pct}% into the audiobook.`,
  ]
    .filter(Boolean)
    .join("\n")

  const res = await completeFn({
    system,
    messages: [{ role: "user", content: userMsg }],
    maxTokens: format === "spoken" ? 700 : length === "long" ? 2600 : 1500,
    temperature: 0.3,
    json: true,
    signal,
  })

  await recordUsageFn({
    user,
    feature: "recap",
    inputTokens: res.usage?.inputTokens ?? 0,
    outputTokens: res.usage?.outputTokens ?? 0,
  })

  const parsed = parseRecapJson(res.text)
  return {
    status: "ready",
    spoilerSafe: false,
    warning: "Generated from model memory (no EPUB available) — may contain spoilers or inaccuracies.",
    length,
    format,
    language: langCode,
    model: res.model,
    position: { progress, method: Number.isFinite(pos.time) ? "time" : "fraction", exact: false, chapterTitle: "" },
    previously: parsed.previously,
    whereYouLeftOff: parsed.whereYouLeftOff,
    cachedChapters: 0,
    totalChapters: 0,
  }
}
