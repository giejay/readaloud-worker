// Provider-agnostic LLM client with SSE streaming, embeddings and model
// discovery. Supports OpenAI-compatible APIs (OpenAI, OpenRouter, Groq,
// DeepSeek, Ollama, LM Studio), Anthropic, and Google Gemini.

import { HttpError } from "../http-error.mjs"
import { DEFAULT_BASE_URLS, getAiSettings } from "./settings.mjs"

const ANTHROPIC_VERSION = "2023-06-01"
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
const DEFAULT_PROBE_TIMEOUT_MS = 30_000

function withTimeout(signal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timer]) : timer
}

function resolveSettings(override) {
  const s = override ?? getAiSettings()
  const provider = s.provider || "openai"
  const baseUrl = (s.baseUrl || DEFAULT_BASE_URLS[provider] || "").replace(/\/+$/, "")
  return { ...s, provider, baseUrl }
}

function joinApiPath(baseUrl, versionPrefix, path) {
  // Avoid duplicating /v1 or /v1beta when the user already included it in baseUrl
  const prefix = baseUrl.endsWith(versionPrefix) ? "" : versionPrefix
  return `${baseUrl}${prefix}${path}`
}

async function readErrorMessage(res) {
  const text = await res.text().catch(() => "")
  if (!text) return res.statusText || `HTTP ${res.status}`
  try {
    const json = JSON.parse(text)
    if (typeof json?.error === "string") return json.error
    if (typeof json?.error?.message === "string") return json.error.message
    if (typeof json?.message === "string") return json.message
  } catch {
    // plain text error body
  }
  return text.slice(0, 300)
}

function providerError(provider, status, message) {
  const mapped = status === 401 || status === 403 ? 502 : status === 429 ? 429 : 502
  return new HttpError(mapped, `${provider} error (${status}): ${message}`)
}

/**
 * Iterates over Server-Sent Events `data:` payloads from a fetch Response body.
 * Handles arbitrary chunk boundaries and multi-line `data:` fields.
 */
export async function* parseSseStream(body) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let match
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const block = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)

        let event = "message"
        const dataLines = []
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim()
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
        }
        if (dataLines.length > 0) {
          yield { event, data: dataLines.join("\n") }
        }
      }
    }
    const tail = buffer + decoder.decode()
    if (tail.trim()) {
      let event = "message"
      const dataLines = []
      for (const line of tail.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim()
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
      }
      if (dataLines.length > 0) yield { event, data: dataLines.join("\n") }
    }
  } finally {
    reader.releaseLock()
  }
}

function normalizeUsage(inputTokens = 0, outputTokens = 0) {
  const inp = Math.max(0, Math.floor(Number(inputTokens) || 0))
  const out = Math.max(0, Math.floor(Number(outputTokens) || 0))
  return { inputTokens: inp, outputTokens: out, totalTokens: inp + out }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible
// ---------------------------------------------------------------------------

function openaiHeaders(s) {
  const headers = { "Content-Type": "application/json" }
  if (s.apiKey) headers.Authorization = `Bearer ${s.apiKey}`
  return headers
}

function openaiMessages(req) {
  const msgs = []
  if (req.system) msgs.push({ role: "system", content: req.system })
  for (const m of req.messages ?? []) {
    msgs.push({ role: m.role, content: m.content })
  }
  return msgs
}

async function openaiComplete(req, s, fetchImpl) {
  const body = {
    model: req.model || s.model,
    messages: openaiMessages(req),
    stream: false,
  }
  if (req.maxTokens != null) body.max_tokens = req.maxTokens
  if (req.temperature != null) body.temperature = req.temperature
  if (req.json) body.response_format = { type: "json_object" }

  const res = await fetchImpl(`${s.baseUrl}/chat/completions`, {
    method: "POST",
    headers: openaiHeaders(s),
    body: JSON.stringify(body),
    signal: req.signal,
  })
  if (!res.ok) throw providerError("openai", res.status, await readErrorMessage(res))
  const data = await res.json()
  const choice = data.choices?.[0]
  return {
    text: choice?.message?.content ?? "",
    model: data.model || body.model,
    finishReason: choice?.finish_reason ?? null,
    usage: normalizeUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens),
  }
}

