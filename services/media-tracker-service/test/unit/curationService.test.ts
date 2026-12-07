import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { CurationService } from '../../src/curation/curationService.js';
import type { CurationFileSystem } from '../../src/curation/curationService.js';
import { AppError } from '../../src/errors.js';
import { createLogger } from '../../src/logger.js';
import { CURATION_DISABLED_ENV, CURATION_ENV, openTestRepository, makeTempDir, materializeUnit, removeTempDir, seedUnit, testConfig } from '../helpers.js';
import type { Config, TrackerRepository } from '../../src/types.js';

interface Setup {
  root: string;
  mediaRoot: string;
  config: Config;
  repository: TrackerRepository;
  curation: CurationService;
  cleanup(): Promise<void>;
}

async function setup(
  overrides: Record<string, string | undefined> = {},
  fileSystem?: CurationFileSystem,
): Promise<Setup> {
  const root = await makeTempDir();
  const mediaRoot = path.join(root, 'media');
  await fs.mkdir(mediaRoot, { recursive: true });

  const config = testConfig({
    ...CURATION_ENV,
    MEDIA_ROOT: mediaRoot,
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
    ...overrides,
  });
  const repository = openTestRepository(config.trackerDbPath);
  const curation = new CurationService({
    config,
    repository,
    logger: createLogger('silent'),
    ...(fileSystem === undefined ? {} : { fileSystem }),
  });

  return {
    root,
    mediaRoot,
    config,
    repository,
    curation,
    async cleanup() {
      repository.close();
      await removeTempDir(root);
    },
  };
}

function assertAppError(error: unknown, status: number, pattern?: RegExp): boolean {
  assert.ok(error instanceof AppError, `expected AppError, got ${String(error)}`);
  assert.equal(error.status, status);
  if (pattern !== undefined) assert.match(error.message, pattern);
  return true;
}

async function listNames(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).sort();
}

test('approving a single file renames it and records the full audit trail', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'weird_name.mp4',
    primaryContent: 'video-bytes',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  const result = await s.curation.approve(queue.queueId, { artist: 'The Artist', title: 'A Song' }, 'admin');

  assert.equal(result.item.status, 'approved');
  assert.equal(result.item.approvedArtist, 'The Artist');
  assert.equal(result.item.approvedTitle, 'A Song');
  assert.equal(result.item.approvedFilename, 'The Artist - A Song.mp4');
  assert.equal(result.item.reviewedBy, 'admin');
  assert.deepEqual(result.renamed, [
    { role: 'single', oldRelPath: 'weird_name.mp4', newRelPath: 'The Artist - A Song.mp4' },
  ]);

  const renamed = s.repository.getUnit(unit.id);
  assert.equal(renamed?.currentRelPath, 'The Artist - A Song.mp4');
  assert.equal(renamed?.currentFilename, 'The Artist - A Song.mp4');
  assert.equal(renamed?.currentArtist, 'The Artist');
  assert.equal(renamed?.currentTitle, 'A Song');
  assert.equal(renamed?.originalRelPath, 'weird_name.mp4');
  assert.equal(renamed?.originalFilename, 'weird_name.mp4');

  assert.deepEqual(await listNames(s.mediaRoot), ['The Artist - A Song.mp4']);

  const events = s.repository.listRenameEventsForUnit(unit.id);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.performedBy, 'admin');
  assert.equal(events[0]?.oldRelPath, 'weird_name.mp4');
  assert.equal(events[0]?.newRelPath, 'The Artist - A Song.mp4');

  const learned = s.repository.findKnownArtistByKey('artist');
  assert.equal(learned?.displayArtist, 'The Artist');
  assert.equal(learned?.approveCount, 1);
});

test('approving a pair renames both files to the same base name', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    mediaKind: 'pair',
    primaryRelPath: 'old.mp3',
    primaryContent: 'audio-bytes',
    sidecarRelPath: 'old.cdg',
    sidecarContent: 'lyrics',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  const result = await s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song (Live)' }, 'admin');

  assert.equal(result.item.approvedFilename, 'Artist - Song (Live).mp3');
  assert.equal(result.item.approvedSidecarFilename, 'Artist - Song (Live).cdg');
  assert.deepEqual(await listNames(s.mediaRoot), ['Artist - Song (Live).cdg', 'Artist - Song (Live).mp3']);

  const renamed = s.repository.getUnit(unit.id);
  assert.equal(renamed?.currentSidecarRelPath, 'Artist - Song (Live).cdg');
  assert.deepEqual(
    result.renamed.map((rename) => rename.role),
    ['sidecar', 'audio'],
  );
});

