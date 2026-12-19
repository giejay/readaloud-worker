// Voice / Car mode orchestration:
//   - Speech-to-Text (STT) via Wyoming (wyoming-whisper) or OpenAI-compatible HTTP (Groq, Speaches, OpenAI)
//   - Text-to-Speech (TTS) via Wyoming (wyoming-piper) or OpenAI-compatible HTTP (Kokoro-FastAPI, Speaches, OpenAI)
//   - Language matching between spoken question / book / fixed preference / TTS voice
//   - Short-term 5-minute follow-up memory per (userId, itemId) for hands-free follow-ups
//   - Fast spoken fallback when Recap needs to summarize many uncached chapters

import { spawn } from "node:child_process"

import { HttpError } from "../http-error.mjs"
import { answerAsk } from "./ask.mjs"
import { resolvePosition } from "./book-text.mjs"
import { inspectChapterCache, readChapterRecord } from "./chapters.mjs"
import { generateRecap, resolveOutputLanguage } from "./recap.mjs"
import { getAiSettings, isSttConfigured, isTtsConfigured } from "./settings.mjs"
import { checkBudget, recordUsage } from "./usage.mjs"
import { wyomingDescribe, wyomingSynthesize, wyomingTranscribe } from "./wyoming.mjs"

const VOICE_MEMORY_TTL_MS = 5 * 60 * 1000 // 5 minutes
const VOICE_MEMORY_MAX_TURNS = 3 // last 3 Q&A pairs (6 messages)
const VOICE_MEMORY_MAX_ENTRIES = 100
const MAX_AUDIO_BYTES = 16 * 1024 * 1024
const MAX_TTS_CHARS = 12_000
const FFMPEG_TIMEOUT_MS = 30_000
const HTTP_VOICE_TIMEOUT_MS = 45_000
const RECAP_UNCACHED_FAST_THRESHOLD = 5

const voiceMemory = new Map() // `${userId}:${itemId}` => { updatedAt, turns: [{ role, content }] }

// OpenAI / Groq Whisper verbose_json returns full English language names ("dutch", "english", etc.)
const WHISPER_LANGUAGE_NAMES = {
  english: "en",
  dutch: "nl",
  german: "de",
  french: "fr",
  spanish: "es",
  italian: "it",
  portuguese: "pt",
  polish: "pl",
  swedish: "sv",
  norwegian: "no",
  danish: "da",
  finnish: "fi",
  russian: "ru",
  ukrainian: "uk",
  turkish: "tr",
  arabic: "ar",
  japanese: "ja",
  korean: "ko",
  chinese: "zh",
  czech: "cs",
  hungarian: "hu",
  romanian: "ro",
  greek: "el",
  hebrew: "he",
  hindi: "hi",
  indonesian: "id",
  vietnamese: "vi",
}

const PREPARING_NOTICES = {
  en: "I'm preparing your recap for this book in the background. Try asking again in about a minute.",
  nl: "Ik maak je samenvatting voor dit boek op de achtergrond klaar. Probeer het over ongeveer een minuut nog eens.",
  de: "Ich bereite deine Zusammenfassung für dieses Buch im Hintergrund vor. Versuch es in etwa einer Minute noch einmal.",
  fr: "Je prépare ton résumé pour ce livre en arrière-plan. Réessaie dans environ une minute.",
  es: "Estoy preparando tu resumen de este libro en segundo plano. Inténtalo de nuevo en un minuto.",
}

const TEST_TTS_PHRASES = {
  en: "Lectern voice is ready. Enjoy your audiobook.",
  nl: "De stem van Lectern is klaar voor gebruik. Veel luisterplezier.",
  de: "Die Stimme von Lectern ist bereit. Viel Spaß beim Hörbuch.",
  fr: "La voix de Lectern est prête. Bonne écoute.",
  es: "La voz de Lectern está lista. Disfruta de tu audiolibro.",
}

/** Clear in-memory voice follow-up conversations (for tests or settings changes). */
export function clearVoiceMemory() {
  voiceMemory.clear()
}