async function openaiStream(req, s, fetchImpl) {
  const makeBody = (includeUsage) => {
    const body = {
      model: req.model || s.model,
      messages: openaiMessages(req),
      stream: true,
    }
    if (includeUsage) body.stream_options = { include_usage: true }
    if (req.maxTokens != null) body.max_tokens = req.maxTokens
    if (req.temperature != null) body.temperature = req.temperature
    if (req.json) body.response_format = { type: "json_object" }
    return body
  }

  let res = await fetchImpl(`${s.baseUrl}/chat/completions`, {
    method: "POST",
    headers: openaiHeaders(s),
    body: JSON.stringify(makeBody(true)),
    signal: req.signal,
  })

  // Some OpenAI-compatible servers reject stream_options; retry once without it.
  if (res.status === 400) {
    const msg = await readErrorMessage(res)
    if (/stream_options/i.test(msg)) {
      res = await fetchImpl(`${s.baseUrl}/chat/completions`, {
        method: "POST",
        headers: openaiHeaders(s),
        body: JSON.stringify(makeBody(false)),
        signal: req.signal,
      })
    } else {
      throw providerError("openai", 400, msg)
    }
  }
  if (!res.ok) throw providerError("openai", res.status, await readErrorMessage(res))

  let text = ""
  let model = req.model || s.model
  let finishReason = null
  let inputTokens = 0
  let outputTokens = 0

  for await (const { data } of parseSseStream(res.body)) {
    if (data === "[DONE]") break
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    if (chunk.model) model = chunk.model
    const choice = chunk.choices?.[0]
    const delta = choice?.delta?.content
    if (typeof delta === "string" && delta.length > 0) {
      text += delta
      req.onDelta?.(delta)
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason
    if (chunk.usage) {
      inputTokens = chunk.usage.prompt_tokens ?? inputTokens
      outputTokens = chunk.usage.completion_tokens ?? outputTokens
    }
  }

  return { text, model, finishReason, usage: normalizeUsage(inputTokens, outputTokens) }
}

async function openaiEmbed(texts, s, fetchImpl, signal) {
  if (!s.embeddingModel) throw new HttpError(400, "No embedding model configured")
  const res = await fetchImpl(`${s.baseUrl}/embeddings`, {
    method: "POST",
    headers: openaiHeaders(s),
    body: JSON.stringify({ model: s.embeddingModel, input: texts }),
    signal,
  })
  if (!res.ok) throw providerError("openai", res.status, await readErrorMessage(res))
  const data = await res.json()
  const items = (data.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  return {
    embeddings: items.map((d) => d.embedding),
    usage: normalizeUsage(data.usage?.prompt_tokens ?? data.usage?.total_tokens, 0),
  }
}

async function openaiListModels(s, fetchImpl, signal) {
  const headers = {}
  if (s.apiKey) headers.Authorization = `Bearer ${s.apiKey}`
  const res = await fetchImpl(`${s.baseUrl}/models`, { headers, signal })
  if (!res.ok) throw providerError("openai", res.status, await readErrorMessage(res))
  const data = await res.json()
  return (data.data ?? [])
    .map((m) => ({ id: m.id, name: m.name || m.id }))
    .filter((m) => m.id)
    .sort((a, b) => a.id.localeCompare(b.id))
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

function anthropicHeaders(s) {
  return {
    "Content-Type": "application/json",
    "x-api-key": s.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
  }
}

function anthropicBody(req, s, stream) {
  const body = {
    model: req.model || s.model,
    max_tokens: req.maxTokens ?? 1024,
    messages: (req.messages ?? []).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    })),
    stream,
  }
  if (req.system) body.system = req.system
  if (req.temperature != null) body.temperature = req.temperature
  return body
}

