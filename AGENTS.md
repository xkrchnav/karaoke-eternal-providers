# AGENTS.md — monorepo

Notes for AI agents and human contributors. Read the provider-specific `providers/*/AGENTS.md` before
changing provider code; this file covers the repository-level layout and release process.

## Layout

| Path | Responsibility |
| --- | --- |
| `providers/youtube/` | YouTube song provider (yt-dlp + ffmpeg). Standalone Node project. |
| `providers/archive/` | archive.org MP3+G provider. Standalone Node project. |
| `stack/` | Docker Compose stack: latest Karaoke Eternal + both providers. |
| `.github/workflows/ci.yml` | Typecheck, tests and builds both providers; builds and smoke-tests both images. |
| `.github/workflows/release.yml` | On a `v*` tag: publishes both multi-arch images to GHCR and creates one GitHub Release. |
| `.github/dependabot.yml` | Weekly npm (per provider), GitHub Actions and Docker base-image updates. |
| `Makefile` | Convenience targets across both providers and the stack. |

## Toolchain

- **Node.js 26 LTS (`v26.x`)** is the supported runtime for development, tests and all images. The
  Dockerfiles use `node:26-bookworm-slim`; CI installs Node 26 with `actions/setup-node`.
- Do not pin an older Node major in docs, Dockerfiles, `engines` or Dependabot. Node upgrades are
  normal dependency updates: bump the Docker tag, the CI `node-version`, `engines.node` and
  `@types/node` together, then run every project's `npm ci`, `typecheck`, `test` and `build`.

## Golden rules

1. **Providers are self-contained.** Each `providers/<name>/` must keep its own `package.json`,
   lockfile, `Dockerfile`, tests and README. Do not introduce a root npm workspace that changes
   Docker build contexts.
2. **One logical change per commit.** A provider refactor, a stack change and docs are separate
   commits.
3. **Never commit `node_modules/`, `dist/`, `media/`, `data/`, `.env` or downloaded files.** The root
   `.gitignore` covers all provider and stack folders.
4. **Keep the wire contract intact.** Both providers implement `auth` v0 / `song` v0; run the
   provider's `npm run typecheck` and `npm test` before committing.
5. **New provider = five integration points:** CI matrix, release matrix, stack compose (normal and
   build override), Dependabot, root README. Missing one means it silently does not ship.
6. **Images keep their standalone names** (`ghcr.io/xkrchnav/karaoke-eternal-<name>-provider`), not
   nested `ghcr.io/.../karaoke-eternal-providers/<name>` names. The stack and users depend on them.
7. **Run `docker compose config`** from `stack/` after editing any compose file.

## Commands

```bash
# from the repository root
make install            # npm ci in both providers
make typecheck
make test
make build
make docker-build       # build both provider images locally

# stack
cd stack && docker compose config
cd stack && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
cd stack && docker compose logs -f provider
cd stack && docker compose down
```

E2E tests hit the network and are opt-in per provider: `cd providers/<name> && npm run test:e2e`.

## Release process

1. Ensure `main` is green in CI.
2. `git tag -a v0.1.0 -m "v0.1.0" && git push origin v0.1.0`.
3. The release workflow builds `linux/amd64` + `linux/arm64` for both providers and creates one
   GitHub Release.
4. Make both GHCR packages public the first time (Packages → package → settings → visibility).
5. Bump the default image tags in `stack/docker-compose.yml` / `.env.example` when the stack should
   move to the new release.

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| GitHub Actions does not run a workflow | Only root `.github/workflows/` is executed. Provider folders must not rely on their old nested workflows; the monorepo root owns CI and releases. |
| Docker build fails with "package-lock not found" | The build context is `providers/<name>`, not the repository root. Keep each Dockerfile relative to its provider folder. |
| Stack pulls old code | `stack/docker-compose.yml` uses published images. Use `docker-compose.build.yml` for local source builds. |
| GHCR pull is denied | The package is private. Make it public in the package settings. |
| Provider tests accidentally hit the network | `npm test` must stay offline; real upstream tests are `npm run test:e2e` only. |
