// Builds a read-along for one book: the marked-up epub with readaloud/sync.json
// inside, written next to the book's files. Uses Storyteller's CTC aligner, so
// no transcription service is involved.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { basename, dirname, extname, join, posix } from "node:path"
import { promisify } from "node:util"

import { ctcAlign, emit, markup } from "@storyteller/align"
import { Epub, EpubVersionError } from "@storyteller/epub"

const run = promisify(execFile)

export const SYNC_VERSION = 1
export const READALOUD_SUFFIX = ".readaloud.epub"
const SYNC_HREF = "readaloud/sync.json"

// pieces longer than this get split, so progress moves and memory stays low
const MAX_CHUNK_SECONDS = 20 * 60
const FALLBACK_CHUNK_SECONDS = 15 * 60

/**
 * @typedef {{ path: string, startOffset: number, duration: number }} Track
 *   one audio file; startOffset is its position on the book's timeline
 * @typedef {{ start: number, end: number, title?: string }} Chapter
 *   on the book's timeline
 */

export function readaloudPathFor(epubPath, tracks) {
  const stem =
    tracks.length === 1
      ? basename(tracks[0].path, extname(tracks[0].path))
      : basename(epubPath, extname(epubPath))
  return join(dirname(epubPath), `${stem}${READALOUD_SUFFIX}`)
}

/**
 * Returns an EPUB 3 version of the book's ebook: the ebook itself when it is
 * EPUB 3 already, else an upgraded copy in workDir. Throws a clear error for a
 * file that isn't a usable EPUB at all.
 */
async function prepareEpub(epubPath, workDir, log) {
  try {
    // read-only: this only checks; the book's own file is never written
    const epub = await Epub.from(epubPath, { readonly: true })
    try {
      await epub.getSpineItems()
    } finally {
      epub.discardAndClose()
    }
    return epubPath
  } catch (error) {
    if (!(error instanceof EpubVersionError)) throw new Error(`the ebook can't be read: ${error?.message ?? error}`)
  }
  const upgradedPath = join(workDir, "source-epub3.epub")
  try {
    const epub = await Epub.upgrade(epubPath, { outputPath: upgradedPath })
    await epub.saveAndClose()
  } catch (error) {
    throw new Error(`the ebook is EPUB 2 and couldn't be converted to EPUB 3: ${error?.message ?? error}`)
  }
  log("the ebook is EPUB 2; converted a copy to EPUB 3")
  return upgradedPath
}

// Languages each CTC model family has a model for, from Storyteller's
// ghost-story constants (CTC_MODEL_VARIANTS), which the package doesn't export.
// mms covers about 1100 languages.
const CTC_LANGUAGES = {
  quartznet15x5: ["ar", "ca", "de", "en", "es", "fo", "fr", "hy", "is", "it", "kk", "mt", "pl", "pt", "ru", "zh", "ja"],
  citrinet256: ["en"],
  citrinet512: ["ca", "de", "en", "es", "fr", "hy", "it", "nl", "pt", "uk", "zh"],
  citrinet1024: ["en", "ko", "uk", "zh"],
}

/**
 * The model to use for a language: the chosen family when it has that
 * language, else mms, the multilingual one, as Storyteller does.
 */
export function chooseCtcModel(family, language) {
  if (family === "mms") return "mms"
  return CTC_LANGUAGES[family]?.includes(language) ? family : "mms"
}

/** The language the EPUB says it is in (dc:language), or null. */
async function epubLanguage(path) {
  try {
    const epub = await Epub.from(path, { readonly: true })
    try {
      return (await epub.getLanguage())?.language ?? null
    } finally {
      epub.discardAndClose()
    }
  } catch {
    return null
  }
}

/** Changes whenever the epub or any audio file is replaced or edited. */
export async function sourceFingerprint(epubPath, tracks) {
  const hash = createHash("sha256")
  for (const path of [epubPath, ...tracks.map((t) => t.path)]) {
    const s = await stat(path)
    hash.update(`${basename(path)}:${s.size}:${Math.floor(s.mtimeMs)}\n`)
  }
  return hash.digest("hex").slice(0, 16)
}

/** The sync map inside an existing read-along, or null. */
export async function readExistingSync(readaloudPath) {
  if (!existsSync(readaloudPath)) return null
  try {
    using epub = await Epub.from(readaloudPath)
    const manifest = await epub.getManifest()
    const item = Object.values(manifest).find((m) => m.href === SYNC_HREF)
    if (!item) return null
    return JSON.parse(await epub.readItemContents(item.id, "utf-8"))
  } catch {
    return null
  }
}

/**
 * Splits every track into pieces of at most MAX_CHUNK_SECONDS, cutting on the
 * book's chapter boundaries where possible. Times are local to the track.
 */
