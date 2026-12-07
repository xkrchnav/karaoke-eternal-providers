import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { CurationService } from '../../src/curation/curationService.js';
import { createLogger } from '../../src/logger.js';
import { MediaRootScanner } from '../../src/scanner/scanner.js';
import { TrackerService } from '../../src/service.js';
import {
  CURATION_DISABLED_ENV,
  CURATION_ENV,
  makeTempDir,
  openTestRepository,
  removeTempDir,
  testConfig,
  writeMediaFile,
} from '../helpers.js';
import type { Config, TrackerRepository } from '../../src/types.js';

interface Harness {
  root: string;
  mediaRoot: string;
  config: Config;
  repository: TrackerRepository;
  curation: CurationService;
  service: TrackerService;
  cleanup(): Promise<void>;
}

async function setup(overrides: Record<string, string | undefined> = {}): Promise<Harness> {
  const root = await makeTempDir();
  const mediaRoot = path.join(root, 'media');
  await fs.mkdir(mediaRoot, { recursive: true });

  const config = testConfig({
    ...CURATION_ENV,
    MEDIA_ROOT: mediaRoot,
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
    ...overrides,
  });
  const logger = createLogger('silent');
  const repository = openTestRepository(config.trackerDbPath);
  const scanner = new MediaRootScanner(config, logger);
  const curation = new CurationService({ config, repository, logger });
  const service = new TrackerService({ config, repository, scanner, curation, logger });

  return {
    root,
    mediaRoot,
    config,
    repository,
    curation,
    service,
    async cleanup() {
      repository.close();
      await removeTempDir(root);
    },
  };
}

async function scan(h: Harness): Promise<void> {
  const result = await h.service.runScan();
  assert.notEqual(result, null);
}

test('a scan tracks units and queues them for curation', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Messy Name.mp4', 'video content');
  await writeMediaFile(h.mediaRoot, 'old.mp3', 'audio content');
  await writeMediaFile(h.mediaRoot, 'old.cdg', 'lyrics content');

  await scan(h);

  const units = h.repository.listUnits();
  assert.equal(units.length, 2);
  assert.equal(h.repository.countUnits(), 2);

  const queue = h.curation.listQueue({});
  assert.equal(queue.total, 2);
  assert.equal(queue.items.every((item) => item.status === 'pending'), true);

  const feed = h.service.getOriginalNames();
  assert.equal(feed.units.length, 2);
  const mp4 = feed.units.find((unit) => unit.mediaKind === 'single');
  assert.equal(mp4?.originalFilename, 'Messy Name.mp4');
  assert.equal(mp4?.status, 'active');
  assert.equal(mp4?.originalArtist, null);
  assert.deepEqual(mp4?.filenameKeys.includes('messy name mp4'), true);

  const pair = feed.units.find((unit) => unit.mediaKind === 'pair');
  assert.equal(pair?.originalFilename, 'old.mp3');
  assert.equal(pair?.originalSidecarFilename, 'old.cdg');
});

test('approval renames the file but the provider feed keeps the original names', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Messy Name.mp4', 'video content');
  await scan(h);

  const queue = h.curation.listQueue({});
  const item = queue.items[0];
  assert.ok(item !== undefined);

  const result = await h.curation.approve(
    item.queueId,
    { artist: 'The Artist', title: 'A Song' },
    'admin',
  );
  assert.equal(result.item.approvedFilename, 'The Artist - A Song.mp4');

  // The file on disk is curated...
  const names = await fs.readdir(h.mediaRoot);
  assert.deepEqual(names, ['The Artist - A Song.mp4']);

  // ...but the provider feed still describes it by its original name, which is
  // what lets providers hide the song from search after a rename.
  const feed = h.service.getOriginalNames();
  assert.equal(feed.units.length, 1);
  const unit = feed.units[0];
  assert.equal(unit?.originalFilename, 'Messy Name.mp4');
  assert.equal(unit?.currentFilename, 'The Artist - A Song.mp4');
  assert.equal(unit?.status, 'active');
  assert.ok(
    unit?.filenameKeys.includes('messy name mp4'),
    `expected the original filename key, got ${JSON.stringify(unit?.filenameKeys)}`,
  );

  const byOriginalName = h.service.lookup({ filename: 'Messy Name.mp4' });
  assert.equal(byOriginalName.tracked, true);
  assert.equal(byOriginalName.originalFilename, 'Messy Name.mp4');
  assert.equal(byOriginalName.curationStatus, 'approved');

  // The next scan sees the curated path as the unit's current path; no new unit
  // and no phantom rename event are created.
  await scan(h);
  assert.equal(h.repository.countUnits(), 1);
  const events = h.repository.listRenameEvents(10);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.performedBy, 'admin');
});

