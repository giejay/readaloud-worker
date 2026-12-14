import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"
import { deflateRawSync } from "node:zlib"

import { answerAsk } from "../src/ai/ask.mjs"
import { extractEpubIndex } from "../src/ai/book-text.mjs"
import { ensureChapterSummary, setChaptersDataDir } from "../src/ai/chapters.mjs"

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
    "High above the city stood the gilded statue of the Happy Prince covered with thin leaves of fine gold and sapphires. " +
    "The Town Councillors admired him as a symbol of municipal pride and beauty."
  const ch2Early =
    "A little Swallow landed between the feet of the statue and noticed teardrops falling onto his feathers. " +
    "The Prince asked him to bring the ruby from his sword-hilt to a seamstress."
  const ch2Future =
    "SECRET SPOILER: Later the Swallow dies of winter frost and the statue is melted down."

  const sync = {
    version: 1,
    items: [
      { href: "ch1.xhtml", id: "c1-s1", start: 0, end: 20 },
      { href: "ch2.xhtml", id: "c2-s1", start: 20, end: 40 },
      { href: "ch2.xhtml", id: "c2-s2", start: 40, end: 60 },
    ],
  }

  const buf = makeZip({
    "META-INF/container.xml": `<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`,
    "content.opf": `<package version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:language>en</dc:language></metadata>
      <manifest>
        <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="sync" href="readaloud/sync.json" media-type="application/json"/>
      </manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
    </package>`,
    "ch1.xhtml": `<html><body><h1>Chapter 1</h1><p><span id="c1-s1">${ch1}</span></p></body></html>`,
    "ch2.xhtml": `<html><body><h1>Chapter 2</h1><p><span id="c2-s1">${ch2Early}</span> <span id="c2-s2">${ch2Future}</span></p></body></html>`,
    "readaloud/sync.json": JSON.stringify(sync),
  })
  return extractEpubIndex(buf, { fingerprint: "ask.epub:100:1" })
}

describe("Phase 5: Ask (selection actions & spoiler-free Q&A)", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-ask-"))
  const user = { id: "u1", username: "gert" }

  beforeEach(() => {
    rmSync(join(dir, "ai"), { recursive: true, force: true })
    setChaptersDataDir(join(dir, "ai"))
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("handles translate, define, explain, and free Q&A strictly without spoilers", async () => {
    const bookIndex = makeBook()
    const book = { itemId: "book-ask", title: "The Happy Prince", author: "Oscar Wilde" }

    // Pre-cache Chapter 1 summary to confirm Ask uses it for free questions
    await ensureChapterSummary(
      { itemId: book.itemId, bookTitle: book.title, bookIndex, chapter: bookIndex.chapters[0], user },
      {
        complete: async () => ({ text: "The golden statue overlooks the city.", model: "m", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
        recordUsage: async () => {},
        checkBudget: () => ({ allowed: true }),
      },
    )

    const seen = []
    const deps = {
      complete: async (req) => {
        const lastMsg = req.messages.at(-1).content
        seen.push({ system: req.system, content: lastMsg, count: req.messages.length })
        assert.ok(!lastMsg.includes("SECRET SPOILER"), "spoiler leaked into Ask prompt!")
        assert.ok(!lastMsg.includes("melted down"), "spoiler leaked into Ask prompt!")
        return { text: "Here is the answer.", model: "m", usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } }
      },
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { allowNoEpubRecap: false },
    }

    // 1. Translate into Dutch
    const tr = await answerAsk(
      { book, bookIndex, posInput: "sentence=c2-s1", selection: { text: "sword-hilt", sentenceId: "ch2.xhtml#c2-s1" }, mode: "translate", language: "nl", user },
      deps,
    )
    assert.equal(tr.mode, "translate")
    assert.equal(tr.language, "nl")
    assert.match(seen.at(-1).system, /Dutch/)
    assert.match(seen.at(-1).content, /sword-hilt/)

    // 2. Define a single word
    const def = await answerAsk(
      { book, bookIndex, posInput: "sentence=c2-s1", selection: "seamstress", mode: "define", language: "en", user },
      deps,
    )
    assert.equal(def.mode, "define")
    assert.match(seen.at(-1).content, /Define: "seamstress"/)

    // 3. Free question with history and cached chapter summary
    const free = await answerAsk(
      {
        book,
        bookIndex,
        posInput: "sentence=c2-s1",
        question: "Why is the statue crying?",
        mode: "free",
        history: [
          { role: "user", content: "Who is the Prince?" },
          { role: "assistant", content: "He is a gilded statue." },
        ],
        user,
      },
      deps,
    )
    assert.equal(free.spoilerSafe, true)
    assert.equal(seen.at(-1).count, 3) // 2 history turns + 1 current prompt
    assert.match(seen.at(-1).content, /The golden statue overlooks the city\./)
  })

  it("validates required inputs, handles missing EPUB, and rejects empty answers", async () => {
    const book = { itemId: "audio-only", title: "Dune", author: "Frank Herbert" }
    const okDeps = {
      complete: async () => ({ text: "Answer.", model: "m", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
      recordUsage: async () => {},
      checkBudget: () => ({ allowed: true }),
      settings: { allowNoEpubRecap: false },
    }

    await assert.rejects(
      () => answerAsk({ book, bookIndex: null, posInput: "time=100", question: "Who is Paul?", mode: "free", user }, okDeps),
      (err) => err.status === 422 && err.code === "no-epub",
    )

    // With allowNoEpubRecap: true, free question works with spoilerSafe: false warning
    const fallback = await answerAsk(
      { book, bookIndex: null, posInput: "time=100", question: "Who is Paul?", mode: "free", user },
      { ...okDeps, settings: { allowNoEpubRecap: true } },
    )
    assert.equal(fallback.spoilerSafe, false)
    assert.match(fallback.warning, /may contain spoilers/i)

    // Missing selection for translate -> 400
    await assert.rejects(
      () => answerAsk({ book, bookIndex: null, mode: "translate", user }, okDeps),
      (err) => err.status === 400,
    )

    // Empty LLM response -> 502
    await assert.rejects(
      () =>
        answerAsk(
          { book, bookIndex: null, selection: "hello", mode: "translate", user },
          { ...okDeps, complete: async () => ({ text: "  ", model: "m", usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } }) },
        ),
      (err) => err.status === 502,
    )
  })
})
