// Step-by-step progress for long-running voice requests (Voice Recap / Voice Ask).
//
// A voice request is one blocking HTTP call that only answers once the spoken audio
// is ready. The client passes `progressId=<random id>` with that call and polls
// `GET /voice/progress/:id` meanwhile to see which step the worker is on:
//
//   { step: "loading" | "chapters" | "writing" | "transcribing" | "thinking" | "speech" | "done" | "error",
//     done?, total?, chapterTitle?, startedAt, updatedAt }
//
// Entries live in memory only, belong to the user who started the request, and
// expire shortly after the request ends.

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/
const KEEP_AFTER_END_MS = 60_000
const MAX_AGE_MS = 15 * 60_000
const MAX_ENTRIES = 500

const entries = new Map() // id => { userId, step, ..., startedAt, updatedAt, endedAt }

/** Clear all entries (for tests). */
export function clearProgress() {
  entries.clear()
}

export function isValidProgressId(id) {
  return typeof id === "string" && ID_PATTERN.test(id)
}

function prune(now) {
  for (const [id, e] of entries) {
    if ((e.endedAt && now - e.endedAt > KEEP_AFTER_END_MS) || now - e.startedAt > MAX_AGE_MS) {
      entries.delete(id)
    }
  }
  while (entries.size > MAX_ENTRIES) {
    entries.delete(entries.keys().next().value)
  }
}

/**
 * Returns an `onStep(step, details)` reporter for one request, or a no-op when
 * the client sent no (valid) progress id.
 */
export function createProgressReporter(id, user, now = () => Date.now()) {
  if (!isValidProgressId(id)) return () => {}
  const t = now()
  prune(t)
  // Never let a request take over an id that another user's request is using
  const existing = entries.get(id)
  if (existing && existing.userId !== (user?.id ?? null)) return () => {}
  const entry = { userId: user?.id ?? null, step: "loading", startedAt: t, updatedAt: t, endedAt: null }
  entries.set(id, entry)
  return (step, details = {}) => {
    const at = now()
    entry.step = step
    entry.done = details.done
    entry.total = details.total
    entry.chapterTitle = details.chapterTitle
    entry.updatedAt = at
    if (step === "done" || step === "error") entry.endedAt = at
  }
}

/** Progress for `id`, or null when unknown or started by another user. */
export function getProgress(id, user) {
  if (!isValidProgressId(id)) return null
  prune(Date.now())
  const e = entries.get(id)
  if (!e) return null
  if (e.userId && user?.id !== e.userId) return null
  const out = { step: e.step, startedAt: e.startedAt, updatedAt: e.updatedAt }
  if (Number.isFinite(e.done)) out.done = e.done
  if (Number.isFinite(e.total)) out.total = e.total
  if (e.chapterTitle) out.chapterTitle = e.chapterTitle
  return out
}