test('a deleted unit becomes missing and stops hiding provider results', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Gone.mp4', 'video content');
  await scan(h);
  assert.equal(h.service.getOriginalNames().units.length, 1);

  await fs.unlink(path.join(h.mediaRoot, 'Gone.mp4'));
  await scan(h);

  const unit = h.repository.listUnits()[0];
  assert.equal(unit?.status, 'missing');
  assert.equal(h.service.getOriginalNames().units.length, 0);
  assert.equal(h.repository.listUnits().length, 1, 'rows are kept, never deleted');
});

test('an external rename updates current paths but keeps original names', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Original Name.mp4', 'video content');
  await scan(h);

  await fs.rename(
    path.join(h.mediaRoot, 'Original Name.mp4'),
    path.join(h.mediaRoot, 'Renamed By Hand.mp4'),
  );
  await scan(h);

  const unit = h.repository.listUnits()[0];
  assert.equal(unit?.currentRelPath, 'Renamed By Hand.mp4');
  assert.equal(unit?.originalRelPath, 'Original Name.mp4');
  assert.equal(unit?.originalFilename, 'Original Name.mp4');
  assert.equal(unit?.status, 'active');

  const events = h.repository.listRenameEvents(10);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.performedBy, 'scanner');
  assert.equal(events[0]?.oldRelPath, 'Original Name.mp4');
  assert.equal(events[0]?.newRelPath, 'Renamed By Hand.mp4');

  const feed = h.service.getOriginalNames();
  assert.equal(feed.units[0]?.originalFilename, 'Original Name.mp4');
  assert.equal(feed.units[0]?.currentFilename, 'Renamed By Hand.mp4');
});

test('duplicate content is tracked as one conflict unit and cannot be auto-renamed', async (t) => {
  const h = await setup({ AUTO_APPROVE_KNOWN_ARTISTS: 'true' });
  t.after(() => h.cleanup());

  h.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());
  await writeMediaFile(h.mediaRoot, 'first.mp4', 'identical content');
  await writeMediaFile(h.mediaRoot, 'second.mp4', 'identical content');

  await scan(h);

  const units = h.repository.listUnits();
  assert.equal(units.length, 1);
  assert.equal(units[0]?.status, 'conflict');

  const queue = h.repository.listCuration(['conflict'], {});
  assert.equal(queue.total, 1);
  assert.match(queue.items[0]?.notes ?? '', /duplicate content/);

  // Nothing was renamed: both originals are still on disk.
  assert.deepEqual((await fs.readdir(h.mediaRoot)).sort(), ['first.mp4', 'second.mp4']);
});

test('an incomplete pair is reported as an issue, not as a unit', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'lonely.mp3', 'audio only');

  await scan(h);

  assert.equal(h.repository.countUnits(), 0);
  const issues = h.service.listIncomplete();
  assert.equal(issues.issues.length, 1);
  assert.equal(issues.issues[0]?.kind, 'incomplete');
  assert.deepEqual(issues.issues[0]?.relPaths, ['lonely.mp3']);
  assert.equal(h.service.getOriginalNames().units.length, 0);
});

test('a unit whose file disappears after being approved is reported missing', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Messy.mp4', 'video content');
  await scan(h);
  const queue = h.curation.listQueue({});
  const item = queue.items[0];
  assert.ok(item !== undefined);
  await h.curation.approve(item.queueId, { artist: 'Artist', title: 'Song' }, 'admin');

  await fs.unlink(path.join(h.mediaRoot, 'Artist - Song.mp4'));
  await scan(h);

  assert.equal(h.repository.listUnits()[0]?.status, 'missing');
  assert.equal(h.service.getOriginalNames().units.length, 0);
});

test('the feed keeps the original artist/title keys after curation', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Original Artist - Original Song.mp4', 'video');
  await scan(h);

  const item = h.curation.listQueue({}).items[0];
  assert.ok(item !== undefined);
  assert.equal(item.proposedArtist, 'Original Artist');
  assert.equal(item.proposedTitle, 'Original Song');

  await h.curation.approve(item.queueId, { artist: 'New Artist', title: 'New Title' }, 'admin');

  const feed = h.service.getOriginalNames();
  const unit = feed.units[0];
  assert.equal(unit?.originalFilename, 'Original Artist - Original Song.mp4');
  assert.equal(unit?.currentFilename, 'New Artist - New Title.mp4');
  assert.equal(unit?.originalArtist, 'Original Artist');
  assert.equal(unit?.originalTitle, 'Original Song');
  assert.equal(unit?.artistTitleKeys.includes('original artist\noriginal song'), true);
  assert.equal(unit?.artistTitleKeys.includes('new artist\nnew title'), true);

  // A provider result for the ORIGINAL artist/title is still recognised as owned.
  const lookup = h.service.lookup({ artist: 'Original Artist', title: 'Original Song' });
  assert.equal(lookup.tracked, true);
  assert.equal(lookup.matchedBy, 'artist-title');
});

