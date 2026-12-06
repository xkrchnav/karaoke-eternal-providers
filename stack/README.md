# Karaoke Eternal stack

One Compose project that runs the latest **Karaoke Eternal**, **both** song providers from this
monorepo and the optional **media tracker**, sharing one karaoke library:

| Service | Image | Host port |
| --- | --- | --- |
| `karaoke-eternal` | `radrootllc/karaoke-eternal:latest` | `8080` (`KARAOKE_PORT`) |
| `provider` | `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:latest` | `3030` (`YOUTUBE_PROVIDER_PORT`) |
| `provider-archive` | `ghcr.io/xkrchnav/karaoke-eternal-archive-provider:latest` | `3031` (`ARCHIVE_PROVIDER_PORT`) |
| `media-tracker` | `ghcr.io/xkrchnav/karaoke-eternal-media-tracker:latest` | `4300` (`MEDIA_TRACKER_PORT`) |
| `pot-provider` | optional `brainicism/bgutil-ytdlp-pot-provider` | `4416` (`POT_PROVIDER_PORT`) |

Both providers mount the same media folder at `/mnt/karaoke`, and Karaoke Eternal sees that folder at
the same path — which is what makes the `path` in a provider's `complete` event valid for the server.
The media tracker mounts that same folder **read-write** at `/media` (it renames curated files) and
keeps its own SQLite state in a named volume. It never mounts or opens Karaoke Eternal's database
folder (see [Media tracker](#media-tracker-optional)).

Provider documentation: [`../providers/youtube/README.md`](../providers/youtube/README.md) and
[`../providers/archive/README.md`](../providers/archive/README.md). Tracker documentation:
[`../services/media-tracker-service/README.md`](../services/media-tracker-service/README.md).

---

## Quick start (published images)

Prerequisites: Docker + Docker Compose v2 and network access to GHCR and the upstreams.

```bash
cd stack
cp .env.example .env
mkdir -p data media
docker compose up -d
docker compose ps
```

Open <http://localhost:8080>, create the admin account, then configure the providers (below).

> The `latest` provider and tracker images are published by the newest `v0.2.x` release (`v0.2.3`).
> If a pull is denied, open that package under the repository owner's **Packages** tab → *Package
> settings* → *Change visibility* → **Public**, or run `docker login ghcr.io`. The local build below
> works without GHCR. Images already present locally are not re-pulled by `docker compose up -d`;
> run `docker compose pull` to move an existing stack to a newer release.

## Local source build

Build both providers and the media tracker from `../providers/` and `../services/`, then start the
stack:

```bash
cd stack
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

This overrides the published images with `karaoke-eternal-youtube-provider:local`,
`karaoke-eternal-archive-provider:local` and `karaoke-eternal-media-tracker:local`. Use this when
developing or when a published tag is not available yet. Rebuild after changing source:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml build provider provider-archive media-tracker
docker compose up -d provider provider-archive media-tracker
```

---

## Configure Karaoke Eternal

### 1. Add the media folder — before the first download

**Account → Preferences → Media Folders → add `/mnt/karaoke`**, then let the scan finish.

`/mnt/karaoke` is the path *inside the containers*; it is `KARAOKE_MEDIA_DIR` on the host. Searches
work without this step, but a finished download is rejected with
`Downloaded file path is not inside a configured library path`.

### 2. Add both providers

**Account → Preferences → Providers → Add Provider**, twice:

| Field | YouTube provider | Archive.org provider |
| --- | --- | --- |
| Provider URL | `http://provider:3030` | `http://provider-archive:3030` |
| API key | value of `API_KEY`, or empty | value of `API_KEY`, or empty |

Use the **service names**, never `localhost`/`127.0.0.1` — Karaoke Eternal calls the providers from
inside its own container, where those point at Karaoke Eternal itself. Both providers listen on port
`3030` *inside* the stack; the host ports (`3030` and `3031`) are only for your browser and `curl`.

After adding each provider, open its **Songs** section and tick **Enabled**. Choose **Allow searches
→ Always** (or the “few results” option) for both.

### 3. Search and queue

- YouTube results download as `Artist - Title.mp4`.
- Archive.org results download as an MP3+G pair: `Artist - Title.mp3` + `Artist - Title.cdg`.

Both land in the shared media folder and Karaoke Eternal indexes them as normal library songs as soon
as the provider reports `complete`.

---

## Configuration

Everything is optional; [`.env.example`](./.env.example) documents every value.

| Variable | Default | Meaning |
| --- | --- | --- |
| `KARAOKE_PORT` | `8080` | Host port for the Karaoke Eternal UI. |
| `KARAOKE_IMAGE` | `radrootllc/karaoke-eternal:latest` | Karaoke Eternal image. |
| `YOUTUBE_PROVIDER_TAG` | `latest` | YouTube provider image tag (`latest` follows the newest release; pin a version for reproducibility). |
| `ARCHIVE_PROVIDER_TAG` | `latest` | archive.org provider image tag. |
| `MEDIA_TRACKER_TAG` | `latest` | Media tracker image tag. |
| `YOUTUBE_PROVIDER_PORT` | `3030` | Host port for the YouTube provider. |
| `ARCHIVE_PROVIDER_PORT` | `3031` | Host port for the archive.org provider. |
| `MEDIA_TRACKER_PORT` | `4300` | Host port for the media tracker API. |
| `POT_PROVIDER_PORT` | `4416` | Host port for the optional PO-token sidecar. |
| `KARAOKE_DATA_DIR` | `./data` | Host folder mounted at `/config` (Karaoke Eternal's database). The tracker does not mount it. |
| `KARAOKE_MEDIA_DIR` | `./media` | Host folder mounted at `/mnt/karaoke` in all karaoke containers and at `/media` (read-write) in the tracker. |
| `API_KEY` | *(empty)* | Bearer token sent by Karaoke Eternal to both providers. Use the same value in both provider entries. Empty disables auth — trusted networks only. |
| `PUID` / `PGID` | `1000` / `1000` | Owner of the media folder; all four containers run as this user. |
| `MEDIA_TRACKER_URL` | `http://media-tracker:4300` | Tracker URL used by both providers. Override it if the tracker runs elsewhere; if the URL is unreachable the providers search unfiltered. |
| `TRACKER_ADMIN_USERNAME` | `admin` | Admin login name. |
| `TRACKER_ADMIN_PASSWORD_HASH` | *(unset)* | argon2id hash (double the `$` characters in `.env`). Unset ⇒ admin UI disabled; scanning and the provider filter still work. |
| `TRACKER_SESSION_SECRET` | *(unset)* | Session signing secret, ≥ 32 characters; required with the hash. |
| `TRACKER_SECURE_COOKIES` | `false` | Set `true` when TLS terminates in front of the tracker. |
| `UNSAFE_ANONYMOUS` | `false` | **Unsafe.** Skip the admin login: every `/admin` request acts as `anonymous`, credentials are ignored. Trusted networks only. |
| `AUTO_APPROVE_KNOWN_ARTISTS` | `true` | Auto-approve new files whose parsed artist was approved before. |
| `AUTO_APPROVE_BLOCKLIST` | `unknown,various,various artists` | Artists that never auto-approve. |
| `FILENAME_MAX_LENGTH` | `180` | Maximum UTF-8 bytes of the curated base name. |
| `ARTIST_SUGGEST_MIN_CHARS` | `3` | Typed length before the artist autocomplete also matches names in the middle. |
| `SCAN_INTERVAL_MS` | `300000` | Tracker library scan interval (5 min). |
| `ARCHIVE_URLS` | `https://archive.org/download/ModernRockPopKaraokeCollection1630` | Comma- or newline-separated archive.org collections. |
| `CATALOG_TTL_MS` | `21600000` | How often the archive.org index is refreshed (6 h). |
| `YTDLP_PROXY` | *(empty)* | Proxy passed to yt-dlp. |
| `YTDLP_COOKIES_FILE` | *(empty)* | Optional cookies file for the YouTube provider. |
| `YTDLP_PO_TOKEN_PROVIDER_URL` | *(empty)* | Set to `http://pot-provider:4416` when using the `pot` profile. |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Parallel downloads **per provider**. |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info` or `debug`. |

Provider- and tracker-specific tuning that this file does not list can be passed through by adding it
to that service's `environment:` block; each project documents its full variable set in its README.

---

## Media tracker (optional)

The **media tracker** builds a content-fingerprint index of everything under `KARAOKE_MEDIA_DIR` and
has two independent jobs:

1. **Admin curation** — new media units appear in a mobile-first queue at
   <http://localhost:4300/admin/>. Approving one renames the file(s) to `{artist} - {title}`; pairs
   always get one shared base name (`Artist - Song.mp3` + `Artist - Song.cdg`).
2. **Provider dedupe** — `GET /api/tracked/original-names` feeds both providers, which hide search
   results that are already in the library. The feed always contains the **original** names, so a
   curated rename does not make the song appear in search again.

The tracker **never opens Karaoke Eternal's database**. It only renames files; Karaoke Eternal picks
the new names up through its normal library scan, exactly as if an admin had renamed the file by hand.
That is why no backup of `KARAOKE_DATA_DIR` is required before using it — but back up the media folder
before a bulk curation session, since renames are real filesystem changes.

### 1. Enable the admin UI

The UI is disabled until a password hash and session secret are configured (or `UNSAFE_ANONYMOUS=true`
is set for a deliberately login-free tracker). Generate the hash from the project checkout:

```bash
cd ../services/media-tracker-service
npm ci
npm run tracker:hash-password -- --password 'your admin password'
```

If you run Docker only, use the built image instead (the runtime image contains the compiled CLI):

```bash
# from stack/, after the tracker image has been built once
docker compose run --rm media-tracker node dist/cli/hashPassword.js --password 'your admin password'
```

Put the result in `stack/.env`. The hash contains `$`, so **double every `$`** so Compose passes it
through literally. Use the value unquoted or double-quoted:

```dotenv
TRACKER_ADMIN_USERNAME=admin
TRACKER_ADMIN_PASSWORD_HASH=$$argon2id$$v=19$$m=65536,t=3,p=4$$...
TRACKER_SESSION_SECRET=<a long random string, at least 32 characters>
```

Single quotes around the doubled value also work (the tracker accepts `$$`), but never leave an
unescaped single `$` in `.env`: Compose consumes it and the value becomes unusable (for example
`=19=65536…`). If you see `Invalid TRACKER_ADMIN_PASSWORD_HASH`, regenerate the hash and double every
`$`.

```bash
docker compose up -d media-tracker
curl http://localhost:4300/health
```

Open <http://localhost:4300/admin/> and log in. Without the hash the scanner and provider filter still
run; `/admin` answers `503` with an explanation.

If you deliberately want no login (a trusted, single-user LAN), set `UNSAFE_ANONYMOUS=true` in
`stack/.env` instead. Every admin request then acts as `anonymous`, the credentials above are ignored,
and anyone who can reach port 4300 can rename files. Do not expose that port publicly.

### 2. Curate new media

The scanner runs on startup and every `SCAN_INTERVAL_MS` (default 5 minutes). For every new unit:

- **Queue** shows the original filename(s), a `single`/`pair` badge and the artist/title parsed from
  the filename. Correct them and press **Approve**, or **Skip** to leave the file alone.
- **Approve** renames the file(s) in place (same folder). Both files of a pair always get the same
  base name; if anything fails, completed renames are rolled back and the item stays pending with the
  error in its notes.
- **Approved** lists curated items with a search box and **Re-open** (keeps the approved history).
- **Issues** lists ambiguous/incomplete groups (a lone `.mp3`, two audio files sharing a `.cdg`, …)
  and refused units. Approve is disabled until the scan issue is fixed.
- **Settings** shows auto-approval state and known artists; delete an artist to stop auto-approval.

Auto-approval: when a new unit's parsed artist was approved before and is not blocklisted
(`AUTO_APPROVE_BLOCKLIST`, default `unknown,various,various artists`), the tracker renames it without
waiting for a click. A failing auto-approval falls back to the queue with a note.

Trigger a manual scan and inspect state at any time:

```bash
curl -X POST http://localhost:4300/api/rescan
curl http://localhost:4300/api/reports/renames
curl http://localhost:4300/api/reports/conflicts
curl http://localhost:4300/api/reports/incomplete
```

### 3. How providers hide tracked songs

Both providers read `MEDIA_TRACKER_URL` (default `http://media-tracker:4300` inside the stack), fetch
`/api/tracked/original-names` lazily and cache it for 60 s. A search result whose normalized
artist/title or saved filename matches a tracked unit is not returned. Units with status `missing`
(files deleted from disk) do not hide anything, so a deleted song becomes downloadable again.

If the tracker is down, slow or returns garbage, the providers log one warning per cache period and
keep returning **unfiltered** results — searches and downloads never depend on the tracker. To turn the
filter off, stop the tracker (`docker compose stop media-tracker`); the providers detect that and run
unfiltered. When a provider runs standalone, an empty `MEDIA_TRACKER_URL` disables the filter outright.

### 4. Data and recovery

The tracker's state lives in the `media-tracker-data` volume (`/data/media-tracker.sqlite`). It holds
fingerprints, the queue, known artists and the rename audit trail — no Karaoke Eternal data. Deleting
the volume only costs a rescan and re-approval; files already renamed on disk stay as they are.

Curated names can be reverted by renaming the file back and approving again, or by deleting the
tracker volume and curating from scratch. Karaoke Eternal will treat the reverted file as a new song
on its next scan, just like any manual rename; favourites are tied to the song entry, so keep the
original spelling when stars matter.

---

## Everyday commands

```bash
# pull new provider releases and restart
docker compose pull
docker compose up -d

# update only Karaoke Eternal
docker compose pull karaoke-eternal
docker compose up -d karaoke-eternal

# logs
docker compose logs -f provider
docker compose logs -f provider-archive
docker compose logs -f media-tracker
docker compose logs -f karaoke-eternal

# tracker: manual rescan + reports
curl -X POST http://localhost:${MEDIA_TRACKER_PORT:-4300}/api/rescan
curl http://localhost:${MEDIA_TRACKER_PORT:-4300}/api/reports/renames

# stop everything (data/ and media/ are bind mounts and survive)
docker compose down
```

**YouTube changes often.** With a local build, rebuild without cache so the latest `yt-dlp` is
installed:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml build --no-cache provider
docker compose up -d provider
```

### Optional: PO token sidecar for YouTube

```bash
docker compose --profile pot up -d
# put this in .env:
# YTDLP_PO_TOKEN_PROVIDER_URL=http://pot-provider:4416
docker compose up -d provider
```

This starts `brainicism/bgutil-ytdlp-pot-provider` and points yt-dlp at it. It is a best-effort
mitigation for YouTube's “sign in to confirm you're not a bot” check, not a guarantee.

---

## Use an existing karaoke library

Point the two folder variables at the existing locations instead of editing volume lines:

```dotenv
KARAOKE_MEDIA_DIR="D:/Karaoke"
KARAOKE_DATA_DIR="D:/Karaoke/ke-data"
```

Quote paths that contain spaces and keep `/mnt/karaoke` as the container path (it is fixed in the
compose file). The same host folder is mounted into Karaoke Eternal and both providers, so a file
written by a provider is immediately visible to the server.

You can also set `PUID`/`PGID` to the owner of that folder, or `chown -R 1000:1000` it.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `pull access denied` / `denied` for a provider image | The GHCR package is still private. Make it public, `docker login ghcr.io`, or use the local build override. |
| `pull access denied` for `karaoke-eternal-media-tracker` | The tracker image is published by the `v0.2.x` releases (newest: `v0.2.3`). If the pull still fails, build it locally with `docker-compose.build.yml`, or set `MEDIA_TRACKER_TAG` to a published version. |
| `port is already allocated` | Another stack owns 8080/3030/3031/4300. Stop it, or change `KARAOKE_PORT` / `YOUTUBE_PROVIDER_PORT` / `ARCHIVE_PROVIDER_PORT` / `MEDIA_TRACKER_PORT` in `.env`. |
| `container name "/karaoke-eternal" is already in use` | A standalone Karaoke Eternal stack is still running. `docker compose down` there first. |
| `Provider is unreachable: fetch failed` | The URL must be `http://provider:3030` / `http://provider-archive:3030`. Check from inside Karaoke Eternal: `docker compose exec karaoke-eternal wget -qO- http://provider-archive:3030/api`. |
| `Downloaded file path is not inside a configured library path` | Add `/mnt/karaoke` under Media Folders and rescan. The files were already downloaded. |
| Archive provider search returns nothing | `docker compose logs provider-archive` should show `archive collection indexed` within a few seconds. Check `ARCHIVE_URLS`, then archive.org status. |
| YouTube downloads fail with a bot check | Start the `pot` profile, set `YTDLP_PO_TOKEN_PROVIDER_URL`, rebuild yt-dlp, or use `YTDLP_PROXY`. |
| `EACCES` writing to `/mnt/karaoke` | `PUID`/`PGID` must match the owner of the host media folder. |
| Songs download but don't appear | All karaoke services must see the folder at `/mnt/karaoke`; confirm with `docker compose exec karaoke-eternal ls /mnt/karaoke`. |
| Tracker reports `conflict`/`incomplete` | A pair is missing one half, two audio files share one sidecar, or byte-identical duplicates exist. Fix the files in `media/`, then trigger `POST /api/rescan`. |
| Tracker logs `media tracker unavailable` in the providers, or songs you already have still appear | The tracker is stopped/cold, or `MEDIA_TRACKER_URL` is typo'd. `docker compose logs media-tracker`, `curl http://localhost:4300/health`; providers keep searching unfiltered until it recovers. The provider feed is cached for 60 s. |
| `/admin` returns 503 | `TRACKER_ADMIN_PASSWORD_HASH`/`TRACKER_SESSION_SECRET` are unset or the hash was mangled by `$` interpolation in `.env`. Double every `$` and recreate the container. |
| Tracker restarts with `table rename_events has no column named performed_by` | The image is the old PR #6 build. Rebuild/pull the new tracker image; its first start migrates an existing PR #6 tracker volume automatically. Deleting the `media-tracker-data` volume is also safe if you prefer a clean index. |
| Tracker container restarts with a permissions error on `/data` or `/media` | `PUID`/`PGID` do not match the owner of the `media-tracker-data` volume / media folder; fix them, or `docker compose down -v` to recreate the volume (the index is rebuilt by the next scan). |
| Approval says “the file changed since it was scanned” | The file was modified after the last scan. Trigger a rescan and approve again. |

Logs are JSON lines; the failing upstream error text is included verbatim.

---

## Legal notice

This stack is a technical tool. **You are responsible for what you download.** Only download content
you own or are otherwise allowed to download; downloading copyrighted material without permission may
violate copyright law in your country. The YouTube provider may also conflict with YouTube's Terms of
Service, and archive.org hosts user-uploaded content. The projects are not affiliated with Karaoke
Eternal, RadRoot LLC, YouTube, Google or the Internet Archive.

## License

[MIT](../LICENSE)
