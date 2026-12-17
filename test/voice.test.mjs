import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { HttpError } from "../src/http-error.mjs"
import {
  aiStatusForUser,
  defaultAiSettings,
  mergeAiSettings,
  publicAiSettings,
  saveAiSettings,
  setSettingsPath,
} from "../src/ai/settings.mjs"
import { setUsagePath } from "../src/ai/usage.mjs"
import {
  clearVoiceMemory,
  extractPcm16kMonoFromWav,
  getVoiceHistory,
  handleVoiceAsk,
  handleVoiceRecap,
  normalizeDetectedLanguage,
  pcmToWav,
  pickTtsVoice,
  resolveVoiceLanguage,
  stripForSpeech,
  synthesizeSpeech,
  transcribeAudio,
} from "../src/ai/voice.mjs"
import {
  encodeWyomingEvent,
  parseWyomingUrl,
  wyomingDescribe,
  WyomingStreamParser,
  wyomingSynthesize,
  wyomingTranscribe,
} from "../src/ai/wyoming.mjs"

function startMockWyomingServer(handler) {
  return new Promise((resolve, reject) => {
    const server = createTcpServer((socket) => {
      const parser = new WyomingStreamParser()
      const events = []
      const send = (type, data, payload) => socket.write(encodeWyomingEvent(type, data, payload))
      socket.on("data", (chunk) => {
        for (const ev of parser.push(chunk)) {
          events.push(ev)
          handler(ev, events, send, socket)
        }
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({
        endpoint: `tcp://127.0.0.1:${port}`,
        close: () => new Promise((res) => server.close(res)),
      })
    })
  })
}

test("Wyoming parser handles fragmented packets, inline data, and binary payloads", () => {
  const ev1 = encodeWyomingEvent("audio-chunk", { rate: 16000, width: 2, channels: 1 }, Buffer.from([1, 2, 3, 4]))
  const ev2 = Buffer.from(`${JSON.stringify({ type: "transcript", data: { text: "Hello", language: "en" } })}\n`, "utf-8")
  const combined = Buffer.concat([ev1, ev2])

  const parser = new WyomingStreamParser()
  const received = []
  // Feed 3 bytes at a time to stress-test fragmentation
  for (let i = 0; i < combined.length; i += 3) {
    received.push(...parser.push(combined.subarray(i, i + 3)))
  }

  assert.equal(received.length, 2)
  assert.equal(received[0].type, "audio-chunk")
  assert.equal(received[0].data.rate, 16000)
  assert.deepEqual(received[0].payload, Buffer.from([1, 2, 3, 4]))
  assert.equal(received[1].type, "transcript")
  assert.equal(received[1].data.text, "Hello")
  assert.equal(received[1].data.language, "en")
})

test("Wyoming TCP client round-trips describe, transcribe, and synthesize", async () => {
  const seen = { audioBytes: 0, transcribeLang: null, synthText: null, synthVoice: null }

  const mock = await startMockWyomingServer((ev, _all, send) => {
    if (ev.type === "describe") {
      send("info", {
        asr: [{ name: "faster-whisper", models: [{ name: "small-int8" }] }],
        tts: [{ name: "piper", voices: [{ name: "nl_NL-rdh-medium", languages: ["nl_NL"] }] }],
      })
    } else if (ev.type === "transcribe") {
      seen.transcribeLang = ev.data.language || ""
    } else if (ev.type === "audio-chunk") {
      seen.audioBytes += ev.payload?.length || 0
    } else if (ev.type === "audio-stop") {
      send("transcript", { text: "Wie is Keith?", language: "nl" })
    } else if (ev.type === "synthesize") {
      seen.synthText = ev.data.text
      seen.synthVoice = ev.data.voice?.name || ""
      send("audio-start", { rate: 22050, width: 2, channels: 1 })
      send("audio-chunk", { rate: 22050, width: 2, channels: 1 }, Buffer.from([10, 20, 30, 40]))
      send("audio-chunk", { rate: 22050, width: 2, channels: 1 }, Buffer.from([50, 60]))
      send("audio-stop")
    }
  })

  try {
    const info = await wyomingDescribe(mock.endpoint)
    assert.equal(info.tts[0].voices[0].name, "nl_NL-rdh-medium")

    const pcmIn = Buffer.alloc(10_000, 0x11)
    const stt = await wyomingTranscribe(mock.endpoint, pcmIn, { language: "nl" })
    assert.equal(stt.text, "Wie is Keith?")
    assert.equal(stt.language, "nl")
    assert.equal(seen.audioBytes, 10_000)
    assert.equal(seen.transcribeLang, "nl")

    const tts = await wyomingSynthesize(mock.endpoint, "Keith is de hoofdpersoon.", { voice: "nl_NL-rdh-medium" })
    assert.equal(seen.synthText, "Keith is de hoofdpersoon.")
    assert.equal(seen.synthVoice, "nl_NL-rdh-medium")
    assert.equal(tts.rate, 22050)
    assert.deepEqual(tts.pcm, Buffer.from([10, 20, 30, 40, 50, 60]))
  } finally {
    await mock.close()
  }
})

test("Voice settings normalize Wyoming URLs, mask keys, and isolate keys on origin change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-settings-"))
  try {
    setSettingsPath(join(dir, "ai-settings.json"))
    assert.equal(parseWyomingUrl("homeassistant:10200").normalized, "tcp://homeassistant:10200")
    assert.equal(parseWyomingUrl("wyoming://192.168.1.5:10300").normalized, "tcp://192.168.1.5:10300")

    const saved = await saveAiSettings({
      enabled: true,
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      voice: {
        answerLanguage: "speech",
        language: "nl",
        stt: { provider: "openai", baseUrl: "https://api.groq.com/openai/v1", apiKey: "gsk_secret_1234", model: "whisper-large-v3-turbo" },
        tts: {
          provider: "wyoming",
          baseUrl: "homeassistant:10200",
          voice: "en_US-lessac-medium",
          voicesByLang: { NL: "nl_NL-rdh-medium", en_US: "en_US-lessac-medium" },
          speed: 1.1,
        },
      },
    })

    assert.equal(saved.voice.tts.baseUrl, "tcp://homeassistant:10200")
    assert.deepEqual(saved.voice.tts.voicesByLang, { nl: "nl_NL-rdh-medium", en: "en_US-lessac-medium" })

    const pub = publicAiSettings(saved)
    assert.equal(pub.voice.stt.hasApiKey, true)
    assert.equal(pub.voice.stt.apiKeyHint, "••••1234")
    assert.equal("apiKey" in pub.voice.stt, false)

    // Changing STT origin clears saved STT key automatically
    const merged = mergeAiSettings({ voice: { stt: { baseUrl: "https://api.openai.com/v1" } } })
    assert.equal(merged.voice.stt.apiKey, "")

    const status = aiStatusForUser({ id: "u1", type: "user" }, saved)
    assert.equal(status.voice.stt, true)
    assert.equal(status.voice.tts, true)
    assert.equal(status.voice.ttsProvider, "wyoming")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Language resolution & voice selection handle Dutch listener with English audiobook", () => {
  assert.equal(normalizeDetectedLanguage("dutch"), "nl")
  assert.equal(normalizeDetectedLanguage("English"), "en")
  assert.equal(normalizeDetectedLanguage("nl_NL"), "nl")

  const base = defaultAiSettings()
  const tts = { voice: "en_US-lessac-medium", voicesByLang: { nl: "nl_NL-rdh-medium", en: "en_US-lessac-medium" } }

  // Policy: speech — Dutch question -> Dutch answer + Dutch Piper voice; English question -> English voice
  const speechSettings = { ...base, voice: { ...base.voice, answerLanguage: "speech", language: "" } }
  const askNl = resolveVoiceLanguage({ mode: "ask", settings: speechSettings, spokenLanguage: "dutch", bookLanguage: "en", uiLanguage: "en" })
  assert.equal(askNl, "nl")
  assert.equal(pickTtsVoice(tts, askNl), "nl_NL-rdh-medium")

  const askEn = resolveVoiceLanguage({ mode: "ask", settings: speechSettings, spokenLanguage: "english", bookLanguage: "en", uiLanguage: "en" })
  assert.equal(askEn, "en")
  assert.equal(pickTtsVoice(tts, askEn), "en_US-lessac-medium")

  // Policy: fixed = nl — even on an English book with English UI, answers in Dutch so single NL Piper voice matches
  const fixedNl = { ...base, voice: { ...base.voice, answerLanguage: "fixed", language: "nl" } }
  assert.equal(resolveVoiceLanguage({ mode: "recap", settings: fixedNl, bookLanguage: "en", uiLanguage: "en" }), "nl")
  assert.equal(resolveVoiceLanguage({ mode: "ask", settings: fixedNl, spokenLanguage: "en", bookLanguage: "en", uiLanguage: "en" }), "nl")

  // Policy: book — follows English audiobook
  const followBook = { ...base, voice: { ...base.voice, answerLanguage: "book", language: "nl" } }
  assert.equal(resolveVoiceLanguage({ mode: "recap", settings: followBook, bookLanguage: "en", uiLanguage: "nl" }), "en")
})

