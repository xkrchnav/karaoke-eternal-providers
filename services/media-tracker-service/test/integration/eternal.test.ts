/**
 * Integration tests for the Karaoke Eternal reconciliation module.
 *
 * Every test builds a throwaway Karaoke Eternal database with
 * `test/fixtures/eternalDb.ts` (exact discovered schema, see DESIGN.md) and uses
 * the real `openEternalReconciler` against that temporary file. Nothing here
 * touches the network or a real Karaoke Eternal library.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { openEternalReconciler } from '../../src/eternal/eternalDb.js';
import { normalizeSongText } from '../../src/normalize.js';
import type { EternalMediaRecord, EternalReconciler } from '../../src/types.js';
import { createEternalDbFixture, type EternalDbFixture, type InsertLibraryEntryInput } from '../fixtures/eternalDb.js';

const MTIME = 1_700_000_000;
const OLD_AUDIO_REL_PATH = 'YouTube - Karaoke - Jaromir Nohavica - Pane prezidente.mp3';
const NEW_AUDIO_REL_PATH = 'Jaromir Nohavica - Pane prezidente.mp3';

/** Silent-ish reconciler options: no logger, short retries so lock tests stay fast. */
function openReconciler(
  fixture: EternalDbFixture,
  writeEnabled: boolean,
  overrides: { busyTimeoutMs?: number; busyRetryDelaysMs?: readonly number[] } = {},
): EternalReconciler {
  return openEternalReconciler({
    dbDir: fixture.dbDir,
    dbFile: fixture.dbFile,
    writeEnabled,
    busyTimeoutMs: overrides.busyTimeoutMs ?? 5_000,
    busyRetryDelaysMs: overrides.busyRetryDelaysMs ?? [10, 20, 40],
  });
}

/** Inserts the canonical "YouTube provider file" entry used by most tests. */
function insertYoutubeEntry(fixture: EternalDbFixture, overrides: Partial<InsertLibraryEntryInput> = {}) {
  return fixture.insertLibraryEntry({
    artist: 'YouTube-Karaoke-Jaromir Nohavica',
    artistNorm: 'YouTubeKaraokeJaromir Nohavica',
    title: 'Pane prezidente Zpivejte s nami!',
    titleNorm: 'Pane prezidente Zpivejte s nami',
    relPath: OLD_AUDIO_REL_PATH,
    mtimeSec: MTIME,
    ...overrides,
  });
}

/** Metadata the cleaned-up filename parses to. */
const CLEANED_PARSED = {
  artist: 'Jaromír Nohavica',
  artistNorm: normalizeSongText('Jaromír Nohavica'),
  title: 'Pane prezidente',
  titleNorm: normalizeSongText('Pane prezidente'),
};

