# AGENTS.md

> This file describes `providers/archive/`. Repository-wide guidance is in
> [`../../AGENTS.md`](../../AGENTS.md).

Notes for AI agents and human contributors working on this repository. Read this before changing
code; it encodes the decisions that are easy to undo by accident.

---

## 1. What this project is

A **Karaoke Eternal song provider**: a standalone HTTP server that implements the Karaoke Eternal
Song Provider API (`auth` v0, `song` v0). Karaoke Eternal calls it to search archive.org for an
**MP3+G** karaoke song and to download both halves — the `.mp3` and its `.cdg` lyric file — into a
media folder, where Karaoke Eternal picks them up as a normal library song.

- Runtime: **Node.js 26 LTS**, ESM (`"type": "module"`), TypeScript compiled with `tsc`, `tsx` for dev.
- Upstream: **archive.org** only. Metadata comes from `https://archive.org/metadata/<id>`; files come
  from `https://archive.org/download/<id>/<file>`. There is no yt-dlp, ffmpeg or media processing.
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
4. **Only offer MP3+G pairs.** A search result must have both an `.mp3` and a `.cdg` with the same
   base name (case-insensitive). Never relax this to make a collection "work": Karaoke Eternal cannot
   play an MP3 without its sidecar, and its scanner rejects it.
5. **Only call archive.org hosts.** `ARCHIVE_URLS` entries are validated to the archive.org domain;
   never build an upstream URL from unvalidated input. File paths from metadata are validated by
   `sanitizeArchivePath`, and every URL segment is percent-encoded.
6. **Never write outside `MEDIA_ROOT`** except the configured `TMP_DIR`, and never replace, move or
   delete an existing library file. Nothing appears in `MEDIA_ROOT`, not even a staging file, until
   both files are complete, MD5-verified and fsynced; files reach the library only through
   `src/publish.ts` (hidden staging names, then `link()`), and a rollback only takes back names that
   still refer to this job's files.
7. **CDG before MP3.** Publish the `.cdg` first and the `.mp3` last (a rollback takes the `.mp3` back
   first). Karaoke Eternal scans the MP3 on `complete` and looks for its sidecar at that moment.
8. **Run `npm run typecheck` and `npm test` before committing.** Docker/compose changes additionally
   need `docker compose config` to pass.

---

## 3. Repository map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Process entry: load config, clean stale jobs and staging files, start server (warns without `API_KEY`), warm the catalog, graceful shutdown. |
| `src/app.ts` | Express app factory: JSON parsing, request logging, `/health`, static icons, error handler. |
| `src/provider.ts` | All routes (contract + convenience), auth middleware, job queue and the `startDownload` orchestration. |
| `src/catalog.ts` | Per-collection index of MP3+CDG pairs: TTL refresh, stale fallback, search, item resolution. |
| `src/archive.ts` | archive.org metadata API client and the parser that turns a file list into pairs. |
| `src/search.ts` | Pure token matching and relevance scoring over indexed records. |
| `src/http.ts` | `fetch` wrapper: timeouts, retries, JSON size limit, resumable `Range` downloads, MD5 verification. |
| `src/downloader.ts` | Two-file download: private temp job, progress/ETA, fsync, staging, claims the first free base (`.cdg` first, `.mp3` last), identity-checked rollback, cleanup. |
| `src/publish.ts` | No-replace publication: `.karaoke-archive-<uuid>.part` staging in `MEDIA_ROOT`, `link()` with a serialized check-then-rename fallback, undo that only touches this job's entries, stale staging cleanup. |
| `src/status.ts` | `Download` state machine and `DownloadStore` (per-consumer registry + event hub). |
| `src/config.ts` | Environment parsing/validation. Every new env var is added here first. |
| `src/util.ts` | URL/id parsing, filename sanitising, item-id encode/decode, path confinement, search normalisation, `findReusablePair`. |
| `src/logger.ts` | Minimal JSON-lines logger. |
| `src/tracker.ts` | Optional media-tracker client: tracked-names feed cache + already-downloaded search filter (`MEDIA_TRACKER_URL`, `MEDIA_TRACKER_TOKEN` as a bearer token, no redirects while a token is set). Copies `normalizeLookupKey` from the tracker service; keep them in sync. |
| `src/types.ts` | Wire types mirroring the reference provider's `types.ts`, plus the internal pair types. |
| `test/fixtures.ts` | A miniature archive.org metadata document and a fixture catalog. |
| `test/unit.test.ts` | Pure logic: URLs, metadata parsing, filenames, search, config, reusable pairs, state machine. |
| `test/api.test.ts` | HTTP contract against a fixture catalog and a fake downloader (no network). |
| `test/downloader.test.ts` | Real transfers against a local HTTP server: retries, resume, MD5, cancellation, publication with and without hard links. |
| `test/publish.test.ts` | Staging and placement primitives: cross-device exclusive copy, no-hard-link fallback, identity checks, stale staging cleanup. |
| `test/tracker.test.ts` | Tracker client against a local HTTP server: matching, caching, fallbacks, feed token. |
| `test/e2e.test.ts` | Real archive.org; skipped unless `E2E=1` or run via `npm run test:e2e`. |
| `public/icons/` | Served at `/public/*`; used when `ICON_URL` points at this server. |
| `Dockerfile` | Multi-stage: deps → build → slim runtime with `ca-certificates` + `tini`; `/app` read-only for the runtime user. |
| `docker-compose.yml` | Karaoke Eternal + provider sharing one media folder; ports and image are env-driven, provider port on `127.0.0.1` unless `PROVIDER_BIND_ADDRESS` says otherwise. |
| `QUICKSTART.md` | Five-step Docker-only onboarding; keep it in sync with `docker-compose.yml`. |
| `../../.github/workflows/` | Repository-level CI (typecheck/tests/docker build) and release (multi-arch images to GHCR). |
| `.github/dependabot.yml` (repository root) | Weekly npm / Actions / Docker base-image updates. |

