# Karaoke Eternal stack

One Compose project that runs the latest **Karaoke Eternal** and **both** song providers from this
monorepo, sharing one karaoke library:

| Service | Image | Host port |
| --- | --- | --- |
| `karaoke-eternal` | `radrootllc/karaoke-eternal:latest` | `8080` (`KARAOKE_PORT`) |
| `provider` | `ghcr.io/xkrchnav/karaoke-eternal-youtube-provider:0.1` | `3030` (`YOUTUBE_PROVIDER_PORT`) |
| `provider-archive` | `ghcr.io/xkrchnav/karaoke-eternal-archive-provider:0.1` | `3031` (`ARCHIVE_PROVIDER_PORT`) |
| `pot-provider` | optional `brainicism/bgutil-ytdlp-pot-provider` | `4416` (`POT_PROVIDER_PORT`) |

Both providers mount the same media folder at `/mnt/karaoke`, and Karaoke Eternal sees that folder at
the same path — which is what makes the `path` in a provider's `complete` event valid for the server.

Provider documentation: [`../providers/youtube/README.md`](../providers/youtube/README.md) and
[`../providers/archive/README.md`](../providers/archive/README.md).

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

Build both providers from `../providers/` and start the stack:

```bash
cd stack
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

This overrides the published images with `karaoke-eternal-youtube-provider:local` and
`karaoke-eternal-archive-provider:local`. Rebuild after changing provider source:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml build provider provider-archive
docker compose up -d provider provider-archive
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
| `YOUTUBE_PROVIDER_PORT` | `3030` | Host port for the YouTube provider. |
| `ARCHIVE_PROVIDER_PORT` | `3031` | Host port for the archive.org provider. |
| `POT_PROVIDER_PORT` | `4416` | Host port for the optional PO-token sidecar. |
| `KARAOKE_DATA_DIR` | `./data` | Host folder mounted at `/config` (Karaoke Eternal's database). |
| `KARAOKE_MEDIA_DIR` | `./media` | Host folder mounted at `/mnt/karaoke` in all three containers. |
| `API_KEY` | *(empty)* | Bearer token sent by Karaoke Eternal to both providers. Use the same value in both provider entries. Empty disables auth — trusted networks only. |
| `PUID` / `PGID` | `1000` / `1000` | Owner of the media folder; both provider containers run as this user. |
| `ARCHIVE_URLS` | `https://archive.org/download/ModernRockPopKaraokeCollection1630` | Comma- or newline-separated archive.org collections. |
| `CATALOG_TTL_MS` | `21600000` | How often the archive.org index is refreshed (6 h). |
| `YTDLP_PROXY` | *(empty)* | Proxy passed to yt-dlp. |
| `YTDLP_COOKIES_FILE` | *(empty)* | Optional cookies file for the YouTube provider. |
| `YTDLP_PO_TOKEN_PROVIDER_URL` | *(empty)* | Set to `http://pot-provider:4416` when using the `pot` profile. |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Parallel downloads **per provider**. |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info` or `debug`. |

Provider-specific tuning that this file does not list can be passed through by adding it to that
service's `environment:` block; each provider documents its full variable set in its README.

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
docker compose logs -f karaoke-eternal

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
| `port is already allocated` | Another stack owns 8080/3030/3031. Stop it, or change `KARAOKE_PORT` / `YOUTUBE_PROVIDER_PORT` / `ARCHIVE_PROVIDER_PORT` in `.env`. |
| `container name "/karaoke-eternal" is already in use` | A standalone Karaoke Eternal stack is still running. `docker compose down` there first. |
| `Provider is unreachable: fetch failed` | The URL must be `http://provider:3030` / `http://provider-archive:3030`. Check from inside Karaoke Eternal: `docker compose exec karaoke-eternal wget -qO- http://provider-archive:3030/api`. |
| `Downloaded file path is not inside a configured library path` | Add `/mnt/karaoke` under Media Folders and rescan. The files were already downloaded. |
| Archive provider search returns nothing | `docker compose logs provider-archive` should show `archive collection indexed` within a few seconds. Check `ARCHIVE_URLS`, then archive.org status. |
| YouTube downloads fail with a bot check | Start the `pot` profile, set `YTDLP_PO_TOKEN_PROVIDER_URL`, rebuild yt-dlp, or use `YTDLP_PROXY`. |
| `EACCES` writing to `/mnt/karaoke` | `PUID`/`PGID` must match the owner of the host media folder. |
| Songs download but don't appear | All three services must see the folder at `/mnt/karaoke`; confirm with `docker compose exec karaoke-eternal ls /mnt/karaoke`. |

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
