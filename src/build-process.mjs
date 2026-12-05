// Runs buildReadaloud in a child process. The build keeps the CPU busy for
// seconds at a time (CTC emissions, alignment), and in the server's own process
// that stalls every request, so the queue page and the app's progress polling
// would hang until it yields. A child process also keeps a crash or an
// out-of-memory in the aligner from taking the server down.
//
// Messages, child => parent: {type: "progress", stage, p}, {type: "log", msg},
// {type: "done", result}, {type: "error", message}. Parent => child: the build
// options, then optionally {type: "abort"}.

import { fork } from "node:child_process"
import { fileURLToPath } from "node:url"

const CHILD_FLAG = "--build-child"
// how long a cancelled build may take to stop before it is killed
const ABORT_GRACE_MS = 10_000

/** buildReadaloud(opts), in a child process. Same options, same result. */
export function buildInChildProcess({ signal, onProgress = () => {}, log = () => {}, ...opts }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = fork(fileURLToPath(import.meta.url), [CHILD_FLAG], { stdio: ["ignore", "inherit", "inherit", "ipc"] })
    let settled = false
    let killTimer = null
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      signal?.removeEventListener("abort", onAbort)
      fn(value)
    }
    const onAbort = () => {
      if (child.connected) child.send({ type: "abort" })
      killTimer = setTimeout(() => child.kill("SIGKILL"), ABORT_GRACE_MS)
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    child.on("message", (msg) => {
      if (msg.type === "progress") onProgress(msg.stage, msg.p)
      else if (msg.type === "log") log(msg.msg)
      else if (msg.type === "done") settle(resolve, msg.result)
      else if (msg.type === "error") settle(reject, signal?.aborted ? signal.reason : new Error(msg.message))
    })
    child.on("error", (error) => settle(reject, error))
    child.on("exit", (code, sig) => {
      if (signal?.aborted) return settle(reject, signal.reason)
      settle(reject, new Error(`the build stopped unexpectedly (${sig ?? `exit code ${code}`}); out of memory?`))
    })
    child.send(opts)
  })
}

async function runChild() {
  const { buildReadaloud } = await import("./pipeline.mjs")
  const controller = new AbortController()
  let started = false
  process.on("message", async (msg) => {
    if (msg?.type === "abort") return controller.abort()
    if (started) return
    started = true
    try {
      const result = await buildReadaloud({
        ...msg,
        signal: controller.signal,
        onProgress: (stage, p) => process.send({ type: "progress", stage, p }),
        log: (text) => process.send({ type: "log", msg: text }),
      })
      process.send({ type: "done", result }, () => process.exit(0))
    } catch (error) {
      process.send({ type: "error", message: String(error?.message ?? error) }, () => process.exit(1))
    }
  })
  // the parent went away: nothing to build for
  process.on("disconnect", () => process.exit(1))
}

if (process.argv.includes(CHILD_FLAG)) await runChild()
