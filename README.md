# lectern-server

The server part of **Lectern**: read along in
[Audiobookshelf](https://www.audiobookshelf.org/). The ebook highlights each
sentence while the audiobook plays, and the page turns with the narrator.

<p>
  <img src="docs/images/reader.png" width="230" alt="The reader highlights the sentence being narrated">
  <img src="docs/images/reader-menu.png" width="230" alt="The reader with its full bars open">
  <img src="docs/images/recap.png" width="230" alt="A spoiler-free recap of the book so far">
</p>

*The screenshots show public-domain books with home-made covers. The recap text
is an example.*

Two parts work together:

- **This server**, a Docker container next to Audiobookshelf. For each book
  that has both an EPUB and audio, it matches the text to the audio and writes
  `<book>.readaloud.epub` into the book's folder. That file is the original
  EPUB with an id on each sentence, plus `readaloud/sync.json` with each
  sentence's start and end time. Audiobookshelf itself needs no changes: it
  sees the file as one more ebook. It can also run an optional
  [AI companion](#the-ai-companion).
- **The Lectern app for Android**,
  [giejay/lectern-app](https://github.com/giejay/lectern-app), a fork of the
  Audiobookshelf app. It plays the audiobook and shows the ebook with the
  current sentence highlighted.

This is a hobby project and not made or supported by the Audiobookshelf team.
It was called `readaloud-worker` before; see
[Coming from readaloud-worker](#coming-from-readaloud-worker).

The matching uses Storyteller's CTC aligner (`@storyteller/align`), which
compares the audio directly to the text, with no transcription step. On 6
cores of a Ryzen 5600X it ran about 27 times faster than real time: a 14.5-hour
book took about 35 minutes. The worker can build read-alongs on its own for
every book you are listening to, and has a queue page to follow and steer that.

<img src="docs/images/queue.png" width="680" alt="The queue page: the book being built, what is next, and the ready books">

## Install, step by step

### 1. What you need

- **Audiobookshelf 2.26 or newer**, and an admin account on it.
- **A Docker host that can see the book folders**, read-write. The worker
  writes the read-along next to each book. Usually this is the same machine
  that runs Audiobookshelf. More CPU cores make builds faster.
- **An Android phone.** There is no iOS version.
- **Books with both an EPUB and the audio** in the same Audiobookshelf item.
  Any language works: the worker picks a model for the book's language (see
  `CTC_MODEL` below). Set the language in Audiobookshelf or in the EPUB.

### 2. Create an API key in Audiobookshelf

In Audiobookshelf, open **Settings > API Keys** and create a key for **your
own account**, the one you listen with. Leave "expires" empty. Copy the key;
Audiobookshelf shows it only once.

The worker uses this key to look up books, to rescan a book once its
read-along is written, and to watch what this account is listening to. The
account has to be an admin, because only admins can start a rescan.

### 3. Run the worker

Add the worker to the `docker-compose.yml` that runs Audiobookshelf. Start
from [docker-compose.example.yml](docker-compose.example.yml):

```yaml
services:
  lectern-server:
    image: ghcr.io/giejay/lectern-server:latest
    container_name: lectern-server
    restart: unless-stopped
    ports:
      - "8090:8090"
    environment:
      ABS_URL: http://audiobookshelf:80     # how this container reaches Audiobookshelf
      ABS_API_KEY: "<the key from step 2>"
    volumes:
      - /media/books:/books:rw              # the same folder Audiobookshelf mounts at /books
      - ./readaloud/data:/data
      - ./readaloud/models:/root/.local/share/ghost-story
    cpus: 6                                 # a build uses every core it gets
```

The one thing to get right is the **book folder**. The worker must see each
book at the same path as Audiobookshelf does. If Audiobookshelf mounts the
books at `/books`, mount the same host folder at `/books` here too. If the
paths differ, tell the worker with `PATH_MAP`, for example
`PATH_MAP: /audiobooks=/books` when Audiobookshelf calls the folder
`/audiobooks` and this container calls it `/books`.

Then start it:

```sh
docker compose up -d lectern-server
```

Open `http://<your server>:8090/health`. It should answer `{"ok":true,…}`.
The first build downloads the matching model, about 70 MB.

### 4. Open the queue page

Open `http://<your server>:8090/` and sign in with your Audiobookshelf
account. Within a minute the worker checks what you are listening to and
starts building read-alongs for those books, most recently played first. See
[The watcher and the queue page](#the-watcher-and-the-queue-page) for what it
shows and how to skip books.

The page offers the same sign-in as your Audiobookshelf:

- **Username and password**, when Audiobookshelf allows those.
- **SSO (OpenID Connect**, for example Authentik or Keycloak), when
  Audiobookshelf has it turned on. This needs a little setup; see
  [Signing in with SSO](#signing-in-with-sso).
- **An API key**, under "Use an API key instead". This always works, also
  with SSO, and needs no setup: create a key as in step 2 and paste it.

### 5. Install the app on your phone

1. On your phone, open the
   [latest Lectern release](https://github.com/giejay/lectern-app/releases/latest)
   and download the `lectern-….apk` file.
2. Open the downloaded file. The first time, Android asks whether your browser
   may install apps: allow it, go back, and tap **Install**.
3. Open Lectern and log in to your Audiobookshelf server as usual.

Lectern installs next to the official Audiobookshelf app, so you don't have to
remove that one. To update, install a newer APK over the old one; you keep your
login and downloads.

### 6. Tell the app where the worker is

In the app, open the menu, **Settings**, and scroll to **Lectern**. Enter
the worker's address, for example `http://192.168.1.10:8090`, and tap
**Save and test**.

<img src="docs/images/settings.png" width="400" alt="The Lectern server setting in the app">

The phone must be able to reach that address. At home that is the server's
local address; away from home, the worker needs to be reachable the same way
as your Audiobookshelf, for example through your reverse proxy or VPN. Reading
a read-along that is already built needs no worker at all.

### 7. Read along

Open a book. When its read-along is ready, the **Read** button shows a small
sound wave. Tap it, then press play: the ebook follows the audio.

<p>
  <img src="docs/images/building.png" width="250" alt="A read-along being built, with its progress">
  <img src="docs/images/book.png" width="250" alt="The Read button once it is built">
</p>

When there is no read-along yet, tap **⋮** and choose **Create read-along**. The
progress shows on the book, and you can leave the page meanwhile. Books you are
listening to are queued on their own by the watcher, so usually the read-along
is already there. **Rebuild read-along** in the same menu builds it again, for
example after replacing the EPUB.

In the reader:

- **Tap the left third** of the page for the previous page, **the right part**
  for the next page. Swiping and the volume keys work too.
- **Tap the top or the bottom quarter** for the full bars, with the contents,
  the reader settings and the chapter slider. Pages don't turn while they are
  open; tap the page to close them.
- **Turning a page pauses the audio** and moves it to the first sentence on
  the new page, so pressing play continues from what you see. A yellow button
  then takes you back to where you were listening.
- **Press and hold a sentence** to play from there, copy it or highlight it.

The read-along is the book's main ebook, so **downloading the book** in the
app also downloads the read-along, and reading along works offline.

## The AI companion

Lectern can also answer questions about the book you are in. It is off until an
admin sets it up: open the queue page, go to **Settings → AI**, choose a
provider and a model, tick **Enable Lectern AI companion features** and save.

- **Recap**: the story so far, and where you left off.
- **X-Ray**: the people, places and terms you have met.
- **Ask**: explain, translate or define a passage, or ask your own question.
- **What next?**: what to read next from your own library.
- **Voice**: ask by talking, also in Android Auto. This needs a speech-to-text
  service, for example Wyoming Whisper (see
  [docker-compose.example.yml](docker-compose.example.yml)).

Recap, X-Ray and Ask are given only the text before your position, to avoid
spoilers. Like all AI text, they can still contain mistakes.

It works with OpenAI-compatible services, Anthropic and Google Gemini. **Book
excerpts and chapter summaries are sent to the provider you choose**, and it may
charge you for them. To keep everything at home, use a local model through
Ollama or LM Studio. You can set a daily token limit per user.

## Coming from readaloud-worker

Only the name changed. The old image, `ghcr.io/giejay/readaloud-worker`, gets
no more updates, so:

1. In your compose file, change the image to
   `ghcr.io/giejay/lectern-server:latest`. You can keep your service name,
   container name, settings and volumes.
2. Run `docker compose pull` and `docker compose up -d`.

Read-alongs you already built keep working.

## Signing in with SSO

When Audiobookshelf signs in through an OpenID Connect provider (Authentik,
Keycloak, Authelia, …), the queue page shows a button for it. The worker uses
the same sign-in as the mobile app: the provider sends you back to
Audiobookshelf, and Audiobookshelf sends you on to the worker. Audiobookshelf
only does that for addresses on its list, so:

1. Give the worker an address **without a port number**, through your reverse
   proxy, for example `https://lectern.example.com`. Audiobookshelf refuses
   list entries with a port, such as `http://192.168.1.10:8090`.
2. In Audiobookshelf, open **Settings > Authentication**, and add
   `https://lectern.example.com/auth/openid/done` to **Allowed Mobile
   Redirect URIs**. Keep `audiobookshelf://oauth` there for the app. Don't use
   `*`: it lets any site receive your sign-in.
3. If the worker reaches Audiobookshelf at an internal address (`ABS_URL`),
   also set `ABS_PUBLIC_URL` to the address you open Audiobookshelf at, for
   example `https://abs.example.com`. The provider sends you back there.

Nothing changes at the provider: it already sends you back to Audiobookshelf.
If the page says "Audiobookshelf doesn't allow this address yet", the address
it names is the one to add in step 2.

Without a proxy address, sign in with an API key instead.

## Finding missing EPUBs with Shelfmark

A book with only audio can't get a read-along. If you run
[Shelfmark](https://github.com/calibrain/shelfmark), the worker can ask it
for the EPUB. Set `SHELFMARK_URL` (and `SHELFMARK_API_KEY` if your Shelfmark
uses one); the worker reaches Shelfmark over HTTP and needs no access to its
download folder.

On the queue page, a book without an EPUB shows **No EPUB** under "Needs
attention", with a **Find EPUB** button (admins only):

1. The worker searches Shelfmark for the book's title and author and shows
   the best match with its English (or the book's language) EPUB releases,
   plus the other books the search found, in case the match is wrong.
   Searching Shelfmark's sources can take a minute.
2. Pick a release and press **Download**. Nothing downloads before that.
3. Shelfmark downloads it to its own folder as usual. The worker then copies
   the EPUB into the audiobook's folder, named like the audio file, asks
   Audiobookshelf to rescan the book, and queues the read-along.

If the download fails, the book says why, with a **Try another** button.

## Settings

All settings are environment variables.

| Variable | Default | What it does |
| --- | --- | --- |
| `ABS_URL` | | Where this container reaches Audiobookshelf. Required. |
| `ABS_API_KEY` | | An Audiobookshelf API key of an admin account (step 2). Without it the worker still builds read-alongs asked for from the app, but doesn't rescan, doesn't make the read-along the primary ebook, and doesn't watch. |
| `PATH_MAP` | | Audiobookshelf's book folder `=` the same folder in this container, when the two differ. Separate several with `;`. |
| `ABS_PUBLIC_URL` | `ABS_URL` | The address people open Audiobookshelf at. Only for SSO sign-in. |
| `WORKER_URL` | the address the browser used | The worker's own public address, if your proxy hides it. Only for SSO sign-in. |
| `SHELFMARK_URL` | | Your Shelfmark server, for finding EPUBs of books that only have audio. |
| `SHELFMARK_API_KEY` | | Shelfmark's API key, if it uses one. |
| `WATCH_INTERVAL` | `15` | Minutes between checks of what you are listening to. `0` turns the watcher off. |
| `WATCH_LIMIT` | `25` | How many of the most recently played books to look at. |
| `WATCH_LIBRARIES` | all | Comma-separated library names or ids to watch. |
| `MAKE_PRIMARY` | `true` | Make each read-along the book's primary ebook. The original EPUB stays as a supplementary ebook. This lets the app download the read-along, and makes every reader save positions in the same file. |
| `DEFAULT_LANGUAGE` | `en` | The book's language when neither Audiobookshelf nor the EPUB (its `dc:language`) says. |
| `CTC_MODEL` | `quartznet15x5` | The matching model. Each book uses this model when it has the book's language, else `mms`, which covers about 1100 languages, as Storyteller does. `quartznet15x5` has ar, ca, de, en, es, fo, fr, hy, is, it, ja, kk, mt, pl, pt, ru and zh; `citrinet512` has ca, de, en, es, fr, hy, it, **nl**, pt, uk and zh. `mms` is about 1.2 GB and slower on a CPU. |
| `PORT` | `8090` | The port inside the container. |

Books are built one at a time, and a build uses every core it is given, so cap
the container with `cpus:` to keep the rest of the server responsive.

## The watcher and the queue page

With `ABS_API_KEY` set, the worker looks every `WATCH_INTERVAL` minutes at the
books **the API key's account** is listening to, across all libraries, and
makes sure each has an up-to-date read-along, most recently played first.

A book is left alone when its read-along is up to date, when it has no EPUB or
no audio, or when you skip it. A book whose build failed or was cancelled is
not queued again until its files change, or until you press Retry. A book you
finish drops off the in-progress list, and the watcher takes its build out of
the queue if it hasn't started yet. Builds asked for from the app always go
first.

The queue page shows the book being built, what is next, the books that need
attention, the ready books and the skipped books. Admins can skip a book,
move it to the front, retry, rebuild, cancel, or check now; other users can
only look.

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
| `GET /auth/methods` | Which sign-ins Audiobookshelf offers: `{local, openid, buttonText}` |
| `GET /auth/openid` | Starts an SSO sign-in; redirects to the provider |
| `GET /auth/openid/done` | Where Audiobookshelf sends the browser back after SSO |
| `GET /watch` | The watcher's state: the running build, the queue, the watched books and the skipped books |
| `POST /watch/scan` | Checks the recently played books now (admin) |
| `PATCH /watch/:itemId` `{"skip": true}` or `{"top": true}` | Skips or unskips a book, or moves it to the front of the queue (admin) |
| `POST /watch/:itemId/retry`, `/rebuild` | Queues the book again; Rebuild also rebuilds an up-to-date read-along (admin) |
| `GET /watch/:itemId/cover?token=…` | The book's cover |
| `GET /watch/:itemId/ebooks[?provider=&bookId=]` | EPUB releases Shelfmark finds for the book, its best match and the alternatives (admin) |
| `POST /watch/:itemId/ebooks` `{"sourceId"}` | Downloads one of those through Shelfmark and puts it next to the audiobook (admin) |
| `DELETE /watch/:itemId/ebooks` | Forgets a failed download (admin) |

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
