// Spoiler-free "Ask" Q&A and reader selection actions (explain, translate, define, free).
//
// Strictly uses text BEFORE the reader's position:
//   - selection actions (translate, define, explain) use the selected text plus
//     surrounding context strictly <= position;
//   - free questions use cached chapter summaries up to the current chapter plus
//     the current chapter's text up to the reader's position.

import { HttpError } from "../http-error.mjs"
import { resolvePosition, sliceUpTo } from "./book-text.mjs"
import { inspectChapterCache } from "./chapters.mjs"
import { complete } from "./provider.mjs"
import { resolveOutputLanguage } from "./recap.mjs"
import { getAiSettings } from "./settings.mjs"
import { checkBudget, recordUsage } from "./usage.mjs"

export const ASK_MODES = ["explain", "translate", "define", "free"]
const MAX_HISTORY_TURNS = 6
const MAX_CHAPTER_CONTEXT_CHARS = 12_000

function languageDisplayName(code) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code
  } catch {
    return code
  }
}

function normalizeSelection(selection, bookIndex, maxSentenceIndex) {
  if (!selection) return { text: "", surroundingText: "" }
  let text = ""
  let anchorSentenceIdx = null

  if (typeof selection === "string") {
    text = selection.trim()
  } else if (typeof selection === "object") {
    text = String(selection.text ?? "").trim()
    const startId = selection.startSentenceId || selection.sentenceId
    const endId = selection.endSentenceId || startId

    if (bookIndex && startId) {
      const resolveId = (raw) => {
        const [hrefPart, idPart] = String(raw).includes("#") ? String(raw).split("#") : [null, String(raw)]
        return bookIndex.sentences.findIndex((s) => s.id === idPart && (!hrefPart || s.href === hrefPart))
      }
      const sIdx = resolveId(startId)
      const eIdx = endId ? resolveId(endId) : sIdx
      if (sIdx >= 0 && sIdx <= maxSentenceIndex) {
        anchorSentenceIdx = sIdx
        if (!text) {
          const clampedEnd = Math.min(maxSentenceIndex, Math.max(sIdx, eIdx >= 0 ? eIdx : sIdx))
          text = bookIndex.sentences
            .slice(sIdx, clampedEnd + 1)
            .map((s) => s.text)
            .join(" ")
        }
      }
    }
  }

  // Gather a tight surrounding passage strictly <= maxSentenceIndex for context
  let surroundingText = ""
  if (bookIndex && Number.isInteger(maxSentenceIndex) && maxSentenceIndex >= 0) {
    const center = anchorSentenceIdx !== null ? anchorSentenceIdx : maxSentenceIndex
    const from = Math.max(0, center - 3)
    const to = Math.min(maxSentenceIndex, center + 2)
    surroundingText = bookIndex.sentences
      .slice(from, to + 1)
      .map((s) => s.text)
      .join(" ")
  }

  return { text: text.slice(0, 2000), surroundingText }
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return []
  return history
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-MAX_HISTORY_TURNS)
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 2000) }))
}

/**
 * Answers a selection action (explain / translate / define) or free question
 * about the book strictly up to `posInput`.
 */
