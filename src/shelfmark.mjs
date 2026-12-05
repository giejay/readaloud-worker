// Shelfmark (https://github.com/calibrain/shelfmark): finds and downloads an
// EPUB for a book that only has audio, so it can get a read-along.
//
// Nothing downloads on its own: the queue page asks for candidates, someone
// picks one, and only then does the worker ask Shelfmark to download it. The
// finished file is fetched over HTTP (/api/localdownload), so the worker needs
// no access to Shelfmark's download folder.

import { HttpError } from "./abs.mjs"
import { config } from "./config.mjs"

export const shelfmarkEnabled = () => Boolean(config.shelfmarkUrl)

async function shelfmark(path, init = {}) {
  if (!shelfmarkEnabled()) throw new HttpError(404, "SHELFMARK_URL is not configured")
  const headers = { ...init.headers }
  if (config.shelfmarkApiKey) headers.Authorization = `Bearer ${config.shelfmarkApiKey}`
  let res
  try {
    res = await fetch(`${config.shelfmarkUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(init.timeoutMs ?? 90_000) })
  } catch (error) {
    throw new HttpError(502, `Shelfmark can't be reached: ${error?.message ?? error}`)
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(502, "Shelfmark refused the request; check SHELFMARK_API_KEY")
  return res
}

async function shelfmarkJson(path, init) {
  const res = await shelfmark(path, init)
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new HttpError(502, `Shelfmark: ${body?.error ?? `answered ${res.status}`}`)
  return body
}

// --- matching -------------------------------------------------------------

const normalize = (s) =>
  String(s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\.(epub|mobi|azw3|pdf)$/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()

const words = (s) => new Set(normalize(s).split(" ").filter((w) => w.length > 1))

/** How well a search result matches the audiobook, 0..1. */
function score(result, { title, author }) {
  const want = words(title)
  const got = words(`${result.title ?? ""} ${result.subtitle ?? ""}`)
  if (want.size === 0) return 0
  let hits = 0
  for (const w of want) if (got.has(w)) hits++
  // the share of the audiobook's title found, minus a little for extra words
  // ("Heroes (The Mythos Volumes, Book 2)" contains "Mythos" too)
  const extra = [...got].filter((w) => !want.has(w)).length
  let s = hits / want.size - Math.min(0.3, extra * 0.04)
  if (normalize(result.title) === normalize(title)) s += 0.2
  const authors = (result.authors ?? []).map(normalize).join(" ")
  const surname = normalize(author).split(" ").at(-1)
  if (surname && authors.includes(surname)) s += 0.3
  else if (author) s -= 0.4
  return Math.max(0, Math.min(1, s / 1.5))
}

const describeBook = (b, s) => ({
  provider: b.provider,
  bookId: String(b.provider_id),
  title: b.title,
  authors: b.authors ?? [],
  year: b.publish_year ?? null,
  series: b.series_name ? `${b.series_name}${b.series_position ? ` #${b.series_position}` : ""}` : null,
  score: Math.round(s * 100) / 100,
})

/** Releases Shelfmark finds for one book, EPUBs only, in Shelfmark's own order. */
async function releasesFor(book, language) {
  const query = new URLSearchParams({ provider: book.provider, book_id: book.bookId, content_type: "ebook" })
  if (language) query.set("languages", language)
  const body = await shelfmarkJson(`/api/releases?${query}`, { timeoutMs: 120_000 })
  return (body.releases ?? []).filter((r) => String(r.format ?? "").toLowerCase() === "epub" && r.source && r.source_id)
}

const describeRelease = (r) => ({
  source: r.source,
  sourceId: String(r.source_id),
  title: r.title ?? null,
  format: r.format ?? null,
  size: r.size ?? null,
  language: r.language ?? null,
})

/** itemId => { releases: Map<sourceId, release>, at } of the last lookup, to download from */
const lookups = new Map()

/**
 * Looks for EPUBs of a book: the best-matching book in Shelfmark's metadata
 * search, its EPUB releases, and the other books the search found (to pick
 * instead when the match is wrong). With provider and bookId, takes that book.
 */
export async function findEbooks(itemId, { title, author, language }, { provider, bookId } = {}) {
  const query = [title, author].filter(Boolean).join(" ")
  const search = await shelfmarkJson(`/api/metadata/search?${new URLSearchParams({ query })}`)
  const books = (search.books ?? [])
    .map((b) => describeBook(b, score(b, { title, author })))
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
  const chosen = provider && bookId ? books.find((b) => b.provider === provider && b.bookId === String(bookId)) ?? { provider, bookId: String(bookId), title: null, authors: [] } : books[0]
  if (!chosen) return { query, book: null, alternatives: [], releases: [] }

  const releases = await releasesFor(chosen, language)
  lookups.set(itemId, { releases: new Map(releases.map((r) => [String(r.source_id), r])), at: Date.now() })
  return {
    query,
    book: chosen,
    alternatives: books.filter((b) => b !== chosen),
    releases: releases.slice(0, 10).map(describeRelease),
  }
}

/** Asks Shelfmark to download one of the releases found for this book. Returns the task id. */
export async function startDownload(itemId, sourceId) {
  const release = lookups.get(itemId)?.releases.get(String(sourceId))
  if (!release) throw new HttpError(409, "look the book up again first; this release isn't in the last results")
  await shelfmarkJson("/api/releases/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(release),
  })
  lookups.delete(itemId)
  return { taskId: String(release.source_id), release: describeRelease(release) }
}

const STATES = ["queued", "resolving", "locating", "downloading", "complete", "error", "cancelled"]

/** Where Shelfmark's downloads stand: taskId => { state, progress, message } */
export async function downloadStates() {
  const status = await shelfmarkJson("/api/status")
  const out = new Map()
  for (const state of STATES) {
    for (const [taskId, task] of Object.entries(status?.[state] ?? {})) {
      out.set(taskId, {
        state,
        progress: typeof task?.progress === "number" ? task.progress : null,
        message: task?.status_message ?? task?.last_error_message ?? null,
      })
    }
  }
  return out
}

/** The finished file of a download, as a Response with a body. */
export async function fetchDownload(taskId) {
  const res = await shelfmark(`/api/localdownload?${new URLSearchParams({ id: taskId })}`, { timeoutMs: 300_000 })
  if (!res.ok) throw new HttpError(502, `Shelfmark has no file for this download (${res.status})`)
  return res
}
