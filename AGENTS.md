# AGENTS.md — monorepo

Notes for AI agents and human contributors. Read the provider-specific `providers/*/AGENTS.md` before
changing provider code; this file covers the repository-level layout and release process.

## Layout

| Path | Responsibility |
| --- | --- |
| `providers/youtube/` | YouTube song provider (yt-dlp + ffmpeg). Standalone Node project. |
| `providers/archive/` | archive.org MP3+G provider. Standalone Node project. |
| `services/media-tracker-service/` | Content-fingerprint media tracker: scans the library, safely repairs renamed files in the Karaoke Eternal SQLite DB and exposes the provider-facing lookup API. Standalone Node project; `DESIGN.md` records the discovered Eternal schema and SQL. |
| `stack/` | Docker Compose stack: latest Karaoke Eternal + both providers + the media tracker. |
| `.github/workflows/ci.yml` | Typecheck, tests and builds both providers and the tracker; builds and smoke-tests all images. |
| `.github/workflows/release.yml` | On a `v*` tag: publishes all multi-arch images to GHCR and creates one GitHub Release. |
| `.github/dependabot.yml` | Weekly npm (per project), GitHub Actions and Docker base-image updates. |
| `Makefile` | Convenience targets across both providers, the tracker and the stack. |

## Toolchain

- **Node.js 26 LTS (`v26.x`)** is the supported runtime for development, tests and all images. The
  Dockerfiles use `node:26-bookworm-slim`; CI installs Node 26 with `actions/setup-node`.
- Do not pin an older Node major in docs, Dockerfiles, `engines` or Dependabot. Node upgrades are
  normal dependency updates: bump the Docker tag, the CI `node-version`, `engines.node` and
  `@types/node` together, then run every project's `npm ci`, `typecheck`, `test` and `build`.

## Golden rules

1. **Projects are self-contained.** Each `providers/<name>/` and `services/<name>/` must keep its own
   `package.json`, lockfile, `Dockerfile`, tests and README. Do not introduce a root npm workspace that
   changes Docker build contexts.
2. **One logical change per commit.** A provider refactor, a stack change and docs are separate
   commits.
3. **Never commit `node_modules/`, `dist/`, `media/`, `data/`, `.env` or downloaded files.** The root
   `.gitignore` covers all provider, service and stack folders.
4. **Keep the wire contract intact.** Both providers implement `auth` v0 / `song` v0; the tracker's
   HTTP responses are consumed by both providers and were defined in `src/types.ts`. Run
   `npm run typecheck` and `npm test` in every changed project before committing.
5. **New component = integration points:** CI matrix, release matrix, stack compose (normal and build
   override), Dependabot, root README and this file. Missing one means it silently does not ship.
6. **Images keep their standalone names** (`ghcr.io/xkrchnav/karaoke-eternal-<name>-provider`,
   `ghcr.io/xkrchnav/karaoke-eternal-media-tracker`), not nested
   `ghcr.io/.../karaoke-eternal-providers/<name>` names. The stack and users depend on them.
7. **Run `docker compose config`** from `stack/` after editing any compose file.
8. **Never let the tracker write to a real Eternal DB in tests or demos.** `DRY_RUN=true` is the
   default and must stay the default; the tracker opens the Eternal DB read-only in dry-run. Tests use
   temporary fixture databases only.

## Commands

```bash
# from the repository root
make install            # npm ci in both providers and the tracker
make typecheck
make test
make build
make docker-build       # build all images locally

# media tracker
cd services/media-tracker-service && npm run dev   # port 4300
cd services/media-tracker-service && npm test      # unit + offline integration tests

# stack
cd stack && docker compose config
cd stack && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
cd stack && docker compose logs -f media-tracker
cd stack && docker compose down
```

E2E provider tests hit the network and are opt-in per provider: `cd providers/<name> && npm run test:e2e`.
The tracker has no network tests: `npm test` uses temp media folders and temp SQLite fixtures.

## Media tracker safety

- `DRY_RUN=true` and `ETERNAL_WRITE_ENABLED=false` are the defaults and the two independent write
  gates. Only enable both deliberately, after a backup and after reviewing `/api/reports/*`.
- The tracker only reconciles content-identical renames (fingerprint match), never deletes rows and
  never touches `songStars` / `artistStars` / `userPitches`. Metadata rewrites are refused (reported as
  conflicts) when a song has several media rows or an artist row is shared.
- The Eternal DB file is `database.sqlite3` inside the Karaoke Eternal data folder; mount the whole
  folder so `-wal`/`-shm` are available.

## Release process

1. Ensure `main` is green in CI.
2. `git tag -a v0.1.0 -m "v0.1.0" && git push origin v0.1.0`.
3. The release workflow builds `linux/amd64` + `linux/arm64` for both providers and the media tracker
   and creates one GitHub Release.
4. Make the GHCR packages public the first time (Packages → package → settings → visibility).
5. Bump the default image tags in `stack/docker-compose.yml` / `.env.example` when the stack should
   move to the new release.

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| GitHub Actions does not run a workflow | Only root `.github/workflows/` is executed. Provider folders must not rely on their old nested workflows; the monorepo root owns CI and releases. |
| Docker build fails with "package-lock not found" | The build context is `providers/<name>` or `services/media-tracker-service`, not the repository root. Keep each Dockerfile relative to its project folder. |
| Stack pulls old code | `stack/docker-compose.yml` uses published images. Use `docker-compose.build.yml` for local source builds. |
| Tracker image cannot be pulled | The image is published by the release workflow; before the next release use the build override or `docker build services/media-tracker-service`. |
| GHCR pull is denied | The package is private. Make it public in the package settings. |
| Provider tests accidentally hit the network | `npm test` must stay offline; real upstream tests are `npm run test:e2e` only. |
| Tracker reports everything as `unlinked` | `MEDIA_ROOT` does not correspond to an Eternal library path, or the DB path is wrong (`ETERNAL_DB_FILE` should be `database.sqlite3`). |
| Tracker DB cannot be opened | `TRACKER_DB_PATH` is not on a writable volume; the container runs as `node` (PUID/PGID in the stack). |