export function normalizeDetectedLanguage(raw) {
  const cleaned = String(raw ?? "").trim().toLowerCase()
  if (!cleaned) return ""
  if (WHISPER_LANGUAGE_NAMES[cleaned]) return WHISPER_LANGUAGE_NAMES[cleaned]
  try {
    return new Intl.Locale(cleaned.replace("_", "-")).language.toLowerCase()
  } catch {
    return ""
  }
}

/** Strips markdown formatting so TTS engines read clean natural prose. */
export function stripForSpeech(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
}

/** Picks the best configured TTS voice for `language`, falling back to default `tts.voice`. */
export function pickTtsVoice(tts, language) {
  const lang = normalizeDetectedLanguage(language)
  if (lang && tts?.voicesByLang && typeof tts.voicesByLang === "object") {
    const mapped = tts.voicesByLang[lang]
    if (typeof mapped === "string" && mapped.trim()) return mapped.trim()
  }
  return String(tts?.voice ?? "").trim()
}

/**
 * Resolves the output language for a voice response according to `settings.voice.answerLanguage`.
 */
export function resolveVoiceLanguage({
  mode = "ask",
  settings = getAiSettings(),
  spokenLanguage = "",
  bookLanguage = "",
  uiLanguage = "en",
}) {
  const policy = settings?.voice?.answerLanguage || "speech"
  const fixedLang = normalizeDetectedLanguage(settings?.voice?.language)
  const spoken = normalizeDetectedLanguage(spokenLanguage)
  const book = normalizeDetectedLanguage(bookLanguage)
  const ui = normalizeDetectedLanguage(uiLanguage) || "en"

  if (policy === "fixed") return fixedLang || ui
  if (policy === "book") return book || fixedLang || ui
  if (policy === "ui") return ui
  // policy === "speech": match what the user spoke for Ask; for Recap use voice.language || book || ui
  if (mode === "ask" && spoken) return spoken
  return fixedLang || book || ui
}

/**
 * Fast-path WAV parser: if `buffer` is already 16 kHz, 16-bit signed LE, mono PCM WAV,
 * returns the raw PCM `data` slice directly without spawning ffmpeg.
 */
export function extractPcm16kMonoFromWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") return null

  let offset = 12
  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let bitsPerSample = 0
  let dataSlice = null

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = Math.min(buffer.length, start + size)

    if (id === "fmt " && size >= 16 && start + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(start)
      channels = buffer.readUInt16LE(start + 2)
      sampleRate = buffer.readUInt32LE(start + 4)
      bitsPerSample = buffer.readUInt16LE(start + 14)
    } else if (id === "data") {
      dataSlice = buffer.subarray(start, end)
    }

    offset = start + size + (size % 2)
  }

  if (audioFormat === 1 && channels === 1 && sampleRate === 16000 && bitsPerSample === 16 && dataSlice?.length) {
    return Buffer.from(dataSlice)
  }
  return null
}

/** Wraps raw PCM in a minimal RIFF/WAVE header (useful for tests or wav responses). */
export function pcmToWav(pcmBuffer, { rate = 22050, width = 2, channels = 1 } = {}) {
  const byteRate = rate * channels * width
  const blockAlign = channels * width
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + pcmBuffer.length, 4)
  header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii")
  header.writeUInt32LE(16, 16) // PCM fmt chunk size
  header.writeUInt16LE(1, 20) // PCM format
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(width * 8, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(pcmBuffer.length, 40)
  return Buffer.concat([header, pcmBuffer])
}