test('a scan auto-approves a unit whose artist is already known', async (t) => {
  const h = await setup({ AUTO_APPROVE_KNOWN_ARTISTS: 'true' });
  t.after(() => h.cleanup());

  h.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());
  await writeMediaFile(h.mediaRoot, 'Artist_-_Song_name.mp3', 'audio content');
  await writeMediaFile(h.mediaRoot, 'Artist_-_Song_name.cdg', 'lyrics content');

  await scan(h);

  const approved = h.curation.listApproved({});
  assert.equal(approved.total, 1);
  assert.equal(approved.items[0]?.status, 'auto_approved');
  assert.equal(approved.items[0]?.reviewedBy, 'auto');
  assert.deepEqual((await fs.readdir(h.mediaRoot)).sort(), [
    'Artist - Song name.cdg',
    'Artist - Song name.mp3',
  ]);

  // The provider feed still knows the original names.
  const feed = h.service.getOriginalNames();
  assert.equal(feed.units[0]?.originalFilename, 'Artist_-_Song_name.mp3');
  assert.equal(feed.units[0]?.currentFilename, 'Artist - Song name.mp3');
});

test('rescanning without changes is idempotent', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Stable.mp4', 'video content');
  await scan(h);
  await scan(h);
  await scan(h);

  assert.equal(h.repository.countUnits(), 1);
  assert.equal(h.curation.listQueue({}).total, 1);
  assert.equal(h.repository.listRenameEvents(10).length, 0);
});

test('a scan with curation disabled never renames media, even for known artists', async (t) => {
  const h = await setup({ ...CURATION_DISABLED_ENV, AUTO_APPROVE_KNOWN_ARTISTS: 'true' });
  t.after(() => h.cleanup());

  // A retained tracker database still remembers an approved artist.
  h.repository.recordArtistApproval('artist', 'Artist', new Date().toISOString());
  await writeMediaFile(h.mediaRoot, 'Artist_-_Song_name.mp3', 'audio content');
  await writeMediaFile(h.mediaRoot, 'Artist_-_Song_name.cdg', 'lyrics content');

  await scan(h);

  assert.equal(h.curation.listApproved({}).total, 0);
  assert.equal(h.curation.listQueue({}).total, 1);
  assert.deepEqual((await fs.readdir(h.mediaRoot)).sort(), ['Artist_-_Song_name.cdg', 'Artist_-_Song_name.mp3']);
  assert.equal(h.service.getStatus().autoApproveKnownArtists, false);
  assert.equal(h.service.getOriginalNames().units.length, 1, 'the provider feed keeps working');
});

test('different media that shares one file with an approved pair does not inherit its approval', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'a.mp3', 'audio of song A');
  await writeMediaFile(h.mediaRoot, 'a.cdg', 'shared lyrics');
  await scan(h);
  const item = h.curation.listQueue({}).items[0];
  assert.ok(item !== undefined);
  await h.curation.approve(item.queueId, { artist: 'Artist', title: 'Song' }, 'admin');

  // A different recording whose sidecar is byte-identical to the approved one.
  await writeMediaFile(h.mediaRoot, 'b.mp3', 'audio of song B');
  await writeMediaFile(h.mediaRoot, 'b.cdg', 'shared lyrics');
  await scan(h);

  const units = h.repository.listUnits();
  assert.equal(units.length, 1);
  assert.equal(units[0]?.currentRelPath, 'Artist - Song.mp3');
  assert.equal(units[0]?.currentSidecarRelPath, 'Artist - Song.cdg');
  assert.equal(h.repository.getCurationItem(item.queueId)?.status, 'approved');

  const conflicts = h.service.listConflicts().issues;
  assert.equal(conflicts.length, 1);
  assert.deepEqual([...(conflicts[0]?.relPaths ?? [])].sort(), ['b.cdg', 'b.mp3']);
  assert.match(conflicts[0]?.detail ?? '', /identical file with tracked media #/);

  // Removing the copy heals the approved unit without touching its decision.
  await fs.unlink(path.join(h.mediaRoot, 'b.mp3'));
  await fs.unlink(path.join(h.mediaRoot, 'b.cdg'));
  await scan(h);
  assert.equal(h.repository.listUnits()[0]?.status, 'active');
  assert.equal(h.repository.getCurationItem(item.queueId)?.status, 'approved');
});

