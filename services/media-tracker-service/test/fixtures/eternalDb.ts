/**
 * Temporary Karaoke Eternal database fixture for integration / end-to-end tests.
 *
 * The fixture is a real SQLite database created from
 * `test/fixtures/eternal-schema.sql`, which reproduces the exact Karaoke Eternal
 * schema after all 7 upstream migrations (see `DESIGN.md`). It uses the built-in
 * `node:sqlite` module and only ever writes to a fresh `os.tmpdir()` directory,
 * so tests can never touch a real Karaoke Eternal library.
 *
 * Typical use:
 *
 * ```ts
 * import { createEternalDbFixture } from '../fixtures/eternalDb.js';
 *
 * const fixture = createEternalDbFixture();
 * try {
 *   const ids = fixture.insertLibraryEntry({
 *     artist: 'Jaromír Nohavica',
 *     artistNorm: 'Jaromir Nohavica',
 *     title: 'Pane prezidente',
 *     titleNorm: 'Pane prezidente',
 *     relPath: 'Jaromír Nohavica - Pane prezidente.mp3',
 *     mtimeSec: 1_700_000_000,
 *   });
 *   const userId = fixture.insertUser();
 *   fixture.insertSongStar(userId, ids.songId);
 *   fixture.getMedia(ids.mediaId); // { mediaId, songId, pathId, relPath, ... }
 * } finally {
 *   fixture.close(); // closes the database and deletes the temp directory
 * }
 * ```
 *
 * The helper deliberately does NOT run Karaoke Eternal's `MetaParser`:
 * pass the `artistNorm` / `titleNorm` values you want stored (defaults are the
 * display strings). Reconciliation tests that exercise metadata planning should
 * pass `normalizeSongText()` output, exactly like the real scanner does.
 *
 * Every fixture starts with a single `paths` row (`/mnt/karaoke`) created on
 * demand, the 4 role rows and the 2 prefs rows every Eternal migration creates.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Default library root stored in `paths.path` by the fixture. */
export const FIXTURE_LIBRARY_PATH = '/mnt/karaoke';

export interface EternalFixtureOptions {
  /** Keep the temporary directory on `close()` (for debugging a failing test). */
  keepFiles?: boolean;
}

export interface InsertLibraryEntryInput {
  /** Library root for the `paths` row; defaults to `FIXTURE_LIBRARY_PATH`. */
  libraryPath?: string;
  /** Reuse an existing `paths` row by id instead of looking it up by `libraryPath`. */
  pathId?: number;
  /** Display artist, written to `artists.name`. */
  artist: string;
  /** Normalized artist written to `artists.nameNorm`; defaults to `artist`. */
  artistNorm?: string;
  /** Display title, written to `songs.title`. */
  title: string;
  /** Normalized title written to `songs.titleNorm`; defaults to `title`. */
  titleNorm?: string;
  /** `media.relPath` — relative to the library root (audio file for MP3+G pairs). */
  relPath: string;
  /** `media.duration`; defaults to `210`. */
  duration?: number;
  /** `media.dateUpdated` (file mtime floored to seconds); defaults to `1_700_000_000`. */
  mtimeSec?: number;
  /** `media.dateAdded`; defaults to `mtimeSec`. */
  dateAdded?: number;
  /** `media.isPreferred`; defaults to `0`. */
  isPreferred?: 0 | 1;
  rgTrackGain?: number | null;
  rgTrackPeak?: number | null;
}

export interface InsertUserInput {
  username?: string;
  name?: string;
  /** `users.roleId`; defaults to the id of the seeded `standard` role. */
  roleId?: number;
  password?: string;
}

/** Ids of the rows created by one `insertLibraryEntry()` call. */
export interface LibraryEntryIds {
  pathId: number;
  artistId: number;
  songId: number;
  mediaId: number;
}

export interface EternalFixtureMediaRow {
  mediaId: number;
  songId: number;
  pathId: number;
  relPath: string;
  duration: number;
  isPreferred: number;
  dateAdded: number;
  dateUpdated: number;
  rgTrackGain: number | null;
  rgTrackPeak: number | null;
  pitch: number | null;
}

export interface EternalFixtureSongRow {
  songId: number;
  artistId: number;
  title: string;
  titleNorm: string;
}

export interface EternalFixtureArtistRow {
  artistId: number;
  name: string;
  nameNorm: string;
}

export interface EternalFixturePathRow {
  pathId: number;
  path: string;
  priority: number;
  data: string;
}

