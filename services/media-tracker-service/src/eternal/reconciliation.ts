/**
 * Karaoke Eternal reconciliation: planning and transactional application of
 * changes to an Eternal SQLite database.
 *
 * The discovered Eternal schema (see `DESIGN.md`) stores one `media` row per
 * physical file the Eternal scanner indexes:
 *
 * - `media.relPath` is the file path relative to its `paths.path` library root.
 * - A rename therefore only needs `UPDATE media SET relPath = ?, dateUpdated = ?`
 *   and must never touch `mediaId` / `songId` (favorites reference `songId`).
 * - A metadata change (filename cleanup that parses to a different artist/title)
 *   must rewrite the existing `songs` row (and, when the parsed artist changed
 *   and it is safe, the existing `artists` row) so the `songId` — and therefore
 *   `songStars`, `queue` and `userPitches` — survives.
 *
 * This module never deletes rows and never writes `songStars`, `artistStars`,
 * `userPitches`, `isPreferred`, `duration` or ReplayGain columns.
 *
 * Safety model enforced here:
 *
 * 1. `planPathRename` / `planMetadataRename` are pure planners: they only read
 *    the database (metadata plans re-read current state and return an
 *    `EternalPlanConflict` instead of a plan when a rewrite would be unsafe).
 * 2. `applyPlan` is the only writer. It runs `BEGIN IMMEDIATE`, re-verifies the
 *    exact row state recorded in `plan.verification`, checks that every
 *    `requiredDiskPaths` entry exists, executes the planned statements and only
 *    then commits. Any mismatch rolls back and reports a conflict.
 * 3. `SQLITE_BUSY` / `SQLITE_LOCKED` are retried a bounded number of times with
 *    backoff; everything else aborts.
 *
 * The planner/applier consume an `EternalDbAccess` facade (implemented by
 * `eternalDb.ts`) instead of `node:sqlite` directly so the write transaction is
 * always performed on the one connection that was opened with the correct
 * read-only/write mode.
 */

import { existsSync } from 'node:fs';

import type { Logger } from '../logger.js';
import type {
  EternalApplyResult,
  EternalChangePlan,
  EternalMetadataRenameInput,
  EternalMediaRecord,
  EternalPlanConflict,
  EternalPlanResult,
  EternalPlanVerification,
  EternalRenameInput,
  EternalSqlStatement,
} from '../types.js';

/** Parameter type accepted by the Eternal DB facade; mirrors `EternalSqlStatement.params`. */
export type EternalSqlParam = string | number | null;

/**
 * Synchronous access to the Karaoke Eternal SQLite database.
 *
 * Implemented once by `openEternalReconciler`; injectable so planners and the
 * transactional applier are testable without a real database handle.
 */
export interface EternalDbAccess {
  /** False when the database is missing/unreadable/closed; lookups then return `[]`. */
  readonly available: boolean;
  /** True only when the connection was opened writable *and* writes are enabled. */
  readonly writeEnabled: boolean;
  readonly logger: Logger | undefined;
  /** Backoff delays (ms) between bounded SQLITE_BUSY/SQLITE_LOCKED retries. */
  readonly busyRetryDelaysMs: readonly number[];
  /** True when a transaction is currently open on the connection. */
  readonly inTransaction: boolean;

  all<T>(sql: string, params?: readonly EternalSqlParam[]): T[];
  get<T>(sql: string, params?: readonly EternalSqlParam[]): T | undefined;
  run(sql: string, params?: readonly EternalSqlParam[]): { changes: number };
  exec(sql: string): void;