test('a case-only approval goes through a temporary name', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'artist - song.mp3',
    primaryContent: 'audio',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'artist', 'song');

  await s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin');

  const names = await listNames(s.mediaRoot);
  assert.ok(names.includes('Artist - Song.mp3'));
  assert.ok(!names.includes('artist - song.mp3'));
  assert.equal(s.repository.getUnit(unit.id)?.currentRelPath, 'Artist - Song.mp3');
});

test('a case-only approval works on a share that gives every spelling its own inode', async (t) => {
  // Emulates a case-insensitive SMB share mounted with noserverino: looking up
  // another spelling of an existing name finds that file under a new inode number.
  const realFs = fs;
  const s = await setup(
    {},
    {
      async lstat(filePath, options) {
        const name = path.basename(filePath);
        const listed = (await realFs.readdir(path.dirname(filePath)).catch(() => [] as string[])).includes(name);
        const lowerCase = path.join(path.dirname(filePath), name.toLowerCase());
        if (listed || lowerCase === filePath) return realFs.lstat(filePath, options);
        const stats = await realFs.lstat(lowerCase, options);
        return {
          dev: stats.dev,
          ino: stats.ino + 1n,
          size: stats.size,
          isFile: () => stats.isFile(),
          isSymbolicLink: () => stats.isSymbolicLink(),
        };
      },
      realpath: (filePath) => realFs.realpath(filePath),
      rename: (oldPath, newPath) => realFs.rename(oldPath, newPath),
      unlink: (filePath) => realFs.unlink(filePath),
      link: (existingPath, newPath) => realFs.link(existingPath, newPath),
    },
  );
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    mediaKind: 'pair',
    primaryRelPath: 'artist - song.mp3',
    primaryContent: 'audio',
    sidecarRelPath: 'artist - song.cdg',
    sidecarContent: 'lyrics',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'artist', 'song');

  await s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin');

  assert.deepEqual(await listNames(s.mediaRoot), ['Artist - Song.cdg', 'Artist - Song.mp3']);
  assert.equal(await fs.readFile(path.join(s.mediaRoot, 'Artist - Song.mp3'), 'utf8'), 'audio');
  assert.equal(s.repository.getUnit(unit.id)?.currentRelPath, 'Artist - Song.mp3');
});

test('an existing target file rejects the approval without renaming anything', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'old.mp3',
    primaryContent: 'old',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  await fs.writeFile(path.join(s.mediaRoot, 'Artist - Song.mp3'), 'other file');

  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');
  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /already exists/),
  );

  assert.deepEqual((await listNames(s.mediaRoot)).sort(), ['Artist - Song.mp3', 'old.mp3']);
  assert.equal(s.repository.getUnit(unit.id)?.currentRelPath, 'old.mp3');
  assert.equal(s.repository.getCurationItem(queue.queueId)?.status, 'pending');
});

test('a unit whose file disappeared cannot be approved', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'old.mp3',
    primaryContent: 'old',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  await fs.unlink(path.join(s.mediaRoot, 'old.mp3'));

  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');
  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /no longer on disk/),
  );
});

test('a unit that is not active cannot be approved', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'old.mp3',
    primaryContent: 'old',
    status: 'missing',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /files are missing/),
  );
});

test('empty or unusable artist/title values are rejected with 400', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, { primaryRelPath: 'old.mp3' });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: '   ', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 400),
  );
  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: '???', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 400, /usable character/),
  );
});

test('a live advisory lock rejects a concurrent approval', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, { primaryRelPath: 'old.mp3' });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  const now = new Date();
  const expires = new Date(now.getTime() + 60_000);
  assert.equal(
    s.repository.acquireLock(unit.id, 'other-approval', now.toISOString(), expires.toISOString()),
    true,
  );

  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /already working on this unit/),
  );
});

