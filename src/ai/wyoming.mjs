// Zero-dependency TCP client for the Wyoming voice protocol
// (https://github.com/rhasspy/wyoming) used by Home Assistant's
// wyoming-piper (TTS, default port 10200) and wyoming-whisper (STT, default port 10300).
//
// Wire framing per event:
//   <JSON header>\n<optional data_length UTF-8 JSON bytes><optional payload_length raw bytes>

import { createConnection } from "node:net"

import { HttpError } from "../http-error.mjs"

const DEFAULT_TIMEOUT_MS = 45_000
const DESCRIBE_TIMEOUT_MS = 8_000
const AUDIO_CHUNK_BYTES = 4096 // ~128 ms of 16 kHz 16-bit mono PCM
const MAX_LINE_BYTES = 64 * 1024
const MAX_DATA_BYTES = 1024 * 1024
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024

/**
 * Parses a Wyoming endpoint such as "tcp://homeassistant:10200",
 * "wyoming://192.168.1.5:10300", or "homeassistant:10200".
 */
export function parseWyomingUrl(raw) {
  const trimmed = String(raw ?? "").trim()
  if (!trimmed) throw new HttpError(400, "Wyoming endpoint is required (e.g. tcp://homeassistant:10200)")
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `tcp://${trimmed}`
  let parsed
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new HttpError(400, `invalid Wyoming endpoint: "${trimmed}"`)
  }
  if (!["tcp:", "wyoming:"].includes(parsed.protocol)) {
    throw new HttpError(400, `Wyoming endpoint must use tcp:// or host:port, got "${parsed.protocol}"`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  const port = Number(parsed.port)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, `Wyoming endpoint must include host and valid port: "${trimmed}"`)
  }
  const normalizedHost = host.includes(":") ? `[${host}]` : host
  return { host, port, normalized: `tcp://${normalizedHost}:${port}` }
}

/**
 * Encodes one Wyoming protocol event into a Buffer ready to write to a socket.
 */
export function encodeWyomingEvent(type, data = null, payload = null) {
  const header = { type }
  const dataBytes = data && Object.keys(data).length > 0 ? Buffer.from(JSON.stringify(data), "utf-8") : null
  const payloadBytes = payload && payload.length > 0 ? Buffer.from(payload) : null

  if (dataBytes) header.data_length = dataBytes.length
  if (payloadBytes) header.payload_length = payloadBytes.length

  const headerBytes = Buffer.from(`${JSON.stringify(header)}\n`, "utf-8")
  const parts = [headerBytes]
  if (dataBytes) parts.push(dataBytes)
  if (payloadBytes) parts.push(payloadBytes)
  return Buffer.concat(parts)
}

/**
 * Incremental parser that turns a raw TCP byte stream into discrete Wyoming events.
 */
export class WyomingStreamParser {
  constructor() {
    this.buf = Buffer.alloc(0)
  }

