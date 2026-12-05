# Quickstart

Karaoke Eternal + the archive.org song provider, in Docker. **You need Docker only** — the provider
is a small Node.js image that talks to archive.org over HTTPS.

## 1. Start it

```bash
git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
cd karaoke-eternal-providers/providers/archive
mkdir media data
docker compose up -d --build
```

First build takes a minute or two (downloads Node dependencies into the image).

**Port 8080 or 3030 already taken?** Pick other host ports:

```bash
KARAOKE_PORT=8081 PROVIDER_PORT=3031 docker compose up -d --build
```

Then use `http://localhost:8081` below instead of `8080`. The provider URL in step 4 does **not**
change — see the note there.

## 2. Open Karaoke Eternal

<http://localhost:8080> → create the admin account.

## 3. Add the media folder — do this before the first download

**Account → Preferences → Media Folders → add `/mnt/karaoke`** and let the scan finish.

`/mnt/karaoke` is the path *inside both containers*; it is the `./media` folder on your host. This is
the path Karaoke Eternal must know, not `./media` and not a Windows path.

Searches work without this step, but every finished download is then rejected with:

```
Downloaded file path is not inside a configured library path:
/mnt/karaoke/Artist - Title.mp3
```

If you already hit that: add the folder as above, rescan, and the MP3+G files that were already
downloaded (visible in `./media`) appear in the library like any other song. No re-download needed.

## 4. Add the provider

**Account → Preferences → Providers → Add Provider**

| Field | Value |
| --- | --- |
| Provider URL | `http://provider:3030` |
| API key | *(empty — the default setup has no key)* |

**The URL must be `http://provider:3030`, not `http://localhost:3030` or `http://127.0.0.1:3030`.**
Karaoke Eternal calls the provider *from inside its own container*. There, `localhost` is the Karaoke
Eternal container itself, so the check fails with:

```
Provider is unreachable: fetch failed
```

`provider` is the Compose service name and `3030` is the port *inside* the container. `PROVIDER_PORT`
only changes the port on your host, so step 4 stays `http://provider:3030` even if you ran
`PROVIDER_PORT=3031`. The base URL takes no path and no trailing slash — Karaoke Eternal appends
`/api` itself.

Save, then open the provider's **Songs** section and tick **Enabled**.

To check the exact call Karaoke Eternal makes, run this from inside its container:

```bash
docker compose exec karaoke-eternal wget -qO- http://provider:3030/api
# {"name":"Archive.org Karaoke","auth":{"versions":[0]},"types":{"song":{"versions":[0]}}}
```

The provider indexes the default collection (1,633 MP3+G pairs) in the background at startup;
`/health` shows how many are ready:

```bash
curl -s http://127.0.0.1:3030/health
# {"status":"ok","provider":"Archive.org Karaoke","collections":1,"songs":1633}
```

## 5. Try it

Search a song in Karaoke Eternal (e.g. `kryptonite`), pick an archive.org result, and it downloads in
the background. Two files land in `./media/` — `Artist - Title.mp3` and `Artist - Title.cdg` — and
Karaoke Eternal indexes them as a normal MP3+G library song as soon as the download finishes.

## Add more collections

`ARCHIVE_URLS` takes a comma- or newline-separated list of archive.org item URLs or identifiers:

```bash
# .env
ARCHIVE_URLS=https://archive.org/download/ModernRockPopKaraokeCollection1630,https://archive.org/details/AnotherKaraokeItem
```

Only files that come as a matching `.mp3` + `.cdg` pair are offered; everything else in the item is
ignored. Each collection is cached in memory and refreshed every six hours (`CATALOG_TTL_MS`).

## Use your own folder instead of `./media`

The volume lines are identical in both services: the host folder on the left, `/mnt/karaoke` on the
right. Point both left sides at your existing library:

```yaml
  karaoke-eternal:
    volumes:
      - ./data:/config
      - "D:/Karaoke:/mnt/karaoke"   # your library, not ./media

  provider:
    volumes:
      - "D:/Karaoke:/mnt/karaoke"   # same host folder, same container path
```

`docker compose up -d` after the edit. Two rules:

- **The container path stays `/mnt/karaoke`.** The provider writes there and reports that absolute
  path, so Karaoke Eternal must see the same folder at the same path. Only the left side changes.
- **Use an absolute host path and quote it** (Windows drive letters contain a colon).

To *add* a second folder next to `./media`, mount it in the `karaoke-eternal` service only and add it
in **Media Folders**. That folder is a normal library; the provider still downloads into
`/mnt/karaoke`.

## What survives a restart

| What | Where | Survives restart / rebuild? |
| --- | --- | --- |
| Users, passwords, preferences, media folders, providers, library index | `./data/database.sqlite3` | yes |
| Downloaded songs (`.mp3` + `.cdg`) | `./media/` (or your mounted folder) | yes |
| In-flight downloads, job queue, collection index | provider process memory | no — the files stay if they were already written |
| Containers, logs | Docker | no |

By default both are **bind mounts to folders next to `docker-compose.yml`**, not Docker-managed
volumes, so `docker compose down`, `up`, `--build` and image updates never touch them — only deleting
the folders does. `docker compose down -v` removes named volumes, not these. Backup = copy `data/`
and your media folder.

## Useful commands

```bash
docker compose ps                 # are both containers up?
docker compose logs -f provider   # download and index logs
docker compose logs karaoke-eternal | grep "probing provider"   # URL the UI actually submitted
# PowerShell: docker compose logs karaoke-eternal | Select-String "probing provider"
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

- `Provider is unreachable: fetch failed` → step 4 is not `http://provider:3030`.
- `Downloaded file path is not inside a configured library path` → step 3 is missing; add
  `/mnt/karaoke` and rescan.
- Search returns nothing → check `docker compose logs provider` for `archive collection indexed`;
  archive.org may be slow or the collection URL may be wrong.
- `port is already allocated` → change `KARAOKE_PORT` / `PROVIDER_PORT` as shown in step 1.
- `EACCES` in provider logs → `PUID`/`PGID` in `.env` must match the owner of `./media`.

Full documentation: [README.md](./README.md).
