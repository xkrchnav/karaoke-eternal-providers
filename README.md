# Karaoke Eternal Providers

[![CI](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/xkrchnav/karaoke-eternal-providers/actions/workflows/ci.yml)

Search YouTube and archive.org from inside [Karaoke Eternal](https://www.karaoke-eternal.com/), then
queue a result to add it to your karaoke library.

- **YouTube provider** downloads the video as an MP4.
- **Archive.org provider** downloads MP3+G karaoke songs (an MP3 with its CDG lyrics file).
- **Media tracker** (optional to use, included in the stack) helps tidy filenames and hides songs that
  are already in your library from search results.

The quickest way to get everything running is the included Docker Compose stack: Karaoke Eternal,
both providers, the media tracker and one shared library. You do not need Node.js, yt-dlp or ffmpeg
on the host; the containers include what they need.

## Quick start

You need Docker with Docker Compose v2 and an internet connection. The stack includes the latest
Karaoke Eternal; providers require Karaoke Eternal v2.1.0 or newer.

### 1. Start the stack

```bash
git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
cd karaoke-eternal-providers/stack
cp .env.example .env
mkdir -p data media
docker compose up -d
docker compose ps
```

On Windows PowerShell, use `Copy-Item .env.example .env` and `mkdir data, media` instead of the
`cp` and `mkdir -p` commands. The first start pulls the images and can take a few minutes.

### 2. Add the karaoke folder

Open <http://localhost:8080>, create the Karaoke Eternal admin account, then go to **Account →
Preferences → Media Folders** and add:

```text
/mnt/karaoke
```

Let the library scan finish. Use `/mnt/karaoke` exactly as written: it is the folder's path *inside*
the containers, not `./media` or a path on your computer. Add it before your first download,
otherwise Karaoke Eternal will not import the finished song.

### 3. Add the providers

Go to **Account → Preferences → Providers** and use **Add Provider** for each entry below.

| Provider | Provider URL | API key |
| --- | --- | --- |
| YouTube | `http://provider:3030` | `API_KEY` from `.env`, or blank if you left it empty |
| Archive.org | `http://provider-archive:3030` | the same `API_KEY` |

Use these service names, not `localhost`. Karaoke Eternal contacts the providers from inside its own
container, where `localhost` means Karaoke Eternal itself. After adding each provider, open its
**Songs** section, tick **Enabled**, and allow searches. **Always** is fine if you want both providers
to appear in every search.

### 4. Search and queue a song

Search from Karaoke Eternal and choose a result from either provider. The provider downloads it into
the shared library folder (`stack/media` by default), and Karaoke Eternal adds it to the queue when
the download is complete.

To stop the stack, run `docker compose down` from `stack/`. Your songs and settings remain on disk.

### Already have a karaoke library?

The stack runs its own Karaoke Eternal instance, so stop any other instance using port 8080 first.
Then point it at your existing folders in `stack/.env`:

```dotenv
KARAOKE_MEDIA_DIR="D:/Karaoke"
KARAOKE_DATA_DIR="D:/KaraokeEternal-data"
```

`KARAOKE_DATA_DIR` holds Karaoke Eternal's accounts, settings and database; `KARAOKE_MEDIA_DIR`
holds the songs. Keep them in separate folders, never one inside the other, and quote paths that
contain spaces. Restart with `docker compose up -d` after changing the file.

If the providers cannot write to your library, set `PUID` and `PGID` to the folder owner's user and
group IDs. See [Use an existing karaoke library](./stack/README.md#use-an-existing-karaoke-library)
for details.

## Optional: curate filenames with the media tracker

The stack always runs the media tracker. It scans the shared library and lets both providers hide
songs that are already on disk, so you do not download them again. That works out of the box.

To also review and rename new files, open <http://localhost:4300/admin/>. Choose how to protect that
page below.

### Local-only option: skip the tracker login

If the tracker page is only used on this computer, and you trust everyone who can use this computer,
you can turn off its login. Add this to `stack/.env`:

```dotenv
UNSAFE_ANONYMOUS=true
```

Then apply the change:

```bash
docker compose up -d media-tracker
```

Open <http://localhost:4300/admin/> without logging in. This does more than set an empty password: it
disables admin authentication, ignores any configured credentials, and treats every request as the
anonymous admin. Anyone who can reach port 4300 can then rename files. Keep
`MEDIA_TRACKER_BIND_ADDRESS` at its default (`127.0.0.1`), and remove `UNSAFE_ANONYMOUS=true` before
making the tracker reachable from another machine.

### Password option: enable the tracker admin login

Use this for a shared computer or before exposing the tracker beyond this machine.

1. **Generate a password hash.** From `stack/`, run the tracker image's built-in tool. No local
   Node.js installation is needed. Choose your own password of at least 8 characters:

   ```bash
   docker compose run --rm --no-deps media-tracker node dist/cli/hashPassword.js --password 'choose-a-password'
   ```

   The command prints a single hash starting with `$argon2id$v=19$...`. Copy the whole value. Do not
   save or put your plain password in `.env`.

2. **Add the hash and a session secret to `stack/.env`.** If you previously added
   `UNSAFE_ANONYMOUS=true`, remove it or set it to `false`; otherwise the login stays disabled.

   ```dotenv
   TRACKER_ADMIN_USERNAME=admin
   TRACKER_ADMIN_PASSWORD_HASH=$$argon2id$$v=19$$...
   TRACKER_SESSION_SECRET=<a random string of at least 32 characters>
   ```

   Replace the hash placeholder with the output from step 1, but **double every `$`**. For example,
   `$argon2id$v=19$...` becomes `$$argon2id$$v=19$$...`. Docker Compose otherwise treats each single
   `$` as a variable. Replace the session-secret placeholder with at least 32 random characters.
   You can generate one with `openssl rand -hex 32` (Linux, macOS or Git Bash), or with this
   PowerShell command:

   ```powershell
   $bytes = New-Object byte[] 32
   [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   [BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant()
   ```

3. **Apply the change and log in.** Run:

   ```bash
   docker compose up -d media-tracker
   ```

   Open <http://localhost:4300/admin/> and sign in with `admin` and the password you chose in step 1.
   If you already had the admin open with `UNSAFE_ANONYMOUS=true`, reload it after recreating the
   tracker.

New downloads wait in **Queue**; approving one renames it to `Artist - Title` in the same folder, or
gives both halves of an MP3+G pair the same name. The tracker never deletes files, never replaces an
existing file, and never changes Karaoke Eternal's database. Karaoke Eternal picks up renamed files
on its next normal library scan.

With neither option configured, `/admin/` returns 503 and nothing is renamed, but scanning and
duplicate hiding still work. Back up both `KARAOKE_MEDIA_DIR` and the tracker's
`media-tracker-data` volume: a rescan cannot rebuild the original names, curation decisions or
history. Do not delete that volume as a fix. See
[Data, backup and recovery](./stack/README.md#4-data-backup-and-recovery) for commands.

## Configuration

All settings have working defaults. Edit `stack/.env`, then run `docker compose up -d` to apply them.
The [environment template](./stack/.env.example) documents every available value.

| Setting | Default | What it controls |
| --- | --- | --- |
| `KARAOKE_PORT` | `8080` | The port singers use to open Karaoke Eternal. |
| `KARAOKE_MEDIA_DIR` | `./media` | Folder on your computer holding the song library. |
| `KARAOKE_DATA_DIR` | `./data` | Folder holding Karaoke Eternal's accounts, settings and database. |
| `PUID` / `PGID` | `1000` / `1000` | User and group that own the media folder. Change these if the providers or tracker get permission errors. |
| `API_KEY` | empty | Shared password Karaoke Eternal sends to both providers. Set it before making the providers reachable from other machines. |
| `ARCHIVE_URLS` | one karaoke collection | Comma- or newline-separated archive.org item URLs or identifiers to search. |
| `YOUTUBE_PROVIDER_TAG`, `ARCHIVE_PROVIDER_TAG`, `MEDIA_TRACKER_TAG` | `latest` | Image versions. Set a release number instead of `latest` if you want a fixed version. |
| `TRACKER_FEED_TOKEN` | empty | Secret shared by the stack components for the tracker's library feed. Set it before exposing the tracker. |

The full option reference, including tracker auto-approval, proxy settings, timeouts and PO-token
support, is in the [stack guide](./stack/README.md#configuration).

## Everyday commands

Run these from `stack/`:

```bash
docker compose ps                         # is everything running?
docker compose logs -f                    # follow all logs
docker compose logs -f media-tracker      # follow one service
docker compose pull                       # download newer images
docker compose up -d                      # start, or apply pulled images and .env changes
docker compose down                       # stop; songs and settings are kept
```

`docker compose up -d` alone does not replace an image that is already present. Run
`docker compose pull` first when you want the newest `latest` release.

Stopping with `docker compose down` is safe. Avoid `docker compose down -v`: it removes the tracker's
state volume, including the original filenames it needs to hide already-downloaded songs.

## Troubleshooting

Run these commands from `stack/`. `docker compose ps` shows which services are running, and
`docker compose logs --tail=100` shows recent errors for all of them.

### "Port is already in use" or "port is already allocated"

Docker prints this when another program or container already uses a host port that the stack wants.
For example, `Bind for 0.0.0.0:8080 failed: port is already allocated` means port 8080 is taken.

1. **Check whether an old container is using it.** For Karaoke Eternal's port, run:

   ```bash
   docker ps --filter publish=8080
   ```

   If an old Karaoke Eternal stack is listed, stop it from the directory where that stack lives with
   `docker compose down`. If it is some other container you still need, leave it running and use a
   different port instead.

2. **Pick a free port in `stack/.env`.** For example, change:

   ```dotenv
   KARAOKE_PORT=8081
   ```

   Then apply it with `docker compose up -d` and open <http://localhost:8081> instead. If another
   program outside Docker owns port 8080, either close that program or use a different port the same
   way.

The same applies to the other host ports: `YOUTUBE_PROVIDER_PORT` (3030), `ARCHIVE_PROVIDER_PORT`
(3031), `MEDIA_TRACKER_PORT` (4300) and, if enabled, `POT_PROVIDER_PORT` (4416). Changing the
provider host ports does **not** change the provider URLs in Karaoke Eternal: still use
`http://provider:3030` and `http://provider-archive:3030`, because those addresses work inside
Docker. If you change `MEDIA_TRACKER_PORT`, open the tracker admin page on the new port.

### Other common problems

| Problem | What to do |
| --- | --- |
| Karaoke Eternal says a provider is unreachable | Use `http://provider:3030` and `http://provider-archive:3030`, not `localhost`, not the host ports, and do not add a trailing slash. Check from inside Karaoke Eternal with `docker compose exec karaoke-eternal wget -qO- http://provider:3030/api`. |
| A provider returns `401 Unauthorized` | The key in Karaoke Eternal does not match `API_KEY` in `stack/.env`. Enter the same value in the provider's settings, or leave both blank. Recreate the services with `docker compose up -d` after changing `.env`. |
| A download finishes but the song is not imported | Add `/mnt/karaoke` under **Media Folders** and rescan. The file is already in `stack/media`; no re-download is needed. |
| The tracker admin page returns 503 | The admin login is not configured. Follow [the password option](#password-option-enable-the-tracker-admin-login), or use the [local-only login-free option](#local-only-option-skip-the-tracker-login). |
| The tracker password is rejected | Regenerate the hash and copy the complete output. Double every `$` in `.env`, make sure `UNSAFE_ANONYMOUS` is not `true`, then run `docker compose up -d media-tracker`. |
| Downloads fail with a permission denied error | Set `PUID` and `PGID` in `stack/.env` to the owner of the media folder, then run `docker compose up -d`. If only the tracker cannot write its own state, see the volume ownership command in the [stack troubleshooting guide](./stack/README.md#troubleshooting). |
| A song already in the library still appears in search | Check that the tracker is running with `docker compose ps`, then check `docker compose logs -f media-tracker`. The providers cache its list for up to a minute. If the logs show `401`, make sure the stack is using one `TRACKER_FEED_TOKEN` and recreate the services with `docker compose up -d`. |
| YouTube asks you to confirm you are not a bot | Pull a newer release image first. You can also enable the optional PO-token sidecar from `stack/` with `docker compose --profile pot up -d`, then set `YTDLP_PO_TOKEN_PROVIDER_URL=http://pot-provider:4416` and `YTDLP_PROXY` in `.env` as needed and run `docker compose up -d provider`. See [stack troubleshooting](./stack/README.md#troubleshooting) for details. |
| A container name is already in use | Another Karaoke Eternal stack, or a leftover container, has that name. Stop the old stack from its own directory with `docker compose down`. Do not remove volumes to fix a name conflict. |
| A pull is denied for a provider or tracker image | Log in to GitHub Container Registry with `docker login ghcr.io` and retry `docker compose pull`. Building the images from source is also possible; see the [development guide](./DEVELOPMENT.md#run-the-stack-from-source). |
| A change to `stack/.env` has no effect | Run `docker compose up -d` to recreate affected containers; `docker compose restart` does not reload environment variables. A changed image tag also needs `docker compose pull` first. |
| Admins are signed out after restarting the tracker | This is expected. Sessions live in memory, so restarting signs everyone out; log in again. |

More answers, including restoring tracker data, are in the
[stack troubleshooting guide](./stack/README.md#troubleshooting). Provider and tracker logs are JSON
lines, so the upstream error text is preserved when you need to search for it or ask for help.

## Exposing services safely

By default only Karaoke Eternal is reachable from other machines, on port 8080. The providers, the
media tracker and the optional YouTube sidecar are published on `127.0.0.1` for use on the same
computer. Karaoke Eternal reaches the providers over Docker's private network, so you do not need to
open those ports for normal use.

If another machine must reach a provider, set `PROVIDER_BIND_ADDRESS=0.0.0.0` together with a strong
`API_KEY`, and enter that key in Karaoke Eternal. If you want to curate from a phone, set
`MEDIA_TRACKER_BIND_ADDRESS=0.0.0.0` together with the admin login and `TRACKER_FEED_TOKEN`, and put
TLS in front of it. The password and session cookie are otherwise sent unencrypted. Never expose the
tracker with `UNSAFE_ANONYMOUS=true` on an untrusted network. See
[Expose a provider or the tracker](./stack/README.md#expose-a-provider-or-the-tracker) for the exact
settings.

## Project guides

- [Stack guide](./stack/README.md) — setup, options, backups, the optional YouTube sidecar and troubleshooting
- [YouTube provider](./providers/youtube/README.md) — standalone deployment, configuration and API
- [Archive.org provider](./providers/archive/README.md) — standalone deployment, collections and API
- [Media tracker](./services/media-tracker-service/README.md) — curation workflow, matching and administration
- [Development guide](./DEVELOPMENT.md) — local development, tests, architecture and releases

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
