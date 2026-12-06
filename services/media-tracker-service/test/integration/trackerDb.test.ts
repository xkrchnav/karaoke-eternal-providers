import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  makeTempDir,
  openTestRepository,
  removeTempDir,
  seedUnit,
  testConfig,
} from '../helpers.js';

test('the tracker database migrates, persists and paginates the curation queue', async (t) => {
  const root = await makeTempDir();
  t.after(() => removeTempDir(root));

  const config = testConfig({
    MEDIA_ROOT: path.join(root, 'media'),
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
  });
  const repository = openTestRepository(config.trackerDbPath);

  const first = seedUnit(repository, { primaryRelPath: 'one.mp3' }).unit;
  const second = seedUnit(repository, { primaryRelPath: 'two.mp3' }).unit;
  const third = seedUnit(repository, { primaryRelPath: 'three.mp3' }).unit;

  for (const [unit, index] of [
    [first, 0],
    [second, 1],
    [third, 2],
  ] as const) {
    repository.insertCuration({
      trackedMediaId: unit.id,
      status: 'pending',
      proposedArtist: `Artist ${String.fromCharCode(65 + (index ?? 0))}`,
      proposedTitle: `Song ${index}`,
      autoApprovalReason: null,
      notes: null,
      reviewedBy: null,
      reviewedAt: null,
    });
  }

  const pageOne = repository.listCuration(['pending'], { page: 1, pageSize: 2 });
  assert.equal(pageOne.total, 3);
  assert.equal(pageOne.items.length, 2);
  assert.equal(pageOne.page, 1);
  assert.equal(pageOne.pageSize, 2);

  const pageTwo = repository.listCuration(['pending'], { page: 2, pageSize: 2 });
  assert.equal(pageTwo.total, 3);
  assert.equal(pageTwo.items.length, 1);

  const search = repository.listCuration(['pending'], { search: 'artist b' });
  assert.equal(search.total, 1);
  assert.equal(search.items[0]?.proposedArtist, 'Artist B');

  assert.equal(repository.countCuration(['pending']), 3);
  assert.equal(repository.countCuration(['approved']), 0);

  repository.close();

  // Reopening the same file must not re-run migrations or lose state.
  const reopened = openTestRepository(config.trackerDbPath);
  assert.equal(reopened.countUnits(), 3);
  assert.equal(reopened.listCuration(['pending'], {}).total, 3);
  reopened.close();
});

test('advisory locks expire and only the holder can release them', async (t) => {
  const root = await makeTempDir();

  const config = testConfig({
    MEDIA_ROOT: path.join(root, 'media'),
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
  });
  const repository = openTestRepository(config.trackerDbPath);
  t.after(async () => {
    repository.close();
    await removeTempDir(root);
  });

  const unit = seedUnit(repository, { primaryRelPath: 'locked.mp3' }).unit;
  const now = new Date('2026-01-01T00:00:00.000Z');
  const expires = new Date(now.getTime() + 60_000);

  assert.equal(
    repository.acquireLock(unit.id, 'holder-a', now.toISOString(), expires.toISOString()),
    true,
  );
  assert.equal(repository.isUnitLocked(unit.id, now.toISOString()), true);

  assert.equal(
    repository.acquireLock(
      unit.id,
      'holder-b',
      new Date(now.getTime() + 1_000).toISOString(),
      new Date(now.getTime() + 61_000).toISOString(),
    ),
    false,
  );

  repository.releaseLock(unit.id, 'holder-b');
  assert.equal(repository.isUnitLocked(unit.id, now.toISOString()), true);

  // After the TTL the lock can be replaced.
  const later = new Date(now.getTime() + 61_000);
  assert.equal(
    repository.acquireLock(
      unit.id,
      'holder-b',
      later.toISOString(),
      new Date(later.getTime() + 60_000).toISOString(),
    ),
    true,
  );

  repository.releaseLock(unit.id, 'holder-b');
  assert.equal(repository.isUnitLocked(unit.id, later.toISOString()), false);
});

test('known artists record the first display casing and increment usage', async (t) => {
  const root = await makeTempDir();

  const config = testConfig({
    MEDIA_ROOT: path.join(root, 'media'),
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
  });
  const repository = openTestRepository(config.trackerDbPath);
  t.after(async () => {
    repository.close();
    await removeTempDir(root);
  });

  repository.recordArtistApproval('artist', 'Artist', '2026-01-01T00:00:00.000Z');
  repository.recordArtistApproval('artist', 'ARTIST', '2026-01-02T00:00:00.000Z');

  const known = repository.findKnownArtistByKey('artist');
  assert.equal(known?.displayArtist, 'Artist');
  assert.equal(known?.approveCount, 2);
  assert.equal(known?.firstApprovedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(repository.listKnownArtists().length, 1);
});
