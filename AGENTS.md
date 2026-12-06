# AGENTS.md — monorepo

Notes for AI agents and human contributors. Read the provider-specific `providers/*/AGENTS.md` before
changing provider code; this file covers the repository-level layout and release process.

## Layout

| Path | Responsibility |
| --- | --- |
| `providers/youtube/` | YouTube song provider (yt-dlp + ffmpeg). Standalone Node project. |
| `providers/archive/` | archive.org MP3+G provider. Standalone Node project. |
| `services/media-tracker-service/` | Content-fingerprint media tracker: scans the library, admin curation UI for `{artist} - {title}` renames, provider-facing dedupe feed. Never opens the Karaoke Eternal DB. Standalone Node project + Vite/React admin SPA. |
| `stack/` | Docker Compose stack: latest Karaoke Eternal + both providers + the media tracker. |
| `.github/workflows/ci.yml` | Typecheck, tests and builds both providers and the tracker (server + SPA); builds and smoke-tests all images. |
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
   changes Docker build contexts. `services/media-tracker-service/admin-ui/` is part of that project,
   not a separate package.
2. **One logical change per commit.** A provider refactor, a stack change and docs are separate
   commits.
3. **Never commit `node_modules/`, `dist/`, `admin-ui/dist/`, `media/`, `data/`, `.env` or downloaded
   files.** The root `.gitignore` covers all provider, service and stack folders.
4. **Keep the wire contract intact.** Both providers implement `auth` v0 / `song` v0; the tracker's
   public HTTP responses are consumed by both providers. Run `npm run typecheck` and `npm test` in
   every changed project before committing.
5. **New component = integration points:** CI matrix, release matrix, stack compose (normal and build
   override), Dependabot, root README and this file. Missing one means it silently does not ship.
6. **Images keep their standalone names** (`ghcr.io/xkrchnav/karaoke-eternal-<name>-provider`,
   `ghcr.io/xkrchnav/karaoke-eternal-media-tracker`), not nested
   `ghcr.io/.../karaoke-eternal-providers/<name>` names. The stack and users depend on them.
7. **Run `docker compose config`** from `stack/` after editing any compose file.
8. **The tracker never touches the Eternal DB.** It observes and renames files only; Karaoke Eternal
   discovers curated names through its own scan. Do not reintroduce `eternal_*` schema, SQL repair
   code or a `KARAOKE_DATA_DIR` mount into the tracker.
9. **Only curated renames write to `MEDIA_ROOT`.** Never delete media, never move files between
   folders, and keep the original names immutable in the tracker so provider dedupe survives curation.

## Commands

```bash
# from the repository root
make install            # npm ci in both providers and the tracker
make typecheck          # server + admin SPA typecheck for the tracker
make test
make build              # tsc + Vite admin bundle for the tracker
make docker-build       # build all images locally

# tracker
cd services/media-tracker-service && npm run dev       # API on :4300
cd services/media-tracker-service && npm run dev:admin # SPA on :5173
cd services/media-tracker-service && npm test          # unit + offline integration tests

# stack
cd stack && docker compose config
cd stack && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
cd stack && docker compose logs -f media-tracker
cd stack && docker compose down
```

E2E provider tests hit the network and are opt-in per provider: `cd providers/<name> && npm run test:e2e`.
The tracker has no network tests: `npm test` uses temp media folders and temp SQLite databases.

## Tracker safety

- The tracker **never opens the Karaoke Eternal database** and never needs `KARAOKE_DATA_DIR`.
- It writes only curated renames inside `MEDIA_ROOT`: same directory, same extension, no deletes, no
  cross-folder moves.
- `original_*` columns are immutable; the provider feed always includes them so dedupe survives a
  curated rename, and excludes `missing` units so deleted files become downloadable again.
- Approvals verify on-disk size, collisions, other units' paths and an advisory lock before renaming;
  pair renames are sidecar-first with rollback and case-only renames use a temporary `.tracker-tmp` name.
- Without `TRACKER_ADMIN_PASSWORD_HASH` + `TRACKER_SESSION_SECRET`, `/admin` answers 503 (unless the
  deliberately unsafe `UNSAFE_ANONYMOUS=true` is set); scanning and the provider feed keep working.

## Release process

1. Ensure `main` is green in CI.
2. `git tag -a v0.2.0 -m "v0.2.0" && git push origin v0.2.0`.
3. The release workflow builds `linux/amd64` + `linux/arm64` for both providers and the tracker and
   creates one GitHub Release.
4. Make all GHCR packages public the first time (Packages → package → settings → visibility).
5. The stack follows `latest` for the provider and tracker images by default (in
   `stack/docker-compose.yml` / `.env.example`); update the release version references in the root and
   stack READMEs at the same time.

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| GitHub Actions does not run a workflow | Only root `.github/workflows/` is executed. Provider folders must not rely on their old nested workflows; the monorepo root owns CI and releases. |
| Docker build fails with "package-lock not found" | The build context is `providers/<name>`, not the repository root. Keep each Dockerfile relative to its provider folder. |
| Stack pulls old code | `stack/docker-compose.yml` uses published `latest` images; Compose does not re-pull an image that is already present. Run `docker compose pull`, or use `docker-compose.build.yml` for local source builds. |
| GHCR pull is denied | The package is private. Make it public in the package settings. |
| Provider tests accidentally hit the network | `npm test` must stay offline; real upstream tests are `npm run test:e2e` only. |
| `/admin` returns 503 | `TRACKER_ADMIN_PASSWORD_HASH` / `TRACKER_SESSION_SECRET` are unset or the hash is invalid. `UNSAFE_ANONYMOUS=true` skips the login entirely and is unsafe on an untrusted network. |
| Admin login fails in the stack | The argon2 hash contains `$`; in a Compose `.env` every `$` must be doubled (`$$argon2id$$...`). |
| Tracker cannot write a curated rename | `PUID`/`PGID` must own the media folder; the tracker mounts `/media` read-write. |
| Tracker needs the Karaoke Eternal DB | It does not. If something asks for `KARAOKE_DATA_DIR` or `ETERNAL_DB_FILE`, it is a regression from the old design. |
