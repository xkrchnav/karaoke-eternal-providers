# Karaoke Eternal stack

One Compose project that runs the latest **Karaoke Eternal**, **both** song providers from this
monorepo and the optional **media tracker**, sharing one karaoke library:

| Service | Image | Host port |
| --- | --- | --- |
| `karaoke-eternal` | `radrootllc/karaoke-eternal:latest` | `8080` (`KARAOKE_PORT`) |
| `provider` | `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:0.1` | `3030` (`YOUTUBE_PROVIDER_PORT`) |
| `provider-archive` | `ghcr.io/xkrchnav/karaoke-eternal-archive-provider:0.1` | `3031` (`ARCHIVE_PROVIDER_PORT`) |
| `media-tracker` | `ghcr.io/xkrchnav/karaoke-eternal-media-tracker:latest` | `4300` (`MEDIA_TRACKER_PORT`) |
| `pot-provider` | optional `brainicism/bgutil-ytdlp-pot-provider` | `4416` (`POT_PROVIDER_PORT`) |

Both providers mount the same media folder at `/mnt/karaoke`, and Karaoke Eternal sees that folder at
the same path — which is what makes the `path` in a provider's `complete` event valid for the server.
The media tracker mounts that same folder read-only at `/media` and Karaoke Eternal's data folder at
`/eternal-db` (see [Media tracker](#media-tracker-optional)).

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

> The `0.1` provider images are public. If a pull is denied for a later tag, open that package under
> the repository owner's **Packages** tab → *Package settings* → *Change visibility* → **Public**, or
> run `docker login ghcr.io`. The local build below works without GHCR.

## Local source build

Build both providers and the media tracker from `../providers/` and `../services/`, then start the
stack:

```bash
cd stack
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

This overrides the published images with `karaoke-eternal-youtube-provider:local`,
`karaoke-eternal-archive-provider:local` and `karaoke-eternal-media-tracker:local`. Before the first
release publishes the tracker image, this local build is the only way to run it. Rebuild after
changing source:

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
| `YOUTUBE_PROVIDER_TAG` | `0.1` | Published YouTube provider image tag. |
| `ARCHIVE_PROVIDER_TAG` | `0.1` | Published archive.org provider image tag. |
| `MEDIA_TRACKER_TAG` | `latest` | Published media tracker image tag. |
| `YOUTUBE_PROVIDER_PORT` | `3030` | Host port for the YouTube provider. |
| `ARCHIVE_PROVIDER_PORT` | `3031` | Host port for the archive.org provider. |
| `MEDIA_TRACKER_PORT` | `4300` | Host port for the media tracker API. |
| `POT_PROVIDER_PORT` | `4416` | Host port for the optional PO-token sidecar. |
| `KARAOKE_DATA_DIR` | `./data` | Host folder mounted at `/config` (Karaoke Eternal's database) and read-write at `/eternal-db` for the tracker. |
| `KARAOKE_MEDIA_DIR` | `./media` | Host folder mounted at `/mnt/karaoke` in the three karaoke containers and read-only at `/media` in the tracker. |
| `API_KEY` | *(empty)* | Bearer token sent by Karaoke Eternal to both providers. Use the same value in both provider entries. Empty disables auth — trusted networks only. |
| `PUID` / `PGID` | `1000` / `1000` | Owner of the media folder; all four containers run as this user. |
| `MEDIA_TRACKER_URL` | `http://media-tracker:4300` | Tracker URL used by both providers. Override it if the tracker runs elsewhere; if the URL is unreachable the providers search unfiltered. |
| `ETERNAL_DB_FILE` | `database.sqlite3` | Karaoke Eternal's DB file inside `KARAOKE_DATA_DIR`. |
| `SCAN_INTERVAL_MS` | `300000` | Tracker library scan interval (5 min). |
| `DRY_RUN` | `true` | Tracker logs planned Eternal DB changes and writes nothing. Keep `true` until reports are reviewed. |
| `ETERNAL_WRITE_ENABLED` | `false` | Second, independent gate for Eternal DB writes. Both gates must be open to write. |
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

The **media tracker** builds a content-fingerprint index of everything under `KARAOKE_MEDIA_DIR`. It
notices when a karaoke file is renamed or moved (including `.mp3` + `.cdg` pairs), keeps the Karaoke
Eternal library pointing at the right file, and exposes `GET /api/tracked/original-names`, which both
providers use to **hide songs you already have** from search results.

It is safe by default: **`DRY_RUN=true` and `ETERNAL_WRITE_ENABLED=false`**, so it scans and reports
but never writes to the Karaoke Eternal database. It cannot break your library until you deliberately
open both write gates, after a backup.

### 1. First run — dry-run only

On a fresh checkout:

```bash
cd stack
cp .env.example .env          # keeps DRY_RUN=true / ETERNAL_WRITE_ENABLED=false
mkdir -p data media
docker compose up -d
curl http://localhost:4300/health
```

Karaoke Eternal must already know the media folder: **Account → Preferences → Media Folders → add
`/mnt/karaoke`** and let its scan finish before the tracker can link songs to the Eternal DB.

Trigger a scan and inspect what the tracker sees (the scheduler also scans every `SCAN_INTERVAL_MS`):

```bash
curl -X POST http://localhost:4300/api/rescan
curl http://localhost:4300/api/tracked/original-names
curl http://localhost:4300/api/reports/renames
curl http://localhost:4300/api/reports/conflicts
curl http://localhost:4300/api/reports/incomplete
```

`renames` lists detected content-identical renames, `conflicts` and `incomplete` list units it refuses
to touch automatically (ambiguous pairs, missing sidecars). Nothing changes on disk or in the DB yet.

### 2. Back up, then enable writes

**Back up the Karaoke Eternal data folder before opening the write gates.** The database is
`KARAOKE_DATA_DIR/database.sqlite3`; `-wal`/`-shm` may exist, so copy the whole folder after stopping
Karaoke Eternal:

```bash
cd stack
docker compose stop karaoke-eternal media-tracker
cp -a data "data-backup-$(date +%Y%m%d-%H%M%S)"
docker compose up -d karaoke-eternal media-tracker
```

Then, only after reviewing `/api/reports/*` and with the backup in place, set both gates in `.env`:

```dotenv
DRY_RUN=false
ETERNAL_WRITE_ENABLED=true
```

```bash
docker compose up -d media-tracker
curl -X POST http://localhost:4300/api/rescan     # apply pending renames
curl http://localhost:4300/api/reports/renames    # confirm they were applied
```

The tracker only applies renames it matched by **content fingerprint**, never deletes rows, and never
touches favorites (`songStars`). Renames that also change artist/title are only applied when the song
has a single media row; otherwise they stay in `/api/reports/conflicts` with suggested SQL.

### 3. Rollback

Writes are limited to `media.relPath`/`songs`/`artists` values derived from a rename. If something looks
wrong:

```bash
cd stack
docker compose stop karaoke-eternal media-tracker
cp -a data-backup-YYYYmmdd-HHMMSS/. data/    # restore the backup over data/
docker compose up -d karaoke-eternal media-tracker
```

Close the write gates again (`DRY_RUN=true`, `ETERNAL_WRITE_ENABLED=false`) until the report is
understood. The tracker's own index lives in the `media-tracker-data` named volume; it holds no Eternal
data and can be rebuilt (delete it and rescan) without affecting the library.

### 4. How providers hide tracked songs

Both providers read `MEDIA_TRACKER_URL` (default `http://media-tracker:4300` inside the stack), fetch
`/api/tracked/original-names` lazily and cache it for 60 s. A search result whose normalized
artist/title or saved filename matches a tracked unit is not returned; units with status `missing`
(already deleted from disk) do not hide anything. If the tracker is down, slow or returns garbage, the
providers log one warning per cache period and keep returning **unfiltered** results — searches and
downloads never depend on the tracker. To turn the filter off, stop the tracker
(`docker compose stop media-tracker`); the providers detect that and run unfiltered. When a provider
runs standalone, an empty `MEDIA_TRACKER_URL` disables the filter outright.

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
| `pull access denied` for `karaoke-eternal-media-tracker` | The tracker image is published by the next release; until then build it locally with `docker-compose.build.yml`, or set `MEDIA_TRACKER_TAG` to a published version. |
| `port is already allocated` | Another stack owns 8080/3030/3031/4300. Stop it, or change `KARAOKE_PORT` / `YOUTUBE_PROVIDER_PORT` / `ARCHIVE_PROVIDER_PORT` / `MEDIA_TRACKER_PORT` in `.env`. |
| `container name "/karaoke-eternal" is already in use` | A standalone Karaoke Eternal stack is still running. `docker compose down` there first. |
| `Provider is unreachable: fetch failed` | The URL must be `http://provider:3030` / `http://provider-archive:3030`. Check from inside Karaoke Eternal: `docker compose exec karaoke-eternal wget -qO- http://provider-archive:3030/api`. |
| `Downloaded file path is not inside a configured library path` | Add `/mnt/karaoke` under Media Folders and rescan. The files were already downloaded. |
| Archive provider search returns nothing | `docker compose logs provider-archive` should show `archive collection indexed` within a few seconds. Check `ARCHIVE_URLS`, then archive.org status. |
| YouTube downloads fail with a bot check | Start the `pot` profile, set `YTDLP_PO_TOKEN_PROVIDER_URL`, rebuild yt-dlp, or use `YTDLP_PROXY`. |
| `EACCES` writing to `/mnt/karaoke` | `PUID`/`PGID` must match the owner of the host media folder. |
| Songs download but don't appear | All karaoke services must see the folder at `/mnt/karaoke`; confirm with `docker compose exec karaoke-eternal ls /mnt/karaoke`. |
| Tracker reports everything as `unlinked` / `conflict` | It cannot match the library to the Eternal DB: `ETERNAL_DB_FILE` is wrong, `KARAOKE_DATA_DIR` is not the folder Karaoke Eternal uses, or `/mnt/karaoke` is not configured as a media folder. Fix the path and `docker compose restart media-tracker`. |
| Tracker logs `media tracker unavailable` in the providers, or songs you already have still appear | The tracker is stopped/cold, or `MEDIA_TRACKER_URL` is typo'd. `docker compose logs media-tracker`, `curl http://localhost:4300/health`; providers keep searching unfiltered until it recovers. |
| Tracker container restarts with a permissions error on `/data` | `PUID`/`PGID` do not match the owner of the `media-tracker-data` volume; set them or `docker compose down -v` to recreate it. |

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
