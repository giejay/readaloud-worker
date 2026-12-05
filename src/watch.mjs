// The watcher: every WATCH_INTERVAL minutes it looks at the API key user's
// recently played books (across all libraries) and makes sure each one has an
// up-to-date read-along, queueing builds for those that don't, most recently
// played first. Skips and the last scan are saved to DATA_DIR/watch.json.
//
// A book that failed (or whose build was cancelled) is not queued again until
// its epub or audio changes, or someone presses Retry; otherwise one broken
// book would take the CPU every interval.

import { existsSync, readFileSync } from "node:fs"
import { mkdir, rename, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { describeItem, getItem, getItemsInProgress, getLibraries, HttpError } from "./abs.mjs"
import { config } from "./config.mjs"
import { cancel, enqueue, listJobs, onJobFinished, PRIORITY, queuedJobs, reorder, runningJob } from "./jobs.mjs"
import { readaloudPathFor, readExistingSync, sourceFingerprint } from "./pipeline.mjs"

const WATCHER = { id: "watcher", username: "watcher" }
const stateFile = join(config.dataDir, "watch.json")

const state = {
  lastScanAt: null,
  lastScanError: null,
  /** the watched books from the last scan, most recently played first */
  items: [],
  /** itemId => { title, author, libraryName, skippedAt } */
  skips: {},
}
let scanning = null
let timer = null
let nextScanAt = null
/** read-along path => { mtimeMs, sync }, so a scan doesn't reopen unchanged files */
const syncCache = new Map()

export const watcherEnabled = () => Boolean(config.absApiKey && config.absUrl && config.watchInterval > 0)

function load() {
  if (!existsSync(stateFile)) return
  try {
    Object.assign(state, JSON.parse(readFileSync(stateFile, "utf-8")))
  } catch (error) {
    console.error("watch.json is unreadable, starting fresh:", error.message)
  }
}

let saving = Promise.resolve()

// one write at a time: two at once would race on the same temp file
function save() {
  saving = saving.then(write, write)
  return saving
}

async function write() {
  await mkdir(config.dataDir, { recursive: true })
  const tmp = `${stateFile}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2))
  await rename(tmp, stateFile)
}

async function existingSync(path) {
  const s = await stat(path).catch(() => null)
  if (!s) return null
  const cached = syncCache.get(path)
  if (cached?.mtimeMs === s.mtimeMs) return cached.sync
  const sync = await readExistingSync(path)
  syncCache.set(path, { mtimeMs: s.mtimeMs, sync })
  return sync
}

const activeJobFor = (itemId) => listJobs({ itemId }).find((j) => ["queued", "running"].includes(j.status)) ?? null

/** The book as the pipeline needs it, fetched with the API key. */
async function bookFor(itemId) {
  return describeItem(await getItem(itemId, config.absApiKey))
}

/**
 * Works out where one book stands and queues it when it needs a read-along.
 * Sets entry.state to ready, queued, running, failed, cancelled, unsupported,
 * skipped or error (Audiobookshelf couldn't be asked), with entry.reason.
 */
async function check(entry, rank) {
  Object.assign(entry, { reason: null, checkedAt: new Date().toISOString() })
  if (state.skips[entry.itemId]) {
    entry.state = "skipped"
    return
  }

  let book
  try {
    book = await bookFor(entry.itemId)
  } catch (error) {
    // 422: no epub or no audio; 500: the worker can't see the files
    const unsupported = error instanceof HttpError && [404, 422, 500].includes(error.status)
    Object.assign(entry, { state: unsupported ? "unsupported" : "error", reason: error.message })
    return
  }

  const fingerprint = await sourceFingerprint(book.epubPath, book.tracks).catch(() => null)
  const sync = await existingSync(readaloudPathFor(book.epubPath, book.tracks))
  if (sync && sync.source?.fingerprint === fingerprint) {
    Object.assign(entry, { state: "ready", sentences: sync.items?.length ?? 0, builtAt: sync.createdAt ?? null })
    return
  }

  const active = activeJobFor(entry.itemId)
  if (active) {
    entry.state = active.status
    // keep the watcher's own jobs in last-played order
    if (active.status === "queued" && active.source === "auto" && active.rank !== rank) await reorder(active.id, { rank })
    return
  }

  // a cancelled or failed Rebuild says nothing about whether a normal build would work
  const last = listJobs({ itemId: entry.itemId }).find((j) => !j.force) ?? null
  const sameSources = !last?.fingerprint || last.fingerprint === fingerprint
  if (last && ["failed", "cancelled"].includes(last.status) && sameSources) {
    Object.assign(entry, { state: last.status, reason: last.error ?? (last.status === "cancelled" ? "the build was cancelled" : null) })
    return
  }
  if (last?.status === "done" && sameSources) {
    // built from these very files, yet the read-along doesn't match: don't loop on it
    Object.assign(entry, { state: "failed", reason: "built, but the read-along on disk doesn't match its sources" })
    return
  }

  await enqueue(book, { source: "auto", rank, fingerprint, requestedBy: WATCHER })
  entry.state = "queued"
}

function libraryAllowed(library) {
  if (config.watchLibraries.length === 0) return true
  const wanted = config.watchLibraries.map((l) => l.toLowerCase())
  return wanted.includes(library?.id?.toLowerCase()) || wanted.includes(library?.name?.toLowerCase())
}

/** Looks at the recently played books now. Runs one scan at a time. */
export function scan() {
  if (!watcherEnabled()) return Promise.resolve()
  scanning ??= (async () => {
    try {
      const [inProgress, libraries] = await Promise.all([getItemsInProgress(config.watchLimit), getLibraries()])
      const libraryById = new Map(libraries.map((l) => [l.id, l]))
      const previous = new Map(state.items.map((e) => [e.itemId, e]))
      const items = []
      for (const item of inProgress) {
        const library = libraryById.get(item.libraryId)
        if (item.mediaType !== "book" || !libraryAllowed(library)) continue
        const entry = {
          ...previous.get(item.id),
          itemId: item.id,
          libraryId: item.libraryId,
          libraryName: library?.name ?? null,
          title: item.media?.metadata?.title ?? item.relPath,
          author: item.media?.metadata?.authorName ?? null,
          lastPlayedAt: item.progressLastUpdate ? new Date(item.progressLastUpdate).toISOString() : null,
        }
        await check(entry, items.length)
        items.push(entry)
      }

      // books no longer being listened to (finished, or dropped off the list)
      // don't need a read-along any more: drop the watcher's queued jobs for them
      const watched = new Set(items.map((e) => e.itemId))
      for (const job of queuedJobs()) {
        if (job.source === "auto" && !watched.has(job.itemId)) await cancel(job.id)
      }

      Object.assign(state, { items, lastScanAt: new Date().toISOString(), lastScanError: null })
      const queued = items.filter((e) => e.state === "queued").length
      console.log(`[watch] ${items.length} recently played books: ${queued} queued, ${items.filter((e) => e.state === "ready").length} ready`)
    } catch (error) {
      state.lastScanError = String(error?.message ?? error)
      console.error("[watch] scan failed:", state.lastScanError)
    } finally {
      await save()
      scanning = null
    }
  })()
  return scanning
}

function schedule() {
  clearTimeout(timer)
  const ms = config.watchInterval * 60_000
  nextScanAt = new Date(Date.now() + ms).toISOString()
  timer = setTimeout(async () => {
    await scan()
    schedule()
  }, ms)
}

export function startWatcher() {
  load()
  if (!watcherEnabled()) {
    if (config.watchInterval > 0) console.log("[watch] off: needs ABS_URL and ABS_API_KEY")
    return
  }
  console.log(`[watch] checking recently played books every ${config.watchInterval} min`)
  // a finished build changes the book's state right away, not at the next scan
  onJobFinished(async (job) => {
    const index = state.items.findIndex((e) => e.itemId === job.itemId)
    if (index < 0) return
    await check(state.items[index], index)
    await save()
  })
  setTimeout(() => scan().finally(schedule), 10_000)
  nextScanAt = new Date(Date.now() + 10_000).toISOString()
}

function entryFor(itemId) {
  return state.items.find((e) => e.itemId === itemId) ?? null
}

function requireEntry(itemId) {
  const entry = entryFor(itemId) ?? (state.skips[itemId] && { itemId, ...state.skips[itemId] })
  if (!entry) throw new HttpError(404, "this book isn't in the watch list")
  return entry
}

export async function skip(itemId) {
  const entry = requireEntry(itemId)
  state.skips[itemId] = {
    title: entry.title,
    author: entry.author ?? null,
    libraryName: entry.libraryName ?? null,
    skippedAt: new Date().toISOString(),
  }
  const active = activeJobFor(itemId)
  if (active?.status === "queued") await cancel(active.id)
  if (entryFor(itemId)) entryFor(itemId).state = "skipped"
  await save()
}

export async function unskip(itemId) {
  requireEntry(itemId)
  delete state.skips[itemId]
  const index = state.items.findIndex((e) => e.itemId === itemId)
  if (index >= 0) await check(state.items[index], index)
  await save()
}

/** Moves a queued book to the front (after builds asked for from the app). */
export async function moveToTop(itemId) {
  const active = activeJobFor(itemId)
  if (active?.status !== "queued") throw new HttpError(409, "this book isn't waiting in the queue")
  await reorder(active.id, { priority: Math.max(active.priority ?? 0, PRIORITY.top), rank: -Date.now() })
}

/** Queues a book again (Retry), or rebuilds it even when it is up to date (Rebuild). */
export async function requeue(itemId, { force, user }) {
  requireEntry(itemId)
  const book = await bookFor(itemId)
  const fingerprint = await sourceFingerprint(book.epubPath, book.tracks).catch(() => null)
  const { job } = await enqueue(book, { force, source: "top", rank: -Date.now(), fingerprint, requestedBy: user })
  const entry = entryFor(itemId)
  if (entry) Object.assign(entry, { state: job.status, reason: null })
  await save()
  return job
}

const ETA_MIN_PROGRESS = 0.02

/** Everything the queue page shows. */
export function view() {
  const running = runningJob()
  const queue = queuedJobs()
  const position = new Map(queue.map((j, i) => [j.itemId, i]))
  const meta = new Map(state.items.map((e) => [e.itemId, e]))

  const describeJob = (job) => {
    const entry = meta.get(job.itemId)
    const elapsed = job.startedAt ? (Date.now() - Date.parse(job.startedAt)) / 1000 : 0
    return {
      jobId: job.id,
      itemId: job.itemId,
      title: entry?.title ?? job.title,
      author: entry?.author ?? null,
      libraryName: entry?.libraryName ?? null,
      lastPlayedAt: entry?.lastPlayedAt ?? null,
      source: job.source ?? "manual",
      requestedBy: job.requestedBy?.username ?? null,
      force: Boolean(job.force),
      stage: job.stage,
      progress: job.progress,
      secondsLeft: job.progress > ETA_MIN_PROGRESS ? Math.round(elapsed / job.progress - elapsed) : null,
      watched: meta.has(job.itemId),
    }
  }

  return {
    watching: watcherEnabled(),
    intervalMinutes: config.watchInterval,
    lastScanAt: state.lastScanAt,
    lastScanError: state.lastScanError,
    nextScanAt: watcherEnabled() ? nextScanAt : null,
    scanning: Boolean(scanning),
    running: running ? describeJob(running) : null,
    queue: queue.map(describeJob),
    // watched books that aren't building or waiting: ready, needing attention or skipped
    items: state.items
      .filter((e) => !position.has(e.itemId) && running?.itemId !== e.itemId)
      .map((e) => ({ ...e, state: state.skips[e.itemId] ? "skipped" : e.state })),
    skipped: Object.entries(state.skips)
      .filter(([id]) => !meta.has(id))
      .map(([itemId, s]) => ({ itemId, ...s, state: "skipped" })),
  }
}