test('a failed rename rolls the first file back and keeps the queue pending', async (t) => {
  let linkCalls = 0;
  const realFs = fs;
  const failingFs: CurationFileSystem = {
    lstat: (filePath, options) => realFs.lstat(filePath, options),
    realpath: (filePath) => realFs.realpath(filePath),
    rename: (oldPath, newPath) => realFs.rename(oldPath, newPath),
    unlink: (filePath) => realFs.unlink(filePath),
    async link(existingPath, newPath) {
      linkCalls += 1;
      if (linkCalls === 2) throw Object.assign(new Error('injected link failure'), { code: 'EIO' });
      await realFs.link(existingPath, newPath);
    },
  };

  const s = await setup({}, failingFs);
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    mediaKind: 'pair',
    primaryRelPath: 'old.mp3',
    primaryContent: 'audio',
    sidecarRelPath: 'old.cdg',
    sidecarContent: 'lyrics',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'New Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 500, /injected link failure/),
  );

  assert.deepEqual(await listNames(s.mediaRoot), ['old.cdg', 'old.mp3']);
  assert.equal(s.repository.getUnit(unit.id)?.currentRelPath, 'old.mp3');
  const item = s.repository.getCurationItem(queue.queueId);
  assert.equal(item?.status, 'pending');
  assert.match(item?.notes ?? '', /injected link failure/);
});

test('an approval refuses files whose content changed since the scan', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'old.mp4',
    primaryContent: 'scanned content',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  // Same size, different bytes: a size check alone would not notice.
  await fs.writeFile(path.join(s.mediaRoot, 'old.mp4'), 'swapped content');

  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');
  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /changed since the last scan/),
  );

  assert.deepEqual(await listNames(s.mediaRoot), ['old.mp4']);
  assert.equal(await fs.readFile(path.join(s.mediaRoot, 'old.mp4'), 'utf8'), 'swapped content');
});

test('two approvals cannot claim the same curated name', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const first = seedUnit(s.repository, { primaryRelPath: 'first.mp4', primaryContent: 'first video' });
  const second = seedUnit(s.repository, { primaryRelPath: 'second.mp4', primaryContent: 'second video' });
  await materializeUnit(s.mediaRoot, s.repository, first.trackedMediaId);
  await materializeUnit(s.mediaRoot, s.repository, second.trackedMediaId);
  const firstItem = await s.curation.enqueueNewUnit(first.unit, null, null);
  const secondItem = await s.curation.enqueueNewUnit(second.unit, null, null);

  const results = await Promise.allSettled([
    s.curation.approve(firstItem.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    s.curation.approve(secondItem.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
  ]);

  assert.deepEqual(
    results.map((result) => result.status).sort(),
    ['fulfilled', 'rejected'],
  );
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected');
  assertAppError(rejected.reason, 409);

  const names = await listNames(s.mediaRoot);
  assert.equal(names.length, 2);
  assert.ok(names.includes('Artist - Song.mp4'));
  const contents = await Promise.all(names.map((name) => fs.readFile(path.join(s.mediaRoot, name), 'utf8')));
  assert.deepEqual(contents.sort(), ['first video', 'second video']);
});

test('a case-only approval never replaces a distinct file that already uses the name', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  // Only meaningful on a case-sensitive filesystem, where both spellings can coexist.
  await fs.writeFile(path.join(s.mediaRoot, 'probe'), '');
  const caseInsensitive = await fs
    .access(path.join(s.mediaRoot, 'PROBE'))
    .then(() => true)
    .catch(() => false);
  await fs.unlink(path.join(s.mediaRoot, 'probe'));
  if (caseInsensitive) {
    t.skip('the temp filesystem is case-insensitive');
    return;
  }

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'artist - song.mp3',
    primaryContent: 'tracked audio',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  await fs.writeFile(path.join(s.mediaRoot, 'Artist - Song.mp3'), 'not tracked yet');

  const queue = await s.curation.enqueueNewUnit(unit, 'artist', 'song');
  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /already exists/),
  );

  assert.equal(await fs.readFile(path.join(s.mediaRoot, 'artist - song.mp3'), 'utf8'), 'tracked audio');
  assert.equal(await fs.readFile(path.join(s.mediaRoot, 'Artist - Song.mp3'), 'utf8'), 'not tracked yet');
});

