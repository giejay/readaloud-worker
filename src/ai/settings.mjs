// Persistent AI configuration stored in DATA_DIR/ai-settings.json.
// Admin configures provider, key, model, feature toggles, access and limits
// once in the sidecar web UI; the mobile app never holds API keys.

import { existsSync, readFileSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { HttpError } from "../http-error.mjs"
import { config } from "../config.mjs"

export const PROVIDERS = ["openai", "anthropic", "gemini"]
export const ACCESS_LEVELS = ["everyone", "admins"]
export const PREBUILD_MODES = ["off", "in-progress", "all"]
export const FEATURE_NAMES = ["recap", "xray", "ask", "recommend"]

export const DEFAULT_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
}

export function defaultAiSettings() {
  return {
    enabled: false,
    provider: "openai",
    baseUrl: DEFAULT_BASE_URLS.openai,
    apiKey: "",
    model: "",
    embeddingModel: "",
    features: {
      recap: true,
      xray: true,
      ask: true,
      recommend: true,
    },
    access: "everyone",
    dailyTokenBudget: 0, // 0 = unlimited, per user per UTC day
    prebuildSummaries: "off",
    allowNoEpubRecap: false,
    recapAfterDays: 3,
  }
}

let settingsFile = join(config.dataDir, "ai-settings.json")
let settings = defaultAiSettings()
let saving = Promise.resolve()

/** Override storage location (for tests). */
export function setSettingsPath(filePath) {
  settingsFile = filePath
  settings = defaultAiSettings()
}

function normalizeUrl(raw, fallback) {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "")
  if (!trimmed) return fallback
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, `invalid baseUrl: "${trimmed}"`)
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new HttpError(400, "baseUrl must use http or https")
  }
  return trimmed
}

function urlOrigin(url) {
  try {
    return new URL(url).origin
  } catch {
    return ""
  }
}

function normalizeSettings(input, base = defaultAiSettings()) {
  const next = {
    ...base,
    features: { ...base.features },
  }
  const prevProvider = base.provider
  const prevOrigin = urlOrigin(base.baseUrl)

  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled)

  if (input.provider !== undefined) {
    if (!PROVIDERS.includes(input.provider)) {
      throw new HttpError(400, `provider must be one of: ${PROVIDERS.join(", ")}`)
    }
    const changed = input.provider !== next.provider
    next.provider = input.provider
    if (changed && input.baseUrl === undefined) {
      next.baseUrl = DEFAULT_BASE_URLS[next.provider]
    }
  }

  if (input.baseUrl !== undefined) {
    next.baseUrl = normalizeUrl(input.baseUrl, DEFAULT_BASE_URLS[next.provider])
  } else if (!next.baseUrl) {
    next.baseUrl = DEFAULT_BASE_URLS[next.provider]
  }

  const targetChanged = next.provider !== prevProvider || urlOrigin(next.baseUrl) !== prevOrigin

  if (typeof input.apiKey === "string" && input.apiKey.trim() !== "") {
    next.apiKey = input.apiKey.trim()
  } else if (input.clearApiKey === true || targetChanged) {
    // Never forward a saved API key to a different provider or origin
    next.apiKey = ""
  }

  if (input.model !== undefined) next.model = String(input.model ?? "").trim()
  if (input.embeddingModel !== undefined) next.embeddingModel = String(input.embeddingModel ?? "").trim()

  if (input.features && typeof input.features === "object") {
    for (const name of FEATURE_NAMES) {
      if (input.features[name] !== undefined) next.features[name] = Boolean(input.features[name])
    }
  }

  if (input.access !== undefined) {
    if (!ACCESS_LEVELS.includes(input.access)) {
      throw new HttpError(400, `access must be one of: ${ACCESS_LEVELS.join(", ")}`)
    }
    next.access = input.access
  }

  if (input.dailyTokenBudget !== undefined) {
    const budget = Number(input.dailyTokenBudget)
    if (!Number.isFinite(budget) || budget < 0) {
      throw new HttpError(400, "dailyTokenBudget must be a non-negative number")
    }
    next.dailyTokenBudget = Math.floor(budget)
  }

  if (input.prebuildSummaries !== undefined) {
    if (!PREBUILD_MODES.includes(input.prebuildSummaries)) {
      throw new HttpError(400, `prebuildSummaries must be one of: ${PREBUILD_MODES.join(", ")}`)
    }
    next.prebuildSummaries = input.prebuildSummaries
  }

  if (input.allowNoEpubRecap !== undefined) next.allowNoEpubRecap = Boolean(input.allowNoEpubRecap)

  if (input.recapAfterDays !== undefined) {
    const days = Number(input.recapAfterDays)
    if (!Number.isFinite(days) || days < 0 || days > 365) {
      throw new HttpError(400, "recapAfterDays must be between 0 and 365")
    }
    next.recapAfterDays = Math.floor(days)
  }

  return next
}