  sleep(ms: number): Promise<void>;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

/**
 * Rows joined with the song/artist they belong to. Column aliases match
 * `EternalMediaRecord`; the extra `title` / `artistName` / norms are used by the
 * metadata planner and by the in-transaction verification.
 */
interface CurrentMediaRow {
  mediaId: number;
  songId: number;
  relPath: string;
  title: string;
  titleNorm: string;
  artistId: number;
  artistName: string;
  artistNameNorm: string;
}

/** Full joined row returned by `findMediaByRelPath` (columns already aliased like the contract). */
interface MediaLookupRow {
  mediaId: number;
  songId: number;
  pathId: number;
  relPath: string;
  duration: number;
  dateUpdated: number;
  songTitle: string;
  songTitleNorm: string;
  artistId: number;
  artistName: string;
  artistNameNorm: string;
}

function mediaLookupSql(where: string): string {
  return `
    SELECT
      m."mediaId" AS mediaId,
      m."songId" AS songId,
      m."pathId" AS pathId,
      m."relPath" AS relPath,
      m."duration" AS duration,
      m."dateUpdated" AS dateUpdated,
      s."title" AS songTitle,
      s."titleNorm" AS songTitleNorm,
      a."artistId" AS artistId,
      a."name" AS artistName,
      a."nameNorm" AS artistNameNorm
    FROM "media" m
    INNER JOIN "songs" s ON s."songId" = m."songId"
    INNER JOIN "artists" a ON a."artistId" = s."artistId"
    WHERE ${where}
    ORDER BY m."mediaId" ASC
  `.trim();
}

const FIND_MEDIA_BY_REL_PATH_SQL = mediaLookupSql('m."relPath" = ?');
const FIND_MEDIA_BY_REL_PATH_NOCASE_SQL = mediaLookupSql('m."relPath" = ? COLLATE NOCASE');

const CURRENT_MEDIA_SQL = `
  SELECT
    m."mediaId" AS mediaId,
    m."songId" AS songId,
    m."relPath" AS relPath,
    s."title" AS title,
    s."titleNorm" AS titleNorm,
    s."artistId" AS artistId,
    a."name" AS artistName,
    a."nameNorm" AS artistNameNorm
  FROM "media" m
  INNER JOIN "songs" s ON s."songId" = m."songId"
  INNER JOIN "artists" a ON a."artistId" = s."artistId"
  WHERE m."mediaId" = ?
`.trim();

/**
 * Exact path-only statement. The `AND "relPath" = ?` makes the UPDATE itself a
 * compare-and-set, a second line of defence on top of the transaction
 * verification (and the reason `applyPlan` asserts one affected row).
 */
const UPDATE_MEDIA_REL_PATH_SQL = `
  UPDATE "media"
  SET "relPath" = ?, "dateUpdated" = ?
  WHERE "mediaId" = ? AND "relPath" = ?
`.trim();

const UPDATE_SONG_METADATA_SQL = `
  UPDATE "songs"
  SET "title" = ?, "titleNorm" = ?
  WHERE "songId" = ?
`.trim();

const UPDATE_ARTIST_METADATA_SQL = `
  UPDATE "artists"
  SET "name" = ?, "nameNorm" = ?
  WHERE "artistId" = ?
`.trim();

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

/**
 * All `media` rows whose `relPath` equals `relPath`, joined with their
 * song/artist. Returns every match: more than one row means the path is
 * ambiguous and the caller must treat it as a conflict.
 *
 * The first query is an exact (BINARY) comparison, matching how the Eternal
 * scanner stores paths. If nothing matches, a `COLLATE NOCASE` fallback catches
 * databases populated on a case-insensitive filesystem (Windows) and copied to a
 * case-sensitive one; the fallback can return several rows, which the caller
 * reports as ambiguous.
 */
export function findMediaByRelPath(db: EternalDbAccess, relPath: string): EternalMediaRecord[] {
  if (!db.available) return [];

  const exact = db.all<MediaLookupRow>(FIND_MEDIA_BY_REL_PATH_SQL, [relPath]);
  const rows = exact.length > 0 ? exact : db.all<MediaLookupRow>(FIND_MEDIA_BY_REL_PATH_NOCASE_SQL, [relPath]);

  return rows.map(toEternalMediaRecord);
}

function toEternalMediaRecord(row: MediaLookupRow): EternalMediaRecord {
  return {
    mediaId: Number(row.mediaId),
    songId: Number(row.songId),
    pathId: Number(row.pathId),
    relPath: row.relPath,
    duration: Number(row.duration),
    dateUpdated: Number(row.dateUpdated),
    songTitle: row.songTitle,
    songTitleNorm: row.songTitleNorm,
    artistId: Number(row.artistId),
    artistName: row.artistName,
    artistNameNorm: row.artistNameNorm,
  };
}

// ---------------------------------------------------------------------------
// Path-only planning
// ---------------------------------------------------------------------------

/**
 * Plans a path-only change: the file was renamed/moved but its parsed
 * artist/title are unchanged, so only `media.relPath` and `media.dateUpdated`
 * (the new file mtime in whole seconds) need updating.
 *
 * `media` should be the row returned by `findMediaByRelPath`; its `relPath` is
 * re-verified by `applyPlan` immediately before the UPDATE. `pathId`, `songId`,
 * `duration`, `isPreferred`, ReplayGain columns and `pitch` are never touched.
 */
export function planPathRename(media: EternalMediaRecord, input: EternalRenameInput): EternalChangePlan {
  requireInteger(media.mediaId, 'media.mediaId');
  requireInteger(media.songId, 'media.songId');
  const oldRelPath = requireNonEmptyString(media.relPath, 'media.relPath');
  const newRelPath = requireNonEmptyString(input.newRelPath, 'input.newRelPath');
  const mtimeSec = requireNonNegativeInteger(input.mtimeSec, 'input.mtimeSec');
  const requiredDiskPaths = normalizeRequiredDiskPaths(input.requiredDiskPaths);

  const warnings: string[] = [];
  for (const diskPath of requiredDiskPaths) {
    if (!existsSync(diskPath)) warnings.push(`Required disk path does not exist yet: ${diskPath}`);
  }

  const statements: EternalSqlStatement[] = [
    {
      description: `media ${media.mediaId}: relPath "${oldRelPath}" -> "${newRelPath}"`,
      sql: UPDATE_MEDIA_REL_PATH_SQL,
      params: [newRelPath, mtimeSec, media.mediaId, oldRelPath],
    },
  ];

  return {
    kind: 'path',
    mediaId: media.mediaId,
    songId: media.songId,
    artistId: media.artistId,
    oldRelPath,
    newRelPath,
    mtimeSec,
    statements,
    warnings,
    requiredDiskPaths,
    verification: {
      mediaId: media.mediaId,
      oldRelPath,
      songId: media.songId,
      artistId: media.artistId,
      oldTitleNorm: null,
      oldArtistNorm: null,
    },
  };
}

// ---------------------------------------------------------------------------
// Metadata planning
// ---------------------------------------------------------------------------

interface IdRow {
  songId?: number;
  artistId?: number;
}

interface CountRow {
  count: number;
}

/**
 * Plans a rename that also changes the parsed artist/title, while preserving
 * `songId` (and thus `songStars`, `queue`, `userPitches`) and — when the artist
 * is not re-pointed — `artistId` (and thus `artistStars`).
 *
 * Conservative safety rules; each violation returns an `EternalPlanConflict`
 * with an explanation and, where one can be derived, the exact SQL a human can
 * run after reviewing:
 *
 * 1. The media row must still exist and still be at `media.relPath` (stale
 *    tracker state is a conflict, never silently re-planned).
 * 2. The song must have exactly one media row. Rewriting song-level metadata
 *    because one of several physical files was renamed would silently change the
 *    other files too.
 * 3. A changed artist may only be rewritten in place when:
 *    - no other `artists` row already owns the parsed `nameNorm` (the unique
 *      `idxNameNorm` would reject it, and re-pointing the song instead would
 *      detach `artistStars` from the current artist), and
 *    - the current artist row is not shared with other songs (renaming it would
 *      change those songs' artist too).
 * 4. A changed title may not collide with another song of the same artist
 *    (`titleNorm` is not unique, but a duplicate would make Eternal's
 *    `Library.matchSong` ambiguous).
 *
 * The returned plan always re-verifies both norms (`oldTitleNorm` /
 * `oldArtistNorm` are non-null), because a metadata rewrite is only safe if the
 * song/artist are still exactly the rows that were planned against.
 */
export function planMetadataRename(
  db: EternalDbAccess,
  media: EternalMediaRecord,
  input: EternalMetadataRenameInput,
): EternalPlanResult {
  const warnings: string[] = [];

  if (!db.available) {
    return conflict('Karaoke Eternal database is not available', null, warnings);
  }

  let mediaId: number;
  let newRelPath: string;
  let mtimeSec: number;
  let requiredDiskPaths: string[];
  let parsed: { artist: string; artistNorm: string; title: string; titleNorm: string };
  try {
    mediaId = requireInteger(media.mediaId, 'media.mediaId');
    newRelPath = requireNonEmptyString(input.newRelPath, 'input.newRelPath');
    mtimeSec = requireNonNegativeInteger(input.mtimeSec, 'input.mtimeSec');
    requiredDiskPaths = normalizeRequiredDiskPaths(input.requiredDiskPaths);
    parsed = {
      artist: requireNonEmptyString(input.parsed.artist, 'input.parsed.artist'),
      artistNorm: requireNonEmptyString(input.parsed.artistNorm, 'input.parsed.artistNorm'),
      title: requireNonEmptyString(input.parsed.title, 'input.parsed.title'),
      titleNorm: requireNonEmptyString(input.parsed.titleNorm, 'input.parsed.titleNorm'),
    };
  } catch (error) {
    return conflict(errorMessage(error), null, warnings);
  }

  const current = db.get<CurrentMediaRow>(CURRENT_MEDIA_SQL, [mediaId]);
  if (!current) {
    return conflict(`media row ${mediaId} no longer exists`, null, warnings);
  }
  if (current.relPath !== media.relPath) {
    return conflict(
      `media row ${mediaId} moved from "${media.relPath}" to "${current.relPath}" since it was looked up; re-scan before planning`,
      null,
      warnings,
    );
  }

  // The plan never changes songId, so a row that already points elsewhere is a
  // stale record: conflict rather than writing to an unexpected song.
  if (current.songId !== media.songId) {
    return conflict(
      `media row ${mediaId} now belongs to song ${current.songId}, not ${media.songId} as tracked; re-scan before planning`,
      null,
      warnings,
    );
  }

  const mediaCount = Number(db.get<CountRow>('SELECT COUNT(*) AS count FROM "media" WHERE "songId" = ?', [current.songId])?.count ?? 0);
  if (mediaCount !== 1) {
    const pathOnly = buildPathStatement(mediaId, current.relPath, newRelPath, mtimeSec);
    const suggestedSql = manualSql(
      [
        `song ${current.songId} has ${mediaCount} media rows; the song-level metadata was NOT changed`,
        'a human must decide whether this one file rename should change the shared song row',
      ],
      [pathOnly],
    );
    return conflict(
      `song ${current.songId} has ${mediaCount} media rows; refusing a metadata rewrite that would also change the other files`,
      suggestedSql,
      warnings,
    );
  }

  const artistChanged = current.artistNameNorm !== parsed.artistNorm;
  const titleChanged = current.titleNorm !== parsed.titleNorm;

  let artistStatement: EternalSqlStatement | null = null;

  if (artistChanged) {
    const artistCollision = db.get<IdRow>('SELECT "artistId" AS artistId FROM "artists" WHERE "nameNorm" = ?', [parsed.artistNorm]);
    if (artistCollision?.artistId !== undefined) {
      const suggestedSql = buildArtistRepointSuggestion(current, parsed, newRelPath, mtimeSec);
      return conflict(
        `parsed artistNorm "${parsed.artistNorm}" already belongs to artist ${Number(artistCollision.artistId)}; re-pointing the song would keep songStars but detach the old artist's artistStars, so a human must review`,
        suggestedSql,
        warnings,
      );
    }

    const shared = Number(db.get<CountRow>('SELECT COUNT(*) AS count FROM "songs" WHERE "artistId" = ? AND "songId" != ?', [current.artistId, current.songId])?.count ?? 0);
    if (shared > 0) {
      const suggestedSql = buildSharedArtistSuggestion(current, parsed, newRelPath, mtimeSec, shared);
      return conflict(
        `artist ${current.artistId} ("${current.artistName}") is shared by ${shared} other song(s); renaming the artist row would change all of them`,
        suggestedSql,
        warnings,
      );
    }

    artistStatement = {
      description: `artist ${current.artistId}: nameNorm "${current.artistNameNorm}" -> "${parsed.artistNorm}"`,
      sql: UPDATE_ARTIST_METADATA_SQL,
      params: [parsed.artist, parsed.artistNorm, current.artistId],
    };
  }

  if (titleChanged) {
    const titleCollision = db.get<IdRow>(
      'SELECT "songId" AS songId FROM "songs" WHERE "artistId" = ? AND "titleNorm" = ? AND "songId" != ?',
      [current.artistId, parsed.titleNorm, current.songId],
    );
    if (titleCollision?.songId !== undefined) {
      const suggestedSql = buildTitleMergeSuggestion(current, parsed, newRelPath, mtimeSec, Number(titleCollision.songId));
      return conflict(
        `titleNorm "${parsed.titleNorm}" already exists for song ${Number(titleCollision.songId)} of artist ${current.artistId}; a rewrite would create a duplicate Eternal match`,
        suggestedSql,
        warnings,
      );
    }
  }

  const songStatement: EternalSqlStatement | null = titleChanged
    ? {
        description: `song ${current.songId}: titleNorm "${current.titleNorm}" -> "${parsed.titleNorm}"`,
        sql: UPDATE_SONG_METADATA_SQL,
        params: [parsed.title, parsed.titleNorm, current.songId],
      }
    : null;

  const statements: EternalSqlStatement[] = [];
  if (artistStatement) statements.push(artistStatement);
  if (songStatement) statements.push(songStatement);
  statements.push(buildPathStatement(mediaId, current.relPath, newRelPath, mtimeSec));

  warnings.push(`metadata plan keeps mediaId=${mediaId} and songId=${current.songId}; songStars, artistStars, userPitches and queue rows are untouched`);
  if (artistStatement) {
    warnings.push(`artist row ${current.artistId} is renamed in place: artistId (and therefore artistStars) does not change`);
  }
  if (!artistChanged && !titleChanged) {
    warnings.push('parsed artist/title normalize to the stored values; only the file path is updated');
  }
  for (const diskPath of requiredDiskPaths) {
    if (!existsSync(diskPath)) warnings.push(`Required disk path does not exist yet: ${diskPath}`);
  }

  const verification: EternalPlanVerification = {
    mediaId,
    oldRelPath: current.relPath,
    songId: current.songId,
    artistId: current.artistId,
    oldTitleNorm: current.titleNorm,
    oldArtistNorm: current.artistNameNorm,
  };

  return {
    conflict: false,
    plan: {
      kind: 'metadata',
      mediaId,
      songId: current.songId,
      artistId: current.artistId,
      oldRelPath: current.relPath,
      newRelPath,
      mtimeSec,
      statements,
      warnings,
      requiredDiskPaths,
      verification,
    },
  };
}

function buildPathStatement(mediaId: number, oldRelPath: string, newRelPath: string, mtimeSec: number): EternalSqlStatement {
  return {
    description: `media ${mediaId}: relPath "${oldRelPath}" -> "${newRelPath}"`,
    sql: UPDATE_MEDIA_REL_PATH_SQL,
    params: [newRelPath, mtimeSec, mediaId, oldRelPath],
  };
}

function buildArtistRepointSuggestion(
  current: CurrentMediaRow,
  parsed: { artist: string; artistNorm: string; title: string; titleNorm: string },
  newRelPath: string,
  mtimeSec: number,
): string {
  const repoint: EternalSqlStatement = {
    description: `re-point song ${current.songId} to the existing artist with nameNorm "${parsed.artistNorm}"`,
    sql: `UPDATE "songs" SET "artistId" = (SELECT "artistId" FROM "artists" WHERE "nameNorm" = ?), "title" = ?, "titleNorm" = ? WHERE "songId" = ?`,
    params: [parsed.artistNorm, parsed.title, parsed.titleNorm, current.songId],
  };
  return manualSql(
    [
      'review: choose between re-pointing this song (below) or renaming the existing artist globally',
      `current artist ${current.artistId} ("${current.artistName}") is left unchanged by this script`,
    ],
    [repoint, buildPathStatement(current.mediaId, current.relPath, newRelPath, mtimeSec)],
  );
}

function buildSharedArtistSuggestion(
  current: CurrentMediaRow,
  parsed: { artist: string; artistNorm: string; title: string; titleNorm: string },
  newRelPath: string,
  mtimeSec: number,
  sharedBy: number,
): string {
  const renameArtist: EternalSqlStatement = {
    description: `OPTION A - rename artist ${current.artistId} for ALL ${sharedBy + 1} song(s)`,
    sql: `UPDATE "artists" SET "name" = ?, "nameNorm" = ? WHERE "artistId" = ?`,
    params: [parsed.artist, parsed.artistNorm, current.artistId],
  };
  const splitOff: EternalSqlStatement = {
    description: 'OPTION B - split only this song off to a new artist row',
    sql: `INSERT INTO "artists" ("name", "nameNorm") VALUES (?, ?)`,
    params: [parsed.artist, parsed.artistNorm],
  };
  const splitOffSong: EternalSqlStatement = {
    description: 'then point this song at the new artist (last_insert_rowid) and update its title',
    sql: `UPDATE "songs" SET "artistId" = last_insert_rowid(), "title" = ?, "titleNorm" = ? WHERE "songId" = ?`,
    params: [parsed.title, parsed.titleNorm, current.songId],
  };
  return manualSql(
    [
      `review: artist ${current.artistId} ("${current.artistName}") is shared by ${sharedBy} other song(s)`,
      'OPTION A renames the artist for every one of its songs; OPTION B creates a separate artist for this song',
    ],
    [renameArtist, buildPathStatement(current.mediaId, current.relPath, newRelPath, mtimeSec), splitOff, splitOffSong],
  );
}

function buildTitleMergeSuggestion(
  current: CurrentMediaRow,
  parsed: { artist: string; artistNorm: string; title: string; titleNorm: string },
  newRelPath: string,
  mtimeSec: number,
  existingSongId: number,
): string {
  const mergeStars: EternalSqlStatement = {
    description: `merge songStars from song ${current.songId} into song ${existingSongId}`,
    sql: `INSERT OR IGNORE INTO "songStars" ("userId", "songId") SELECT "userId", ? FROM "songStars" WHERE "songId" = ?`,
    params: [existingSongId, current.songId],
  };
  const dropOldStars: EternalSqlStatement = {
    description: `then delete the old song's stars (rows moved to ${existingSongId})`,
    sql: `DELETE FROM "songStars" WHERE "songId" = ?`,
    params: [current.songId],
  };
  const moveMedia: EternalSqlStatement = {
    description: `move media ${current.mediaId} to song ${existingSongId} and update its path`,
    sql: `UPDATE "media" SET "songId" = ?, "relPath" = ?, "dateUpdated" = ? WHERE "mediaId" = ? AND "relPath" = ?`,
    params: [existingSongId, newRelPath, mtimeSec, current.mediaId, current.relPath],
  };
  const moveQueue: EternalSqlStatement = {
    description: `keep queued singers pointing at the surviving song`,
    sql: `UPDATE "queue" SET "songId" = ? WHERE "songId" = ?`,
    params: [existingSongId, current.songId],
  };
  return manualSql(
    [
      `review: merging song ${current.songId} into existing song ${existingSongId} is the only way to keep favorites`,
      `the new titleNorm "${parsed.titleNorm}" was NOT written; the surviving song keeps its title`,
    ],
    [mergeStars, dropOldStars, moveMedia, moveQueue],
  );
}

// ---------------------------------------------------------------------------
// Transactional apply
// ---------------------------------------------------------------------------

interface VerificationRow {
  mediaId: number;
  relPath: string;
  songId: number;
  titleNorm: string;
  artistId: number;
  artistNameNorm: string;
}

const VERIFY_SQL = `
  SELECT
    m."mediaId" AS mediaId,
    m."relPath" AS relPath,
    m."songId" AS songId,
    s."titleNorm" AS titleNorm,
    s."artistId" AS artistId,
    a."nameNorm" AS artistNameNorm
  FROM "media" m
  INNER JOIN "songs" s ON s."songId" = m."songId"
  INNER JOIN "artists" a ON a."artistId" = s."artistId"
  WHERE m."mediaId" = ?
`.trim();

type ApplyAttempt = { busy: true; error: string } | { busy: false; result: EternalApplyResult };

/**
 * Executes a plan in exactly one transaction.
 *
 * - Refuses to run when the database is unavailable or writes are disabled
 *   (dry-run/write-gate safety: the plan is still logged by the caller).
 * - `BEGIN IMMEDIATE` takes the write lock up front, so verification cannot
 *   race with another Eternal writer.
 * - Re-verifies `plan.verification` against the current row state; any change
 *   rolls back and returns `conflict: true`.
 * - Checks every `plan.requiredDiskPaths` entry exists before COMMIT (pair-mode
 *   safety: the audio and derived `.cdg` sidecar must both be where the plan
 *   says they are).
 * - Executes the statements; each must affect exactly one row (the compare-and-
 *   set WHERE clauses make zero rows mean "state changed since verification").
 * - Retries `SQLITE_BUSY`/`SQLITE_LOCKED` with bounded backoff; other errors
 *   abort and roll back.
 */
export async function applyPlan(db: EternalDbAccess, plan: EternalChangePlan): Promise<EternalApplyResult> {
  if (!db.available) {
    return { applied: false, statementsApplied: 0, error: 'Karaoke Eternal database is not available', conflict: false };
  }

  if (!db.writeEnabled) {
    return {
      applied: false,
      statementsApplied: 0,
      error: 'Eternal writes are disabled (DRY_RUN=true or ETERNAL_WRITE_ENABLED=false); plan was not executed',
      conflict: false,
    };
  }

  if (plan.statements.length === 0) {
    return { applied: false, statementsApplied: 0, error: 'plan contains no statements', conflict: false };
  }

  const delays = db.busyRetryDelaysMs;
  let lastBusyError = '';

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) {
      const delay = delays[attempt - 1];
      if (delay !== undefined) await db.sleep(delay);
    }

