// A one-at-a-time job queue, saved to DATA_DIR/jobs.json so a restart picks up
// where it left off. One book uses all CPU cores, so running two at once would
// only make both slower.
//
// Order: higher priority first (a build asked for from the app, then books
// moved to the top, then the watcher's books), then lower rank (the watcher
// ranks by last played), then oldest first.

import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"

import { makePrimaryEbook, rescanItem } from "./abs.mjs"
import { config } from "./config.mjs"
import { buildInChildProcess } from "./build-process.mjs"
import { readaloudPathFor, readExistingSync, sourceFingerprint } from "./pipeline.mjs"

const KEEP_FINISHED = 200
export const PRIORITY = { auto: 0, top: 1, manual: 2 }
const STAGES = { audio: [0, 0.05], emissions: [0.05, 0.9], align: [0.9, 0.98], write: [0.98, 1] }

const jobsFile = join(config.dataDir, "jobs.json")
/** @type {Map<string, any>} */
const jobs = new Map()
const controllers = new Map()
let running = null
const finishedListeners = []

/** Calls `fn(job)` after every job that ran ends (done, skipped, failed or cancelled). */
export function onJobFinished(fn) {
  finishedListeners.push(fn)
}

const byQueueOrder = (a, b) =>
  (b.priority ?? 0) - (a.priority ?? 0) || (a.rank ?? 0) - (b.rank ?? 0) || a.createdAt.localeCompare(b.createdAt)

/** Queued jobs in the order they will run. */
export function queuedJobs() {
  return [...jobs.values()].filter((j) => j.status === "queued").sort(byQueueOrder)
}

export function runningJob() {
  return running
}

