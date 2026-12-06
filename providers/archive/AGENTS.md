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
6. **Never write outside `MEDIA_ROOT`** except the configured `TMP_DIR`. Nothing is written into the
   library until both files are complete, MD5-verified and fsynced.
7. **CDG before MP3.** Move the `.cdg` into the library first and the `.mp3` last. Karaoke Eternal
   scans the MP3 on `complete` and looks for its sidecar at that moment.
8. **Run `npm run typecheck` and `npm test` before committing.** Docker/compose changes additionally
   need `docker compose config` to pass.

---

## 3. Repository map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Process entry: load config, clean stale jobs, start server, warm the catalog, graceful shutdown. |
| `src/app.ts` | Express app factory: JSON parsing, request logging, `/health`, static icons, error handler. |
| `src/provider.ts` | All routes (contract + convenience), auth middleware, job queue and the `startDownload` orchestration. |
| `src/catalog.ts` | Per-collection index of MP3+CDG pairs: TTL refresh, stale fallback, search, item resolution. |
| `src/archive.ts` | archive.org metadata API client and the parser that turns a file list into pairs. |
| `src/search.ts` | Pure token matching and relevance scoring over indexed records. |
| `src/http.ts` | `fetch` wrapper: timeouts, retries, JSON size limit, resumable `Range` downloads, MD5 verification. |
| `src/downloader.ts` | Two-file download: temp job, progress/ETA, fsync, atomic move, `.cdg`-first ordering, cleanup. |
| `src/status.ts` | `Download` state machine and `DownloadStore` (per-consumer registry + event hub). |
| `src/config.ts` | Environment parsing/validation. Every new env var is added here first. |
| `src/util.ts` | URL/id parsing, filename sanitising, item-id encode/decode, path confinement, search normalisation. |
| `src/logger.ts` | Minimal JSON-lines logger. |
| `src/tracker.ts` | Optional media-tracker client: tracked-names feed cache + already-downloaded search filter (`MEDIA_TRACKER_URL`). Copies `normalizeLookupKey` from the tracker service; keep them in sync. |
| `src/types.ts` | Wire types mirroring the reference provider's `types.ts`, plus the internal pair types. |
| `test/fixtures.ts` | A miniature archive.org metadata document and a fixture catalog. |
| `test/unit.test.ts` | Pure logic: URLs, metadata parsing, filenames, search, config, destination paths, state machine. |
| `test/api.test.ts` | HTTP contract against a fixture catalog and a fake downloader (no network). |
| `test/downloader.test.ts` | Real transfers against a local HTTP server: retries, resume, MD5, cancellation. |
| `test/e2e.test.ts` | Real archive.org; skipped unless `E2E=1` or run via `npm run test:e2e`. |
| `public/icons/` | Served at `/public/*`; used when `ICON_URL` points at this server. |
| `Dockerfile` | Multi-stage: deps → build → slim runtime with `ca-certificates` + `tini`. |
| `docker-compose.yml` | Karaoke Eternal + provider sharing one media folder; ports and image are env-driven. |
| `QUICKSTART.md` | Five-step Docker-only onboarding; keep it in sync with `docker-compose.yml`. |
| `../../.github/workflows/` | Repository-level CI (typecheck/tests/docker build) and release (multi-arch images to GHCR). |
| `.github/dependabot.yml` | Weekly npm / Actions / Docker base-image updates. |

---

## 4. How a download flows

```
POST /api/song/v0/items/:id/fetch
  └─ SongProvider#fetch
       ├─ auth middleware → req.consumerId (hash of the bearer token)
       ├─ catalog.resolve(itemId) → decode id → index hit, else refresh that collection
       └─ startDownload  → DownloadStore#create (emits `pending`)
                            └─ JobQueue (MAX_CONCURRENT_DOWNLOADS)
                                 ├─ resolveSongDestination()  → "Artist - Title.mp3/.cdg", " (2)" on collision
                                 │                             or reuse an existing pair with matching sizes
                                 ├─ downloader.download()     → .mp3 + .cdg → MD5 → fsync → CDG first, MP3 last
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
- `complete` may only be emitted after **both** files are fsynced and renamed into their final paths.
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

docker compose up -d --build     # stack: Karaoke Eternal :8080 + provider :3030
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
- Every new env var: add to `Config` + `loadConfig` with validation, document it in the `README.md`
  table, and add it to `.env.example` when it is user-facing.
- Log with `logger.*(message, meta)`; never `console.log` in `src/`.
- Tests: `node:test` + `node:assert/strict`; no network in `test/unit.test.ts`, `test/api.test.ts` or
  `test/downloader.test.ts`. The downloader tests use a local `http.createServer`.

---

## 8. Docker

- Multi-stage: `deps` (`npm ci --omit=dev`) → `build` (`npm run build`) → `runtime`
  (`node:26-bookworm-slim` + `ca-certificates` + `tini`). There is deliberately no ffmpeg/yt-dlp.
- Runtime runs as `node` (UID 1000) under `tini`; compose overrides with `PUID`/`PGID`.
- `TMP_DIR=/tmp/karaoke-provider` lives on the container filesystem, so the final move may cross
  devices — `moveIntoPlace()` falls back to a `.part` copy on `EXDEV`. Do not point `TMP_DIR` inside
  `MEDIA_ROOT` (Karaoke Eternal's scanner would see partial fragments).
- The image must stay usable without network at build time beyond npm; the provider fetches
  archive.org metadata only at runtime.
- Updating the base image is a rebuild: `docker compose build --no-cache provider`.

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
   document.
3. **Search misses a song** → `src/archive.ts` (pairing) and `src/search.ts` (token matching); check
   the collection's metadata JSON for the exact file names.
4. **Progress stuck or state illegal** → `src/status.ts`; the transition table is the source of truth.
5. **Config/env problem** → `src/config.ts` (validation errors are explicit and fatal at startup).
6. **Container problems** → `docker compose logs provider`; startup logs state which collections are
   configured, their song counts, and every refresh failure.
