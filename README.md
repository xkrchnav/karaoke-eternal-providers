# Karaoke Eternal Providers

[![CI](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml)

A monorepo for two [Karaoke Eternal](https://www.karaoke-eternal.com/) **song providers**, a
**media tracker** service that keeps the library in sync with files on disk, and a ready-to-run
Docker Compose stack:

| Path | What it is | Published image |
| --- | --- | --- |
| [`providers/youtube/`](./providers/youtube/) | YouTube provider — yt-dlp + ffmpeg, downloads an MP4 | `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider` |
| [`providers/archive/`](./providers/archive/) | archive.org provider — downloads MP3+G (`.mp3` + `.cdg`) | `ghcr.io/xkrchnav/karaoke-eternal-archive-provider` |
| [`services/media-tracker-service/`](./services/media-tracker-service/) | Tracks media by content fingerprint, fixes renamed files in the Karaoke Eternal DB and hides already-downloaded songs from the providers | `ghcr.io/xkrchnav/karaoke-eternal-media-tracker` |
| [`stack/`](./stack/) | Karaoke Eternal + both providers + media tracker in one Compose project | — |

Both providers implement the official **Karaoke Eternal Song Provider API** (`auth` v0, `song` v0)
and can be used on their own. The media tracker is independent too: it only needs the media folder and
the Karaoke Eternal SQLite database, runs in **dry-run by default** and never deletes rows. The stack
is the fast path: one Karaoke Eternal server, both providers, the tracker and one shared karaoke
library.

> **In a hurry?** Clone the repo and run `stack/`:
>
> ```bash
> git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
> cd karaoke-eternal-providers/stack
> cp .env.example .env
> mkdir -p data media
> docker compose up -d
> ```
>
> Then open <http://localhost:8080>, add `/mnt/karaoke` as a media folder, and add the providers
> `http://provider:3030` and `http://provider-archive:3030`. Full instructions in
> [`stack/README.md`](./stack/README.md).

---

## Contents

- [Why a monorepo](#why-a-monorepo)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Local development](#local-development)
- [Images, releases and tags](#images-releases-and-tags)
- [Repository layout](#repository-layout)
- [Adding another provider or service](#adding-another-provider-or-service)
- [Karaoke Eternal integration](#karaoke-eternal-integration)
- [Legal notice](#legal-notice)
- [License](#license)

---

## Why a monorepo

- **One place to change shared behaviour.** Both providers speak the same wire contract, use the same
  Express/TypeScript setup and need the same Docker/CI conventions. A fix to one usually applies to
  the other, and the tracker is wired into both through one small client.
- **One release builds every image.** Tagging `v0.1.0` publishes the YouTube and archive.org images
  together, so the stack can pin matching versions; the media tracker image is released the same way.
- **The stack is first-class.** `stack/` composes the published images; users do not need to build any
  source to get a karaoke server.
- **Everything stays independently usable.** Each provider and the tracker keep their own
  `package.json`, Dockerfile, tests and README, so a component can still be extracted into its own
  repository later without rewriting it.

## Requirements

- **Node.js 26 LTS or newer** for development and tests.
- **Docker + Docker Compose v2** for the stack and for image builds.
- Network access to YouTube for the YouTube provider and to `archive.org` for the archive provider.
- No shared tooling is required: each provider installs its own dependencies.

## Quick start

```bash
git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
cd karaoke-eternal-providers/stack
cp .env.example .env
mkdir -p data media
docker compose up -d
docker compose ps
```

This pulls the latest Karaoke Eternal and the published provider/tracker images. Open
<http://localhost:8080>, create the admin account, add `/mnt/karaoke` as a media folder, then add:

| Provider | URL inside Karaoke Eternal |
| --- | --- |
| YouTube | `http://provider:3030` |
| Archive.org | `http://provider-archive:3030` |

The media tracker starts in **dry-run** mode and serves its status and reports on
<http://localhost:4300> (`/health`, `/api/reports/renames`). See
[`services/media-tracker-service/README.md`](./services/media-tracker-service/README.md) for the safe
write-enable procedure.

If you want to build the providers from source instead of pulling images, use the build override:

```bash
cd stack
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

See [`stack/README.md`](./stack/README.md) for ports, existing libraries, the optional PO-token
sidecar and troubleshooting.

## Local development

Each provider is a standalone Node.js project:

```bash
# YouTube provider
cd providers/youtube
npm install
npm run dev          # tsx watch, port 3030
npm run typecheck
npm test
npm run build

# Archive.org provider
cd providers/archive
npm install
npm run dev
npm run typecheck
npm test
npm run build

# Media tracker service
cd services/media-tracker-service
npm install
npm run dev          # tsx watch, port 4300
npm run typecheck
npm test             # unit + offline integration tests
npm run build
```

End-to-end tests hit the real upstream and are opt-in:

```bash
cd providers/youtube && npm run test:e2e
cd providers/archive && npm run test:e2e
```

`make` from the repository root runs the same checks across both providers and the tracker:

```bash
make install
make typecheck
make test
make build
make docker-build
```

The provider-specific details, configuration tables and troubleshooting live in
[`providers/youtube/README.md`](./providers/youtube/README.md) and
[`providers/archive/README.md`](./providers/archive/README.md).

## Images, releases and tags

All images are published to **GitHub Container Registry**:

```text
ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:{0.1.0, 0.1, 0, latest, sha-…}
ghcr.io/xkrchnav/karaoke-eternal-archive-provider:{0.1.0, 0.1, 0, latest, sha-…}
ghcr.io/xkrchnav/karaoke-eternal-media-tracker:{0.2.0, 0.2, 0, latest, sha-…}
```

> The media tracker image is built and published by the release workflow; it first appears with the
> first release cut after the tracker was added. Until then, build it locally with
> `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

Cut a release:

```bash
git tag -a v0.1.0 -m "v0.1.0"
git push origin v0.1.0
```

The [release workflow](./.github/workflows/release.yml) builds `linux/amd64` + `linux/arm64` for
both providers and the media tracker, pushes the images with SBOM and provenance, and creates one
GitHub Release. The stack pins the `0.1` provider image tags by default; set `YOUTUBE_PROVIDER_TAG` /
`ARCHIVE_PROVIDER_TAG` / `MEDIA_TRACKER_TAG` in `stack/.env` to move to another release.

The `v0.1.0` provider images are public. If a later package is private, open it under the repository
owner's **Packages** tab → *Package settings* → *Change visibility* → **Public**, otherwise
`docker pull` needs a login.

## Repository layout

```text
karaoke-eternal-providers/
├─ .github/
│  ├─ workflows/ci.yml        # typecheck + tests + builds for providers and tracker, image smoke tests
│  ├─ workflows/release.yml   # v* tag → all multi-arch images + one GitHub Release
│  └─ dependabot.yml          # npm per project, Actions, Docker base images
├─ providers/
│  ├─ youtube/                # full standalone provider project
│  └─ archive/                # full standalone provider project
├─ services/
│  └─ media-tracker-service/  # standalone tracker: scanner, Eternal reconciliation, API, DESIGN.md
├─ stack/
│  ├─ docker-compose.yml      # published images (normal user path)
│  ├─ docker-compose.build.yml# local source build override
│  ├─ .env.example
│  └─ README.md
├─ Makefile
├─ AGENTS.md                  # contributor/agent guide for the monorepo
└─ LICENSE
```

Each provider and the tracker keep their own `README.md`, `Dockerfile`, `docker-compose.yml` (providers)
or `.env.example` (tracker) and tests, so they still work when opened directly.

## Adding another provider or service

1. Create `providers/<name>/` (or `services/<name>/`) as a self-contained Node.js project with the
   same layout: `src/`, `test/`, `Dockerfile`, `package.json`, `package-lock.json`, `README.md`.
2. Add it to the CI matrices in `.github/workflows/ci.yml` and to `.github/workflows/release.yml`
   (one matrix entry per image).
3. Add its image to `stack/docker-compose.yml` and `stack/docker-compose.build.yml`, and document it
   in `stack/README.md`.
4. Add the npm and Docker entries to `.github/dependabot.yml`.
5. Cross-link the new component from this README and from `AGENTS.md`.

## Karaoke Eternal integration

The stack covers the whole setup; the short version:

1. **Media folder** — add `/mnt/karaoke` in Karaoke Eternal's preferences *before* the first download.
   Both provider containers mount the same host folder at that path.
2. **Providers** — add the YouTube provider at `http://provider:3030` and the archive.org provider at
   `http://provider-archive:3030`, then enable their **Songs** sections.
3. **Search** — YouTube results arrive as MP4; archive.org results arrive as an MP3+CDG pair. Both
   are ingested as normal library songs when the provider reports `complete`.
4. **Media tracker** — runs next to Karaoke Eternal with the same media folder mounted read-only and
   the Karaoke Eternal data folder mounted in `/eternal-db`. It starts in dry-run: review
   `/api/reports/renames` before enabling `DRY_RUN=false` + `ETERNAL_WRITE_ENABLED=true`. Once active
   it keeps `media.relPath` in sync on renames (preserving `mediaId`, `songId` and favorites) and the
   providers automatically skip songs it reports as already downloaded.

The providers require Karaoke Eternal **v2.1.0 or newer** (the release that introduced providers). The
media tracker needs the Karaoke Eternal SQLite schema described in
[`services/media-tracker-service/DESIGN.md`](./services/media-tracker-service/DESIGN.md).

## Legal notice

This software is a technical tool. **You are responsible for what you download.** Only download
content you own or are otherwise allowed to download. Downloading copyrighted material without
permission may violate copyright law in your country; using the YouTube provider may conflict with
YouTube's Terms of Service; archive.org hosts user-uploaded content. The authors provide this
software "as is" and do not endorse any particular use.

The project is not affiliated with, endorsed by, or sponsored by Karaoke Eternal, RadRoot LLC,
YouTube, Google or the Internet Archive.

## License

[MIT](./LICENSE)
