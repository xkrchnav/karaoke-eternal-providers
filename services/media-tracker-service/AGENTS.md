# AGENTS.md — media tracker service

Notes for AI agents and human contributors. This project is a standalone Node.js/TypeScript service
inside the monorepo; the repository-level conventions live in [`../../AGENTS.md`](../../AGENTS.md).

## Layout and ownership

| Path | Responsibility |
| --- | --- |
| `src/types.ts` | **Single source of truth for contracts.** Scanner, tracker DB, Eternal reconciliation, orchestration and API all speak these types. Change them deliberately; every module compiles against them. |
| `src/config.ts` | Environment parsing and safe defaults (`DRY_RUN=true`, `ETERNAL_WRITE_ENABLED=false`). |
| `src/normalize.ts` | Two normalizations: `normalizeSongText` mirrors Karaoke Eternal's `normalizeStr` (DB `artistNorm`/`titleNorm`!); `normalizeLookupKey` is the lossy provider matching key. |
| `src/scanner/` | Pure filesystem work: walk `MEDIA_ROOT`, classify single/pair units, content fingerprints, issue detection. No database access. |
| `src/db/` | Tracker SQLite state (`node:sqlite`), migrations, all tracker SQL. Never touches the Eternal DB. |
| `src/eternal/` | Karaoke Eternal SQLite inspection and reconciliation. Read-only unless writes are explicitly enabled. |
| `src/service.ts` | The only module that combines scanner + tracker + Eternal reconciliation; orchestration rules live here. |
| `src/api/` | Express HTTP API; depends only on the `MediaTrackerService` facade. |
| `src/index.ts` | Composition root: config, wiring, scan loop, graceful shutdown. |
| `test/fixtures/` | Eternal DB schema and fixture helpers. Tests must only use temporary fixture DBs. |
| `DESIGN.md` | Discovered Karaoke Eternal schema, exact SQL, safety analysis. Keep it accurate when behavior changes. |

## Invariants

1. **Dry-run is structurally safe.** `ETERNAL_WRITE_ENABLED=false` (or `DRY_RUN=true`) opens the
   Eternal DB with `readOnly`. Do not weaken this; tests assert that dry-run leaves the file untouched.
2. **Never delete rows** in the tracker or the Eternal DB. Missing files become `status='missing'`.
3. **Never change `mediaId` or `songId` on rename.** Path changes update `media.relPath` in place;
   metadata changes update `songs`/`artists` in place and are refused when unsafe (conflict report).
4. **Never touch `songStars`, `artistStars`, `userPitches`.** They are what the whole feature protects.
5. **Verified writes only**: plan first, then one transaction that re-verifies the row state and the
   required on-disk paths before commit, with bounded `SQLITE_BUSY` retries.
6. **Pending renames must be replayable.** Renames detected while writes are disabled are stored in
   `rename_events` (`applied_to_eternal = 0`) and replayed by the first scan after writes are
   enabled; do not drop that path when changing the rename flow.
7. **Pair semantics**: for `.mp3`+`.cdg`, Eternal stores the audio path in `media.relPath`; the
   sidecar is derived by extension swap. Renaming only the sidecar needs no Eternal write.
8. **Timestamp format**: ISO-8601 strings in the tracker DB; Eternal `dateUpdated` is file mtime in
   whole seconds.

## Tests

- `npm test` must stay fully offline: temp media folders (`fs.mkdtemp`), temp SQLite databases, local
  HTTP servers only. No network, no real Karaoke Eternal DB.
- Add unit tests under `test/unit/`, cross-module/DB tests under `test/integration/`.
- `npm run typecheck` and `npm run build` must stay green; strict TypeScript with
  `noUncheckedIndexedAccess` and `verbatimModuleSyntax` (use `import type`, `.js` import extensions).

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| `node:sqlite` missing | Node.js is older than 26. The service requires Node 26 LTS+ (engine field); Docker uses `node:26-bookworm-slim`. |
| Everything reported as `unlinked` | The tracker's `MEDIA_ROOT` does not correspond to a Karaoke Eternal library path, or `ETERNAL_DB_FILE` has the wrong name (official image: `database.sqlite3`). |
| `SQLITE_BUSY` on writes | Karaoke Eternal holds the DB. Retries are bounded; the unit is marked `conflict` and nothing is written. Stop Karaoke Eternal for bulk changes or retry later. |
| Wrong `artistNorm`/`titleNorm` | `normalizeSongText` must mirror Eternal's `normalizeStr` exactly. Do not "improve" it; changing it makes Eternal create duplicate songs on its next scan. |
| Fingerprint differs after copy | The fingerprint is content-based (size + first/last chunk). A re-encode or metadata edit changes content and is treated as a new unit, not a rename. |
