/**
 * Unit tests for the tracker SQLite repository (`openTrackerRepository`).
 *
 * Every test gets its own temporary database in a fresh temp directory, so the
 * suite is isolated, offline and safe to run in parallel with the other tests.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';

import { openTrackerRepository } from '../../src/db/trackerDb.js';
import type { Logger } from '../../src/logger.js';
import type {
  FileRole,
  MediaKind,
  RenameEventInput,
  ScanIssueInput,
  TrackedFileInput,
  TrackedUnitInput,
  TrackerRepository,
} from '../../src/types.js';

/** A logger that records nothing; the repository tests assert behavior, not logs. */
const silentLogger: Logger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Creates an isolated temp DB, runs the callback, then removes the directory. */
async function withRepository(
  run: (repository: TrackerRepository, dbPath: string) => void | Promise<void>,
): Promise<void> {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'media-tracker-db-'));
  // Deliberately nested: openTrackerRepository must create missing parents.
  const dbPath = path.join(tempDir, 'data', 'tracker.sqlite');
  const repository = openTrackerRepository({ dbPath, logger: silentLogger });
  try {
    await run(repository, dbPath);
  } finally {
    repository.close();
    // Windows can briefly keep SQLite files locked after close; retry the cleanup.
    await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function unitInput(overrides: Partial<TrackedUnitInput> = {}): TrackedUnitInput {
  return {
    unitFingerprint: 'unit-fingerprint-1',
    mediaKind: 'single',
    sizeBytesTotal: 1_000,
    currentRelPath: 'Artist - Song.mp4',
    currentAbsPath: '/media/Artist - Song.mp4',
    currentSidecarRelPath: null,
    currentSidecarAbsPath: null,
    originalFilename: 'Artist - Song.mp4',
    currentFilename: 'Artist - Song.mp4',
    originalSidecarFilename: null,
    currentSidecarFilename: null,
    originalArtist: 'Artist',
    originalTitle: 'Song',
    currentArtist: 'Artist',
    currentTitle: 'Song',
    eternalPathId: 1,
    eternalMediaId: 2,
    eternalSongId: 3,
    lastMtime: 1_700_000_000,
    status: 'active',
    ...overrides,
  };
}

function fileInput(overrides: Partial<TrackedFileInput> = {}): TrackedFileInput {
  return {
    role: 'single',
    fileHash: 'file-hash-1',
    sizeBytes: 1_000,
    currentRelPath: 'Artist - Song.mp4',
    currentAbsPath: '/media/Artist - Song.mp4',
    currentFilename: 'Artist - Song.mp4',
    lastMtime: 1_700_000_000,
    ...overrides,
  };
}

function pairUnitInput(overrides: Partial<TrackedUnitInput> = {}): TrackedUnitInput {
  return unitInput({
    unitFingerprint: 'pair-fingerprint-1',
    mediaKind: 'pair',
    sizeBytesTotal: 3_000,
    currentRelPath: 'Artist - Song.mp3',
    currentAbsPath: '/media/Artist - Song.mp3',
    currentSidecarRelPath: 'Artist - Song.cdg',
    currentSidecarAbsPath: '/media/Artist - Song.cdg',
    originalFilename: 'Artist - Song.mp3',
    currentFilename: 'Artist - Song.mp3',
    originalSidecarFilename: 'Artist - Song.cdg',
    currentSidecarFilename: 'Artist - Song.cdg',
    ...overrides,
  });
}

function pairFileInputs(): TrackedFileInput[] {
  return [
    fileInput({
      role: 'audio',
      fileHash: 'audio-hash-1',
      sizeBytes: 2_000,
      currentRelPath: 'Artist - Song.mp3',
      currentAbsPath: '/media/Artist - Song.mp3',
      currentFilename: 'Artist - Song.mp3',
    }),
    fileInput({
      role: 'sidecar',
      fileHash: 'sidecar-hash-1',
      sizeBytes: 1_000,
      currentRelPath: 'Artist - Song.cdg',
      currentAbsPath: '/media/Artist - Song.cdg',
      currentFilename: 'Artist - Song.cdg',
      lastMtime: 1_700_000_100,
    }),
  ];
}

it('creates the database directory, file and schema version with WAL', async () => {
  await withRepository((repository, dbPath) => {
    assert.ok(fs.existsSync(dbPath), 'database file should exist');
    assert.equal(repository.countUnits(), 0);

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const journal = raw.prepare('PRAGMA journal_mode').get() as Record<string, unknown>;
      assert.equal(journal['journal_mode'], 'wal');

      const version = raw.prepare('PRAGMA user_version').get() as Record<string, unknown>;
      assert.equal(version['user_version'], 1);

      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<Record<string, unknown>>;
      assert.deepEqual(
        tables.map((row) => row['name']),
        ['rename_events', 'scan_issues', 'scan_runs', 'tracked_media', 'tracked_media_files'],
      );
    } finally {
      raw.close();
    }
  });
});

