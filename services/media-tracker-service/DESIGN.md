# Media tracker design

This document records the architecture, the tracker schema, the curation algorithm and the reasons for
the current shape of the service. `README.md` is the user manual; this file is for contributors.

## 1. Goals and non-goals

**Goals**

- Know every karaoke media unit in `MEDIA_ROOT` by content, not by path.
- Survive renames and moves done outside the tracker, including single-file renames inside a
  `.mp3` + `.cdg` pair.
- Let an admin curate filenames from a phone, with strong validation and rollback.
- Hide already-downloaded songs from both providers, even after curation renames the file.
- Stay safe: never delete media, never corrupt Karaoke Eternal's library database.

**Non-goals**

- Writing Karaoke Eternal's SQLite database (this was the previous design; it is deliberately gone).
- Downloading, converting, tagging or moving files between folders.
- Managing stars, ratings or playlists.
- Being a general-purpose file manager.

## 2. Why the tracker does not touch Eternal

Karaoke Eternal stores media paths in `media.relPath` and song/artist metadata in `songs`/`artists`.
A renamed file is invisible to Eternal until its scanner re-indexes it. The previous implementation
updated those rows directly. It worked, but:

- it depended on an undocumented schema and on Eternal's exact `normalizeStr` behavior;
- it needed two independent write gates, a plan/verify/transaction protocol, `SQLITE_BUSY` retries and
  conflict reports, because Eternal may write concurrently;
- a mistake could detach favorites (`songStars`) from songs;
- it produced a very large change set and repeated merge conflicts.

The current design uses the filesystem as the integration point:

1. The tracker renames `old.mp3` → `Artist - Song.mp3`.
2. Karaoke Eternal's normal library scan sees a new file, parses it and updates its database exactly as
   for a manual rename.
3. The tracker never opens `database.sqlite3`.

The cost is latency: Eternal notices a rename on its next scan. That is identical to an admin renaming
the file by hand and is an accepted trade-off for a much smaller, safer service.

The provider feed does not need Eternal at all: it is keyed on normalized artist/title and filenames.

## 3. Process architecture

```text
src/index.ts                 composition root: config, repo, scanner, curation, auth, HTTP, scan loop
├─ src/scanner/**            pure filesystem scan → ScanOutcome (units + issues)
├─ src/db/**                 SQLite persistence (node:sqlite), migrations
├─ src/curation/**           queue, filename planning, rename execution, approvals, locks
│  ├─ filename.ts            sanitization + target path plan (pure)
│  ├─ renameExecutor.ts      ordered no-replace renames with rollback (injectable filesystem)
│  └─ curationService.ts     workflow + on-disk verification + preview + audit trail
├─ src/auth/**               argon2id, HS256 JWTs + in-memory session store, cookies
├─ src/service.ts            scan orchestration + provider-facing read model
└─ src/api/**                provider feed (bearer token), admin routes, SPA static serving
```

The scanner has no database dependency and is deterministic for a fixed tree. The curation service is
the only module that writes to the media folder, and only while curation is enabled
(`curationEnabled(config)`: an admin password hash or `UNSAFE_ANONYMOUS=true`). The repository is the
only module that runs SQL.

## 4. Schema

Migrations live in `src/db/migrations.ts` and are versioned with `PRAGMA user_version`. Never edit a
released migration; append a new one.

Version 2 is a programmatic migration for databases created by the PR #6 preview. That implementation
also used `user_version = 1`, but its `tracked_media` table had `current_abs_path`/`eternal_*` columns
and its `rename_events` table had `applied_to_eternal`/`error` instead of `performed_by`. Because the
version number matches, a plain version-1 migration would be skipped and preparing the new statements
would fail. Version 2 detects the legacy columns, copies the useful rows into new tables, maps the
obsolete `unlinked` status to `active`, drops the Eternal-only columns, recreates the indexes and adds
the curation tables. Foreign-key enforcement is disabled only while migrations run and the connection
runs `PRAGMA foreign_key_check` afterwards.

### `tracked_media`

One row per logical unit.

| Column | Notes |
| --- | --- |
| `id` | Primary key. |
| `unit_fingerprint` | UNIQUE content fingerprint of the whole unit. |
| `media_kind` | `single` or `pair`. |
| `size_bytes_total` | Primary + sidecar size. |
| `current_rel_path`, `current_filename` | Where the primary file is now (POSIX relative path). |
| `original_rel_path`, `original_filename` | Where it was first seen. **Never updated.** |
| `current_sidecar_*`, `original_sidecar_*` | Same for the `.cdg` half of a pair. |
| `current_artist`, `current_title`, `original_artist`, `original_title` | Parsed at first sight; `current_*` follows curated names. |
| `last_mtime` | Whole seconds; diagnostics only, never used for identity. |
| `first_seen_at`, `last_seen_at` | ISO-8601. |
| `status` | `active` (complete, on disk), `missing`, `conflict`, `incomplete`. |
| `created_at`, `updated_at` | ISO-8601. |