export async function answerAsk(
  {
    book,
    bookIndex,
    posInput,
    selection = null,
    question = "",
    mode = "free",
    format = "text",
    language = "en",
    history = [],
    user,
    signal,
  },
  deps = {},
) {
  const completeFn = deps.complete ?? complete
  const recordUsageFn = deps.recordUsage ?? recordUsage
  const checkBudgetFn = deps.checkBudget ?? checkBudget
  const settings = deps.settings ?? getAiSettings()

  const normMode = ASK_MODES.includes(mode) ? mode : "free"
  const normFormat = format === "spoken" ? "spoken" : "text"
  const langCode = resolveOutputLanguage(language)
  const langName = languageDisplayName(langCode)
  const cleanQuestion = String(question ?? "").trim().slice(0, 1500)

  let position = null
  let slice = null
  let spoilerSafe = true
  let warning = null

  const hasExplicitSelectionText = Boolean(typeof selection === "string" ? selection.trim() : selection?.text?.trim())

  if (bookIndex) {
    try {
      position = resolvePosition(bookIndex, posInput)
      slice = sliceUpTo(bookIndex, position.sentenceIndex, { recentWords: 600 })
    } catch (err) {
      // Translate / define with explicit selected text can still succeed if no position was sent
      if (!(hasExplicitSelectionText && (normMode === "translate" || normMode === "define"))) {
        throw err
      }
    }
  } else {
    // Without an EPUB: selection-only translate/define/explain with explicit text still works;
    // free questions fall back only when allowNoEpubRecap is on.
    if (normMode === "free" && !hasExplicitSelectionText) {
      if (!settings.allowNoEpubRecap) {
        throw new HttpError(422, "This book has no EPUB for spoiler-free Q&A", "no-epub")
      }
      spoilerSafe = false
      warning = "Answered from model memory (no EPUB available) — may contain spoilers or inaccuracies."
    }
  }

  const { text: selectedText, surroundingText } = normalizeSelection(
    selection,
    bookIndex,
    position ? position.sentenceIndex : -1,
  )

  if (["translate", "define", "explain"].includes(normMode) && !selectedText) {
    throw new HttpError(400, `selection text is required for mode "${normMode}"`)
  }
  if (normMode === "free" && !cleanQuestion && !selectedText) {
    throw new HttpError(400, "question is required")
  }

  // Gather cached chapter summaries up to the current chapter (fast disk read, no forced wait)
  let cachedChapterSummaries = []
  if (bookIndex && slice && (normMode === "free" || normMode === "explain") && slice.completedChapters.length > 0) {
    const { cached } = await inspectChapterCache(book.itemId, bookIndex, slice.completedChapters)
    cachedChapterSummaries = slice.completedChapters
      .map((c) => cached.get(c.index))
      .filter((s) => s && !s.skipped && s.summary)
  }

  const spokenHint =
    normFormat === "spoken"
      ? " Format for audio listening while driving: 2-4 concise natural spoken sentences, no markdown, no bullets."
      : " Be concise and clear. Avoid unnecessary preamble."

  const spoilerRule = spoilerSafe
    ? "You MUST strictly avoid spoilers: rely ONLY on the provided book context up to the reader's current position, and if the question asks about something that happens later or isn't revealed yet, politely say it hasn't been revealed yet at their current place in the book."
    : "Do not reveal spoilers beyond the listener's approximate progress."

  let system
  let userPrompt

  if (normMode === "translate") {
    system =
      `You are Lectern, a reading companion. Translate the selected book passage naturally into ${langName}. ` +
      "Keep the tone faithful to the original text. If there is a notable idiom or nuance, add at most one brief sentence after the translation." +
      spokenHint
    userPrompt = [
      `Book: ${book.title}`,
      surroundingText ? `Surrounding context (for disambiguation only):\n${surroundingText}` : "",
      `Translate into ${langName}:\n"${selectedText}"`,
    ]
      .filter(Boolean)
      .join("\n\n")
  } else if (normMode === "define") {
    system =
      `You are Lectern, a spoiler-free reading companion. Define the selected word or phrase in ${langName}, taking into account how it is used in this book's context. ` +
      `${spoilerRule}` +
      spokenHint
    userPrompt = [
      `Book: ${book.title}${book.author ? ` by ${book.author}` : ""}`,
      surroundingText ? `Context sentence(s):\n${surroundingText}` : "",
      `Define: "${selectedText}"`,
    ]
      .filter(Boolean)
      .join("\n\n")
  } else if (normMode === "explain") {
    system =
      `You are Lectern, a spoiler-free reading companion. Explain the selected passage clearly in ${langName} (meaning, subtext, references, or significance based strictly on what has happened so far). ` +
      `${spoilerRule}` +
      spokenHint
    const parts = [`Book: ${book.title}${book.author ? ` by ${book.author}` : ""}`]
    if (cachedChapterSummaries.length > 0) {
      parts.push("Story so far:\n" + cachedChapterSummaries.map((c) => `- ${c.title}: ${c.summary}`).join("\n"))
    }
    if (slice?.recentText) parts.push(`Recent passage up to current position:\n${slice.recentText}`)
    parts.push(`Selected passage to explain:\n"${selectedText}"`)
    if (cleanQuestion) parts.push(`Reader's note: ${cleanQuestion}`)
    userPrompt = parts.join("\n\n")
  } else {
    // Free question about the book so far
    system =
      `You are Lectern, a spoiler-free reading companion answering questions about a book in ${langName}. ` +
      `${spoilerRule}` +
      spokenHint
    const parts = [`Book: ${book.title}${book.author ? ` by ${book.author}` : ""}`]
    if (position) {
      parts.push(`Current position: ${position.chapterTitle} (${Math.round(position.progress * 100)}% through the book)`)
    }
    if (cachedChapterSummaries.length > 0) {
      parts.push("Story so far (completed chapters):\n" + cachedChapterSummaries.map((c) => `- ${c.title}: ${c.summary}`).join("\n"))
    }
    if (slice?.currentChapterText) {
      const chText =
        slice.currentChapterText.length > MAX_CHAPTER_CONTEXT_CHARS
          ? "…" + slice.currentChapterText.slice(-MAX_CHAPTER_CONTEXT_CHARS)
          : slice.currentChapterText
      parts.push(`Current section up to reader's position:\n${chText}`)
    } else if (slice?.recentText) {
      parts.push(`Recent text up to reader's position:\n${slice.recentText}`)
    }
    if (selectedText) parts.push(`Quoted passage:\n"${selectedText}"`)
    parts.push(`Question: ${cleanQuestion || "Explain this passage."}`)
    userPrompt = parts.join("\n\n")
  }

  const messages = [...sanitizeHistory(history), { role: "user", content: userPrompt }]

  if (user) checkBudgetFn(user)
  const res = await completeFn({
    system,
    messages,
    maxTokens: normFormat === "spoken" ? 600 : 1500,
    temperature: normMode === "translate" ? 0.1 : 0.3,
    signal,
  })

  await recordUsageFn({
    user,
    feature: "ask",
    inputTokens: res.usage?.inputTokens ?? 0,
    outputTokens: res.usage?.outputTokens ?? 0,
  })

  const answer = String(res.text ?? "").trim()
  if (!answer) {
    throw new HttpError(502, "AI provider returned an empty answer")
  }

  return {
    answer,
    mode: normMode,
    format: normFormat,
    language: langCode,
    spoilerSafe,
    warning,
    model: res.model,
    position,
  }
}
