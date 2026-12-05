// Build one read-along from local files, without Audiobookshelf.
//
//   node src/cli.mjs --epub book.epub --audio book.m4b [--audio part2.mp3 ...]
//     [--out book.readaloud.epub] [--language en] [--work .work] [--force]
//
// Audio files are played in the order given. Chapters come from the audio
// files' own chapter marks.

import { execFile } from "node:child_process"
import { join, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"

import { buildReadaloud, readaloudPathFor, readExistingSync, sourceFingerprint } from "./pipeline.mjs"

const run = promisify(execFile)

const { values: args } = parseArgs({
  options: {
    epub: { type: "string" },
    audio: { type: "string", multiple: true },
    out: { type: "string" },
    language: { type: "string", default: "en" },
    work: { type: "string", default: ".work" },
    "ctc-model": { type: "string", default: "quartznet15x5" },
    "ctc-device": { type: "string", default: "cpu" },
    force: { type: "boolean", default: false },
  },
})
if (!args.epub || !args.audio?.length) {
  console.error("usage: cli.mjs --epub <book.epub> --audio <book.m4b> [--audio ...] [--out file] [--language en]")
  process.exit(2)
}

async function probe(path) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-print_format", "json", "-show_format", "-show_chapters", path,
  ])
  const info = JSON.parse(stdout)
  return {
    duration: parseFloat(info.format.duration),
    chapters: (info.chapters ?? []).map((c) => ({
      start: parseFloat(c.start_time),
      end: parseFloat(c.end_time),
      title: c.tags?.title,
    })),
  }
}

const tracks = []
const chapters = []
let offset = 0
for (const file of args.audio) {
  const path = resolve(file)
  const info = await probe(path)
  tracks.push({ path, startOffset: offset, duration: info.duration })
  for (const c of info.chapters) chapters.push({ ...c, start: c.start + offset, end: c.end + offset })
  offset += info.duration
}

const epubPath = resolve(args.epub)
const outputPath = resolve(args.out ?? readaloudPathFor(epubPath, tracks))

if (!args.force) {
  const existing = await readExistingSync(outputPath)
  if (existing?.source?.fingerprint === (await sourceFingerprint(epubPath, tracks))) {
    console.log(`${outputPath} is up to date (use --force to rebuild)`)
    process.exit(0)
  }
}

const log = (msg) => console.log(new Date().toISOString().slice(11, 19), msg)
let lastLine = ""
const result = await buildReadaloud({
  epubPath,
  tracks,
  chapters,
  language: args.language,
  workDir: resolve(join(args.work, "cli")),
  outputPath,
  ctcModel: args["ctc-model"],
  ctcDevice: args["ctc-device"],
  log,
  onProgress: (stage, p) => {
    const line = `${stage} ${Math.floor(p * 10) * 10}%`
    if (line !== lastLine) log((lastLine = line))
  },
})
log(
  `wrote ${result.outputPath}: ${result.sentences} sentences, ${result.gaps} gaps, ` +
    `${(result.audioSeconds / 3600).toFixed(1)} h of audio in ${(result.seconds / 60).toFixed(1)} min`,
)