/** Reads `PRAGMA table_info` names for schema-discovery assertions. */
function tableColumns(fixture: EternalDbFixture, table: string): string[] {
  const rows = fixture.db.prepare(`PRAGMA table_info("${table}")`).all() as unknown as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function pathRenamePlan(reconciler: EternalReconciler, media: EternalMediaRecord, requiredDiskPaths: string[] = []) {
  return reconciler.planPathRename(media, {
    newRelPath: NEW_AUDIO_REL_PATH,
    mtimeSec: MTIME + 300,
    requiredDiskPaths,
  });
}

function metadataRenamePlan(reconciler: EternalReconciler, media: EternalMediaRecord, requiredDiskPaths: string[] = []) {
  return reconciler.planMetadataRename(media, {
    newRelPath: NEW_AUDIO_REL_PATH,
    mtimeSec: MTIME + 300,
    requiredDiskPaths,
    parsed: CLEANED_PARSED,
  });
}

// ---------------------------------------------------------------------------
// Discovered schema
// ---------------------------------------------------------------------------

test('fixture database mirrors the discovered Karaoke Eternal schema (7 migrations)', () => {
  const fixture = createEternalDbFixture();
  try {
    const tables = fixture.listTableNames();
    for (const expected of [
      'artists',
      'artistStars',
      'media',
      'migrations',
      'paths',
      'prefs',
      'providers',
      'queue',
      'roles',
      'rooms',
      'songStars',
      'songs',
      'userPitches',
      'users',
    ]) {
      assert.ok(tables.includes(expected), `missing table ${expected}`);
    }

    const migrations = fixture.listMigrations();
    assert.equal(migrations.length, 7);
    assert.deepEqual(
      migrations.map((migration) => migration.id),
      [1, 2, 3, 4, 5, 6, 7],
    );
    assert.deepEqual(
      migrations.map((migration) => migration.name),
      ['initial-schema', 'replaygain', 'queue-linked-list', 'paths-rooms-data', 'roles', 'media-pitch', 'providers'],
    );

    // Column names are singular, camelCase and exactly as recorded in DESIGN.md.
    assert.deepEqual(tableColumns(fixture, 'media'), [
      'mediaId',
      'songId',
      'pathId',
      'relPath',
      'duration',
      'isPreferred',
      'dateAdded',
      'dateUpdated',
      'rgTrackGain',
      'rgTrackPeak',
      'pitch',
    ]);
    assert.deepEqual(tableColumns(fixture, 'songs'), ['songId', 'artistId', 'title', 'titleNorm']);
    assert.deepEqual(tableColumns(fixture, 'artists'), ['artistId', 'name', 'nameNorm']);
    assert.deepEqual(tableColumns(fixture, 'paths'), ['pathId', 'path', 'priority', 'data']);
    assert.deepEqual(tableColumns(fixture, 'songStars'), ['userId', 'songId']);

    // The indexes reconciliation relies on exist in a real database too.
    const indexes = fixture.db
      .prepare(`SELECT "name" FROM sqlite_master WHERE "type" = 'index' AND "sql" IS NOT NULL ORDER BY "name"`)
      .all() as unknown as Array<{ name: string }>;
    const indexNames = indexes.map((index) => index.name);
    for (const expected of ['idxNameNorm', 'idxSong', 'idxTitleNorm', 'idxUserSong', 'idxUserArtist', 'idxUserMedia']) {
      assert.ok(indexNames.includes(expected), `missing index ${expected}`);
    }
  } finally {
    fixture.close();
  }
});

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

test('findMediaByRelPath returns the media row joined with its song and artist', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, false);
  try {
    const ids = insertYoutubeEntry(fixture);
    assert.equal(reconciler.available, true);

    const rows = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      mediaId: ids.mediaId,
      songId: ids.songId,
      pathId: ids.pathId,
      relPath: OLD_AUDIO_REL_PATH,
      duration: 210,
      dateUpdated: MTIME,
      songTitle: 'Pane prezidente Zpivejte s nami!',
      songTitleNorm: 'Pane prezidente Zpivejte s nami',
      artistId: ids.artistId,
      artistName: 'YouTube-Karaoke-Jaromir Nohavica',
      artistNameNorm: 'YouTubeKaraokeJaromir Nohavica',
    });

    assert.deepEqual(reconciler.findMediaByRelPath('does/not/exist.mp4'), []);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('findMediaByRelPath falls back to a case-insensitive comparison', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, false);
  try {
    // The path was written on Windows (case-insensitive) and the database is now
    // read from a case-sensitive mount: the fallback finds it.
    const ids = insertYoutubeEntry(fixture, { relPath: 'Artist - Song.MP3' });
    const rows = reconciler.findMediaByRelPath('artist - song.mp3');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.mediaId, ids.mediaId);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('an ambiguous path returns every matching row so the caller can report a conflict', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, false);
  try {
    const first = insertYoutubeEntry(fixture);
    // A real Eternal DB has no UNIQUE constraint on media(pathId, relPath); the
    // scanner tolerates duplicates by taking the first row, the tracker does not.
    const second = fixture.insertLibraryEntry({
      artist: 'Someone Else',
      artistNorm: 'Someone Else',
      title: 'Other Song',
      titleNorm: 'Other Song',
      relPath: OLD_AUDIO_REL_PATH,
      mtimeSec: MTIME,
    });
    const rows = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => row.mediaId),
      [first.mediaId, second.mediaId],
    );
  } finally {
    reconciler.close();
    fixture.close();
  }
});

