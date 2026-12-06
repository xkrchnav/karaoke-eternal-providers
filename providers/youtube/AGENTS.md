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
5. **Never write outside `MEDIA_ROOT`** except the configured `TMP_DIR`.
6. **No account cookies by default.** `YTDLP_COOKIES_FILE` is opt-in and must stay undocumented as a
   recommended path.
7. **Run `npm run typecheck` and `npm test` before committing.** Docker/compose changes additionally
   need `docker compose config` to pass.

---

## 3. Repository map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Process entry: load config, start server, log tool versions, graceful shutdown. |
| `src/app.ts` | Express app factory: JSON parsing, request logging, `/health`, static icons, error handler. |
| `src/provider.ts` | All routes (contract + convenience), auth middleware, job queue and the `startDownload` orchestration. |
| `src/downloader.ts` | yt-dlp/ffmpeg bridge: arg construction, progress parsing, bot-check retry, remux, atomic move. |
| `src/status.ts` | `Download` state machine and `DownloadStore` (per-consumer registry + event hub). |
| `src/config.ts` | Environment parsing/validation. Every new env var is added here first. |
| `src/catalog.ts` | Id → metadata cache (TTL + LRU). |
| `src/util.ts` | Id parsing, filename sanitising, path confinement, constant-time key compare. |
| `src/logger.ts` | Minimal JSON-lines logger. |
| `src/tracker.ts` | Optional media-tracker client: tracked-names feed cache + already-downloaded search filter (`MEDIA_TRACKER_URL`). Copies `normalizeLookupKey` from the tracker service; keep them in sync. |
| `src/types.ts` | Wire types mirroring the reference provider's `types.ts`. |
| `test/unit.test.ts` | Pure logic: URLs, filenames, config, progress parsing, state machine. |
| `test/api.test.ts` | HTTP contract against a fake downloader (no network). |
| `test/e2e.test.ts` | Real YouTube; skipped unless `E2E=1` or run via `npm run test:e2e`. |
| `public/icons/` | Served at `/public/*`; used when `ICON_URL` points at this server. |
| `Dockerfile` | Multi-stage: deps → build → slim runtime with ffmpeg + yt-dlp + PO-token plugin. |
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
       ├─ #resolveItem   → catalog hit, else yt-dlp probe for a bare video id
       └─ startDownload  → DownloadStore#create (emits `pending`)
                            └─ JobQueue (MAX_CONCURRENT_DOWNLOADS)
                                 ├─ resolveDestinationPath()  → "Artist - Title.mp4", " (2)" on collision
                                 ├─ downloader.download()    → yt-dlp → ffmpeg → move + fsync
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

Cancellation aborts the `AbortController` held in `SongProvider#jobs`, which kills the yt-dlp/ffmpeg
process tree; the job's `catch` must not resurrect a terminal state.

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
- `complete` may only be emitted after the file is fsynced and renamed into its final path.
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
- Spawning: array args, `windowsHide: true`, explicit timeout, abort signal, and a process-tree kill
  (`taskkill /T /F` on Windows).
- Every new env var: add to `Config` + `loadConfig` with validation, document it in the `README.md`
  table, and add it to `.env.example` when it is user-facing.
- Log with `logger.*(message, meta)`; never `console.log` in `src/`.
- Tests: `node:test` + `node:assert/strict`; no network in `test/unit.test.ts` or `test/api.test.ts`.

---

## 8. Docker

- Multi-stage: `deps` (`npm ci --omit=dev`) → `build` (`npm run build`) → `runtime`
  (`node:26-bookworm-slim` + `ffmpeg` + `python3` + `yt-dlp` + `bgutil-ytdlp-pot-provider`).
- Runtime runs as `node` (UID 1000) under `tini`; compose overrides with `PUID`/`PGID`.
- `TMP_DIR=/tmp/karaoke-provider` lives on the container filesystem, so the final move may cross
  devices — `moveFile()` falls back to copy on `EXDEV`. Do not point `TMP_DIR` inside `MEDIA_ROOT`
  (Karaoke Eternal's scanner would see partial fragments).
- The image must stay usable without network at build time beyond npm/pip; do not add tooling that
  needs YouTube at build time.
- Updating yt-dlp is a rebuild: `docker compose build --no-cache provider`.

---

## 9. Releases and images

- CI (`../../.github/workflows/ci.yml`) runs on every push/PR: typecheck, offline tests, Docker build.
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
