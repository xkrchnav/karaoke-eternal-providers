# Karaoke Eternal Providers

[![CI](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml)

A monorepo for two [Karaoke Eternal](https://www.karaoke-eternal.com/) **song providers**, a
content-fingerprint **media tracker** with an admin curation UI, and a ready-to-run Docker Compose
stack:

| Path | What it is | Published image |
| --- | --- | --- |
| [`providers/youtube/`](./providers/youtube/) | YouTube provider — yt-dlp + ffmpeg, downloads an MP4 | `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider` |
| [`providers/archive/`](./providers/archive/) | archive.org provider — downloads MP3+G (`.mp3` + `.cdg`) | `ghcr.io/xkrchnav/karaoke-eternal-archive-provider` |
| [`services/media-tracker-service/`](./services/media-tracker-service/) | Media tracker — fingerprint index, admin curation UI, provider dedupe feed | `ghcr.io/xkrchnav/karaoke-eternal-media-tracker` |
| [`stack/`](./stack/) | Karaoke Eternal + both providers + the tracker in one Compose project | — |

Both providers implement the official **Karaoke Eternal Song Provider API** (`auth` v0, `song` v0)
and can be used on their own. The media tracker is standalone too: it never opens Karaoke Eternal's
database, it only indexes and renames files in the shared media folder and serves a name feed the
providers use to hide already-downloaded songs. The stack is the fast path: one Karaoke Eternal server,
both providers, the tracker and one shared karaoke library.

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
- [Security](#security)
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
  the other. The tracker is the third consumer of the same conventions.
- **One release builds every image.** Tagging a version publishes the YouTube, archive.org and media
  tracker images together, so the stack can pin matching versions.
- **The stack is first-class.** `stack/` composes the published images; users do not need to build any
  source to get a karaoke server.
- **Each project stays independently usable.** Every provider and the tracker has its own
  `package.json`, Dockerfile, tests and README and can be extracted later without a rewrite.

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

This pulls the latest Karaoke Eternal, the published provider images and the media tracker. Open
<http://localhost:8080>, create the admin account, add `/mnt/karaoke` as a media folder, then add:

| Provider | URL inside Karaoke Eternal |
| --- | --- |
| YouTube | `http://provider:3030` |
| Archive.org | `http://provider-archive:3030` |

The media tracker is at <http://localhost:4300/admin/>. It is disabled until you set
`TRACKER_ADMIN_PASSWORD_HASH` and `TRACKER_SESSION_SECRET` in `stack/.env` (or set the deliberately
unsafe `UNSAFE_ANONYMOUS=true` for a login-free UI on a trusted network); see
[Media tracker](./stack/README.md#media-tracker-optional). Newly downloaded songs appear in its queue,
where you can approve the `{artist} - {title}` filename. Both providers automatically hide songs that
are already in the library.

Only Karaoke Eternal (port 8080) is reachable from other machines. The providers and the tracker are
published on `127.0.0.1`; see
[Expose a provider or the tracker](./stack/README.md#expose-a-provider-or-the-tracker) before opening
them to the network.

If you want to build everything from source instead of pulling images, use the build override:

```bash
cd stack
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

See [`stack/README.md`](./stack/README.md) for ports, existing libraries, the optional PO-token
sidecar and troubleshooting.

### Upgrading from v0.2.x

- The provider, tracker and PO-token sidecar host ports now listen on `127.0.0.1`. If another machine
  used them, set `PROVIDER_BIND_ADDRESS` / `MEDIA_TRACKER_BIND_ADDRESS` in `stack/.env` together with
  `API_KEY`, `TRACKER_FEED_TOKEN` and the admin login.
- The tracker's public `POST /api/rescan` and `GET /api/reports/*` answer `410`. Use **Rescan library**
  in the admin UI or the same calls under `/admin/api/` with an admin session.
- Without an admin login the tracker no longer renames anything, including auto-approved known
  artists.
- Admins are signed out once by the upgrade, and after every tracker restart.
- The YouTube provider's `/fetch` takes a plain `filename` instead of `destinationPath`.
- Optional: set `TRACKER_FEED_TOKEN` in `stack/.env`; the stack passes it to both providers.

## Security

- **Network.** Only Karaoke Eternal is published on every interface; the providers, the tracker and
  the sidecar listen on `127.0.0.1` unless you expose them deliberately.
- **Authentication.** Providers accept a bearer `API_KEY` and log a warning without one. The tracker's
  provider feed takes a bearer `TRACKER_FEED_TOKEN`. The admin UI uses an argon2id password,
  revocable server-side sessions with an idle and an absolute lifetime, a `SameSite=Strict` cookie
  scoped to `/admin/api`, and a CSRF header on every change.
- **Files.** Providers download into private job folders and publish under a free name; they never
  overwrite, move or delete an existing library file. The tracker renames only approved files, after
  checking that they are still the files it fingerprinted, never replaces an existing name and is
  read-only while its admin UI is disabled. Nothing in this repository opens Karaoke Eternal's
  database.
- **Images.** The provider and tracker images run as an unprivileged user with read-only application
  files. yt-dlp and its plugin are installed from hash-pinned `requirements.txt`, without pip in the
  final image.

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

# Media tracker (server + admin SPA)
cd services/media-tracker-service
npm install
npm run dev          # tracker API, port 4300
npm run dev:admin    # Vite dev server for /admin, port 5173
npm run typecheck
npm test
npm run build        # tsc + Vite bundle
```

End-to-end tests hit the real upstream and are opt-in (the tracker has no network tests):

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

Both providers and the media tracker are published to **GitHub Container Registry**:

```text
ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:{0.2.4, 0.2, 0, latest, sha-…}
ghcr.io/xkrchnav/karaoke-eternal-archive-provider:{0.2.4, 0.2, 0, latest, sha-…}
ghcr.io/xkrchnav/karaoke-eternal-media-tracker:{0.2.4, 0.2, 0, latest, sha-…}
```

Cut a release:

```bash
git tag -a v0.2.4 -m "v0.2.4"
git push origin v0.2.4
```

The [release workflow](./.github/workflows/release.yml) builds `linux/amd64` + `linux/arm64` for
both providers and the tracker, pushes the images with SBOM and provenance, and creates one GitHub
Release. The stack follows `latest` for all three images by default; set `YOUTUBE_PROVIDER_TAG` /
`ARCHIVE_PROVIDER_TAG` / `MEDIA_TRACKER_TAG` in `stack/.env` to pin a specific release.

The `v0.1.1`, `v0.2.0`, `v0.2.1`, `v0.2.2`, `v0.2.3` and `v0.2.4` images are published. If a package is private, open it under
the repository owner's **Packages** tab → *Package settings* → *Change visibility* → **Public**,
otherwise `docker pull` needs a login.

## Repository layout

```text
karaoke-eternal-providers/
├─ .github/
│  ├─ workflows/ci.yml        # typecheck + tests + build all projects and images
│  ├─ workflows/release.yml   # v* tag → both multi-arch images + one GitHub Release
│  └─ dependabot.yml          # npm per project, pip (yt-dlp), Actions, Docker base images
├─ providers/
│  ├─ youtube/                # full standalone provider project
│  └─ archive/                # full standalone provider project
├─ services/
│  └─ media-tracker-service/  # tracker API + admin SPA (React/Vite) + SQLite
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
tests, so it still works when opened directly. The tracker has the same self-contained layout plus
`admin-ui/`.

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
4. **Curation (optional)** — the media tracker indexes the same folder and queues new files at
   `http://localhost:4300/admin/`. Approving a file renames it to `{artist} - {title}`; Karaoke Eternal
   sees the new name on its next scan. The tracker never touches Karaoke Eternal's database.
5. **Dedupe** — both providers read the tracker's original-names feed, so a song that is already on
   disk (under its original or curated name) is not offered again.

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
