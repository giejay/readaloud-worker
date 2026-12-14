// Token usage accounting and per-user daily budgets, persisted to
// DATA_DIR/ai-usage.json. Keeps the last 90 UTC days of per-feature and
// per-user totals so admins can see cost drivers at a glance.

import { existsSync, readFileSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { HttpError } from "../http-error.mjs"
import { config } from "../config.mjs"
import { getAiSettings } from "./settings.mjs"

const RETAIN_DAYS = 90

let usageFile = join(config.dataDir, "ai-usage.json")
/** @type {{ days: Record<string, { totals: any, byFeature: Record<string, any>, byUser: Record<string, any> }> }} */
let store = { days: {} }
let saving = Promise.resolve()

/** Override storage location (for tests). */
export function setUsagePath(filePath) {
  usageFile = filePath
  store = { days: {} }
}

export function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10)
}

function emptyBucket() {
  return { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
}

function addToBucket(bucket, inputTokens, outputTokens) {
  const inp = Math.max(0, Math.floor(Number(inputTokens) || 0))
  const out = Math.max(0, Math.floor(Number(outputTokens) || 0))
  bucket.requests += 1
  bucket.inputTokens += inp
  bucket.outputTokens += out
  bucket.totalTokens += inp + out
}

function ensureDay(dayKey) {
  if (!store.days[dayKey]) {
    store.days[dayKey] = { totals: emptyBucket(), byFeature: {}, byUser: {} }
  }
  return store.days[dayKey]
}

function pruneOldDays(now = new Date()) {
  const cutoff = new Date(now.getTime() - RETAIN_DAYS * 86_400_000).toISOString().slice(0, 10)
  for (const key of Object.keys(store.days)) {
    if (key < cutoff) delete store.days[key]
  }
}

export function loadUsage() {
  if (!existsSync(usageFile)) {
    store = { days: {} }
    return store
  }
  try {
    const parsed = JSON.parse(readFileSync(usageFile, "utf-8"))
    store = parsed && typeof parsed.days === "object" ? { days: parsed.days } : { days: {} }
    pruneOldDays()
  } catch (error) {
    console.warn("Could not read ai-usage.json, starting fresh:", error.message)
    store = { days: {} }
  }
  return store
}

function save() {
  const target = usageFile
  const payload = JSON.stringify(store, null, 2)
  const write = async () => {
    await mkdir(join(target, ".."), { recursive: true })
    const tmp = `${target}.tmp`
    await writeFile(tmp, payload)
    await rename(tmp, target)
  }
  saving = saving.then(write, write)
  return saving
}

export function getUserDailyTokens(userId, dayKey = utcDayKey()) {
  return store.days[dayKey]?.byUser?.[userId]?.totalTokens ?? 0
}

/** Throws 429 when a daily token budget is configured and the user has reached it. */
export function checkBudget(user, now = new Date()) {
  const budget = getAiSettings().dailyTokenBudget
  if (!budget || budget <= 0) return { allowed: true, remaining: null }
  const used = getUserDailyTokens(user.id, utcDayKey(now))
  if (used >= budget) {
    throw new HttpError(429, `Daily AI token budget reached (${used.toLocaleString()} / ${budget.toLocaleString()} tokens)`)
  }
  return { allowed: true, remaining: budget - used }
}

export async function recordUsage({ user, feature = "unknown", inputTokens = 0, outputTokens = 0, now = new Date() }) {
  const dayKey = utcDayKey(now)
  const day = ensureDay(dayKey)
  addToBucket(day.totals, inputTokens, outputTokens)

  if (!day.byFeature[feature]) day.byFeature[feature] = emptyBucket()
  addToBucket(day.byFeature[feature], inputTokens, outputTokens)

  if (user?.id) {
    if (!day.byUser[user.id]) {
      day.byUser[user.id] = { username: user.username || user.id, ...emptyBucket() }
    }
    if (user.username) day.byUser[user.id].username = user.username
    addToBucket(day.byUser[user.id], inputTokens, outputTokens)
  }

  pruneOldDays(now)
  await save()
}

function aggregateRange(dayKeys) {
  const totals = emptyBucket()
  const byFeature = {}
  const byUser = {}

  for (const key of dayKeys) {
    const day = store.days[key]
    if (!day) continue
    totals.requests += day.totals.requests
    totals.inputTokens += day.totals.inputTokens
    totals.outputTokens += day.totals.outputTokens
    totals.totalTokens += day.totals.totalTokens

    for (const [feat, b] of Object.entries(day.byFeature ?? {})) {
      if (!byFeature[feat]) byFeature[feat] = emptyBucket()
      byFeature[feat].requests += b.requests
      byFeature[feat].inputTokens += b.inputTokens
      byFeature[feat].outputTokens += b.outputTokens
      byFeature[feat].totalTokens += b.totalTokens
    }

    for (const [uid, b] of Object.entries(day.byUser ?? {})) {
      if (!byUser[uid]) byUser[uid] = { username: b.username || uid, ...emptyBucket() }
      if (b.username) byUser[uid].username = b.username
      byUser[uid].requests += b.requests
      byUser[uid].inputTokens += b.inputTokens
      byUser[uid].outputTokens += b.outputTokens
      byUser[uid].totalTokens += b.totalTokens
    }
  }

  return { totals, byFeature, byUser }
}

/** Summary returned by GET /ai/usage for the admin UI. */
export function getUsageSummary(now = new Date()) {
  const todayKey = utcDayKey(now)
  const keys = Object.keys(store.days).sort()
  const lastNDays = (n) => {
    const cutoff = new Date(now.getTime() - (n - 1) * 86_400_000).toISOString().slice(0, 10)
    return keys.filter((k) => k >= cutoff && k <= todayKey)
  }

  return {
    date: todayKey,
    dailyTokenBudget: getAiSettings().dailyTokenBudget,
    today: aggregateRange([todayKey]),
    last7Days: aggregateRange(lastNDays(7)),
    last30Days: aggregateRange(lastNDays(30)),
    allTime: aggregateRange(keys),
  }
}