    const outcome = tryApply(db, plan);
    if (outcome.busy) {
      lastBusyError = outcome.error;
      db.logger?.debug('Eternal apply hit SQLITE_BUSY, will retry', {
        mediaId: plan.mediaId,
        attempt: attempt + 1,
        maxAttempts: delays.length + 1,
        error: outcome.error,
      });
      continue;
    }
    return outcome.result;
  }

  const error = `Karaoke Eternal database stayed locked after ${delays.length + 1} attempt(s): ${lastBusyError}`;
  db.logger?.warn(error, { mediaId: plan.mediaId, planKind: plan.kind });
  return { applied: false, statementsApplied: 0, error, conflict: false };
}

/** One apply attempt, fully synchronous so the transaction cannot interleave with retries. */
function tryApply(db: EternalDbAccess, plan: EternalChangePlan): ApplyAttempt {
  let began = false;

  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;

    const verification = plan.verification;
    const current = db.get<VerificationRow>(VERIFY_SQL, [verification.mediaId]);
    const verificationError = describeVerificationFailure(plan, current);
    if (verificationError !== null) {
      rollback(db, began);
      began = false;
      db.logger?.warn('Eternal plan verification failed; nothing was written', {
        mediaId: plan.mediaId,
        planKind: plan.kind,
        reason: verificationError,
      });
      return {
        busy: false,
        result: { applied: false, statementsApplied: 0, error: verificationError, conflict: true },
      };
    }

    const missingDiskPaths = plan.requiredDiskPaths.filter((diskPath) => !existsSync(diskPath));
    if (missingDiskPaths.length > 0) {
      rollback(db, began);
      began = false;
      const error = `Required disk path(s) missing before commit: ${missingDiskPaths.join(', ')}`;
      db.logger?.warn(error, { mediaId: plan.mediaId });
      return { busy: false, result: { applied: false, statementsApplied: 0, error, conflict: false } };
    }

    let applied = 0;
    for (const statement of plan.statements) {
      const result = db.run(statement.sql, statement.params);
      applied += 1;
      if (Number(result.changes) !== 1) {
        rollback(db, began);
        began = false;
        const error = `statement "${statement.description}" affected ${Number(result.changes)} rows instead of 1; rolled back`;
        db.logger?.warn(error, { mediaId: plan.mediaId });
        return { busy: false, result: { applied: false, statementsApplied: 0, error, conflict: true } };
      }
    }

    db.exec('COMMIT');
    began = false;

    db.logger?.info('applied Eternal reconciliation plan', {
      mediaId: plan.mediaId,
      songId: plan.songId,
      planKind: plan.kind,
      oldRelPath: plan.oldRelPath,
      newRelPath: plan.newRelPath,
      statementsApplied: applied,
    });

    return {
      busy: false,
      result: { applied: true, statementsApplied: applied, error: null, conflict: false },
    };
  } catch (error) {
    rollback(db, began);
    if (isBusyError(error)) {
      return { busy: true, error: errorMessage(error) };
    }

    const message = `Eternal plan failed and was rolled back: ${errorMessage(error)}`;
    db.logger?.error(message, { mediaId: plan.mediaId, planKind: plan.kind });
    return { busy: false, result: { applied: false, statementsApplied: 0, error: message, conflict: false } };
  }
}

