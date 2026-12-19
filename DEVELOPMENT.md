# Development guide

This guide is for running, testing and changing the projects in this repository. To install the
stack and start singing, use the [main README](./README.md) instead.

## Repository layout

| Path | What lives there |
| --- | --- |
| [`providers/youtube/`](./providers/youtube/) | YouTube song provider: Express/TypeScript API, yt-dlp/ffmpeg downloader, tests and Dockerfile. |
| [`providers/archive/`](./providers/archive/) | Archive.org song provider: Express/TypeScript API, MP3+G catalog and downloader, tests and Dockerfile. |
| [`services/media-tracker-service/`](./services/media-tracker-service/) | Media tracker API, SQLite index and the React/Vite admin UI. |
| [`stack/`](./stack/) | Docker Compose stack for Karaoke Eternal, both providers and the tracker, plus a local-source build override. |
| [`.github/workflows/`](./.github/workflows/) | CI and the tag-triggered release pipeline. |
| [`Makefile`](./Makefile) | Convenience wrappers for install, checks, image builds and stack commands. |

Each provider and the tracker is a self-contained Node project with its own `package.json`,
lockfile, Dockerfile and tests. There is no root npm workspace; run installs and scripts inside the
project you are changing. There is no shared root package: the components communicate over HTTP and
through the shared media folder.

## Requirements

- **Node.js 26 LTS** and npm for development, tests and builds.
- **Docker with Docker Compose v2** for the stack and container images.
- **yt-dlp and ffmpeg on `PATH`** only for running the YouTube provider outside Docker or for its
  online end-to-end test. The archive.org provider and tracker do not need them.
- **GNU make** is optional; every target has an equivalent `npm` or `docker compose` command.

## Install dependencies and run locally

Install all three projects from the repository root:

```bash
make install
```

This runs `npm ci` in `providers/youtube`, `providers/archive` and
`services/media-tracker-service`. To work in one project, run `npm ci` in that directory instead.

Start a provider with its development watcher:

```bash
# YouTube — needs yt-dlp and ffmpeg on PATH
cd providers/youtube
mkdir -p media
MEDIA_ROOT=./media API_KEY=dev-secret npm run dev

# Archive.org
cd providers/archive
mkdir -p media
MEDIA_ROOT=./media API_KEY=dev-secret npm run dev
```

Both providers listen on port 3030 by default. Run them one at a time, or set `PORT` for the second.
For PowerShell, set variables before the command:

```powershell
$env:MEDIA_ROOT = ".\media"
$env:API_KEY = "dev-secret"
npm run dev
```

Run the tracker API and its admin UI in two terminals from
`services/media-tracker-service`. For a local-only session you can skip the admin login while keeping
the API on loopback:

```bash
mkdir -p media data
MEDIA_ROOT=./media TRACKER_DB_PATH=./data/media-tracker.sqlite API_HOST=127.0.0.1 UNSAFE_ANONYMOUS=true npm run dev
npm run dev:admin
```

