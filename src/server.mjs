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

import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { Readable } from "node:stream"

import { authenticate, describeItem, fetchCover, getItem, HttpError, login, refresh } from "./abs.mjs"
import { config } from "./config.mjs"
import { cancel, enqueue, getJob, listJobs, loadJobs, publicJob, start } from "./jobs.mjs"
import { finishSignIn, signInMethods, startSignIn } from "./sso.mjs"
import { clearFetch, ebookCandidates, fetchEbook, moveToTop, requeue, scan, skip, startWatcher, unskip, view } from "./watch.mjs"

const PAGE = readFileSync(new URL("./web/index.html", import.meta.url))

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
}

function send(res, status, body) {
  res.writeHead(status, { ...CORS, "Content-Type": "application/json" })
  res.end(body === undefined ? "" : JSON.stringify(body))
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
