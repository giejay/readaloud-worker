import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import {
  aiStatusForUser,
  getAiSettings,
  loadAiSettings,
  mergeAiSettings,
  publicAiSettings,
  requireAiAccess,
  saveAiSettings,
  setSettingsPath,
} from "../src/ai/settings.mjs"

describe("AI settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-settings-"))
  const file = join(dir, "ai-settings.json")

  beforeEach(() => {
    rmSync(file, { force: true })
    setSettingsPath(file)
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("persists settings, masks API key, and preserves key when omitted", async () => {
    await saveAiSettings({
      enabled: true,
      provider: "openai",
      baseUrl: "https://openrouter.ai/api/v1/",
      apiKey: "sk-or-secret-9876",
      model: "openai/gpt-4o-mini",
      dailyTokenBudget: 50000,
    })

    const pub = publicAiSettings()
    assert.equal(pub.apiKey, undefined)
    assert.equal(pub.hasApiKey, true)
    assert.equal(pub.apiKeyHint, "••••9876")
    assert.equal(pub.baseUrl, "https://openrouter.ai/api/v1")

    // Reload from disk and update another field without sending apiKey
    setSettingsPath(file)
    loadAiSettings()
    await saveAiSettings({ model: "openai/gpt-4.1-mini" })
    assert.equal(getAiSettings().apiKey, "sk-or-secret-9876")
    assert.equal(getAiSettings().model, "openai/gpt-4.1-mini")

    // Explicitly clear the key
    await saveAiSettings({ clearApiKey: true })
    assert.equal(getAiSettings().apiKey, "")
    assert.equal(publicAiSettings().hasApiKey, false)
  })

  it("validates provider, baseUrl, and numeric limits", async () => {
    await assert.rejects(() => saveAiSettings({ provider: "bogus" }), /provider must be/)
    await assert.rejects(() => saveAiSettings({ baseUrl: "ftp://example.com" }), /http or https/)
    await assert.rejects(() => saveAiSettings({ dailyTokenBudget: -10 }), /non-negative/)
    await assert.rejects(() => saveAiSettings({ access: "nobody" }), /access must be/)
  })

  it("computes status and enforces access rules per user", async () => {
    const admin = { id: "u1", username: "admin", type: "admin" }
    const member = { id: "u2", username: "alice", type: "user" }

    // Local OpenAI-compatible (Ollama) works without an API key
    await saveAiSettings({
      enabled: true,
      provider: "openai",
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.2",
      access: "admins",
      features: { recap: true, xray: false, ask: true, recommend: true },
    })

    const adminStatus = aiStatusForUser(admin)
    assert.equal(adminStatus.active, true)
    assert.equal(adminStatus.features.recap, true)
    assert.equal(adminStatus.features.xray, false)

    const memberStatus = aiStatusForUser(member)
    assert.equal(memberStatus.allowed, false)
    assert.equal(memberStatus.active, false)
    assert.equal(memberStatus.features.recap, false)

    assert.doesNotThrow(() => requireAiAccess(admin, "recap"))
    assert.throws(() => requireAiAccess(admin, "xray"), /turned off/)
    assert.throws(() => requireAiAccess(member, "recap"), /restricted to admins/)

    // Anthropic requires an API key
    await saveAiSettings({ provider: "anthropic", model: "claude-3-5-haiku-latest", clearApiKey: true })
    assert.equal(aiStatusForUser(admin).configured, false)
    assert.throws(() => requireAiAccess(admin, "recap"), /not configured/)
  })

  it("never forwards a saved API key to a different provider or origin", async () => {
    await saveAiSettings({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-openai-secret",
      model: "gpt-4o-mini",
    })

    // Same origin & provider keeps key
    assert.equal(mergeAiSettings({ model: "gpt-4.1-mini" }).apiKey, "sk-openai-secret")
    // Different origin drops key unless explicitly supplied
    assert.equal(mergeAiSettings({ baseUrl: "http://evil.example/v1" }).apiKey, "")
    assert.equal(mergeAiSettings({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-new" }).apiKey, "sk-or-new")
    // Different provider drops key
    assert.equal(mergeAiSettings({ provider: "anthropic" }).apiKey, "")
    // Explicit new apiKey beats clearApiKey
    assert.equal(mergeAiSettings({ clearApiKey: true, apiKey: "sk-replacement" }).apiKey, "sk-replacement")
  })
})