---

## 4. How a download flows

```
POST /api/song/v0/items/:id/fetch
  └─ SongProvider#fetch
       ├─ auth middleware → req.consumerId (hash of the bearer token)
       ├─ catalog.resolve(itemId) → decode id → index hit, else refresh that collection
       └─ startDownload  → DownloadStore#create (emits `pending`)
                            └─ JobQueue (MAX_CONCURRENT_DOWNLOADS)
                                 ├─ findReusablePair()        → complete "Artist - Title.mp3/.cdg" with matching sizes → done
                                 ├─ downloader.download()     → .mp3 + .cdg → MD5 → fsync → stage → CDG first, MP3 last
                                 │                             on the first free base: "Artist - Title", " (2)" … " (50)"
                                 └─ state: downloading → processing → done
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

Cancellation aborts the `AbortController` held in `SongProvider#jobs`; `downloadToFile` aborts the
fetch/reader and the job removes its scratch directory. The job's `catch` must not resurrect a
terminal state.

### Publication (`src/publish.ts`)

- Both files download into a `mkdtemp` folder (`TMP_DIR/job-*`, mode 0700), are MD5-verified and
  fsynced. Only then does `stageFile()` rename each one to `MEDIA_ROOT/.karaoke-archive-<uuid>.part`
  (on `EXDEV` an exclusive `COPYFILE_EXCL` copy), fsync it and record device + inode. The hidden,
  non-media name keeps Karaoke Eternal and the tracker from treating it as a song.
- `#placePair()` tries `<base>`, `<base> (2)` … `<base> (50)`, then `<base> (<ms>)`. A base is skipped
  when its `.mp3` name exists (even a dangling symlink) or the `.cdg` placement finds the name taken;
  when the `.mp3` placement then finds its name taken, the job's `.cdg` is taken back and the next
  base is tried.
- `placeStaged()` uses `link()`, which fails with `EEXIST` instead of replacing. When the filesystem
  cannot hard-link (`EPERM`, `ENOTSUP`, `EXDEV`, …) it falls back to `lstat()` + `rename()`,
  serialized in this process and only while the staging name still has the staged identity.
- Every `Placement` records the identity observed at its final name right after placing it. `undo()`
  acts only while the final name still has that identity, and `discardStaged()` only while the
  staging name still holds the staged file, so a rollback (MP3 first, then CDG) never deletes or
  moves a file another writer put there. `finalize()` drops the staging names once the whole pair is
  placed.
- `findReusablePair()` (in `src/util.ts`) only checks the unsuffixed base: when `Artist - Title.mp3`
  and `.cdg` exist with the metadata's byte sizes, the fetch completes without a transfer.
