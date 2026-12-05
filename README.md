# readaloud-worker

Builds read-along files for books in Audiobookshelf. A read-along lets an app
highlight each sentence of the ebook while the audiobook plays.

For a book that has both an EPUB and audio, the worker writes
`<book>.readaloud.epub` into the book's own folder. This file is the original
EPUB with each sentence given an id, plus `readaloud/sync.json`, which maps each
sentence to its start and end time in the audiobook. Audiobookshelf lists the
file as a supplementary ebook, so Audiobookshelf itself needs no changes.

The matching uses Storyteller's CTC aligner (`@storyteller/align`). It
compares the audio directly to the book text, with no transcription step. On 6
cores of a Ryzen 5600X it ran about 27 times faster than real time, so a
14.5-hour book took about 35 minutes. Slower CPUs take longer.

## Run it

See [docker-compose.example.yml](docker-compose.example.yml). Things to set:

- **Library mount, read-write.** The worker must see the same book folders as
  Audiobookshelf, because it writes next to the books.
- **`PATH_MAP`.** Maps each library folder as Audiobookshelf sees it to the
  same folder inside this container. For example, `/audiobooks=/library` means
  Audiobookshelf's `/audiobooks/A/B/book.m4b` is `/library/A/B/book.m4b` here.
  Separate several maps with `;`.
- **`ABS_URL`.** Where this container reaches Audiobookshelf.
- **`ABS_API_KEY`** (optional, recommended). An admin API key from
  Audiobookshelf's settings, under API Keys. Don't use a login token: those
  expire within about an hour. With the key, the worker:
  - asks Audiobookshelf to rescan the book as soon as its read-along is
    written;
  - makes the read-along the book's **primary ebook**. The original EPUB stays
    as a supplementary ebook. This lets the app download the read-along for
    offline use, and makes every reader save positions in the same file.

  Without the key, the file appears at the next library scan, as a
  supplementary ebook.
- **`MAKE_PRIMARY`**. Defaults to `true`. Set it to `false` to keep the
  original EPUB as the primary ebook.
- **`DEFAULT_LANGUAGE`.** Used when a book has no language in its metadata.
- **`CTC_MODEL`.** Defaults to `quartznet15x5`, which is English only. Other
  languages need another model that Storyteller's aligner supports.

The model downloads on the first job, about 70 MB, into the models volume.
Each book runs one at a time and uses every core it is given, so cap the
container with `cpus:`.

## The app