export interface EternalFixtureUserRow {
  userId: number;
  username: string;
  name: string;
  roleId: number;
}

export interface EternalFixtureSongStarRow {
  userId: number;
  songId: number;
}

export interface EternalFixtureArtistStarRow {
  userId: number;
  artistId: number;
}

export interface EternalFixtureMigrationRow {
  id: number;
  name: string;
}

/** Tables whose row count the helper may report (kept as a union to avoid string SQL injection). */
export type FixtureTable =
  | 'artists'
  | 'artistStars'
  | 'media'
  | 'migrations'
  | 'paths'
  | 'prefs'
  | 'queue'
  | 'roles'
  | 'rooms'
  | 'songStars'
  | 'songs'
  | 'userPitches'
  | 'users';

const SCHEMA_URL = new URL('./eternal-schema.sql', import.meta.url);
const SCHEMA_SQL = fs.readFileSync(SCHEMA_URL, 'utf8');

/**
 * A temporary, disposable Karaoke Eternal database.
 *
 * All methods are synchronous (mirroring `node:sqlite`); always call `close()`
 * in a `finally` block or `t.after()` so the temp directory is removed.
 */
export class EternalDbFixture {
  /** Connection used by the helper. Additional connections can be opened with `openConnection()`. */
  readonly db: DatabaseSync;
  /** Temporary directory that holds the fixture database (deleted on `close()`). */
  readonly dbDir: string;
  /** Database file name inside `dbDir` (`database.sqlite3`, like a real installation). */
  readonly dbFile: string;
  /** Absolute path of the fixture database file. */
  readonly dbPath: string;

  private readonly keepFiles: boolean;
  private closed = false;
  private tempFileCounter = 0;
  private userCounter = 0;
  private pathCounter = 0;

  private constructor(options: EternalFixtureOptions) {
    this.keepFiles = options.keepFiles === true;
    this.dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ke-eternal-fixture-'));
    this.dbFile = 'database.sqlite3';
    this.dbPath = path.join(this.dbDir, this.dbFile);

    this.db = new DatabaseSync(this.dbPath);
    // Mirror a real Karaoke Eternal install: all 7 migrations applied, WAL mode
    // enabled by Database.ts for writable connections.
    this.db.exec(SCHEMA_SQL);
    this.db.exec('PRAGMA journal_mode = WAL');
  }

  /** Creates a new temporary fixture database (schema + seed rows already applied). */
  static create(options: EternalFixtureOptions = {}): EternalDbFixture {
    return new EternalDbFixture(options);
  }

