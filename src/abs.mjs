// The few Audiobookshelf API calls the worker needs.

import { existsSync } from "node:fs"

import { config, toWorkerPath } from "./config.mjs"
import { HttpError } from "./http-error.mjs"

export { HttpError }
const READALOUD_SUFFIX = ".readaloud.epub"

async function absFetch(path, token, init = {}) {
  if (!config.absUrl) throw new HttpError(500, "ABS_URL is not configured")
  const res = await fetch(`${config.absUrl}${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  })
  return res
}

const userCache = new Map() // token => { user, until }

/** The Audiobookshelf user a token belongs to; throws 401 when it's not valid. */
export async function authenticate(token) {
  if (!token) throw new HttpError(401, "missing Authorization: Bearer <Audiobookshelf token>")
  const cached = userCache.get(token)
  if (cached && cached.until > Date.now()) return cached.user
  const res = await absFetch("/api/me", token)
  if (res.status === 401 || res.status === 403) throw new HttpError(401, "Audiobookshelf rejected this token")
  if (!res.ok) throw new HttpError(502, `Audiobookshelf /api/me returned ${res.status}`)
  const me = await res.json()
  const user = { id: me.id, username: me.username, type: me.type }
  userCache.set(token, { user, until: Date.now() + 5 * 60_000 })
  return user
}

export async function getItem(itemId, token) {
  const res = await absFetch(`/api/items/${encodeURIComponent(itemId)}?expanded=1`, token)
  if (res.status === 404) throw new HttpError(404, `no item ${itemId}, or this user can't see it`)
  if (!res.ok) throw new HttpError(502, `Audiobookshelf returned ${res.status} for item ${itemId}`)
  return res.json()
}

/** Asks Audiobookshelf to rescan one item; needs an admin key. */
export async function rescanItem(itemId) {
  if (!config.absApiKey) return { skipped: "no ABS_API_KEY configured" }
  const res = await absFetch(`/api/items/${encodeURIComponent(itemId)}/scan`, config.absApiKey, { method: "POST" })
  if (!res.ok) return { skipped: `Audiobookshelf returned ${res.status}` }
  return { ok: true }
}

/**
 * Makes the read-along the book's primary ebook, so the app downloads it for
 * offline use and every reader saves positions in the same file. The original
 * epub stays as a supplementary ebook. Needs ABS_API_KEY and a rescan first.
 */
export async function makePrimaryEbook(itemId, filename) {
  if (!config.absApiKey) return { skipped: "no ABS_API_KEY configured" }
  if (!config.makePrimary) return { skipped: "MAKE_PRIMARY is off" }
  const item = await getItem(itemId, config.absApiKey)
  const file = (item.libraryFiles ?? []).find((f) => f.fileType === "ebook" && f.metadata?.filename === filename)
  if (!file) return { skipped: "Audiobookshelf doesn't list the read-along yet" }
  if (item.media?.ebookFile?.ino === file.ino) return { ok: true, already: true }
  // this endpoint toggles: a supplementary ebook becomes the primary one
  const res = await absFetch(
    `/api/items/${encodeURIComponent(itemId)}/ebook/${encodeURIComponent(file.ino)}/status`,
    config.absApiKey,
    { method: "PATCH" },
  )
  if (!res.ok) return { skipped: `Audiobookshelf returned ${res.status}` }
  return { ok: true }
}

/** The API key user's recently played (unfinished) items, newest first, across all libraries. */
export async function getItemsInProgress(limit) {
  const res = await absFetch(`/api/me/items-in-progress?limit=${limit}`, config.absApiKey)
  if (!res.ok) throw new HttpError(502, `Audiobookshelf items-in-progress returned ${res.status}`)
  return (await res.json()).libraryItems ?? []
}

/** All libraries the API key user can see: [{ id, name, mediaType }]. */
export async function getLibraries(token = config.absApiKey) {
  const res = await absFetch("/api/libraries", token)
  if (!res.ok) throw new HttpError(502, `Audiobookshelf libraries returned ${res.status}`)
  return ((await res.json()).libraries ?? []).map((l) => ({ id: l.id, name: l.name, mediaType: l.mediaType }))
}

/** Full /api/me payload for a caller (includes mediaProgress for taste signals). */
export async function getUserProfile(token) {
  const res = await absFetch("/api/me", token)
  if (res.status === 401 || res.status === 403) throw new HttpError(401, "Audiobookshelf rejected this token")
  if (!res.ok) throw new HttpError(502, `Audiobookshelf /api/me returned ${res.status}`)
  return res.json()
}

/** Fetches all items in one library using the caller's token (paginated). */
export async function getLibraryItems(libraryId, token) {
  const items = []
  const limit = 200
  let page = 0
  while (true) {
    const res = await absFetch(`/api/libraries/${encodeURIComponent(libraryId)}/items?limit=${limit}&page=${page}`, token)
    if (!res.ok) throw new HttpError(502, `Audiobookshelf library items returned ${res.status}`)
    const data = await res.json()
    const batch = data.results ?? []
    items.push(...batch)
    const total = Number(data.total ?? items.length)
    if (batch.length < limit || items.length >= total) break
    page++
  }
  return items
}

/** A book's cover image as a fetch Response (for the queue page), via the API key. */
export function fetchCover(itemId) {
  return absFetch(`/api/items/${encodeURIComponent(itemId)}/cover?width=120`, config.absApiKey)
}

async function tokenResponse(res) {
  if (res.status === 401 || res.status === 403) throw new HttpError(401, "Audiobookshelf rejected the login")
  if (res.status === 429) throw new HttpError(429, "too many login attempts; wait a minute")
  if (!res.ok) throw new HttpError(502, `Audiobookshelf returned ${res.status}`)
  const { user } = await res.json()
  if (!user?.accessToken) throw new HttpError(502, "this Audiobookshelf version doesn't return access tokens")
  return {
    accessToken: user.accessToken,
    refreshToken: user.refreshToken ?? null,
    user: { id: user.id, username: user.username, type: user.type },
  }
}

/** Logs in to Audiobookshelf with a username and password, for the queue page. */
export async function login(username, password) {
  if (!config.absUrl) throw new HttpError(500, "ABS_URL is not configured")
  const res = await fetch(`${config.absUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-return-tokens": "true" },
    body: JSON.stringify({ username, password }),
  })
  return tokenResponse(res)
}

/** Trades a refresh token for a new access token (and refresh token). */
export async function refresh(refreshToken) {
  if (!config.absUrl) throw new HttpError(500, "ABS_URL is not configured")
  const res = await fetch(`${config.absUrl}/auth/refresh`, {
    method: "POST",
    headers: { "x-refresh-token": refreshToken, "x-return-tokens": "true" },
  })
  return tokenResponse(res)
}

const isReadaloud = (p) => p.toLowerCase().endsWith(READALOUD_SUFFIX)
// Storyteller keeps its pre-upgrade originals as "<name>_epub2.epub"
const isBackup = (p) => /_epub[23]\.epub$/i.test(p)

const LANGUAGE_NAMES = {
  english: "en", dutch: "nl", nederlands: "nl", german: "de", deutsch: "de",
  french: "fr", spanish: "es", italian: "it", portuguese: "pt", catalan: "ca",
  arabic: "ar", armenian: "hy", icelandic: "is", faroese: "fo",
}

export function normalizeLanguage(value) {
  if (!value) return null
  const v = String(value).trim().toLowerCase()
  if (LANGUAGE_NAMES[v]) return LANGUAGE_NAMES[v]
  try {
    return new Intl.Locale(v.replace("_", "-")).language
  } catch {
    return null
  }
}

/**
 * Turns an expanded Audiobookshelf item into pipeline input, with paths as
 * this container sees them. Throws 422 when the book can't get a read-along.
 */
export function describeItem(item) {
  if (item.mediaType !== "book") throw new HttpError(422, "only books can get a read-along")
  const media = item.media

  const epubCandidates = [
    media.ebookFile?.metadata?.path,
    ...(item.libraryFiles ?? []).filter((f) => f.fileType === "ebook").map((f) => f.metadata?.path),
  ].filter((p) => p && p.toLowerCase().endsWith(".epub") && !isReadaloud(p) && !isBackup(p))
  const epub = epubCandidates[0]
  if (!epub) throw new HttpError(422, "this book has no epub (other ebook formats are not supported)", "no-epub")

  const absTracks = media.tracks ?? []
  if (absTracks.length === 0) throw new HttpError(422, "this book has no audio")
  const tracks = absTracks.map((t) => ({
    path: toWorkerPath(t.metadata.path),
    startOffset: t.startOffset,
    duration: t.duration,
  }))

  const epubPath = toWorkerPath(epub)
  const pairs = [[epub, epubPath], ...absTracks.map((t, i) => [t.metadata.path, tracks[i].path])]
  for (const [absPath, workerPath] of pairs) {
    if (!existsSync(workerPath)) {
      throw new HttpError(
        500,
        `the worker can't see ${workerPath} (Audiobookshelf path ${absPath}); check the volume mount and PATH_MAP`,
      )
    }
  }

  return {
    itemId: item.id,
    title: media.metadata?.title ?? item.relPath,
    epubPath,
    tracks,
    chapters: (media.chapters ?? []).map((c) => ({ start: c.start, end: c.end, title: c.title })),
    // null when Audiobookshelf has none: the build then reads the EPUB's own
    language: normalizeLanguage(media.metadata?.language),
  }
}