function formatDuration(seconds) {
  const m = Math.round(seconds / 60)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

export function loadJobs() {
  if (!existsSync(jobsFile)) return
  for (const job of JSON.parse(readFileSync(jobsFile, "utf-8"))) {
    // a job that was running when the worker stopped starts over
    if (job.status === "running") Object.assign(job, { status: "queued", stage: null, progress: 0 })
    jobs.set(job.id, job)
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
  const finished = [...jobs.values()].filter((j) => !["queued", "running"].includes(j.status))
  for (const old of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) jobs.delete(old.id)
  const tmp = `${jobsFile}.tmp`
  await writeFile(tmp, JSON.stringify([...jobs.values()], null, 2))
  await rename(tmp, jobsFile)
}

export function publicJob(job) {
  const { book: _book, ...rest } = job
  return rest
}

export function listJobs(filter = {}) {
  return [...jobs.values()]
    .filter((j) => !filter.itemId || j.itemId === filter.itemId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function getJob(id) {
  return jobs.get(id) ?? null
}

/**
 * Queues a book, or returns the job that's already queued or running for it
 * (raised to this priority when that's higher). `source` is "manual" (asked
 * for by someone) or "auto" (the watcher); `rank` orders jobs of one priority.
 */
export async function enqueue(book, { force = false, requestedBy, source = "manual", rank = 0, fingerprint = null }) {
  const priority = PRIORITY[source] ?? PRIORITY.manual
  const active = [...jobs.values()].find(
    (j) => j.itemId === book.itemId && ["queued", "running"].includes(j.status),
  )
  if (active) {
    if (priority > (active.priority ?? 0)) {
      Object.assign(active, { priority, source, requestedBy })
      await save()
    }
    return { job: active, created: false }
  }

  // every job records the files it starts from (also those asked for from the
  // app), so the watcher can tell when the EPUB or audio changed since
  fingerprint ??= await sourceFingerprint(book.epubPath, book.tracks).catch(() => null)
  const job = {
    id: randomUUID(),
    itemId: book.itemId,
    title: book.title,
    status: "queued",
    stage: null,
    progress: 0,
    force,
    requestedBy,
    source,
    priority,
    rank,
    // the epub and audio this job started from, so the watcher can tell
    // whether a failed book has changed since
    fingerprint,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    outputPath: readaloudPathFor(book.epubPath, book.tracks),
    result: null,
    error: null,
    book,
  }
  jobs.set(job.id, job)
  await save()
  void pump()
  return { job, created: true }
}

/** Changes where a queued job sits: `{ priority, rank }`. */
export async function reorder(id, { priority, rank }) {
  const job = jobs.get(id)
  if (!job || job.status !== "queued") return null
  if (priority !== undefined) job.priority = priority
  if (rank !== undefined) job.rank = rank
  await save()
  return job
}

export async function cancel(id) {
  const job = jobs.get(id)
  if (!job) return null
  if (job.status === "queued") {
    Object.assign(job, { status: "cancelled", finishedAt: new Date().toISOString() })
    await save()
  } else if (job.status === "running") {
    controllers.get(id)?.abort(new Error("cancelled"))
  }
  return job
}

async function runJob(job) {
  const { book } = job
  const controller = new AbortController()
  controllers.set(job.id, controller)
  Object.assign(job, { status: "running", startedAt: new Date().toISOString(), error: null })
  await save()
  let lastSaved = 0
  let lastLoggedStep = 0
  const started = Date.now()

  try {
    if (!job.force) {
      const existing = await readExistingSync(job.outputPath)
      const fingerprint = await sourceFingerprint(book.epubPath, book.tracks)
      if (existing?.source?.fingerprint === fingerprint) {
        Object.assign(job, {
          status: "skipped",
          progress: 1,
          result: {
            reason: "an up-to-date read-along already exists",
            sentences: existing.items?.length ?? 0,
            // still make sure it's the primary ebook, e.g. for read-alongs built before this existed
            primary: await makePrimaryEbook(job.itemId, basename(job.outputPath)).catch((e) => ({ skipped: e.message })),
          },
        })
        return
      }
    }

    // in a child process, so the server keeps answering while the CPU is busy
    const result = await buildInChildProcess({
      ...book,
      outputPath: job.outputPath,
      workDir: join(config.dataDir, "work", job.itemId),
      ctcModel: config.ctcModel,
      defaultLanguage: config.defaultLanguage,
      ctcDevice: config.ctcDevice,
      signal: controller.signal,
      log: (msg) => console.log(`[${job.title}] ${msg}`),
      onProgress: (stage, p) => {
        const [from, to] = STAGES[stage] ?? [0, 1]
        job.stage = stage
        job.progress = +(from + (to - from) * p).toFixed(3)
        // a log line every 5%, with a rough time left (the emissions stage dominates
        // and moves at a steady pace, so elapsed / progress is a fair estimate)
        const step = Math.floor(job.progress * 20)
        if (step > lastLoggedStep) {
          lastLoggedStep = step
          const elapsed = (Date.now() - started) / 1000
          const left = job.progress > 0.02 ? elapsed / job.progress - elapsed : null
          console.log(
            `[${job.title}] ${stage} ${Math.round(job.progress * 100)}%` +
              (left === null ? "" : `, about ${formatDuration(left)} left`),
          )
        }
        // keep the file roughly current without rewriting it on every tick
        if (Date.now() - lastSaved > 5000) {
          lastSaved = Date.now()
          void save()
        }
      },
    })
    result.rescan = await rescanItem(job.itemId).catch((e) => ({ skipped: e.message }))
    // a rebuilt file is a new file to Audiobookshelf, so this runs every time
    if (result.rescan.ok) {
      result.primary = await makePrimaryEbook(job.itemId, basename(job.outputPath)).catch((e) => ({ skipped: e.message }))
    }
    Object.assign(job, { status: "done", progress: 1, result })
    console.log(`[${job.title}] done: ${result.sentences} sentences in ${result.seconds.toFixed(0)}s`)
  } catch (error) {
    const cancelled = controller.signal.aborted
    Object.assign(job, { status: cancelled ? "cancelled" : "failed", error: cancelled ? null : String(error?.message ?? error) })
    if (!cancelled) console.error(`[${job.title}] failed:`, error)
  } finally {
    controllers.delete(job.id)
    job.finishedAt = new Date().toISOString()
    await save()
    for (const fn of finishedListeners) {
      Promise.resolve()
        .then(() => fn(job))
        .catch((e) => console.error("job finished listener failed:", e))
    }
  }
}

async function pump() {
  if (running) return
  while (true) {
    const next = queuedJobs()[0]
    if (!next) break
    running = next
    try {
      await runJob(next)
    } finally {
      running = null
    }
  }
}

export function start() {
  void pump()
}
