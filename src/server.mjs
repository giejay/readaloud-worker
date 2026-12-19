// HTTP API for the Audiobookshelf app (or curl), and the queue page at /.
// Every call except /health, the page and the login routes needs the caller's
// own Audiobookshelf token: Authorization: Bearer <token>.
//
//   GET    /                    the queue page
//   GET    /health
//   POST   /auth/login          {"username", "password"} => Audiobookshelf tokens
//   POST   /auth/refresh        {"refreshToken"}         => new tokens
//   GET    /auth/methods        which sign-ins Audiobookshelf offers
//   GET    /auth/openid         SSO sign-in: redirects to the SSO provider
//   GET    /auth/openid/done    where Audiobookshelf sends the browser back
//   POST   /jobs                {"itemId": "...", "force": false}
//   GET    /jobs[?itemId=]
//   GET    /jobs/:id
//   DELETE /jobs/:id
//   GET    /watch               the watcher's queue and books
//   POST   /watch/scan          check the recently played books now (admin)
//   PATCH  /watch/:itemId       {"skip": true|false} or {"top": true} (admin)
//   POST   /watch/:itemId/retry | /rebuild                          (admin)
//   GET    /watch/:itemId/cover?token=<token>
//   GET    /watch/:itemId/ebooks[?provider=&bookId=]  EPUBs Shelfmark can find (admin)
//   POST   /watch/:itemId/ebooks {"sourceId"}         download one, next to the book (admin)
//   DELETE /watch/:itemId/ebooks                       forget a failed download (admin)
//   GET    /ai/status                                  which AI features are on for this user
//   GET    /ai/settings                                AI settings, key masked (admin)
//   PUT    /ai/settings                                update AI settings (admin)
//   POST   /ai/test                                    test provider connection (admin)
//   POST   /ai/models                                  list available models (admin)
//   GET    /ai/usage                                   token usage breakdown (admin)
//   POST   /ai/voice/test-stt                          test STT connection (admin)
//   POST   /ai/voice/test-tts                          test TTS and return sample audio (admin)
//   POST   /ai/voice/voices                            list voices from Wyoming TTS (admin)
//   POST   /ai/speak                                   synthesize text to MP3 via server TTS
//   POST   /ai/transcribe                              transcribe spoken audio via server STT
//   GET    /items/:id/position?pos=...                 resolve a reader/player position to text
//   GET    /items/:id/recap?pos=...&length=short|long  spoiler-free "Previously on…" recap
//   GET    /items/:id/xray?pos=...                     spoiler-free X-Ray (people, places, terms)
//   POST   /items/:id/ask                              explain, translate, define or ask about the book
//   POST   /items/:id/voice/ask?pos=...                hands-free Voice Ask (audio -> answer / MP3)
//   GET    /items/:id/voice/recap?pos=...              hands-free Voice Recap (recap -> MP3 / JSON)
//          (both voice calls take an optional &progressId=<8-64 chars [A-Za-z0-9_-]>)
//   GET    /voice/progress/:progressId                  which step that voice call is on
//   POST   /recommend                                  "What next?" library recommendations

import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { Readable } from "node:stream"

import { authenticate, describeBookForAi, describeItem, fetchCover, getItem, HttpError, login, refresh } from "./abs.mjs"
import { answerAsk } from "./ai/ask.mjs"
import { loadBookIndex, resolvePosition, sliceUpTo } from "./ai/book-text.mjs"
import { listModels, testConnection } from "./ai/provider.mjs"
import { clearRecapCaches, generateRecap, resolveOutputLanguage } from "./ai/recap.mjs"
import { recommendBooks } from "./ai/recommend.mjs"
import { aiStatusForUser, DEFAULT_BASE_URLS, DEFAULT_VOICE_URLS, loadAiSettings, mergeAiSettings, publicAiSettings, requireAiAccess, saveAiSettings } from "./ai/settings.mjs"
import { checkBudget, getUsageSummary, loadUsage, recordUsage } from "./ai/usage.mjs"
import {
  clearVoiceMemory,
  collectXrayHints,
  handleVoiceAsk,
  handleVoiceRecap,
  listWyomingVoices,
  synthesizeSpeech,
  testSttConnection,
  testTtsConnection,
  transcribeAudio,
} from "./ai/voice.mjs"
import { clearXrayCaches, generateXray } from "./ai/xray.mjs"
import { createProgressReporter, getProgress, isValidProgressId } from "./ai/progress.mjs"
import { config } from "./config.mjs"
import { cancel, enqueue, getJob, listJobs, loadJobs, publicJob, start } from "./jobs.mjs"
import { finishSignIn, signInMethods, startSignIn } from "./sso.mjs"
import { clearFetch, ebookCandidates, fetchEbook, moveToTop, requeue, scan, skip, startWatcher, unskip, view } from "./watch.mjs"