it('inserts a single-file unit with ISO timestamps and its file rows', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(unitInput(), [fileInput()]);
    assert.ok(id > 0);

    const unit = repository.getUnit(id);
    assert.ok(unit, 'inserted unit must be readable');
    assert.equal(unit.id, id);
    assert.equal(unit.unitFingerprint, 'unit-fingerprint-1');
    assert.equal(unit.mediaKind, 'single');
    assert.equal(unit.sizeBytesTotal, 1_000);
    assert.equal(unit.currentRelPath, 'Artist - Song.mp4');
    assert.equal(unit.originalRelPath, 'Artist - Song.mp4');
    assert.equal(unit.currentAbsPath, '/media/Artist - Song.mp4');
    assert.equal(unit.currentSidecarRelPath, null);
    assert.equal(unit.currentSidecarAbsPath, null);
    assert.equal(unit.originalFilename, 'Artist - Song.mp4');
    assert.equal(unit.currentFilename, 'Artist - Song.mp4');
    assert.equal(unit.originalArtist, 'Artist');
    assert.equal(unit.currentTitle, 'Song');
    assert.equal(unit.eternalPathId, 1);
    assert.equal(unit.eternalMediaId, 2);
    assert.equal(unit.eternalSongId, 3);
    assert.equal(unit.lastMtime, 1_700_000_000);
    assert.equal(unit.status, 'active');

    for (const timestamp of [unit.firstSeenAt, unit.lastSeenAt, unit.createdAt, unit.updatedAt]) {
      assert.match(timestamp, ISO_8601);
    }
    assert.equal(unit.firstSeenAt, unit.createdAt);
    assert.ok(Date.parse(unit.firstSeenAt) <= Date.parse(unit.lastSeenAt));

    const files = repository.listFilesForUnit(id);
    assert.equal(files.length, 1);
    const file = files[0];
    assert.ok(file);
    assert.equal(file.trackedMediaId, id);
    assert.equal(file.role, 'single');
    assert.equal(file.fileHash, 'file-hash-1');
    assert.equal(file.currentRelPath, 'Artist - Song.mp4');
    assert.equal(file.originalRelPath, 'Artist - Song.mp4');
    assert.equal(file.originalFilename, 'Artist - Song.mp4');
    assert.equal(file.lastMtime, 1_700_000_000);
    assert.match(file.lastSeenAt, ISO_8601);
  });
});

it('inserts a pair unit with audio and sidecar rows and finds it by either hash', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(pairUnitInput(), pairFileInputs());

    const unit = repository.getUnit(id);
    assert.ok(unit);
    assert.equal(unit.mediaKind, 'pair');
    assert.equal(unit.currentRelPath, 'Artist - Song.mp3');
    assert.equal(unit.originalRelPath, 'Artist - Song.mp3');
    assert.equal(unit.currentSidecarRelPath, 'Artist - Song.cdg');
    assert.equal(unit.originalSidecarRelPath, 'Artist - Song.cdg');
    assert.equal(unit.currentSidecarAbsPath, '/media/Artist - Song.cdg');
    assert.equal(unit.originalSidecarFilename, 'Artist - Song.cdg');
    assert.equal(unit.sizeBytesTotal, 3_000);

    const files = repository.listFilesForUnit(id);
    assert.deepEqual(
      files.map((file) => file.role),
      ['audio', 'sidecar'],
    );

    assert.equal(repository.findUnitByFileHash('audio-hash-1')?.id, id);
    assert.equal(repository.findUnitByFileHash('sidecar-hash-1')?.id, id);
    assert.equal(repository.findUnitByFingerprint('pair-fingerprint-1')?.id, id);
  });
});

