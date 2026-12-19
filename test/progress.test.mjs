import assert from "node:assert/strict"
import test from "node:test"

import { clearProgress, createProgressReporter, getProgress, isValidProgressId } from "../src/ai/progress.mjs"
import { defaultAiSettings } from "../src/ai/settings.mjs"
import { clearVoiceMemory, handleVoiceAsk, handleVoiceRecap } from "../src/ai/voice.mjs"

const owner = { id: "u1", username: "owner" }
const other = { id: "u2", username: "other" }

test("progress ids are validated and entries belong to their user", () => {
  clearProgress()
  assert.equal(isValidProgressId("short"), false)
  assert.equal(isValidProgressId("../../etc/passwd"), false)
  assert.equal(isValidProgressId("abcDEF12-_xyz"), true)

  const noop = createProgressReporter("bad id", owner)
  noop("writing")
  assert.equal(getProgress("bad id", owner), null)

  const onStep = createProgressReporter("req-12345678", owner)
  assert.equal(getProgress("req-12345678", owner).step, "loading")
  onStep("chapters", { done: 1, total: 4, chapterTitle: "Chapter 2" })
  const p = getProgress("req-12345678", owner)
  assert.equal(p.step, "chapters")
  assert.equal(p.done, 1)
  assert.equal(p.total, 4)
  assert.equal(p.chapterTitle, "Chapter 2")
  assert.equal(getProgress("req-12345678", other), null)
  assert.equal(getProgress("unknown-123456", owner), null)

  // Another user can't take over an id that is in use
  const hijack = createProgressReporter("req-12345678", other)
  hijack("speech")
  assert.equal(getProgress("req-12345678", owner).step, "chapters")
  assert.equal(getProgress("req-12345678", other), null)

  onStep("done")
  assert.equal(getProgress("req-12345678", owner).step, "done")
  assert.equal(getProgress("req-12345678", owner).done, undefined)
})

function voiceSettings() {
  const settings = defaultAiSettings()
  settings.enabled = true
  settings.voice.tts = { provider: "wyoming", baseUrl: "tcp://127.0.0.1:10200", apiKey: "", model: "", voice: "v", voicesByLang: {}, speed: 1.0 }
  return settings
}

test("voice ask and recap report their steps in order", async () => {
  clearVoiceMemory()
  const settings = voiceSettings()
  const book = { itemId: "book-steps", title: "T", author: "A", language: "en" }
  const base = {
    settings,
    checkBudget: () => ({ allowed: true }),
    recordUsage: async () => {},
    synthesizeSpeech: async () => ({ audio: Buffer.from("mp3"), contentType: "audio/mpeg" }),
  }

  const askSteps = []
  await handleVoiceAsk(
    { audioBuffer: Buffer.from("wav"), book, bookIndex: null, posInput: { time: 1 }, user: owner, onStep: (s) => askSteps.push(s) },
    {
      ...base,
      transcribeAudio: async () => ({ text: "Who?", language: "en" }),
      answerAsk: async () => ({ answer: "Him.", position: null, spoilerSafe: true }),
    },
  )
  assert.deepEqual(askSteps, ["transcribing", "thinking", "speech"])

  const recapSteps = []
  await handleVoiceRecap(
    { book, bookIndex: null, posInput: { time: 1 }, user: owner, onStep: (s) => recapSteps.push(s) },
    {
      ...base,
      generateRecap: async ({ onStep }) => {
        onStep("writing")
        return { status: "ready", position: null, spoilerSafe: true, previously: "P.", whereYouLeftOff: "W." }
      },
    },
  )
  assert.deepEqual(recapSteps, ["writing", "speech"])
})
