// Phase 0: prove that Storyteller's aligner plus an external whisper service can
// produce a usable read-along sync map for one book (epub + m4b).
//
//   node src/phase0.mjs --epub book.epub --audio book.m4b \
//     --whisper http://localhost:9000 --out out [--language en] [--max-chapters 3]
//
// Output, in --out:
//   <audio name>.readaloud.epub   marked-up epub with readaloud/sync.json inside
//   sync.json                     the same sync map, for inspection
//   spotcheck.txt                 sentences with timestamps to verify by ear
//   .work/                        chunks and transcriptions (reused on re-runs)

import { execFile } from "node:child_process"
import { existsSync, openAsBlob } from "node:fs"
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, extname, join, posix } from "node:path"
import { parseArgs, promisify } from "node:util"

import { align, ctcAlign, emit, markup } from "@storyteller/align"
import { Epub } from "@storyteller/epub"
import { Agent } from "undici"

const run = promisify(execFile)

const { values: args } = parseArgs({
  options: {
    epub: { type: "string" },
    audio: { type: "string" },
    whisper: { type: "string", default: "http://localhost:9000" },
    out: { type: "string", default: "out" },
    language: { type: "string", default: "en" },
    "max-chapters": { type: "string" },
    "chunk-seconds": { type: "string", default: "1800" },
    // whisper: transcribe with the external service, then text-align
    // ctc: no transcription; compare audio to the book text with a CTC model
    aligner: { type: "string", default: "whisper" },
    "ctc-model": { type: "string", default: "quartznet15x5" },
    "ctc-device": { type: "string", default: "cpu" },
  },
})
if (!["whisper", "ctc"].includes(args.aligner)) {
  console.error(`unknown --aligner ${args.aligner}; use whisper or ctc`)
  process.exit(2)
}

if (!args.epub || !args.audio) {
  console.error("usage: phase0.mjs --epub <file.epub> --audio <file.m4b> [--whisper url] [--out dir]")
  process.exit(2)
}

const locale = new Intl.Locale(args.language)
const workDir = join(args.out, ".work")
const chunkDir = join(workDir, "chunks")
const transcriptDir = join(workDir, "transcriptions")
await mkdir(chunkDir, { recursive: true })
await mkdir(transcriptDir, { recursive: true })