### `tracked_media_files`

One row per physical file (1 for a single, 2 for a pair): `role` (`single`/`audio`/`sidecar`),
`file_hash` (UNIQUE), size, current/original paths and filenames, mtime. Matching a scan result to a
tracked row uses `unit_fingerprint`; a match through a single file hash is only accepted when it is
unambiguous (see section 6).

### `rename_events`

Audit trail: unit, role, old/new relative paths, `performed_by` (`scanner` for external moves, `auto`
for auto-approval, otherwise the admin username), `detected_at`. Rows are never deleted.

### `scan_runs` and `scan_issues`

Scan telemetry and the currently open incomplete/ambiguous groups. A group of files that cannot form a
complete unit has no `tracked_media` row, so its paths, detail and resolution timestamp live in
`scan_issues`. Open issues are unique by `(kind, rel_paths)`.

### `curation_queue`

One row per tracked unit (`tracked_media_id` UNIQUE): status (`pending`, `approved`, `auto_approved`,
`skipped`, `conflict`, `incomplete`), proposed and approved artist/title/filenames, auto-approval
reason, reviewer/timestamp, notes.

### `known_artists`

Normalized `artist_key` (UNIQUE), display casing from the first approval, first approval timestamp and
`approve_count`. Auto-approval consults this table.

### `locks`

`tracked_media_id` (PK), `acquired_at`, `expires_at`, `holder`. A 60-second TTL prevents two approvals
of the same unit (or an approval and a scanner pass) from touching the same files. Expired locks are
replaced by the next acquirer.

## 5. Fingerprints and identity

`file_hash = sha256("<size>:<firstChunkHash>:<lastChunkHash>")`; files up to two chunks are hashed once.
`unit_fingerprint` combines the file hashes (`pair` includes both). mtime is never part of identity, so
touching a file does not create a new unit.

Consequences:

- a content-identical move/rename keeps the same unit and is recorded as a rename;
- a re-encode or retag of a single file, or a pair whose two files both changed, becomes a new unit
  (the old one becomes `missing`);
- a pair where only one file changed (for example an edited sidecar) keeps its identity when that match
  is unambiguous, but its curation decision does not carry over (section 6);
- byte-identical duplicates in one scan cannot be disambiguated: the service tracks one unit with
  `status = conflict` and does not rename anything.

Paths are stored as POSIX relative paths. Only on Windows is `\` converted to `/`; on POSIX a backslash
is an ordinary filename character, and rewriting it would point the stored path at a different file
than the one that was fingerprinted.

## 6. Scan algorithm

```text
start scan_run
scan MEDIA_ROOT (skip symlinks, unsupported extensions)
whole match   = tracked unit with the same unit_fingerprint
partial match = tracked units that own one of the unit's file hashes (only when there is no whole match)
for each unit:
  if duplicate fingerprint in this scan → track one conflict unit; never rename
  else if whole match → continue that unit (its curation decision stays)
  else if it shares a file with another unit of this scan that is not a whole match → report a
          conflict scan issue ("shares an identical file with <other file>"); insert nothing
  else if no partial match → insert unit (active) + files; create queue entry (maybe auto-approve)
  else if exactly one tracked unit shares a file, no whole match claimed it and no other scanned unit
          shares a file with it → continue that unit, then send an approved/auto_approved/skipped
          queue row back to pending with a note
  else → report a conflict scan issue ("shares an identical file with tracked media #…"); move nothing
continue a unit:
  if it has a live approval lock → skip it (the next scan sees the curated path)
  else if paths changed → update current_*; record one rename_event per file (performed_by=scanner)
  else → touch; upsert file rows; refresh fingerprint/media kind if content changed; heal status
  queue row: pending gets the latest parsed proposal; conflict/incomplete → pending
