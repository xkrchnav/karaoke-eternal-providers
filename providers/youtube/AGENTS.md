# AGENTS.md

> This file describes `providers/youtube/`. Repository-wide guidance is in
> [`../../AGENTS.md`](../../AGENTS.md).

Notes for AI agents and human contributors working on this repository. Read this before changing
code; it encodes the decisions that are easy to undo by accident.

---

## 1. What this project is

A **Karaoke Eternal song provider**: a standalone HTTP server that implements the Karaoke Eternal
Song Provider API (`auth` v0, `song` v0). Karaoke Eternal calls it to search YouTube and to download a
chosen video into a media folder, where Karaoke Eternal picks it up as a normal library song.

- Runtime: **Node.js 26 LTS**, ESM (`"type": "module"`), TypeScript compiled with `tsc`, `tsx` for dev.
- Media: **yt-dlp** (search/metadata/download) + **ffmpeg** (merge/remux), always spawned with an
  argument array — never a shell.
- Contract source of truth: <https://github.com/bhj/reference-provider-song>. The provider must remain
  a drop-in replacement for its wire behaviour.

---

## 2. Golden rules

1. **One logical change per commit.** The maintainer reviews commit diffs; do not mix a refactor, a
   feature and a docs change in one commit.
2. **Never commit `media/`, `data/`, `.env`, downloaded files or `node_modules/`.** Only
   `.env.example` is tracked.
3. **Never weaken the wire contract** (section 5) to make an implementation easier. If a change
   touches it, update `README.md` and `test/api.test.ts` in the same commit.
4. **Never pass user input to a shell.** Everything goes through `spawn(binary, argsArray)`, and the
   URL/search term is always the last argument after `--`.
5. **Never write outside `MEDIA_ROOT`** except the configured `TMP_DIR`, and never replace, move or
   delete an existing library file. yt-dlp writes only inside its private job folder; a finished
   file reaches the library only through `src/publish.ts` (hidden staging name, then `link()`).
6. **No account cookies by default.** `YTDLP_COOKIES_FILE` is opt-in and must stay undocumented as a
   recommended path.
7. **Run `npm run typecheck` and `npm test` before committing.** Docker/compose changes additionally
   need `docker compose config` to pass.

---

## 3. Repository map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Process entry: load config, remove stale staging files, start server (warns without `API_KEY`), log tool versions, graceful shutdown. |
| `src/app.ts` | Express app factory: JSON parsing, request logging, `/health`, static icons, error handler. |
| `src/provider.ts` | All routes (contract + convenience), auth middleware, job queue and the `startDownload` orchestration. |
| `src/downloader.ts` | yt-dlp/ffmpeg bridge: arg construction, progress parsing, bot-check retry, remux; output only inside the private job folder (`locateJobOutput`), then staged and published via `src/publish.ts`. |
| `src/publish.ts` | No-replace publication: `.karaoke-youtube-<uuid>.part` staging in `MEDIA_ROOT`, fsync, `link()` with a serialized check-then-rename fallback, ` (2)` … ` (50)` candidates, stale staging cleanup. |
| `src/status.ts` | `Download` state machine and `DownloadStore` (per-consumer registry + event hub). |
| `src/config.ts` | Environment parsing/validation. Every new env var is added here first. |
| `src/catalog.ts` | Id → metadata cache (TTL + LRU). |
| `src/util.ts` | Id parsing, filename sanitising, `filename` validation for `POST /fetch`, path confinement, constant-time key compare. |
| `src/logger.ts` | Minimal JSON-lines logger. |
| `src/tracker.ts` | Optional media-tracker client: tracked-names feed cache + already-downloaded search filter (`MEDIA_TRACKER_URL`, `MEDIA_TRACKER_TOKEN` as a bearer token, no redirects while a token is set). Copies `normalizeLookupKey` from the tracker service; keep them in sync. |
| `src/types.ts` | Wire types mirroring the reference provider's `types.ts`. |
| `test/unit.test.ts` | Pure logic: URLs, filenames, config, progress parsing, state machine. |
| `test/api.test.ts` | HTTP contract against a fake downloader (no network). |
| `test/publish.test.ts` | Publication on a temp folder: collisions, concurrent jobs, no-hard-link fallback, cross-device staging, planted symlinks, `locateJobOutput`, stale staging cleanup. |
| `test/tracker.test.ts` | Tracker client against a local HTTP server: matching, caching, fallbacks, feed token. |
| `test/e2e.test.ts` | Real YouTube; skipped unless `E2E=1` or run via `npm run test:e2e`. |
| `public/icons/` | Served at `/public/*`; used when `ICON_URL` points at this server. |
| `requirements.txt` | yt-dlp + bgutil PO-token plugin pinned with SHA-256 hashes for the image; Dependabot (pip) proposes bumps. |
| `Dockerfile` | Multi-stage: deps → build → yt-dlp venv from `requirements.txt` → slim runtime with ffmpeg; `/app` read-only for the runtime user. |
| `docker-compose.yml` | Karaoke Eternal + provider sharing one media folder; ports and image are env-driven, provider port on `127.0.0.1` unless `PROVIDER_BIND_ADDRESS` says otherwise. |
| `QUICKSTART.md` | Five-step Docker-only onboarding; keep it in sync with `docker-compose.yml`. |
| `../../.github/workflows/` | Repository-level CI (typecheck/tests/docker build) and release (multi-arch images to GHCR). |
| `../../.github/dependabot.yml` | Weekly npm / pip (`requirements.txt`) / Actions / Docker base-image updates. |