test("WAV fast-path extraction and markdown stripping work without ffmpeg", () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0])
  const wav = pcmToWav(pcm, { rate: 16000, width: 2, channels: 1 })
  assert.deepEqual(extractPcm16kMonoFromWav(wav), pcm)

  assert.equal(stripForSpeech("## Title\n**Keith** used `Journey` — *very* cool!"), "Title Keith used Journey — very cool!")
})

test("OpenAI-compatible STT & TTS providers send expected payloads", async () => {
  const calls = []
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts })
    if (url.endsWith("/audio/transcriptions")) {
      return new Response(JSON.stringify({ text: "Who is Journey?", language: "english" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    if (url.endsWith("/audio/speech")) {
      return new Response(Buffer.from("FAKE_MP3_BYTES"), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      })
    }
    throw new Error(`unexpected URL ${url}`)
  }

  const settings = defaultAiSettings()
  settings.voice.stt = { provider: "openai", baseUrl: "https://api.groq.com/openai/v1", apiKey: "k1", model: "whisper-large-v3-turbo", language: "" }
  settings.voice.tts = { provider: "openai", baseUrl: "http://kokoro:8880/v1", apiKey: "", model: "kokoro", voice: "af_heart", voicesByLang: {}, speed: 1.05 }

  const stt = await transcribeAudio(
    { audioBuffer: Buffer.from("RIFF...."), contentType: "audio/wav", hintPrompt: "Keith, Journey", settings },
    { fetch: fakeFetch },
  )
  assert.equal(stt.text, "Who is Journey?")
  assert.equal(stt.language, "en")
  assert.equal(calls[0].opts.headers.Authorization, "Bearer k1")

  const tts = await synthesizeSpeech({ text: "**Journey** is an AI armor.", language: "en", settings }, { fetch: fakeFetch })
  assert.equal(tts.contentType, "audio/mpeg")
  assert.equal(tts.audio.toString("utf-8"), "FAKE_MP3_BYTES")
  assert.equal(JSON.parse(calls[1].opts.body).input, "Journey is an AI armor.")
})