// ---------------------------------------------------------------------------
// Case A: path-only rename
// ---------------------------------------------------------------------------

test('path rename updates relPath/dateUpdated in place and preserves mediaId, songId and favorites', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    const userId = fixture.insertUser();
    fixture.insertSongStar(userId, ids.songId);
    const songBefore = fixture.getSong(ids.songId);
    const artistBefore = fixture.getArtist(ids.artistId);
    const mediaBefore = fixture.getMedia(ids.mediaId);
    assert.ok(mediaBefore);

    const audioFile = fixture.createTempFile('audio.mp3');
    const sidecarFile = fixture.createTempFile('audio.cdg');
    const media = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH);
    assert.equal(media.length, 1);
    const record = media[0];
    assert.ok(record);

    const plan = pathRenamePlan(reconciler, record, [audioFile, sidecarFile]);
    assert.equal(plan.kind, 'path');
    assert.equal(plan.statements.length, 1);
    assert.match(plan.statements[0]?.sql ?? '', /UPDATE "media"/);
    assert.deepEqual(plan.statements[0]?.params, [NEW_AUDIO_REL_PATH, MTIME + 300, ids.mediaId, OLD_AUDIO_REL_PATH]);
    assert.equal(plan.verification.oldTitleNorm, null);
    assert.equal(plan.verification.oldArtistNorm, null);
    assert.deepEqual(plan.warnings, []);

    const result = await reconciler.applyPlan(plan);
    assert.deepEqual(result, { applied: true, statementsApplied: 1, error: null, conflict: false });

    const mediaAfter = fixture.getMedia(ids.mediaId);
    assert.ok(mediaAfter);
    assert.equal(mediaAfter.mediaId, ids.mediaId);
    assert.equal(mediaAfter.songId, ids.songId);
    assert.equal(mediaAfter.pathId, ids.pathId);
    assert.equal(mediaAfter.relPath, NEW_AUDIO_REL_PATH);
    assert.equal(mediaAfter.dateUpdated, MTIME + 300);
    assert.equal(mediaAfter.duration, mediaBefore.duration);
    assert.equal(mediaAfter.isPreferred, mediaBefore.isPreferred);

    // The song and artist rows are untouched by a path-only rename, and the
    // favorite still points at the same songId.
    assert.deepEqual(fixture.getSong(ids.songId), songBefore);
    assert.deepEqual(fixture.getArtist(ids.artistId), artistBefore);
    assert.deepEqual(
      fixture.listSongStars(ids.songId).map((row) => ({ ...row })),
      [{ userId, songId: ids.songId }],
    );

    // Lookup now finds the row by the new path only.
    assert.deepEqual(reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH), []);
    assert.equal(reconciler.findMediaByRelPath(NEW_AUDIO_REL_PATH).length, 1);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

// ---------------------------------------------------------------------------
// Dry-run / read-only safety
// ---------------------------------------------------------------------------