---

## 4. How a download flows

```
POST /api/song/v0/items/:id/fetch
  └─ SongProvider#fetch
       ├─ auth middleware → req.consumerId (hash of the bearer token)
       ├─ #resolveItem   → catalog hit, else yt-dlp probe for a bare video id
       └─ startDownload  → DownloadStore#create (emits `pending`)
                            └─ JobQueue (MAX_CONCURRENT_DOWNLOADS)
                                 ├─ downloader.download()    → yt-dlp → ffmpeg, only inside TMP_DIR/job-*
                                 │    └─ stageFile() + publishFirstFree() → "Artist - Title.mp4", " (2)" on collision
                                 └─ state: downloading → processing → done (path = the name actually published)
GET /api/song/v0/status (SSE) ← DownloadStore#subscribe, snapshot first, then live events
```

State machine (`src/status.ts`):

```
queued ──▶ downloading ──▶ processing ──▶ done
   │            │              │
   └────────────┴──────────────┴──▶ error / canceled
```

Wire mapping: `queued → pending`, `processing → downloading`, `done → complete`. Terminal states are
immutable; a repeat fetch creates a **new** `Download` (the old one is deleted from the store).

Cancellation aborts the `AbortController` held in `SongProvider#jobs`, which kills the yt-dlp/ffmpeg
process tree; the job's `catch` must not resurrect a terminal state.

### Publication (`src/publish.ts`)

- yt-dlp runs with `--paths temp:<job>/work` and `--paths home:<job>/out`, where `<job>` is a
  `mkdtemp` folder (`TMP_DIR/job-*`, mode 0700). `locateJobOutput()` accepts the printed
  `after_move:filepath` only when it is a regular file inside `<job>/out`, else the newest media file
  directly in that folder; it never looks at `MEDIA_ROOT`. Non-MP4 output is converted inside `<job>`.
- `stageFile()` renames the result to `MEDIA_ROOT/.karaoke-youtube-<uuid>.part` (on `EXDEV` an
  exclusive `COPYFILE_EXCL` copy), fsyncs it and records device + inode. The hidden, non-media name
  keeps Karaoke Eternal and the tracker from treating it as a song.
- `publishFirstFree()` walks `candidateFilenames()`: the preferred name, ` (2)` … ` (50)`, then
  ` (<ms>)`. Each attempt is `link()`, which fails with `EEXIST` instead of replacing; the staging name
  is dropped afterwards. When `link()` says the filesystem cannot hard-link (`EPERM`, `ENOTSUP`,
  `EXDEV`, …), `placeStaged()` falls back to `lstat()` + `rename()`, serialized in this process and
  only while the staging name still has the staged identity.
- On failure or cancellation the job discards its staging file only while it is still the staged
  file, then removes `<job>`.
- `src/index.ts` calls `cleanupStaleStaging(MEDIA_ROOT)` at startup: top level only, exact staging
  pattern, regular files or symlinks (never followed), older than one hour. Younger files may belong
  to another running instance.
- Residual risks, by design: without hard links the check-then-rename can still race with another
  *process* creating the same name; any process that can write `MEDIA_ROOT` can swap a staged file
  before it is published; and a second consumer fetching the same video gets a ` (2)` copy. Do not
  "fix" a collision by replacing or deleting the existing file.

---

## 5. Wire contract invariants (do not break)

- `GET /api` is unauthenticated and always answers `200` with `{name, auth:{versions:[0]}, types:{song:{versions:[0]}}}`.
- Every other route needs `Authorization: Bearer <key>` when `API_KEY`/`API_KEYS` is set; failures are
  `401 text/plain` + `WWW-Authenticate: Bearer`.