test('new media that shares a file within one scan is a conflict, not a failed scan', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'Song.mp3', 'audio of the original');
  await writeMediaFile(h.mediaRoot, 'Song.cdg', 'shared lyrics');
  await writeMediaFile(h.mediaRoot, 'Song (remaster).mp3', 'audio of the remaster');
  await writeMediaFile(h.mediaRoot, 'Song (remaster).cdg', 'shared lyrics');

  const result = await h.service.runScan();
  assert.equal(result?.error, null);
  assert.equal(h.repository.listUnits().length, 0, 'neither pair is tracked, so neither can be renamed');
  assert.equal(h.curation.listQueue({}).total, 0);

  const conflicts = h.service.listConflicts().issues;
  assert.equal(conflicts.length, 2);
  const details = conflicts.map((issue) => issue.detail ?? '').sort();
  assert.match(details[0] ?? '', /identical file with Song \(remaster\)\.mp3;/);
  assert.match(details[1] ?? '', /identical file with Song\.mp3;/);

  // Replacing the copied sidecar resolves it: both pairs are tracked and queued.
  await writeMediaFile(h.mediaRoot, 'Song (remaster).cdg', 'remastered lyrics');
  await scan(h);
  assert.equal(h.repository.listUnits().length, 2);
  assert.equal(h.service.listConflicts().issues.length, 0);
  assert.equal(h.curation.listQueue({}).total, 2);
});

test('a pair whose sidecar changed keeps its identity but goes back to the queue', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'old.mp3', 'audio');
  await writeMediaFile(h.mediaRoot, 'old.cdg', 'first lyrics');
  await scan(h);
  const item = h.curation.listQueue({}).items[0];
  assert.ok(item !== undefined);
  await h.curation.approve(item.queueId, { artist: 'Artist', title: 'Song' }, 'admin');
  const approvedUnit = h.repository.listUnits()[0];

  await writeMediaFile(h.mediaRoot, 'Artist - Song.cdg', 'corrected lyrics');
  await scan(h);

  const units = h.repository.listUnits();
  assert.equal(units.length, 1);
  assert.equal(units[0]?.id, approvedUnit?.id);
  assert.equal(units[0]?.originalFilename, 'old.mp3');
  assert.notEqual(units[0]?.unitFingerprint, approvedUnit?.unitFingerprint);

  const reviewed = h.repository.getCurationItem(item.queueId);
  assert.equal(reviewed?.status, 'pending');
  assert.match(reviewed?.notes ?? '', /files changed after this item was approved/);
  assert.equal(reviewed?.approvedFilename, 'Artist - Song.mp3', 'approval history is kept');
});

test('two new pairs that each share a file with one tracked pair are both conflicts', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'x.mp3', 'audio X');
  await writeMediaFile(h.mediaRoot, 'x.cdg', 'lyrics X');
  await scan(h);

  await fs.unlink(path.join(h.mediaRoot, 'x.mp3'));
  await fs.unlink(path.join(h.mediaRoot, 'x.cdg'));
  await writeMediaFile(h.mediaRoot, 'b.mp3', 'audio X');
  await writeMediaFile(h.mediaRoot, 'b.cdg', 'lyrics B');
  await writeMediaFile(h.mediaRoot, 'c.mp3', 'audio C');
  await writeMediaFile(h.mediaRoot, 'c.cdg', 'lyrics X');
  await scan(h);

  const units = h.repository.listUnits();
  assert.equal(units.length, 1);
  assert.equal(units[0]?.currentRelPath, 'x.mp3');
  assert.equal(units[0]?.status, 'conflict');
  assert.equal(h.service.listConflicts().issues.length, 2);
});

test('a unit parked as a conflict returns to the queue once it is resolved', async (t) => {
  const h = await setup();
  t.after(() => h.cleanup());

  await writeMediaFile(h.mediaRoot, 'first.mp4', 'identical content');
  await writeMediaFile(h.mediaRoot, 'second.mp4', 'identical content');
  await scan(h);
  assert.equal(h.curation.listQueue({}).total, 0);

  await fs.unlink(path.join(h.mediaRoot, 'second.mp4'));
  await scan(h);

  assert.equal(h.repository.listUnits()[0]?.status, 'active');
  const queue = h.curation.listQueue({});
  assert.equal(queue.total, 1);
  assert.equal(queue.items[0]?.notes, null);
});