/**
 * Re-verifies the row state recorded when the plan was made.
 *
 * Path plans only verify media identity + `relPath` (a concurrent artist/title
 * edit does not make a path update unsafe). Metadata plans additionally verify
 * `songId`, `artistId` and both norms, because they rewrite those exact rows.
 */
function describeVerificationFailure(plan: EternalChangePlan, current: VerificationRow | undefined): string | null {
  const verification = plan.verification;

  if (!current) {
    return `media row ${verification.mediaId} disappeared before the write`;
  }
  if (current.relPath !== verification.oldRelPath) {
    return `media row ${verification.mediaId} relPath is "${current.relPath}", expected "${verification.oldRelPath}"`;
  }
  if (plan.kind !== 'metadata') {
    return null;
  }
  if (current.songId !== verification.songId) {
    return `media row ${verification.mediaId} belongs to song ${current.songId}, expected ${verification.songId}`;
  }
  if (current.artistId !== verification.artistId) {
    return `song ${verification.songId} belongs to artist ${current.artistId}, expected ${verification.artistId}`;
  }
  if (verification.oldTitleNorm !== null && current.titleNorm !== verification.oldTitleNorm) {
    return `song ${verification.songId} titleNorm is "${current.titleNorm}", expected "${verification.oldTitleNorm}"`;
  }
  if (verification.oldArtistNorm !== null && current.artistNameNorm !== verification.oldArtistNorm) {
    return `artist ${verification.artistId} nameNorm is "${current.artistNameNorm}", expected "${verification.oldArtistNorm}"`;
  }
  return null;
}