- `search` responds `200 application/x-ndjson`; each line is a JSON **array**; a line must be ≤ 64 KiB
  (oversized single results are dropped, batches are split).
- `fetch`/`cancel` answer `202` with **no body**. All state is delivered on the status stream.
- `fetch` validates `timestamp` (finite, ≥ 0) and `meta` (object, ≤ 4 KiB) → `400` otherwise; unknown
  item → `404`.
- `progress` is monotonic, capped below `1` until `complete`, exactly `1` for `complete`.
- `complete` may only be emitted after the file is fsynced and published under its final name, and
  `path` must be the name actually published (it may carry ` (2)`, …).
- `path` is absolute **as the consumer sees it** — hence media is mounted at the same path in both
  containers.
- Downloads are scoped per consumer: another consumer's downloads must never appear on the stream.
- Error bodies are `text/plain`; clients branch on status codes.

---

## 6. Commands

```bash
npm install            # Node 26+
npm run dev            # tsx watch, port 3030
npm run build          # tsc → dist/
npm start              # node dist/index.js
npm run typecheck      # tsc --noEmit (src + test)
npm test               # offline: unit + API tests
npm run test:e2e       # network: real search + real download (needs yt-dlp + ffmpeg on PATH)
node --import tsx --test test/unit.test.ts   # single file

docker compose up -d --build     # stack: Karaoke Eternal :8080 + provider 127.0.0.1:3030
KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d   # when host ports are taken
docker compose pull provider      # when PROVIDER_IMAGE points at a published image
docker compose logs -f provider
docker compose down
docker compose config            # validate compose syntax after editing it
```

`make` wrappers exist for the same targets (`make test`, `make docker-up`, `make docker-pull`,
`make release VERSION=v0.1.0`).

---

## 7. Coding conventions

- **Imports use `.js` specifiers** (`import { loadConfig } from './config.js'`) because the project
  compiles with `module: NodeNext`. `tsx` and `node --import tsx` resolve them to `.ts`.
- Use `import type` for type-only imports (`verbatimModuleSyntax` is on).
- Strict TypeScript: no `any` in new code, handle `undefined` explicitly (`noUncheckedIndexedAccess`).
- Private members use `#`; handler methods are arrow-function class fields so `this` survives Express.
- Async/await only — no callbacks, no floating promises (`void` a fire-and-forget task deliberately).
- Spawning: array args, `windowsHide: true`, explicit timeout, abort signal, and a process-tree kill
  (`taskkill /T /F` on Windows).
- Every new env var: add to `Config` + `loadConfig` with validation, document it in the `README.md`
  table, and add it to `.env.example` when it is user-facing.
- Log with `logger.*(message, meta)`; never `console.log` in `src/`.
- Tests: `node:test` + `node:assert/strict`; no network in `test/unit.test.ts` or `test/api.test.ts`.

---

## 8. Docker

- Multi-stage: `deps` (`npm ci --omit=dev --ignore-scripts`) → `build` (`npm run build`) → `ytdlp`
  (virtualenv at `/opt/yt-dlp`, `pip install --require-hashes --only-binary=:all: -r requirements.txt`,
  then pip/setuptools uninstalled) → `runtime` (`node:26-bookworm-slim` + `ffmpeg` + `python3` +
  `tini` + the copied `/opt/yt-dlp`, which is on `PATH`). pip is not shipped in the runtime image.
- Runtime runs as `node` (UID 1000) under `tini`; compose overrides with `PUID`/`PGID`. `/app` stays
  root-owned and read-only for that user (do not `chown -R /app`); only `/mnt/karaoke` is chowned,
  and `/tmp/karaoke-provider` is mode 1777 (sticky, like `/tmp`), so any `PUID` can create its private
  0700 job folders there.
