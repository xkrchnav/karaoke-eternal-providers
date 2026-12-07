# AGENTS.md — media tracker service

Notes for AI agents and human contributors. This project is a standalone Node.js/TypeScript service
inside the monorepo; the repository-level conventions live in [`../../AGENTS.md`](../../AGENTS.md).

## What this service is

A **filesystem observer and renamer** for a Karaoke Eternal media library. It fingerprints every
media file, detects renames/moves (including `.mp3` + `.cdg` pairs), queues new units for an admin,
renames curated files to `{artist} - {title}`, and exposes a feed so providers hide songs that are
already downloaded.

**The tracker never opens, reads or writes the Karaoke Eternal SQLite database.** Karaoke Eternal
discovers curated files through its own normal library scan. Do not add an Eternal DB dependency,
schema discovery or SQL "repair" path back to this service: that coupling is exactly what this version
removes.

## Layout and ownership

| Path | Responsibility |
| --- | --- |
| `src/types.ts` | **Single source of truth for contracts.** Scanner, tracker DB, curation, API and SPA clients all speak these types. |
| `src/config.ts` | Environment parsing and validation. Every env var is documented in `README.md` and `.env.example`. |
| `src/normalize.ts` | Two normalizations: `normalizeSongText` mirrors Karaoke Eternal's `normalizeStr` (used for parsed artist/title values); `normalizeLookupKey` is the lossy provider matching key. |
| `src/scanner/` | Pure filesystem work: walk `MEDIA_ROOT`, classify single/pair units, content fingerprints, issue detection. No database access. |
| `src/db/` | Tracker SQLite state (`node:sqlite`), migrations, all tracker SQL. |
| `src/curation/` | Admin workflow: filename sanitization, rename planning, no-replace rename execution with rollback, on-disk verification, approvals, rename preview, auto-approval, locks, known artists. |
| `src/auth/` | argon2id password hashing, HS256 session JWTs, the in-memory session store (revocation, absolute lifetime, session cap), cookie handling. |
| `src/service.ts` | Scan orchestration + provider-facing read model; combines scanner and repository. |
| `src/api/` | Express routes: provider feed (`TRACKER_FEED_TOKEN` bearer guard), admin API (including scan status, rescans and reports), admin SPA static serving. |
| `src/index.ts` | Composition root: config, wiring, scan loop, graceful shutdown. |
| `admin-ui/` | Vite + React 18 + TypeScript + Tailwind SPA served at `/admin/`. Build output `admin-ui/dist` is copied into the Docker image. |
| `DESIGN.md` | Schema, curation algorithm, safety analysis and the rationale for zero Eternal coupling. Keep it accurate when behavior changes. |

## Invariants

1. **No Karaoke Eternal database access.** No `eternal_*` columns, no SQL against the library DB, no
   schema discovery. A grep for `eternal` in `src/` should only find historical comments.
2. **Never delete rows** in the tracker DB. Missing files become `status='missing'`; queue/audit rows
   are kept.
3. **Original names are immutable.** `original_*` columns are written once. Curated renames move only
   `current_*`, and the provider feed always returns the original names so dedupe survives curation.
4. **Only curated renames write to disk.** No scanner-side moves, no deletes, no writes outside
   `MEDIA_ROOT`. Pair renames move the sidecar first and roll back on failure.
5. **Verify before writing, never replace.** Approval checks the unit status, takes the advisory lock
   and reserves its target names in-process, then re-verifies every file against the scanned unit:
   regular file (symlinks refused), real parent folder inside the real `MEDIA_ROOT`, and a recomputed
   content fingerprint equal to the tracked unit fingerprint (this also covers the size). It refuses
   targets that exist on disk or belong to another unit (a case-only rename skips the on-disk
   pre-check: it finds its own source on case-insensitive filesystems, under another inode on CIFS
   `noserverino`, and its second move refuses a real occupant). Every move goes through
   `moveNoReplace`: hard link to the new name (`EEXIST` = taken), re-check the old name's
   device/inode at that same path, then unlink it; without hard-link support, check-then-rename
   serialized in-process. Rollback only moves files whose identity still matches and never over an
   existing name. Never call a plain `rename()` onto a name that may exist, and keep the temporary
   `.tracker-tmp` names for case-only renames.
6. **Auto-approval is opt-in per artist.** Only artists explicitly approved before are auto-approved,
   never blocklisted artists; any failure falls back to `pending` with a note.
7. **The provider feed excludes `missing` units.** A stale row must not hide a search result.
8. **Timestamp format**: ISO-8601 strings in SQLite; path comparisons use POSIX relative paths. Only
   Windows separators become `/`; on POSIX a backslash is part of a file name.