export function planChunks(tracks, chapters) {
  const pieces = []
  for (const [trackIndex, track] of tracks.entries()) {
    const trackStart = track.startOffset
    let cuts = [0, track.duration]

    if (track.duration > MAX_CHUNK_SECONDS) {
      const inside = chapters
        .map((c) => c.start - trackStart)
        .filter((t) => t > 1 && t < track.duration - 1)
      cuts = [0, ...inside, track.duration]
      // still too long between chapter marks (or no marks): add fixed cuts
      const refined = [0]
      for (let i = 1; i < cuts.length; i++) {
        const from = refined.at(-1)
        const to = cuts[i]
        const parts = Math.ceil((to - from) / MAX_CHUNK_SECONDS)
        const size = parts > 1 ? Math.min(FALLBACK_CHUNK_SECONDS, (to - from) / parts) : to - from
        for (let t = from + size; t < to - 1; t += size) refined.push(t)
        refined.push(to)
      }
      cuts = refined
    }

    for (let i = 0; i < cuts.length - 1; i++) {
      pieces.push({
        name: `${String(pieces.length + 1).padStart(4, "0")}.mp3`,
        trackIndex,
        start: cuts[i],
        end: cuts[i + 1],
        bookStart: trackStart + cuts[i],
      })
    }
  }
  return pieces
}

async function extractChunk(track, piece, out) {
  // mono 16 kHz is what the CTC models take, and keeps the scratch space small
  await run("ffmpeg", [
    "-nostdin", "-v", "error", "-y",
    "-ss", piece.start.toFixed(3), "-to", piece.end.toFixed(3), "-i", track.path,
    "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k",
    out,
  ])
}

function smilSeconds(v) {
  if (v.endsWith("ms")) return parseFloat(v) / 1000
  if (v.endsWith("s")) return parseFloat(v)
  return v.split(":").map(parseFloat).reduce((acc, p) => acc * 60 + p, 0)
}

const attr = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1]

/** Sentence ranges from the aligner's media overlays, on the book timeline. */
async function readOverlays(alignedPath, pieces) {
  const pieceByName = new Map(pieces.map((p) => [p.name, p]))
  const items = []
  let gaps = 0
  using epub = await Epub.from(alignedPath)
  const manifest = await epub.getManifest()
  for (const spineItem of await epub.getSpineItems()) {
    const overlay = spineItem.mediaOverlay && manifest[spineItem.mediaOverlay]
    if (!overlay) continue
    const smil = await epub.readItemContents(overlay.id, "utf-8")
    for (const par of smil.match(/<par\b[\s\S]*?<\/par>/g) ?? []) {
      if (par.includes("audio-only")) {
        gaps++
        continue
      }
      const text = /<text\b[^>]*>/.exec(par)?.[0]
      const audio = /<audio\b[^>]*>/.exec(par)?.[0]
      if (!text || !audio) continue
      const id = attr(text, "src")?.split("#")[1]
      const piece = pieceByName.get(decodeURIComponent(posix.basename(attr(audio, "src") ?? "")))
      if (!id || !piece) continue
      items.push({
        href: spineItem.href,
        id,
        start: +(piece.bookStart + smilSeconds(attr(audio, "clipBegin") ?? "0")).toFixed(3),
        end: +(piece.bookStart + smilSeconds(attr(audio, "clipEnd") ?? "0")).toFixed(3),
      })
    }
  }
  items.sort((a, b) => a.start - b.start)
  return { items, gaps }
}

/**
 * @param {object} opts
 * @param {string} opts.epubPath
 * @param {Track[]} opts.tracks
 * @param {Chapter[]} [opts.chapters]
 * @param {string} opts.language  BCP 47, e.g. "en"
 * @param {string} opts.workDir   scratch space for this book; removed on success
 * @param {string} [opts.outputPath]
 * @param {string} [opts.ctcModel]
 * @param {string} [opts.ctcDevice]
 * @param {(stage: string, progress: number) => void} [opts.onProgress]
 * @param {(msg: string) => void} [opts.log]
 * @param {AbortSignal} [opts.signal]
 */