test('dry-run opens the database read-only, leaves the file byte-identical and refuses to apply', async () => {
  const fixture = createEternalDbFixture({ keepFiles: true });
  const dbDirectory = fixture.dbDir;
  let reconciler: EternalReconciler | null = null;
  try {
    insertYoutubeEntry(fixture);
    const audioFile = fixture.createTempFile('audio.mp3');
    // Close the fixture's writable connection so the dry-run check is against an
    // at-rest database file (no WAL that could absorb writes).
    fixture.close();
    const hashBefore = sha256File(fixture.dbPath);

    reconciler = openReconciler(fixture, false);
    assert.equal(reconciler.available, true);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);

    const plan = pathRenamePlan(reconciler, record, [audioFile]);
    const result = await reconciler.applyPlan(plan);
    assert.equal(result.applied, false);
    assert.match(result.error ?? '', /writes are disabled/);
    assert.equal(result.conflict, false);

    // A metadata plan can still be produced read-only (it is what dry-run logs).
    assert.equal(metadataRenamePlan(reconciler, record).conflict, false);

    reconciler.close();
    reconciler = null;

    const hashAfter = sha256File(fixture.dbPath);
    assert.equal(hashAfter, hashBefore, 'dry-run must not modify the Eternal database file');
  } finally {
    reconciler?.close();
    // The fixture connection is already closed; remove the kept temp directory.
    fs.rmSync(dbDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Case B: metadata rename
// ---------------------------------------------------------------------------

test('metadata rename rewrites songs/artists in place and preserves songId, stars and the artist id', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    const userId = fixture.insertUser();
    fixture.insertSongStar(userId, ids.songId);
    fixture.insertArtistStar(userId, ids.artistId);

    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const audioFile = fixture.createTempFile('audio.mp3');
    const sidecarFile = fixture.createTempFile('audio.cdg');

    // `CLEANED_PARSED` is exactly what parseMediaFilename()
    // read back from the new filename.
    assert.equal(CLEANED_PARSED.artistNorm, 'Jaromir Nohavica');
    assert.equal(CLEANED_PARSED.titleNorm, 'Pane prezidente');

    const planned = metadataRenamePlan(reconciler, record, [audioFile, sidecarFile]);
    assert.equal(planned.conflict, false);
    if (planned.conflict) throw new Error('expected a metadata plan');
    const plan = planned.plan;

    assert.equal(plan.kind, 'metadata');
    assert.equal(plan.mediaId, ids.mediaId);
    assert.equal(plan.songId, ids.songId);
    assert.equal(plan.oldRelPath, OLD_AUDIO_REL_PATH);
    assert.equal(plan.newRelPath, NEW_AUDIO_REL_PATH);
    assert.equal(plan.statements.length, 3, 'artist + song + media statements');
    assert.match(plan.statements[0]?.sql ?? '', /UPDATE "artists"/);
    assert.match(plan.statements[1]?.sql ?? '', /UPDATE "songs"/);
    assert.match(plan.statements[2]?.sql ?? '', /UPDATE "media"/);
    assert.equal(plan.verification.oldTitleNorm, 'Pane prezidente Zpivejte s nami');
    assert.equal(plan.verification.oldArtistNorm, 'YouTubeKaraokeJaromir Nohavica');
    assert.ok(plan.warnings.some((warning) => warning.includes('songStars')));

    const result = await reconciler.applyPlan(plan);
    assert.deepEqual(result, { applied: true, statementsApplied: 3, error: null, conflict: false });

    const mediaAfter = fixture.getMedia(ids.mediaId);
    assert.ok(mediaAfter);
    assert.equal(mediaAfter.mediaId, ids.mediaId);
    assert.equal(mediaAfter.songId, ids.songId);
    assert.equal(mediaAfter.relPath, NEW_AUDIO_REL_PATH);

    const songAfter = fixture.getSong(ids.songId);
    assert.ok(songAfter);
    assert.equal(songAfter.songId, ids.songId);
    assert.equal(songAfter.artistId, ids.artistId);
    assert.equal(songAfter.title, CLEANED_PARSED.title);
    assert.equal(songAfter.titleNorm, CLEANED_PARSED.titleNorm);

    const artistAfter = fixture.getArtist(ids.artistId);
    assert.ok(artistAfter);
    assert.equal(artistAfter.artistId, ids.artistId);
    assert.equal(artistAfter.name, CLEANED_PARSED.artist);
    assert.equal(artistAfter.nameNorm, CLEANED_PARSED.artistNorm);

    // The whole point of the feature: favorites survive the cleanup.
    assert.deepEqual(
      fixture.listSongStars(ids.songId).map((row) => ({ ...row })),
      [{ userId, songId: ids.songId }],
    );
    assert.deepEqual(
      fixture.listArtistStars().map((row) => ({ ...row })),
      [{ userId, artistId: ids.artistId }],
    );

    // The joined lookup reflects the new metadata.
    const rows = reconciler.findMediaByRelPath(NEW_AUDIO_REL_PATH);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.songTitle, CLEANED_PARSED.title);
    assert.equal(rows[0]?.artistName, CLEANED_PARSED.artist);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('title-only metadata rename keeps the artist row untouched and changes songId-free', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    // Artist normalizes identically: no artist statement should be planned.
    const ids = insertYoutubeEntry(fixture, {
      artist: 'Jaromir Nohavica',
      artistNorm: 'Jaromir Nohavica',
      title: 'Pane prezidente (karaoke version)',
      titleNorm: 'Pane prezidente karaoke version',
    });
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);

    const planned = metadataRenamePlan(reconciler, record);
    assert.equal(planned.conflict, false);
    if (planned.conflict) throw new Error('expected a metadata plan');

    assert.equal(planned.plan.statements.length, 2, 'song + media statements');
    assert.match(planned.plan.statements[0]?.sql ?? '', /UPDATE "songs"/);
    assert.equal(planned.plan.artistId, ids.artistId);

    const result = await reconciler.applyPlan(planned.plan);
    assert.equal(result.applied, true);

    const songAfter = fixture.getSong(ids.songId);
    assert.ok(songAfter);
    assert.equal(songAfter.songId, ids.songId);
    assert.equal(songAfter.title, CLEANED_PARSED.title);
    assert.equal(fixture.getArtist(ids.artistId)?.name, 'Jaromir Nohavica');
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('metadata plan for unchanged parsed metadata only touches the path', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);

    const planned = reconciler.planMetadataRename(record, {
      newRelPath: NEW_AUDIO_REL_PATH,
      mtimeSec: MTIME + 300,
      requiredDiskPaths: [],
      parsed: {
        artist: 'YouTube-Karaoke-Jaromir Nohavica',
        artistNorm: 'YouTubeKaraokeJaromir Nohavica',
        title: 'Pane prezidente Zpivejte s nami!',
        titleNorm: 'Pane prezidente Zpivejte s nami',
      },
    });
    assert.equal(planned.conflict, false);
    if (planned.conflict) throw new Error('expected a metadata plan');
    assert.equal(planned.plan.statements.length, 1);
    assert.match(planned.plan.statements[0]?.sql ?? '', /UPDATE "media"/);
    assert.ok(planned.plan.warnings.some((warning) => warning.includes('only the file path is updated')));

    const result = await reconciler.applyPlan(planned.plan);
    assert.equal(result.applied, true);
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, NEW_AUDIO_REL_PATH);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

// ---------------------------------------------------------------------------
// Metadata conflicts (manual review required)
// ---------------------------------------------------------------------------

test('metadata rewrite is refused when the song has several media rows', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const first = insertYoutubeEntry(fixture);
    // Same artist/title norms => the helper reuses the song row and adds a
    // second media row, exactly the alternate-version case Eternal allows.
    fixture.insertLibraryEntry({
      artist: 'YouTube-Karaoke-Jaromir Nohavica',
      artistNorm: 'YouTubeKaraokeJaromir Nohavica',
      title: 'Pane prezidente Zpivejte s nami!',
      titleNorm: 'Pane prezidente Zpivejte s nami',
      relPath: 'alt/Pane prezidente.mp4',
      mtimeSec: MTIME,
    });
    assert.equal(fixture.count('media'), 2);

    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const planned = metadataRenamePlan(reconciler, record);
    assert.equal(planned.conflict, true);
    if (!planned.conflict) throw new Error('expected a conflict');
    assert.match(planned.reason, /2 media rows/);
    assert.ok(planned.suggestedSql?.includes('UPDATE "media"'));

    // Nothing was written.
    assert.equal(fixture.getMedia(first.mediaId)?.relPath, OLD_AUDIO_REL_PATH);
    assert.equal(fixture.getMedia(first.mediaId)?.dateUpdated, MTIME);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('metadata rewrite is refused when the parsed artistNorm already belongs to another artist row', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    // A different artist already owns "Jaromir Nohavica".
    const existing = fixture.insertLibraryEntry({
      artist: 'Jaromir Nohavica',
      artistNorm: 'Jaromir Nohavica',
      title: 'Zelva',
      titleNorm: 'Zelva',
      relPath: 'Jaromir Nohavica - Zelva.mp3',
      mtimeSec: MTIME,
    });

    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const planned = metadataRenamePlan(reconciler, record);
    assert.equal(planned.conflict, true);
    if (!planned.conflict) throw new Error('expected a conflict');
    assert.match(planned.reason, /already belongs to artist/);
    assert.match(planned.suggestedSql ?? '', /UPDATE "songs"/);
    assert.match(planned.suggestedSql ?? '', /UPDATE "media"/);

    // No partial rewrite: song/artist/media still hold the old values.
    assert.equal(fixture.getArtist(ids.artistId)?.name, 'YouTube-Karaoke-Jaromir Nohavica');
    assert.equal(fixture.getSong(ids.songId)?.titleNorm, 'Pane prezidente Zpivejte s nami');
    assert.equal(fixture.getArtist(existing.artistId)?.name, 'Jaromir Nohavica');
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('metadata rewrite is refused when the artist row is shared with other songs', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const first = insertYoutubeEntry(fixture);
    // Second song by the same artist row (same artistId, different titleNorm).
    const second = fixture.insertLibraryEntry({
      artist: 'YouTube-Karaoke-Jaromir Nohavica',
      artistNorm: 'YouTubeKaraokeJaromir Nohavica',
      title: 'Zelva',
      titleNorm: 'Zelva',
      relPath: 'YouTube - Karaoke - Jaromir Nohavica - Zelva.mp3',
      mtimeSec: MTIME,
    });
    assert.equal(second.artistId, first.artistId);
    assert.equal(fixture.count('songs'), 2);

    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const planned = metadataRenamePlan(reconciler, record);
    assert.equal(planned.conflict, true);
    if (!planned.conflict) throw new Error('expected a conflict');
    assert.match(planned.reason, /shared by 1 other song/);
    // The suggestion shows both manual options (rename for all, or split off).
    assert.match(planned.suggestedSql ?? '', /OPTION A/);
    assert.match(planned.suggestedSql ?? '', /OPTION B/);
    assert.equal(fixture.getArtist(first.artistId)?.name, 'YouTube-Karaoke-Jaromir Nohavica');
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('metadata rewrite is refused when the parsed titleNorm collides for the same artist', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    // Artist normalizes to the same value as the cleaned-up metadata, so only
    // the title actually changes (otherwise the shared-artist rule fires first).
    const first = insertYoutubeEntry(fixture, {
      artist: 'Jaromir Nohavica',
      artistNorm: 'Jaromir Nohavica',
    });
    // Eternal has no UNIQUE constraint on songs(artistId, titleNorm); insert a
    // duplicate normalized title directly (the fixture helper would reuse it).
    const duplicate = fixture.db
      .prepare('INSERT INTO "songs" ("artistId", "title", "titleNorm") VALUES (?, ?, ?)')
      .run(first.artistId, 'Pane prezidente (live)', 'Pane prezidente');
    const duplicateSongId = Number(duplicate.lastInsertRowid);

    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const planned = metadataRenamePlan(reconciler, record);
    assert.equal(planned.conflict, true);
    if (!planned.conflict) throw new Error('expected a conflict');
    assert.match(planned.reason, /already exists for song/);
    assert.match(planned.suggestedSql ?? '', /songStars/);
    assert.match(planned.suggestedSql ?? '', new RegExp(`song ${duplicateSongId}`));
    assert.equal(fixture.getSong(first.songId)?.titleNorm, 'Pane prezidente Zpivejte s nami');
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('invalid parsed metadata is reported as a conflict instead of throwing', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const planned = reconciler.planMetadataRename(record, {
      newRelPath: NEW_AUDIO_REL_PATH,
      mtimeSec: MTIME,
      requiredDiskPaths: [],
      parsed: { artist: '', artistNorm: '', title: 'T', titleNorm: 'T' },
    });
    assert.equal(planned.conflict, true);
    if (!planned.conflict) throw new Error('expected a conflict');
    assert.match(planned.reason, /artist/);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

// ---------------------------------------------------------------------------
// Verification, disk safety and locking
// ---------------------------------------------------------------------------

test('applyPlan re-verifies the row and aborts with conflict when the path changed after planning', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const plan = pathRenamePlan(reconciler, record);

    // Someone else (e.g. the Eternal scanner) moved the row after planning.
    fixture.db.prepare('UPDATE "media" SET "relPath" = ? WHERE "mediaId" = ?').run('scanner-moved-it.mp3', ids.mediaId);

    const result = await reconciler.applyPlan(plan);
    assert.equal(result.applied, false);
    assert.equal(result.conflict, true);
    assert.match(result.error ?? '', /relPath/);
    // The planner's UPDATE did not overwrite the concurrent change.
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, 'scanner-moved-it.mp3');
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('applyPlan re-verifies metadata norms and aborts metadata plans when the song changed', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const planned = metadataRenamePlan(reconciler, record);
    assert.equal(planned.conflict, false);
    if (planned.conflict) throw new Error('expected a metadata plan');

    fixture.db.prepare('UPDATE "songs" SET "titleNorm" = ? WHERE "songId" = ?').run('changed by scanner', ids.songId);

    const result = await reconciler.applyPlan(planned.plan);
    assert.equal(result.applied, false);
    assert.equal(result.conflict, true);
    assert.match(result.error ?? '', /titleNorm/);
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, OLD_AUDIO_REL_PATH);
    assert.equal(fixture.getSong(ids.songId)?.titleNorm, 'changed by scanner');
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('applyPlan rolls back when a required disk path (the derived .cdg sidecar) is missing', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    const ids = insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);

    const audioFile = fixture.createTempFile('audio.mp3');
    const missingSidecar = fixture.missingDiskPath('audio.cdg');
    const plan = pathRenamePlan(reconciler, record, [audioFile, missingSidecar]);
    assert.ok(plan.warnings.some((warning) => warning.includes(missingSidecar)), 'plan warns about the missing path');

    const result = await reconciler.applyPlan(plan);
    assert.equal(result.applied, false);
    assert.match(result.error ?? '', /Required disk path/);
    assert.match(result.error ?? '', /audio\.cdg/);
    // The media UPDATE was rolled back.
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, OLD_AUDIO_REL_PATH);
    assert.equal(fixture.getMedia(ids.mediaId)?.dateUpdated, MTIME);
  } finally {
    reconciler.close();
    fixture.close();
  }
});

test('applyPlan retries a locked database, then reports an error without corrupting anything', async () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true, { busyTimeoutMs: 20, busyRetryDelaysMs: [10, 20] });
  const holder = fixture.openConnection();
  try {
    const ids = insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const plan = pathRenamePlan(reconciler, record);

    // Simulate Karaoke Eternal holding the write lock.
    holder.exec('PRAGMA busy_timeout = 1');
    holder.exec('BEGIN IMMEDIATE');

    const blocked = await reconciler.applyPlan(plan);
    assert.equal(blocked.applied, false);
    assert.equal(blocked.statementsApplied, 0);
    assert.match(blocked.error ?? '', /locked/i);
    assert.match(blocked.error ?? '', /attempt/);
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, OLD_AUDIO_REL_PATH);

    holder.exec('ROLLBACK');

    // Database still healthy, and the same plan now applies.
    const integrity = fixture.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined;
    assert.equal(integrity?.integrity_check, 'ok');
    const result = await reconciler.applyPlan(plan);
    assert.deepEqual(result, { applied: true, statementsApplied: 1, error: null, conflict: false });
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, NEW_AUDIO_REL_PATH);
  } finally {
    try {
      if (holder.isTransaction) holder.exec('ROLLBACK');
    } catch {
      // ignore
    }
    holder.close();
    reconciler.close();
    fixture.close();
  }
});