  /** Appends incoming bytes and returns all complete events parsed so far. */
  push(chunk) {
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    const events = []

    while (true) {
      const nl = this.buf.indexOf(0x0a) // '\n'
      if (nl === -1) {
        if (this.buf.length > MAX_LINE_BYTES) {
          throw new HttpError(502, "Wyoming server sent an oversized header line")
        }
        break
      }
      if (nl > MAX_LINE_BYTES) {
        throw new HttpError(502, "Wyoming server sent an oversized header line")
      }

      const headerStr = this.buf.subarray(0, nl).toString("utf-8").trim()
      if (!headerStr) {
        this.buf = this.buf.subarray(nl + 1)
        continue
      }

      let header
      try {
        header = JSON.parse(headerStr)
      } catch {
        throw new HttpError(502, "Wyoming server sent malformed JSON header")
      }
      if (!header || typeof header !== "object" || Array.isArray(header)) {
        throw new HttpError(502, "Wyoming server sent non-object JSON header")
      }

      const dataLen = Number(header.data_length ?? 0)
      const payloadLen = Number(header.payload_length ?? 0)
      if (!Number.isInteger(dataLen) || dataLen < 0 || dataLen > MAX_DATA_BYTES) {
        throw new HttpError(502, "Wyoming server sent invalid data_length")
      }
      if (!Number.isInteger(payloadLen) || payloadLen < 0 || payloadLen > MAX_PAYLOAD_BYTES) {
        throw new HttpError(502, "Wyoming server sent invalid payload_length")
      }

      const totalNeeded = nl + 1 + dataLen + payloadLen
      if (this.buf.length < totalNeeded) break

      let data = header.data && typeof header.data === "object" ? { ...header.data } : {}
      const dataStart = nl + 1
      const dataEnd = dataStart + dataLen
      if (dataLen > 0) {
        try {
          const parsedData = JSON.parse(this.buf.subarray(dataStart, dataEnd).toString("utf-8"))
          if (parsedData && typeof parsedData === "object") data = { ...data, ...parsedData }
        } catch {
          throw new HttpError(502, "Wyoming server sent malformed event data JSON")
        }
      }

      const payload = payloadLen > 0 ? Buffer.from(this.buf.subarray(dataEnd, totalNeeded)) : null
      this.buf = this.buf.subarray(totalNeeded)
      events.push({ type: String(header.type ?? ""), data, payload })
    }

    return events
  }
}

function writeBuffer(socket, buffer) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new HttpError(502, "Wyoming connection closed"))
    socket.write(buffer, (err) => (err ? reject(err) : resolve()))
  })
}

/**
 * Opens a short-lived TCP session to a Wyoming server, invokes `run(send, nextEvent)`,
 * and always tears down the socket cleanly.
 */