9. **Curation disabled = media read-only.** `curationEnabled(config)` (an admin password hash or
   `UNSAFE_ANONYMOUS=true`) is the single policy for every write: without it auto-approval never runs
   and approval answers 503. Scanning, queueing and the provider feed keep working.
10. **A decision belongs to the reviewed files.** Only a whole-unit fingerprint match keeps an
    approval or skip. A match through one file continues the tracked unit only when exactly one
    tracked unit qualifies and nothing else in the scan claims it, and then sends the item back to
    `pending`; every other overlap is a conflict scan issue. New units that share a file within one
    scan are conflicts too (never inserted): `tracked_media_files.file_hash` is unique.
11. **Library reads and operator actions are not public.** `/api/tracked/*` go through the
    `TRACKER_FEED_TOKEN` guard (constant-time comparison, 401). Scan status, rescans and reports live
    under `/admin/api` behind the session; the old `/api/rescan` and `/api/reports/*` answer 410. Admin
    sessions are server-side (`sid` in the JWT, cookie scoped to `/admin/api`) so logout can revoke
    them. Do not add unguarded routes that expose library data or start work.

## Tests

- `npm test` must stay fully offline: temp media folders (`fs.mkdtemp`), temp SQLite databases, and
  local HTTP servers bound to `127.0.0.1:0`.
- Add pure tests under `test/unit/` and cross-module/DB/API tests under `test/integration/`.
- `npm run typecheck` (server + SPA), `npm test` and `npm run build` (server + SPA) must stay green.
  Strict TypeScript with `noUncheckedIndexedAccess` and `verbatimModuleSyntax` (use `import type`,
  `.js` import extensions).
- Rename failures are tested with the injected `CurationFileSystem` (fail `link`/`rename`/`unlink`, or
  fake `lstat`/`realpath`) and the in-memory `FakeFileSystem` in `test/unit/renameExecutor.test.ts`
  (for example `link` failing with `EPERM` to exercise the check-then-rename fallback); never rely on
  filesystem permissions to simulate errors (tests must pass as root in CI containers).
- `testConfig()` has no admin account, so curation is disabled. Spread `CURATION_ENV` from
  `test/helpers.ts` into the overrides for anything that approves or auto-approves, and add
  `CURATION_DISABLED_ENV` after it to test the read-only mode.
- Seed approvable units with `seedUnit` + `materializeUnit`. Seeded rows carry real content
  fingerprints (`fingerprintFromBytes` from `src/scanner/fingerprint.ts`, which matches
  `hashFileFingerprint` for the same bytes), and `materializeUnit` writes exactly those bytes (kept in the
  helper's `seededBytes` map). Different bytes on disk, or a custom `unitFingerprint`, fail the
  approval's fingerprint check.

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| `node:sqlite` missing | Node.js is older than 26. The service requires Node 26 LTS+ (engine field); Docker uses `node:26-bookworm-slim`. |
| `/admin` returns 503 | `TRACKER_ADMIN_PASSWORD_HASH`/`TRACKER_SESSION_SECRET` are unset. The scanner and provider feed still work by design, and no file is renamed (not even auto-approvals). Set `UNSAFE_ANONYMOUS=true` only for a deliberately login-free trusted deployment. |
| Login always fails | The stored hash must be argon2id (`$argon2id$...`). Regenerate with `npm run tracker:hash-password`. |
| Logged out after every restart (including each `npm run dev` reload) | Sessions live in memory by design, so logout can revoke them. Log in again. |
| `SQLITE_BUSY` | Another tracker process uses the same `TRACKER_DB_PATH`. Check for a stale container; WAL allows one writer. |
| Approval says the files changed | The content fingerprint no longer matches the scanned unit (edited or replaced file, same size included). Rescan, then approve. |
| A test approval fails the fingerprint check or answers 503 | Seed with `seedUnit` + `materializeUnit` (real fingerprints), and spread `CURATION_ENV` into the config. |
| Pair approval leaves a half-renamed file | The rollback failed or the process died mid-rename (see logs); a file can also be left under both names (hard links). Restore the names manually. Prefer `LOG_LEVEL=debug` when reproducing. |
| Case-only rename fails on Windows/macOS | Case-only renames go through a temporary `.tracker-tmp` name automatically; check the directory is writable. |
| Provider still shows an owned song | The tracker feed is cached by the provider (default 60 s). Check `/api/tracked/original-names` and the provider log. |
| Provider feed answers 401 | `TRACKER_FEED_TOKEN` is set; the provider's `MEDIA_TRACKER_TOKEN` must be the same value. |
| `/api/rescan` or `/api/reports/*` answers 410 | Operator routes moved to `/admin/api` behind the session. Do not re-add public versions. |