const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m)
const fmtTime = (s) => {
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h}:${String(m).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`
}

// ------------------------------------------------------------ 1. audio chunks

async function probe(file) {
  const { stdout } = await run("ffprobe", [
    "-v", "quiet", "-print_format", "json", "-show_format", "-show_chapters", file,
  ], { maxBuffer: 64 * 1024 * 1024 })
  return JSON.parse(stdout)
}

const probed = await probe(args.audio)
const totalDuration = parseFloat(probed.format.duration)

// split on the m4b's own chapters; fall back to fixed-size pieces
let segments = (probed.chapters ?? []).map((c) => ({
  start: parseFloat(c.start_time),
  end: parseFloat(c.end_time),
  title: c.tags?.title ?? "",
}))
if (segments.length === 0) {
  const size = parseFloat(args["chunk-seconds"])
  for (let t = 0; t < totalDuration; t += size) {
    segments.push({ start: t, end: Math.min(t + size, totalDuration), title: "" })
  }
}
if (args["max-chapters"]) segments = segments.slice(0, parseInt(args["max-chapters"], 10))

log(`audio: ${fmtTime(totalDuration)} total, using ${segments.length} chunk(s)`)

const chunks = []
for (const [i, seg] of segments.entries()) {
  const name = `${String(i + 1).padStart(4, "0")}.mp3`
  const path = join(chunkDir, name)
  if (!existsSync(path)) {
    // mono 16 kHz is all whisper uses, and keeps uploads small
    await run("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      "-ss", seg.start.toFixed(3), "-to", seg.end.toFixed(3), "-i", args.audio,
      "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k",
      path,
    ])
  }
  chunks.push({ name, path, ...seg })
}
await writeFile(join(workDir, "chunks.json"), JSON.stringify(chunks, null, 2))

// --------------------------------------------------------- 2. transcription

// transcription of a long chapter on CPU can take many minutes before the
// response starts, so switch off undici's default 5 minute timeouts
const patient = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

async function transcribeChunk(chunk) {
  const url = new URL("/asr", args.whisper)
  url.search = new URLSearchParams({
    task: "transcribe",
    language: args.language,
    word_timestamps: "true",
    output: "json",
    encode: "true",
  }).toString()

  const form = new FormData()
  form.append("audio_file", await openAsBlob(chunk.path, { type: "audio/mpeg" }), chunk.name)

  const res = await fetch(url, { method: "POST", body: form, dispatcher: patient })
  if (!res.ok) {
    throw new Error(`whisper returned ${res.status} for ${chunk.name}: ${(await res.text()).slice(0, 500)}`)
  }
  const body = await res.json()

  // same conversion Storyteller applies to OpenAI-style verbose json
  const timeline = []
  for (const segment of body.segments ?? []) {
    for (const word of segment.words ?? []) {
      const text = word.word.trim()
      if (!text) continue
      timeline.push({
        type: "word",
        text,
        startTime: word.start,
        endTime: word.end,
        confidence: word.probability ?? 0,
      })
    }
  }
  if (timeline.length === 0) {
    throw new Error(`no word timestamps in whisper response for ${chunk.name}; is word_timestamps supported?`)
  }
  return { transcript: (body.text ?? "").trim(), timeline }
}

const audioTotal = chunks.reduce((acc, c) => acc + (c.end - c.start), 0)
let audioSeconds = 0
let wallSeconds = 0
for (const chunk of args.aligner === "whisper" ? chunks : []) {
  const out = join(transcriptDir, chunk.name.replace(/\.mp3$/, ".json"))
  if (existsSync(out)) continue
  const started = performance.now()
  log(`transcribing ${chunk.name} (${fmtTime(chunk.end - chunk.start)}) ${chunk.title}`)
  let result
  for (let attempt = 1; ; attempt++) {
    try {
      result = await transcribeChunk(chunk)
      break
    } catch (error) {
      // connection drops (service restarting, upload cut off) are worth a retry;
      // an HTTP error response from whisper is not
      const transient = error instanceof TypeError && error.message === "fetch failed"
      if (!transient || attempt >= 4) throw error
      const wait = 30 * attempt
      log(`  ${error.cause?.message ?? error.message}; retrying in ${wait}s (attempt ${attempt + 1}/4)`)
      await new Promise((r) => setTimeout(r, wait * 1000))
    }
  }
  await writeFile(out, JSON.stringify(result))
  const took = (performance.now() - started) / 1000
  audioSeconds += chunk.end - chunk.start
  wallSeconds += took
  log(`  done in ${took.toFixed(0)}s, ${result.timeline.length} words, ${((chunk.end - chunk.start) / took).toFixed(2)}x realtime`)
}
// The aligner finds book sentences in `transcript` and maps them back to times
// through each word's character offsets, so every entry needs them. Rebuild the
// transcript from the words so the offsets are exact. Also repairs files
// written before this step existed.
function withOffsets({ timeline }) {
  let transcript = ""
  let codePoints = 0
  const entries = timeline.map((entry) => {
    if (transcript) {
      transcript += " "
      codePoints += 1
    }
    const startOffsetUtf16 = transcript.length
    const startOffsetUtf32 = codePoints
    transcript += entry.text
    codePoints += [...entry.text].length
    return {
      ...entry,
      startOffsetUtf16,
      endOffsetUtf16: transcript.length,
      startOffsetUtf32,
      endOffsetUtf32: codePoints,
    }
  })
  return { transcript, timeline: entries }
}

for (const chunk of args.aligner === "whisper" ? chunks : []) {
  const file = join(transcriptDir, chunk.name.replace(/\.mp3$/, ".json"))
  const saved = JSON.parse(await readFile(file, "utf-8"))
  if (saved.timeline[0]?.startOffsetUtf16 === undefined) {
    await writeFile(file, JSON.stringify(withOffsets(saved)))
  }
}

if (wallSeconds > 0) {
  const factor = audioSeconds / wallSeconds
  log(`transcription speed ${factor.toFixed(2)}x realtime; the whole book would take about ${fmtTime(totalDuration / factor)}`)
}

// ------------------------------------------------------ 3. markup and align

const markedPath = join(workDir, "marked.epub")
const alignedPath = join(workDir, "aligned.epub")

log("marking up sentences")
await markup(args.epub, markedPath, { granularity: "sentence", primaryLocale: locale })

const alignOptions = { granularity: "sentence", textRef: "id-fragment", primaryLocale: locale }

if (args.aligner === "ctc") {
  const emissionsDir = join(workDir, `emissions-${args["ctc-model"]}`)
  log(`computing CTC emissions with ${args["ctc-model"]} on ${args["ctc-device"]}`)
  const emitStart = performance.now()
  let lastShown = -1
  await emit(chunkDir, emissionsDir, {
    engine: "ctc-local",
    device: args["ctc-device"],
    model: args["ctc-model"],
    language: locale,
    onProgress: (p) => {
      const pct = Math.floor(p * 10) * 10
      if (pct !== lastShown) {
        lastShown = pct
        log(`  emissions ${pct}%`)
      }
    },
  })
  const took = (performance.now() - emitStart) / 1000
  const factor = audioTotal / took
  log(`emissions done in ${took.toFixed(0)}s, ${factor.toFixed(1)}x realtime; the whole book would take about ${fmtTime(totalDuration / factor)}`)
  log("aligning (ctc)")
  const alignStart = performance.now()
  await ctcAlign(markedPath, alignedPath, emissionsDir, chunkDir, alignOptions)
  log(`aligned in ${((performance.now() - alignStart) / 1000).toFixed(0)}s`)
} else {
  log("aligning")
  const alignStart = performance.now()
  await align(markedPath, alignedPath, transcriptDir, chunkDir, alignOptions)
  log(`aligned in ${((performance.now() - alignStart) / 1000).toFixed(0)}s`)
}

// ---------------------------------------- 4. sync map on the m4b's timeline

const chunkByName = new Map(chunks.map((c) => [c.name, c]))
const seconds = (v) => {
  // SMIL clock values: "12.345s", "12.345", "1:02:03.5", "02:03.5"
  if (v.endsWith("ms")) return parseFloat(v) / 1000
  if (v.endsWith("s")) return parseFloat(v)
  const parts = v.split(":").map(parseFloat)
  return parts.reduce((acc, p) => acc * 60 + p, 0)
}
const attr = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1]

const items = []
let skippedHoles = 0
{
  using epub = await Epub.from(alignedPath)
  const manifest = await epub.getManifest()
  for (const spineItem of await epub.getSpineItems()) {
    const overlay = spineItem.mediaOverlay && manifest[spineItem.mediaOverlay]
    if (!overlay) continue
    const smil = await epub.readItemContents(overlay.id, "utf-8")
    for (const par of smil.match(/<par\b[\s\S]*?<\/par>/g) ?? []) {
      if (par.includes("audio-only")) {
        skippedHoles++
        continue
      }
      const text = /<text\b[^>]*>/.exec(par)?.[0]
      const audio = /<audio\b[^>]*>/.exec(par)?.[0]
      if (!text || !audio) continue
      const id = attr(text, "src")?.split("#")[1]
      const chunk = chunkByName.get(decodeURIComponent(posix.basename(attr(audio, "src") ?? "")))
      if (!id || !chunk) continue
      items.push({
        href: spineItem.href,
        id,
        start: +(chunk.start + seconds(attr(audio, "clipBegin") ?? "0")).toFixed(3),
        end: +(chunk.start + seconds(attr(audio, "clipEnd") ?? "0")).toFixed(3),
      })
    }
  }
}
items.sort((a, b) => a.start - b.start)

const sync = {
  version: 1,
  generator: `readaloud-worker phase0 (Storyteller align 0.2.18, ${args.aligner === "ctc" ? `ctc ${args["ctc-model"]}` : "whisper"})`,
  language: args.language,
  textRef: "id",
  audio: [{ file: basename(args.audio), duration: totalDuration }],
  items,
}
await writeFile(join(args.out, "sync.json"), JSON.stringify(sync, null, 2))

// ----------------------- 5. readaloud epub: marked-up text + sync map, no audio

const stem = basename(args.audio, extname(args.audio))
const readaloudPath = join(args.out, `${stem}.readaloud.epub`)
await copyFile(alignedPath, readaloudPath)
{
  using epub = await Epub.from(readaloudPath)
  const manifest = await epub.getManifest()
  for (const item of Object.values(manifest)) {
    if (item.mediaType?.startsWith("audio/") || item.mediaType === "application/smil+xml") {
      await epub.removeManifestItem(item.id)
    } else if (item.mediaOverlay) {
      const { id, mediaOverlay: _drop, ...rest } = item
      await epub.updateManifestItem(id, rest)
    }
  }
  await epub.addManifestItem(
    { id: "readaloud-sync", href: "readaloud/sync.json", mediaType: "application/json" },
    new TextEncoder().encode(JSON.stringify(sync)),
  )
  await epub.saveAndClose()
}

// ------------------------------------------------------------- 6. report

const textOf = async (epub, href, id) => {
  const manifest = await epub.getManifest()
  const item = Object.values(manifest).find((m) => m.href === href)
  if (!item) return "?"
  const xhtml = await epub.readItemContents(item.id, "utf-8")
  const open = new RegExp(`<([a-z]+)\\b[^>]*\\bid="${id}"[^>]*>`).exec(xhtml)
  if (!open) return "?"
  const rest = xhtml.slice(open.index + open[0].length)
  const close = rest.indexOf(`</${open[1]}>`)
  return rest.slice(0, close).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()
}

const coveredUntil = items.at(-1)?.end ?? 0
const lines = [
  `aligned sentences: ${items.length} (skipped ${skippedHoles} audio-only gaps)`,
  `audio covered by the transcribed chunks: ${fmtTime(chunks.at(-1)?.end ?? 0)} of ${fmtTime(totalDuration)}`,
  `last aligned sentence ends at ${fmtTime(coveredUntil)}`,
  "",
  "Spot check: play the m4b at each timestamp and compare with the sentence.",
  "",
]
{
  using epub = await Epub.from(readaloudPath)
  const step = Math.max(1, Math.floor(items.length / 15))
  for (let i = 0; i < items.length; i += step) {
    const it = items[i]
    lines.push(`[${fmtTime(it.start)} - ${fmtTime(it.end)}] ${await textOf(epub, it.href, it.id)}`)
  }
}
await writeFile(join(args.out, "spotcheck.txt"), lines.join("\n") + "\n")
console.log("\n" + lines.join("\n"))
log(`wrote ${readaloudPath}`)

// clean up scratch epubs only; chunks and transcriptions stay for re-runs
await rm(markedPath, { force: true })
