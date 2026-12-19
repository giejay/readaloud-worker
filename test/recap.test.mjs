import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"
import { deflateRawSync } from "node:zlib"

import { extractEpubIndex } from "../src/ai/book-text.mjs"
import { chapterCachePath, ensureChapterSummary, setChaptersDataDir } from "../src/ai/chapters.mjs"
import { clearRecapCaches, generateRecap, parseRecapJson, resolveOutputLanguage } from "../src/ai/recap.mjs"

function makeZip(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf-8")
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8")
    const compBuf = deflateRawSync(rawBuf)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    localParts.push(local, compBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(compBuf.length, 20)
    central.writeUInt32LE(rawBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)

    offset += local.length + compBuf.length
  }
  const cd = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(centralParts.length, 8)
  eocd.writeUInt16LE(centralParts.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cd, eocd])
}

function makeThreeChapterBook(fingerprint = "book.epub:1000:1") {
  const ch1Text =
    "High above the city on a tall column stood the statue of the Happy Prince covered in fine gold leaf. " +
    "For eyes he had two bright sapphires and a large red ruby glowed on his sword hilt. " +
    "Everyone in the town admired his beauty as winter approached and the winds grew cold."
  const ch2Text =
    "One night there flew over the city a little Swallow whose friends had gone away to Egypt six weeks before. " +
    "He rested between the feet of the Happy Prince and felt a large drop of water fall upon his wings. " +
    "Looking up, the Swallow saw the statue weeping over the poverty of the city below."
  const ch3Early =
    "The Prince asked the Swallow to carry the ruby from his sword hilt to a poor seamstress whose little boy was ill with fever. " +
    "Though eager to fly south to Egypt, the Swallow agreed to stay for one night and be his messenger."
  const ch3Spoiler =
    "SECRET FUTURE SPOILER: In the final chapter the lead heart snaps in two and the statue is melted in a furnace."

  const sync = {
    version: 1,
    items: [
      { href: "ch1.xhtml", id: "c1-s1", start: 0, end: 20 },
      { href: "ch2.xhtml", id: "c2-s1", start: 20, end: 40 },
      { href: "ch3.xhtml", id: "c3-s1", start: 40, end: 60 },
      { href: "ch3.xhtml", id: "c3-s2", start: 60, end: 80 },
    ],
  }

  const buf = makeZip({
    "META-INF/container.xml": `<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`,
    "content.opf": `<package version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:language>en</dc:language></metadata>
      <manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="c3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
        <item id="sync" href="readaloud/sync.json" media-type="application/json"/>
      </manifest>
      <spine><itemref idref="cover"/><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine>
    </package>`,
    "cover.xhtml": `<html><body><h1>The Happy Prince</h1></body></html>`,
    "ch1.xhtml": `<html><body><h1>Chapter 1</h1><p><span id="c1-s1">${ch1Text}</span></p></body></html>`,
    "ch2.xhtml": `<html><body><h1>Chapter 2</h1><p><span id="c2-s1">${ch2Text}</span></p></body></html>`,
    "ch3.xhtml": `<html><body><h1>Chapter 3</h1><p><span id="c3-s1">${ch3Early}</span> <span id="c3-s2">${ch3Spoiler}</span></p></body></html>`,
    "readaloud/sync.json": JSON.stringify(sync),
  })

  return extractEpubIndex(buf, { fingerprint })
}

