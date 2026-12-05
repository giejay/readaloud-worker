// All settings come from environment variables.

function pathMap(value) {
  // "/audiobooks=/library;/podcasts=/pods": Audiobookshelf path => worker path
  return (value ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const [from, to] = pair.split("=")
      if (!from || to === undefined) throw new Error(`PATH_MAP entry "${pair}" is not from=to`)
      return { from: from.replace(/\/+$/, ""), to: to.replace(/\/+$/, "") }
    })
    .sort((a, b) => b.from.length - a.from.length)
}

const env = process.env

export const config = {
  port: parseInt(env.PORT ?? "8090", 10),
  // where Audiobookshelf can be reached from this container
  absUrl: (env.ABS_URL ?? "").replace(/\/+$/, ""),
  // where people open Audiobookshelf in their browser, if not ABS_URL; the SSO
  // sign-in of the queue page needs it
  absPublicUrl: (env.ABS_PUBLIC_URL ?? "").replace(/\/+$/, ""),
  // where people open this worker, if a proxy hides it; by default the address
  // the browser used
  workerUrl: (env.WORKER_URL ?? "").replace(/\/+$/, ""),
  // optional admin API key, used to ask Audiobookshelf to rescan a book after
  // its read-along is written (a normal user's token is not allowed to)
  absApiKey: env.ABS_API_KEY || null,
  // make each read-along the book's primary ebook (needs ABS_API_KEY)
  makePrimary: !["0", "false", "no", "off"].includes(String(env.MAKE_PRIMARY ?? "true").toLowerCase()),
  pathMap: pathMap(env.PATH_MAP),
  dataDir: env.DATA_DIR ?? "/data",
  defaultLanguage: env.DEFAULT_LANGUAGE ?? "en",
  ctcModel: env.CTC_MODEL ?? "quartznet15x5",
  ctcDevice: env.CTC_DEVICE ?? "cpu",
  // optional Shelfmark server, to find an EPUB for books that only have audio
  shelfmarkUrl: (env.SHELFMARK_URL ?? "").replace(/\/+$/, ""),
  shelfmarkApiKey: env.SHELFMARK_API_KEY || null,
  // the watcher: every WATCH_INTERVAL minutes (0 = off) it looks at the API
  // key user's recently played books and queues read-alongs for them
  watchInterval: Math.max(0, parseFloat(env.WATCH_INTERVAL ?? "15")),
  // how many of the most recently played books to look at
  watchLimit: Math.max(1, parseInt(env.WATCH_LIMIT ?? "25", 10)),
  // only these libraries (names or ids, ","-separated); empty = all
  watchLibraries: (env.WATCH_LIBRARIES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
}

export function toWorkerPath(absPath) {
  const normalized = absPath.replace(/\\/g, "/")
  for (const { from, to } of config.pathMap) {
    if (normalized === from || normalized.startsWith(`${from}/`)) return to + normalized.slice(from.length)
  }
  return normalized
}