async function anthropicComplete(req, s, fetchImpl) {
  const url = joinApiPath(s.baseUrl, "/v1", "/messages")
  const res = await fetchImpl(url, {
    method: "POST",
    headers: anthropicHeaders(s),
    body: JSON.stringify(anthropicBody(req, s, false)),
    signal: req.signal,
  })
  if (!res.ok) throw providerError("anthropic", res.status, await readErrorMessage(res))
  const data = await res.json()
  const text = (data.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
  return {
    text,
    model: data.model || req.model || s.model,
    finishReason: data.stop_reason ?? null,
    usage: normalizeUsage(data.usage?.input_tokens, data.usage?.output_tokens),
  }
}

async function anthropicStream(req, s, fetchImpl) {
  const url = joinApiPath(s.baseUrl, "/v1", "/messages")
  const res = await fetchImpl(url, {
    method: "POST",
    headers: anthropicHeaders(s),
    body: JSON.stringify(anthropicBody(req, s, true)),
    signal: req.signal,
  })
  if (!res.ok) throw providerError("anthropic", res.status, await readErrorMessage(res))

  let text = ""
  let model = req.model || s.model
  let finishReason = null
  let inputTokens = 0
  let outputTokens = 0

  for await (const { event, data } of parseSseStream(res.body)) {
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    if (event === "message_start" || chunk.type === "message_start") {
      if (chunk.message?.model) model = chunk.message.model
      if (chunk.message?.usage?.input_tokens != null) inputTokens = chunk.message.usage.input_tokens
    } else if (event === "content_block_delta" || chunk.type === "content_block_delta") {
      if (chunk.delta?.type === "text_delta" && typeof chunk.delta.text === "string") {
        text += chunk.delta.text
        req.onDelta?.(chunk.delta.text)
      }
    } else if (event === "message_delta" || chunk.type === "message_delta") {
      if (chunk.delta?.stop_reason) finishReason = chunk.delta.stop_reason
      if (chunk.usage?.output_tokens != null) outputTokens = chunk.usage.output_tokens
    } else if (event === "error" || chunk.type === "error") {
      throw new HttpError(502, `anthropic stream error: ${chunk.error?.message || "unknown error"}`)
    }
  }

  return { text, model, finishReason, usage: normalizeUsage(inputTokens, outputTokens) }
}

async function anthropicListModels(s, fetchImpl, signal) {
  const url = joinApiPath(s.baseUrl, "/v1", "/models")
  const res = await fetchImpl(url, {
    headers: { "x-api-key": s.apiKey, "anthropic-version": ANTHROPIC_VERSION },
    signal,
  })
  if (!res.ok) throw providerError("anthropic", res.status, await readErrorMessage(res))
  const data = await res.json()
  return (data.data ?? [])
    .map((m) => ({ id: m.id, name: m.display_name || m.id }))
    .filter((m) => m.id)
    .sort((a, b) => a.id.localeCompare(b.id))
}

// ---------------------------------------------------------------------------
// Google Gemini
// ---------------------------------------------------------------------------

function geminiHeaders(s) {
  return {
    "Content-Type": "application/json",
    "x-goog-api-key": s.apiKey,
  }
}

function geminiBody(req) {
  const body = {
    contents: (req.messages ?? []).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
  }
  if (req.system) {
    body.systemInstruction = { parts: [{ text: req.system }] }
  }
  const gen = {}
  if (req.maxTokens != null) gen.maxOutputTokens = req.maxTokens
  if (req.temperature != null) gen.temperature = req.temperature
  if (req.json) gen.responseMimeType = "application/json"
  if (Object.keys(gen).length > 0) body.generationConfig = gen
  return body
}

function geminiModelName(model) {
  return String(model || "").replace(/^models\//, "")
}

async function geminiComplete(req, s, fetchImpl) {
  const model = geminiModelName(req.model || s.model)
  const url = joinApiPath(s.baseUrl, "/v1beta", `/models/${encodeURIComponent(model)}:generateContent`)
  const res = await fetchImpl(url, {
    method: "POST",
    headers: geminiHeaders(s),
    body: JSON.stringify(geminiBody(req)),
    signal: req.signal,
  })
  if (!res.ok) throw providerError("gemini", res.status, await readErrorMessage(res))
  const data = await res.json()
  const cand = data.candidates?.[0]
  const text = (cand?.content?.parts ?? []).map((p) => p.text ?? "").join("")
  return {
    text,
    model,
    finishReason: cand?.finishReason ?? null,
    usage: normalizeUsage(data.usageMetadata?.promptTokenCount, data.usageMetadata?.candidatesTokenCount),
  }
}

async function geminiStream(req, s, fetchImpl) {
  const model = geminiModelName(req.model || s.model)
  const url = joinApiPath(s.baseUrl, "/v1beta", `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`)
  const res = await fetchImpl(url, {
    method: "POST",
    headers: geminiHeaders(s),
    body: JSON.stringify(geminiBody(req)),
    signal: req.signal,
  })
  if (!res.ok) throw providerError("gemini", res.status, await readErrorMessage(res))

  let text = ""
  let finishReason = null
  let inputTokens = 0
  let outputTokens = 0

  for await (const { data } of parseSseStream(res.body)) {
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    const cand = chunk.candidates?.[0]
    for (const part of cand?.content?.parts ?? []) {
      if (typeof part.text === "string" && part.text.length > 0) {
        text += part.text
        req.onDelta?.(part.text)
      }
    }
    if (cand?.finishReason) finishReason = cand.finishReason
    if (chunk.usageMetadata) {
      inputTokens = chunk.usageMetadata.promptTokenCount ?? inputTokens
      outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens
    }
  }

  return { text, model, finishReason, usage: normalizeUsage(inputTokens, outputTokens) }
}

async function geminiEmbed(texts, s, fetchImpl, signal) {
  if (!s.embeddingModel) throw new HttpError(400, "No embedding model configured")
  const model = geminiModelName(s.embeddingModel)
  const url = joinApiPath(s.baseUrl, "/v1beta", `/models/${encodeURIComponent(model)}:batchEmbedContents`)
  const requests = texts.map((text) => ({
    model: `models/${model}`,
    content: { parts: [{ text }] },
  }))
  const res = await fetchImpl(url, {
    method: "POST",
    headers: geminiHeaders(s),
    body: JSON.stringify({ requests }),
    signal,
  })
  if (!res.ok) throw providerError("gemini", res.status, await readErrorMessage(res))
  const data = await res.json()
  return {
    embeddings: (data.embeddings ?? []).map((e) => e.values),
    usage: normalizeUsage(0, 0),
  }
}

async function geminiListModels(s, fetchImpl, signal) {
  const url = joinApiPath(s.baseUrl, "/v1beta", "/models?pageSize=200")
  const res = await fetchImpl(url, {
    headers: { "x-goog-api-key": s.apiKey },
    signal,
  })
  if (!res.ok) throw providerError("gemini", res.status, await readErrorMessage(res))
  const data = await res.json()
  return (data.models ?? [])
    .filter((m) => {
      const methods = m.supportedGenerationMethods ?? []
      return methods.includes("generateContent") || methods.includes("embedContent")
    })
    .map((m) => ({
      id: geminiModelName(m.name),
      name: m.displayName || geminiModelName(m.name),
      embedding: (m.supportedGenerationMethods ?? []).includes("embedContent") && !(m.supportedGenerationMethods ?? []).includes("generateContent"),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

// ---------------------------------------------------------------------------
// Public unified interface
// ---------------------------------------------------------------------------

function ensureReady(s, requireModel = true) {
  if (!s.baseUrl) throw new HttpError(400, "Provider base URL is required")
  if (s.provider !== "openai" && !s.apiKey) throw new HttpError(400, `API key is required for ${s.provider}`)
  if (requireModel && !s.model) throw new HttpError(400, "Model is required")
}

/**
 * Non-streaming completion.
 * @param {{ system?: string, messages: Array<{role: string, content: string}>, model?: string, maxTokens?: number, temperature?: number, json?: boolean, signal?: AbortSignal }} req
 */
export async function complete(req, settingsOverride, fetchImpl = globalThis.fetch) {
  const s = resolveSettings(settingsOverride)
  ensureReady({ ...s, model: req.model || s.model }, true)
  const scoped = { ...req, signal: withTimeout(req.signal, req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS) }
  if (s.provider === "openai") return openaiComplete(scoped, s, fetchImpl)
  if (s.provider === "anthropic") return anthropicComplete(scoped, s, fetchImpl)
  if (s.provider === "gemini") return geminiComplete(scoped, s, fetchImpl)
  throw new HttpError(400, `Unsupported provider: ${s.provider}`)
}

/**
 * Streaming completion. Calls `req.onDelta(text)` as chunks arrive and resolves
 * with the full text and token usage.
 */
export async function stream(req, settingsOverride, fetchImpl = globalThis.fetch) {
  const s = resolveSettings(settingsOverride)
  ensureReady({ ...s, model: req.model || s.model }, true)
  const scoped = { ...req, signal: withTimeout(req.signal, req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS) }
  if (s.provider === "openai") return openaiStream(scoped, s, fetchImpl)
  if (s.provider === "anthropic") return anthropicStream(scoped, s, fetchImpl)
  if (s.provider === "gemini") return geminiStream(scoped, s, fetchImpl)
  throw new HttpError(400, `Unsupported provider: ${s.provider}`)
}

/** Computes embedding vectors for an array of strings. */
export async function embed(texts, settingsOverride, fetchImpl = globalThis.fetch, signal) {
  const s = resolveSettings(settingsOverride)
  ensureReady(s, false)
  if (!Array.isArray(texts) || texts.length === 0) return { embeddings: [], usage: normalizeUsage(0, 0) }
  const sig = withTimeout(signal, DEFAULT_REQUEST_TIMEOUT_MS)
  if (s.provider === "openai") return openaiEmbed(texts, s, fetchImpl, sig)
  if (s.provider === "gemini") return geminiEmbed(texts, s, fetchImpl, sig)
  throw new HttpError(400, `${s.provider} does not provide an embeddings API; use an OpenAI-compatible or Gemini embedding provider`)
}

/** Lists available models from the configured provider. */
export async function listModels(settingsOverride, fetchImpl = globalThis.fetch, signal) {
  const s = resolveSettings(settingsOverride)
  ensureReady(s, false)
  const sig = withTimeout(signal, DEFAULT_PROBE_TIMEOUT_MS)
  if (s.provider === "openai") return openaiListModels(s, fetchImpl, sig)
  if (s.provider === "anthropic") return anthropicListModels(s, fetchImpl, sig)
  if (s.provider === "gemini") return geminiListModels(s, fetchImpl, sig)
  throw new HttpError(400, `Unsupported provider: ${s.provider}`)
}

/** Verifies connectivity and model access with a minimal prompt. */
export async function testConnection(settingsOverride, fetchImpl = globalThis.fetch) {
  const started = performance.now()
  const result = await complete(
    {
      messages: [{ role: "user", content: "Reply with OK." }],
      maxTokens: 128,
      temperature: 0,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    },
    settingsOverride,
    fetchImpl,
  )
  return {
    ok: true,
    model: result.model,
    reply: result.text.trim(),
    latencyMs: Math.round(performance.now() - started),
    usage: result.usage,
  }
}