it('rejects duplicate unit fingerprints and rolls back duplicate file hashes', async () => {
  await withRepository((repository) => {
    repository.insertUnit(unitInput(), [fileInput()]);

    // Same unit fingerprint -> UNIQUE(tracked_media.unit_fingerprint).
    assert.throws(
      () => repository.insertUnit(unitInput(), [fileInput({ fileHash: 'file-hash-2' })]),
      /UNIQUE constraint failed/,
    );

    // Same file hash in another unit -> UNIQUE(tracked_media_files.file_hash);
    // the whole insert transaction must roll back, leaving no partial unit.
    assert.throws(
      () =>
        repository.insertUnit(unitInput({ unitFingerprint: 'unit-fingerprint-3' }), [fileInput()]),
      /UNIQUE constraint failed/,
    );

    assert.equal(repository.countUnits(), 1);
    assert.equal(repository.findUnitByFingerprint('unit-fingerprint-3'), null);
  });
});

it('rejects values outside the SQL CHECK constraints', async () => {
  await withRepository((repository) => {
    assert.throws(
      () =>
        repository.insertUnit(unitInput({ mediaKind: 'bogus' as MediaKind }), [fileInput()]),
      /CHECK constraint failed/,
    );

    assert.throws(
      () =>
        repository.insertUnit(unitInput({ unitFingerprint: 'unit-fingerprint-check' }), [
          fileInput({ role: 'bogus' as FileRole }),
        ]),
      /CHECK constraint failed/,
    );

    assert.equal(repository.countUnits(), 0);
  });
});

it('finds units by fingerprint, file hash and status and counts them', async () => {
  await withRepository((repository) => {
    const activeId = repository.insertUnit(
      unitInput({ unitFingerprint: 'fp-active', eternalMediaId: 10 }),
      [fileInput({ fileHash: 'hash-active' })],
    );
    const missingId = repository.insertUnit(
      unitInput({ unitFingerprint: 'fp-missing', status: 'missing' }),
      [fileInput({ fileHash: 'hash-missing' })],
    );
    repository.insertUnit(unitInput({ unitFingerprint: 'fp-unlinked', status: 'unlinked' }), [
      fileInput({ fileHash: 'hash-unlinked' }),
    ]);

    assert.equal(repository.countUnits(), 3);
    assert.equal(repository.listAllUnits().length, 3);
    assert.deepEqual(
      repository.listUnitsByStatus('missing').map((unit) => unit.id),
      [missingId],
    );
    assert.deepEqual(
      repository.listUnitsByStatus('active').map((unit) => unit.id),
      [activeId],
    );
    assert.deepEqual(repository.listUnitsByStatus('conflict'), []);

    assert.equal(repository.findUnitByFingerprint('fp-missing')?.id, missingId);
    assert.equal(repository.findUnitByFileHash('hash-active')?.id, activeId);
    assert.equal(repository.findUnitByFingerprint('does-not-exist'), null);
    assert.equal(repository.findUnitByFileHash('does-not-exist'), null);
    assert.equal(repository.getUnit(9_999), null);
  });
});

it('updates mutable fields without ever overwriting original_* or first_seen_at', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(unitInput(), [fileInput()]);
    const before = repository.getUnit(id);
    assert.ok(before);

    repository.updateUnit(id, {
      currentRelPath: 'Artist - Song (Clean).mp4',
      currentAbsPath: '/media/Artist - Song (Clean).mp4',
      currentFilename: 'Artist - Song (Clean).mp4',
      currentArtist: 'Artist',
      currentTitle: 'Song (Clean)',
      lastMtime: 1_700_000_500,
      status: 'active',
      lastSeenAt: '2023-11-14T22:30:00.000Z',
    });

    const after = repository.getUnit(id);
    assert.ok(after);
    assert.equal(after.currentRelPath, 'Artist - Song (Clean).mp4');
    assert.equal(after.currentAbsPath, '/media/Artist - Song (Clean).mp4');
    assert.equal(after.currentFilename, 'Artist - Song (Clean).mp4');
    assert.equal(after.currentTitle, 'Song (Clean)');
    assert.equal(after.lastMtime, 1_700_000_500);
    assert.equal(after.lastSeenAt, '2023-11-14T22:30:00.000Z');

    // Immutable columns.
    assert.equal(after.originalRelPath, before.originalRelPath);
    assert.equal(after.originalFilename, before.originalFilename);
    assert.equal(after.originalArtist, before.originalArtist);
    assert.equal(after.originalTitle, before.originalTitle);
    assert.equal(after.originalSidecarFilename, before.originalSidecarFilename);
    assert.equal(after.firstSeenAt, before.firstSeenAt);
    assert.equal(after.createdAt, before.createdAt);
    assert.ok(Date.parse(after.updatedAt) >= Date.parse(before.updatedAt));

    // An empty update is allowed and only refreshes updated_at.
    repository.updateUnit(id, {});
    assert.equal(repository.getUnit(id)?.currentRelPath, 'Artist - Song (Clean).mp4');
  });
});