- `TMP_DIR=/tmp/karaoke-provider` lives on the container filesystem and only holds private `job-*`
  folders. Staging into `MEDIA_ROOT` therefore usually crosses devices; `stageFile()` then copies
  with `COPYFILE_EXCL` to the hidden staging name. Do not point `TMP_DIR` inside `MEDIA_ROOT`
  (Karaoke Eternal's scanner would see partial fragments).
- dpkg `path-exclude` rules skip the files of Mesa's DRI drivers, LLVM, Z3 and Intel QSV (`libmfx`)
  that the `ffmpeg` package pulls in but never links (~185 MB), so OpenGL/QSV hardware acceleration
  is unavailable (the provider never used it). CI runs yt-dlp, the PO-token plugin import and the
  provider's ffmpeg conversions in the image as the runtime user; extend that check when the ffmpeg
  usage changes.
- The image must stay usable without network at build time beyond npm/pip; do not add tooling that
  needs YouTube at build time.
- Updating yt-dlp: bump the version and both SHA-256 hashes in `requirements.txt` (from
  <https://pypi.org/project/yt-dlp/#files>) and rebuild, or merge Dependabot's weekly pip PR. A
  `--no-cache` rebuild alone reinstalls the same pinned version.
- `docker-compose.yml` publishes the provider and the `pot` sidecar on
  `${PROVIDER_BIND_ADDRESS:-127.0.0.1}`; Karaoke Eternal reaches the provider over the Compose
  network. Keep loopback as the default; exposing the port must go together with `API_KEY`.

---

## 9. Releases and images

- CI (`../../.github/workflows/ci.yml`) runs on every push/PR: typecheck, offline tests, Docker build,
  and yt-dlp + ffmpeg checks inside the built image.
- Release (`../../.github/workflows/release.yml`) runs on a `v*` tag: builds `linux/amd64` + `linux/arm64`,
  pushes to **GHCR** as
  `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:{latest,<version>,sha-…}` with SBOM + provenance,
  and publishes a GitHub Release.
- Local build is the default (`docker compose up -d --build`). To consume a published image, set
  `PROVIDER_IMAGE=ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:latest` in `.env` and run
  `docker compose pull && docker compose up -d`.
- Never commit registry credentials; CI uses the ephemeral `GITHUB_TOKEN` with `packages: write`.

---

## 10. Git workflow

- Branches: `main` (or `master`) is the release branch; work on `feat/…`, `fix/…`, `docs/…`.
- Commit messages: short imperative subject, optional body explaining *why*.
  Examples: `fix(compose): make host ports configurable`, `feat(search): add duration to results`.
- Stage related files only; review `git diff --staged` before committing.
- Do not rewrite history that has been pushed. Amending is fine before a push.
- The repo must stay runnable from a clean clone: no generated files required.

---

## 11. Gotchas that have already bitten us

| Symptom | Cause / fix |
| --- | --- |
| `spawn EPERM` in a restricted Windows sandbox | Child processes with piped stdio are blocked; escalate/run unconfined for `npm install`, `npm test` and yt-dlp. |
| Tests hang forever | An SSE response was consumed with `response.text()`; read events off `response.body` and cancel the reader. |
| `/api/song/v0/status` "hangs" in a script | That route is SSE by design. Use `/status` for a JSON snapshot. |
| `port is already allocated` | Another stack holds 8080/3030. Stop it (`docker compose down`) or change the host port in `.env`. |
| Provider unreachable from another machine | The compose file publishes it on `127.0.0.1` only. Set `PROVIDER_BIND_ADDRESS=0.0.0.0` (or an interface address) together with `API_KEY`. |
| `--no-cache` rebuild still has the old yt-dlp | yt-dlp is pinned in `requirements.txt`; bump the version and both hashes (or merge the Dependabot PR). |
| Hidden `.karaoke-youtube-*.part` files in `MEDIA_ROOT` | Staging files of a download interrupted during publication; startup removes them once they are older than one hour. |
| Tracker warning shows `HTTP 401` | `MEDIA_TRACKER_TOKEN` is missing or differs from the tracker's `TRACKER_FEED_TOKEN`; searches stay unfiltered meanwhile. |
| `EACCES` writing `/mnt/karaoke` | UID mismatch; set `PUID`/`PGID` or `chown` the host folder. |
| Provider reports `complete` but Karaoke Eternal sees no file | The two containers must mount the same host folder **at the same path**. |
| Empty `.env.example` replacement | `.env` is ignored by git; only `.env.example` is tracked — keep both in sync when adding keys. |
| Windows checkout converts line endings | `.gitattributes` forces LF for text files; do not commit CRLF. |

---

## 12. Where to look when something breaks

1. **Wrong response shape / status code** → `src/provider.ts`, then `test/api.test.ts`.
2. **Download fails or metadata is wrong** → `src/downloader.ts`; reproduce with
   `yt-dlp -v <url>` using the same flags (`#commonArgs`, `#formatSelector`).
3. **Progress stuck or state illegal** → `src/status.ts`; the transition table is the source of truth.
4. **Config/env problem** → `src/config.ts` (validation errors are explicit and fatal at startup).
5. **Container problems** → `docker compose logs provider`; startup logs state whether yt-dlp/ffmpeg
   were found and which media root is used.
6. **Unexpected file name, ` (2)` copies or leftover `.part` files** → `src/publish.ts` and
   `test/publish.test.ts`.