persist scan issues; flag tracked units whose hashes appear in an issue as conflict/incomplete
mark every tracked unit not seen this scan as missing
finish scan_run
```

Status healing is deliberately conservative: a unit that is complete again becomes `active`, and a queue
row parked as `conflict` or `incomplete` returns to `pending`. A whole-unit match never re-opens an
`approved`, `auto_approved` or `skipped` row: an external move of an approved file keeps the approval
for audit; the next approval is a new decision.

A partial match is different, because a decision applies to the exact files that were reviewed. Without
this rule, different media that happens to share one byte-identical file (typically a `.cdg`) with an
approved pair could take over that pair's row, paths and approval. So a unit matched through one file
continues the tracked identity only in the unambiguous case above, and its queue row goes back to
`pending` (`the files changed after this item was approved; review it again`) with the `approved_*`
history kept. Every other overlap becomes a conflict scan issue and leaves the tracked rows' paths and
decisions alone; flagging their status as `conflict` never overwrites an approved or skipped decision.
The same applies to new media that shares a file with other new media in one scan (two pairs with a
copied `.cdg`): tracked files are unique by content, so neither is tracked, queued or auto-renamed
until one copy is replaced or removed.

## 7. Curation algorithm

### 7.1 Approval

```text
load queue item + unit
require curation enabled (admin password hash or UNSAFE_ANONYMOUS)   → 503 otherwise
require status pending (or auto_approved for the auto path)
require unit.status == active and, for pairs, a tracked sidecar
validate artist/title, build "{artist} - {title}" (sanitize, collapse, cap)
acquire lock (60 s TTL)                       → 409 if another holder
reserve the target names in this process      → 409 if a running approval already claimed one
verify tracked files against the scanned unit:
  realpath of the file's folder still inside realpath(MEDIA_ROOT)
  lstat: a regular file, not a symlink; remember device + inode
  recompute the content fingerprints; the unit fingerprint must equal the tracked one (covers size)
verify collisions:
  nothing on disk under the target name; a case-only rename skips this check, because it finds its
    own source on a case-insensitive filesystem and shares that number every name separately (CIFS
    with noserverino) report another inode for it; its second move refuses a distinct file instead
  target not used by another unit (case-insensitive)
rename, never replacing an existing name (below):
  no case-only → sidecar then audio/single; rollback completed renames on failure
  case-only    → all files via a unique ".tracker-tmp" name, then to the final name
persist in one SQLite transaction:
  update current_* paths/filenames/artist/title
  queue → approved/auto_approved + approved_* + reviewer + timestamp
  rename_events (one per moved file)
  upsert known_artists