it('touchUnit refreshes lastSeenAt/updatedAt and keeps the mtime when none is known', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(unitInput(), [fileInput()]);

    repository.touchUnit(id, '2024-01-01T00:00:00.000Z', 1_700_000_999);
    const touched = repository.getUnit(id);
    assert.ok(touched);
    assert.equal(touched.lastSeenAt, '2024-01-01T00:00:00.000Z');
    assert.equal(touched.updatedAt, '2024-01-01T00:00:00.000Z');
    assert.equal(touched.lastMtime, 1_700_000_999);

    repository.touchUnit(id, '2024-01-02T00:00:00.000Z', null);
    const touchedAgain = repository.getUnit(id);
    assert.ok(touchedAgain);
    assert.equal(touchedAgain.lastSeenAt, '2024-01-02T00:00:00.000Z');
    assert.equal(touchedAgain.lastMtime, 1_700_000_999);
  });
});

it('setUnitStatus and setUnitEternalLink persist changes and keep originals', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(unitInput(), [fileInput()]);
    const before = repository.getUnit(id);
    assert.ok(before);

    repository.setUnitStatus(id, 'missing', '2024-02-01T00:00:00.000Z');
    const missing = repository.getUnit(id);
    assert.ok(missing);
    assert.equal(missing.status, 'missing');
    assert.equal(missing.updatedAt, '2024-02-01T00:00:00.000Z');
    assert.equal(missing.originalRelPath, before.originalRelPath);

    repository.setUnitEternalLink(id, { pathId: 7, mediaId: 8, songId: 9 }, '2024-02-02T00:00:00.000Z');
    const linked = repository.getUnit(id);
    assert.ok(linked);
    assert.equal(linked.eternalPathId, 7);
    assert.equal(linked.eternalMediaId, 8);
    assert.equal(linked.eternalSongId, 9);

    repository.setUnitEternalLink(id, null, '2024-02-03T00:00:00.000Z');
    const unlinked = repository.getUnit(id);
    assert.ok(unlinked);
    assert.equal(unlinked.eternalPathId, null);
    assert.equal(unlinked.eternalMediaId, null);
    assert.equal(unlinked.eternalSongId, null);
    assert.equal(unlinked.originalFilename, before.originalFilename);
    assert.equal(unlinked.firstSeenAt, before.firstSeenAt);
  });
});

it('upserts file rows by file hash without touching the original columns', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(pairUnitInput(), pairFileInputs());

    repository.upsertFile(
      id,
      fileInput({
        role: 'audio',
        fileHash: 'audio-hash-1',
        sizeBytes: 2_100,
        currentRelPath: 'Artist - Song (Renamed).mp3',
        currentAbsPath: '/media/Artist - Song (Renamed).mp3',
        currentFilename: 'Artist - Song (Renamed).mp3',
        lastMtime: 1_700_000_777,
      }),
    );

    const files = repository.listFilesForUnit(id);
    assert.equal(files.length, 2, 'upsert by file hash must not duplicate the row');
    const audio = files.find((file) => file.role === 'audio');
    assert.ok(audio);
    assert.equal(audio.currentRelPath, 'Artist - Song (Renamed).mp3');
    assert.equal(audio.currentFilename, 'Artist - Song (Renamed).mp3');
    assert.equal(audio.sizeBytes, 2_100);
    assert.equal(audio.lastMtime, 1_700_000_777);
    // First-seen path/name are immutable.
    assert.equal(audio.originalRelPath, 'Artist - Song.mp3');
    assert.equal(audio.originalFilename, 'Artist - Song.mp3');

    // A new hash inserts a new row.
    repository.upsertFile(id, fileInput({ role: 'single', fileHash: 'extra-hash' }));
    assert.equal(repository.listFilesForUnit(id).length, 3);
  });
});

