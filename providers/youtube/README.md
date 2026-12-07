# Karaoke Eternal YouTube Provider

[![CI](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml)

A self-hosted [Karaoke Eternal](https://www.karaoke-eternal.com/) **song provider** that searches
YouTube with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and downloads the matching video into your
karaoke library as an MP4.

It implements the official **Karaoke Eternal Song Provider API** (`auth` v0, `song` v0), the same
contract as [bhj/reference-provider-song](https://github.com/bhj/reference-provider-song), so it plugs
into the Karaoke Eternal admin UI like any other provider. It is a candidate for the
[bhj/KaraokeEternal-Providers](https://github.com/bhj/KaraokeEternal-Providers) list. This provider
is an independent implementation; it is not affiliated with Karaoke Eternal, YouTube or yt-dlp.

> This provider is part of the [karaoke-eternal-providers](https://github.com/xkrchnav/karaoke-eternal-providers) monorepo. Use the
> [stack](https://github.com/xkrchnav/karaoke-eternal-providers/tree/main/stack) to run it together with Karaoke Eternal and the archive.org provider.

> **In a hurry?** [QUICKSTART.md](./QUICKSTART.md) is the five-step Docker path — no Node, no yt-dlp,
> no ffmpeg on your machine.

---

## Table of contents

1. [Overview](#1-overview)
2. [Requirements](#2-requirements)
3. [Local development](#3-local-development)
4. [Configuration](#4-configuration)
5. [HTTP API](#5-http-api)
6. [Tests](#6-tests)
7. [Production deployment with Docker](#7-production-deployment-with-docker)
8. [Karaoke Eternal integration](#8-karaoke-eternal-integration)
9. [Troubleshooting](#9-troubleshooting)
10. [Legal notice](#10-legal-notice)
11. [License](#11-license)

---

## 1. Overview

The provider is a small Node.js HTTP server. Karaoke Eternal calls it when a singer searches for a
song that is not in the local library:

```
Karaoke Eternal ──POST /api/song/v0/search──▶ provider ──▶ yt-dlp ──▶ YouTube
       ▲                                          │
       └──── GET /api/song/v0/status (SSE) ◀──────┘
                (pending → downloading → complete)
```

When a download finishes, the file is written **inside a folder Karaoke Eternal has configured as a
media folder** and reported as an absolute path. Karaoke Eternal then ingests it into the library, so
the song can be queued like any local MP4.

What it does:

- **Search** — `yt-dlp "ytsearchN:<query>"`, streamed back as NDJSON, one line per result batch.
- **Fetch** — downloads the best H.264/AAC MP4 (up to `MAX_HEIGHT`), merges video + audio with
  `ffmpeg`, remuxes non-MP4 containers, publishes the result under a free file name without ever
  replacing an existing library file, and only then reports `complete`.
- **Status** — a per-consumer SSE stream with a state machine
  `queued → downloading → processing → done / error / canceled` (`queued` is `pending` and
  `processing` is still `downloading` on the wire, as the contract requires).
- **Cancel** — kills the yt-dlp/ffmpeg process tree.
- **Auth** — optional bearer token; downloads are scoped per token (one consumer cannot see or
  cancel another's downloads).

### Deliberate limits

| Limit | Why |
| --- | --- |
| **No account cookies by default** | The provider is anonymous. It never logs into YouTube. `YTDLP_COOKIES_FILE` exists only for people who explicitly want to reuse a cookies file; it is off by default. |
| **No guarantee against bot checks** | YouTube may still answer "Sign in to confirm you're not a bot". The provider retries with alternate player clients, and supports a PO token provider (see [Troubleshooting](#9-troubleshooting)) — this is best effort, not a promise. |
| **In-memory state** | Download state lives in the process. A restart forgets in-flight downloads; Karaoke Eternal re-fetches them on its next reconnect, and files already written stay on disk. |
| **Metadata comes from YouTube** | Titles are cleaned of marketing decoration ("(Official Video)", "[HD]", …), but artist names are whatever yt-dlp reports (usually the channel). Do not expect a perfect music database. |
| **One file per video** | The same song uploaded twice yields two library entries (`Song.mp4`, `Song (2).mp4`). |
| **Never replaces a library file** | A finished download is only published under a free name. A video that is already in the library and is fetched again by another consumer (another API key), or after a restart, is therefore saved a second time as `Song (2).mp4`. See [Where files go](#54-where-files-go) for the remaining limits. |
| **No transcoding by default** | Videos are chosen as H.264/AAC MP4 so browsers can play them directly. Only non-MP4 output is remuxed, and transcoded only if remuxing fails. |

---

## 2. Requirements

- **Node.js 26 LTS or newer** (the code uses ESM, `node:test` and the global `fetch`).
- **yt-dlp** on `PATH` (or `YTDLP_PATH`), recent enough for the current YouTube changes:
  - macOS/Linux: `pipx install yt-dlp` or `pip install -U yt-dlp`
  - Windows: `winget install yt-dlp.yt-dlp` or download `yt-dlp.exe`
- **ffmpeg** on `PATH` (or `FFMPEG_PATH`) — required to merge video and audio streams.
- Optional: **Docker + Docker Compose** for the all-in-one deployment.
- Optional: an HTTP/SOCKS **proxy** (`YTDLP_PROXY`) if YouTube throttles or blocks your IP.

Check the tooling:

```bash
node --version     # v26.x or newer
yt-dlp --version
ffmpeg -version
```

---

## 3. Local development

```bash
git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
cd karaoke-eternal-providers/providers/youtube
npm install
```

Start the dev server (TypeScript executed by `tsx`, restarts on change):

```bash
# bash / zsh
MEDIA_ROOT=./media API_KEY=dev-secret npm run dev

# PowerShell
$env:MEDIA_ROOT = ".\media"; $env:API_KEY = "dev-secret"; npm run dev
```

The server prints its configuration and whether yt-dlp/ffmpeg were found:

```json
{"time":"...","level":"info","message":"provider listening","url":"http://0.0.0.0:3030","mediaRoot":"/app/media","authenticated":true}
```

Try it:

```bash
# discovery (no auth)
curl -s http://127.0.0.1:3030/api

# search
curl -s -X POST http://127.0.0.1:3030/api/song/v0/search \
  -H 'Authorization: Bearer dev-secret' -H 'Content-Type: application/json' \
  -d '{"query":"bohemian rhapsody karaoke"}'

# watch progress (SSE) — leave it running and fetch in another terminal
curl -N http://127.0.0.1:3030/api/song/v0/status \
  -H 'Authorization: Bearer dev-secret'

# fetch a result id from the search output
curl -s -X POST http://127.0.0.1:3030/api/song/v0/items/dQw4w9WgXcQ/fetch \
  -H 'Authorization: Bearer dev-secret' -H 'Content-Type: application/json' \
  -d '{"timestamp":1700000000}'
```

The simplest end-to-end check, without the SSE stream:

```bash
curl -s "http://127.0.0.1:3030/search?q=bohemian+rhapsody" -H 'Authorization: Bearer dev-secret'
curl -s -X POST http://127.0.0.1:3030/fetch \
  -H 'Authorization: Bearer dev-secret' -H 'Content-Type: application/json' \
  -d '{"id":"dQw4w9WgXcQ"}'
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
| `API_KEY` | *(none)* | Bearer token clients must send. Without it (and without `API_KEYS`), **every request is accepted as one anonymous consumer** that can start, watch and cancel downloads, and the provider logs a warning at startup. Set it whenever anything other than the Karaoke Eternal server on the same host can reach the port. |
| `API_KEYS` | *(none)* | Comma-separated alternative to `API_KEY`, for several consumers with separate download state. Both variables are merged and de-duplicated. Keys must not contain whitespace. |
| `MEDIA_ROOT` | `./media` | Folder Karaoke Eternal has configured as a media folder. Downloads are written here and reported with this absolute path. |
| `TMP_DIR` | `<os tmp>/karaoke-eternal-youtube-provider` | Scratch space. Each download gets a private job folder (`job-*`) for yt-dlp's output, fragments and merges. The finished file is staged inside `MEDIA_ROOT` before it is published, so `TMP_DIR` may be on any filesystem (on the same one as `MEDIA_ROOT` the staging step is a rename instead of a copy). Keep it outside `MEDIA_ROOT`. |
| `YTDLP_PATH` | `yt-dlp` | yt-dlp executable. |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg executable (also passed to yt-dlp as `--ffmpeg-location`). |
| `YTDLP_PROXY` | *(none)* | Proxy passed to yt-dlp, e.g. `http://user:pass@host:8080` or `socks5://host:1080`. |
| `YTDLP_COOKIES_FILE` | *(none)* | Opt-in Netscape cookies file. Only for content you are allowed to access; **not recommended**, it breaks the anonymity model. |
| `YTDLP_PO_TOKEN_PROVIDER_URL` | *(none)* | Base URL of a [bgutil PO token provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider), e.g. `http://pot-provider:4416`. Passed as `--extractor-args "youtubepot-bgutilhttp:base_url=…"`. |
| `YTDLP_EXTRACTOR_ARGS` | *(none)* | Extra `--extractor-args` values, separated by `;`. Example: `youtube:player_client=tv`. |
| `SEARCH_SUFFIX` | `karaoke` | Appended to search queries unless the query already contains it. Set to an empty string to search exactly what the user typed. |
| `SEARCH_LIMIT` | `15` | Results per search (1–50). |
| `MAX_HEIGHT` | `1080` | Maximum video height. `0` means no limit. |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Parallel downloads; the rest stay `pending`. |
| `DOWNLOAD_TIMEOUT_MS` | `1200000` (20 min) | Hard limit per download. |
| `SEARCH_TIMEOUT_MS` | `30000` | Hard limit per search. |
| `MEDIA_TRACKER_URL` | *(none)* | Base URL of the optional [media tracker](../../services/media-tracker-service/README.md), e.g. `http://media-tracker:4300`. When set, search results the tracker already has on disk are hidden. Empty disables the feature. |
| `MEDIA_TRACKER_TOKEN` | *(none)* | Sent as `Authorization: Bearer <token>` when the provider reads the tracker's feed (`/api/tracked/original-names`); must equal the tracker's `TRACKER_FEED_TOKEN`. While it is set, the provider does not follow HTTP redirects from the tracker, so the token never reaches another host. Must not contain whitespace. |
| `MEDIA_TRACKER_TIMEOUT_MS` | `1500` | Hard timeout for one tracker request; a slow tracker never delays a search longer than this. |
| `MEDIA_TRACKER_CACHE_TTL_MS` | `60000` | How long the tracked-songs feed is cached. A failed refresh is retried (and logged) at most once per period. |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info` or `debug` (JSON lines). |
| `ICON_URL` | YouTube favicon | Absolute URL of the icon shown next to results in Karaoke Eternal's UI. It is loaded by the **browser**, not by the server, so it must be publicly reachable. |
| `PROVIDER_NAME` | `YouTube Karaoke` | Name shown in `GET /api` and in the Karaoke Eternal provider list. |

`.env.example` contains a ready-to-copy template for Compose.

### Media tracker integration (optional)

The [media tracker](../../services/media-tracker-service/README.md) keeps a fingerprint-based index of
the karaoke files already in the library. When `MEDIA_TRACKER_URL` is set, the provider fetches
`GET {MEDIA_TRACKER_URL}/api/tracked/original-names` and hides search results whose normalized
artist/title or saved filename (`Artist - Title.mp4`) matches a tracked unit. That keeps songs you
already downloaded out of the search list and avoids downloading the same karaoke video twice.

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

The **item id is the YouTube video id** (11 characters). It is stable, so Karaoke Eternal can cache a
completed fetch and avoid downloading the same video twice. A bare video id that was never searched
is still fetchable: the provider probes its metadata first and returns `404` if the video does not
exist or is a live stream.

`search` output looks like this (one array per line, each line ≤ 64 KiB):

```json
[{"id":"dQw4w9WgXcQ","title":"Never Gonna Give You Up","artist":"Rick Astley","source":"YouTube","iconUrl":"https://www.youtube.com/favicon.ico","duration":213}]
```

Status events look like this:

```
data: {"id":"dQw4w9WgXcQ","status":"downloading","progress":0.42,"eta":31,"timestamp":1700000000,"title":"Never Gonna Give You Up","artist":"Rick Astley","source":"YouTube","iconUrl":"..."}

data: {"id":"dQw4w9WgXcQ","status":"complete","progress":1,"timestamp":1700000000,"title":"...","artist":"...","source":"YouTube","iconUrl":"...","path":"/mnt/karaoke/Rick Astley - Never Gonna Give You Up.mp4"}
```

### 5.2 Convenience API (not part of the contract)

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/search?q=...&limit=...` | JSON `{query, results}`. |
| `POST` | `/fetch` | Body `{"id":"<video id or URL>", "filename":"<optional>"}` → `202` + current state. `filename` is a plain file name inside `MEDIA_ROOT` (see [Where files go](#54-where-files-go)); `destinationPath` is no longer accepted (`400`). |
| `POST` | `/fetch/cancel` | Body `{"id":"..."}` → `202` + current state. |
| `GET` | `/status?id=...` | JSON snapshot of all downloads (or one). `?stream=1` switches to SSE. |
| `GET` | `/health` | `{"status":"ok"}` for Docker health checks. |
| `GET` | `/` | Plain-text endpoint list. |

### 5.3 Download state machine

```
             ┌──────────┐   worker free    ┌──────────────┐  merge/remux  ┌────────────┐
 create ────▶│  queued  │─────────────────▶│ downloading  │──────────────▶│ processing │
             └────┬─────┘                  └──────┬───────┘               └─────┬──────┘
                  │ cancel                        │ cancel / fail               │ fsync + publish
                  ▼                               ▼                             ▼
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
monotonic and reaches exactly `1` only for `complete`. After `complete` the file has been fsynced and
published under its final name (see [Where files go](#54-where-files-go)), so the reported `path` is
always readable by Karaoke Eternal.

### 5.4 Where files go

- Name: `Artist - Title.mp4`, the format Karaoke Eternal's default metadata parser expects.
- Collisions get ` (2)`, ` (3)`, … ` (50)`, then a timestamped name (`Artist - Title (<ms>).mp4`).
  An existing file, folder or symlink is never replaced, moved or followed.
- Characters that are illegal on Windows (`<>:"/\|?*`) are stripped; names are length-limited.
- The convenience `POST /fetch` can choose the name with `filename`: a single file name (no `/` or
  `\`, not `.` or `..`) that ends in `.mp4` or has no extension, in which case `.mp4` is added. Any
  other extension, such as `.mkv`, is rejected; a dot followed only by digits (`Song 2.0`) is part of
  the name. The name is sanitised like a generated one (at most 180 characters before `.mp4`) and
  collisions get ` (2)`, … as above. Invalid names, and any request that still sends
  `destinationPath`, get `400`.
- The path is reported exactly as the provider sees it, which is why `MEDIA_ROOT` must be mounted at
  the **same path** in both containers (see the Compose file, both use `/mnt/karaoke`).

How a finished download reaches the library:

1. yt-dlp and ffmpeg work only inside a private job folder in `TMP_DIR` (`job-*/out` for yt-dlp's
   output, `job-*/work` for its temporary files). The provider takes the result from that output
   folder only, never from `MEDIA_ROOT`.
2. The file is moved into `MEDIA_ROOT` under a random hidden name, `.karaoke-youtube-<uuid>.part`
   (when `TMP_DIR` is on another filesystem it is copied there with an exclusive create instead), and
   fsynced. Neither Karaoke Eternal nor the media tracker treats a `.part` file as a song.
3. It is published under the final name with a hard link, which fails instead of replacing an
   existing entry, and the staging name is removed. On filesystems that cannot hard-link (some
   SMB/CIFS shares, FAT) the provider checks that the name is free and then renames, with these steps
   serialized inside the process.
4. A crash can leave a staging file behind. At startup the provider removes staging files older than
   one hour: only names that match the staging pattern exactly, only at the top level of
   `MEDIA_ROOT`, never following links or recursing into folders.

Known limits of this scheme:

- Without hard links, the check-then-rename fallback can still race with another process that
  creates the same name at the same moment.
- Any process that can write the media folder could swap a staged file before it is published. Give
  write access to the media folder only to services you trust.
- A second consumer fetching the same video gets a second file, `Artist - Title (2).mp4`.

---

## 6. Tests

```bash
npm test          # offline: unit + HTTP contract tests
npm run test:e2e  # online: real yt-dlp, real YouTube, real download
```

`npm test` needs no network and covers:

- **`test/unit.test.ts`** — video-id extraction (watch/`youtu.be`/shorts/embed URLs, rejected hostile
  input), filename sanitising and the `Artist - Title` format, validation of a client-chosen
  `filename`, title/artist cleanup, `MEDIA_ROOT` path confinement, configuration parsing and
  validation, yt-dlp progress-line parsing, bot-challenge detection, the download state machine
  (legal/illegal transitions, monotonic progress, terminal immutability) and per-consumer isolation
  of the download store.
- **`test/api.test.ts`** — the HTTP contract with a fake downloader: discovery, NDJSON search shape,
  `400` validation, `202` fetch, SSE snapshot and `complete` event with a real file on disk, repeat
  fetch re-emission, `404` for unknown items, cancellation, `401`/`WWW-Authenticate`, and the
  convenience API, including `filename` and the `400` for `destinationPath`.
- **`test/publish.test.ts`** — publication into a temporary media folder: free names and ` (2)`
  collisions, concurrent jobs with the same name, the no-hard-link fallback, staging across
  filesystems, planted symlinks (never followed or replaced), stale staging cleanup, and job output
  lookup that ignores anything outside the job's output folder.
- **`test/tracker.test.ts`** — the media tracker client against a local HTTP server: normalization,
  filtering, caching, fallbacks and the feed token (a `401` leaves search unfiltered).

`npm run test:e2e` exercises the real thing and verifies exactly what the brief of most forks cares
about: `/search` returns at least one result for a known query, and `/fetch` produces a non-empty MP4
in `MEDIA_ROOT`. It is skipped automatically when `yt-dlp`/`ffmpeg` are missing, and fails loudly if
YouTube answers with a bot check — that is a real environmental problem, not a test bug.

```bash
# run a single test file
node --import tsx --test test/unit.test.ts

# typecheck without emitting
npm run typecheck
```

---

## 7. Production deployment with Docker

The image is a multi-stage build: production dependencies (installed with `--ignore-scripts`) →
TypeScript build → yt-dlp virtualenv → slim runtime (`ffmpeg`, `python3`), running as the
unprivileged `node` user (UID 1000) under `tini`. yt-dlp and the bgutil PO token plugin are pinned
with SHA-256 hashes in [`requirements.txt`](./requirements.txt) and installed with
`pip install --require-hashes --only-binary=:all:` into a virtualenv at `/opt/yt-dlp` in their own
build stage; only that virtualenv is copied into the runtime image, so pip is not shipped. `/app` is
root-owned and read-only for the runtime user.

```bash
cp .env.example .env      # optional: set API_KEY, PUID/PGID, proxy
mkdir -p media data
docker compose up -d --build
```

### Using a published image instead of building

Every tagged release publishes a multi-arch image (`linux/amd64`, `linux/arm64`) to GHCR, so end
users do not need the source tree at all:

```bash
PROVIDER_IMAGE=ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:latest docker compose pull provider
PROVIDER_IMAGE=ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:latest docker compose up -d
```

`docker compose pull` is required: with a `build:` section present, `docker compose up` would otherwise
build locally. Both `docker compose` and `podman compose` understand this file.

This starts:

| Service | Host port | Volumes |
| --- | --- | --- |
| `karaoke-eternal` (`radrootllc/karaoke-eternal`) | `8080` (`KARAOKE_PORT`) | `./data → /config`, `./media → /mnt/karaoke` |
| `provider` (this repo) | `127.0.0.1:3030` (`PROVIDER_BIND_ADDRESS`, `PROVIDER_PORT`) | `./media → /mnt/karaoke` |

Both folders are **bind mounts into the project directory**, so the stack keeps its state across
`docker compose down`, `up`, rebuilds and image updates:

| Folder | Holds |
| --- | --- |
| `./data` | Karaoke Eternal's SQLite database: admin/user accounts, preferences, media folders, provider entries and the library index. |
| `./media` | Downloaded songs. The provider writes them here; Karaoke Eternal reads the same folder at `/mnt/karaoke`. |

`docker compose down -v` removes named volumes, not these bind mounts — only deleting the folders
loses state. Backup = copy `data/` and your media folder. To use an existing library instead of
`./media`, change the **left** side of both `./media` volume lines to the same absolute host path
(e.g. `"D:/Karaoke:/mnt/karaoke"`) and leave `/mnt/karaoke` on the right, so both containers keep
seeing the same path.

**Port already in use?** Both host ports are configurable — nothing else needs to change:

```bash
KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d
# or put KARAOKE_PORT=8081 / PROVIDER_PORT=3031 in .env
```

`docker compose down` stops the stack this file started. The error
`Bind for 0.0.0.0:8080 failed: port is already allocated` means another container or program owns
the port: find it with `docker ps --filter publish=8080` (or `netstat -ano | findstr :8080` on
Windows), stop it, or move Karaoke Eternal to another port as shown above.

Verify the provider:

```bash
docker compose ps
docker compose logs -f provider

curl -s http://127.0.0.1:3030/api
# {"name":"YouTube Karaoke","auth":{"versions":[0]},"types":{"song":{"versions":[0]}}}

curl -s http://127.0.0.1:3030/health
# {"status":"ok","provider":"YouTube Karaoke"}

# with API_KEY set
curl -s -H "Authorization: Bearer $API_KEY" http://127.0.0.1:3030/api/auth/v0 -o /dev/null -w '%{http_code}\n'
# 204
```

Useful commands:

```bash
docker compose logs -f provider        # follow provider logs
docker compose restart provider        # restart (in-flight downloads are lost)
docker compose down                    # stop everything
docker compose exec provider yt-dlp --version   # check the bundled yt-dlp
```

Notes:

- **File ownership.** The provider runs as `${PUID:-1000}:${PGID:-1000}`. If `./media` is owned by a
  different user you get `EACCES`; set `PUID`/`PGID` in `.env`, or `chown -R 1000:1000 media`. Any
  `PUID`/`PGID` works for the scratch folder: `/tmp/karaoke-provider` is sticky and world-writable
  like `/tmp`, and each job folder in it is private (mode 0700).
- **Updating yt-dlp.** yt-dlp is pinned in `requirements.txt`, so a rebuild, even with `--no-cache`,
  reinstalls the same version. Dependabot proposes new versions weekly. When YouTube breaks downloads
  before that, bump the `yt-dlp==` version and both `--hash=sha256:` values (from
  <https://pypi.org/project/yt-dlp/#files>), then
  `docker compose build provider && docker compose up -d provider`. A published image contains the
  version that was pinned when it was released.
- **Slimmer image.** The runtime skips the files of Mesa's OpenGL drivers, LLVM, Z3 and Intel's Quick
  Sync (QSV) runtime that the `ffmpeg` package pulls in but never links (~185 MB), so OpenGL and QSV
  hardware acceleration are not available; the provider never used them. CI runs yt-dlp and the
  provider's ffmpeg conversions inside the image to catch a missing library. The `linux/amd64` image
  is about 215 MiB compressed (previously about 287 MiB).
- **PO token sidecar.** `docker compose --profile pot up -d` starts
  `brainicism/bgutil-ytdlp-pot-provider`; then set `YTDLP_PO_TOKEN_PROVIDER_URL=http://pot-provider:4416`
  in `.env` and restart the provider.
- **Exposing the provider.** The Compose file publishes port 3030 (and the PO token sidecar's
  `POT_PROVIDER_PORT`) on `127.0.0.1` only; Karaoke Eternal reaches the provider over the Compose
  network, so nothing else needs the host port. To use the provider from another machine, set
  `PROVIDER_BIND_ADDRESS=0.0.0.0` (or the address of one interface; it applies to the PO token
  sidecar too) **and** `API_KEY` in `.env`. Without a key, every client that can reach the port is
  one shared consumer that can start, watch and cancel downloads, and the provider logs a warning at
  startup. The API key travels in a header; over plain `http` it is visible to anyone on the network
  path.

### Releases, CI and distribution

The repository is set up so a tag is the only manual step:

| Workflow | Trigger | What it does |
| --- | --- | --- |
| [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | every push / PR | `npm ci`, typecheck, offline tests, `npm run build`, then builds the Docker image, smoke-tests `/health` and `/api`, and, inside the image as the runtime user, runs yt-dlp, imports the PO token plugin and runs the provider's ffmpeg conversions. |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml) | tag `v*` | builds `linux/amd64` + `linux/arm64`, pushes to **GHCR**, attaches SBOM + build provenance, and creates a GitHub Release with generated notes. |

Cut a release:

```bash
git tag -a v0.1.0 -m "v0.1.0"
git push origin v0.1.0
```

Resulting image tags: `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:0.2.4`, `:0.2`, `:0`, `:latest` and `:sha-<commit>`.
`latest` is skipped for pre-release tags (anything with a `-`, e.g. `v0.2.0-rc1`).

**GHCR visibility:** the `v0.1.0` images are public. If a future package is private, open it under the
repository owner's **Packages** tab → *Package settings* → *Change visibility* → **Public**, otherwise
`docker pull` needs a `docker login`. (You can also set `packages: write` + a PAT to push, but
`GITHUB_TOKEN` is enough here.)

Verify a published image without pulling:

```bash
docker buildx imagetools inspect ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:latest
podman pull ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:latest          # podman works the same way
```

Optional extras that fall out of this setup for free: **Dependabot** (`.github/dependabot.yml`) keeps
npm, the yt-dlp pins in `requirements.txt`, Actions and the Docker base image current; GitHub
*Releases* give users a changelog; *Provenance* lets
`docker buildx imagetools inspect --format '{{json .Provenance}}'` prove which commit built the
image. To also mirror to Docker Hub, add a second login step with `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN`
secrets and a second image name in `docker/metadata-action`.

**Repository checklist for a public release:** add a description + topics (`karaoke`, `karaoke-eternal`,
`yt-dlp`, `docker`), enable Discussions if you want support threads, make the GHCR package public, and
open a PR against [bhj/KaraokeEternal-Providers](https://github.com/bhj/KaraokeEternal-Providers) so the
provider is listed in the ecosystem.

---

## 8. Karaoke Eternal integration

Prerequisite: Karaoke Eternal **v2.1.0 or newer** (the version that introduced providers).
The Compose setup already runs a compatible server on <http://localhost:8080> (`KARAOKE_PORT` if you
changed it).

### Step 1 — Create the admin account and add the media folder

1. Open <http://localhost:8080> and complete the first-run admin account creation.
2. Go to **Account → Preferences → Media Folders**, add `/mnt/karaoke` (the path *inside* the
   Karaoke Eternal container — not `./media`), and let the initial scan finish.

Both containers mount the same host folder at the same path, so a file the provider writes to
`/mnt/karaoke/Rick Astley - Never Gonna Give You Up.mp4` is exactly what Karaoke Eternal sees.

**This step is mandatory before the first download.** Search works without it, but a finished
download is then rejected and the provider entry in the queue turns red with:

```
Downloaded file path is not inside a configured library path:
/mnt/karaoke/Artist - Title.mp4
```

Karaoke Eternal only ingests `complete` events whose `path` lies inside a configured media folder.
The MP4 itself was already written, so after adding the folder and rescanning it appears in the
library — no re-download needed. Each library is added as its own root folder; Karaoke Eternal
rejects a folder that contains, or is contained by, one that is already configured.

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
   key configured (trusted network). Use a key issued for this one server: providers scope downloads
   by key, so servers sharing a key share (and can cancel) each other's downloads.
5. Click **Add Provider**. Karaoke Eternal calls `GET /api` and shows the provider as **Ready**.
6. Open the provider's **Songs** section, tick **Enabled**, and choose **Allow searches…**:
   - **Always** — every library search also asks this provider;
   - **When library searches have N or fewer results** — only when the local library is thin.

### Step 3 — Search and download

1. In the app, search for a song from the library page (e.g. `bohemian rhapsody`).
2. Results from this provider appear with the YouTube icon next to local ones.
3. Select one and queue it. Karaoke Eternal calls `fetch` and watches the status stream; the item
   appears in the queue immediately and becomes playable as soon as the download completes.
4. The finished file is written into the media folder; on the `complete` event Karaoke Eternal
   ingests it (probes the file and adds it to the library) and queues it for the room, so it is
   playable without waiting for a full library rescan.

Verify end to end from inside the Karaoke Eternal container if something looks wrong:

```bash
docker compose exec karaoke-eternal wget -qO- http://provider:3030/api
```

### Step 4 — Confirm the file layout

```bash
ls -1 media/
# Rick Astley - Never Gonna Give You Up.mp4
```

If the provider reports `complete` but no file appears, compare the path in the status event with the
path Karaoke Eternal has configured — a mismatch means the two containers do not mount the same
folder at the same path.

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Provider is unreachable: fetch failed` when adding the provider | The URL is a *host* address. Karaoke Eternal fetches from inside its container, where `localhost`/`127.0.0.1` is the Karaoke Eternal container itself. | Use `http://provider:3030` — service name plus the container port. `PROVIDER_PORT` only changes the host port, so the field does not change. Confirm with `docker compose exec karaoke-eternal wget -qO- http://provider:3030/api`; `docker compose logs karaoke-eternal \| grep "probing provider"` shows the URL the UI actually submitted. |
| `Downloaded file path is not inside a configured library path` after a download | Karaoke Eternal has no media folder covering `/mnt/karaoke`, so it refuses to ingest the file. Search works without it. | Add `/mnt/karaoke` in **Account → Preferences → Media Folders**, then rescan. The MP4 is already in `./media`; no re-download needed. |
| Accounts, preferences or the library are gone after a restart | `./data` (or the mounted media folder) was deleted, or the stack now runs from another directory and mounts a different `./data`. | Keep `./data` and the media folder: both are bind mounts that survive `down`, `up`, rebuilds and `down -v`. Restore them from backup if already deleted. |
| `YouTube requested a sign-in to prove this client is not a bot` | YouTube's bot check hit your IP/player client. | Start the PO token sidecar (`docker compose --profile pot up -d`), set `YTDLP_PO_TOKEN_PROVIDER_URL=http://pot-provider:4416`, restart the provider. Still failing? Set `YTDLP_PROXY`, or update yt-dlp. This provider will **not** ask you for YouTube account cookies. |
| `HTTP Error 403: Forbidden` on a specific video | yt-dlp is older than YouTube's current player changes, or the video is region/age restricted. | Update yt-dlp (bump the pin in `requirements.txt` and rebuild, see *Updating yt-dlp* in [section 7](#7-production-deployment-with-docker)), try another search result, or use a proxy in the right region. |
| `Requested format is not available` | Format selector too strict for that video. | Lower `MAX_HEIGHT` (e.g. `720`) or set it to `0`; update yt-dlp. |
| `ffmpeg is required to merge the video and audio streams` | ffmpeg missing from `PATH` inside the container/host. | Install ffmpeg, or point `FFMPEG_PATH` at the binary. Inside Docker it is bundled — check `docker compose exec provider ffmpeg -version`. |
| Downloads work, but the song never shows in the library | Filename not `Artist - Title`, unsupported codec, or the scanner did not run. | Check the file name in `media/`; run a rescan (`KES_SCAN=all` for the Karaoke Eternal container); make sure the file is an MP4 H.264/AAC. |
| Provider shows an error/`Unsupported` in Karaoke Eternal | URL unreachable from the Karaoke Eternal container, or wrong base URL. | `docker compose exec karaoke-eternal wget -qO- http://provider:3030/api`. Use the service name, no path, no trailing `/api`. |
| `401 Unauthorized` | `API_KEY` set in the provider but not (or wrongly) in Karaoke Eternal. | Re-enter the key in the provider's **Connection** section; keys cannot contain spaces. |
| `Bind for 0.0.0.0:8080 failed: port is already allocated` | Another container or program owns host port 8080 (or 3030). | `docker ps --filter publish=8080` to find it, `docker compose down` for old stacks, or run with `KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d`. |
| The provider cannot be reached from another machine | The Compose file publishes the provider on `127.0.0.1` only. Karaoke Eternal in the same Compose project does not need the host port. | Set `PROVIDER_BIND_ADDRESS=0.0.0.0` (or one interface's address) **and** `API_KEY` in `.env`, then `docker compose up -d`. |
| `EACCES: permission denied` writing into `/mnt/karaoke` | UID mismatch between the container and the host folder. | Set `PUID`/`PGID` in `.env` to the owner of `./media`, or `chown -R 1000:1000 media`. |
| Status event `error` with `timed out` | Video too long/big for `DOWNLOAD_TIMEOUT_MS`. | Raise `DOWNLOAD_TIMEOUT_MS`; lower `MAX_HEIGHT`. |
| Icons missing in the UI | `ICON_URL` is not reachable from the singer's browser. | Keep the default, or point `ICON_URL` at an `https` URL your browsers can load (the provider also serves `/public/icons/youtube.svg`). |
| Every search returns the same handful of results | YouTube throttling or a too-generic query. | Add the artist to the query; check `provider` logs at `LOG_LEVEL=debug`. |
| Download stalls at 99 % | Merge/remux in progress (no progress events during `processing`). | Wait; the `eta` disappears and the state stays `downloading` until the file is final. |
| Log says `media tracker unavailable; search results are not filtered` | `MEDIA_TRACKER_URL` points at a stopped/unreachable tracker, or `MEDIA_TRACKER_TIMEOUT_MS` is too low. | Start the `media-tracker` service (`docker compose up -d media-tracker`), or leave `MEDIA_TRACKER_URL` empty to disable filtering. Searches keep working meanwhile. |
| The `media tracker unavailable` warning shows `HTTP 401` | The tracker has a `TRACKER_FEED_TOKEN` and the provider sends no token or a different one. | Set `MEDIA_TRACKER_TOKEN` to the tracker's `TRACKER_FEED_TOKEN` and restart the provider. Searches keep working, unfiltered, meanwhile. |
| Songs you already have still appear in search | Tracker is disabled, its feed predates the download, or the artist/title in the tracker do not match. | Check `docker compose logs media-tracker`; the feed refreshes every `MEDIA_TRACKER_CACHE_TTL_MS`. The tracker's `/api/tracked/lookup` endpoint shows what it matched (send `Authorization: Bearer <TRACKER_FEED_TOKEN>` when the tracker has a feed token). |
| Hidden `.karaoke-youtube-<uuid>.part` files in the media folder | Staging files of downloads that were interrupted (crash or kill) while being published. | Harmless: they are not media files. The provider removes them at its next start once they are older than one hour (log: `removed stale staging files`). |
| `POST /fetch` answers `400 destinationPath is no longer supported` | The convenience route no longer accepts a target path. | Send `"filename":"Artist - Title.mp4"` (a plain file name, no folders) or omit it. |

Logs are JSON lines on stdout; `docker compose logs -f provider` shows the failing yt-dlp error text
verbatim, which is usually more specific than the message Karaoke Eternal displays.

---

## 10. Legal notice

This software is a technical tool. **You are responsible for what you download.**

- Only download content you own or that you are otherwise allowed to download.
- Downloading copyrighted material without permission may violate copyright law in your country.
- Using this provider may violate YouTube's Terms of Service; that is a risk you accept by using it.
- The provider is anonymous by design: no account cookies, no login. Do not use it to circumvent
  access controls or to redistribute content.
- The authors provide this software "as is", without warranty, and do not endorse or encourage any
  particular use of it.

The project is not affiliated with, endorsed by, or sponsored by Karaoke Eternal, RadRoot LLC,
YouTube, Google, yt-dlp or ffmpeg.

---

## 11. License

[MIT](./LICENSE)