export function loadAiSettings() {
  if (!existsSync(settingsFile)) {
    settings = defaultAiSettings()
    return settings
  }
  try {
    const raw = JSON.parse(readFileSync(settingsFile, "utf-8"))
    settings = normalizeSettings(raw, defaultAiSettings())
  } catch (error) {
    console.warn("Could not read ai-settings.json, using defaults:", error.message)
    settings = defaultAiSettings()
  }
  return settings
}

export function getAiSettings() {
  return settings
}

/** Merges an unsaved patch (e.g. from the Settings "Test" button) without persisting. */
export function mergeAiSettings(patch = {}) {
  return normalizeSettings(patch, settings)
}

export async function saveAiSettings(patch) {
  const next = normalizeSettings(patch, settings)
  const payload = JSON.stringify(next, null, 2)
  const target = settingsFile
  const write = async () => {
    await mkdir(join(target, ".."), { recursive: true })
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, payload)
    await rename(tmp, target)
  }
  const run = saving.then(write, write)
  saving = run.catch(() => {})
  await run
  settings = next
  return settings
}

function maskKey(key) {
  if (!key) return ""
  if (key.length <= 4) return "••••"
  return `••••${key.slice(-4)}`
}

/** Settings safe to return to the admin UI (never exposes the raw API key). */
export function publicAiSettings(s = settings) {
  const { apiKey, ...rest } = s
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
    apiKeyHint: maskKey(apiKey),
    configured: isConfigured(s),
  }
}

/** Whether a provider and model are configured enough to make requests. */
export function isConfigured(s = settings) {
  if (!s.provider || !s.model || !s.baseUrl) return false
  // Local OpenAI-compatible servers (Ollama, LM Studio) don't always require an API key
  if (s.provider !== "openai" && !s.apiKey) return false
  return true
}

export function userCanUseAi(user, s = settings) {
  if (!user) return false
  if (s.access === "admins") return ["root", "admin"].includes(user.type)
  return true
}

/** Status returned by GET /ai/status so the app knows what to show. */
export function aiStatusForUser(user, s = settings) {
  const configured = isConfigured(s)
  const allowed = userCanUseAi(user, s)
  const active = Boolean(s.enabled && configured && allowed)
  return {
    enabled: Boolean(s.enabled),
    configured,
    allowed,
    active,
    features: {
      recap: active && s.features.recap,
      xray: active && s.features.xray,
      ask: active && s.features.ask,
      recommend: active && s.features.recommend,
    },
    recapAfterDays: s.recapAfterDays,
    allowNoEpubRecap: s.allowNoEpubRecap,
  }
}

/** Throws an appropriate HttpError if AI or a specific feature isn't available to this user. */
export function requireAiAccess(user, feature) {
  if (!settings.enabled) throw new HttpError(503, "AI features are turned off")
  if (!isConfigured(settings)) throw new HttpError(503, "AI provider is not configured")
  if (!userCanUseAi(user, settings)) throw new HttpError(403, "AI features are restricted to admins")
  if (feature && !settings.features[feature]) {
    throw new HttpError(403, `AI feature "${feature}" is turned off`)
  }
}