it('lists one de-duplicated alias row per distinct original/current name set', async () => {
  await withRepository((repository) => {
    const firstId = repository.insertUnit(unitInput({ unitFingerprint: 'alias-fp-1' }), [
      fileInput({ fileHash: 'alias-hash-1' }),
    ]);
    const secondId = repository.insertUnit(
      unitInput({
        unitFingerprint: 'alias-fp-2',
        currentRelPath: 'Other - Tune.mp4',
        currentAbsPath: '/media/Other - Tune.mp4',
        originalFilename: 'Other - Tune.mp4',
        currentFilename: 'Other - Tune.mp4',
        originalArtist: 'Other',
        originalTitle: 'Tune',
        currentArtist: 'Other',
        currentTitle: 'Tune',
      }),
      [fileInput({ fileHash: 'alias-hash-2' })],
    );
    // Different unit, identical alias names: the provider feed only needs one row.
    repository.insertUnit(unitInput({ unitFingerprint: 'alias-fp-3' }), [
      fileInput({ fileHash: 'alias-hash-3' }),
    ]);

    const aliases = repository.listTrackedAliases();
    assert.equal(aliases.length, 2);
    assert.deepEqual(
      aliases.map((alias) => alias.trackedMediaId),
      [firstId, secondId],
    );
    const first = aliases[0];
    assert.ok(first);
    assert.equal(first.mediaKind, 'single');
    assert.equal(first.status, 'active');
    assert.equal(first.originalFilename, 'Artist - Song.mp4');
    assert.equal(first.currentFilename, 'Artist - Song.mp4');
    assert.equal(first.originalArtist, 'Artist');
    assert.equal(first.currentTitle, 'Song');
  });
});

it('records rename events, lists newest first with a limit and stores apply results', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(unitInput(), [fileInput()]);

    const older: RenameEventInput = {
      trackedMediaId: id,
      role: 'single',
      oldRelPath: 'Artist - Song.mp4',
      newRelPath: 'Artist - Song (v1).mp4',
      detectedAt: '2024-01-01T00:00:00.000Z',
      appliedToEternal: false,
      error: null,
    };
    const newer: RenameEventInput = {
      trackedMediaId: id,
      role: 'audio',
      oldRelPath: 'Artist - Song.mp3',
      newRelPath: 'Artist - Song (v2).mp3',
      detectedAt: '2024-01-02T00:00:00.000Z',
      appliedToEternal: true,
      error: null,
    };

    const olderId = repository.insertRenameEvent(older);
    const newerId = repository.insertRenameEvent(newer);

    const events = repository.listRenameEvents(10);
    assert.deepEqual(
      events.map((event) => event.id),
      [newerId, olderId],
    );
    assert.equal(repository.listRenameEvents(1).length, 1);
    assert.equal(repository.listRenameEvents(0).length, 0);

    repository.updateRenameEventApplied(olderId, true, 'Eternal DB was busy');
    const updated = repository.listRenameEvents(10).find((event) => event.id === olderId);
    assert.ok(updated);
    assert.equal(updated.appliedToEternal, true);
    assert.equal(updated.error, 'Eternal DB was busy');
  });
});