- `src/index.ts` runs `cleanupStaleJobs(TMP_DIR)` (`job-*` folders older than one hour) and
  `cleanupStaleStaging(MEDIA_ROOT)` (top level only, exact staging pattern, regular files or symlinks
  never followed, older than one hour) at startup. Younger files may belong to another instance.
- Residual risks, by design: without hard links the check-then-rename can still race with another
  *process* creating the same name; any process that can write `MEDIA_ROOT` can swap a staged file
  before it is published; and concurrent fetches of one song (for example by two consumers) publish
  a second ` (2)` pair. Do not "fix" a collision by replacing or deleting the existing files.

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
- `complete` may only be emitted after **both** files are fsynced and published under their final
  names; `path` is the `.mp3` name actually published (it may carry ` (2)`, …).
- `path` is the absolute `.mp3` path **as the consumer sees it** — hence media is mounted at the same
  path in both containers, and the `.cdg` is assumed to be its sibling.
- Downloads are scoped per consumer: another consumer's downloads must never appear on the stream.
- Error bodies are `text/plain`; clients branch on status codes.
- Search results carry only the contract fields; internal fields (`mp3`, `cdg`, `baseName`,
  `collectionId`, `webpageUrl`) must never leak onto the wire.

### Item ids

`encodeItemId(identifier, baseName)` produces `v1.<base64url identifier>.<base64url base name>`. The
id is deterministic and self-describing, so a fetch resolves after a restart by decoding it and
looking up (or refreshing) that one collection. Do not replace this with raw file paths: `/` cannot
travel as a single path segment, and paths are not stable if the item is re-uploaded.

---

## 6. Commands