function runFfmpeg(args, inputBuffer, { signal, timeoutMs = FFMPEG_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let done = false

    const finish = (err, result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
      if (err) reject(err)
      else resolve(result)
    }

    const onAbort = () => {
      child.kill("SIGKILL")
      finish(new HttpError(499, "Audio conversion aborted"))
    }
    if (signal?.aborted) return onAbort()
    if (signal) signal.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(new HttpError(504, "Audio conversion timed out"))
    }, timeoutMs)

    child.stdout.on("data", (chunk) => {
      outBytes += chunk.length
      if (outBytes > MAX_AUDIO_BYTES) {
        child.kill("SIGKILL")
        finish(new HttpError(502, "Converted audio exceeded size limit"))
        return
      }
      outChunks.push(chunk)
    })
    child.stderr.on("data", (chunk) => errChunks.push(chunk))
    child.on("error", (err) => finish(new HttpError(500, `ffmpeg failed: ${err.message}`)))
    child.on("close", (code) => {
      if (code === 0) {
        finish(null, Buffer.concat(outChunks, outBytes))
      } else {
        const stderr = Buffer.concat(errChunks).toString("utf-8").trim()
        finish(new HttpError(502, `ffmpeg exited with code ${code}${stderr ? `: ${stderr}` : ""}`))
      }
    })

    child.stdin.on("error", () => {}) // ignore EPIPE when ffmpeg exits early
    child.stdin.end(inputBuffer)
  })
}

export async function convertToPcm16kMono(inputBuffer, { contentType = "", signal } = {}) {
  if (!inputBuffer || inputBuffer.length === 0) throw new HttpError(400, "audio is empty")
  if (contentType.includes("audio/pcm") || contentType.includes("audio/l16")) {
    return Buffer.from(inputBuffer)
  }
  const fastPcm = extractPcm16kMonoFromWav(inputBuffer)
  if (fastPcm) return fastPcm
  return runFfmpeg(["-i", "pipe:0", "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", "16000", "pipe:1"], inputBuffer, {
    signal,
  })
}

export async function encodePcmToMp3(pcmBuffer, { rate = 22050, width = 2, channels = 1, speed = 1.0, signal } = {}) {
  const sampleFmt = width === 1 ? "u8" : width === 4 ? "s32le" : "s16le"
  const args = ["-f", sampleFmt, "-ar", String(rate), "-ac", String(channels), "-i", "pipe:0"]
  const clampedSpeed = Math.min(2.0, Math.max(0.5, Number(speed) || 1.0))
  if (Math.abs(clampedSpeed - 1.0) > 0.01) {
    args.push("-filter:a", `atempo=${clampedSpeed.toFixed(2)}`)
  }
  args.push("-codec:a", "libmp3lame", "-b:a", "64k", "-f", "mp3", "pipe:1")
  return runFfmpeg(args, pcmBuffer, { signal })
}

function extensionForContentType(contentType = "") {
  const ct = contentType.toLowerCase()
  if (ct.includes("wav")) return "wav"
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) return "m4a"
  if (ct.includes("mpeg") || ct.includes("mp3")) return "mp3"
  if (ct.includes("ogg") || ct.includes("opus")) return "ogg"
  if (ct.includes("webm")) return "webm"
  return "wav"
}

function makeAbortSignal(externalSignal, timeoutMs = HTTP_VOICE_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs)
  const onExternalAbort = () => controller.abort(externalSignal.reason)
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason)
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort)
    },
  }
}

/**
 * Transcribes spoken audio using the configured STT provider (Wyoming or OpenAI-compatible HTTP).
 */