it('lists per-unit rename events oldest first for dry-run replay', async () => {
  await withRepository((repository) => {
    const firstUnitId = repository.insertUnit(unitInput({ unitFingerprint: 'replay-fp-1' }), [
      fileInput({ fileHash: 'replay-hash-1' }),
    ]);
    const secondUnitId = repository.insertUnit(
      unitInput({
        unitFingerprint: 'replay-fp-2',
        currentRelPath: 'Other - Tune.mp4',
        currentAbsPath: '/media/Other - Tune.mp4',
        originalFilename: 'Other - Tune.mp4',
        currentFilename: 'Other - Tune.mp4',
      }),
      [
        fileInput({
          fileHash: 'replay-hash-2',
          currentRelPath: 'Other - Tune.mp4',
          currentAbsPath: '/media/Other - Tune.mp4',
          currentFilename: 'Other - Tune.mp4',
        }),
      ],
    );

    const pending = { appliedToEternal: false, error: null } as const;
    // Inserted out of chronological order on purpose: ordering must come from
    // detected_at, not from the row id.
    const newestId = repository.insertRenameEvent({
      ...pending,
      trackedMediaId: firstUnitId,
      role: 'single',
      oldRelPath: 'b.mp4',
      newRelPath: 'c.mp4',
      detectedAt: '2024-01-03T00:00:00.000Z',
    });
    const otherUnitId = repository.insertRenameEvent({
      ...pending,
      trackedMediaId: secondUnitId,
      role: 'single',
      oldRelPath: 'x.mp4',
      newRelPath: 'y.mp4',
      detectedAt: '2024-01-02T00:00:00.000Z',
    });
    const oldestId = repository.insertRenameEvent({
      ...pending,
      trackedMediaId: firstUnitId,
      role: 'single',
      oldRelPath: 'a.mp4',
      newRelPath: 'b.mp4',
      detectedAt: '2024-01-01T00:00:00.000Z',
    });
    const middleId = repository.insertRenameEvent({
      ...pending,
      trackedMediaId: firstUnitId,
      role: 'single',
      oldRelPath: 'a (v2).mp4',
      newRelPath: 'b (v2).mp4',
      detectedAt: '2024-01-02T00:00:00.000Z',
    });

    const firstUnitEvents = repository.listRenameEventsForUnit(firstUnitId);
    assert.deepEqual(
      firstUnitEvents.map((event) => event.id),
      [oldestId, middleId, newestId],
    );
    assert.deepEqual(
      firstUnitEvents.map((event) => event.newRelPath),
      ['b.mp4', 'b (v2).mp4', 'c.mp4'],
    );
    assert.ok(firstUnitEvents.every((event) => event.trackedMediaId === firstUnitId));
    assert.equal(firstUnitEvents[0]?.appliedToEternal, false);
    assert.equal(firstUnitEvents[0]?.error, null);

    const secondUnitEvents = repository.listRenameEventsForUnit(secondUnitId);
    assert.deepEqual(
      secondUnitEvents.map((event) => event.id),
      [otherUnitId],
    );

    // Unknown unit: empty array, not null and not an error.
    assert.deepEqual(repository.listRenameEventsForUnit(9_999), []);
    // The global newest-first listing is unaffected.
    assert.equal(repository.listRenameEvents(10).length, 4);
  });
});

it('tracks scan runs and returns the latest finished run', async () => {
  await withRepository((repository) => {
    assert.equal(repository.getLastScanRun(), null);

    const first = repository.startScanRun('2024-01-01T00:00:00.000Z');
    // A still-running scan is not a "last scan".
    assert.equal(repository.getLastScanRun(), null);

    repository.finishScanRun(first, {
      finishedAt: '2024-01-01T00:01:00.000Z',
      unitsSeen: 4,
      filesSeen: 5,
      newUnits: 1,
      renamesDetected: 2,
      conflicts: 1,
      incompletes: 1,
      error: null,
    });

    const last = repository.getLastScanRun();
    assert.ok(last);
    assert.equal(last.id, first);
    assert.equal(last.startedAt, '2024-01-01T00:00:00.000Z');
    assert.equal(last.finishedAt, '2024-01-01T00:01:00.000Z');
    assert.equal(last.unitsSeen, 4);
    assert.equal(last.filesSeen, 5);
    assert.equal(last.newUnits, 1);
    assert.equal(last.renamesDetected, 2);
    assert.equal(last.conflicts, 1);
    assert.equal(last.incompletes, 1);
    assert.equal(last.error, null);

    // The unfinished newer run must not hide the last finished one.
    const second = repository.startScanRun('2024-01-02T00:00:00.000Z');
    assert.equal(repository.getLastScanRun()?.id, first);

    repository.finishScanRun(second, {
      finishedAt: '2024-01-02T00:01:00.000Z',
      unitsSeen: 4,
      filesSeen: 5,
      newUnits: 0,
      renamesDetected: 0,
      conflicts: 0,
      incompletes: 0,
      error: 'scan aborted',
    });
    const newest = repository.getLastScanRun();
    assert.ok(newest);
    assert.equal(newest.id, second);
    assert.equal(newest.error, 'scan aborted');
  });
});