```bash
npm install            # Node 26+
npm run dev            # tsx watch, port 3030
npm run build          # tsc → dist/
npm start              # node dist/index.js
npm run typecheck      # tsc --noEmit (src + test)
npm test               # offline: unit + API + downloader tests
npm run test:e2e       # network: real archive.org metadata + a real MP3+G download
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
- HTTP: always an explicit timeout and abort signal, `redirect: 'follow'`, and a bounded response
  size for JSON. Downloads set `Accept-Encoding: identity` so byte counts match `Content-Length`.
  The exception is the tracker client: while `MEDIA_TRACKER_TOKEN` is set it uses
  `redirect: 'error'`, so the token is never sent to another host.
- Every new env var: add to `Config` + `loadConfig` with validation, document it in the `README.md`
  table, and add it to `.env.example` when it is user-facing.
- Log with `logger.*(message, meta)`; never `console.log` in `src/`.
- Tests: `node:test` + `node:assert/strict`; no network in `test/unit.test.ts`, `test/api.test.ts` or
  `test/downloader.test.ts`. The downloader tests use a local `http.createServer`.

---

## 8. Docker

- Multi-stage: `deps` (`npm ci --omit=dev --ignore-scripts`) → `build` (`npm run build`) → `runtime`
  (`node:26-bookworm-slim` + `ca-certificates` + `tini`). There is deliberately no ffmpeg/yt-dlp.
- Runtime runs as `node` (UID 1000) under `tini`; compose overrides with `PUID`/`PGID`. `/app` stays
  root-owned and read-only for that user (do not `chown -R /app`); only `/mnt/karaoke` is chowned,
  and `/tmp/karaoke-provider` is mode 1777 (sticky, like `/tmp`), so any `PUID` can create its private
  0700 job folders there.
- `TMP_DIR=/tmp/karaoke-provider` lives on the container filesystem and only holds private `job-*`
  folders. Staging into `MEDIA_ROOT` therefore usually crosses devices; `stageFile()` then copies
  with `COPYFILE_EXCL` to a random hidden `.part` name. Do not point `TMP_DIR` inside `MEDIA_ROOT`
  (Karaoke Eternal's scanner would see partial fragments).
- The image must stay usable without network at build time beyond npm; the provider fetches
  archive.org metadata only at runtime.
- Updating the base image is a rebuild: `docker compose build --no-cache provider`.
- `docker-compose.yml` publishes the provider on `${PROVIDER_BIND_ADDRESS:-127.0.0.1}`; Karaoke Eternal
  reaches it over the Compose network. Keep loopback as the default; exposing the port must go
  together with `API_KEY`.

---

## 9. Releases and images

- CI (`../../.github/workflows/ci.yml`) runs on every push/PR: typecheck, offline tests, Docker build, and a
  `/health` + `/api` smoke test of the image.
- Release (`../../.github/workflows/release.yml`) runs on a `v*` tag: builds `linux/amd64` + `linux/arm64`,
  pushes to **GHCR** as `ghcr.io/xkrchnav/karaoke-eternal-archive-provider:{latest,<version>,sha-…}` with SBOM + provenance, and
  publishes a GitHub Release.
- Local build is the default (`docker compose up -d --build`). To consume a published image, set
  `PROVIDER_IMAGE=ghcr.io/xkrchnav/karaoke-eternal-archive-provider:latest` in `.env` and run `docker compose pull && docker compose up -d`.
- Never commit registry credentials; CI uses the ephemeral `GITHUB_TOKEN` with `packages: write`.

---

## 10. Git workflow

- Branches: `main` (or `master`) is the release branch; work on `feat/…`, `fix/…`, `docs/…`.
- Commit messages: short imperative subject, optional body explaining *why*.
  Examples: `fix(catalog): keep stale index when archive.org is down`,
  `feat(search): collapse duplicates across collections`.
- Stage related files only; review `git diff --staged` before committing.
- Do not rewrite history that has been pushed. Amending is fine before a push.
- The repo must stay runnable from a clean clone: no generated files required.

---

## 11. Gotchas that have already bitten us

| Symptom | Cause / fix |
| --- | --- |
| A file named `AC/DC - Song.mp3` parses the artist as `DC` | `/` is a path separator in archive.org file names, so that file is really `AC/DC - Song.mp3` as a folder `AC` + file `DC - Song.mp3`. Derive the display name from the final path segment (only the file name matters to Karaoke Eternal). |
| `spawn EPERM` in a restricted Windows sandbox | Child processes with piped stdio are blocked; escalate/run unconfined for `npm install` and `npm test`. |
| Tests hang forever | An SSE response was consumed with `response.text()`; read events off `response.body` and cancel the reader. |
| `/api/song/v0/status` "hangs" in a script | That route is SSE by design. Use `/status` for a JSON snapshot. |
| `port is already allocated` | Another stack holds 8080/3030. Stop it (`docker compose down`) or change the host port in `.env`. |
| Provider unreachable from another machine | The compose file publishes it on `127.0.0.1` only. Set `PROVIDER_BIND_ADDRESS=0.0.0.0` (or an interface address) together with `API_KEY`. |
| Hidden `.karaoke-archive-*.part` files in `MEDIA_ROOT` | Staging files of a download interrupted during publication; startup removes them once they are older than one hour. |
| Tracker warning shows `HTTP 401` | `MEDIA_TRACKER_TOKEN` is missing or differs from the tracker's `TRACKER_FEED_TOKEN`; searches stay unfiltered meanwhile. |
| `EACCES` writing `/mnt/karaoke` | UID mismatch; set `PUID`/`PGID` or `chown` the host folder. |
| Provider reports `complete` but Karaoke Eternal sees no song | The two containers must mount the same host folder **at the same path**; the `.cdg` must be next to the `.mp3`. |
| Empty `.env.example` replacement | `.env` is ignored by git; only `.env.example` is tracked — keep both in sync when adding keys. |
| Windows checkout converts line endings | `.gitattributes` forces LF for text files; do not commit CRLF. |
| A search returns results but a fetch 404s | The item disappeared from the collection, or `ARCHIVE_URLS` changed since the search. The id names its collection; a refresh of that collection happens automatically. |

---

## 12. Where to look when something breaks

1. **Wrong response shape / status code** → `src/provider.ts`, then `test/api.test.ts`.
2. **Download fails, wrong files or a stuck state** → `src/downloader.ts` and `src/http.ts`; reproduce
   with `curl -I https://archive.org/download/<id>/<file>` and compare sizes/MD5 with the metadata
   document. Unexpected ` (2)` names or leftover `.part` files → `src/publish.ts`,
   `test/publish.test.ts` and the publication tests in `test/downloader.test.ts`.
3. **Search misses a song** → `src/archive.ts` (pairing) and `src/search.ts` (token matching); check
   the collection's metadata JSON for the exact file names.
4. **Progress stuck or state illegal** → `src/status.ts`; the transition table is the source of truth.
5. **Config/env problem** → `src/config.ts` (validation errors are explicit and fatal at startup).
6. **Container problems** → `docker compose logs provider`; startup logs state which collections are
   configured, their song counts, and every refresh failure.
