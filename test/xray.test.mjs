import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"
import { deflateRawSync } from "node:zlib"

import { extractEpubIndex } from "../src/ai/book-text.mjs"
import { ensureChapterSummary, readChapterRecord, setChaptersDataDir } from "../src/ai/chapters.mjs"
import {
  clearXrayCaches,
  countEntityMentions,
  emptyEntities,
  generateXray,
  mergeEntityDelta,
  parseXrayDelta,
} from "../src/ai/xray.mjs"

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

function makeBook() {
  const ch1 =
    "High above the city of Sans-Souci stood the gilded statue of the Happy Prince. " +
    "The Prince was admired by every Town Councillor for his golden leaf and sapphire eyes. " +
    "Children gazed up at the Happy Prince on their way to the Cathedral."
  const ch2Early =
    "One chilly autumn night there flew over the city a little Swallow who had stayed behind when his flock departed for Egypt. " +
    "The Swallow settled between the feet of the Happy Prince, preparing to sleep beneath the golden statue. " +
    "Suddenly a large drop of water fell upon the Swallow from the weeping eyes of the Happy Prince, who told him of the suffering across the city."
  const ch2Spoiler =
    "FUTURE CHAPTER 2 SPOILER: The Mayor ordered the statue torn down by the Foundry Overseer."
  const ch3Spoiler =
    "FUTURE CHAPTER 3 SPOILER: An Angel carried the lead heart and the dead bird to Paradise."

  const sync = {
    version: 1,
    items: [
      { href: "ch1.xhtml", id: "c1-s1", start: 0, end: 25 },
      { href: "ch2.xhtml", id: "c2-s1", start: 25, end: 55 },
      { href: "ch2.xhtml", id: "c2-s2", start: 55, end: 70 },
      { href: "ch3.xhtml", id: "c3-s1", start: 70, end: 90 },
    ],
  }

  const buf = makeZip({
    "META-INF/container.xml": `<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`,
    "content.opf": `<package version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:language>en</dc:language></metadata>
      <manifest>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="c3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
        <item id="sync" href="readaloud/sync.json" media-type="application/json"/>
      </manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine>
    </package>`,
    "ch1.xhtml": `<html><body><h1>Chapter 1</h1><p><span id="c1-s1">${ch1}</span></p></body></html>`,
    "ch2.xhtml": `<html><body><h1>Chapter 2</h1><p><span id="c2-s1">${ch2Early}</span> <span id="c2-s2">${ch2Spoiler}</span></p></body></html>`,
    "ch3.xhtml": `<html><body><h1>Chapter 3</h1><p><span id="c3-s1">${ch3Spoiler}</span></p></body></html>`,
    "readaloud/sync.json": JSON.stringify(sync),
  })

  return extractEpubIndex(buf, { fingerprint: "hp.epub:2000:1" })
}

