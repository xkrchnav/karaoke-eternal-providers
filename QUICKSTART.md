# Quickstart

Karaoke Eternal + the YouTube song provider, in Docker. **You need Docker only** — yt-dlp and ffmpeg
are already inside the provider image.

## 1. Start it

```bash
git clone https://github.com/<owner>/karaoke-eternal-youtube-provider.git
cd karaoke-eternal-youtube-provider
docker compose up -d --build
```

First build takes a few minutes (downloads ffmpeg, yt-dlp and Node dependencies into the image).

**Port 8080 or 3030 already taken?** Pick other host ports:

```bash
KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d --build
```

Then use `http://localhost:8081` below instead of `8080`.

## 2. Open Karaoke Eternal

<http://localhost:8080> → create the admin account.

## 3. Add the media folder

**Account → Preferences → Media Folders → add `/mnt/karaoke`** and let the scan finish.

## 4. Add the provider

**Account → Preferences → Providers → Add Provider**

| Field | Value |
| --- | --- |
| Provider URL | `http://provider:3030` |
| API key | *(empty — the default setup has no key)* |

Save, then open the provider's **Songs** section and tick **Enabled**.

## 5. Try it

Search a song in Karaoke Eternal, pick a YouTube result, and it downloads in the background. The
file lands in `./media/` and shows up in the library when the scan runs.

## Useful commands

```bash
docker compose ps                 # are both containers up?
docker compose logs -f provider   # download logs
docker compose down               # stop
docker compose up -d              # start again (no rebuild)
```

## Optional: lock it down

Put a token in `.env` so only Karaoke Eternal can use the provider:

```bash
cp .env.example .env
# API_KEY=some-long-random-string
docker compose up -d
```

Then paste that same key into the provider's **API key** field in Karaoke Eternal.

## If something fails

- `port is already allocated` → change `KARAOKE_PORT` / `PROVIDER_PORT` as shown in step 1.
- Provider shows an error in Karaoke Eternal → `docker compose exec karaoke-eternal wget -qO- http://provider:3030/api`
  must print JSON.
- `EACCES` in provider logs → `PUID`/`PGID` in `.env` must match the owner of `./media`.

Full documentation: [README.md](./README.md).
