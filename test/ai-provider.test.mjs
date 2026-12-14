import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { complete, embed, listModels, stream, testConnection } from "../src/ai/provider.mjs"

function sseResponse(chunks, status = 200) {
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } })
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } })
}

describe("AI provider abstraction", () => {
  it("streams OpenAI-compatible SSE chunks and captures usage", async () => {
    let seenUrl = ""
    let seenAuth = ""
    const mockFetch = async (url, init) => {
      seenUrl = url
      seenAuth = init.headers.Authorization
      return sseResponse([
        'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n',
        "data: [DONE]\n\n",
      ])
    }

    const deltas = []
    const res = await stream(
      { system: "Be concise.", messages: [{ role: "user", content: "Hi" }], onDelta: (d) => deltas.push(d) },
      { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4o-mini" },
      mockFetch,
    )

    assert.equal(seenUrl, "https://api.openai.com/v1/chat/completions")
    assert.equal(seenAuth, "Bearer sk-test")
    assert.deepEqual(deltas, ["Hello", " world"])
    assert.equal(res.text, "Hello world")
    assert.equal(res.finishReason, "stop")
    assert.deepEqual(res.usage, { inputTokens: 12, outputTokens: 4, totalTokens: 16 })
  })

  it("retries OpenAI streaming without stream_options when a local server rejects it", async () => {
    let calls = 0
    const mockFetch = async (_url, init) => {
      calls++
      const body = JSON.parse(init.body)
      if (calls === 1) {
        assert.ok(body.stream_options)
        return jsonResponse({ error: { message: "unknown field: stream_options" } }, 400)
      }
      assert.equal(body.stream_options, undefined)
      return sseResponse(['data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'])
    }

    const res = await stream(
      { messages: [{ role: "user", content: "Ping" }] },
      { provider: "openai", baseUrl: "http://localhost:11434/v1", apiKey: "", model: "llama3.2" },
      mockFetch,
    )
    assert.equal(calls, 2)
    assert.equal(res.text, "OK")
  })

  it("streams Anthropic SSE events and extracts input/output tokens", async () => {
    let seenHeaders
    const mockFetch = async (url, init) => {
      assert.equal(url, "https://api.anthropic.com/v1/messages")
      seenHeaders = init.headers
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-3-5-haiku","usage":{"input_tokens":25}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"The prince "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"stood tall."}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
      ])
    }

    const deltas = []
    const res = await stream(
      { system: "No spoilers.", messages: [{ role: "user", content: "Recap" }], onDelta: (d) => deltas.push(d) },
      { provider: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "ant-key", model: "claude-3-5-haiku" },
      mockFetch,
    )

    assert.equal(seenHeaders["x-api-key"], "ant-key")
    assert.equal(res.text, "The prince stood tall.")
    assert.deepEqual(deltas, ["The prince ", "stood tall."])
    assert.deepEqual(res.usage, { inputTokens: 25, outputTokens: 7, totalTokens: 32 })
  })

  it("completes, streams, embeds, and lists models for Gemini", async () => {
    const settings = {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "gem-key",
      model: "gemini-2.5-flash",
      embeddingModel: "text-embedding-004",
    }

    const streamRes = await stream(
      { system: "Short", messages: [{ role: "user", content: "Hi" }] },
      settings,
      async (url) => {
        assert.match(url, /\/v1beta\/models\/gemini-2\.5-flash:streamGenerateContent\?alt=sse$/)
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Hi "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"there"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":3}}\n\n',
        ])
      },
    )
    assert.equal(streamRes.text, "Hi there")
    assert.deepEqual(streamRes.usage, { inputTokens: 9, outputTokens: 3, totalTokens: 12 })

    const embRes = await embed(["book one", "book two"], settings, async () =>
      jsonResponse({ embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] }),
    )
    assert.deepEqual(embRes.embeddings, [[0.1, 0.2], [0.3, 0.4]])

    const models = await listModels(settings, async () =>
      jsonResponse({
        models: [
          { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/text-embedding-004", displayName: "Text Embedding 004", supportedGenerationMethods: ["embedContent"] },
        ],
      }),
    )
    assert.equal(models.length, 2)
    assert.equal(models[0].id, "gemini-2.5-flash")
    assert.equal(models[1].embedding, true)

    const testRes = await testConnection(settings, async () =>
      jsonResponse({
        candidates: [{ content: { parts: [{ text: "OK." }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
      }),
    )
    assert.equal(testRes.ok, true)
    assert.equal(testRes.reply, "OK.")
  })

  it("handles non-streaming OpenAI completion and provider errors", async () => {
    const res = await complete(
      { messages: [{ role: "user", content: "hi" }], json: true },
      { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-1", model: "gpt-4o-mini" },
      async (_url, init) => {
        const body = JSON.parse(init.body)
        assert.deepEqual(body.response_format, { type: "json_object" })
        return jsonResponse({
          model: "gpt-4o-mini",
          choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    )
    assert.equal(res.text, '{"ok":true}')

    await assert.rejects(
      () =>
        complete(
          { messages: [{ role: "user", content: "hi" }] },
          { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "bad", model: "gpt-4o-mini" },
          async () => jsonResponse({ error: { message: "Incorrect API key" } }, 401),
        ),
      /Incorrect API key/,
    )
  })

  it("parses SSE events with mixed CRLF/LF boundaries without dropping characters", async () => {
    const res = await stream(
      { messages: [{ role: "user", content: "Hi" }] },
      { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-1", model: "gpt-4o-mini" },
      async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"First"}}]}\r\n\ndata: {"choices":[{"delta":{"content":" second"}}]}\n\r\ndata: [DONE]\n\n',
        ]),
    )
    assert.equal(res.text, "First second")
  })
})
