import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { deflateRawSync } from "node:zlib"

import {
  extractEpubIndex,
  loadBookIndex,
  parseEpubCfi,
  resolvePosition,
  setAiDataDir,
  sliceUpTo,
} from "../src/ai/book-text.mjs"

/** Builds a valid ZIP buffer in memory (with deflate compression) for EPUB tests. */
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
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)

    localParts.push(local, compBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10) // deflate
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

function makeReadaloudEpub() {
  const longFiller = "The swallow rested on the gilded pedestal and watched the lanterns flicker across the square. ".repeat(35)
  const sync = {
    version: 1,
    language: "en",
    items: [
      { href: "Text/ch1.xhtml", id: "ch1-s1", start: 0, end: 4.2 },
      { href: "Text/ch1.xhtml", id: "ch1-s2", start: 4.2, end: 9.8 },
      { href: "Text/ch2.xhtml", id: "ch2-s1", start: 10.0, end: 15.5 },
      { href: "Text/ch2.xhtml", id: "ch2-s2", start: 15.5, end: 22.0 },
      { href: "Text/ch2.xhtml", id: "ch2-s3", start: 22.0, end: 30.0 },
    ],
  }

  return makeZip({
    "META-INF/container.xml": `<?xml version="1.0"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
      </container>`,
    "OEBPS/content.opf": `<?xml version="1.0"?>
      <package version="3.0" xmlns="http://www.idpf.org/2007/opf">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:language>en</dc:language><dc:title>The Happy Prince</dc:title></metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
          <item id="sync" href="readaloud/sync.json" media-type="application/json"/>
        </manifest>
        <spine>
          <itemref idref="ch1"/>
          <itemref idref="ch2"/>
        </spine>
      </package>`,
    "OEBPS/nav.xhtml": `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
      <nav epub:type="toc"><ol><li><a href="Text/ch1.xhtml">Chapter One</a></li><li><a href="Text/ch2.xhtml">Chapter Two</a></li></ol></nav>
    </body></html>`,
    "OEBPS/Text/ch1.xhtml": `<html><body>
      <h1>Chapter One</h1>
      <p><span id="ch1-s1">High above the city stood the statue of the Happy Prince.</span> <span id="ch1-s2">${longFiller}</span></p>
    </body></html>`,
    "OEBPS/Text/ch2.xhtml": `<html><body>
      <h1>Chapter Two</h1>
      <p><span id="ch2-s1">One night there flew over the city a little Swallow.</span></p>
      <p><span id="ch2-s2">His friends had gone away to Egypt six weeks before.</span> <span id="ch2-s3">SECRET SPOILER ENDING REVEALED HERE.</span></p>
    </body></html>`,
    "OEBPS/readaloud/sync.json": JSON.stringify(sync),
  })
}

function makePlainEpub2() {
  return makeZip({
    "META-INF/container.xml": `<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`,
    "content.opf": `<package version="2.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:language>nl</dc:language></metadata>
      <manifest>
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine toc="ncx"><itemref idref="c1"/></spine>
    </package>`,
    "toc.ncx": `<ncx><navMap><navPoint id="n1"><navLabel><text>Eerste Hoofdstuk</text></navLabel><content src="c1.xhtml"/></navPoint></navMap></ncx>`,
    "c1.xhtml": `<html><body><p>De zon kwam op boven het water. Een kleine vogel vloog voorbij.</p><p>Niemand wist wat er daarna gebeurde.</p></body></html>`,
  })
}

