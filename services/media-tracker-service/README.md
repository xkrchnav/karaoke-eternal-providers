# Karaoke Eternal media tracker

A standalone service that keeps a content-fingerprint index of a karaoke media folder, lets an admin
curate filenames through a mobile-first web UI, and feeds both providers so they can hide songs that are
**already downloaded**.

It never opens the Karaoke Eternal database. The tracker only observes and renames files in the media
folder; Karaoke Eternal picks curated files up through its own normal library scan. That makes the
tracker independent of Karaoke Eternal's schema, version and internals — and it means the worst failure
mode is a badly named file, never a broken library database.

```text
                              ┌─────────────────────────────┐
  MEDIA_ROOT ──scan/fingerprint──▶  tracker SQLite state    │
       ▲                      │  units · queue · audit      │
       │ curated renames      └──────────────┬──────────────┘
       │                                     │
  /admin (React SPA) ◀──approve──────────────┘
                                             │
  providers ◀── GET /api/tracked/original-names ──┘
```

---

## Contents

- [What it does](#what-it-does)
- [Why the tracker never touches Eternal](#why-the-tracker-never-touches-eternal)
- [Quick start](#quick-start)
- [Admin curation workflow](#admin-curation-workflow)
- [Auto-approval and blocklist](#auto-approval-and-blocklist)
- [Provider dedupe feed](#provider-dedupe-feed)
- [Mobile UI](#mobile-ui)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Development](#development)
- [Tests](#tests)
- [Safety and recovery](#safety-and-recovery)
- [Troubleshooting](#troubleshooting)

---

## What it does

1. **Scans** `MEDIA_ROOT` every `SCAN_INTERVAL_MS` (default 5 minutes). Supported files are
   fingerprint by content (`size + first chunk + last chunk`, SHA-256), never by mtime.
2. **Groups** files into logical units: single media files (`.mp4`, `.mkv`, …) and audio + sidecar
   pairs (`.mp3` + `.cdg`, …). Ambiguous or incomplete groups are reported as issues instead of being
   guessed.
3. **Queues** every new unit for the admin, pre-filling artist and title parsed from the filename with
   Karaoke Eternal's own parser rules.
4. **Renames** a unit to `{artist} - {title}.{ext}` when an admin approves it (or when the artist is
   known and auto-approval is enabled). Both halves of a pair always get the same base name. Without an
   admin account (or `UNSAFE_ANONYMOUS=true`) nothing is ever renamed.
5. **Serves** `GET /api/tracked/original-names` so the YouTube and archive.org providers can hide
   search results that are already in the library — including after a curated rename, because the
   original names are preserved forever. Setting `TRACKER_FEED_TOKEN` protects it with a bearer token.

It does **not** download, convert, delete or move files between folders, and it does not write to
Karaoke Eternal's database.

---

## Why the tracker never touches Eternal

The first implementation of this service reconciled renamed files directly in Karaoke Eternal's SQLite
database (`media.relPath`, `songs`, `artists`). That solved the "renamed file disappears from the
library" problem, but it coupled the tracker to an undocumented schema, to Eternal's scanner timing and
to a second writer in the same database. It also produced a large, conflict-prone change set.

The current design is deliberately smaller:

- **Karaoke Eternal is the only writer of its database.** The tracker never opens it, so it cannot
  corrupt favorites, playlists or the library index.
- **The filesystem is the integration point.** After a curated rename, Karaoke Eternal's next normal
  library scan sees the new filename, re-parses artist/title and updates the library exactly as if an
  admin had renamed the file by hand.
- **The provider dedupe feed is independent of Eternal.** Providers only need normalized names.
- **Fewer moving parts:** no schema discovery, no `BEGIN IMMEDIATE` transactions against a live
  application database, no write gates, no repair reports.

Trade-off: if Karaoke Eternal is configured to watch the folder but its scan interval is long, it may
take a while to notice a curated rename. That is the same behavior as any manual rename.

---

## Quick start

The easiest way is the repository's stack (Karaoke Eternal + both providers + the tracker):

```bash
cd stack
cp .env.example .env
mkdir -p data media
# 1. Generate an admin hash (run once, on the host):
cd ../services/media-tracker-service
npm ci
npm run tracker:hash-password -- --password 'your admin password'
# 2. Put the hash and a session secret into stack/.env.
#    The hash contains "$"; double them:
#      TRACKER_ADMIN_PASSWORD_HASH=$$argon2id$$v=19$$...
#      TRACKER_SESSION_SECRET=<a long random string>
#    Optionally protect the provider feed (the stack passes it to both providers):
#      TRACKER_FEED_TOKEN=<a random string, at least 16 characters>
cd ../../stack
docker compose up -d
```

Open <http://localhost:4300/admin/> and log in. On the first scan the queue stays empty for a moment
while the scanner fingerprints the library; new files then appear under **Queue**.

Running the service on its own:

```bash
cd services/media-tracker-service
npm ci
cp .env.example .env               # set MEDIA_ROOT, TRACKER_DB_PATH, admin vars, feed token
npm run build
npm start                          # http://localhost:4300
```

The tracker needs a persistent `TRACKER_DB_PATH` and a **read-write** `MEDIA_ROOT` (it writes curated
renames there). It never needs access to `Karaoke Eternal`'s data folder. Treat `TRACKER_DB_PATH` as
data, not as a cache: a rescan cannot restore everything in it (see
[Safety and recovery](#safety-and-recovery)).

If you run Docker only, generate the admin hash from the built image instead of `npm ci`:

```bash
cd stack
docker compose run --rm media-tracker node dist/cli/hashPassword.js --password 'your admin password'
```

### Upgrading from the PR #6 preview

The first implementation (PR #6) used the same `PRAGMA user_version = 1` but a different schema. On the
first start the new service detects it and rebuilds it in place (migration v2):

- tracked units, files, rename events, scan runs and scanner issues are kept;
- `status = 'unlinked'` becomes `active`, and the Eternal-only `eternal_*` / `*_abs_path` columns are dropped;
- the curation tables (`curation_queue`, `known_artists`, `locks`) are created;
- legacy rename events are attributed to `scanner` (they were Eternal reconciliation entries).

Back up `TRACKER_DB_PATH` before upgrading anyway. Downgrading to the PR #6 image after the migration is
not supported. If you prefer a clean index, stop the tracker, delete the tracker database/volume and
restart; the next scan tracks every file again under its current name. Files already renamed on disk
stay renamed, but their pre-curation names are lost (so the providers may offer those songs again), and
so are the curation decisions and the known artists.

---

## Admin curation workflow

1. **A new unit appears in Queue** (or is auto-approved; see below) after the next scan.
2. The card shows the original filename(s), a `single`/`pair` badge, and the parsed artist/title.
3. The admin corrects the artist and/or title and presses **Approve**. **Skip** leaves the file alone
   and moves the card out of the queue; the queue offers **Undo** right after a skip, and the
   **Skipped** page lists skipped items so any of them can go back to the queue.
   The artist field is an autocomplete over the artists the tracker already knows (approved before,
   the same list used for auto-approval). Matching is case- and accent-insensitive: an artist whose
   whole name appears in the field is a complete match and is listed first, the longest complete name
   first; other artists follow when the longest contiguous substring they share with the value
   reaches `ARTIST_SUGGEST_MIN_CHARS` (default 3) characters, longer substrings first. So
   "Nohavica karaoke" offers "Nohavica" before "Jaromír Nohavica", and a pre-filled full artist name
   from a filename still finds the canonical spelling. Shorter input only matches names starting with
   it. The list is ranked the same way for the artist the card pre-fills from the filename, and
   clearing the field lists every known artist. A small **×** clears either
   field, and the double-arrow button swaps artist and title for downloads whose filename order is
   reversed. A spelling that normalizes to an existing artist is reused automatically, and a likely
   typo shows a “did you mean” hint. Manual entry is always allowed.
4. The card previews the exact file name(s) an approval would write, following the fields as you type
   (known-artist spelling, the filename rules below and the length cap applied). The preview reserves
   nothing; the approval checks everything again. Approving renames:
   - single file → `{artist} - {title}.{extension}`, in the **same folder**;
   - pair → both files get the **same base name**, differing only by extension.
5. The card moves to **Approved** with the approved names, reviewer and timestamp. **Re-open** moves it
   back to the queue without losing the approved history.
6. A decision belongs to the exact files that were reviewed. Moving or renaming a curated unit outside
   the tracker keeps its decision, but if one file of a pair changes (for example a corrected `.cdg`)
   the item goes back to the queue with a note. A unit that shares a file with other tracked media in
   a way the scan cannot resolve, or new media that shares a file with other new media (a copied
   `.cdg`), is reported under **Issues** as a conflict; units parked as conflict or incomplete return
   to the queue once the scan sees them complete again.

Filename rules:

- `/ \ : * ? " < > |` become spaces (configurable with `FILENAME_FORBIDDEN_CHARS`);
- repeated whitespace and repeated ` - ` separators collapse;
- diacritics are preserved (`Beyoncé` stays `Beyoncé`);
- leading/trailing spaces and dots are removed;
- an empty result is rejected instead of creating an invalid filename;
- the base name is capped at `FILENAME_MAX_LENGTH` UTF-8 bytes (default 180).

Safety checks before any rename:

- the unit is `active` (not missing, conflicted or incomplete);
- every tracked file is still a regular file (symlinks are refused) in a folder that really resolves
  inside `MEDIA_ROOT`, and its content fingerprint (size + first and last chunk) still matches the
  scanned unit, so an edited or replaced file is refused even when its size is unchanged;
- the target filename does not already exist, is not used by another tracked unit, and is not claimed
  by another approval that is still running;
- one approval at a time per unit (advisory lock in SQLite, 60 s TTL);
- renames never replace an existing file: the new name is created as a hard link (which fails when the
  name is taken) and the old name is removed only after checking that it still holds the same file
  (device + inode). Where the filesystem has no hard links, the tracker checks the name and renames,
  one rename at a time inside the process;
- case-only renames (`song.mp3` → `Song.mp3`) go through a temporary `.tracker-tmp` name so they work
  on Windows/macOS;
- pairs are renamed sidecar first, audio second; a failure rolls back every completed rename. Rollback
  only moves back a file that is still the one it renamed, and never over a file that now uses the old
  name.

On POSIX a backslash is an ordinary filename character, not a folder separator: a file such as
`AC\DC - Song.mp4` is tracked under its real name and can be approved (the curated name replaces the
backslash like any other forbidden character).

Renames are recorded in `rename_events` (`performed_by = admin username`, `auto`, or `scanner` for a
move done outside the tracker).

If approval fails, the item stays **pending** with the error in its notes and an inline message in the
UI. Nothing is renamed.

While the admin UI is disabled (no `TRACKER_ADMIN_PASSWORD_HASH` and `UNSAFE_ANONYMOUS` is not `true`),
the media folder is read-only for the tracker: approval answers `503` and auto-approval does not run.
Scanning, the queue and the provider feed keep working.

---

## Auto-approval and blocklist

When a new unit is scanned, `AUTO_APPROVE_KNOWN_ARTISTS=true` (default) checks whether its parsed artist
was approved before:

- `known_artists` stores the normalized artist key, the display casing from the **first** approval, and
  an approval counter;
- if the artist is known and **not** in `AUTO_APPROVE_BLOCKLIST`, the unit is queued as
  `auto_approved` and the normal approval flow runs immediately with the stored display casing;
- if the rename fails (collision, missing file, …), the item falls back to `pending` with
  `auto-approval failed: …` in its notes — it never disappears from review;
- the default blocklist is `unknown,various,various artists`; blocklisted artists are never
  auto-approved, but an admin can still approve them manually.

Auto-approval only skips the human click. It runs exactly the same verification, locking, collision
checks and rollback as a manual approval.

Auto-approval only runs while curation is enabled (an admin account, or `UNSAFE_ANONYMOUS=true`).
Without one, new units wait in the queue even when the tracker database still remembers their artist,
and `/health` reports `autoApproveKnownArtists: false`.

Manage known artists under **Settings** in the admin UI (delete an entry to stop future auto-approval
for that artist).

---

## Provider dedupe feed

`GET /api/tracked/original-names` returns every tracked unit whose files still exist:

```json
{
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "units": [
    {
      "trackedMediaId": 1,
      "mediaKind": "pair",
      "status": "active",
      "originalFilename": "old messy name.mp3",
      "currentFilename": "Artist - Song.mp3",
      "originalSidecarFilename": "old messy name.cdg",
      "currentSidecarFilename": "Artist - Song.cdg",
      "originalArtist": null,
      "originalTitle": null,
      "currentArtist": "Artist",
      "currentTitle": "Song",
      "artistTitleKeys": ["artist\nsong"],
      "filenameKeys": ["old messy name mp3", "old messy name", "artist song mp3", "artist song"]
    }
  ]
}
```

- **Original names are immutable** and always present, even after an approval renamed the file. This is
  what lets providers keep hiding a song after curation.
- Units with `status = "missing"` are omitted: a stale row must not hide a search result for a file
  that no longer exists.
- Both providers normalize their search results with the same `normalizeLookupKey` algorithm and match
  `artistTitleKeys` / `filenameKeys`. An empty `MEDIA_TRACKER_URL` disables the filter; an unreachable
  tracker, or one that refuses the provider's token, degrades to unfiltered search (one warning per
  cache period).
- With `TRACKER_FEED_TOKEN` set, every `/api/tracked/*` request needs
  `Authorization: Bearer <token>`; a missing or wrong token gets `401` with `WWW-Authenticate: Bearer`.
  Providers send their `MEDIA_TRACKER_TOKEN` setting, which must be the same value. The token is
  compared in constant time (SHA-256 digests of both values), so its length does not leak either.
- Without `TRACKER_FEED_TOKEN` the feed is open to anyone who can reach the tracker port, and the
  tracker logs a warning at startup. That is only acceptable on a trusted internal network.

`GET /api/tracked/lookup` and `/api/tracked/by-fingerprint` expose the same information for one unit
(ops/debugging), including the curation status, behind the same token.

---

## Mobile UI

The admin UI is a Vite + React 18 + TypeScript SPA at `/admin/`, styled with Tailwind CSS:

- **Dark by default** (karaoke venue lighting), light mode toggle persisted in `localStorage`;
- **bottom tab bar** on phones: Queue · Approved · Skipped · Issues · Settings · Logout (no Logout when
  `UNSAFE_ANONYMOUS=true`);
- **card layout** with 44 px minimum tap targets, clear (×) buttons for artist and title, a swap
  artist/title action and a sticky action bar for Approve/Skip;
- **rename preview** on queue cards: the exact file name(s) an approval would write, and a clear
  message when the typed name cannot be used;
- **Skip with Undo**: right after a skip the queue offers Undo, which puts the item back;
- **polling every 10 s** on Queue and Issues while the tab is visible, paused when hidden;
- **offline-tolerant**: the last successful response stays visible with a “reconnecting…” banner if
  the network drops;
- **approved tab** with search and 100-per-page pagination;
- **skipped tab** listing skipped items; any of them can be returned to the queue;
- **issues tab** for conflict/incomplete units and scanner issues;
- **Rescan library** action that starts a full scan and shows how the last scan went;
- **settings tab** for auto-approval state, blocklist, the autocomplete threshold and known artists.

The SPA uses cookie sessions (`HttpOnly`, `SameSite=Strict`, scoped to `/admin/api`; see
[Admin sessions](#admin-sessions)) and sends `X-Requested-With: XMLHttpRequest` on every mutating
request as a second CSRF defense. With `UNSAFE_ANONYMOUS=true` no session cookie is issued and the
login screen is bypassed.

---

## Configuration

All values are environment variables. Defaults are shown; invalid values make the service fail fast.

### Folders and scanning

| Variable | Default | Description |
| --- | --- | --- |
| `MEDIA_ROOT` | `/media` | Karaoke Eternal's media folder. Scanned recursively and written to for curated renames. |
| `TRACKER_DB_PATH` | `/data/media-tracker.sqlite` | Tracker SQLite database. Keep it on a persistent volume and back it up; a rescan cannot restore it (see [Safety and recovery](#safety-and-recovery)). |
| `SCAN_INTERVAL_MS` | `300000` | Delay between scans (1 s – 24 h). |
| `FINGERPRINT_CHUNK_BYTES` | `65536` | Bytes hashed at the start and end of each file. |
| `SINGLE_FILE_EXTS` | `.mp4,.mkv,.webm,.avi,.mov,.m4v` | Comma-separated, leading dot required. |
| `PAIRED_AUDIO_EXTS` | `.mp3,.ogg,.wav,.flac,.m4a` | Audio half of an MP3+G-style pair. |
| `PAIRED_SIDECAR_EXTS` | `.cdg` | Lyric sidecar half of a pair. |

### API and admin

| Variable | Default | Description |
| --- | --- | --- |
| `API_PORT` / `API_HOST` | `4300` / `0.0.0.0` | HTTP listener. |
| `TRACKER_FEED_TOKEN` | *(unset)* | Bearer token required on `/api/tracked/*` (the provider feed and lookups); at least 16 characters, no whitespace. Set the same value as `MEDIA_TRACKER_TOKEN` in both providers. Unset ⇒ the feed is open and a warning is logged at startup. |
| `TRACKER_ADMIN_USERNAME` | `admin` | Admin login name. |
| `TRACKER_ADMIN_PASSWORD_HASH` | *(unset)* | argon2id PHC string. Unset ⇒ admin UI disabled (`/admin` → 503) and nothing is renamed, not even by auto-approval; scanning/feed still work. |
| `TRACKER_SESSION_SECRET` | *(unset)* | HMAC secret for session JWTs, ≥ 32 chars. Required with the hash above. |
| `TRACKER_SESSION_TTL_MS` | `28800000` (8 h) | Idle session lifetime; activity slides it forward, never past the absolute limit below. |
| `TRACKER_SESSION_ABSOLUTE_TTL_MS` | `86400000` (24 h), or `TRACKER_SESSION_TTL_MS` if larger | Hard limit of a session after login, however active (60 s – 30 days, never below `TRACKER_SESSION_TTL_MS`). |
| `TRACKER_SESSION_COOKIE_NAME` | `tracker_session` | Cookie name. |
| `TRACKER_SECURE_COOKIES` | `false` | Set `true` when TLS is terminated in front of the tracker. |
| `UNSAFE_ANONYMOUS` | `false` | **Unsafe.** Skip the login: every `/admin` request acts as the synthetic `anonymous` admin. Credentials and session settings are ignored. Trusted networks only. |

Generate the password hash with the bundled CLI:

```bash
npm run tracker:hash-password -- --password 'your admin password'
# or: TRACKER_PASSWORD='...' npm run tracker:hash-password
```

The hash is a PHC string containing `$` characters. In a Docker Compose `.env` file, double every `$`
(`$$argon2id$$v=19$$...`) so Compose does not treat it as interpolation. Single quotes around the
doubled value also work; an unescaped single `$` is consumed by Compose and cannot be recovered.

#### Admin sessions

The session cookie is `HttpOnly`, `SameSite=Strict`, `Secure` when `TRACKER_SECURE_COOKIES=true`, and
scoped to `Path=/admin/api`, so the browser never sends it to other paths of the same host. Each signed
token names a server-side session that the tracker keeps in memory:

- **Logout** revokes the session, so a copied cookie stops working at once. It also clears a cookie
  that older versions scoped to `/`.
- Activity slides the token forward by `TRACKER_SESSION_TTL_MS`, but never past
  `TRACKER_SESSION_ABSOLUTE_TTL_MS` after the login; then the admin has to log in again.
- At most 50 sessions are kept; a login beyond that signs out the oldest session.
- **Restarting the tracker signs every admin out.** Sessions are not stored on disk, so a new password
  hash or session secret (both need a restart) takes effect for everyone at once.

#### Anonymous mode (unsafe)

`UNSAFE_ANONYMOUS=true` disables the login for `/admin` entirely. Every request is treated as the
synthetic `anonymous` admin: no credentials are checked, no session cookie is issued, and
`TRACKER_ADMIN_PASSWORD_HASH` / `TRACKER_SESSION_SECRET` are ignored even when configured. Curated
renames are still recorded in the audit trail with `performed_by = anonymous`, and mutating requests
still require the `X-Requested-With: XMLHttpRequest` header.

This is named `UNSAFE_` for a reason: anyone who can reach the tracker can approve, skip and re-open
files (and therefore rename media). Use it only on a trusted network, or behind a reverse proxy that
authenticates requests.

### Curation

| Variable | Default | Description |
| --- | --- | --- |
| `AUTO_APPROVE_KNOWN_ARTISTS` | `true` | Auto-approve new units whose parsed artist was approved before. |
| `AUTO_APPROVE_BLOCKLIST` | `unknown,various,various artists` | Normalized artist keys that never auto-approve. |
| `FILENAME_FORBIDDEN_CHARS` | `/\:*?"<>|` | Characters replaced by a space in curated filenames. |
| `FILENAME_MAX_LENGTH` | `180` | Maximum UTF-8 bytes of the base name. |
| `ARTIST_SUGGEST_MIN_CHARS` | `3` | Shortest shared substring (in characters) that suggests a known artist in the autocomplete (1–50). Longer shared substrings rank first; shorter typed text only matches names starting with it. |

`LOG_LEVEL` is `silent`, `error`, `warn`, `info` (default) or `debug`.

---

## HTTP API

Public (no session). When a feed token is configured, the `/api/tracked/*` reads need
`Authorization: Bearer <TRACKER_FEED_TOKEN>` and answer `401` without it:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Status: scan state, tracked units, pending curation, admin UI available, effective auto-approval. Never needs the token (Docker health check). |
| `GET` | `/api/tracked/original-names` | Provider dedupe feed (see above). |
| `GET` | `/api/tracked/lookup?artist=&title=&filename=&fingerprint=` | Look up one unit. |
| `GET` | `/api/tracked/by-fingerprint?fingerprint=` | Fingerprint lookup. |
| any | `/api/rescan`, `/api/reports/*` | Retired: `410 Gone` with the new location under `/admin/api` (admin session required). |

Admin (`/admin/api`, session cookie + `X-Requested-With: XMLHttpRequest` on mutations):

With `UNSAFE_ANONYMOUS=true` the session cookie is not used: `/me` and every other admin route work
without one, and `/login` returns the synthetic `anonymous` user.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/login` / `/logout` | Session cookie (`Path=/admin/api`); logout also revokes the session on the server. |
| `GET` | `/me` | Current admin session. |
| `GET` | `/queue?page=&pageSize=&search=` | Pending items. |
| `GET` | `/approved?page=&pageSize=&search=` | Approved/auto-approved items. |
| `GET` | `/skipped?page=&pageSize=&search=` | Skipped items (`/unskip/:queueId` returns one to the queue). |
| `GET` | `/issues` | Conflict/incomplete units + scanner issues. |
| `GET` | `/preview/:queueId?artist=&title=` | Rename preview: `{ artist, title, baseName, files: [{ role, currentFilename, newFilename, unchanged }] }`, with the known-artist spelling and filename rules applied. Renames and reserves nothing and does not check collisions; `400` when the name is unusable. |
| `POST` | `/approve/:queueId` | Body `{ artist, title }`; renames and returns `{ item, renamed }`. Reuses the existing artist spelling when the normalized name is already known. |
| `POST` | `/skip/:queueId`, `/unskip/:queueId`, `/reopen/:queueId` | Queue transitions. |
| `GET` | `/status` | Scan state (the same payload as `/health`). |
| `POST` | `/rescan` | Start a full library scan (`202`, or `409` if one is running). |
| `GET` | `/reports/renames?limit=` | Rename audit trail (`limit` 1–1000, default 100). |
| `GET` | `/reports/conflicts` / `/reports/incomplete` | Units and scanner issues needing a human. |
| `POST` | `/rescan/:trackedMediaId` | Trigger a full scan for a known unit. |
| `GET` | `/artists` | Known-artist suggestions for the approval autocomplete plus `minChars` (`ARTIST_SUGGEST_MIN_CHARS`). |
| `GET` | `/known-artists`, `DELETE /known-artists/:id` | Learned artists used by auto-approval. |
| `GET` | `/settings` | Auto-approval, filename and autocomplete configuration. |

`/admin/*` serves the SPA; unknown `/admin/api/*` paths return JSON 404s so the SPA fallback never
returns HTML to a fetch call.

---

## Development

```bash
npm ci
npm run dev            # tsx watch, tracker on :4300
npm run dev:admin      # Vite dev server on :5173, proxies /admin/api to :4300
npm run typecheck      # server + SPA
npm test               # offline unit + integration tests
npm run build          # tsc + Vite build into dist/ and admin-ui/dist/
npm start              # node dist/index.js
```

Open the SPA in development at <http://localhost:5173/admin/>. Admin env vars are still required; the
Vite proxy talks to the tracker process on `:4300`.

The Docker image is multi-stage: production dependencies (installed with `--ignore-scripts`, so none of
their lifecycle scripts run), then a build stage that compiles the server and the SPA, then a slim
runtime containing only production dependencies and the two build outputs. The runtime runs as the
`node` user: `/app` stays root-owned and read-only for it, and only `/media` and `/data` belong to
`node`.

---

## Tests

`npm test` is fully offline and covers:

- scanner classification, fingerprints, pairing, issue detection, symlinks and backslashes in POSIX
  file names;
- config validation (including the feed token), filename sanitization, case-only rename handling;
- rename executor: no-replace moves (occupied targets, the no-hard-link fallback, replaced sources,
  filesystems that number every link separately), ordering and rollback (injected failure points);
- argon2id hashing, JWT signing/verification, session refresh, revocation, the absolute session
  lifetime and restarts;
- curation: single/pair approvals, collisions, missing or changed files, folders outside the media
  root, competing target names, locks, skip/unskip/reopen, auto-approval, blocklist, failed-approval
  fallback, known artists, no renames while curation is disabled;
- the HTTP API: auth, CSRF, the feed token, the retired public routes (`410`), admin status, rescan
  and reports, rename preview, skipped list, logout revocation, queue/approve, SPA fallback,
  disabled-admin 503, anonymous mode;
- an in-place upgrade of a legacy PR #6 database (units/files/audit preserved, `unlinked` mapped to
  `active`, Eternal-only columns removed);
- end-to-end service scans: queue creation, original-name preservation after approval, missing-unit
  exclusion from the feed, external renames, duplicate conflicts, incomplete pairs, partial pair
  matches, conflicts returning to the queue, read-only media while curation is disabled, idempotent
  rescans.

No test touches the network or a real Karaoke Eternal database.

---

## Safety and recovery

- The tracker **never deletes** a file or a row. Deleting media outside the tracker is detected as a
  `missing` unit (audit rows are kept).
- The tracker only writes filenames inside `MEDIA_ROOT` (same directory as the source file). It never
  moves files between folders, never changes extensions and never writes outside `MEDIA_ROOT`.
- A curated rename never replaces an existing file (hard link to the new name, then removal of the old
  name; see [Admin curation workflow](#admin-curation-workflow)). Without an admin account the tracker
  writes nothing at all.
- Always back up the media folder before a bulk curation session.
- **The tracker database is not disposable.** It holds the immutable original names (the providers keep
  hiding a curated song through them), the curation decisions and the known artists. A rescan only
  rebuilds tracking of the files as they are now: renamed files come back with their curated names as
  new "original" names, and everything is queued again. Back it up: stop the tracker and copy the
  folder that holds `TRACKER_DB_PATH` (`/data` in Docker).
  [Data, backup and recovery](../../stack/README.md#4-data-backup-and-recovery) in the stack README has
  the full procedure.
- If a pair rename fails mid-way, the service rolls back. If the process is killed during a rename, a
  file can be left under both its old and its new name (two hard links to the same data), or one half
  of a pair can be renamed: inspect the directory, remove the extra name or rename the remaining half
  manually. The next scan reports the group as conflict/incomplete instead of guessing.
- Restarting the tracker signs every admin out (sessions live in memory). Rotating
  `TRACKER_SESSION_SECRET` or the password hash needs a restart, so it applies to everyone at once.
- Set `TRACKER_FEED_TOKEN` (and the same `MEDIA_TRACKER_TOKEN` in both providers) whenever the tracker
  port is reachable from outside a trusted network; otherwise anyone who reaches it can list the
  library.
- `UNSAFE_ANONYMOUS=true` removes the login for `/admin`; restrict the tracker port to a trusted
  network or put an authenticating reverse proxy in front of it.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `/admin` returns 503 | Set `TRACKER_ADMIN_PASSWORD_HASH` **and** `TRACKER_SESSION_SECRET` (≥ 32 chars), or set `UNSAFE_ANONYMOUS=true` for a login-free UI, then restart. Until then the tracker renames nothing, not even known artists. |
| `/admin` has no login screen | `UNSAFE_ANONYMOUS=true` is set. Unset it to require credentials, or keep the tracker on a trusted network. |
| Every admin was logged out | The tracker restarted (sessions live in memory), the session reached `TRACKER_SESSION_ABSOLUTE_TTL_MS`, or 50 newer logins pushed it out. Log in again. |
| `Fatal: table rename_events has no column named performed_by` | The container is still the old PR #6 build. Rebuild/pull the new tracker image; the legacy database is migrated automatically on the next start. (Deleting the tracker volume also starts clean, but loses the original names and decisions.) |
| Login always fails | The hash must be argon2id and passed unmangled. In Compose `.env`, double the `$` characters. |
| Queue is empty on first start | The first scan runs in the background. Check `/health` (`lastScan`), `docker logs`, and `LOG_LEVEL=debug`. |
| A file never appears | Its extension is not in the configured lists, or it is a lone `.mp3`/`.cdg` reported under Issues. |
| Approve says “the files changed since the last scan” | A file was edited or replaced after the scan (even with the same size). Rescan the library, then review the item again. |
| Approve says “a file with the curated name already exists” | Another file already uses that name (checked again at the moment of renaming; nothing is replaced). Move that file away or choose another title. |
| Approve says “another approval … is already working” | A stale lock exists (60 s TTL). Wait a minute or rescan; check for two tracker containers. |
| `/api/rescan` or `/api/reports/*` answers 410 | They moved behind the admin session: `POST /admin/api/rescan` and `GET /admin/api/reports/*`, or **Rescan library** in the UI. |
| The provider still shows an owned song | The provider caches the feed (`MEDIA_TRACKER_CACHE_TTL_MS`, default 60 s). Check `/api/tracked/original-names` (with the feed token, if one is set), then the provider logs. |
| The provider logs `media tracker unavailable` with `HTTP 401` | `TRACKER_FEED_TOKEN` is set but the provider's `MEDIA_TRACKER_TOKEN` is missing or different. Use the same value; until then searches are unfiltered. |
| Songs with favourite stars lost their stars after rename | Renaming a file makes Karaoke Eternal treat it as a new song on its next scan. Keep favourites on the **original** name: approve the original spelling, or re-star after the scan. The tracker cannot preserve Eternal song IDs without touching its database. |
| Container cannot write to `/media` | `PUID`/`PGID` must match the host folder owner; the tracker writes curated renames. |
| `SQLITE_BUSY` in the logs | Two tracker processes share `TRACKER_DB_PATH`. Run one. |

Logs are JSON lines on stdout. See also [`DESIGN.md`](./DESIGN.md) for the schema and the rename
algorithm, and [`../../stack/README.md`](../../stack/README.md) for the Compose stack.