const PAGE = readFileSync(new URL("./web/index.html", import.meta.url))

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Accept-Language",
  "Access-Control-Expose-Headers": "X-Lectern-Transcript, X-Lectern-Answer, X-Lectern-Language, X-Lectern-Status, X-Lectern-Tts, X-Voice",
  "Access-Control-Max-Age": "86400",
}

const MAX_AUDIO_UPLOAD_BYTES = 10 * 1024 * 1024 // 10 MB (~5 min WAV or ~15 min M4A)

function send(res, status, body) {
  res.writeHead(status, { ...CORS, "Content-Type": "application/json" })
  res.end(body === undefined ? "" : JSON.stringify(body))
}

function sendBinary(res, status, buffer, contentType, extraHeaders = {}) {
  res.writeHead(status, {
    ...CORS,
    "Content-Type": contentType,
    "Content-Length": String(buffer.length),
    "Cache-Control": "no-store",
    ...extraHeaders,
  })
  res.end(buffer)
}

function requestAbortSignal(res) {
  const ac = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) ac.abort()
  })
  return ac.signal
}

function encodeHeaderText(text, maxChars = 3000) {
  return encodeURIComponent(String(text ?? "").slice(0, maxChars))
}

async function readBinary(req, maxBytes = MAX_AUDIO_UPLOAD_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new HttpError(413, "audio upload too large (max 10 MB)")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" })
  res.end()
}

async function readJson(req) {
  let raw = ""
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 64 * 1024) throw new HttpError(413, "body too large")
  }
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new HttpError(400, "body is not JSON")
  }
}

const tokenOf = (req) => /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim()

const isAdmin = (user) => ["root", "admin"].includes(user.type)
// a normal user only sees the jobs they started; admins see all of them
const canSee = (user, job) => isAdmin(user) || job.requestedBy?.id === user.id

function requireAdmin(user) {
  if (!isAdmin(user)) throw new HttpError(403, "only Audiobookshelf admins can change the queue")
}

function decodeItemId(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, "invalid itemId encoding")
  }
}

function queryPosition(url) {
  return (
    url.searchParams.get("pos") || {
      sentence: url.searchParams.get("sentence") || undefined,
      cfi: url.searchParams.get("cfi") || undefined,
      time: url.searchParams.get("time") ?? undefined,
      fraction: url.searchParams.get("fraction") ?? undefined,
    }
  )
}

