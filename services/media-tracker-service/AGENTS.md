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
| `src/curation/` | Admin workflow: filename sanitization, rename planning/execution with rollback, approvals, auto-approval, locks, known artists. |
| `src/auth/` | argon2id password hashing, HS256 session JWTs, cookie/session handling. |
| `src/service.ts` | Scan orchestration + provider-facing read model; combines scanner and repository. |
| `src/api/` | Express routes: public tracker API, admin API, admin SPA static serving. |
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
5. **Verify before writing.** Approval re-checks unit status, tracked file sizes, target collisions,
   other units' paths, and acquires an advisory lock before touching the filesystem.
6. **Auto-approval is opt-in per artist.** Only artists explicitly approved before are auto-approved,
   never blocklisted artists; any failure falls back to `pending` with a note.
7. **The provider feed excludes `missing` units.** A stale row must not hide a search result.
8. **Timestamp format**: ISO-8601 strings in SQLite; path comparisons use POSIX relative paths.

## Tests

- `npm test` must stay fully offline: temp media folders (`fs.mkdtemp`), temp SQLite databases, and
  local HTTP servers bound to `127.0.0.1:0`.
- Add pure tests under `test/unit/` and cross-module/DB/API tests under `test/integration/`.
- `npm run typecheck` (server + SPA), `npm test` and `npm run build` (server + SPA) must stay green.
  Strict TypeScript with `noUncheckedIndexedAccess` and `verbatimModuleSyntax` (use `import type`,
  `.js` import extensions).
- Rename failures are tested with the injected `CurationFileSystem`; never rely on filesystem
  permissions to simulate errors (tests must pass as root in CI containers).

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| `node:sqlite` missing | Node.js is older than 26. The service requires Node 26 LTS+ (engine field); Docker uses `node:26-bookworm-slim`. |
| `/admin` returns 503 | `TRACKER_ADMIN_PASSWORD_HASH`/`TRACKER_SESSION_SECRET` are unset. The scanner and provider feed still work by design. Set `UNSAFE_ANONYMOUS=true` only for a deliberately login-free trusted deployment. |
| Login always fails | The stored hash must be argon2id (`$argon2id$...`). Regenerate with `npm run tracker:hash-password`. |
| `SQLITE_BUSY` | Another tracker process uses the same `TRACKER_DB_PATH`. Check for a stale container; WAL allows one writer. |
| Approval says the file changed | The file was modified after the scan. Trigger a rescan, then approve. |
| Pair approval leaves a half-renamed file | The rollback failed (see logs); restore the two files manually. Prefer `LOG_LEVEL=debug` when reproducing. |
| Case-only rename fails on Windows/macOS | Case-only renames go through a temporary `.tracker-tmp` name automatically; check the directory is writable. |
| Provider still shows an owned song | The tracker feed is cached by the provider (default 60 s). Check `/api/tracked/original-names` and the provider log. |