test("handleVoiceAsk preserves 5-minute follow-up memory and handleVoiceRecap uses fast preparing notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-flow-"))
  try {
    setUsagePath(join(dir, "usage.json"))
    clearVoiceMemory()

    const settings = defaultAiSettings()
    settings.enabled = true
    settings.model = "gpt-4o-mini"
    settings.voice.stt = { provider: "wyoming", baseUrl: "tcp://127.0.0.1:10300", apiKey: "", model: "", language: "" }
    settings.voice.tts = { provider: "wyoming", baseUrl: "tcp://127.0.0.1:10200", apiKey: "", model: "", voice: "nl_NL-rdh-medium", voicesByLang: {}, speed: 1.0 }
    settings.voice.answerLanguage = "speech"

    const user = { id: "u1", username: "giejay" }
    const book = { itemId: "book-1", title: "Relic Knight", author: "Author", language: "en" }
    const seenHistories = []

    const deps = {
      settings,
      checkBudget: () => ({ allowed: true }),
      recordUsage: async () => {},
      transcribeAudio: async () => ({ text: "Wie is Journey?", language: "nl" }),
      answerAsk: async ({ history, language }) => {
        seenHistories.push({ history, language })
        return { answer: "Journey is een oud pantser met AI.", position: { chapterIndex: 2 }, spoilerSafe: true }
      },
      synthesizeSpeech: async ({ text, language }) => ({
        audio: Buffer.from(`MP3:${language}:${text}`),
        contentType: "audio/mpeg",
        voice: "nl_NL-rdh-medium",
      }),
    }

    const r1 = await handleVoiceAsk(
      { audioBuffer: Buffer.from("wav"), book, bookIndex: null, posInput: { time: 120 }, uiLanguage: "en", user, wantAudio: true },
      { ...deps, now: 1_000_000 },
    )
    assert.equal(r1.language, "nl")
    assert.equal(r1.transcript, "Wie is Journey?")
    assert.equal(seenHistories[0].history.length, 0)
    assert.equal(r1.audio.toString("utf-8"), "MP3:nl:Journey is een oud pantser met AI.")

    // Follow-up within 5 minutes receives previous turn in history
    await handleVoiceAsk(
      { audioBuffer: Buffer.from("wav"), book, bookIndex: null, posInput: { time: 125 }, uiLanguage: "en", user, wantAudio: false },
      { ...deps, now: 1_060_000 },
    )
    assert.equal(seenHistories[1].history.length, 2)
    assert.equal(seenHistories[1].history[0].content, "Wie is Journey?")

    // After 6 minutes, follow-up memory expires
    assert.equal(getVoiceHistory(user, "book-1", 1_060_000 + 6 * 60 * 1000).length, 0)

    // Voice Recap with >5 uncached chapters triggers async prep and speaks fast Dutch notice
    const sentenceText = "word ".repeat(50)
    const fakeBookIndex = {
      itemId: "book-big",
      language: "en",
      fingerprint: "fp1",
      totalChars: 100 * sentenceText.length,
      chapters: Array.from({ length: 10 }, (_, i) => ({
        index: i,
        title: `Ch ${i + 1}`,
        startSentence: i * 10,
        endSentence: i * 10 + 9,
        wordCount: 500,
      })),
      sentences: Array.from({ length: 100 }, (_, i) => ({
        index: i,
        id: `s${i}`,
        href: "ch.xhtml",
        chapterIndex: Math.floor(i / 10),
        charStart: i * sentenceText.length,
        charEnd: (i + 1) * sentenceText.length,
        text: sentenceText,
      })),
    }
    let asyncTriggered = false
    const fixedNlSettings = { ...settings, voice: { ...settings.voice, answerLanguage: "fixed", language: "nl" } }
    const recapRes = await handleVoiceRecap(
      { book: { itemId: "book-big", language: "en" }, bookIndex: fakeBookIndex, posInput: { fraction: 0.9 }, uiLanguage: "en", user, wantAudio: true },
      {
        settings: fixedNlSettings,
        checkBudget: () => ({ allowed: true }),
        generateRecap: async ({ prepare }) => {
          if (prepare === "async") asyncTriggered = true
          return { status: "preparing" }
        },
        synthesizeSpeech: async ({ text, language }) => ({
          audio: Buffer.from(`MP3:${language}:${text}`),
          contentType: "audio/mpeg",
          voice: "nl_NL-rdh-medium",
        }),
      },
    )
    assert.equal(asyncTriggered, true)
    assert.equal(recapRes.status, "preparing")
    assert.equal(recapRes.language, "nl")
    assert.match(recapRes.text, /achtergrond/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("handleVoiceAsk and handleVoiceRecap fall back to device TTS on transient 502 while respecting abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-fallback-"))
  try {
    setUsagePath(join(dir, "usage.json"))
    clearVoiceMemory()

    const settings = defaultAiSettings()
    settings.enabled = true
    settings.model = "gpt-4o-mini"
    settings.voice.stt = { provider: "wyoming", baseUrl: "tcp://127.0.0.1:10300", apiKey: "", model: "", language: "" }
    settings.voice.tts = { provider: "wyoming", baseUrl: "tcp://127.0.0.1:10200", apiKey: "", model: "", voice: "nl_NL-rdh-medium", voicesByLang: {}, speed: 1.0 }
    settings.voice.answerLanguage = "fixed"
    settings.voice.language = "nl"

    const user = { id: "u1", username: "giejay" }
    const book = { itemId: "book-fallback", title: "Test Book", author: "Author", language: "en" }

    const askRes = await handleVoiceAsk(
      { audioBuffer: Buffer.from("wav"), book, bookIndex: null, posInput: { time: 10 }, uiLanguage: "nl", user, wantAudio: true },
      {
        settings,
        checkBudget: () => ({ allowed: true }),
        transcribeAudio: async () => ({ text: "Wie is de hoofdpersoon?", language: "nl" }),
        answerAsk: async () => ({ answer: "De hoofdpersoon is Keith.", position: { chapterIndex: 0 }, spoilerSafe: true }),
        synthesizeSpeech: async () => {
          throw new HttpError(502, "Wyoming connection refused")
        },
      },
    )
    assert.equal(askRes.audio, null)
    assert.equal(askRes.ttsProvider, "device")
    assert.equal(askRes.ttsFallbackReason, "Wyoming connection refused")
    assert.equal(askRes.answer, "De hoofdpersoon is Keith.")

    const recapRes = await handleVoiceRecap(
      { book, bookIndex: null, posInput: { time: 10 }, uiLanguage: "nl", user, wantAudio: true },
      {
        settings,
        checkBudget: () => ({ allowed: true }),
        generateRecap: async () => ({
          status: "ready",
          position: { chapterIndex: 0 },
          spoilerSafe: true,
          previously: "Eerder gebeurde dit.",
          whereYouLeftOff: "Je bent hier gebleven.",
        }),
        synthesizeSpeech: async () => {
          throw new HttpError(502, "Piper rebooting")
        },
      },
    )
    assert.equal(recapRes.audio, null)
    assert.equal(recapRes.ttsProvider, "device")
    assert.equal(recapRes.ttsFallbackReason, "Piper rebooting")
    assert.equal(recapRes.text, "Eerder gebeurde dit. Je bent hier gebleven.")

    // Aborted request must still propagate rather than silently falling back
    const ac = new AbortController()
    ac.abort(new Error("client disconnected"))
    await assert.rejects(
      () =>
        handleVoiceAsk(
          { audioBuffer: Buffer.from("wav"), book, bookIndex: null, posInput: { time: 10 }, uiLanguage: "nl", user, wantAudio: true, signal: ac.signal },
          {
            settings,
            checkBudget: () => ({ allowed: true }),
            transcribeAudio: async () => ({ text: "Hallo?", language: "nl" }),
            answerAsk: async () => ({ answer: "Hoi.", position: { chapterIndex: 0 }, spoilerSafe: true }),
            synthesizeSpeech: async () => {
              throw new HttpError(499, "aborted")
            },
          },
        ),
      /aborted/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