describe("EPUB position -> text mapping", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-book-"))
  setAiDataDir(join(dir, "ai"))

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("parses EPUB CFI spine index and element steps", () => {
    const parsed = parseEpubCfi("epubcfi(/6/4[ch2]!/4/6/2[ch2-s2]/1:0)")
    assert.deepEqual(parsed, { spineIndex: 1, steps: [4, 6, 2], ids: ["ch2-s2"] })

    const range = parseEpubCfi("epubcfi(/6/4!/4/4,/2/1:0,/4/1:5)")
    assert.deepEqual(range, { spineIndex: 1, steps: [4, 4, 2], ids: [] })
  })

  it("resolves sentence, CFI, audio time, and fraction with spoiler safety", () => {
    const index = extractEpubIndex(makeReadaloudEpub())
    assert.equal(index.hasSync, true)
    assert.equal(index.chapters.length, 2)
    assert.equal(index.chapters[0].title, "Chapter One")
    assert.equal(index.chapters[1].title, "Chapter Two")

    // 1. Exact sentence id (both bare and href#id)
    const byId = resolvePosition(index, "sentence=ch2-s1")
    assert.equal(byId.method, "sentence")
    assert.equal(byId.exact, true)
    assert.equal(byId.sentence.id, "ch2-s1")
    assert.equal(byId.chapterIndex, 1)

    const byQualified = resolvePosition(index, "sentence=Text/ch2.xhtml#ch2-s2")
    assert.equal(byQualified.sentence.id, "ch2-s2")

    // 2. CFI of second <p> in Chapter Two (spine index 1 -> /6/4!, body /4, h1 /2, first p /4, second p /6)
    const byCfi = resolvePosition(index, "cfi=epubcfi(/6/4!/4/6/2/1:0)")
    assert.equal(byCfi.method, "cfi")
    assert.equal(byCfi.sentence.id, "ch2-s2")

    // 3. Audio playback time via sync.json
    const byTime = resolvePosition(index, "time=12.4")
    assert.equal(byTime.method, "time")
    assert.equal(byTime.sentence.id, "ch2-s1")

    // 4. Fraction applies 1-page (~1800 char) safety margin so spoilers at the end never leak
    const byFraction = resolvePosition(index, "fraction=0.95")
    assert.equal(byFraction.method, "fraction")
    assert.equal(byFraction.exact, false)
    const slice = sliceUpTo(index, byFraction.sentenceIndex)
    assert.ok(!slice.currentChapterText.includes("SECRET SPOILER ENDING"))
    assert.ok(!slice.recentText.includes("SECRET SPOILER ENDING"))

    // Slicing at ch2-s1 includes ch1 in completedChapters and strictly stops before ch2-s2/s3
    const ch2Slice = sliceUpTo(index, byId.sentenceIndex)
    assert.equal(ch2Slice.completedChapters.length, 1)
    assert.equal(ch2Slice.completedChapters[0].title, "Chapter One")
    assert.ok(ch2Slice.currentChapterText.includes("little Swallow"))
    assert.ok(!ch2Slice.currentChapterText.includes("Egypt"))
    assert.ok(!ch2Slice.currentChapterText.includes("SECRET SPOILER"))
  })

  it("reads plain EPUB 2 with NCX TOC and caches text index on disk", async () => {
    const epubPath = join(dir, "dutch.epub")
    writeFileSync(epubPath, makePlainEpub2())

    const idx = await loadBookIndex("item-nl", epubPath)
    assert.equal(idx.language, "nl")
    assert.equal(idx.hasSync, false)
    assert.equal(idx.chapters[0].title, "Eerste Hoofdstuk")
    assert.equal(idx.sentences.length, 3)

    // Second paragraph CFI (/6/2!/4/4/1:0) resolves to the 3rd sentence
    const pos = resolvePosition(idx, "cfi=epubcfi(/6/2!/4/4/1:0)")
    assert.match(pos.sentence.text, /Niemand wist/)

    // Disk cache hit returns equivalent index
    const cached = await loadBookIndex("item-nl", epubPath)
    assert.equal(cached.sentences.length, 3)
    assert.equal(cached.fingerprint, idx.fingerprint)
  })

  it("keeps CFI element indices aligned past skipped elements like <svg> and guards loadBookIndex", async () => {
    const svgEpub = makeZip({
      "META-INF/container.xml": `<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>`,
      "content.opf": `<package version="3.0"><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
      "c1.xhtml": `<html><body><svg><text>ignored ornament</text></svg><p>First paragraph.</p><p>Second paragraph.</p></body></html>`,
    })
    const idx = extractEpubIndex(svgEpub)
    // <svg> is /4/2, first <p> is /4/4, second <p> is /4/6
    assert.equal(idx.sentences.length, 2)
    assert.deepEqual(idx.sentences[0].cfiSteps, [4, 4])
    assert.deepEqual(idx.sentences[1].cfiSteps, [4, 6])
    assert.equal(resolvePosition(idx, "cfi=epubcfi(/6/2!/4/6/1:0)").sentence.text, "Second paragraph.")

    // Path traversal itemIds are rejected
    const epubPath = join(dir, "concurrent.epub")
    writeFileSync(epubPath, svgEpub)
    await assert.rejects(() => loadBookIndex("../escape", epubPath), (err) => err.status === 400)
    await assert.rejects(() => loadBookIndex("a/b", epubPath), (err) => err.status === 400)

    // Concurrent uncached loads resolve cleanly without racing on temp files
    const [a, b, c] = await Promise.all([
      loadBookIndex("item-concurrent", epubPath),
      loadBookIndex("item-concurrent", epubPath),
      loadBookIndex("item-concurrent", epubPath),
    ])
    assert.equal(a.sentences.length, 2)
    assert.equal(b.sentences.length, 2)
    assert.equal(c.sentences.length, 2)
  })
})