async function withWyomingSession(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}, run) {
  const { host, port } = parseWyomingUrl(endpoint)

  return new Promise((resolve, reject) => {
    let settled = false
    const parser = new WyomingStreamParser()
    const eventQueue = []
    let waiter = null

    const socket = createConnection({ host, port })

    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
      socket.removeAllListeners()
      if (!socket.destroyed) socket.destroy()
    }

    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      const wrapped = err instanceof HttpError ? err : new HttpError(502, `Wyoming (${host}:${port}): ${err.message}`)
      if (waiter) {
        const w = waiter
        waiter = null
        w.reject(wrapped)
      }
      reject(wrapped)
    }

    const succeed = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    const onAbort = () => fail(new HttpError(499, "Wyoming request aborted"))
    if (signal?.aborted) return onAbort()
    if (signal) signal.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      fail(new HttpError(504, `Wyoming server ${host}:${port} timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)

    socket.on("error", (err) => fail(err))
    socket.on("close", () => {
      if (!settled && waiter) {
        const w = waiter
        waiter = null
        w.reject(new HttpError(502, `Wyoming server ${host}:${port} closed the connection unexpectedly`))
      }
    })

    socket.on("data", (chunk) => {
      let events
      try {
        events = parser.push(chunk)
      } catch (err) {
        fail(err)
        return
      }
      for (const ev of events) {
        if (waiter) {
          const w = waiter
          waiter = null
          w.resolve(ev)
        } else {
          eventQueue.push(ev)
        }
      }
    })

    const nextEvent = () => {
      if (eventQueue.length > 0) return Promise.resolve(eventQueue.shift())
      if (socket.destroyed) {
        return Promise.reject(new HttpError(502, `Wyoming server ${host}:${port} closed the connection`))
      }
      return new Promise((res, rej) => {
        waiter = { resolve: res, reject: rej }
      })
    }

    const sendEvent = (type, data = null, payload = null) => writeBuffer(socket, encodeWyomingEvent(type, data, payload))

    socket.once("connect", () => {
      Promise.resolve(run({ sendEvent, nextEvent })).then(succeed, fail)
    })
  })
}

/**
 * Queries a Wyoming service's capabilities (`describe` -> `info`).
 */
export async function wyomingDescribe(endpoint, { timeoutMs = DESCRIBE_TIMEOUT_MS, signal } = {}) {
  return withWyomingSession(endpoint, { timeoutMs, signal }, async ({ sendEvent, nextEvent }) => {
    await sendEvent("describe")
    while (true) {
      const ev = await nextEvent()
      if (ev.type === "info") return ev.data
      if (ev.type === "error") {
        throw new HttpError(502, `Wyoming error: ${ev.data.text || ev.data.code || "unknown error"}`)
      }
    }
  })
}

/**
 * Transcribes 16 kHz, 16-bit signed LE, mono PCM audio via a Wyoming ASR server (e.g. wyoming-whisper).
 */
export async function wyomingTranscribe(
  endpoint,
  pcmBuffer,
  { language = "", name = "", rate = 16000, width = 2, channels = 1, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {},
) {
  if (!pcmBuffer || pcmBuffer.length === 0) {
    throw new HttpError(400, "audio buffer is empty")
  }

  return withWyomingSession(endpoint, { timeoutMs, signal }, async ({ sendEvent, nextEvent }) => {
    const transcribeData = {}
    if (name) transcribeData.name = name
    if (language) transcribeData.language = language

    await sendEvent("transcribe", transcribeData)
    await sendEvent("audio-start", { rate, width, channels })

    for (let offset = 0; offset < pcmBuffer.length; offset += AUDIO_CHUNK_BYTES) {
      const slice = pcmBuffer.subarray(offset, Math.min(offset + AUDIO_CHUNK_BYTES, pcmBuffer.length))
      await sendEvent("audio-chunk", { rate, width, channels }, slice)
    }

    await sendEvent("audio-stop")

    while (true) {
      const ev = await nextEvent()
      if (ev.type === "transcript") {
        return {
          text: String(ev.data.text ?? "").trim(),
          language: typeof ev.data.language === "string" ? ev.data.language.trim() : "",
        }
      }
      if (ev.type === "error") {
        throw new HttpError(502, `Wyoming STT error: ${ev.data.text || ev.data.code || "transcription failed"}`)
      }
    }
  })
}

/**
 * Synthesizes speech via a Wyoming TTS server (e.g. wyoming-piper).
 * Returns raw PCM audio along with its sample format metadata.
 */
export async function wyomingSynthesize(
  endpoint,
  text,
  { voice = "", speaker = "", timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {},
) {
  const cleanText = String(text ?? "").trim()
  if (!cleanText) throw new HttpError(400, "text is required for speech synthesis")

  return withWyomingSession(endpoint, { timeoutMs, signal }, async ({ sendEvent, nextEvent }) => {
    const data = { text: cleanText }
    if (voice) {
      data.voice = { name: voice }
      if (speaker) data.voice.speaker = speaker
    }

    await sendEvent("synthesize", data)

    let rate = 22050
    let width = 2
    let channels = 1
    const chunks = []
    let totalBytes = 0

    while (true) {
      const ev = await nextEvent()
      if (ev.type === "audio-start") {
        rate = Number(ev.data.rate) || rate
        width = Number(ev.data.width) || width
        channels = Number(ev.data.channels) || channels
      } else if (ev.type === "audio-chunk") {
        if (ev.data.rate) rate = Number(ev.data.rate)
        if (ev.data.width) width = Number(ev.data.width)
        if (ev.data.channels) channels = Number(ev.data.channels)
        if (ev.payload && ev.payload.length > 0) {
          totalBytes += ev.payload.length
          if (totalBytes > MAX_PAYLOAD_BYTES) {
            throw new HttpError(502, "Wyoming TTS audio exceeded maximum size")
          }
          chunks.push(ev.payload)
        }
      } else if (ev.type === "audio-stop") {
        break
      } else if (ev.type === "error") {
        throw new HttpError(502, `Wyoming TTS error: ${ev.data.text || ev.data.code || "synthesis failed"}`)
      }
    }

    if (chunks.length === 0) {
      throw new HttpError(502, "Wyoming TTS server returned no audio")
    }

    return {
      pcm: Buffer.concat(chunks, totalBytes),
      rate,
      width,
      channels,
    }
  })
}