describe("Phase 2: chapter summarizer & spoiler-free Recap", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-recap-"))
  const user = { id: "u1", username: "gert" }

  beforeEach(() => {
    rmSync(join(dir, "ai"), { recursive: true, force: true })
    setChaptersDataDir(join(dir, "ai"))
    clearRecapCaches()
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("caches chapter summaries on disk, skips trivial front-matter, and deduplicates concurrent calls", async () => {
    const bookIndex = makeThreeChapterBook()
    let calls = 0
    const mockComplete = async () => {
      calls++
      await new Promise((r) => setTimeout(r, 15))
      return { text: "A concise chapter summary.", model: "test-model", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
    }
    const deps = { complete: mockComplete, recordUsage: async () => {}, checkBudget: () => ({ allowed: true }) }

    // Cover page (<25 words) is skipped without calling LLM
    const coverRec = await ensureChapterSummary({ itemId: "b1", bookTitle: "The Happy Prince", bookIndex, chapter: bookIndex.chapters[0], user }, deps)
    assert.equal(coverRec.skipped, true)
    assert.equal(calls, 0)

    // Concurrent calls for Chapter 1 share one LLM call
    const [a, b] = await Promise.all([
      ensureChapterSummary({ itemId: "b1", bookTitle: "The Happy Prince", bookIndex, chapter: bookIndex.chapters[1], user }, deps),
      ensureChapterSummary({ itemId: "b1", bookTitle: "The Happy Prince", bookIndex, chapter: bookIndex.chapters[1], user }, deps),
    ])
    assert.equal(calls, 1)
    assert.equal(a.summary, "A concise chapter summary.")
    assert.equal(b.summary, "A concise chapter summary.")
    assert.ok(existsSync(chapterCachePath("b1", 1)))

    // Subsequent call hits disk cache (0 additional LLM calls)
    const cached = await ensureChapterSummary({ itemId: "b1", bookTitle: "The Happy Prince", bookIndex, chapter: bookIndex.chapters[1], user }, deps)
    assert.equal(calls, 1)
    assert.equal(cached.summary, "A concise chapter summary.")
  })

  it("generates strictly spoiler-free recaps, supports async prep, and reuses shared chapter summaries across languages", async () => {
    const bookIndex = makeThreeChapterBook()
    const book = { itemId: "book-hp", title: "The Happy Prince", author: "Oscar Wilde", duration: 3600 }
    const promptsSeen = []
    let summarizeCalls = 0
    let recapCalls = 0

    const mockComplete = async (req) => {
      promptsSeen.push(req.messages[0].content)
      // Ensure the spoiler sentence NEVER enters ANY prompt (summarize or recap)
      assert.ok(!req.messages[0].content.includes("SECRET FUTURE SPOILER"), "spoiler leaked into LLM prompt!")
      assert.ok(!req.messages[0].content.includes("melted in a furnace"), "spoiler leaked into LLM prompt!")

      if (req.json) {
        recapCalls++
        const isDutch = req.system.includes("Dutch")
        return {
          text: JSON.stringify({
            previously: isDutch ? "De Prins ontmoette de Zwaluw." : "The Prince met the Swallow.",
            whereYouLeftOff: isDutch ? "De Zwaluw stemt ermee in de robijn te brengen." : "The Swallow agrees to carry the ruby.",
          }),
          model: "test-model",
          usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
        }
      }
      summarizeCalls++
      await new Promise((r) => setTimeout(r, 10))
      return {
        text: `Summary for ${req.messages[0].content.slice(0, 40)}`,
        model: "test-model",
        usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
      }
    }

    const deps = {
      complete: mockComplete,
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { allowNoEpubRecap: false },
    }

    // 1. Async preparation returns "preparing" while chapters 0..2 are summarized
    const prep = await generateRecap(
      { book, bookIndex, posInput: "sentence=c3-s1", prepare: "async", language: "en", user },
      deps,
    )
    assert.equal(prep.status, "preparing")
    assert.equal(prep.total, 3)

    // Wait briefly for background summarization to finish, then poll again
    let ready
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 20))
      ready = await generateRecap(
        { book, bookIndex, posInput: "sentence=c3-s1", prepare: "async", language: "en", user },
        deps,
      )
      if (ready.status === "ready") break
    }
    assert.equal(ready.status, "ready")
    assert.equal(ready.spoilerSafe, true)
    assert.equal(ready.previously, "The Prince met the Swallow.")
    assert.equal(ready.whereYouLeftOff, "The Swallow agrees to carry the ruby.")
    assert.equal(summarizeCalls, 2) // cover skipped, ch1 + ch2 summarized
    assert.equal(recapCalls, 1)

    // 2. Another user requesting Dutch reuses cached chapters (0 new summarize calls)
    const dutch = await generateRecap(
      { book, bookIndex, posInput: "sentence=c3-s1", language: "nl-NL", user },
      deps,
    )
    assert.equal(dutch.status, "ready")
    assert.equal(dutch.language, "nl")
    assert.equal(dutch.previously, "De Prins ontmoette de Zwaluw.")
    assert.equal(summarizeCalls, 2)
    assert.equal(recapCalls, 2)

    // 3. Repeat Dutch request at same position hits in-memory recap cache (0 new recap calls)
    const dutchCached = await generateRecap(
      { book, bookIndex, posInput: "sentence=c3-s1", language: "nl", user },
      deps,
    )
    assert.equal(dutchCached.previously, "De Prins ontmoette de Zwaluw.")
    assert.equal(recapCalls, 2)
  })

  it("handles books without an EPUB according to allowNoEpubRecap setting", async () => {
    const book = { itemId: "audio-only", title: "Dune", author: "Frank Herbert", duration: 72000 }
    const depsOff = {
      complete: async () => { throw new Error("should not call LLM") },
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { allowNoEpubRecap: false },
    }
    await assert.rejects(
      () => generateRecap({ book, bookIndex: null, posInput: "time=18000", user }, depsOff),
      (err) => err.status === 422 && err.code === "no-epub",
    )

    const depsOn = {
      complete: async () => ({
        text: '```json\n{"previously":"Paul arrives on Arrakis.","whereYouLeftOff":"House Atreides settles into Arrakeen."}\n```',
        model: "test-model",
        usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110 },
      }),
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { allowNoEpubRecap: true },
    }
    const res = await generateRecap({ book, bookIndex: null, posInput: "time=18000", user }, depsOn)
    assert.equal(res.status, "ready")
    assert.equal(res.spoilerSafe, false)
    assert.match(res.warning, /may contain spoilers/i)
    assert.equal(res.previously, "Paul arrives on Arrakis.")
  })

  it("parses fenced JSON, plain prose fallback, and Accept-Language headers", () => {
    assert.deepEqual(
      parseRecapJson('Here is your recap:\n```json\n{"previously":"A","whereYouLeftOff":"B"}\n```'),
      { previously: "A", whereYouLeftOff: "B" },
    )
    assert.deepEqual(parseRecapJson("Para one.\n\nPara two."), {
      previously: "Para one.",
      whereYouLeftOff: "Para two.",
    })
    assert.deepEqual(
      parseRecapJson('{"previously": "Line one.\\n\\nLine two.", "whereYouLeftOff": "Cut off mid-sent'),
      { previously: "Line one.\n\nLine two.", whereYouLeftOff: "Cut off mid-sent" },
    )
    assert.equal(resolveOutputLanguage("", "nl-NL,nl;q=0.9,en;q=0.8"), "nl")
    assert.equal(resolveOutputLanguage("de", "en-US"), "de")
  })

  it("refuses to cache empty LLM responses and isolates recap cache by model", async () => {
    const bookIndex = makeThreeChapterBook()
    const book = { itemId: "book-guard", title: "The Happy Prince", author: "Oscar Wilde", duration: 3600 }

    // Empty chapter summary throws 502 and does not write cache file
    await assert.rejects(
      () =>
        ensureChapterSummary(
          { itemId: "book-guard", bookTitle: book.title, bookIndex, chapter: bookIndex.chapters[1], user },
          {
            complete: async () => ({ text: "   ", model: "m1", usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } }),
            recordUsage: async () => {},
            checkBudget: () => ({ allowed: true }),
          },
        ),
      (err) => err.status === 502,
    )
    assert.equal(existsSync(chapterCachePath("book-guard", 1)), false)

    // Switching model invalidates in-memory recap cache
    let recapCalls = 0
    const makeDeps = (model, empty = false) => ({
      complete: async (req) => {
        if (req.json) {
          recapCalls++
          return {
            text: empty ? "" : JSON.stringify({ previously: `From ${model}`, whereYouLeftOff: "Scene." }),
            model,
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          }
        }
        return { text: "Chapter summary.", model, usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } }
      },
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { provider: "openai", model, allowNoEpubRecap: false },
    })

    // Empty recap throws 502 and is not cached
    await assert.rejects(
      () => generateRecap({ book, bookIndex, posInput: "sentence=c3-s1", user }, makeDeps("model-a", true)),
      (err) => err.status === 502,
    )

    const r1 = await generateRecap({ book, bookIndex, posInput: "sentence=c3-s1", user }, makeDeps("model-a"))
    assert.equal(r1.previously, "From model-a")
    const r2 = await generateRecap({ book, bookIndex, posInput: "sentence=c3-s1", user }, makeDeps("model-b"))
    assert.equal(r2.previously, "From model-b")
    assert.equal(recapCalls, 3) // 1 empty + model-a + model-b
  })

  it("reports chapter and writing steps through onStep during a sync recap", async () => {
    const bookIndex = makeThreeChapterBook()
    const book = { itemId: "book-steps", title: "The Happy Prince", author: "Oscar Wilde", duration: 3600 }
    const steps = []
    const deps = {
      complete: async (req) =>
        req.json
          ? { text: JSON.stringify({ previously: "P.", whereYouLeftOff: "W." }), model: "m", usage: {} }
          : { text: "Chapter summary.", model: "m", usage: {} },
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { allowNoEpubRecap: false },
    }
    const res = await generateRecap(
      { book, bookIndex, posInput: "sentence=c3-s1", user, onStep: (step, d = {}) => steps.push({ step, ...d }) },
      deps,
    )
    assert.equal(res.status, "ready")
    const chapterSteps = steps.filter((s) => s.step === "chapters")
    assert.ok(chapterSteps.length > 0)
    assert.equal(chapterSteps[0].done, 0)
    assert.equal(chapterSteps.at(-1).done, chapterSteps.at(-1).total)
    assert.equal(chapterSteps[0].total, 3)
    assert.equal(steps.at(-1).step, "writing")

    // Second time all chapters are cached: no chapter steps, straight to writing
    clearRecapCaches()
    steps.length = 0
    await generateRecap(
      { book, bookIndex, posInput: "sentence=c3-s1", user, onStep: (step, d = {}) => steps.push({ step, ...d }) },
      deps,
    )
    assert.deepEqual(steps.map((s) => s.step), ["writing"])
  })
})