it('syncs scan issues: keeps open ones, resolves vanished ones and reopens later', async () => {
  await withRepository((repository) => {
    const incomplete: ScanIssueInput = {
      kind: 'incomplete',
      relPaths: ['dir/Artist - Song.mp3'],
      detail: 'audio without sidecar',
      detectedAt: '2024-01-01T00:00:00.000Z',
    };
    const conflict: ScanIssueInput = {
      kind: 'conflict',
      relPaths: ['Artist - Song.mp3', 'Artist - Song.cdg', 'Artist - Song.ogg'],
      detail: 'two audio files share one sidecar',
      detectedAt: '2024-01-01T00:00:00.000Z',
    };

    repository.syncScanIssues(1, [incomplete, conflict], '2024-01-01T00:01:00.000Z');

    const openIncomplete = repository.listOpenIssues('incomplete');
    assert.equal(openIncomplete.length, 1);
    const firstIncomplete = openIncomplete[0];
    assert.ok(firstIncomplete);
    assert.equal(firstIncomplete.resolvedAt, null);
    assert.equal(firstIncomplete.detail, 'audio without sidecar');
    assert.deepEqual(firstIncomplete.relPaths, ['dir/Artist - Song.mp3']);
    assert.equal(repository.listOpenIssues('conflict').length, 1);

    // Reordered relPaths and a refreshed detail describe the same open issue.
    repository.syncScanIssues(
      2,
      [
        { ...incomplete, relPaths: ['dir/Artist - Song.mp3', 'dir/Artist - Song.mp3'] },
        {
          ...conflict,
          relPaths: ['Artist - Song.ogg', 'Artist - Song.cdg', 'Artist - Song.mp3'],
          detail: 'two audio files share one sidecar (still)',
        },
      ],
      '2024-01-02T00:00:00.000Z',
    );

    const stillOpen = repository.listOpenIssues('conflict');
    assert.equal(stillOpen.length, 1, 'identity is (kind, sorted rel_paths)');
    assert.equal(stillOpen[0]?.detail, 'two audio files share one sidecar (still)');
    assert.equal(stillOpen[0]?.detectedAt, '2024-01-01T00:00:00.000Z');
    assert.equal(repository.listOpenIssues('incomplete').length, 1);

    // Incomplete issue vanished; conflict issue still seen.
    repository.syncScanIssues(3, [conflict], '2024-01-03T00:00:00.000Z');
    assert.equal(repository.listOpenIssues('incomplete').length, 0);
    assert.equal(repository.listOpenIssues('conflict').length, 1);

    // The vanished issue is detected again: a new open row, not a duplicate.
    repository.syncScanIssues(4, [incomplete], '2024-01-04T00:00:00.000Z');
    const reopened = repository.listOpenIssues('incomplete');
    assert.equal(reopened.length, 1);
    assert.notEqual(reopened[0]?.id, firstIncomplete.id);
    // Only the kinds reported by the latest sync are resolved.
    assert.equal(repository.listOpenIssues('conflict').length, 0);

    // Duplicate issues in one scan are collapsed to one open row.
    repository.syncScanIssues(5, [incomplete, incomplete], '2024-01-05T00:00:00.000Z');
    assert.equal(repository.listOpenIssues('incomplete').length, 1);
  });
});

it('never deletes units when files go missing', async () => {
  await withRepository((repository) => {
    const id = repository.insertUnit(unitInput(), [fileInput()]);
    repository.setUnitStatus(id, 'missing', '2024-01-01T00:00:00.000Z');

    assert.equal(repository.countUnits(), 1);
    assert.equal(repository.getUnit(id)?.status, 'missing');
    assert.deepEqual(
      repository.listUnitsByStatus('missing').map((unit) => unit.id),
      [id],
    );
    assert.equal(repository.listFilesForUnit(id).length, 1);
  });
});

it('persists data across close/reopen and close() is idempotent', async () => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'media-tracker-db-reopen-'));
  const dbPath = path.join(tempDir, 'tracker.sqlite');

  try {
    const first = openTrackerRepository({ dbPath, logger: silentLogger });
    const id = first.insertUnit(unitInput(), [fileInput()]);
    assert.equal(first.countUnits(), 1);
    first.close();
    first.close(); // must not throw

    const second = openTrackerRepository({ dbPath, logger: silentLogger });
    try {
      assert.equal(second.countUnits(), 1);
      assert.equal(second.getUnit(id)?.unitFingerprint, 'unit-fingerprint-1');
    } finally {
      second.close();
    }
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