test('an inert write is never attempted when writes are disabled at the write gate', async () => {
  const fixture = createEternalDbFixture();
  const readOnly = openReconciler(fixture, false);
  try {
    const ids = insertYoutubeEntry(fixture);
    const record = readOnly.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);
    const plan = pathRenamePlan(readOnly, record);
    const result = await readOnly.applyPlan(plan);
    assert.equal(result.applied, false);
    assert.match(result.error ?? '', /writes are disabled/);
    assert.equal(fixture.getMedia(ids.mediaId)?.relPath, OLD_AUDIO_REL_PATH);
  } finally {
    readOnly.close();
    fixture.close();
  }
});

// ---------------------------------------------------------------------------
// Missing / invalid database
// ---------------------------------------------------------------------------

test('a missing Eternal database yields available=false, empty lookups and a safe close', async () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ke-eternal-missing-'));
  try {
    const reconciler = openEternalReconciler({ dbDir, dbFile: 'database.sqlite3', writeEnabled: false });
    assert.equal(reconciler.available, false);
    assert.deepEqual(reconciler.findMediaByRelPath('anything.mp3'), []);
    const plan = pathRenamePlan(reconciler, {
      mediaId: 1,
      songId: 1,
      pathId: 1,
      relPath: 'a.mp3',
      duration: 1,
      dateUpdated: 1,
      songTitle: 't',
      songTitleNorm: 't',
      artistId: 1,
      artistName: 'a',
      artistNameNorm: 'a',
    });
    const result = await reconciler.applyPlan(plan);
    assert.equal(result.applied, false);
    assert.match(result.error ?? '', /not available/);
    reconciler.close();
    reconciler.close(); // idempotent
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('a write-enabled open of a missing database must not create the file', () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ke-eternal-nocreate-'));
  try {
    const dbPath = path.join(dbDir, 'database.sqlite3');
    const reconciler = openEternalReconciler({ dbDir, dbFile: 'database.sqlite3', writeEnabled: true });
    try {
      assert.equal(reconciler.available, false);
      assert.equal(fs.existsSync(dbPath), false, 'opening must never create an Eternal database');
    } finally {
      reconciler.close();
    }
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('a file that is not a Karaoke Eternal database yields available=false', () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ke-eternal-garbage-'));
  try {
    fs.writeFileSync(path.join(dbDir, 'database.sqlite3'), 'this is not a sqlite database');
    const reconciler = openEternalReconciler({ dbDir, dbFile: 'database.sqlite3', writeEnabled: false });
    try {
      assert.equal(reconciler.available, false);
      assert.deepEqual(reconciler.findMediaByRelPath('x.mp3'), []);
    } finally {
      reconciler.close();
    }
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('an empty SQLite file without the Eternal schema yields available=false', () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ke-eternal-empty-'));
  try {
    // A real SQLite database, but one the tracker must not try to reconcile.
    const empty = new DatabaseSync(path.join(dbDir, 'database.sqlite3'));
    empty.exec('CREATE TABLE unrelated (id INTEGER)');
    empty.close();

    const reconciler = openEternalReconciler({ dbDir, dbFile: 'database.sqlite3', writeEnabled: false });
    try {
      assert.equal(reconciler.available, false);
    } finally {
      reconciler.close();
    }
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

test('planPathRename rejects invalid input instead of planning a dangerous write', () => {
  const fixture = createEternalDbFixture();
  const reconciler = openReconciler(fixture, true);
  try {
    insertYoutubeEntry(fixture);
    const record = reconciler.findMediaByRelPath(OLD_AUDIO_REL_PATH)[0];
    assert.ok(record);

    assert.throws(() => reconciler.planPathRename(record, { newRelPath: '', mtimeSec: MTIME, requiredDiskPaths: [] }), /newRelPath/);
    assert.throws(() => reconciler.planPathRename(record, { newRelPath: 'x.mp3', mtimeSec: -1, requiredDiskPaths: [] }), /mtimeSec/);
    assert.throws(
      () => reconciler.planPathRename(record, { newRelPath: 'x.mp3', mtimeSec: 1.5, requiredDiskPaths: [] }),
      /mtimeSec/,
    );
  } finally {
    reconciler.close();
    fixture.close();
  }
});