release target reservations and lock
```

Any verification failure answers 409 and renames nothing (a changed file:
`the files changed since the last scan; rescan the library, then review this item again`).

Every move is **no-replace** (`moveNoReplace` in `renameExecutor.ts`):

1. `lstat` the source: it must be a regular file and, when the caller passes an expected identity,
   still have that device + inode.
2. `link(old, new)`. The hard link fails with `EEXIST` when the new name is taken, so nothing is ever
   overwritten; that failure answers 409 (`a file with the curated name already exists`).
3. `lstat` the old name again, check that it still has the identity read at that same path in step 1,
   then `unlink` it. If that check fails, the new link is removed again.
4. Return the identity that the **new** name reports. Later steps (the second phase of a case-only
   rename, rollback) compare against it, because some network filesystems (for example CIFS with
   `noserverino`) report a different inode number for every link of a file.

When `link` fails because the filesystem cannot create hard links (`EPERM`, `ENOTSUP`, `EXDEV`, …), the
move falls back to "check the target is free, then `rename`", serialized inside the process so two
approvals of this tracker can never both claim one name. Another process writing the same name at that
moment is not covered by the fallback.

Rollback undoes the performed moves in reverse order with the same `moveNoReplace`: a file is moved back
only while its new name still holds the exact file this batch moved, and never onto an old name that is
in use again. Steps that cannot be undone are logged and reported instead of being forced.

If the SQLite transaction fails after the files moved, the service renames every file back (best
effort), records the error in `curation_queue.notes`, keeps the item pending and returns 500.

### 7.2 Filename construction

The base name is always `{artist} - {title}`, with each part sanitized independently. The extension is
the file's current extension (case preserved). For pairs both files use the same base name; this is
non-negotiable because Karaoke Eternal will not pair an `.mp3` and `.cdg` whose base names differ.

Directories are never changed: `sub/dir/old.mp3` becomes `sub/dir/Artist - Song.mp3`. The tracker cannot
move a file between library folders, so a curated name cannot create a cross-folder collision.

Case-only changes go through a temporary name because Windows and default macOS filesystems are
case-insensitive: `song.mp3 → Song.mp3` is otherwise a no-op or a collision. Temporary names end in
`.tracker-tmp` (an unsupported media extension), so a concurrent scan cannot mistake them for media. On a
case-sensitive filesystem, a distinct file that already uses the final name makes the second phase fail
instead of being replaced.

### 7.3 Auto-approval

New unit → parse artist/title → normalize the artist key (`normalizeLookupKey`: lowercase, diacritics
folded, punctuation collapsed, leading/trailing articles removed). If the key exists in
`known_artists` and is not in `AUTO_APPROVE_BLOCKLIST`, insert the queue row as `auto_approved` and run
the exact same approval flow with `reviewer = auto` and the stored display casing. Any failure sets the
row back to `pending` and puts the reason in `notes`; auto-approval never hides an item.

Auto-approval only runs while curation is enabled. A tracker without an admin account (and without
`UNSAFE_ANONYMOUS=true`) keeps every new unit `pending`, even when a retained database still lists its
artist in `known_artists`; `/health` then reports `autoApproveKnownArtists: false`.

### 7.4 Artist suggestions and duplicate prevention

`GET /admin/api/artists` returns **only** the `known_artists` rows (display casing and normalized key),
sorted alphabetically, plus `minChars` (`ARTIST_SUGGEST_MIN_CHARS`). Library, queue and proposed names
are deliberately not suggestions: picking one must always reuse an artist the tracker has already
curated, which is also what makes auto-approval predictable. The list is small enough to send once and
filter in the SPA; it grows only when an approval adds an artist.

The SPA renders that list as an accessible combobox. Focusing it opens the list for the value it
already holds: an empty field lists every artist alphabetically, while a parsed (pre-filled) or typed
value ranks the matches with case- and diacritic-insensitive scoring:

1. an artist whose whole normalized name appears in the value is a complete match and ranks above
   partial ones, the longest complete name first, so "Nohavica karaoke" offers "Nohavica" before
   "Jaromír Nohavica";
2. other artists are listed when their longest contiguous substring with the value reaches `minChars`,
   longer substrings first;
3. remaining ties are ordered by display name, so the input list is never mutated or duplicated;
4. a value shorter than `minChars` still matches names starting with it, because a one- or
   two-character substring would match almost every artist.

Complete names subsume the earlier prefix/contains/contained buckets: a mid-name word
("karaoke Nohavica") and a pre-filled full artist name (a filename parsed as `The Beatles - Live`)
both find the canonical spelling, while the artist named in full outranks one that only shares a
fragment.

Keyboard and touch selection fills the canonical spelling. The card also offers a small **×** in both
fields and a double-arrow button that swaps artist and title, for downloads saved in the opposite
order.

Approval also canonicalizes server-side: if the typed artist normalizes to a `known_artists` key, the
stored display casing is used for the filename and the known-artist upsert instead of creating a second
entry. The SPA additionally flags an exact normalized duplicate ("This matches existing artist X") and
a one-edit near match ("Similar to existing artist X; if this is a typo…"). Near matches are only a
hint; they never rewrite a genuinely new artist automatically.

### 7.5 Rename preview and skipped items

`GET /admin/api/preview/:queueId?artist=&title=` runs the same planning step as an approval (known-artist
spelling, sanitization, the UTF-8 byte cap) and returns
`{ artist, title, baseName, files: [{ role, currentFilename, newFilename, unchanged }] }`, primary file
first. It takes no lock, reserves no name, does not read the files and does not report collisions: the
approval re-checks everything, so a name that looks fine in the preview can still be refused. An
unusable name answers 400 with the message the approval would give.

`GET /admin/api/skipped` lists `skipped` items with the queue's pagination and search, and
`POST /admin/api/unskip/:queueId` moves one back to `pending`. The SPA uses the same call for its Undo
after a skip and for its Skipped page.

## 8. Provider dedupe feed

`GET /api/tracked/original-names` returns units with `status != missing` (plus `generatedAt`). Each unit
carries both original and current artist/title/filenames, plus precomputed normalized keys:

- `artistTitleKeys`: normalized `artist\ntitle` combinations of original and current values;
- `filenameKeys`: normalized filenames with and without extension, for both halves.

Providers normalize their search results with the same algorithm and hide a result on any key match.
Because the **original** names are immutable and always included, a curated rename does not resurrect
the song in search. Because `missing` units are excluded, deleting a file makes it downloadable again
(as it should).

The original names exist only in the tracker database. A rescan of a lost database records every file
under its current name, so the pre-curation names of renamed files cannot be recovered without a backup.

When `TRACKER_FEED_TOKEN` is set, `/api/tracked/original-names`, `/api/tracked/lookup` and
`/api/tracked/by-fingerprint` require `Authorization: Bearer <token>`; providers send it from their
`MEDIA_TRACKER_TOKEN` setting.

## 9. Security

- Admin auth: one account, argon2id hash (`m=64 MiB`, `t=3`, `p=4`), HS256 session JWTs in an HttpOnly,
  SameSite=Strict cookie scoped to `Path=/admin/api`, `Secure` opt-in for TLS terminators.
- Sessions are server-side: each JWT carries a `sid` that must still exist in the tracker's in-memory
  session store, so a valid signature alone is not enough. Logout revokes the session (and clears a
  cookie that older versions scoped to `/`). The token's idle lifetime (`TRACKER_SESSION_TTL_MS`, 8 h)
  slides on activity but never past `TRACKER_SESSION_ABSOLUTE_TTL_MS` (default 24 h, or the idle
  lifetime if that is longer). At most 50 sessions are kept; the oldest is evicted. A restart signs
  every admin out, which also makes a password change effective immediately.
- `UNSAFE_ANONYMOUS=true` deliberately bypasses that: every admin request is the synthetic `anonymous`
  admin (no cookie, credentials ignored), and CSRF still applies. It exists for trusted single-user
  networks; the name documents the risk.
- CSRF: SameSite=Strict **and** `X-Requested-With: XMLHttpRequest` on every mutating admin request.
- No CORS: the SPA and API are same-origin in production; Vite proxies in development.
- Provider feed: with `TRACKER_FEED_TOKEN` (at least 16 characters, no whitespace) the `/api/tracked/*`
  reads need `Authorization: Bearer <token>`. Both the presented and the configured token are hashed
  with SHA-256 and compared with `timingSafeEqual`, so neither the content nor the length leaks through
  timing; a failure answers 401 with `WWW-Authenticate: Bearer`. Without a token the feed stays open
  and the tracker logs a warning at startup. `/health` never needs the token.
- Operator actions (scan status, rescans, rename and issue reports) live under `/admin/api` behind the
  session. The former public `/api/rescan` and `/api/reports/*` answer 410 with the new location.
- Curation disabled means read-only media: without an admin password hash or `UNSAFE_ANONYMOUS=true`,
  neither approvals (503) nor auto-approvals rename anything. The scan worker and the approval path
  share the one `curationEnabled(config)` policy.
- The Docker image runs as `node`. `/app` is root-owned and read-only for it; only `/media` and `/data`
  belong to `node`. Production dependencies are installed with `--ignore-scripts`.
- Admin API errors are JSON and never include SQL or stack traces; 5xx errors are logged server-side.

## 10. Failure modes and recovery

| Failure | Behaviour |
| --- | --- |
| File deleted after scan | Approval refuses (409); next scan marks the unit missing. |
| File edited or replaced after scan (even same size) | Approval refuses (409) because the content fingerprint differs; rescan, then review again. |
| Folder now resolves outside `MEDIA_ROOT` (for example swapped for a symlink) | Approval refuses (409); nothing is renamed. |
| Target filename appears | Approval refuses (409), before the rename or when the hard link finds the name taken; nothing is overwritten. |
| Rename fails mid-pair | Completed renames are rolled back (only files that are still the moved ones, never over a reused name); queue stays pending with notes. |
| Process killed mid-pair | One half may remain renamed, or a file may keep both names (hard link created, old name not yet removed); next scan reports an incomplete/conflict group. Manual repair. |
| SQLite write fails after rename | Files are renamed back (best effort), queue notes the error, 500. |
| Tracker database lost | A rescan tracks the files under their current names, which become the new "original" names. Pre-curation names, decisions and known artists are lost and every unit is queued again. Restore the `TRACKER_DB_PATH` folder (`/data`) from a backup instead. |
| Concurrent approvals | SQLite advisory lock per unit; two approvals aiming at the same target name are refused by the in-process reservation. The second request gets 409. |
| Filesystem without hard links | Check-then-rename, serialized inside the process. |
| Scanner overlaps an approval | Scanner skips units with a live lock. |
| One file of an approved pair changed | The unit keeps its identity if the match is unambiguous, but goes back to `pending`; otherwise a conflict scan issue. |
| Tracker restarted | Every admin session ends; admins log in again. |
| Provider cannot reach tracker, or its token is refused | Providers fall back to unfiltered search (one warning per cache period). |

## 11. Out of scope / future work

- Preserving Karaoke Eternal song IDs or favorites across renames (would require touching its DB —
  explicitly out of scope now).
- Bulk approve/rename from the UI (would need a job queue and progress reporting).
- Watching the filesystem (chokidar) instead of polling.
- Multiple libraries / multiple `MEDIA_ROOT`s.
- Storing extracted tags instead of parsing filenames.
