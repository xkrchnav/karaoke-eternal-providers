# Karaoke Eternal Providers

[![CI](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml)

A monorepo for two [Karaoke Eternal](https://www.karaoke-eternal.com/) **song providers** and a
ready-to-run Docker Compose stack:

| Path | What it is | Published image |
| --- | --- | --- |
| [`providers/youtube/`](./providers/youtube/) | YouTube provider — yt-dlp + ffmpeg, downloads an MP4 | `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider` |
| [`providers/archive/`](./providers/archive/) | archive.org provider — downloads MP3+G (`.mp3` + `.cdg`) | `ghcr.io/xkrchnav/karaoke-eternal-archive-provider` |
| [`stack/`](./stack/) | Karaoke Eternal + both providers in one Compose project | — |

Both providers implement the official **Karaoke Eternal Song Provider API** (`auth` v0, `song` v0)
and can be used on their own. The stack is the fast path: one Karaoke Eternal server, both providers,
one shared karaoke library.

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
- [Adding another provider](#adding-another-provider)
- [Karaoke Eternal integration](#karaoke-eternal-integration)
- [Legal notice](#legal-notice)
- [License](#license)

---

## Why a monorepo

- **One place to change shared behaviour.** Both providers speak the same wire contract, use the same
  Express/TypeScript setup and need the same Docker/CI conventions. A fix to one usually applies to
  the other.
- **One release builds both images.** Tagging `v0.1.0` publishes the YouTube and archive.org images
  together, so the stack can pin matching versions.
- **The stack is first-class.** `stack/` composes the published images; users do not need to build any
  provider source to get a karaoke server.
- **Providers stay independently usable.** Each folder has its own `package.json`, Dockerfile, tests
  and README. A provider can still be extracted into its own repository later without rewriting it.

## Requirements

- **Node.js 22 LTS or newer** for development and tests.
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

This pulls the latest Karaoke Eternal and the published provider images. Open
<http://localhost:8080>, create the admin account, add `/mnt/karaoke` as a media folder, then add:

| Provider | URL inside Karaoke Eternal |
| --- | --- |
| YouTube | `http://provider:3030` |
| Archive.org | `http://provider-archive:3030` |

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
```

End-to-end tests hit the real upstream and are opt-in:

```bash
cd providers/youtube && npm run test:e2e
cd providers/archive && npm run test:e2e
```

`make` from the repository root runs the same checks across both providers:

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

Both images are published to **GitHub Container Registry**:

```text
ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:{0.1.0, 0.1, 0, latest, sha-…}
ghcr.io/xkrchnav/karaoke-eternal-archive-provider:{0.1.0, 0.1, 0, latest, sha-…}
```

Cut a release:

```bash
git tag -a v0.1.0 -m "v0.1.0"
git push origin v0.1.0
```

The [release workflow](./.github/workflows/release.yml) builds `linux/amd64` + `linux/arm64` for
both providers, pushes the images with SBOM and provenance, and creates one GitHub Release.
The stack pins the `0.1` image tags by default; set `YOUTUBE_PROVIDER_TAG` / `ARCHIVE_PROVIDER_TAG`
in `stack/.env` to move to another release.

**After the first release**, GHCR packages are private by default. Open the package under the
repository owner's **Packages** tab → *Package settings* → *Change visibility* → **Public** for
both images, otherwise `docker pull` needs a login.

## Repository layout

```text
karaoke-eternal-providers/
├─ .github/
│  ├─ workflows/ci.yml        # typecheck + tests + build both providers, build + smoke-test images
│  ├─ workflows/release.yml   # v* tag → both multi-arch images + one GitHub Release
│  └─ dependabot.yml          # npm per provider, Actions, Docker base images
├─ providers/
│  ├─ youtube/                # full standalone provider project
│  └─ archive/                # full standalone provider project
├─ stack/
│  ├─ docker-compose.yml      # published images (normal user path)
│  ├─ docker-compose.build.yml# local source build override
│  ├─ .env.example
│  └─ README.md
├─ Makefile
├─ AGENTS.md                  # contributor/agent guide for the monorepo
└─ LICENSE
```

Each provider folder keeps its own `README.md`, `AGENTS.md`, `Dockerfile`, `docker-compose.yml` and
tests, so it still works when opened directly.

## Adding another provider

1. Create `providers/<name>/` as a self-contained Node.js project with the same layout:
   `src/`, `test/`, `Dockerfile`, `package.json`, `package-lock.json`, `README.md`.
2. Add it to the CI matrix in `.github/workflows/ci.yml` (`providers` and `docker` jobs) and to
   `.github/workflows/release.yml` (one matrix entry per image).
3. Add its image to `stack/docker-compose.yml` and `stack/docker-compose.build.yml`, and document it
   in `stack/README.md`.
4. Add the npm and Docker entries to `.github/dependabot.yml`.
5. Cross-link the new provider from this README.

## Karaoke Eternal integration

The stack covers the whole setup; the short version:

1. **Media folder** — add `/mnt/karaoke` in Karaoke Eternal's preferences *before* the first download.
   Both containers mount the same host folder at that path.
2. **Providers** — add the YouTube provider at `http://provider:3030` and the archive.org provider at
   `http://provider-archive:3030`, then enable their **Songs** sections.
3. **Search** — YouTube results arrive as MP4; archive.org results arrive as an MP3+CDG pair. Both
   are ingested as normal library songs when the provider reports `complete`.

The providers require Karaoke Eternal **v2.1.0 or newer** (the release that introduced providers).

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