Reading along needs an Audiobookshelf app that understands the read-along
file. That lives in a fork of the Android app,
[giejay/audiobookshelf-app](https://github.com/giejay/audiobookshelf-app), on
the `readalong` branch. It adds:

- highlighting of the sentence being read, with the page following the audio;
- paging like KOReader: tap left or right to turn the page, tap the top or
  bottom for the menu. Turning a page pauses the audio and moves it to that
  page, and the menu offers a button to go back to where you were;
- a button to ask this worker for a read-along, with its progress.

There is no store release. To install it, download the APK that GitHub builds:

1. Open the [Build APK runs](https://github.com/giejay/audiobookshelf-app/actions/workflows/build-apk.yml)
   and pick the newest successful run on `readalong`, for example
   [this one](https://github.com/giejay/audiobookshelf-app/actions/runs/47422997268).
2. Under **Artifacts**, download the APK. GitHub only lets signed-in users
   download artifacts, and the download is a zip with the APK inside.
3. Install the APK on the phone. You may have to allow installing apps from
   your browser or file manager.

Every build is signed with the same release key, so a newer APK installs over
an older one. It does not install over the Play Store app, which has another
key: uninstall that first.

In the app, set the worker's address under Settings, then open a book that has
both an ebook and audio.

## The watcher and the queue page

With `ABS_API_KEY` set, the worker looks at the books **the API key's user**
has in progress, across all libraries, every `WATCH_INTERVAL` minutes. Every
one of those books gets a read-along, most recently played first. Use a key of
the account you listen with.

- **`WATCH_INTERVAL`.** Minutes between checks, 15 by default. `0` turns the
  watcher off.
- **`WATCH_LIMIT`.** How many recently played books to look at, 25 by default.
- **`WATCH_LIBRARIES`.** Comma-separated library names or ids to watch. Empty
  watches every library.

A book is left alone when its read-along is up to date, when it has no EPUB or
no audio, or when you skip it. A book whose build failed or was cancelled is
not queued again until its files change, or until you press Retry. A book you
finish drops off the in-progress list, and the watcher takes its build out of
the queue if it hasn't started yet. Builds asked for from the app always go
first.

The queue page is at `http://<host>:8090/`. Sign in with an Audiobookshelf
account. It shows the book being built, what is next, the books that need
attention, the ready books and the skipped books. Admins can skip a book,
move it to the front, retry, rebuild, cancel or check now; other users can only
look.

## API

Every call except `/health`, the page and the `/auth` calls takes the caller's own Audiobookshelf token as
`Authorization: Bearer <token>`. The worker checks the token with
Audiobookshelf and fetches the book with it, so a user can only queue books
they can see. CORS is open so that the mobile app's web view can call the API.

| Call | What it does |
| --- | --- |
| `GET /health` | `{ok, model, device}` |
| `POST /jobs` `{"itemId": "…", "force": false}` | Queues a book. Returns `202` with the new job, or `200` with the job already queued or running for that book. Without `force`, a book whose read-along is up to date is marked `skipped`, though it is still made the primary ebook. |
| `GET /jobs?itemId=…` | Jobs, newest first. Admins see all jobs, other users see their own. |
| `GET /jobs/:id` | One job |
| `DELETE /jobs/:id` | Cancels a job that is queued or running |
| `POST /auth/login` `{"username", "password"}` | Signs in with Audiobookshelf, for the queue page. Returns `{accessToken, refreshToken, user}`. |
| `POST /auth/refresh` `{"refreshToken"}` | New tokens |
| `GET /watch` | The watcher's state: the running build, the queue, the watched books and the skipped books |
| `POST /watch/scan` | Checks the recently played books now (admin) |
| `PATCH /watch/:itemId` `{"skip": true}` or `{"top": true}` | Skips or unskips a book, or moves it to the front of the queue (admin) |
| `POST /watch/:itemId/retry`, `/rebuild` | Queues the book again; Rebuild also rebuilds an up-to-date read-along (admin) |
| `GET /watch/:itemId/cover?token=…` | The book's cover |

A job has these fields:

- `status`: `queued`, `running`, `done`, `failed`, `skipped` or `cancelled`.
- `stage`: `audio`, `emissions`, `align` or `write`.
- `progress`: from 0 to 1.
- `outputPath`
- `result`: `{sentences, gaps, audioSeconds, coveredUntil, seconds, rescan}`.
- `error`

Jobs are saved in `/data/jobs.json`, the watcher's skips and last check in `/data/watch.json`. A job that was running when the container
stopped starts again when the container comes back.

A read-along is "up to date" when the names, sizes and modification times of
the EPUB and audio files match the ones recorded in its `sync.json`.

## sync.json

```json
{
  "version": 1,
  "language": "en",
  "textRef": "id",
  "source": {
    "fingerprint": "…",
    "epub": "Book.epub",
    "tracks": [{ "file": "Book.m4b", "startOffset": 0, "duration": 52209.7 }]
  },
  "items": [
    { "href": "Text/chapter1.xhtml", "id": "chapter1-s12", "start": 1307.12, "end": 1311.4 }
  ]
}
```

The fields mean:

- `start` and `end` are seconds on the book's single timeline, the same
  timeline Audiobookshelf uses for playback position and chapters.
- `href` is the spine document inside the read-along EPUB.
- `id` is the id of the sentence's `<span>` in that document.
- Parts of the audio that match no text are not listed.

## Without Audiobookshelf

```sh
node src/cli.mjs --epub book.epub --audio book.m4b [--audio part2.mp3 …] [--language en]
```

This needs Node 24 and ffmpeg. It writes the read-along next to the EPUB.
Chapter marks come from the audio files.

`src/phase0.mjs` is the original experiment, which can also align with an
external whisper service. It is kept for comparisons.