The API listens on <http://127.0.0.1:4300>; Vite serves the UI at <http://localhost:5173/admin/> and
proxies admin API calls to port 4300. `UNSAFE_ANONYMOUS=true` disables authentication, so use it only
on a trusted machine and keep `API_HOST=127.0.0.1`; never expose that process to a network. If you
need a login, omit `UNSAFE_ANONYMOUS` (and keep `API_HOST=127.0.0.1` for a local-only server),
generate a hash with
`npm run tracker:hash-password -- --password 'choose-a-password'`, and set
`TRACKER_ADMIN_PASSWORD_HASH` plus `TRACKER_SESSION_SECRET`; the
[main README](./README.md#password-option-enable-the-tracker-admin-login) explains how to escape the
hash for Docker Compose. Without admin credentials or the anonymous flag, curation stays disabled.
The tracker's [README](./services/media-tracker-service/README.md) covers the remaining environment
variables. Provider-specific settings are documented in the
[YouTube README](./providers/youtube/README.md#4-configuration) and
[archive.org README](./providers/archive/README.md#4-configuration).

## Checks and builds

From the repository root:

```bash
make typecheck      # TypeScript checks for both providers, tracker server and admin UI
make test           # offline unit and integration tests
make build          # compile both providers and build the tracker server + admin UI
make e2e            # online provider tests against YouTube and archive.org
```

`make test` must stay offline. The end-to-end tests are opt-in, hit the real upstream services, and
the YouTube test also needs yt-dlp and ffmpeg locally. Run them per project with
`npm run test:e2e` when needed. The tracker has no online tests.

Inside a single project, the equivalent commands are `npm run typecheck`, `npm test`,
`npm run build` and, for the tracker, both parts are included in its build and typecheck scripts.
Run the checks for every project you change before opening a pull request.

## Run the stack from source

The normal Compose file pulls published provider and tracker images. To build the three local
projects and run those instead, from `stack/`:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

Keep both `-f` arguments on every command that should use local code. A plain `docker compose up -d`
goes back to the published images. To rebuild only one component:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build provider
```

Use `provider-archive` or `media-tracker` in place of `provider` for the others. The tracker's admin
UI is compiled into its image by `npm run build`; use `npm run dev:admin` for a fast frontend loop.

Alternatively, `make docker-build` builds all three local images, and `make stack-build` starts the
stack with the build override. After changing any Compose file, check it from `stack/`:

```bash
docker compose config
```

## How the pieces fit

- Both providers implement the Karaoke Eternal Song Provider API (`auth` v0 and `song` v0) and can
  also be run on their own. Karaoke Eternal calls a provider to search, fetch, cancel and watch
  downloads. A completed download is published under a free name in the configured library folder,
  then reported to Karaoke Eternal.
- The Compose stack mounts the same host media folder at `/mnt/karaoke` in Karaoke Eternal and both
  providers, so the absolute path a provider reports is valid for Karaoke Eternal. The tracker sees
  that same folder at `/media`.
- The tracker fingerprints files, groups them into single files or MP3+G pairs, and feeds normalized
  original names to both providers so already-owned songs can be hidden from search. Its admin UI
  can rename files in place to `{artist} - {title}`. Karaoke Eternal discovers those renames with its
  normal library scan; the tracker never opens Karaoke Eternal's database.
- Provider state is held in memory. The tracker keeps its own SQLite state in a persistent volume;
  that state is not disposable because it holds original names, curation decisions and history.

## Safety rules before changing code

Read [`AGENTS.md`](./AGENTS.md) before editing, along with the relevant project's `AGENTS.md`. In
particular:

- Providers publish downloads without replacing existing library files, and clean up only their own
  staging files. Do not add a path that renames, truncates or deletes an existing song.
- The media tracker never accesses Karaoke Eternal's database. Only an approved or auto-approved
  curation action writes to the media folder, and it only renames files in place after verifying
  their content fingerprint. It never replaces an existing name, deletes media or moves files
  between folders. Original names must remain immutable.
- Keep provider ports, the tracker port and the YouTube PO-token sidecar on `127.0.0.1` by default.
  Exposing them requires authentication and is documented as a user decision.
- Keep the provider HTTP wire contract intact when changing routes or download state.

The tracker's [design document](./services/media-tracker-service/DESIGN.md) explains its fingerprint,
curation and recovery model. Provider details and security invariants are in their READMEs and
`AGENTS.md` files.

## Continuous integration and releases

[CI](./.github/workflows/ci.yml) runs on pushes to `main`, pull requests and manual dispatches. It
typechecks, tests and builds both providers and the tracker, builds each image, smoke-tests the
tracker's admin/authentication routes, and checks that yt-dlp and ffmpeg work inside the YouTube
image.

[The release workflow](./.github/workflows/release.yml) runs when a `v*` tag is pushed. It builds
`linux/amd64` and `linux/arm64` images for both providers and the tracker, pushes them to GitHub
Container Registry with SBOM and provenance, and creates one GitHub Release. Stable tags produce
version, `major.minor`, `major`, `latest` and `sha-<commit>` image tags.

To publish a release:

```bash
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

Make sure `main` is green first. The first time a package is published, set it to public in its
GitHub package settings so users can pull it without logging in. The stack follows `latest` for the
provider and tracker images; `YOUTUBE_PROVIDER_TAG`, `ARCHIVE_PROVIDER_TAG` and
`MEDIA_TRACKER_TAG` in `stack/.env` pin a release instead.

## Adding or changing a component

New components must be wired into every part of the repository that builds or ships them:

1. Create a self-contained project with its own `package.json`, lockfile, Dockerfile, tests and
   README (and `AGENTS.md` with its local rules).
2. Add it to the CI matrix in `.github/workflows/ci.yml` and the image matrix in
   `.github/workflows/release.yml`.
3. Add it to `stack/docker-compose.yml`, `stack/docker-compose.build.yml`, `stack/.env.example` and
   the stack guide.
4. Add its npm and Docker update entries to `.github/dependabot.yml`.
5. Cross-link it from this guide, the main README and any affected project documentation.

Container image names stay standalone (`karaoke-eternal-<name>-provider`,
`karaoke-eternal-media-tracker`), and each build context stays inside its project folder. Check the
Compose configuration and run the affected project checks after making changes.

## License

[MIT](./LICENSE)