test('an approval refuses a folder that now resolves outside the media root', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'sub/old.mp4',
    primaryContent: 'video',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);

  // Replace the scanned folder with a link to a folder outside the library.
  const outside = path.join(s.root, 'outside');
  await fs.rename(path.join(s.mediaRoot, 'sub'), outside);
  try {
    await fs.symlink(outside, path.join(s.mediaRoot, 'sub'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');
  await assert.rejects(
    s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 409, /outside the media root/),
  );

  assert.deepEqual(await listNames(outside), ['old.mp4']);
});

test('skip, unskip and reopen keep history', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  const { unit, trackedMediaId } = seedUnit(s.repository, { primaryRelPath: 'old.mp3', primaryContent: 'x' });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  const skipped = s.curation.skip(queue.queueId, 'admin');
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reviewedBy, 'admin');
  assert.throws(() => s.curation.skip(queue.queueId, 'admin'), (error: unknown) =>
    assertAppError(error, 409),
  );

  const unskipped = s.curation.unskip(queue.queueId);
  assert.equal(unskipped.status, 'pending');

  const approved = await s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Song' }, 'admin');
  assert.equal(approved.item.status, 'approved');
  assert.equal(approved.item.approvedFilename, 'Artist - Song.mp3');

  const reopened = s.curation.reopen(queue.queueId, 'admin');
  assert.equal(reopened.status, 'pending');
  assert.equal(reopened.approvedFilename, 'Artist - Song.mp3');

  const reapproved = await s.curation.approve(queue.queueId, { artist: 'Artist', title: 'Other' }, 'admin');
  assert.equal(reapproved.item.approvedFilename, 'Artist - Other.mp3');
  assert.deepEqual(await listNames(s.mediaRoot), ['Artist - Other.mp3']);
});

test('auto-approval renames immediately when the artist is known', async (t) => {
  const s = await setup({ AUTO_APPROVE_KNOWN_ARTISTS: 'true' });
  t.after(() => s.cleanup());

  s.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'unknown file.mp3',
    primaryContent: 'audio',
    artist: null,
    title: null,
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);

  const item = await s.curation.enqueueNewUnit(unit, 'Artist', 'A Song');

  assert.equal(item.status, 'auto_approved');
  assert.equal(item.reviewedBy, 'auto');
  assert.equal(item.approvedFilename, 'Artist - A Song.mp3');
  assert.deepEqual(await listNames(s.mediaRoot), ['Artist - A Song.mp3']);
  assert.equal(s.repository.getUnit(unit.id)?.currentRelPath, 'Artist - A Song.mp3');
  assert.equal(s.repository.findKnownArtistByKey('artist')?.approveCount, 2);
});

test('known artists never trigger a rename while curation is disabled', async (t) => {
  const s = await setup({ ...CURATION_DISABLED_ENV, AUTO_APPROVE_KNOWN_ARTISTS: 'true' });
  t.after(() => s.cleanup());

  // A known artist kept in the database from an earlier admin session.
  s.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'unknown file.mp3',
    primaryContent: 'audio',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);

  const item = await s.curation.enqueueNewUnit(unit, 'Artist', 'A Song');

  assert.equal(item.status, 'pending');
  assert.equal(item.autoApprovalReason, null);
  assert.deepEqual(await listNames(s.mediaRoot), ['unknown file.mp3']);
  await assert.rejects(
    s.curation.approve(item.queueId, { artist: 'Artist', title: 'A Song' }, 'admin'),
    (error: unknown) => assertAppError(error, 503, /curation is disabled/),
  );
  assert.deepEqual(await listNames(s.mediaRoot), ['unknown file.mp3']);
});