export async function buildReadaloud(opts) {
  const {
    epubPath,
    tracks,
    chapters = [],
    language,
    workDir,
    ctcModel = "quartznet15x5",
    defaultLanguage = "en",
    ctcDevice = "cpu",
    onProgress = () => {},
    log = () => {},
    signal,
  } = opts
  const outputPath = opts.outputPath ?? readaloudPathFor(epubPath, tracks)
  const started = performance.now()
  const check = () => signal?.throwIfAborted()

  const fingerprint = await sourceFingerprint(epubPath, tracks)
  const chunkDir = join(workDir, "chunks")
  await mkdir(chunkDir, { recursive: true })

  // 0. the ebook, first: a broken or unusable ebook should fail now, not after
  // the hour of audio analysis. The aligner needs EPUB 3; an EPUB 2 (still most
  // ebooks) is upgraded on a copy, the way Storyteller does on import.
  const sourceEpub = await prepareEpub(epubPath, workDir, log)
  check()

  // the language decides the sentence splitting and the model: Audiobookshelf's
  // metadata, else the EPUB's own, else DEFAULT_LANGUAGE. A Dutch book read as
  // English matches only stray fragments.
  const fromEpub = language ? null : await epubLanguage(sourceEpub)
  const locale = new Intl.Locale(language ?? fromEpub ?? defaultLanguage)
  const model = chooseCtcModel(ctcModel, locale.language)
  log(
    `language ${locale.language} (${language ? "Audiobookshelf" : fromEpub ? "the EPUB" : "DEFAULT_LANGUAGE"}), model ${model}` +
      (model !== ctcModel ? ` (${ctcModel} has no ${locale.language} model)` : ""),
  )
  const emissionsDir = join(workDir, `emissions-${model}`)

  // 1. audio pieces
  const pieces = planChunks(tracks, chapters)
  const audioSeconds = tracks.reduce((acc, t) => acc + t.duration, 0)
  // drop leftovers from an earlier plan so emit and align see the same files
  const wanted = new Set(pieces.map((p) => p.name))
  for (const f of await readdir(chunkDir)) if (!wanted.has(f)) await rm(join(chunkDir, f), { force: true })
  // ffmpeg uses about one core per piece, so cut several at once
  let next = 0
  let finished = 0
  const extractWorker = async () => {
    while (next < pieces.length) {
      const piece = pieces[next++]
      check()
      const out = join(chunkDir, piece.name)
      if (!existsSync(out)) {
        // write under a temporary name so an interrupted cut is redone next time
        const partial = join(chunkDir, `.partial-${piece.name}`)
        await extractChunk(tracks[piece.trackIndex], piece, partial)
        await rename(partial, out)
      }
      onProgress("audio", ++finished / pieces.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), pieces.length) }, extractWorker))
  log(`${pieces.length} audio pieces, ${(audioSeconds / 3600).toFixed(1)} h`)

  // 2. CTC emissions (the slow part)
  check()
  const emitStart = performance.now()
  await emit(chunkDir, emissionsDir, {
    engine: "ctc-local",
    device: ctcDevice,
    model,
    language: locale,
    signal,
    onProgress: (p) => onProgress("emissions", p),
  })
  const emitSeconds = (performance.now() - emitStart) / 1000
  log(`emissions in ${emitSeconds.toFixed(0)}s (${(audioSeconds / emitSeconds).toFixed(1)}x realtime)`)

  // 3. sentence markup and alignment
  check()
  onProgress("align", 0)
  const markedPath = join(workDir, "marked.epub")
  const alignedPath = join(workDir, "aligned.epub")
  await markup(sourceEpub, markedPath, { granularity: "sentence", primaryLocale: locale })
  check()
  await ctcAlign(markedPath, alignedPath, emissionsDir, chunkDir, {
    granularity: "sentence",
    textRef: "id-fragment",
    primaryLocale: locale,
    signal,
  })
  onProgress("align", 1)

  // 4. sync map on the book's timeline
  const { items, gaps } = await readOverlays(alignedPath, pieces)
  if (items.length === 0) {
    throw new Error("the aligner matched no sentences; is this the right ebook for this audiobook, and the right language?")
  }
  const sync = {
    version: SYNC_VERSION,
    generator: `readaloud-worker (Storyteller align, ctc ${model})`,
    createdAt: new Date().toISOString(),
    language: locale.toString(),
    textRef: "id",
    source: {
      fingerprint,
      epub: basename(epubPath),
      tracks: tracks.map((t) => ({ file: basename(t.path), startOffset: t.startOffset, duration: t.duration })),
    },
    items,
  }

  // 5. read-along epub: marked-up text and sync map, without audio or overlays
  check()
  onProgress("write", 0)
  const staged = join(workDir, "readaloud.epub")
  await copyFile(alignedPath, staged)
  {
    using epub = await Epub.from(staged)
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
      { id: "readaloud-sync", href: SYNC_HREF, mediaType: "application/json" },
      new TextEncoder().encode(JSON.stringify(sync)),
    )
    await epub.saveAndClose()
  }

  // copy next to the book under a hidden name, then rename, so library
  // scanners never see a half-written file
  const hidden = join(dirname(outputPath), `.${basename(outputPath)}.tmp`)
  try {
    await copyFile(staged, hidden)
    await rename(hidden, outputPath)
  } catch (error) {
    await rm(hidden, { force: true })
    throw error
  }
  onProgress("write", 1)

  await rm(workDir, { recursive: true, force: true })
  return {
    outputPath,
    sentences: items.length,
    gaps,
    audioSeconds,
    coveredUntil: items.at(-1).end,
    seconds: (performance.now() - started) / 1000,
  }
}