function rollback(db: EternalDbAccess, began: boolean): void {
  if (!began) return;
  try {
    if (db.inTransaction) db.exec('ROLLBACK');
  } catch (error) {
    db.logger?.warn('Eternal transaction rollback failed', { error: errorMessage(error) });
  }
}

/** SQLITE_BUSY (5) and SQLITE_LOCKED (6) are both transient lock conditions. */
function isBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  return errcode === 5 || errcode === 6;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function conflict(reason: string, suggestedSql: string | null, warnings: string[]): EternalPlanConflict {
  return { conflict: true, reason, suggestedSql, warnings };
}

/** Renders a statement list as runnable SQL with a leading human-readable comment. */
function manualSql(commentLines: readonly string[], statements: readonly EternalSqlStatement[]): string {
  const lines: string[] = [];
  for (const comment of commentLines) lines.push(`-- ${comment}`);
  for (const statement of statements) {
    lines.push(`-- ${statement.description}`);
    lines.push(`${renderStatement(statement)};`);
  }
  return lines.join('\n');
}

function renderStatement(statement: EternalSqlStatement): string {
  const parts = statement.sql.split('?');
  if (parts.length - 1 !== statement.params.length) return statement.sql;

  let rendered = parts[0] ?? '';
  for (let index = 0; index < statement.params.length; index += 1) {
    rendered += renderParam(statement.params[index] ?? null) + (parts[index + 1] ?? '');
  }
  return rendered;
}

function renderParam(param: EternalSqlParam): string {
  if (param === null) return 'NULL';
  if (typeof param === 'number') return String(param);
  return `'${param.replace(/'/g, "''")}'`;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${label} must be an integer`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function normalizeRequiredDiskPaths(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('input.requiredDiskPaths must be an array of absolute paths');
  return value.map((entry, index) => requireNonEmptyString(entry, `input.requiredDiskPaths[${index}]`));
}
