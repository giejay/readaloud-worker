import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import { saveAiSettings, setSettingsPath } from "../src/ai/settings.mjs"
import { checkBudget, getUsageSummary, loadUsage, recordUsage, setUsagePath } from "../src/ai/usage.mjs"

describe("AI usage accounting", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-usage-"))
  const settingsFile = join(dir, "ai-settings.json")
  const usageFile = join(dir, "ai-usage.json")

  beforeEach(() => {
    rmSync(settingsFile, { force: true })
    rmSync(usageFile, { force: true })
    setSettingsPath(settingsFile)
    setUsagePath(usageFile)
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("records per-feature and per-user usage across days and reloads cleanly", async () => {
    const alice = { id: "u1", username: "alice" }
    const bob = { id: "u2", username: "bob" }
    const today = new Date("2026-12-14T12:00:00Z")
    const fiveDaysAgo = new Date("2026-12-09T12:00:00Z")
    const twentyDaysAgo = new Date("2026-11-24T12:00:00Z")

    await recordUsage({ user: alice, feature: "recap", inputTokens: 1000, outputTokens: 200, now: today })
    await recordUsage({ user: bob, feature: "ask", inputTokens: 400, outputTokens: 100, now: today })
    await recordUsage({ user: alice, feature: "xray", inputTokens: 2000, outputTokens: 500, now: fiveDaysAgo })
    await recordUsage({ user: alice, feature: "recommend", inputTokens: 3000, outputTokens: 300, now: twentyDaysAgo })

    // Reload from disk to verify persistence
    setUsagePath(usageFile)
    loadUsage()

    const summary = getUsageSummary(today)
    assert.equal(summary.today.totals.totalTokens, 1700)
    assert.equal(summary.today.totals.requests, 2)
    assert.equal(summary.last7Days.totals.totalTokens, 4200)
    assert.equal(summary.last30Days.totals.totalTokens, 7500)
    assert.equal(summary.last30Days.byFeature.recap.totalTokens, 1200)
    assert.equal(summary.last30Days.byUser.u1.totalTokens, 7000)
    assert.equal(summary.last30Days.byUser.u2.totalTokens, 500)
  })

  it("enforces daily per-user token budget", async () => {
    await saveAiSettings({ dailyTokenBudget: 1000 })
    const alice = { id: "u1", username: "alice" }
    const bob = { id: "u2", username: "bob" }
    const now = new Date("2026-12-14T15:00:00Z")

    assert.equal(checkBudget(alice, now).remaining, 1000)
    await recordUsage({ user: alice, feature: "ask", inputTokens: 700, outputTokens: 350, now })

    assert.throws(() => checkBudget(alice, now), (err) => err.status === 429)
    // Another user still has their own full budget
    assert.equal(checkBudget(bob, now).remaining, 1000)
  })
})