async function loadAiBook(itemId, token) {
  const book = describeBookForAi(await getItem(itemId, token))
  const bookIndex = book.epubPath
    ? await loadBookIndex(book.itemId, book.epubPath, {
        defaultLanguage: book.language || config.defaultLanguage,
      })
    : null
  return { book, bookIndex }
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost")
  const path = url.pathname.replace(/\/+$/, "") || "/"

  if (req.method === "OPTIONS") return send(res, 204)
  if (path === "/health" && req.method === "GET") {
    return send(res, 200, { ok: true, model: config.ctcModel, device: config.ctcDevice })
  }
  if (path === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" })
    return res.end(PAGE)
  }
  if (path === "/auth/login" && req.method === "POST") {
    const { username, password } = await readJson(req)
    if (typeof username !== "string" || !username) throw new HttpError(400, "username is required")
    return send(res, 200, await login(username, String(password ?? "")))
  }
  if (path === "/auth/methods" && req.method === "GET") {
    return send(res, 200, await signInMethods())
  }
  if (path === "/auth/openid" && req.method === "GET") {
    try {
      return redirect(res, await startSignIn(req))
    } catch (error) {
      return redirect(res, `/?error=${encodeURIComponent(error.message)}`)
    }
  }
  if (path === "/auth/openid/done" && req.method === "GET") {
    try {
      const tokens = await finishSignIn(Object.fromEntries(url.searchParams))
      // hand the tokens to the page the same way the password sign-in does
      const json = JSON.stringify(tokens).replace(/</g, "\\u003c")
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
      return res.end(`<!doctype html><meta charset="utf-8"><script>localStorage.setItem("readaloud-tokens", JSON.stringify(${json}));location.replace("/")</script>`)
    } catch (error) {
      return redirect(res, `/?error=${encodeURIComponent(error.message)}`)
    }
  }
  if (path === "/auth/refresh" && req.method === "POST") {
    const { refreshToken } = await readJson(req)
    if (typeof refreshToken !== "string" || !refreshToken) throw new HttpError(400, "refreshToken is required")
    return send(res, 200, await refresh(refreshToken))
  }

  const coverMatch = /^\/watch\/([^/]+)\/cover$/.exec(path)
  if (coverMatch && req.method === "GET") {
    // <img> can't send a header, so the token comes in the query string
    await authenticate(url.searchParams.get("token") ?? tokenOf(req))
    const cover = await fetchCover(coverMatch[1])
    if (!cover.ok) throw new HttpError(404, "no cover")
    res.writeHead(200, { "Content-Type": cover.headers.get("content-type") ?? "image/jpeg", "Cache-Control": "private, max-age=86400" })
    return Readable.fromWeb(cover.body).pipe(res)
  }

  const token = tokenOf(req)
  const user = await authenticate(token)

  if (path === "/watch" && req.method === "GET") {
    return send(res, 200, { ...view(), canEdit: isAdmin(user), user: { username: user.username, type: user.type } })
  }
  if (path === "/watch/scan" && req.method === "POST") {
    requireAdmin(user)
    await scan()
    return send(res, 200, view())
  }
  const ebookMatch = /^\/watch\/([^/]+)\/ebooks$/.exec(path)
  if (ebookMatch) {
    requireAdmin(user)
    const itemId = ebookMatch[1]
    if (req.method === "GET") {
      const provider = url.searchParams.get("provider")
      const bookId = url.searchParams.get("bookId")
      return send(res, 200, await ebookCandidates(itemId, provider && bookId ? { provider, bookId } : {}))
    }
    if (req.method === "POST") {
      const { sourceId } = await readJson(req)
      if (!sourceId) throw new HttpError(400, "sourceId is required")
      await fetchEbook(itemId, sourceId, user)
      return send(res, 200, view())
    }
    if (req.method === "DELETE") {
      await clearFetch(itemId)
      return send(res, 200, view())
    }
  }
  const watchMatch = /^\/watch\/([^/]+)(?:\/(retry|rebuild))?$/.exec(path)
  if (watchMatch) {
    requireAdmin(user)
    const [, itemId, action] = watchMatch
    const requestedBy = { id: user.id, username: user.username }
    if (req.method === "PATCH" && !action) {
      const body = await readJson(req)
      if (body.skip === true) await skip(itemId)
      else if (body.skip === false) await unskip(itemId)
      else if (body.top === true) await moveToTop(itemId)
      else throw new HttpError(400, 'send {"skip": true|false} or {"top": true}')
      return send(res, 200, view())
    }
    if (req.method === "POST" && action) {
      await requeue(itemId, { force: action === "rebuild", user: requestedBy })
      return send(res, 200, view())
    }
  }

  if (path === "/ai/status" && req.method === "GET") {
    return send(res, 200, aiStatusForUser(user))
  }
  if (path === "/ai/settings" && req.method === "GET") {
    requireAdmin(user)
    return send(res, 200, { settings: publicAiSettings(), defaults: DEFAULT_BASE_URLS, voiceDefaults: DEFAULT_VOICE_URLS })
  }
  if (path === "/ai/settings" && req.method === "PUT") {
    requireAdmin(user)
    const body = await readJson(req)
    await saveAiSettings(body)
    clearRecapCaches()
    clearXrayCaches()
    clearVoiceMemory()
    return send(res, 200, { settings: publicAiSettings() })
  }
  if (path === "/ai/test" && req.method === "POST") {
    requireAdmin(user)
    const body = await readJson(req)
    const candidate = mergeAiSettings(body)
    const result = await testConnection(candidate)
    await recordUsage({
      user,
      feature: "test",
      inputTokens: result.usage?.inputTokens ?? 0,
      outputTokens: result.usage?.outputTokens ?? 0,
    })
    return send(res, 200, result)
  }
  if (path === "/ai/models" && req.method === "POST") {
    requireAdmin(user)
    const body = await readJson(req)
    const candidate = mergeAiSettings(body)
    const models = await listModels(candidate)
    return send(res, 200, { models })
  }
  if (path === "/ai/usage" && req.method === "GET") {
    requireAdmin(user)
    return send(res, 200, getUsageSummary())
  }
  if (path === "/ai/voice/test-stt" && req.method === "POST") {
    requireAdmin(user)
    const body = await readJson(req)
    const candidate = mergeAiSettings(body)
    return send(res, 200, await testSttConnection(candidate))
  }
  if (path === "/ai/voice/test-tts" && req.method === "POST") {
    requireAdmin(user)
    const body = await readJson(req)
    const candidate = mergeAiSettings(body)
    const result = await testTtsConnection(candidate, {
      language: body.testLanguage || "",
      text: body.testText || "",
    })
    return sendBinary(res, 200, result.audio, result.contentType, {
      "X-Voice": encodeHeaderText(result.voice || "", 200),
      "X-Lectern-Language": result.language || "en",
    })
  }
  if (path === "/ai/voice/voices" && req.method === "POST") {
    requireAdmin(user)
    const body = await readJson(req)
    const candidate = mergeAiSettings(body)
    if (candidate.voice?.tts?.provider !== "wyoming" || !candidate.voice?.tts?.baseUrl) {
      throw new HttpError(400, "Wyoming TTS endpoint is required to list voices")
    }
    const voices = await listWyomingVoices(candidate.voice.tts.baseUrl)
    return send(res, 200, { voices })
  }
  if (path === "/ai/speak" && req.method === "POST") {
    requireAiAccess(user)
    checkBudget(user)
    const body = await readJson(req)
    const language = resolveOutputLanguage(body.lang || url.searchParams.get("lang"), req.headers["accept-language"])
    const result = await synthesizeSpeech({ text: body.text ?? "", language, signal: requestAbortSignal(res) })
    return sendBinary(res, 200, result.audio, result.contentType, {
      "X-Voice": encodeHeaderText(result.voice || "", 200),
    })
  }
  if (path === "/ai/transcribe" && req.method === "POST") {
    requireAiAccess(user, "ask")
    checkBudget(user)
    const audioBuffer = await readBinary(req)
    const itemId = url.searchParams.get("itemId")
    let hintPrompt = ""
    if (itemId) {
      try {
        const { book, bookIndex } = await loadAiBook(itemId, token)
        hintPrompt = await collectXrayHints(book, bookIndex, queryPosition(url))
      } catch {
        // best-effort hints
      }
    }
    const result = await transcribeAudio({
      audioBuffer,
      contentType: req.headers["content-type"] || "audio/wav",
      hintPrompt,
      signal: requestAbortSignal(res),
    })
    return send(res, 200, result)
  }

  if (path === "/recommend" && req.method === "POST") {
    const body = await readJson(req)
    const language = resolveOutputLanguage(body.lang || url.searchParams.get("lang"), req.headers["accept-language"])
    const result = await recommendBooks({
      prompt: body.prompt ?? "",
      chips: body.chips ?? [],
      limit: body.limit ?? 6,
      libraryId: body.libraryId || null,
      language,
      token,
      user,
    })
    return send(res, 200, result)
  }

  const recapMatch = /^\/items\/([^/]+)\/recap$/.exec(path)
  if (recapMatch && req.method === "GET") {
    requireAiAccess(user, "recap")
    const { book, bookIndex } = await loadAiBook(decodeItemId(recapMatch[1]), token)
    const result = await generateRecap({
      book,
      bookIndex,
      posInput: queryPosition(url),
      length: url.searchParams.get("length") || "short",
      format: url.searchParams.get("format") || "text",
      language: resolveOutputLanguage(url.searchParams.get("lang"), req.headers["accept-language"]),
      prepare: url.searchParams.get("prepare") || "sync",
      user,
    })
    return send(res, result.status === "preparing" ? 202 : 200, result)
  }

  const xrayMatch = /^\/items\/([^/]+)\/xray$/.exec(path)
  if (xrayMatch && req.method === "GET") {
    requireAiAccess(user, "xray")
    const { book, bookIndex } = await loadAiBook(decodeItemId(xrayMatch[1]), token)
    const result = await generateXray({
      book,
      bookIndex,
      posInput: queryPosition(url),
      language: resolveOutputLanguage(url.searchParams.get("lang"), req.headers["accept-language"]),
      prepare: url.searchParams.get("prepare") || "sync",
      cachedOnly: url.searchParams.get("cachedOnly") === "true" || url.searchParams.get("cachedOnly") === "1",
      user,
    })
    return send(res, result.status === "preparing" ? 202 : 200, result)
  }

  const progressMatch = /^\/voice\/progress\/([^/]+)$/.exec(path)
  if (progressMatch && req.method === "GET") {
    const id = decodeItemId(progressMatch[1])
    if (!isValidProgressId(id)) throw new HttpError(400, "invalid progress id")
    const progress = getProgress(id, user)
    if (!progress) throw new HttpError(404, "unknown progress id")
    return send(res, 200, progress)
  }

  const voiceAskMatch = /^\/items\/([^/]+)\/voice\/ask$/.exec(path)
  if (voiceAskMatch && req.method === "POST") {
    requireAiAccess(user, "ask")
    const itemId = decodeItemId(voiceAskMatch[1])
    const onStep = createProgressReporter(url.searchParams.get("progressId"), user)
    try {
      const audioBuffer = await readBinary(req)
      const { book, bookIndex } = await loadAiBook(itemId, token)
      const accept = String(req.headers.accept ?? "").toLowerCase()
      const wantAudio = accept.includes("audio/") || url.searchParams.get("audio") === "1"
      const result = await handleVoiceAsk({
        audioBuffer,
        contentType: req.headers["content-type"] || "audio/wav",
        book,
        bookIndex,
        posInput: queryPosition(url),
        uiLanguage: resolveOutputLanguage(url.searchParams.get("lang"), req.headers["accept-language"]),
        user,
        wantAudio,
        signal: requestAbortSignal(res),
        onStep,
      })
      onStep("done")
      if (wantAudio && result.audio) {
        return sendBinary(res, 200, result.audio, result.audioContentType || "audio/mpeg", {
          "X-Lectern-Transcript": encodeHeaderText(result.transcript, 1000),
          "X-Lectern-Answer": encodeHeaderText(result.answer, 3000),
          "X-Lectern-Language": result.language || "en",
          "X-Lectern-Tts": result.ttsProvider || "wyoming",
        })
      }
      const { audio, audioContentType, ...jsonResult } = result
      return send(res, 200, jsonResult)
    } catch (err) {
      onStep("error")
      throw err
    }
  }

  const voiceRecapMatch = /^\/items\/([^/]+)\/voice\/recap$/.exec(path)
  if (voiceRecapMatch && req.method === "GET") {
    requireAiAccess(user, "recap")
    const itemId = decodeItemId(voiceRecapMatch[1])
    const onStep = createProgressReporter(url.searchParams.get("progressId"), user)
    try {
      const { book, bookIndex } = await loadAiBook(itemId, token)
      const accept = String(req.headers.accept ?? "").toLowerCase()
      const wantAudio = accept.includes("audio/") || url.searchParams.get("audio") === "1"
      const result = await handleVoiceRecap({
        book,
        bookIndex,
        posInput: queryPosition(url),
        length: url.searchParams.get("length") || "short",
        uiLanguage: resolveOutputLanguage(url.searchParams.get("lang"), req.headers["accept-language"]),
        user,
        wantAudio,
        signal: requestAbortSignal(res),
        onStep,
      })
      onStep("done")
      if (wantAudio && result.audio) {
        return sendBinary(res, 200, result.audio, result.audioContentType || "audio/mpeg", {
          "X-Lectern-Status": result.status,
          "X-Lectern-Answer": encodeHeaderText(result.text, 3000),
          "X-Lectern-Language": result.language || "en",
          "X-Lectern-Tts": result.ttsProvider || "wyoming",
        })
      }
      const { audio, audioContentType, ...jsonResult } = result
      return send(res, 200, jsonResult)
    } catch (err) {
      onStep("error")
      throw err
    }
  }

  const askMatch = /^\/items\/([^/]+)\/ask$/.exec(path)
  if (askMatch && req.method === "POST") {
    requireAiAccess(user, "ask")
    const itemId = decodeItemId(askMatch[1])
    const body = await readJson(req)
    const { book, bookIndex } = await loadAiBook(itemId, token)
    const posInput = body.pos || {
      sentence: body.sentence || undefined,
      cfi: body.cfi || undefined,
      time: body.time ?? undefined,
      fraction: body.fraction ?? undefined,
    }
    const result = await answerAsk({
      book,
      bookIndex,
      posInput,
      selection: body.selection ?? null,
      question: body.question ?? "",
      mode: body.mode || "free",
      format: body.format || "text",
      language: resolveOutputLanguage(body.lang || url.searchParams.get("lang"), req.headers["accept-language"]),
      history: body.history ?? [],
      user,
    })
    return send(res, 200, result)
  }

  const posMatch = /^\/items\/([^/]+)\/position$/.exec(path)
  if (posMatch && req.method === "GET") {
    const { book, bookIndex } = await loadAiBook(decodeItemId(posMatch[1]), token)
    if (!bookIndex) {
      return send(res, 200, { itemId: book.itemId, title: book.title, hasEpub: false, hasSync: false, position: null })
    }
    const position = resolvePosition(bookIndex, queryPosition(url))
    const slice = sliceUpTo(bookIndex, position.sentenceIndex, { recentWords: 80 })
    return send(res, 200, {
      itemId: book.itemId,
      title: book.title,
      hasEpub: true,
      hasSync: bookIndex.hasSync,
      language: bookIndex.language,
      totalChapters: bookIndex.chapters.length,
      totalSentences: bookIndex.sentences.length,
      position,
      recentPreview: slice.recentText,
    })
  }

  if (path === "/jobs" && req.method === "POST") {
    const { itemId, force = false } = await readJson(req)
    if (typeof itemId !== "string" || !itemId) throw new HttpError(400, "itemId is required")
    // fetched with the caller's token, so users can only queue books they can see
    const book = describeItem(await getItem(itemId, token))
    const { job, created } = await enqueue(book, {
      force: Boolean(force),
      requestedBy: { id: user.id, username: user.username },
    })
    return send(res, created ? 202 : 200, publicJob(job))
  }

  if (path === "/jobs" && req.method === "GET") {
    const itemId = url.searchParams.get("itemId") ?? undefined
    return send(res, 200, listJobs({ itemId }).filter((j) => canSee(user, j)).map(publicJob))
  }

  const match = /^\/jobs\/([^/]+)$/.exec(path)
  if (match) {
    const job = getJob(match[1])
    if (!job || !canSee(user, job)) throw new HttpError(404, "no such job")
    if (req.method === "GET") return send(res, 200, publicJob(job))
    if (req.method === "DELETE") return send(res, 200, publicJob(await cancel(job.id)))
  }

  throw new HttpError(404, `no route ${req.method} ${path}`)
}

loadJobs()
loadAiSettings()
loadUsage()
start()
startWatcher()

createServer((req, res) => {
  handle(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500
    if (status >= 500) console.error(`${req.method} ${req.url}:`, error)
    send(res, status, { error: error.message })
  })
}).listen(config.port, () => {
  console.log(`readaloud-worker listening on :${config.port}`)
  if (!config.absUrl) console.warn("ABS_URL is not set; every request will fail")
  if (config.pathMap.length === 0) console.warn("PATH_MAP is empty; Audiobookshelf paths are used as-is")
})