  /**
   * Inserts one complete library entry: a `paths` row (reused per library path),
   * an `artists` row (reused by `nameNorm`, like `Library.matchSong`), a `songs`
   * row (reused by `artistId` + `titleNorm`) and one `media` row.
   *
   * Call it again with the same artist/title norms and a different `relPath` to
   * build a song with several media rows (the "song has N media rows" conflict
   * case), or with the same artist and a different title to make the artist row
   * shared between songs.
   *
   * Everything is inserted atomically, so a failing insert leaves no partial rows.
   */
  insertLibraryEntry(input: InsertLibraryEntryInput): LibraryEntryIds {
    this.assertOpen();
    requireNonEmpty(input.artist, 'artist');
    requireNonEmpty(input.title, 'title');
    requireNonEmpty(input.relPath, 'relPath');
    const artistNorm = input.artistNorm ?? input.artist;
    const titleNorm = input.titleNorm ?? input.title;
    const duration = input.duration ?? 210;
    const mtimeSec = input.mtimeSec ?? 1_700_000_000;
    const dateAdded = input.dateAdded ?? mtimeSec;
    const isPreferred = input.isPreferred ?? 0;
    if (!Number.isInteger(duration) || duration < 0) throw new Error('duration must be a non-negative integer');
    if (!Number.isInteger(mtimeSec) || mtimeSec < 0) throw new Error('mtimeSec must be a non-negative integer');
    if (!Number.isInteger(dateAdded) || dateAdded < 0) throw new Error('dateAdded must be a non-negative integer');
    if (isPreferred !== 0 && isPreferred !== 1) throw new Error('isPreferred must be 0 or 1');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pathId = input.pathId ?? this.findOrCreatePath(input.libraryPath ?? FIXTURE_LIBRARY_PATH);

      let artistId = this.get<{ artistId: number }>('SELECT "artistId" AS artistId FROM "artists" WHERE "nameNorm" = ?', [artistNorm])?.artistId;
      if (artistId === undefined) {
        const result = this.db
          .prepare('INSERT INTO "artists" ("name", "nameNorm") VALUES (?, ?)')
          .run(input.artist, artistNorm);
        artistId = toId(result.lastInsertRowid);
      }

      let songId = this.get<{ songId: number }>(
        'SELECT "songId" AS songId FROM "songs" WHERE "artistId" = ? AND "titleNorm" = ?',
        [artistId, titleNorm],
      )?.songId;
      if (songId === undefined) {
        const result = this.db
          .prepare('INSERT INTO "songs" ("artistId", "title", "titleNorm") VALUES (?, ?, ?)')
          .run(artistId, input.title, titleNorm);
        songId = toId(result.lastInsertRowid);
      }

      const result = this.db
        .prepare(
          `INSERT INTO "media"
             ("songId", "pathId", "relPath", "duration", "isPreferred", "dateAdded", "dateUpdated", "rgTrackGain", "rgTrackPeak")
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(songId, pathId, input.relPath, duration, isPreferred, dateAdded, mtimeSec, input.rgTrackGain ?? null, input.rgTrackPeak ?? null);
      const mediaId = toId(result.lastInsertRowid);

      this.db.exec('COMMIT');
      return { pathId, artistId, songId, mediaId };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore: the original error is more useful
      }
      throw error;
    }
  }

  /**
   * Inserts a `users` row (needed before `songStars`/`artistStars` because of the
   * foreign keys) and returns its `userId`. Defaults: username `fixture-user-<n>`,
   * display name `Fixture User <n>`, the seeded `standard` role.
   */
  insertUser(input: InsertUserInput = {}): number {
    this.assertOpen();
    this.userCounter += 1;
    const username = input.username ?? `fixture-user-${this.userCounter}`;
    const name = input.name ?? `Fixture User ${this.userCounter}`;
    const password = input.password ?? 'fixture-password';
    const roleId = input.roleId ?? this.get<{ roleId: number }>('SELECT "roleId" AS roleId FROM "roles" WHERE "name" = ?', ['standard'])?.roleId;
    if (roleId === undefined) throw new Error('fixture database has no seeded "standard" role');
    const result = this.db.prepare('INSERT INTO "users" ("username", "password", "name", "roleId") VALUES (?, ?, ?, ?)').run(username, password, name, roleId);
    return toId(result.lastInsertRowid);
  }

  /** Inserts one `songStars` row (a favorite). */
  insertSongStar(userId: number, songId: number): void {
    this.assertOpen();
    this.db.prepare('INSERT INTO "songStars" ("userId", "songId") VALUES (?, ?)').run(userId, songId);
  }

  /** Inserts one `artistStars` row. */
  insertArtistStar(userId: number, artistId: number): void {
    this.assertOpen();
    this.db.prepare('INSERT INTO "artistStars" ("userId", "artistId") VALUES (?, ?)').run(userId, artistId);
  }

  getMedia(mediaId: number): EternalFixtureMediaRow | null {
    this.assertOpen();
    return this.get<EternalFixtureMediaRow>('SELECT * FROM "media" WHERE "mediaId" = ?', [mediaId]) ?? null;
  }

  getSong(songId: number): EternalFixtureSongRow | null {
    this.assertOpen();
    return this.get<EternalFixtureSongRow>('SELECT * FROM "songs" WHERE "songId" = ?', [songId]) ?? null;
  }

  getArtist(artistId: number): EternalFixtureArtistRow | null {
    this.assertOpen();
    return this.get<EternalFixtureArtistRow>('SELECT * FROM "artists" WHERE "artistId" = ?', [artistId]) ?? null;
  }

  getPath(pathId: number): EternalFixturePathRow | null {
    this.assertOpen();
    return this.get<EternalFixturePathRow>('SELECT * FROM "paths" WHERE "pathId" = ?', [pathId]) ?? null;
  }

  getUser(userId: number): EternalFixtureUserRow | null {
    this.assertOpen();
    return this.get<EternalFixtureUserRow>('SELECT "userId", "username", "name", "roleId" FROM "users" WHERE "userId" = ?', [userId]) ?? null;
  }

  listMedia(): EternalFixtureMediaRow[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM "media" ORDER BY "mediaId"').all() as unknown as EternalFixtureMediaRow[];
  }

  listSongs(): EternalFixtureSongRow[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM "songs" ORDER BY "songId"').all() as unknown as EternalFixtureSongRow[];
  }

  listArtists(): EternalFixtureArtistRow[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM "artists" ORDER BY "artistId"').all() as unknown as EternalFixtureArtistRow[];
  }

  listSongStars(songId?: number): EternalFixtureSongStarRow[] {
    this.assertOpen();
    const rows =
      songId === undefined
        ? this.db.prepare('SELECT "userId", "songId" FROM "songStars" ORDER BY "userId", "songId"').all()
        : this.db.prepare('SELECT "userId", "songId" FROM "songStars" WHERE "songId" = ? ORDER BY "userId"').all(songId);
    return rows as unknown as EternalFixtureSongStarRow[];
  }

  listArtistStars(): EternalFixtureArtistStarRow[] {
    this.assertOpen();
    return this.db.prepare('SELECT "userId", "artistId" FROM "artistStars" ORDER BY "userId", "artistId"').all() as unknown as EternalFixtureArtistStarRow[];
  }

  /** The applied migrations recorded in the `migrations` table (7 in Karaoke Eternal 2.1). */
  listMigrations(): EternalFixtureMigrationRow[] {
    this.assertOpen();
    return this.db.prepare('SELECT "id", "name" FROM "migrations" ORDER BY "id"').all() as unknown as EternalFixtureMigrationRow[];
  }

  /** Names of all Karaoke Eternal tables (including the migration bookkeeping table). */
  listTableNames(): string[] {
    this.assertOpen();
    const rows = this.db
      .prepare(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' ORDER BY "name"`)
      .all() as unknown as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  /** Row count of one known table (union type, so the SQL cannot be injected). */
  count(table: FixtureTable): number {
    this.assertOpen();
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /**
   * Opens an extra connection to the same fixture database. Tests use this to
   * simulate a concurrent Karaoke Eternal writer (hold `BEGIN IMMEDIATE` to make
   * the reconciler hit `SQLITE_BUSY`) or a second reader. The caller must close
   * it; `close()` of the fixture only closes its own connection.
   */
  openConnection(options: { readOnly?: boolean } = {}): DatabaseSync {
    this.assertOpen();
    return new DatabaseSync(this.dbPath, { readOnly: options.readOnly === true });
  }

  /** Absolute path to a temp file next to the database, for `requiredDiskPaths` tests. */
  createTempFile(filename: string): string {
    this.assertOpen();
    if (filename.includes('/') || filename.includes('\\')) throw new Error('filename must not contain a path separator');
    const filePath = path.join(this.dbDir, filename);
    fs.writeFileSync(filePath, 'fixture');
    return filePath;
  }

  /** A path that is guaranteed not to exist, for the "required disk path missing" test. */
  missingDiskPath(filename = `missing-${this.tempFileCounter + 1}.mp3`): string {
    this.tempFileCounter += 1;
    return path.join(this.dbDir, filename);
  }

  /**
   * Closes the fixture connection and deletes the temporary directory (unless
   * `keepFiles` was set). Idempotent: `close()` can safely be called twice, e.g.
   * once in the test body and once in a `finally`.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // already closed by a failing test
    }
    if (this.keepFiles) return;
    try {
      fs.rmSync(this.dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows may briefly keep -wal/-shm handles open; a leaked temp dir is
      // not worth failing an otherwise passing test.
    }
  }

  // -- internals ------------------------------------------------------------

  private assertOpen(): void {
    if (this.closed) throw new Error('EternalDbFixture is closed');
  }

  private get<T>(sql: string, params: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private findOrCreatePath(libraryPath: string): number {
    const existing = this.get<{ pathId: number }>('SELECT "pathId" AS pathId FROM "paths" WHERE "path" = ?', [libraryPath])?.pathId;
    if (existing !== undefined) return existing;
    this.pathCounter += 1;
    const result = this.db
      .prepare('INSERT INTO "paths" ("path", "priority", "data") VALUES (?, ?, ?)')
      .run(libraryPath, this.pathCounter - 1, '{}');
    return toId(result.lastInsertRowid);
  }
}

function toId(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value;
}

function requireNonEmpty(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
}

/**
 * Creates a new temporary Karaoke Eternal fixture database and returns the
 * helper. Equivalent to `EternalDbFixture.create()` and the recommended entry
 * point for tests.
 */
export function createEternalDbFixture(options: EternalFixtureOptions = {}): EternalDbFixture {
  return EternalDbFixture.create(options);
}