/**
 * Turns an expanded Audiobookshelf item into AI-companion metadata. Unlike
 * describeItem(), audio is optional and a read-along EPUB is preferred when
 * present (it carries sentence ids and sync.json). Returns epubPath: null for
 * audio-only items so callers can decide whether to fall back.
 */
export function describeBookForAi(item) {
  if (item.mediaType !== "book") throw new HttpError(422, "AI features are only available for books")
  const media = item.media ?? {}
  const meta = media.metadata ?? {}

  const allEpubs = [
    media.ebookFile?.metadata?.path,
    ...(item.libraryFiles ?? []).filter((f) => f.fileType === "ebook").map((f) => f.metadata?.path),
  ].filter((p, i, arr) => p && p.toLowerCase().endsWith(".epub") && !isBackup(p) && arr.indexOf(p) === i)

  // Prefer the read-along EPUB (has sentence spans and sync.json), else any EPUB
  const readaloud = allEpubs.find((p) => isReadaloud(p))
  const plain = allEpubs.find((p) => !isReadaloud(p))
  const chosenAbs = readaloud ?? plain ?? null
  let epubPath = chosenAbs ? toWorkerPath(chosenAbs) : null
  if (epubPath && !existsSync(epubPath)) {
    // Fall back to the other EPUB if one isn't visible at the mapped path
    const alt = readaloud && plain ? toWorkerPath(plain) : null
    if (alt && existsSync(alt)) {
      epubPath = alt
    } else {
      throw new HttpError(
        500,
        `the worker can't see ${epubPath} (Audiobookshelf path ${chosenAbs}); check the volume mount and PATH_MAP`,
      )
    }
  }

  return {
    itemId: item.id,
    title: meta.title ?? item.relPath ?? item.id,
    author: meta.authorName ?? (meta.authors ?? []).map((a) => a.name).filter(Boolean).join(", "),
    series: meta.seriesName ?? "",
    description: meta.description ?? "",
    duration: Number(media.duration) || 0,
    language: normalizeLanguage(meta.language),
    epubPath,
    hasReadaloud: Boolean(epubPath && isReadaloud(epubPath)),
  }
}
