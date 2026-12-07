# Karaoke Eternal Archive.org Provider

[![CI](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml)

A self-hosted [Karaoke Eternal](https://www.karaoke-eternal.com/) **song provider** that searches
[archive.org](https://archive.org/) collections and downloads the matching **MP3+G** karaoke song —
the `.mp3` audio file plus its `.cdg` lyric file — into your karaoke library.

It implements the official **Karaoke Eternal Song Provider API** (`auth` v0, `song` v0), the same
contract as [bhj/reference-provider-song](https://github.com/bhj/reference-provider-song), so it
plugs into the Karaoke Eternal admin UI like any other provider. This provider is an independent
implementation; it is not affiliated with Karaoke Eternal, RadRoot LLC or the Internet Archive.

> This provider is part of the [karaoke-eternal-providers](https://github.com/xkrchnav/karaoke-eternal-providers) monorepo. Use the
> [stack](https://github.com/xkrchnav/karaoke-eternal-providers/tree/main/stack) to run it together with Karaoke Eternal and the YouTube provider.

> **In a hurry?** [QUICKSTART.md](./QUICKSTART.md) is the five-step Docker path.

---

## Table of contents

1. [Overview](#1-overview)
2. [Requirements](#2-requirements)
3. [Local development](#3-local-development)
4. [Configuration](#4-configuration)
5. [HTTP API](#5-http-api)
6. [Search and download behaviour](#6-search-and-download-behaviour)
7. [Tests](#7-tests)
8. [Production deployment with Docker](#8-production-deployment-with-docker)
9. [Karaoke Eternal integration](#9-karaoke-eternal-integration)
10. [Troubleshooting](#10-troubleshooting)
11. [Legal notice](#11-legal-notice)
12. [License](#12-license)

---

## 1. Overview

The provider is a small Node.js HTTP server. Karaoke Eternal calls it when a singer searches for a
song that is not in the local library:

```
Karaoke Eternal ──POST /api/song/v0/search──▶ provider ──▶ archive.org metadata + files
       ▲                                          │
       └──── GET /api/song/v0/status (SSE) ◀──────┘
                (pending → downloading → complete)
```

When a download finishes, **two files** are written into a folder Karaoke Eternal has configured as a
media folder, and the absolute path of the `.mp3` is reported. Karaoke Eternal scans that MP3, finds
the `.cdg` sidecar next to it, and adds the MP3+G song to the library — playable like any local
karaoke track.

What it does:

- **Search** — downloads each configured archive.org item's metadata document once, keeps the
  MP3+CDG pairs in memory, and answers searches locally with relevance ranking. Only songs that have
  **both** `.mp3` and `.cdg` are ever returned.
- **Fetch** — downloads both halves of the pair, verifies the metadata MD5 when archive.org provides
  one, fsyncs them, and publishes them into the library under free names without ever replacing an
  existing file — `.cdg` first, `.mp3` last, so the scanner never sees an MP3 without its lyrics.
  Only then is `complete` reported, with the `.mp3` path.
- **Status** — a per-consumer SSE stream with a state machine
  `queued → downloading → processing → done / error / canceled` (`queued` is `pending` and
  `processing` is still `downloading` on the wire, as the contract requires).
- **Cancel** — aborts the transfer and removes its scratch files; the library is left untouched
  until both files are complete.
- **Auth** — optional bearer token; downloads are scoped per token (one consumer cannot see or
  cancel another's downloads).

### Deliberate limits

| Limit | Why |
| --- | --- |
| **MP3+G only** | The provider exists to feed Karaoke Eternal's MP3+CDG player. Loose MP3s without a `.cdg`, bare CDG files, ZIPs and video files in an archive.org item are ignored. |
| **archive.org only** | `ARCHIVE_URLS` accepts archive.org item URLs and identifiers; the HTTP client never calls any other host. |
| **Index built from metadata** | archive.org's metadata API lists every file; the provider indexes it rather than scraping the HTML directory listing. A very large item (hundreds of thousands of files) costs memory and startup time. |
| **In-memory state** | Download state lives in the process. A restart forgets in-flight downloads; completed files stay on disk, and a repeat fetch detects the existing pair and reports `complete` again. |
| **No transcoding** | The files are copied byte-for-byte, which is what MP3+G players expect. |
| **Deduplicated results** | The same artist + title offered by two configured collections is shown once per search, preferring the collection listed first. |

---

## 2. Requirements

- **Node.js 26 LTS or newer** (ESM, `node:test`, the global `fetch`).
- **Network access** to `archive.org` and its download hosts (`*.archive.org`).
- Optional: **Docker + Docker Compose** for the all-in-one deployment.

No `yt-dlp`, `ffmpeg` or Python is needed — the provider only reads the archive.org metadata API and
downloads files over HTTPS.

Check the tooling:

```bash
node --version     # v26.x or newer
```

---

## 3. Local development

```bash
git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
cd karaoke-eternal-providers/providers/archive
npm install
```

Start the dev server (TypeScript executed by `tsx`, restarts on change):

```bash
# bash / zsh
MEDIA_ROOT=./media API_KEY=dev-secret npm run dev

# PowerShell
$env:MEDIA_ROOT = ".\media"; $env:API_KEY = "dev-secret"; npm run dev
```

The server starts listening immediately and indexes the configured collections in the background.
The startup log shows the collection list and, shortly after, the number of indexed songs:

```json
{"time":"...","level":"info","message":"provider listening","url":"http://0.0.0.0:3030","mediaRoot":"/app/media","collections":["ModernRockPopKaraokeCollection1630"],"authenticated":true}
{"time":"...","level":"info","message":"archive collection indexed","identifier":"ModernRockPopKaraokeCollection1630","songs":1633}
```

Try it:

```bash
# discovery (no auth)
curl -s http://127.0.0.1:3030/api

# search
curl -s -X POST http://127.0.0.1:3030/api/song/v0/search \
  -H 'Authorization: Bearer dev-secret' -H 'Content-Type: application/json' \
  -d '{"query":"3 doors down kryptonite"}'

# watch progress (SSE) — leave it running and fetch in another terminal
curl -N http://127.0.0.1:3030/api/song/v0/status \
  -H 'Authorization: Bearer dev-secret'

# fetch an item id from the search output (percent-encode it as one URL segment)
curl -s -X POST 'http://127.0.0.1:3030/api/song/v0/items/<itemId>/fetch' \
  -H 'Authorization: Bearer dev-secret' -H 'Content-Type: application/json' \
  -d '{"timestamp":1700000000}'
```

The simplest end-to-end check, without the SSE stream:

```bash
curl -s "http://127.0.0.1:3030/search?q=3+doors+down+kryptonite" -H 'Authorization: Bearer dev-secret'
curl -s -X POST http://127.0.0.1:3030/fetch \
  -H 'Authorization: Bearer dev-secret' -H 'Content-Type: application/json' \
  -d '{"id":"<itemId>"}'
curl -s http://127.0.0.1:3030/status -H 'Authorization: Bearer dev-secret'
```

Build and run the compiled output:

```bash
npm run build
npm start
```

---

## 4. Configuration

Everything is configured through environment variables. Invalid values make the process exit at
startup instead of serving a half-configured provider.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3030` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` to keep it on loopback. |
| `PROVIDER_NAME` | `Archive.org Karaoke` | Name shown in `GET /api` and in the Karaoke Eternal provider list. |
| `API_KEY` | *(none)* | Bearer token clients must send. Without it (and without `API_KEYS`) every request is one anonymous consumer that can start, watch and cancel downloads, and the provider logs a warning at startup. Set it whenever anything other than the Karaoke Eternal server on the same host can reach the port. |
| `API_KEYS` | *(none)* | Comma-separated alternative to `API_KEY`, for several consumers with separate download state. Both variables are merged and de-duplicated. Keys must not contain whitespace. |
| `MEDIA_ROOT` | `./media` | Folder Karaoke Eternal has configured as a media folder. Both files are written here and the `.mp3` path is reported. |
| `TMP_DIR` | `<os tmp>/karaoke-eternal-archive-provider` | Scratch space: each download gets a private job folder (`job-*`); folders older than one hour are removed at startup. Finished files are staged inside `MEDIA_ROOT` before they are published, so `TMP_DIR` may be on any filesystem (on the same one as `MEDIA_ROOT` the staging step is a rename instead of a copy). Keep it outside `MEDIA_ROOT`. |
| `ARCHIVE_URLS` | `https://archive.org/download/ModernRockPopKaraokeCollection1630` | archive.org collections to search, separated by commas or newlines. Each entry may be a `/download/<id>` or `/details/<id>` URL, a `/metadata/<id>` URL, or a bare identifier. `ARCHIVE_URL` is accepted as a singular alias. Duplicates are removed. |
| `SEARCH_LIMIT` | `25` | Maximum results returned per search (1–100). |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Parallel downloads; the rest stay `pending`. |
| `DOWNLOAD_TIMEOUT_MS` | `1800000` (30 min) | Hard limit for one item, both files included. |
| `SEARCH_TIMEOUT_MS` | `30000` | How long a search waits for a cold index before the stream is dropped. |
| `METADATA_TIMEOUT_MS` | `30000` | Timeout for one archive.org metadata request. |
| `CATALOG_TTL_MS` | `21600000` (6 h) | How long an indexed collection is considered fresh before it is reloaded in the background. |
| `CATALOG_RETRY_MS` | `300000` (5 min) | Delay before retrying a collection whose last refresh failed. A previously loaded index keeps serving during an outage. |
| `METADATA_RETRIES` | `2` | Extra attempts for a failed metadata request (0–10). |
| `DOWNLOAD_RETRIES` | `2` | Extra attempts for a failed file transfer (0–10); partial data is resumed with a `Range` request. |
| `ICON_URL` | `https://archive.org/favicon.ico` | Icon shown next to results in Karaoke Eternal's UI. It is loaded by the **browser**, not the server, so it must be reachable from the singer's device. The provider also serves `/public/icons/archive.svg`. |
| `MEDIA_TRACKER_URL` | *(none)* | Base URL of the optional [media tracker](../../services/media-tracker-service/README.md), e.g. `http://media-tracker:4300`. When set, MP3+G pairs the tracker already has on disk are hidden from search. Empty disables the feature. |
| `MEDIA_TRACKER_TOKEN` | *(none)* | Sent as `Authorization: Bearer <token>` when the provider reads the tracker's feed (`/api/tracked/original-names`); must equal the tracker's `TRACKER_FEED_TOKEN`. While it is set, the provider does not follow HTTP redirects from the tracker, so the token never reaches another host. Must not contain whitespace. |
| `MEDIA_TRACKER_TIMEOUT_MS` | `1500` | Hard timeout for one tracker request; a slow tracker never delays a search longer than this. |
| `MEDIA_TRACKER_CACHE_TTL_MS` | `60000` | How long the tracked-songs feed is cached. A failed refresh is retried (and logged) at most once per period. |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info` or `debug` (JSON lines). |

`.env.example` contains a ready-to-copy template for Compose.

> **Memory.** The provider keeps one small record per MP3+G pair, plus its search text. The default
> collection (1,633 songs) takes a few megabytes. Adding a dozen large collections can reach
> hundreds of megabytes; each collection is loaded and refreshed independently.

### Media tracker integration (optional)

The [media tracker](../../services/media-tracker-service/README.md) keeps a fingerprint-based index of
the karaoke files already in the library (single files and `.mp3`+`.cdg` pairs). When
`MEDIA_TRACKER_URL` is set, the provider fetches `GET {MEDIA_TRACKER_URL}/api/tracked/original-names`
and hides search results whose normalized artist/title or saved filename
(`Artist - Title.mp3` / `.cdg`) matches a tracked unit. That keeps songs you already downloaded out of
the search list and avoids downloading the same karaoke collection twice.

- The feed is fetched lazily on the first search and cached for `MEDIA_TRACKER_CACHE_TTL_MS`.
- Units with status `missing` (files deleted from disk) do **not** hide anything; every other status
  does.
- The tracker is treated as best-effort: if it is unreachable, slow (beyond
  `MEDIA_TRACKER_TIMEOUT_MS`) or returns a malformed feed, the search continues **unfiltered**, one
  warning is logged per cache period, and the request is retried after the period. A tracker outage
  never breaks searches or downloads.
- When the tracker has a feed token (`TRACKER_FEED_TOKEN`), set `MEDIA_TRACKER_TOKEN` to the same
  value. Without it, or with a different value, the tracker answers `401`; the provider treats that
  like any other tracker failure (the warning shows `HTTP 401` and searches stay unfiltered). With a
  token set, a redirect from the tracker is refused and counts as a failure as well. In the monorepo
  stack, one `TRACKER_FEED_TOKEN` in `stack/.env` configures the tracker and both providers.
- An empty `MEDIA_TRACKER_URL` is the default and changes nothing.

---

## 5. HTTP API

The provider implements the official contract (`/api/...`) and additionally exposes a few plain-JSON
convenience routes for `curl` and debugging. Only the `/api/...` routes are used by Karaoke Eternal.

### 5.1 Karaoke Eternal contract

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api` | Discovery: name, supported auth versions, supported types. Never authenticated. |
| `GET` | `/api/auth/v0` | Validate the bearer token → `204`. |
| `POST` | `/api/song/v0/search` | Body `{"query":"..."}` → `application/x-ndjson` stream of result arrays. |
| `POST` | `/api/song/v0/items/:itemId/fetch` | Body `{"timestamp":<number>,"meta":{...}}` → `202`. Progress arrives on the status stream. |
| `POST` | `/api/song/v0/items/:itemId/cancel` | → `202`. Canceled state arrives on the status stream. |
| `GET` | `/api/song/v0/status?since=<number>` | SSE stream: snapshot, then live `DownloadState` events. |

Authentication is `Authorization: Bearer <key>`; every endpoint except `GET /api` requires it when
`API_KEY`/`API_KEYS` is set. `401` responses carry `WWW-Authenticate: Bearer`. All error bodies are
`text/plain`, so clients should branch on the status code.

The **item id encodes the archive.org identifier and the file base name** (`v1.<base64url>.<base64url>`).
It is deterministic, URL-safe, and self-describing: a fetch still resolves after a provider restart,
without persisting a catalog. A fetch for an item that no longer exists in its collection returns `404`.

`search` output looks like this (one array per line, each line ≤ 64 KiB):

```json
[{"id":"v1.TW9kZXJuUm9ja1BvcEthcmFva2VDb2xsZWN0aW9uMTYzMA.MyBEb29ycyBEb3duIC0gS3J5cHRvbml0ZSBbSE0gS2FyYW9rZV0","title":"Kryptonite","artist":"3 Doors Down","source":"Archive.org","iconUrl":"https://archive.org/favicon.ico"}]
```

Status events look like this:

```
data: {"id":"v1....","status":"downloading","progress":0.42,"eta":31,"timestamp":1700000000,"title":"Kryptonite","artist":"3 Doors Down","source":"Archive.org","iconUrl":"..."}

data: {"id":"v1....","status":"complete","progress":1,"timestamp":1700000000,"title":"Kryptonite","artist":"3 Doors Down","source":"Archive.org","iconUrl":"...","path":"/mnt/karaoke/3 Doors Down - Kryptonite.mp3"}
```

`duration` is not included: archive.org's metadata does not report it before the file is downloaded.

### 5.2 Convenience API (not part of the contract)

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/search?q=...&limit=...` | JSON `{query, results}`. |
| `POST` | `/fetch` | Body `{"id":"<provider item id>","timestamp":<optional>}` → `202` + current state. |
| `POST` | `/fetch/cancel` | Body `{"id":"..."}` → `202` + current state. |
| `GET` | `/status?id=...` | JSON snapshot of all downloads (or one). `?stream=1` switches to SSE. |
| `GET` | `/health` | `{"status":"ok","provider":...,"collections":1,"songs":1633}` for Docker health checks. |
| `GET` | `/` | Plain-text endpoint list. |

### 5.3 Download state machine

```
             ┌──────────┐   worker free    ┌──────────────┐  verify + move  ┌────────────┐
 create ────▶│  queued  │─────────────────▶│ downloading  │────────────────▶│ processing │
             └────┬─────┘                  └──────┬───────┘                 └─────┬──────┘
                  │ cancel                        │ cancel / fail                 │ fsync + publish
                  ▼                               ▼                               ▼
             ┌──────────┐                   ┌──────────┐                  ┌──────────┐
             │ canceled │                   │ canceled │                  │   done   │
             └──────────┘                   └──────────┘                  └──────────┘
                  │                               │
                  └──────────────┬────────────────┘
                                 ▼
                            ┌────────┐
                            │ error  │
                            └────────┘
```

On the wire: `queued → pending`, `processing → downloading`, `done → complete`. Progress is
monotonic and reaches exactly `1` only for `complete`. After `complete` both files have been fsynced
and published under their final names, so the reported `.mp3` path is always readable by Karaoke
Eternal.

### 5.4 Where files go

- **Two files per download**: `Artist - Title.mp3` and `Artist - Title.cdg`, side by side, same base
  name. The `complete` event reports the `.mp3`.
- Karaoke decoration is stripped from the archive.org file name: `[HM Karaoke]`, `[Karaoke]`,
  `(Karaoke Version)`, `[HD]`, `(Official Video)`, … Meaningful parentheses such as `(Live)` or
  `(Remix)` are kept.
- An artist or title that itself contains `" - "` has it replaced with an en dash (`–`) in the file
  name, so Karaoke Eternal's default parser still sees exactly one delimiter.
- Collisions get ` (2)`, ` (3)`, … ` (50)`, then a timestamped base (`Artist - Title (<ms>)`). A base
  is used only when both its `.mp3` and `.cdg` names are free, so a lone `.mp3` or `.cdg` also counts
  as taken. An existing file is never replaced, moved or deleted (see [Downloading](#downloading)).
- Characters that are illegal on Windows (`<>:"/\|?*`) are stripped; each part is length-limited.
- The path is reported exactly as the provider sees it, which is why `MEDIA_ROOT` must be mounted at
  the **same path** in both containers (see the Compose file, both use `/mnt/karaoke`).

---

## 6. Search and download behaviour

### Building the index

For every `ARCHIVE_URLS` entry the provider calls
`https://archive.org/metadata/<identifier>`, which lists every file with its size and MD5. The
document is parsed into pairs:

- files are grouped by their path **without** the extension, case-insensitively;
- a group becomes a result only when it has both an `.mp3` and a `.cdg`;
- when a group somehow contains several candidates, the original upload wins over a derivative, then
  the larger file;
- PNG thumbnails, spectrograms, `.afpk` peaks, ZIPs, text listings and every other file are ignored.

The index is loaded at startup in the background and refreshed when it is older than
`CATALOG_TTL_MS`. If a refresh fails, the previous index keeps serving searches and the next attempt
is delayed by `CATALOG_RETRY_MS`.

### Matching

Queries are normalized (case, accents and punctuation are ignored) and split into tokens. A song
matches when **every** token appears in `artist title`, so `doors kryptonite` finds
`3 Doors Down - Kryptonite`. Results are ranked by exact title match, then title prefix/substring,
then artist match, with shorter titles winning ties. Results are deduplicated by artist + title
across collections.

A search can return zero results — that is a valid, empty NDJSON stream. If the configured
collections could not be indexed at all (for example archive.org is unreachable on a cold start),
the provider drops the connection instead of ending it cleanly, so Karaoke Eternal can tell the
stream is incomplete.

### Downloading

1. If `Artist - Title.mp3` and `Artist - Title.cdg` are already in the library with the exact byte
   sizes from the metadata, that pair is reused and reported `complete` immediately, without a
   transfer.
2. Both files download into a private job folder in `TMP_DIR` with resumable `Range` requests,
   per-attempt timeouts and up to `DOWNLOAD_RETRIES` extra attempts.
3. When archive.org publishes an MD5, the downloaded bytes are hashed and compared; a mismatch is
   retried from scratch.
4. Both files are fsynced, moved into `MEDIA_ROOT` under random hidden names,
   `.karaoke-archive-<uuid>.part` (when `TMP_DIR` is on another filesystem they are copied there with
   an exclusive create instead), and fsynced again. Neither Karaoke Eternal nor the media tracker
   treats a `.part` file as a song.
5. The pair is published under the first base whose `.mp3` and `.cdg` names are both free:
   `Artist - Title`, then ` (2)` … ` (50)`, then a timestamped base. Each file is published with a
   hard link, which fails instead of replacing an existing entry: the `.cdg` first, the `.mp3` last.
   If the `.mp3` name turns out to be taken, the `.cdg` is taken back and the next base is tried. On
   filesystems that cannot hard-link (some SMB/CIFS shares, FAT) the provider checks that a name is
   free and then renames, with these steps serialized inside the process.
6. `complete` is emitted with the `.mp3` path. A failure or cancellation takes back only the names
   that still refer to this job's files (the `.mp3` before the `.cdg`) and removes its staging files,
   so a failed download never leaves a half song behind and never deletes a file it did not create.

At startup the provider removes job folders in `TMP_DIR` and staging files in `MEDIA_ROOT` that are
older than one hour. Staging files are matched by their exact name pattern at the top level of
`MEDIA_ROOT` only; links are never followed and folders are never recursed into.

Known limits of this scheme:

- Without hard links, the check-then-rename fallback can still race with another process that
  creates the same name at the same moment.
- Any process that can write the media folder could swap a staged file before it is published. Give
  write access to the media folder only to services you trust.
- Two fetches of the same song that run at the same time (for example from two consumers) publish
  two pairs, the second as ` (2)`. Reuse (step 1) only checks the unsuffixed `Artist - Title` pair,
  so a song that had to be published as ` (2)` is downloaded again when another consumer fetches it,
  or when it is fetched after a restart.

---

## 7. Tests

```bash
npm test          # offline: unit, archive parsing, HTTP contract, downloader
npm run test:e2e  # online: real archive.org metadata + a real MP3+G download (~11 MB)
```

`npm test` needs no network and covers:

- **`test/unit.test.ts`** — archive.org URL/identifier parsing (including dot-segment attacks),
  metadata parsing into MP3+CDG pairs (orphans, nested paths, uppercase extensions, derivatives),
  filename cleaning and the `Artist - Title` round trip, item-id encoding, search tokenization and
  ranking, configuration parsing/validation, reuse of an existing complete pair, the download state
  machine and per-consumer isolation.
- **`test/api.test.ts`** — the HTTP contract with a fixture catalog and a fake downloader: discovery,
  NDJSON shape, internal fields kept off the wire, `400` validation, `202` fetch, SSE snapshot and
  `complete` with both files on disk, repeat fetch re-emission, `404`, cancellation, `401`, and the
  convenience API.
- **`test/downloader.test.ts`** — a local HTTP server exercises real transfers: both files land with
  the right sizes, progress is monotonic, transient `503`s are retried, a truncated response resumes
  with `Range`, a bad MD5 fails without publishing files, cancellation leaves the library untouched,
  and stale job directories are cleaned up. Publication runs with hard links, without them and with a
  different inode per link: ` (2)` next to a lone `.mp3` or `.cdg`, two concurrent downloads of one
  song, planted symlinks, and rollbacks that never remove a file another writer put in place.
- **`test/publish.test.ts`** — the staging and placement primitives: exclusive copy across
  filesystems, the serialized no-hard-link fallback, identity checks before anything is moved, taken
  back or discarded, and stale staging cleanup.
- **`test/tracker.test.ts`** — the media tracker client against a local HTTP server: normalization,
  filtering, caching, fallbacks and the feed token (a `401` leaves search unfiltered).

`npm run test:e2e` indexes the default collection, searches a known song, resolves its item id on a
brand-new catalog, downloads both files (verifying MD5), and finally drives a real fetch through the
HTTP API. It is skipped unless `E2E=1` or it is run through `npm run test:e2e`.

```bash
# run a single test file
node --import tsx --test test/unit.test.ts

# typecheck without emitting
npm run typecheck
```

---

## 8. Production deployment with Docker

The image is a multi-stage build: production dependencies (installed with `--ignore-scripts`) →
TypeScript build → slim runtime (`node:26-bookworm-slim` + `ca-certificates` + `tini`), running as
the unprivileged `node` user (UID 1000). `/app` is root-owned and read-only for that user. There is
no ffmpeg/yt-dlp because no media processing is involved.

```bash
cp .env.example .env      # optional: set API_KEY, ARCHIVE_URLS, PUID/PGID
mkdir -p media data
docker compose up -d --build
```

This starts:

| Service | Host port | Volumes |
| --- | --- | --- |
| `karaoke-eternal` (`radrootllc/karaoke-eternal`) | `8080` (`KARAOKE_PORT`) | `./data → /config`, `./media → /mnt/karaoke` |
| `provider` (this repo) | `127.0.0.1:3030` (`PROVIDER_BIND_ADDRESS`, `PROVIDER_PORT`) | `./media → /mnt/karaoke` |

Both folders are bind mounts into the project directory, so the stack keeps its state across
`docker compose down`, `up`, rebuilds and image updates:

| Folder | Holds |
| --- | --- |
| `./data` | Karaoke Eternal's SQLite database: admin/user accounts, preferences, media folders, provider entries and the library index. |
| `./media` | Downloaded MP3+G songs. The provider writes them here; Karaoke Eternal reads the same folder at `/mnt/karaoke`. |

To use an existing library instead of `./media`, change the **left** side of both `./media` volume
lines to the same absolute host path (e.g. `"D:/Karaoke:/mnt/karaoke"`) and leave `/mnt/karaoke` on
the right, so both containers keep seeing the same path.

**Port already in use?** Both host ports are configurable:

```bash
KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d
```

Verify the provider:

```bash
docker compose ps
docker compose logs -f provider

curl -s http://127.0.0.1:3030/api
# {"name":"Archive.org Karaoke","auth":{"versions":[0]},"types":{"song":{"versions":[0]}}}

curl -s http://127.0.0.1:3030/health
# {"status":"ok","provider":"Archive.org Karaoke","collections":1,"songs":1633}

# with API_KEY set
curl -s -H "Authorization: Bearer $API_KEY" http://127.0.0.1:3030/api/auth/v0 -o /dev/null -w '%{http_code}\n'
# 204
```

Notes:

- **File ownership.** The provider runs as `${PUID:-1000}:${PGID:-1000}`. If `./media` is owned by a
  different user you get `EACCES`; set `PUID`/`PGID` in `.env`, or `chown -R 1000:1000 media`. Any
  `PUID`/`PGID` works for the scratch folder: `/tmp/karaoke-provider` is sticky and world-writable
  like `/tmp`, and each job folder in it is private (mode 0700).
- **First search is slower.** The catalog is indexed in the background at startup; give a large
  collection a few seconds before the first search. `/health` shows the current song count.
- **Multiple collections.** Add them to `ARCHIVE_URLS` (comma or newline separated). Memory grows
  with the combined number of songs, not with the number of files.
- **Exposing the provider.** The Compose file publishes port 3030 on `127.0.0.1` only; Karaoke
  Eternal reaches the provider over the Compose network, so nothing else needs the host port. To use
  the provider from another machine, set `PROVIDER_BIND_ADDRESS=0.0.0.0` (or the address of one
  interface) **and** `API_KEY` in `.env`. Without a key, every client that can reach the port is one
  shared consumer that can start, watch and cancel downloads, and the provider logs a warning at
  startup. The API key travels in a header; over plain `http` it is visible to anyone on the network
  path.

### Releases, CI and distribution

| Workflow | Trigger | What it does |
| --- | --- | --- |
| [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | every push / PR | `npm ci`, typecheck, offline tests, `npm run build`, then builds the Docker image and smoke-tests `/health` and `/api`. |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml) | tag `v*` | builds `linux/amd64` + `linux/arm64`, pushes to **GHCR**, attaches SBOM + build provenance, and creates a GitHub Release with generated notes. |

Cut a release:

```bash
git tag -a v0.1.0 -m "v0.1.0"
git push origin v0.1.0
```

Resulting image tags: `ghcr.io/xkrchnav/karaoke-eternal-archive-provider:0.2.4`, `:0.2`, `:0`, `:latest` and `:sha-<commit>`.
`latest` is skipped for pre-release tags (anything with a `-`, e.g. `v0.2.0-rc1`).

**GHCR visibility:** the `v0.1.0` images are public. If a future package is private, open it under the
repository owner's **Packages** tab → *Package settings* → *Change visibility* → **Public**, otherwise
`docker pull` needs a `docker login`.

---

## 9. Karaoke Eternal integration

Prerequisite: Karaoke Eternal **v2.1.0 or newer** (the version that introduced providers).
The Compose setup already runs a compatible server on <http://localhost:8080> (`KARAOKE_PORT` if you
changed it).

### Step 1 — Create the admin account and add the media folder

1. Open <http://localhost:8080> and complete the first-run admin account creation.
2. Go to **Account → Preferences → Media Folders**, add `/mnt/karaoke` (the path *inside* the
   Karaoke Eternal container — not `./media`), and let the initial scan finish.

Both containers mount the same host folder at the same path, so a pair the provider writes to
`/mnt/karaoke/3 Doors Down - Kryptonite.mp3` and `.cdg` is exactly what Karaoke Eternal sees.

**This step is mandatory before the first download.** Search works without it, but a finished
download is then rejected and the provider entry in the queue turns red with:

```
Downloaded file path is not inside a configured library path:
/mnt/karaoke/Artist - Title.mp3
```

Karaoke Eternal only ingests `complete` events whose `path` lies inside a configured media folder.
The files were already written, so after adding the folder and rescanning the song appears in the
library — no re-download needed.

### Step 2 — Add the provider

1. Go to **Account → Preferences → Providers**.
2. Click **Add Provider**.
3. **Provider URL**: `http://provider:3030`
   - `provider` is the Compose service name and `3030` the port *inside* the container; Karaoke
     Eternal calls the provider from inside its own container, where `localhost`/`127.0.0.1` is that
     container itself — using it fails with `Provider is unreachable: fetch failed`;
   - `PROVIDER_PORT` only changes the host port, so this field stays `http://provider:3030` even when
     you run with `PROVIDER_PORT=3031`;
   - if the provider runs on your host instead of in Compose, use
     `http://host.docker.internal:3030` (Docker Desktop) or `http://172.17.0.1:3030` (Linux bridge);
   - the base URL must not contain a path or a trailing slash — Karaoke Eternal appends `/api` itself.
4. **API key**: paste the value of `API_KEY` from your `.env`. Leave empty only if the provider has no
   key configured (trusted network).
5. Click **Add Provider**. Karaoke Eternal calls `GET /api` and shows the provider as **Ready**.
6. Open the provider's **Songs** section, tick **Enabled**, and choose **Allow searches…**:
   - **Always** — every library search also asks this provider;
   - **When library searches have N or fewer results** — only when the local library is thin.

### Step 3 — Search and download

1. In the app, search for a song from the library page (e.g. `kryptonite`).
2. Results from this provider appear with the archive.org icon next to local ones.
3. Select one and queue it. Karaoke Eternal calls `fetch` and watches the status stream; the item
   appears in the queue immediately and becomes playable as soon as both files are in place.
4. On the `complete` event Karaoke Eternal scans the MP3, finds the `.cdg` sidecar, ingests the
   MP3+G song and queues it for the room, so it is playable without a full library rescan.

Verify end to end from inside the Karaoke Eternal container if something looks wrong:

```bash
docker compose exec karaoke-eternal wget -qO- http://provider:3030/api
```

### Step 4 — Confirm the file layout

```bash
ls -1 media/
# 3 Doors Down - Kryptonite.cdg
# 3 Doors Down - Kryptonite.mp3
```

If the provider reports `complete` but no song appears, compare the path in the status event with
the path Karaoke Eternal has configured — a mismatch means the two containers do not mount the same
folder at the same path.

---

## 10. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Provider is unreachable: fetch failed` when adding the provider | The URL is a *host* address. Karaoke Eternal fetches from inside its container, where `localhost`/`127.0.0.1` is the Karaoke Eternal container itself. | Use `http://provider:3030` — service name plus the container port. `PROVIDER_PORT` only changes the host port, so the field does not change. Confirm with `docker compose exec karaoke-eternal wget -qO- http://provider:3030/api`. |
| `Downloaded file path is not inside a configured library path` after a download | Karaoke Eternal has no media folder covering `/mnt/karaoke`, so it refuses to ingest the file. | Add `/mnt/karaoke` in **Account → Preferences → Media Folders**, then rescan. The files are already in `./media`; no re-download needed. |
| Every search returns no results | Collection URL typo, archive.org outage, or a cold index that has not finished loading. | Check the provider log for `archive collection indexed` / `refresh failed`; open the collection URL in a browser; raise `LOG_LEVEL=debug`; wait for the first index. |
| Search works but the song title looks odd (`Kryptonite [HM Karaoke]`) | The file name has decoration the cleaner does not know. | The cleaner handles karaoke/HD/official/lyrics tags and common brand brackets. Add or adjust the pattern in `src/util.ts` (`cleanSongText`), or fix the title with a Karaoke Eternal parser config in the media folder. |
| First search is slow, later ones are instant | The metadata document for the collection is large and is fetched once per `CATALOG_TTL_MS`. | Expected. Raise `CATALOG_TTL_MS` if the collection is static. |
| `archive.org responded HTTP 429/503` in the log | archive.org is throttling. | Lower `MAX_CONCURRENT_DOWNLOADS`, keep retries enabled, try again later. |
| `MD5 mismatch` in the log | The file changed on archive.org between metadata fetch and download, or the transfer was corrupted. | The provider retries from scratch. If it persists, reload the index (`CATALOG_TTL_MS`) and retry; archive.org may have replaced the file. |
| `Checksum`/`Download failed` after a long run | Network instability; partial transfers resume, but the job has a hard timeout. | Raise `DOWNLOAD_TIMEOUT_MS`; retry the song. |
| The song downloads but Karaoke Eternal shows no lyrics | The `.cdg` is missing or not next to the `.mp3`. | Check `ls media/` for both files with the same base name; the provider publishes the `.cdg` first and reports `complete` only when both exist. |
| A song appears twice in the library | The same title exists with different filenames (different collections/versions) and both were downloaded, or two fetches of the same song ran at the same time (for example from two consumers) and the second pair was published as ` (2)`. | Expected: each fetched pair is a separate library entry, and the provider never replaces an existing file. Search deduplicates within one provider search, not across past downloads. |
| Log says `media tracker unavailable; search results are not filtered` | `MEDIA_TRACKER_URL` points at a stopped/unreachable tracker, or `MEDIA_TRACKER_TIMEOUT_MS` is too low. | Start the `media-tracker` service (`docker compose up -d media-tracker`), or leave `MEDIA_TRACKER_URL` empty to disable filtering. Searches keep working meanwhile. |
| The `media tracker unavailable` warning shows `HTTP 401` | The tracker has a `TRACKER_FEED_TOKEN` and the provider sends no token or a different one. | Set `MEDIA_TRACKER_TOKEN` to the tracker's `TRACKER_FEED_TOKEN` and restart the provider. Searches keep working, unfiltered, meanwhile. |
| Songs you already have still appear in search | Tracker is disabled, its feed predates the download, or the artist/title in the tracker do not match. | Check `docker compose logs media-tracker`; the feed refreshes every `MEDIA_TRACKER_CACHE_TTL_MS`. The tracker's `/api/tracked/lookup` endpoint shows what it matched (send `Authorization: Bearer <TRACKER_FEED_TOKEN>` when the tracker has a feed token). |
| `404 Unknown item` on a fetch | The item is no longer in the collection, or the provider restarted with a different `ARCHIVE_URLS`. | Search again and pick the current result. |
| `401 Unauthorized` | `API_KEY` set in the provider but not (or wrongly) in Karaoke Eternal. | Re-enter the key in the provider's **Connection** section; keys cannot contain spaces. |
| `Bind for 0.0.0.0:8080 failed: port is already allocated` | Another container or program owns host port 8080 (or 3030). | `docker ps --filter publish=8080` to find it, `docker compose down` for old stacks, or run with `KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d`. |
| The provider cannot be reached from another machine | The Compose file publishes the provider on `127.0.0.1` only. Karaoke Eternal in the same Compose project does not need the host port. | Set `PROVIDER_BIND_ADDRESS=0.0.0.0` (or one interface's address) **and** `API_KEY` in `.env`, then `docker compose up -d`. |
| Hidden `.karaoke-archive-<uuid>.part` files in the media folder | Staging files of downloads that were interrupted (crash or kill) while being published. | Harmless: they are not media files. The provider removes them at its next start once they are older than one hour (log: `removed stale staging files`). |
| `EACCES: permission denied` writing into `/mnt/karaoke` | UID mismatch between the container and the host folder. | Set `PUID`/`PGID` in `.env` to the owner of `./media`, or `chown -R 1000:1000 media`. |
| Icons missing in the UI | `ICON_URL` is not reachable from the singer's browser. | Keep the default, or point `ICON_URL` at an `https` URL your browsers can load (the provider also serves `/public/icons/archive.svg`). |
| Accounts, preferences or the library are gone after a restart | `./data` (or the mounted media folder) was deleted, or the stack now runs from another directory and mounts a different `./data`. | Keep `./data` and the media folder: both are bind mounts that survive `down`, `up`, rebuilds and `down -v`. Restore them from backup if already deleted. |

Logs are JSON lines on stdout; `docker compose logs -f provider` shows the failing archive.org error
text verbatim, which is usually more specific than the message Karaoke Eternal displays.

---

## 11. Legal notice

This software is a technical tool. **You are responsible for what you download.**

- archive.org hosts user-uploaded content. Many karaoke items are commercial recordings whose
  copyright belongs to someone else; only download content you own or are otherwise allowed to
  download.
- Downloading copyrighted material without permission may violate copyright law in your country.
- The provider only talks to archive.org and does not bypass access controls or logins. Do not use it
  to redistribute content.
- The authors provide this software "as is", without warranty, and do not endorse or encourage any
  particular use of it.

The project is not affiliated with, endorsed by, or sponsored by Karaoke Eternal, RadRoot LLC, the
Internet Archive or their contributors.

---

## 12. License

[MIT](./LICENSE)
