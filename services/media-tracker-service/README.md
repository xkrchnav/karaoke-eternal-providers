# Karaoke Eternal Media Tracker

A standalone service that keeps a [Karaoke Eternal](https://www.karaoke-eternal.com/) media library and
its SQLite database in sync with the files on disk, and lets the song providers hide songs that are
already in the library.

Karaoke Eternal indexes media by **relative path**. Rename or move a karaoke file and the next
Karaoke Eternal library scan deletes the old `media` row, inserts a new one (`mediaId` changes) and,
if the new filename parses to a different artist/title, creates a **new song** — so user favorites
(`songStars`) are lost. This service closes that gap:

- tracks every logical media unit by a **content fingerprint** (never by mtime),
- detects renames/moves — including a renamed `.mp3`/`.cdg` pair or only one of the two files,
- rewrites the matching Karaoke Eternal `media` / `songs` / `artists` rows in place, preserving
  `mediaId`, `songId` and favorites,
- exposes an HTTP API so the providers can skip songs that are already downloaded.

Everything is **safe by default**: `DRY_RUN=true` and `ETERNAL_WRITE_ENABLED=false` mean the service
scans, plans and logs, but never writes to the Karaoke Eternal database. In dry-run mode the Eternal
SQLite database is even opened **read-only**, so "no writes" is a structural guarantee, not a promise.

See [`DESIGN.md`](./DESIGN.md) for the discovered Karaoke Eternal schema, the exact SQL used, and the
full risk analysis.

---

## Contents

- [How it works](#how-it-works)
- [Supported media layouts](#supported-media-layouts)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Recommended safe rollout](#recommended-safe-rollout)
- [Manual acceptance script](#manual-acceptance-script)
- [Backup and rollback](#backup-and-rollback)
- [Tests](#tests)
- [Limitations](#limitations)

---

## How it works

```text
 MEDIA_ROOT ──scan──> fingerprint ──> tracker SQLite (tracked_media/files)
                                         │
                                         ├─ new unit ──> look up Eternal media by relPath
                                         │               ├─ found     -> link (pathId/mediaId/songId)
                                         │               └─ not found -> status "unlinked"
                                         │
                                         └─ known fingerprint at a new path ──> rename detected
                                                 └─ plan Eternal change ──> dry-run: log SQL
                                                                         └─ write mode: transaction
                                                                            + verification + commit
```

1. **Scan** (`SCAN_INTERVAL_MS`, startup, or `POST /api/rescan`) walks `MEDIA_ROOT`, classifies every
   file as a single-file unit or an audio+sidecar pair, and fingerprints the content
   (size + SHA-256 of first/last chunk; the whole file when it is small).
2. **Track**: a logical unit is identified by `unit_fingerprint = sha256("single:<fileHash>")` or
   `sha256("pair:<min>:<max>")` over the audio/sidecar hashes. Rows are never deleted; a unit that is
   no longer on disk becomes `status='missing'`.
3. **Rename**: when the same fingerprint is found under a different relative path, the service updates
   the tracker to the new paths and inserts one `rename_events` row per changed file.
4. **Reconcile** (only when the unit is linked to a Karaoke Eternal `media` row): plan and — if and only
   if writes are enabled — apply the smallest possible change:
   - path/filename only → `UPDATE media SET relPath = ?, dateUpdated = ?` (keeps `mediaId` and `songId`);
   - filename cleanup also changes artist/title → the existing `songs`/`artists` rows are updated in
     place (keeps `songId`, so favorites survive), with conservative safety checks.
5. **Serve**: the provider API exposes original/current names so the YouTube and archive.org providers
   can filter out songs that are already in the library.

The providers only need `MEDIA_TRACKER_URL` (see their READMEs). When the tracker is down, slow or
returns an error, the providers log a warning and keep serving unfiltered results — it is never a
hard dependency.

### Safety model

- `DRY_RUN=true` (default): no Eternal write is executed; planned SQL statements are logged and shown
  by the reports. The Eternal DB is opened read-only.
- `ETERNAL_WRITE_ENABLED=false` (default): a second, independent switch. Both must be off/on
  respectively (`DRY_RUN=false` **and** `ETERNAL_WRITE_ENABLED=true`) before any write happens.
- Every write is one transaction (`BEGIN IMMEDIATE`) after **re-reading and verifying** that the
  `media` row still has the expected `mediaId`, `relPath`, `songId` and normalized artist/title.
  A mismatch aborts and marks the unit `conflict` — nothing is guessed.
- Renames detected while writes are disabled stay **pending** (`rename_events.applied_to_eternal = 0`)
  and are replayed automatically by the first scan after writes are enabled (oldest pending event
  first). If the Eternal row at the recorded old path is gone, the event gets an error and nothing is
  written.
- For pairs, the new audio **and** derived sidecar paths must exist on disk before the transaction
  commits, otherwise it rolls back.
- Rows are never deleted; `songStars`, `artistStars` and `userPitches` are never modified. `mediaId`
  and `songId` never change during a rename.
- `SQLITE_BUSY` is retried with bounded backoff; a persistent lock leaves the database untouched and
  the unit marked `conflict` with the error recorded in `rename_events`.

## Supported media layouts

**Single-file media** — one file contains audio+video (`.mp4`, `.mkv`, `.webm`, `.avi`, `.mov`, `.m4v`
by default):

```text
/media/Queen - Bohemian Rhapsody.mp4
```

**Paired-file media** — one audio file plus one matching sidecar in the **same directory**, with the
same base name (case-insensitive). Sidecar extension defaults to `.cdg`; audio extensions default to
`.mp3`, `.ogg`, `.wav`, `.flac`, `.m4a`:

```text
/media/Queen - Bohemian Rhapsody.mp3
/media/Queen - Bohemian Rhapsody.cdg
```

Karaoke Eternal stores the **audio** path in `media.relPath` and derives the `.cdg` sidecar by swapping
the extension (case-insensitively). Consequences the tracker implements:

- the logical unit is tracked as one entity; renaming only the `.cdg` needs no Eternal write at all,
- renaming the audio (and its sidecar) updates `media.relPath` to the new audio path,
- an incomplete pair (only one file) and an ambiguous one (e.g. `song.mp3` + `song.ogg` + `song.cdg`)
  are reported and **never** auto-written,
- `.zip` MP3+G archives are not supported by the tracker (Karaoke Eternal can index them, but the
  tracker treats them as unsupported extensions and leaves them alone).

Unsupported extensions are ignored by the scanner.

## Requirements

- **Node.js 26 LTS or newer** (the service uses the built-in `node:sqlite`; no native modules to compile).
- A Karaoke Eternal installation whose SQLite DB is reachable, and a **readable** mount of the media
  folder(s) that Karaoke Eternal indexes.
- For writes: a **writable** mount of the directory that contains the Eternal DB (to get `-wal`/`-shm`
  too) and a backup first.

## Quick start

### With the Compose stack (recommended)

`stack/docker-compose.yml` already runs the tracker next to Karaoke Eternal and both providers:

```bash
git clone https://github.com/xkrchnav/karaoke-eternal-providers.git
cd karaoke-eternal-providers/stack
cp .env.example .env
# Point KARAOKE_DATA_DIR / KARAOKE_MEDIA_DIR at your real installation.
docker compose up -d
docker compose logs -f media-tracker
```

Then open the reports:

```bash
curl http://localhost:4300/health
curl http://localhost:4300/api/reports/renames
```

The providers in the stack are wired to `http://media-tracker:4300` by default, so a successful
tracker scan immediately starts hiding already-downloaded songs from search results.

### Standalone

```bash
cd services/media-tracker-service
npm ci
cp .env.example .env   # edit paths
npm run dev            # or: npm run build && npm start
```

### Docker

```bash
docker build -t karaoke-eternal-media-tracker:local .
docker run --rm -p 4300:4300 \
  -v /path/to/karaoke/media:/media:ro \
  -v /path/to/karaoke-eternal/data:/eternal-db \
  -v media-tracker-data:/data \
  -e DRY_RUN=true \
  -e ETERNAL_WRITE_ENABLED=false \
  karaoke-eternal-media-tracker:local
```

> `DRY_RUN=true` and `ETERNAL_WRITE_ENABLED=false` are the defaults. Do not enable writes until you
> have reviewed the planned changes and taken a backup (see [Safe rollout](#recommended-safe-rollout)).

## Configuration

All configuration comes from environment variables. Invalid values make the container fail fast.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEDIA_ROOT` | `/media` | Folder Karaoke Eternal indexes as a library; mounted read-only. Relative paths stored by Eternal are relative to this folder. |
| `ETERNAL_DB_DIR` | `/eternal-db` | Directory containing the Eternal SQLite DB (mount the directory, not only the file, so `-wal`/`-shm` are available). |
| `ETERNAL_DB_FILE` | `database.sqlite3` | Karaoke Eternal database file name inside `ETERNAL_DB_DIR`. The official image creates `database.sqlite3`. |
| `TRACKER_DB_PATH` | `/data/media-tracker.sqlite` | Tracker state database; put it on a persistent volume. |
| `SCAN_INTERVAL_MS` | `300000` | Periodic scan interval (5 min). |
| `FINGERPRINT_CHUNK_BYTES` | `65536` | First/last chunk size for the content fingerprint; files up to twice this size are hashed whole. |
| `SINGLE_FILE_EXTS` | `.mp4,.mkv,.webm,.avi,.mov,.m4v` | Comma-separated, case-insensitive, leading dot required. |
| `PAIRED_AUDIO_EXTS` | `.mp3,.ogg,.wav,.flac,.m4a` | Audio extensions that require a sidecar. Comma-separated, leading dot. |
| `PAIRED_SIDECAR_EXTS` | `.cdg` | Sidecar extensions. Comma-separated, leading dot. |
| `API_PORT` | `4300` | HTTP port. |
| `API_HOST` | `0.0.0.0` | HTTP bind address. |
| `DRY_RUN` | `true` | Plan and log Eternal changes without executing them; Eternal DB opened read-only. |
| `ETERNAL_WRITE_ENABLED` | `false` | Second write switch; writes require `DRY_RUN=false` **and** this `true`. |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info` or `debug`. |

The extension lists must not overlap; the service refuses to start if the same extension appears in
two lists (e.g. `.mp3` as both single-file and paired audio).

> **Multiple Karaoke Eternal library paths**: the tracker matches a file to Eternal by its relative
> path. If two Eternal library paths contain the same relative path, the tracker treats the unit as
> ambiguous (`unlinked`, warning) instead of guessing which row to update. Run one tracker instance
> per library, or keep relative paths unique across libraries.

## HTTP API

All responses are JSON; errors are `{"error":"..."}` with a non-2xx status.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Cheap health/status (no scan): scan state, dry-run flags, last scan counters. |
| `GET` | `/` | Plain-text endpoint index. |
| `GET` | `/api/tracked/by-fingerprint?fingerprint=...` | Look a unit up by its `unit_fingerprint`. |
| `GET` | `/api/tracked/lookup?artist=...&title=...&filename=...` | Look up by artist/title and/or filename. A `.cdg` filename resolves to the paired unit. |
| `GET` | `/api/tracked/original-names` | Every tracked unit with original/current artist, title and filenames plus normalized matching keys; consumed by the providers. |
| `POST` | `/api/rescan` | Trigger a scan now. `202 {"started":true}`, or `409` when a scan is already running. |
| `GET` | `/api/reports/renames` | Detected rename events (applied or planned), newest first. |
| `GET` | `/api/reports/conflicts` | Units and scan issues that need manual attention. |
| `GET` | `/api/reports/incomplete` | Incomplete pairs and units. |

### Lookup examples

Single-file unit:

```bash
curl "http://localhost:4300/api/tracked/lookup?filename=Queen%20-%20Bohemian%20Rhapsody.mp4"
```

```json
{
  "tracked": true,
  "trackedMediaId": 1,
  "mediaKind": "single",
  "status": "active",
  "originalFilename": "Queen - Bohemian Rhapsody.mp4",
  "currentFilename": "Queen - Bohemian Rhapsody (Remastered).mp4",
  "originalSidecarFilename": null,
  "currentSidecarFilename": null,
  "originalArtist": "Queen",
  "originalTitle": "Bohemian Rhapsody",
  "currentArtist": "Queen",
  "currentTitle": "Bohemian Rhapsody (Remastered)",
  "eternalSongId": 12,
  "eternalMediaId": 34,
  "matchedBy": "filename"
}
```

Paired unit, looked up by the `.cdg` filename:

```bash
curl "http://localhost:4300/api/tracked/lookup?filename=Queen%20-%20Bohemian%20Rhapsody.cdg"
```

```json
{
  "tracked": true,
  "trackedMediaId": 2,
  "mediaKind": "pair",
  "status": "active",
  "originalFilename": "Queen - Bohemian Rhapsody.mp3",
  "currentFilename": "Queen - Bohemian Rhapsody.mp3",
  "originalSidecarFilename": "Queen - Bohemian Rhapsody.cdg",
  "currentSidecarFilename": "Queen - Bohemian Rhapsody.cdg",
  "originalArtist": "Queen",
  "originalTitle": "Bohemian Rhapsody",
  "currentArtist": "Queen",
  "currentTitle": "Bohemian Rhapsody",
  "eternalSongId": 12,
  "eternalMediaId": 35,
  "matchedBy": "filename"
}
```

### Provider integration

Both providers accept `MEDIA_TRACKER_URL`:

```bash
# providers/youtube/.env
MEDIA_TRACKER_URL=http://media-tracker:4300
```

They fetch `/api/tracked/original-names`, cache it (`MEDIA_TRACKER_CACHE_TTL_MS`, default 60 s) and
hide search results whose normalized artist+title or filename matches a tracked unit that is not
`missing`. `MEDIA_TRACKER_TIMEOUT_MS` (default 1500) bounds each request. An empty URL disables the
integration; any tracker failure degrades gracefully to unfiltered results.

> The normalized matching rules are intentionally lossy (case, diacritics, punctuation, leading
> `A`/`An`/`The` are ignored) so `"AC/DC"`, `"AC-DC"` and `"ac dc"` match; it is a convenience filter,
> not a security boundary.

## Recommended safe rollout

1. **Back up** the Karaoke Eternal data directory. Stop the stack (or at least Karaoke Eternal) and
   copy `database.sqlite3` **plus** any `-wal`/`-shm` files:
   ```bash
   docker compose stop karaoke-eternal media-tracker
   cp -a data/database.sqlite3 data/database.sqlite3.backup
   ```
2. **Start in dry-run** (the default) and let one scan finish:
   ```bash
   curl http://localhost:4300/health
   curl http://localhost:4300/api/reports/renames
   curl http://localhost:4300/api/reports/conflicts
   curl http://localhost:4300/api/reports/incomplete
   ```
3. **Rename a test file** in the media folder, `POST /api/rescan`, and confirm the planned change in
   the reports and the `media-tracker` logs. Nothing in the Eternal DB may change (`DRY_RUN=true`).
4. **Review conflicts**: duplicate content, incomplete pairs and metadata rewrites that would affect
   shared rows are reported, not written. Fix them manually or with the suggested SQL in the logs.
5. **Enable writes** only after the reports look right, with the Eternal DB backup in place:
   ```bash
   docker compose stop media-tracker
   # edit stack/.env
   DRY_RUN=false
   ETERNAL_WRITE_ENABLED=true
   # the /eternal-db mount must be read-write
   docker compose up -d media-tracker
   ```
   The first scan after the restart **replays the renames recorded during dry-run** (oldest pending
   event first, one transaction per unit) and marks them applied in `/api/reports/renames`. If the
   Eternal row at a recorded old path disappeared in the meantime, the event carries an error and
   nothing is written.
6. **Verify** that the replay worked, then exercise the normal rename path:
   ```bash
   curl http://localhost:4300/api/reports/renames
   ```
   rename another test file, rescan, and confirm in Karaoke Eternal that the song kept its favorite
   (star) and `mediaId`/`songId`.
7. Optionally let Karaoke Eternal run its own library scan afterwards; the tracker has moved the
   `media.relPath` in place, so the scan sees the file as unchanged (the recorded `dateUpdated` is the
   file mtime) and nothing is re-created or lost.

## Manual acceptance script

```bash
# 1. Copy the Eternal DB (with the stack stopped).
cp data/database.sqlite3 data/database.sqlite3.backup

# 2. Start the tracker in dry-run.
DRY_RUN=true ETERNAL_WRITE_ENABLED=false docker compose up -d media-tracker

# 3. Rename one single-file media item.
mv "media/Artist - Song.mp4" "media/Artist - Song (Cleaned).mp4"

# 4. Trigger a scan and inspect the report.
curl -X POST http://localhost:4300/api/rescan
curl http://localhost:4300/api/reports/renames

# 5. Enable writes on the backup copy and repeat (see "Recommended safe rollout").
#    After the write mode is on, the rename is applied to media.relPath and
#    the mediaId/songId stay the same.

# 6. Pair acceptance: rename both files of an MP3+G pair.
cp "media/Artist - Song.mp3" "media/Artist - Song (v2).mp3"
cp "media/Artist - Song.cdg" "media/Artist - Song (v2).cdg"
rm "media/Artist - Song.mp3" "media/Artist - Song.cdg"
curl -X POST http://localhost:4300/api/rescan
curl "http://localhost:4300/api/tracked/lookup?filename=Artist%20-%20Song.mp3"
# Expect: tracked=true, mediaKind=pair, currentFilename="Artist - Song (v2).mp3"
```

## Backup and rollback

- **Backup**: with Karaoke Eternal (and the tracker) stopped, copy the whole directory containing
  `database.sqlite3` (or use `sqlite3 database.sqlite3 ".backup backup.sqlite3"` while it runs).
  The tracker DB itself (`/data/media-tracker.sqlite`) is disposable — deleting it only loses rename
  history and "first seen" data, never media or Eternal rows.
- **Rollback a bad write**: stop the stack and restore the backup directory:
  ```bash
  docker compose stop karaoke-eternal media-tracker
  rm -rf data && cp -a data.backup data
  ```
  Or, for a single row, use the `rename_events` report and the suggested SQL logged in dry-run. The
  tracker never deletes media rows, so restoring the DB file is always sufficient.
- **Disable writes**: set `ETERNAL_WRITE_ENABLED=false` (or `DRY_RUN=true`) and restart the tracker;
  the Eternal DB stays untouched from then on.

## Tests

```bash
cd services/media-tracker-service
npm run typecheck
npm test              # unit + offline integration tests (temp dirs, temp SQLite DBs)
npm run build
```

`npm test` never touches the network and never modifies a real Karaoke Eternal database.

## Limitations

- Rename detection requires **identical content**: a re-encoded or edited file is treated as a new
  unit (the old row becomes `missing`), not as a rename.
- Fingerprints use the first/last chunk of large files, so a change strictly in the middle of a large
  file is not detected (documented trade-off for library-scan speed).
- Metadata reconciliation is intentionally conservative: it refuses (status `conflict`) when a song
  has several `media` rows, when the new title collides with another song of the same artist, or when
  the artist row is shared with other songs. The reports show the reason and the suggested SQL.
- The tracker understands the default Karaoke Eternal MetaParser; per-folder `_kes.v2.json` parser
  templates are not evaluated, so files whose metadata depends on a custom template are reconciled as
  path-only (or reported as conflicts when normalized values would change).
- Multiple Eternal library paths must not contain the same relative path (see Configuration).