export async function transcribeAudio(
  { audioBuffer, contentType = "audio/wav", filename = "", hintPrompt = "", settings = getAiSettings(), signal },
  deps = {},
) {
  if (!isSttConfigured(settings)) {
    throw new HttpError(503, "Speech-to-text (STT) is not configured")
  }
  if (!audioBuffer || audioBuffer.length === 0) {
    throw new HttpError(400, "audio body is empty")
  }

  const stt = settings.voice.stt
  const fetchFn = deps.fetch ?? fetch
  const wyomingTranscribeFn = deps.wyomingTranscribe ?? wyomingTranscribe
  const convertFn = deps.convertToPcm16kMono ?? convertToPcm16kMono

  if (stt.provider === "wyoming") {
    const pcm = await convertFn(audioBuffer, { contentType, signal })
    const result = await wyomingTranscribeFn(stt.baseUrl, pcm, {
      language: stt.language || "",
      name: stt.model || "",
      signal,
    })
    return {
      text: String(result.text ?? "").trim(),
      language: normalizeDetectedLanguage(result.language || stt.language),
    }
  }

  if (stt.provider === "openai") {
    const ext = extensionForContentType(contentType)
    const uploadName = filename || `question.${ext}`
    const form = new FormData()
    form.append("file", new Blob([audioBuffer], { type: contentType || "audio/wav" }), uploadName)
    form.append("model", stt.model || "whisper-1")
    form.append("response_format", "verbose_json")
    if (stt.language) form.append("language", stt.language)
    if (hintPrompt) form.append("prompt", hintPrompt.slice(0, 400))

    const headers = {}
    if (stt.apiKey) headers.Authorization = `Bearer ${stt.apiKey}`

    const { signal: reqSignal, cleanup } = makeAbortSignal(signal)
    let res
    try {
      res = await fetchFn(`${stt.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
        method: "POST",
        headers,
        body: form,
        signal: reqSignal,
      })
    } catch (err) {
      cleanup()
      throw new HttpError(502, `STT request failed: ${err.message}`)
    }
    cleanup()

    if (!res.ok) {
      const msg = (await res.text().catch(() => "")).slice(0, 300)
      throw new HttpError(502, `STT provider returned ${res.status}${msg ? `: ${msg}` : ""}`)
    }

    const ct = res.headers.get("content-type") || ""
    if (ct.includes("application/json")) {
      const data = await res.json()
      return {
        text: String(data.text ?? "").trim(),
        language: normalizeDetectedLanguage(data.language || stt.language),
      }
    }
    const text = (await res.text()).trim()
    return { text, language: normalizeDetectedLanguage(stt.language) }
  }

  throw new HttpError(503, `Unsupported STT provider: ${stt.provider}`)
}

/**
 * Synthesizes spoken audio (MP3) using the configured TTS provider (Wyoming or OpenAI-compatible HTTP).
 */
export async function synthesizeSpeech(
  { text, language = "", settings = getAiSettings(), signal },
  deps = {},
) {
  if (!isTtsConfigured(settings)) {
    throw new HttpError(503, "Server text-to-speech (TTS) is not configured")
  }
  const cleanText = stripForSpeech(text).slice(0, MAX_TTS_CHARS)
  if (!cleanText) throw new HttpError(400, "text is required")

  const tts = settings.voice.tts
  const voice = pickTtsVoice(tts, language)
  const speed = Number(tts.speed) || 1.0
  const fetchFn = deps.fetch ?? fetch
  const wyomingSynthesizeFn = deps.wyomingSynthesize ?? wyomingSynthesize
  const encodeMp3Fn = deps.encodePcmToMp3 ?? encodePcmToMp3

  if (tts.provider === "wyoming") {
    const raw = await wyomingSynthesizeFn(tts.baseUrl, cleanText, { voice, signal })
    const audio = await encodeMp3Fn(raw.pcm, {
      rate: raw.rate,
      width: raw.width,
      channels: raw.channels,
      speed,
      signal,
    })
    return { audio, contentType: "audio/mpeg", voice }
  }

  if (tts.provider === "openai") {
    const headers = { "Content-Type": "application/json" }
    if (tts.apiKey) headers.Authorization = `Bearer ${tts.apiKey}`
    const payload = {
      model: tts.model || "tts-1",
      input: cleanText,
      voice: voice || "alloy",
      response_format: "mp3",
      speed,
    }

    const { signal: reqSignal, cleanup } = makeAbortSignal(signal)
    let res
    try {
      res = await fetchFn(`${tts.baseUrl.replace(/\/+$/, "")}/audio/speech`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: reqSignal,
      })
    } catch (err) {
      cleanup()
      throw new HttpError(502, `TTS request failed: ${err.message}`)
    }
    cleanup()

    if (!res.ok) {
      const msg = (await res.text().catch(() => "")).slice(0, 300)
      throw new HttpError(502, `TTS provider returned ${res.status}${msg ? `: ${msg}` : ""}`)
    }

    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) throw new HttpError(502, "TTS provider returned empty audio")
    return {
      audio: buf,
      contentType: res.headers.get("content-type")?.split(";")[0]?.trim() || "audio/mpeg",
      voice: payload.voice,
    }
  }

  throw new HttpError(503, `Unsupported TTS provider: ${tts.provider}`)
}

/**
 * Tests the configured STT connection (admin Settings UI).
 */
export async function testSttConnection(candidateSettings, deps = {}) {
  const stt = candidateSettings?.voice?.stt
  if (!stt || stt.provider === "off") {
    throw new HttpError(400, "Select an STT provider first")
  }
  const wyomingDescribeFn = deps.wyomingDescribe ?? wyomingDescribe
  const fetchFn = deps.fetch ?? fetch

  if (stt.provider === "wyoming") {
    const info = await wyomingDescribeFn(stt.baseUrl)
    const asrList = Array.isArray(info?.asr) ? info.asr : []
    const models = asrList.flatMap((a) => (Array.isArray(a.models) ? a.models.map((m) => m.name).filter(Boolean) : []))
    return {
      ok: true,
      provider: "wyoming",
      models,
      message: models.length > 0 ? `Connected to Wyoming STT (${models.slice(0, 3).join(", ")})` : "Connected to Wyoming STT",
    }
  }

  if (stt.provider === "openai") {
    // Verify reachability & auth via GET /models (standard across Groq, OpenAI, Speaches)
    const headers = {}
    if (stt.apiKey) headers.Authorization = `Bearer ${stt.apiKey}`
    const { signal, cleanup } = makeAbortSignal(null, 10_000)
    let res
    try {
      res = await fetchFn(`${stt.baseUrl.replace(/\/+$/, "")}/models`, { headers, signal })
    } catch (err) {
      cleanup()
      throw new HttpError(502, `Could not reach STT endpoint: ${err.message}`)
    }
    cleanup()
    if (!res.ok) {
      const msg = (await res.text().catch(() => "")).slice(0, 200)
      throw new HttpError(502, `STT endpoint returned ${res.status}${msg ? `: ${msg}` : ""}`)
    }
    return { ok: true, provider: "openai", message: `Connected to ${stt.baseUrl}` }
  }

  throw new HttpError(400, `Unsupported STT provider: ${stt.provider}`)
}

/**
 * Tests the configured TTS connection and returns a short playable MP3 sample (admin Settings UI).
 */
export async function testTtsConnection(candidateSettings, { language = "", text = "" } = {}, deps = {}) {
  const tts = candidateSettings?.voice?.tts
  if (!tts || tts.provider === "device") {
    throw new HttpError(400, "Select a server TTS provider first")
  }
  const lang = normalizeDetectedLanguage(language || candidateSettings?.voice?.language) || "en"
  const sampleText = String(text || "").trim() || TEST_TTS_PHRASES[lang] || TEST_TTS_PHRASES.en
  const result = await synthesizeSpeech({ text: sampleText, language: lang, settings: candidateSettings }, deps)
  return { ...result, text: sampleText, language: lang }
}

/**
 * Lists available voices from a Wyoming TTS server (`describe`).
 */
export async function listWyomingVoices(endpoint, deps = {}) {
  const wyomingDescribeFn = deps.wyomingDescribe ?? wyomingDescribe
  const info = await wyomingDescribeFn(endpoint)
  const ttsList = Array.isArray(info?.tts) ? info.tts : []
  const voices = []
  for (const service of ttsList) {
    for (const v of service.voices ?? []) {
      if (!v?.name) continue
      voices.push({
        name: v.name,
        languages: Array.isArray(v.languages) ? v.languages : [],
        description: v.description || "",
      })
    }
  }
  return voices
}

/** Reads cached X-Ray names strictly <= reader position to boost Whisper recognition of book names. */
export async function collectXrayHints(book, bookIndex, posInput) {
  const names = []
  const seen = new Set()
  const add = (raw) => {
    const clean = String(raw ?? "").trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(clean)
  }

  if (book?.title) add(book.title)
  if (book?.author) add(book.author)

  if (bookIndex && book?.itemId) {
    try {
      const pos = resolvePosition(bookIndex, posInput)
      for (let ch = pos.chapterIndex - 1; ch >= 0; ch--) {
        const record = await readChapterRecord(book.itemId, ch, bookIndex.fingerprint)
        if (record?.xray?.entities) {
          for (const cat of ["people", "places", "terms"]) {
            for (const entry of record.xray.entities[cat] ?? []) {
              add(entry.name)
              if (names.length >= 30) break
            }
            if (names.length >= 30) break
          }
          break
        }
      }
    } catch {
      // Hints are best-effort; ignore position errors
    }
  }

  return names.join(", ").slice(0, 400)
}

function memoryKey(user, itemId) {
  return `${user?.id || "anon"}:${itemId}`
}

export function getVoiceHistory(user, itemId, now = Date.now()) {
  const key = memoryKey(user, itemId)
  const entry = voiceMemory.get(key)
  if (!entry) return []
  if (now - entry.updatedAt > VOICE_MEMORY_TTL_MS) {
    voiceMemory.delete(key)
    return []
  }
  return entry.turns.map((t) => ({ ...t }))
}

export function appendVoiceHistory(user, itemId, question, answer, now = Date.now()) {
  const key = memoryKey(user, itemId)
  const existing = getVoiceHistory(user, itemId, now)
  const turns = [...existing, { role: "user", content: question }, { role: "assistant", content: answer }].slice(
    -VOICE_MEMORY_MAX_TURNS * 2,
  )
  if (voiceMemory.has(key)) voiceMemory.delete(key)
  voiceMemory.set(key, { updatedAt: now, turns })
  if (voiceMemory.size > VOICE_MEMORY_MAX_ENTRIES) {
    voiceMemory.delete(voiceMemory.keys().next().value)
  }
}

/**
 * Full hands-free Voice Ask flow: Audio -> STT -> Spoiler-free Ask -> (optional) TTS MP3.
 */
export async function handleVoiceAsk(
  {
    audioBuffer,
    contentType = "audio/wav",
    filename = "",
    book,
    bookIndex,
    posInput,
    uiLanguage = "en",
    user,
    wantAudio = true,
    signal,
    onStep = () => {},
  },
  deps = {},
) {
  const settings = deps.settings ?? getAiSettings()
  const checkBudgetFn = deps.checkBudget ?? checkBudget
  const transcribeFn = deps.transcribeAudio ?? ((args) => transcribeAudio(args, deps))
  const answerAskFn = deps.answerAsk ?? ((args) => answerAsk(args, deps))
  const synthesizeFn = deps.synthesizeSpeech ?? ((args) => synthesizeSpeech(args, deps))
  const now = deps.now ?? Date.now()

  checkBudgetFn(user)

  onStep("transcribing")
  const hintPrompt = await collectXrayHints(book, bookIndex, posInput)
  const stt = await transcribeFn({
    audioBuffer,
    contentType,
    filename,
    hintPrompt,
    settings,
    signal,
  })

  if (!stt.text) {
    throw new HttpError(400, "Could not hear a question. Please try again.")
  }

  const language = resolveVoiceLanguage({
    mode: "ask",
    settings,
    spokenLanguage: stt.language,
    bookLanguage: bookIndex?.language || book?.language || "",
    uiLanguage: resolveOutputLanguage(uiLanguage),
  })

  const history = getVoiceHistory(user, book.itemId, now)
  onStep("thinking")
  const askResult = await answerAskFn({
    book,
    bookIndex,
    posInput,
    question: stt.text,
    mode: "free",
    format: "spoken",
    language,
    history,
    user,
    signal,
  })

  appendVoiceHistory(user, book.itemId, stt.text, askResult.answer, now)

  let audio = null
  let audioContentType = null
  let ttsProvider = "device"
  let ttsFallbackReason = null
  if (wantAudio && isTtsConfigured(settings)) {
    try {
      onStep("speech")
      const speech = await synthesizeFn({ text: askResult.answer, language, settings, signal })
      audio = speech.audio
      audioContentType = speech.contentType
      ttsProvider = settings.voice.tts.provider
    } catch (err) {
      if (signal?.aborted) throw err
      console.warn("Voice TTS failed, falling back to device TTS:", err.message)
      ttsFallbackReason = err.message
    }
  }

  return {
    transcript: stt.text,
    detectedLanguage: stt.language || null,
    language,
    answer: askResult.answer,
    position: askResult.position,
    spoilerSafe: askResult.spoilerSafe,
    ttsProvider,
    ttsFallbackReason,
    audio,
    audioContentType,
  }
}

/**
 * Full hands-free Voice Recap flow: Spoiler-free Recap -> (optional) TTS MP3.
 * If many chapters are uncached (first time on a long book while driving), triggers
 * background prep and immediately returns a short spoken notice instead of stalling.
 */
export async function handleVoiceRecap(
  { book, bookIndex, posInput, length = "short", uiLanguage = "en", user, wantAudio = true, signal, onStep = () => {} },
  deps = {},
) {
  const settings = deps.settings ?? getAiSettings()
  const checkBudgetFn = deps.checkBudget ?? checkBudget
  const generateRecapFn = deps.generateRecap ?? ((args) => generateRecap(args, deps))
  const synthesizeFn = deps.synthesizeSpeech ?? ((args) => synthesizeSpeech(args, deps))

  checkBudgetFn(user)

  const language = resolveVoiceLanguage({
    mode: "recap",
    settings,
    bookLanguage: bookIndex?.language || book?.language || "",
    uiLanguage: resolveOutputLanguage(uiLanguage),
  })

  let spokenText = ""
  let status = "ready"
  let position = null
  let spoilerSafe = true

  if (bookIndex) {
    const pos = resolvePosition(bookIndex, posInput)
    const completedChapters = bookIndex.chapters.filter((ch) => ch.index < pos.chapterIndex)
    const cacheInfo = await inspectChapterCache(book.itemId, bookIndex, completedChapters)
    if (cacheInfo.missing.length > RECAP_UNCACHED_FAST_THRESHOLD) {
      // Kick off background chapter preparation and speak a quick heads-up right away
      await generateRecapFn({
        book,
        bookIndex,
        posInput,
        length,
        format: "spoken",
        language,
        prepare: "async",
        user,
      })
      status = "preparing"
      position = pos
      spokenText = PREPARING_NOTICES[language] || PREPARING_NOTICES.en
    }
  }

  if (status === "ready") {
    const recap = await generateRecapFn({
      book,
      bookIndex,
      posInput,
      length,
      format: "spoken",
      language,
      prepare: "sync",
      user,
      signal,
      onStep,
    })
    position = recap.position
    spoilerSafe = recap.spoilerSafe
    spokenText = [recap.previously, recap.whereYouLeftOff].filter(Boolean).join(" ")
  }

  let audio = null
  let audioContentType = null
  let ttsProvider = "device"
  let ttsFallbackReason = null
  if (wantAudio && isTtsConfigured(settings)) {
    try {
      onStep("speech")
      const speech = await synthesizeFn({ text: spokenText, language, settings, signal })
      audio = speech.audio
      audioContentType = speech.contentType
      ttsProvider = settings.voice.tts.provider
    } catch (err) {
      if (signal?.aborted) throw err
      console.warn("Voice Recap TTS failed, falling back to device TTS:", err.message)
      ttsFallbackReason = err.message
    }
  }

  return {
    status,
    language,
    text: spokenText,
    position,
    spoilerSafe,
    ttsProvider,
    ttsFallbackReason,
    audio,
    audioContentType,
  }
}