test('the auto-approval blocklist keeps a known artist pending', async (t) => {
  const s = await setup({
    AUTO_APPROVE_KNOWN_ARTISTS: 'true',
    AUTO_APPROVE_BLOCKLIST: 'various artists',
  });
  t.after(() => s.cleanup());

  s.repository.recordArtistApproval('various artists', 'Various Artists', new Date().toISOString());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'random.mp3',
    primaryContent: 'audio',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);

  const item = await s.curation.enqueueNewUnit(unit, 'Various Artists', 'Song');

  assert.equal(item.status, 'pending');
  assert.match(item.autoApprovalReason ?? '', /blocklist/);
  assert.equal(s.repository.getUnit(unit.id)?.currentRelPath, 'random.mp3');
});

test('a failed auto-approval falls back to pending with a note', async (t) => {
  const s = await setup({ AUTO_APPROVE_KNOWN_ARTISTS: 'true' });
  t.after(() => s.cleanup());

  s.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());

  // The file is missing on disk, so the auto-approval verification fails.
  const { unit } = seedUnit(s.repository, {
    primaryRelPath: 'missing.mp3',
    primaryContent: 'audio',
  });

  const item = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  assert.equal(item.status, 'pending');
  assert.match(item.notes ?? '', /auto-approval failed/);
});

test('approval reuses an existing artist spelling instead of creating a duplicate', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  s.repository.recordArtistApproval('artist', 'The Artist', new Date().toISOString());

  const { unit, trackedMediaId } = seedUnit(s.repository, {
    primaryRelPath: 'old.mp3',
    primaryContent: 'audio',
  });
  await materializeUnit(s.mediaRoot, s.repository, trackedMediaId);
  const queue = await s.curation.enqueueNewUnit(unit, 'Artist', 'Song');

  const result = await s.curation.approve(
    queue.queueId,
    { artist: 'THE ARTIST', title: 'Song' },
    'admin',
  );

  assert.equal(result.item.approvedArtist, 'The Artist');
  assert.equal(result.item.approvedFilename, 'The Artist - Song.mp3');
  assert.equal(s.repository.listKnownArtists().length, 1);
  assert.equal(s.repository.findKnownArtistByKey('artist')?.approveCount, 2);
});

test('the artist suggestion list contains only known artists, alphabetically', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  s.repository.recordArtistApproval('beta', 'Beta', new Date().toISOString());
  s.repository.recordArtistApproval('beatles', 'The Beatles', new Date().toISOString());

  const first = seedUnit(s.repository, {
    primaryRelPath: 'a.mp3',
    artist: 'alpha',
    title: 'A',
  }).unit;
  seedUnit(s.repository, {
    primaryRelPath: 'b.mp3',
    artist: 'Alpha',
    title: 'B',
  });
  const gamma = seedUnit(s.repository, {
    primaryRelPath: 'c.mp3',
    artist: 'Gamma',
    title: 'C',
  }).unit;

  const approvedQueueId = s.repository.insertCuration({
    trackedMediaId: first.id,
    status: 'approved',
    proposedArtist: 'proposed name',
    proposedTitle: 'A',
    autoApprovalReason: null,
    notes: null,
    reviewedBy: 'admin',
    reviewedAt: new Date().toISOString(),
  });
  s.repository.updateCuration(approvedQueueId, {
    approvedArtist: 'Delta',
    approvedTitle: 'A',
  });
  s.repository.insertCuration({
    trackedMediaId: gamma.id,
    status: 'pending',
    proposedArtist: 'Epsilon',
    proposedTitle: 'C',
    autoApprovalReason: null,
    notes: null,
    reviewedBy: null,
    reviewedAt: null,
  });

  // Library names (Alpha/Beta/Gamma) and queue names (Delta/Epsilon/proposed
  // name) are intentionally absent: the autocomplete only offers known artists.
  const suggestions = s.curation.listArtistSuggestions();
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.name),
    ['Beta', 'The Beatles'],
  );
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.key),
    ['beta', 'beatles'],
  );
  assert.equal(new Set(suggestions.map((suggestion) => suggestion.key)).size, suggestions.length);
});

test('known artists can be deleted', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());

  s.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());
  const known = s.repository.findKnownArtistByKey('artist');
  assert.ok(known !== null);

  s.curation.deleteKnownArtist(known.id);
  assert.equal(s.repository.findKnownArtistByKey('artist'), null);
  assert.throws(() => s.curation.deleteKnownArtist(known.id), (error: unknown) =>
    assertAppError(error, 404),
  );
});