describe("Phase 3: incremental spoiler-free X-Ray", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-xray-"))
  const user = { id: "u1", username: "gert" }

  beforeEach(() => {
    rmSync(join(dir, "ai"), { recursive: true, force: true })
    setChaptersDataDir(join(dir, "ai"))
    clearXrayCaches()
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("merges entity deltas without mutating prior snapshots and counts exact word-boundary mentions", () => {
    const ch1Snap = mergeEntityDelta(
      emptyEntities(),
      {
        people: [{ name: "Happy Prince", aliases: ["Prince"], description: "A gilded statue." }],
        places: [{ name: "Sans-Souci", aliases: [], description: "The city." }],
        terms: [],
      },
      { chapterIndex: 0, chapterTitle: "Chapter 1" },
    )

    const ch2Snap = mergeEntityDelta(
      ch1Snap,
      {
        people: [
          { name: "The Prince", aliases: ["Prince"], description: "A gilded statue who weeps for the poor." },
          { name: "Swallow", aliases: [], description: "A migrating bird." },
        ],
        places: [],
        terms: [],
      },
      { chapterIndex: 1, chapterTitle: "Chapter 2" },
    )

    // Prior snapshot is untouched (no spoiler leakage backwards)
    assert.equal(ch1Snap.people.length, 1)
    assert.equal(ch1Snap.people[0].description, "A gilded statue.")

    // Matched via alias "Prince": preserved firstChapterIndex=0, merged alias, updated description
    assert.equal(ch2Snap.people.length, 2)
    assert.equal(ch2Snap.people[0].name, "Happy Prince")
    assert.equal(ch2Snap.people[0].firstChapterIndex, 0)
    assert.equal(ch2Snap.people[0].description, "A gilded statue who weeps for the poor.")
    assert.ok(ch2Snap.people[0].aliases.includes("The Prince"))

    // Exact word-boundary mention counting: "Prince" does not match "Princess"
    const text = "The Happy Prince met a Princess. The Prince spoke."
    assert.equal(countEntityMentions(text, { name: "Happy Prince", aliases: ["Prince"] }), 2)
  })

  it("builds incremental X-Ray strictly up to position, shares chapters/<n>.json with Recap, supports cachedOnly and translation", async () => {
    const bookIndex = makeBook()
    const book = { itemId: "book-hp", title: "The Happy Prince", author: "Oscar Wilde" }
    let llmCalls = 0

    const mockComplete = async (req) => {
      llmCalls++
      const msg = req.messages[0].content
      assert.ok(!msg.includes("FUTURE CHAPTER 2 SPOILER"), "ch2 spoiler leaked into X-Ray prompt!")
      assert.ok(!msg.includes("FUTURE CHAPTER 3 SPOILER"), "ch3 spoiler leaked into X-Ray prompt!")

      if (req.system.includes("Translate the values")) {
        return {
          text: JSON.stringify({
            "people:happy-prince": "Een verguld standbeeld dat huilt om de armen.",
            "people:swallow": "Een kleine zwaluw op weg naar Egypte.",
            "places:sans-souci": "De stad onder het standbeeld.",
            "places:egypt": "Het warme zuiden.",
          }),
          model: "test-model",
          usage: { inputTokens: 80, outputTokens: 50, totalTokens: 130 },
        }
      }

      if (msg.includes("in progress")) {
        return {
          text: JSON.stringify({
            people: [
              { name: "Happy Prince", aliases: ["Prince"], description: "A gilded statue weeping over the city's suffering." },
              { name: "Swallow", aliases: [], description: "A little bird resting beneath the statue." },
            ],
            places: [{ name: "Egypt", aliases: [], description: "Where the Swallow's flock migrated." }],
            terms: [],
          }),
          model: "test-model",
          usage: { inputTokens: 120, outputTokens: 60, totalTokens: 180 },
        }
      }

      // Chapter 1 extraction
      return {
        text: JSON.stringify({
          people: [{ name: "Happy Prince", aliases: ["Prince"], description: "A gilded statue admired by the city." }],
          places: [{ name: "Sans-Souci", aliases: [], description: "The city overlooking the square." }],
          terms: [],
        }),
        model: "test-model",
        usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      }
    }

    const deps = {
      complete: mockComplete,
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { provider: "openai", model: "test-model" },
    }

    // First write a Recap chapter summary into chapters/0.json to verify X-Ray preserves it
    await ensureChapterSummary(
      { itemId: book.itemId, bookTitle: book.title, bookIndex, chapter: bookIndex.chapters[0], user },
      {
        complete: async () => ({ text: "Summary of chapter 1.", model: "test-model", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
        recordUsage: async () => {},
        checkBudget: () => ({ allowed: true }),
      },
    )

    // cachedOnly before X-Ray is built returns uncached with 0 LLM calls
    const before = await generateXray({ book, bookIndex, posInput: "sentence=c2-s1", cachedOnly: true, user }, deps)
    assert.equal(before.status, "uncached")
    assert.equal(llmCalls, 0)

    // Async prep starts chapter 0 extraction, then polling reaches ready with ch0 + ch1 partial
    const prep = await generateXray({ book, bookIndex, posInput: "sentence=c2-s1", prepare: "async", language: "en", user }, deps)
    assert.equal(prep.status, "preparing")
    assert.equal(prep.total, 1)

    let ready
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 15))
      ready = await generateXray({ book, bookIndex, posInput: "sentence=c2-s1", prepare: "async", language: "en", user }, deps)
      if (ready.status === "ready") break
    }
    assert.equal(ready.status, "ready")
    assert.equal(ready.people.length, 2)
    assert.equal(ready.people[0].name, "Happy Prince")
    assert.equal(ready.people[0].mentions, 5) // 3 in ch1 + 2 in ch2Early
    assert.equal(ready.people[0].firstChapterTitle, "Chapter 1")
    assert.equal(ready.people[1].name, "Swallow")
    assert.equal(ready.people[1].mentions, 3)
    assert.equal(ready.people[1].firstChapterTitle, "Chapter 2")

    // Verify chapters/0.json kept BOTH Recap's summary and X-Ray's snapshot!
    const ch0File = await readChapterRecord(book.itemId, 0, bookIndex.fingerprint)
    assert.equal(ch0File.summary, "Summary of chapter 1.")
    assert.equal(ch0File.xray.entities.people[0].name, "Happy Prince")

    // cachedOnly now returns cached entities with 0 additional LLM calls
    const callsBeforeCached = llmCalls
    const cachedRes = await generateXray({ book, bookIndex, posInput: "sentence=c2-s1", cachedOnly: true, user }, deps)
    assert.equal(cachedRes.status, "ready")
    assert.equal(cachedRes.people.length, 2)
    assert.equal(llmCalls, callsBeforeCached)

    // Dutch request translates descriptions in 1 call while preserving entity names & reusing chapter cache
    const dutch = await generateXray({ book, bookIndex, posInput: "sentence=c2-s1", language: "nl", user }, deps)
    assert.equal(dutch.language, "nl")
    assert.equal(dutch.people[0].name, "Happy Prince")
    assert.match(dutch.people[0].description, /verguld standbeeld/)
    assert.equal(llmCalls, callsBeforeCached + 1)

    // Missing EPUB throws 422
    await assert.rejects(
      () => generateXray({ book, bookIndex: null, posInput: "time=30", user }, deps),
      (err) => err.status === 422 && err.code === "no-epub",
    )
  })

  it("parses fenced X-Ray delta JSON and rejects malformed output without caching", async () => {
    const parsed = parseXrayDelta('```json\n{"people":[{"name":"Alice","aliases":["Al"],"description":"Curious girl."}],"places":[],"terms":[]}\n```')
    assert.equal(parsed.people.length, 1)
    assert.equal(parsed.people[0].name, "Alice")
    assert.equal(parseXrayDelta("not json at all"), null)
    assert.equal(parseXrayDelta(""), null)

    const bookIndex = makeBook()
    const book = { itemId: "book-bad-xray", title: "Test", author: "Author" }
    await assert.rejects(
      () =>
        generateXray(
          { book, bookIndex, posInput: "sentence=c2-s1", user },
          {
            complete: async () => ({ text: "Sorry, I cannot do that.", model: "m", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
            recordUsage: async () => {},
            checkBudget: () => ({ allowed: true }),
            settings: { provider: "openai", model: "m" },
          },
        ),
      (err) => err.status === 502,
    )
    const rec = await readChapterRecord("book-bad-xray", 0, bookIndex.fingerprint)
    assert.equal(rec, null)
  })
})
