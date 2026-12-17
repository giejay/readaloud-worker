// Persistent AI configuration stored in DATA_DIR/ai-settings.json.
// Admin configures provider, key, model, feature toggles, access and limits
// once in the sidecar web UI; the mobile app never holds API keys.

import { existsSync, readFileSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { HttpError } from "../http-error.mjs"
import { config } from "../config.mjs"
import { parseWyomingUrl } from "./wyoming.mjs"

export const PROVIDERS = ["openai", "anthropic", "gemini"]
export const ACCESS_LEVELS = ["everyone", "admins"]
export const PREBUILD_MODES = ["off", "in-progress", "all"]
export const FEATURE_NAMES = ["recap", "xray", "ask", "recommend"]
export const STT_PROVIDERS = ["off", "wyoming", "openai"]
export const TTS_PROVIDERS = ["device", "wyoming", "openai"]
export const VOICE_ANSWER_LANGUAGES = ["speech", "fixed", "book", "ui"]

export const DEFAULT_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
}

export const DEFAULT_VOICE_URLS = {
  stt: {
    off: "",
    wyoming: "tcp://homeassistant:10300",
    openai: "https://api.groq.com/openai/v1",
  },
  tts: {
    device: "",
    wyoming: "tcp://homeassistant:10200",
    openai: "https://api.openai.com/v1",
  },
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
    voice: {
      answerLanguage: "speech", // "speech" | "fixed" | "book" | "ui"
      language: "", // e.g. "nl" or "en"; empty = book language fallback
      stt: {
        provider: "off", // "off" | "wyoming" | "openai"
        baseUrl: "",
        apiKey: "",
        model: "whisper-large-v3-turbo",
        language: "", // "" = auto-detect
      },
      tts: {
        provider: "device", // "device" | "wyoming" | "openai"
        baseUrl: "",
        apiKey: "",
        model: "tts-1",
        voice: "",
        voicesByLang: {}, // e.g. { nl: "nl_NL-rdh-medium", en: "en_US-lessac-medium" }
        speed: 1.0,
      },
    },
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
    const parsed = new URL(url)
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`
  } catch {
    return ""
  }
}

function normalizeLangCode(raw) {
  const trimmed = String(raw ?? "").trim()
  if (!trimmed) return ""
  try {
    return new Intl.Locale(trimmed.replace("_", "-")).language.toLowerCase()
  } catch {
    throw new HttpError(400, `invalid language code: "${trimmed}"`)
  }
}

function normalizeVoiceEndpoint(provider, raw, fallback) {
  const trimmed = String(raw ?? "").trim()
  if (provider === "off" || provider === "device") return ""
  if (!trimmed) return fallback ? normalizeVoiceEndpoint(provider, fallback, "") : ""
  if (provider === "wyoming") {
    return parseWyomingUrl(trimmed).normalized
  }
  return normalizeUrl(trimmed, fallback)
}

function normalizeVoicesByLang(input, base = {}) {
  if (input === undefined) return { ...base }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "voicesByLang must be an object mapping language codes to voice names")
  }
  const out = {}
  for (const [rawLang, rawVoice] of Object.entries(input)) {
    const voice = String(rawVoice ?? "").trim()
    if (!voice) continue
    const lang = normalizeLangCode(rawLang)
    if (lang) out[lang] = voice
  }
  return out
}

function normalizeVoiceSection(input, base) {
  const defaults = defaultAiSettings().voice
  const prev = {
    ...defaults,
    ...(base || {}),
    stt: { ...defaults.stt, ...(base?.stt || {}) },
    tts: {
      ...defaults.tts,
      ...(base?.tts || {}),
      voicesByLang: { ...(base?.tts?.voicesByLang || {}) },
    },
  }
  if (!input || typeof input !== "object") return prev

  const next = {
    answerLanguage: prev.answerLanguage,
    language: prev.language,
    stt: { ...prev.stt },
    tts: { ...prev.tts, voicesByLang: { ...prev.tts.voicesByLang } },
  }

  if (input.answerLanguage !== undefined) {
    if (!VOICE_ANSWER_LANGUAGES.includes(input.answerLanguage)) {
      throw new HttpError(400, `voice.answerLanguage must be one of: ${VOICE_ANSWER_LANGUAGES.join(", ")}`)
    }
    next.answerLanguage = input.answerLanguage
  }

  if (input.language !== undefined) {
    next.language = normalizeLangCode(input.language)
  }

  if (input.stt && typeof input.stt === "object") {
    const prevProvider = prev.stt.provider
    const prevOrigin = urlOrigin(prev.stt.baseUrl)
    if (input.stt.provider !== undefined) {
      if (!STT_PROVIDERS.includes(input.stt.provider)) {
        throw new HttpError(400, `voice.stt.provider must be one of: ${STT_PROVIDERS.join(", ")}`)
      }
      const changed = input.stt.provider !== next.stt.provider
      next.stt.provider = input.stt.provider
      if (changed && input.stt.baseUrl === undefined) {
        next.stt.baseUrl = DEFAULT_VOICE_URLS.stt[next.stt.provider] || ""
      }
    }
    if (input.stt.baseUrl !== undefined) {
      next.stt.baseUrl = normalizeVoiceEndpoint(next.stt.provider, input.stt.baseUrl, "")
    } else if (next.stt.provider !== "off" && next.stt.baseUrl) {
      next.stt.baseUrl = normalizeVoiceEndpoint(next.stt.provider, next.stt.baseUrl, "")
    } else if (next.stt.provider === "off") {
      next.stt.baseUrl = ""
    }

    const targetChanged = next.stt.provider !== prevProvider || urlOrigin(next.stt.baseUrl) !== prevOrigin
    if (typeof input.stt.apiKey === "string" && input.stt.apiKey.trim() !== "") {
      next.stt.apiKey = input.stt.apiKey.trim()
    } else if (input.stt.clearApiKey === true || targetChanged) {
      next.stt.apiKey = ""
    }

    if (input.stt.model !== undefined) next.stt.model = String(input.stt.model ?? "").trim()
    if (input.stt.language !== undefined) next.stt.language = normalizeLangCode(input.stt.language)
  }

  if (input.tts && typeof input.tts === "object") {
    const prevProvider = prev.tts.provider
    const prevOrigin = urlOrigin(prev.tts.baseUrl)
    if (input.tts.provider !== undefined) {
      if (!TTS_PROVIDERS.includes(input.tts.provider)) {
        throw new HttpError(400, `voice.tts.provider must be one of: ${TTS_PROVIDERS.join(", ")}`)
      }
      const changed = input.tts.provider !== next.tts.provider
      next.tts.provider = input.tts.provider
      if (changed && input.tts.baseUrl === undefined) {
        next.tts.baseUrl = DEFAULT_VOICE_URLS.tts[next.tts.provider] || ""
      }
    }
    if (input.tts.baseUrl !== undefined) {
      next.tts.baseUrl = normalizeVoiceEndpoint(next.tts.provider, input.tts.baseUrl, "")
    } else if (next.tts.provider !== "device" && next.tts.baseUrl) {
      next.tts.baseUrl = normalizeVoiceEndpoint(next.tts.provider, next.tts.baseUrl, "")
    } else if (next.tts.provider === "device") {
      next.tts.baseUrl = ""
    }

    const targetChanged = next.tts.provider !== prevProvider || urlOrigin(next.tts.baseUrl) !== prevOrigin
    if (typeof input.tts.apiKey === "string" && input.tts.apiKey.trim() !== "") {
      next.tts.apiKey = input.tts.apiKey.trim()
    } else if (input.tts.clearApiKey === true || targetChanged) {
      next.tts.apiKey = ""
    }

    if (input.tts.model !== undefined) next.tts.model = String(input.tts.model ?? "").trim()
    if (input.tts.voice !== undefined) next.tts.voice = String(input.tts.voice ?? "").trim()
    if (input.tts.voicesByLang !== undefined) {
      next.tts.voicesByLang = normalizeVoicesByLang(input.tts.voicesByLang, prev.tts.voicesByLang)
    }
    if (input.tts.speed !== undefined) {
      const speed = Number(input.tts.speed)
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) {
        throw new HttpError(400, "voice.tts.speed must be between 0.5 and 2.0")
      }
      next.tts.speed = Math.round(speed * 100) / 100
    }
  }

  return next
}

function normalizeSettings(input, base = defaultAiSettings()) {
  const next = {
    ...base,
    features: { ...base.features },
    voice: normalizeVoiceSection(input.voice, base.voice),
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

/** Settings safe to return to the admin UI (never exposes raw API keys). */
export function publicAiSettings(s = settings) {
  const { apiKey, voice, ...rest } = s
  const { apiKey: sttKey, ...sttRest } = voice?.stt || defaultAiSettings().voice.stt
  const { apiKey: ttsKey, ...ttsRest } = voice?.tts || defaultAiSettings().voice.tts
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
    apiKeyHint: maskKey(apiKey),
    configured: isConfigured(s),
    voice: {
      answerLanguage: voice?.answerLanguage || "speech",
      language: voice?.language || "",
      stt: {
        ...sttRest,
        hasApiKey: Boolean(sttKey),
        apiKeyHint: maskKey(sttKey),
        configured: isSttConfigured(s),
      },
      tts: {
        ...ttsRest,
        hasApiKey: Boolean(ttsKey),
        apiKeyHint: maskKey(ttsKey),
        configured: isTtsConfigured(s),
      },
    },
  }
}

/** Whether a provider and model are configured enough to make requests. */
export function isConfigured(s = settings) {
  if (!s.provider || !s.model || !s.baseUrl) return false
  // Local OpenAI-compatible servers (Ollama, LM Studio) don't always require an API key
  if (s.provider !== "openai" && !s.apiKey) return false
  return true
}

export function isSttConfigured(s = settings) {
  const stt = s?.voice?.stt
  if (!stt || stt.provider === "off") return false
  if (stt.provider === "wyoming") return Boolean(stt.baseUrl)
  if (stt.provider === "openai") return Boolean(stt.baseUrl && stt.model)
  return false
}

export function isTtsConfigured(s = settings) {
  const tts = s?.voice?.tts
  if (!tts || tts.provider === "device") return false
  if (tts.provider === "wyoming") return Boolean(tts.baseUrl)
  if (tts.provider === "openai") return Boolean(tts.baseUrl)
  return false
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
  const sttReady = active && s.features.ask && isSttConfigured(s)
  const ttsReady = active && isTtsConfigured(s)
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
    voice: {
      stt: sttReady,
      tts: ttsReady,
      ttsProvider: ttsReady ? s.voice.tts.provider : "device",
      answerLanguage: s.voice?.answerLanguage || "speech",
      language: s.voice?.language || "",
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
