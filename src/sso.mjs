// Sign-in to the queue page through Audiobookshelf's OpenID Connect (SSO), for
// servers where the username/password login is turned off.
//
// The page is on another address than Audiobookshelf, and Audiobookshelf only
// sends web sign-ins back to its own address. So the worker does what the
// mobile app does: it starts Audiobookshelf's "mobile" OpenID flow with its own
// /auth/openid/done as redirect_uri, sends the browser to the SSO provider, and
// trades the code it gets back for Audiobookshelf tokens. The worker holds the
// Audiobookshelf session cookie and the PKCE verifier in between, so neither
// leaves the server.
//
// Audiobookshelf only redirects to addresses on its list: the admin adds
// <worker address>/auth/openid/done under Settings > Authentication >
// "Allowed Mobile Redirect URIs".

import { createHash, randomBytes } from "node:crypto"
import http from "node:http"
import https from "node:https"

import { HttpError } from "./abs.mjs"
import { config } from "./config.mjs"

const PENDING_MS = 10 * 60_000
/** state => { cookie, verifier, createdAt } */
const pending = new Map()

const base64url = (buf) => buf.toString("base64url")

function prune() {
  const now = Date.now()
  for (const [state, p] of pending) if (now - p.createdAt > PENDING_MS) pending.delete(state)
}

/** The address users open Audiobookshelf at, which the SSO provider sends them back to. */
function publicAbs() {
  return new URL(config.absPublicUrl || config.absUrl)
}

/**
 * Asks Audiobookshelf at ABS_URL as if the request came to its public address:
 * Audiobookshelf builds the redirect address for the SSO provider from the
 * request's host and protocol.
 */
function absHeaders(extra = {}) {
  const pub = publicAbs()
  return { Host: pub.host, "X-Forwarded-Host": pub.host, "X-Forwarded-Proto": pub.protocol.replace(":", ""), ...extra }
}

/**
 * GET from Audiobookshelf at ABS_URL without following redirects. node:http,
 * not fetch: fetch replaces the Host header with the one from the URL.
 */
function absGet(path, extraHeaders = {}) {
  const url = new URL(`${config.absUrl}${path}`)
  const lib = url.protocol === "https:" ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.get(url, { headers: absHeaders(extraHeaders), timeout: 15_000 }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => (body += chunk))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on("timeout", () => req.destroy(new Error("Audiobookshelf didn't answer")))
    req.on("error", reject)
  })
}

/** The worker's own address as the browser sees it, unless WORKER_URL says otherwise. */
export function workerOrigin(req) {
  if (config.workerUrl) return config.workerUrl
  const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim()
  const host = req.headers["x-forwarded-host"] ?? req.headers.host
  return `${proto}://${host}`
}

export const redirectUriFor = (req) => `${workerOrigin(req)}/auth/openid/done`

/** Which sign-ins Audiobookshelf offers: {local, openid, buttonText}. */
export async function signInMethods() {
  const res = await fetch(`${config.absUrl}/status`)
  if (!res.ok) throw new HttpError(502, `Audiobookshelf returned ${res.status}`)
  const status = await res.json()
  const methods = status.authMethods ?? ["local"]
  return {
    local: methods.includes("local"),
    openid: methods.includes("openid"),
    buttonText: status.authFormData?.authOpenIDButtonText || "Sign in with SSO",
  }
}

/** Starts a sign-in: returns the SSO provider's address to send the browser to. */
export async function startSignIn(req) {
  prune()
  const state = base64url(randomBytes(24))
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  const query = new URLSearchParams({
    response_type: "code",
    redirect_uri: redirectUriFor(req),
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  })
  const res = await absGet(`/auth/openid?${query}`)
  const location = res.headers.location
  if (res.status < 300 || res.status >= 400 || !location) {
    const text = res.body.trim()
    if (/redirect_uri/i.test(text)) {
      throw new HttpError(400, `Audiobookshelf doesn't allow this address yet. In Audiobookshelf, add ${redirectUriFor(req)} under Settings > Authentication > Allowed Mobile Redirect URIs.`)
    }
    throw new HttpError(502, `Audiobookshelf didn't start the SSO sign-in (${res.status}${text ? `: ${text.slice(0, 200)}` : ""})`)
  }
  // the Audiobookshelf session that remembers this sign-in, needed again in finishSignIn
  const cookie = (res.headers["set-cookie"] ?? [])
    .map((c) => c.split(";")[0])
    .join("; ")
  pending.set(state, { cookie, verifier, createdAt: Date.now() })
  return location
}

/** Finishes a sign-in with what the SSO provider sent back: Audiobookshelf tokens. */
export async function finishSignIn({ code, state, error }) {
  if (error) throw new HttpError(401, `the SSO provider said: ${error}`)
  const p = state && pending.get(state)
  if (!p) throw new HttpError(400, "this sign-in expired or was already used; start again")
  pending.delete(state)
  if (!code) throw new HttpError(400, "the SSO provider sent no code")

  const query = new URLSearchParams({ state, code, code_verifier: p.verifier })
  const res = await absGet(`/auth/openid/callback?${query}`, { Cookie: p.cookie, "x-return-tokens": "true" })
  if (res.status !== 200) {
    const text = res.body.trim()
    throw new HttpError(res.status === 401 ? 401 : 502, `Audiobookshelf didn't accept the sign-in (${res.status}${text ? `: ${text.slice(0, 200)}` : ""})`)
  }
  let user
  try {
    ;({ user } = JSON.parse(res.body))
  } catch {
    throw new HttpError(502, "Audiobookshelf's answer to the sign-in isn't JSON")
  }
  if (!user?.accessToken) throw new HttpError(502, "this Audiobookshelf version doesn't return access tokens")
  return {
    accessToken: user.accessToken,
    refreshToken: user.refreshToken ?? null,
    user: { id: user.id, username: user.username, type: user.type },
  }
}
