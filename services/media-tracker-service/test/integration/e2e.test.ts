/**
 * End-to-end acceptance tests for the media tracker service.
 *
 * Unlike the module-level unit/integration tests, these use the *real*
 * composition (`MediaRootScanner` + SQLite tracker repository + Eternal
 * reconciler + `TrackerService` + HTTP API) against:
 *
 * - a temporary media folder with real files,
 * - a temporary Karaoke Eternal SQLite database created from the exact
 *   discovered schema (`test/fixtures`),
 * - a temporary tracker database.
 *
 * They cover the issue's acceptance criteria: fingerprint-based rename
 * detection, dry-run safety, path-only and metadata reconciliation preserving
 * `mediaId`/`songId`/favorites, pair renames (both files and sidecar only),
 * incomplete/conflict reporting, missing files, and the provider-facing API.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createApiServer } from '../../src/api/server.js';
import { loadConfig } from '../../src/config.js';
import { openTrackerRepository } from '../../src/db/trackerDb.js';
import type { ApiServer } from '../../src/api/server.js';
import { openEternalReconciler } from '../../src/eternal/eternalDb.js';
import { createLogger } from '../../src/logger.js';
import type { Logger } from '../../src/logger.js';
import { MediaRootScanner } from '../../src/scanner/scanner.js';
import { TrackerService } from '../../src/service.js';
import type {
  Config,
  EternalReconciler,
  OriginalNamesResponse,
  TrackerRepository,
} from '../../src/types.js';
import { createEternalDbFixture, type EternalDbFixture } from '../fixtures/eternalDb.js';

const logger: Logger = createLogger('silent');

interface WorkspaceOptions {
  dryRun?: boolean;
  eternalWriteEnabled?: boolean;
}

interface Workspace {
  rootDir: string;
  mediaRoot: string;
  config: Config;
  fixture: EternalDbFixture;
  repository: TrackerRepository;
  eternal: EternalReconciler;
  service: TrackerService;
  dispose(): Promise<void>;
}

function createWorkspace(options: WorkspaceOptions = {}): Workspace {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-tracker-e2e-'));
  const mediaRoot = path.join(rootDir, 'media');
  fs.mkdirSync(mediaRoot, { recursive: true });

  const fixture = createEternalDbFixture();
  const dryRun = options.dryRun ?? false;
  const eternalWriteEnabled = options.eternalWriteEnabled ?? true;

  const config = loadConfig({
    MEDIA_ROOT: mediaRoot,
    ETERNAL_DB_DIR: fixture.dbDir,
    ETERNAL_DB_FILE: fixture.dbFile,
    TRACKER_DB_PATH: path.join(rootDir, 'tracker.sqlite'),
    SCAN_INTERVAL_MS: '3600000',
    DRY_RUN: dryRun ? 'true' : 'false',
    ETERNAL_WRITE_ENABLED: eternalWriteEnabled ? 'true' : 'false',
    LOG_LEVEL: 'silent',
  });

  const repository = openTrackerRepository({ dbPath: config.trackerDbPath, logger });
  const scanner = new MediaRootScanner(config, logger);
  const eternal = openEternalReconciler({
    dbDir: fixture.dbDir,
    dbFile: fixture.dbFile,
    writeEnabled: eternalWriteEnabled && !dryRun,
    logger,
    busyTimeoutMs: 100,
    busyRetryDelaysMs: [10, 20],
  });
  const service = new TrackerService({ config, repository, scanner, eternal, logger });

  return {
    rootDir,
    mediaRoot,
    config,
    fixture,
    repository,
    eternal,
    service,
    async dispose(): Promise<void> {
      try {
        service.close();
      } catch {
        // already closed
      }
      try {
        eternal.close();
      } catch {
        // already closed
      }
      fixture.close();
      try {
        fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows may hold WAL handles for a moment; a leaked temp dir is fine.
      }
    },
  };
}

/**
 * Simulates the documented safe rollout: stop the dry-run service, restart it
 * with writes enabled, keeping the same media root, tracker DB and Eternal DB.
 */
function reconfigureWorkspace(workspace: Workspace, options: WorkspaceOptions = {}): void {
  workspace.service.close();
  workspace.eternal.close();

  const dryRun = options.dryRun ?? false;
  const eternalWriteEnabled = options.eternalWriteEnabled ?? true;
  const config = loadConfig({
    MEDIA_ROOT: workspace.mediaRoot,
    ETERNAL_DB_DIR: workspace.fixture.dbDir,
    ETERNAL_DB_FILE: workspace.fixture.dbFile,
    TRACKER_DB_PATH: path.join(workspace.rootDir, 'tracker.sqlite'),
    SCAN_INTERVAL_MS: '3600000',
    DRY_RUN: dryRun ? 'true' : 'false',
    ETERNAL_WRITE_ENABLED: eternalWriteEnabled ? 'true' : 'false',
    LOG_LEVEL: 'silent',
  });

  workspace.config = config;
  workspace.repository = openTrackerRepository({ dbPath: config.trackerDbPath, logger });
  const scanner = new MediaRootScanner(config, logger);
  workspace.eternal = openEternalReconciler({
    dbDir: workspace.fixture.dbDir,
    dbFile: workspace.fixture.dbFile,
    writeEnabled: eternalWriteEnabled && !dryRun,
    logger,
    busyTimeoutMs: 100,
    busyRetryDelaysMs: [10, 20],
  });
  workspace.service = new TrackerService({
    config,
    repository: workspace.repository,
    scanner,
    eternal: workspace.eternal,
    logger,
  });
}

function mediaPath(workspace: Workspace, relPath: string): string {
  return path.join(workspace.mediaRoot, ...relPath.split('/'));
}

function writeMediaFile(workspace: Workspace, relPath: string, content: string): string {
  const absPath = mediaPath(workspace, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content);
  return absPath;
}

/** Replaces a file, dropping the old mtime (fingerprint is content-based, not mtime-based). */
function replaceMediaFile(workspace: Workspace, relPath: string, content: string): void {
  fs.rmSync(mediaPath(workspace, relPath), { force: true });
  writeMediaFile(workspace, relPath, content);
}

function renameMediaFile(workspace: Workspace, oldRelPath: string, newRelPath: string): void {
  const from = mediaPath(workspace, oldRelPath);
  const to = mediaPath(workspace, newRelPath);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
}

/**
 * Case-only rename that works on Windows too (NTFS is case-insensitive but
 * case-preserving, so a direct rename to a differently-cased name can keep the
 * old directory entry): move through a temporary name first.
 */
function renameMediaFileCaseOnly(workspace: Workspace, oldRelPath: string, newRelPath: string): void {
  const from = mediaPath(workspace, oldRelPath);
  const to = mediaPath(workspace, newRelPath);
  const temporary = `${from}.case-rename`;
  fs.renameSync(from, temporary);
  fs.renameSync(temporary, to);
}

function mtimeSecOf(absPath: string): number {
  return Math.floor(fs.statSync(absPath).mtimeMs / 1000);
}

/** Asserts the song still has exactly the expected favorite row (node:sqlite rows are null-prototype). */
function assertFavorite(workspace: Workspace, songId: number, userId: number): void {
  const stars = workspace.fixture.listSongStars(songId);
  assert.equal(stars.length, 1);
  assert.equal(stars[0]?.userId, userId);
  assert.equal(stars[0]?.songId, songId);
}

function trackedUnitByPath(workspace: Workspace, relPath: string) {
  const unit = workspace.repository.listAllUnits().find((candidate) => candidate.currentRelPath === relPath);
  assert.ok(unit, `expected a tracked unit with current_rel_path "${relPath}"`);
  return unit;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Runs a scan and asserts it completed (returns null when one is already running). */
async function scan(workspace: Workspace, message: string) {
  const run = await workspace.service.runScan();
  assert.ok(run, `${message}: expected a completed scan run`);
  return run;
}

describe('media tracker end-to-end', () => {
  it('indexes single and paired units, links them to Eternal and is idempotent', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const singleRel = 'Queen - Bohemian Rhapsody.mp4';
    const pairAudioRel = 'AC-DC - Thunderstruck.mp3';
    const pairSidecarRel = 'AC-DC - Thunderstruck.cdg';
    writeMediaFile(workspace, singleRel, 'single-video-content');
    writeMediaFile(workspace, pairAudioRel, 'pair-audio-content');
    writeMediaFile(workspace, pairSidecarRel, 'pair-sidecar-content');

    const singleLink = workspace.fixture.insertLibraryEntry({
      artist: 'Queen',
      artistNorm: 'Queen',
      title: 'Bohemian Rhapsody',
      titleNorm: 'Bohemian Rhapsody',
      relPath: singleRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, singleRel)),
    });
    const pairLink = workspace.fixture.insertLibraryEntry({
      artist: 'AC-DC',
      artistNorm: 'ACDC',
      title: 'Thunderstruck',
      titleNorm: 'Thunderstruck',
      relPath: pairAudioRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, pairAudioRel)),
    });

    const firstScan = await scan(workspace, 'initial scan');
    assert.equal(firstScan.unitsSeen, 2);
    assert.equal(firstScan.newUnits, 2);
    assert.equal(firstScan.renamesDetected, 0);
    assert.equal(firstScan.conflicts, 0);
    assert.equal(firstScan.incompletes, 0);
    assert.equal(firstScan.error, null);
    assert.equal(workspace.repository.listAllUnits().length, 2);

    const single = trackedUnitByPath(workspace, singleRel);
    assert.equal(single.mediaKind, 'single');
    assert.equal(single.status, 'active');
    assert.equal(single.eternalMediaId, singleLink.mediaId);
    assert.equal(single.eternalSongId, singleLink.songId);
    assert.equal(single.eternalPathId, singleLink.pathId);
    assert.equal(single.originalFilename, singleRel);
    assert.equal(single.currentFilename, singleRel);
    assert.equal(single.currentSidecarRelPath, null);
    assert.equal(single.originalArtist, 'Queen');
    assert.equal(single.originalTitle, 'Bohemian Rhapsody');
    assert.equal(workspace.repository.listFilesForUnit(single.id).length, 1);

    const pair = trackedUnitByPath(workspace, pairAudioRel);
    assert.equal(pair.mediaKind, 'pair');
    assert.equal(pair.status, 'active');
    assert.equal(pair.eternalMediaId, pairLink.mediaId);
    assert.equal(pair.currentSidecarRelPath, pairSidecarRel);
    assert.equal(pair.originalSidecarFilename, 'AC-DC - Thunderstruck.cdg');
    // The default MetaParser keeps the slash in the display artist and the
    // normalization drops it for the Eternal comparison value.
    assert.equal(pair.originalArtist, 'AC-DC');
    assert.equal(pair.originalTitle, 'Thunderstruck');
    const pairFiles = workspace.repository.listFilesForUnit(pair.id);
    assert.deepEqual(
      pairFiles.map((file) => file.role).sort(),
      ['audio', 'sidecar'],
    );

    const secondScan = await scan(workspace, 'idempotent rescan');
    assert.equal(secondScan.unitsSeen, 2);
    assert.equal(secondScan.newUnits, 0);
    assert.equal(secondScan.renamesDetected, 0);
    assert.equal(workspace.repository.listAllUnits().length, 2);
    assert.equal(trackedUnitByPath(workspace, singleRel).id, single.id);
    assert.equal(trackedUnitByPath(workspace, pairAudioRel).id, pair.id);

    const names = workspace.service.getOriginalNames();
    assert.equal(names.units.length, 2);
    const pairNames = names.units.find((unit) => unit.trackedMediaId === pair.id);
    assert.ok(pairNames);
    assert.ok(pairNames.artistTitleKeys.includes('ac dc\nthunderstruck'));
    assert.ok(pairNames.filenameKeys.includes('ac dc thunderstruck mp3'));
    assert.ok(pairNames.filenameKeys.includes('ac dc thunderstruck cdg'));
  });

  it('detects a rename by fingerprint in dry-run without writing to Eternal', async (t) => {
    const workspace = createWorkspace({ dryRun: true, eternalWriteEnabled: true });
    t.after(() => workspace.dispose());

    const oldRel = 'Queen - Bohemian Rhapsody.mp4';
    const newRel = 'Queen - Bohemian Rhapsody (Remastered).mp4';
    const fileContent = 'single-video-content-that-does-not-change';
    writeMediaFile(workspace, oldRel, fileContent);
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Queen',
      artistNorm: 'Queen',
      title: 'Bohemian Rhapsody',
      titleNorm: 'Bohemian Rhapsody',
      relPath: oldRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, oldRel)),
    });

    assert.equal((await scan(workspace, 'initial dry-run scan')).newUnits, 1);
    assert.equal(trackedUnitByPath(workspace, oldRel).status, 'active');

    renameMediaFile(workspace, oldRel, newRel);
    const renamed = await scan(workspace, 'dry-run rename scan');
    assert.equal(renamed.renamesDetected, 1);
    assert.equal(renamed.error, null);

    const unit = trackedUnitByPath(workspace, newRel);
    assert.equal(unit.status, 'active');
    assert.equal(unit.originalFilename, oldRel);
    assert.equal(unit.currentFilename, newRel);
    assert.equal(unit.eternalMediaId, link.mediaId);

    const events = workspace.repository.listRenameEvents(10);
    assert.equal(events.length, 1);
    const event = events[0];
    assert.ok(event);
    assert.equal(event.role, 'single');
    assert.equal(event.oldRelPath, oldRel);
    assert.equal(event.newRelPath, newRel);
    assert.equal(event.appliedToEternal, false);
    assert.equal(event.error, null);

    // Dry-run is a hard guarantee: the Eternal row still points at the old path
    // and the mediaId/songId are untouched.
    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, oldRel);
    assert.equal(eternalMedia.songId, link.songId);

    const lookup = workspace.service.lookup({ filename: newRel });
    assert.equal(lookup.tracked, true);
    assert.equal(lookup.currentFilename, newRel);
    assert.equal(lookup.mediaKind, 'single');
  });

  it('applies a pair rename (both files) in write mode preserving mediaId, songId and favorites', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const oldAudioRel = 'AC-DC - Thunderstruck.mp3';
    const oldSidecarRel = 'AC-DC - Thunderstruck.cdg';
    const newAudioRel = 'AC-DC - Thunderstruck (Live).mp3';
    const newSidecarRel = 'AC-DC - Thunderstruck (Live).cdg';
    writeMediaFile(workspace, oldAudioRel, 'pair-audio-content');
    writeMediaFile(workspace, oldSidecarRel, 'pair-sidecar-content');

    const link = workspace.fixture.insertLibraryEntry({
      artist: 'AC-DC',
      artistNorm: 'ACDC',
      title: 'Thunderstruck',
      titleNorm: 'Thunderstruck',
      relPath: oldAudioRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, oldAudioRel)),
    });
    const userId = workspace.fixture.insertUser();
    workspace.fixture.insertSongStar(userId, link.songId);

    assert.equal((await scan(workspace, 'initial pair scan')).newUnits, 1);

    renameMediaFile(workspace, oldAudioRel, newAudioRel);
    renameMediaFile(workspace, oldSidecarRel, newSidecarRel);
    const renamed = await scan(workspace, 'pair rename scan');
    assert.equal(renamed.renamesDetected, 2);
    assert.equal(renamed.conflicts, 0);
    assert.equal(renamed.error, null);

    const unit = trackedUnitByPath(workspace, newAudioRel);
    assert.equal(unit.status, 'active');
    assert.equal(unit.mediaKind, 'pair');
    assert.equal(unit.eternalMediaId, link.mediaId);
    assert.equal(unit.eternalSongId, link.songId);
    assert.equal(unit.eternalPathId, link.pathId);
    assert.equal(unit.currentSidecarRelPath, newSidecarRel);
    assert.equal(unit.originalRelPath, oldAudioRel);
    assert.equal(unit.originalSidecarRelPath, oldSidecarRel);

    const events = workspace.repository.listRenameEvents(10);
    assert.equal(events.length, 2);
    assert.ok(events.every((event) => event.appliedToEternal), 'both rename events must be applied');
    assert.deepEqual(new Set(events.map((event) => event.role)), new Set(['audio', 'sidecar']));

    // Eternal: media.relPath points at the new audio path, ids are unchanged and
    // the metadata cleanup updated the existing song row instead of creating one.
    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, newAudioRel);
    assert.equal(eternalMedia.songId, link.songId);
    assert.equal(eternalMedia.dateUpdated, mtimeSecOf(mediaPath(workspace, newAudioRel)));
    assert.equal(workspace.fixture.listMedia().length, 1);

    const song = workspace.fixture.getSong(link.songId);
    assert.ok(song);
    assert.equal(song.title, 'Thunderstruck (Live)');
    assert.equal(song.titleNorm, 'Thunderstruck Live');
    assert.equal(workspace.fixture.listSongs().length, 1);
    assertFavorite(workspace, link.songId, userId);

    // The provider API reports the renamed unit under both current and original names.
    const byCurrent = workspace.service.lookup({ filename: newAudioRel });
    assert.equal(byCurrent.tracked, true);
    assert.equal(byCurrent.currentFilename, newAudioRel);
    assert.equal(byCurrent.eternalMediaId, link.mediaId);
    const byOriginal = workspace.service.lookup({ filename: oldAudioRel });
    assert.equal(byOriginal.tracked, true);
    assert.equal(byOriginal.currentFilename, newAudioRel);
    assert.equal(byOriginal.originalFilename, oldAudioRel);
    const byCdg = workspace.service.lookup({ filename: newSidecarRel });
    assert.equal(byCdg.tracked, true);
    assert.equal(byCdg.mediaKind, 'pair');
    assert.equal(byCdg.currentFilename, newAudioRel);
  });

  it('updates an existing song row on a single-file metadata cleanup, keeping favorites', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const oldRel = 'Artist - Old Title.mp4';
    const newRel = 'Artist - New Title (Cleaned).mp4';
    writeMediaFile(workspace, oldRel, 'metadata-cleanup-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Artist',
      artistNorm: 'Artist',
      title: 'Old Title',
      titleNorm: 'Old Title',
      relPath: oldRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, oldRel)),
    });
    const userId = workspace.fixture.insertUser();
    workspace.fixture.insertSongStar(userId, link.songId);

    assert.equal((await scan(workspace, 'initial metadata scan')).newUnits, 1);
    renameMediaFile(workspace, oldRel, newRel);
    const renamed = await scan(workspace, 'metadata rename scan');
    assert.equal(renamed.renamesDetected, 1);
    assert.equal(renamed.conflicts, 0);

    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, newRel);

    const song = workspace.fixture.getSong(link.songId);
    assert.ok(song);
    assert.equal(song.title, 'New Title (Cleaned)');
    assert.equal(song.titleNorm, 'New Title Cleaned');
    // Same songId, so the favorite row still points at the same song.
    assert.equal(song.songId, link.songId);
    assertFavorite(workspace, link.songId, userId);
    assert.equal(trackedUnitByPath(workspace, newRel).eternalSongId, link.songId);
  });

  it('records a sidecar-only rename without any Eternal write', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const audioRel = 'AC-DC - Thunderstruck.mp3';
    const oldSidecarRel = 'AC-DC - Thunderstruck.cdg';
    const newSidecarRel = 'AC-DC - THUNDERSTRUCK.cdg';
    writeMediaFile(workspace, audioRel, 'pair-audio-content');
    writeMediaFile(workspace, oldSidecarRel, 'pair-sidecar-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'AC-DC',
      artistNorm: 'ACDC',
      title: 'Thunderstruck',
      titleNorm: 'Thunderstruck',
      relPath: audioRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, audioRel)),
    });
    const before = workspace.fixture.getMedia(link.mediaId);
    const userId = workspace.fixture.insertUser();
    workspace.fixture.insertSongStar(userId, link.songId);

    assert.equal((await scan(workspace, 'initial sidecar scan')).newUnits, 1);

    // Same base name ignoring case: still the same pair, only the sidecar path moves.
    renameMediaFileCaseOnly(workspace, oldSidecarRel, newSidecarRel);
    assert.ok(
      fs.readdirSync(path.dirname(mediaPath(workspace, newSidecarRel))).includes('AC-DC - THUNDERSTRUCK.cdg'),
      'expected the case-only sidecar rename to be visible in the directory listing',
    );

    const renamed = await scan(workspace, 'sidecar-only rename scan');
    assert.equal(renamed.renamesDetected, 1);
    assert.equal(renamed.error, null);

    const unit = trackedUnitByPath(workspace, audioRel);
    assert.equal(unit.status, 'active');
    assert.equal(unit.currentSidecarRelPath, newSidecarRel);
    assert.equal(unit.currentSidecarFilename, 'AC-DC - THUNDERSTRUCK.cdg');
    assert.equal(unit.originalSidecarRelPath, oldSidecarRel);

    // Eternal only stores the audio path, so the sidecar move requires no write.
    const after = workspace.fixture.getMedia(link.mediaId);
    assert.ok(after);
    assert.equal(after.relPath, audioRel);
    assert.equal(after.dateUpdated, before?.dateUpdated);
    assertFavorite(workspace, link.songId, userId);

    const events = workspace.repository.listRenameEvents(10);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.role, 'sidecar');
    assert.equal(events[0]?.appliedToEternal, true);
  });

  it('marks an incomplete pair and reports it without touching Eternal', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const audioRel = 'Band - Song.mp3';
    const sidecarRel = 'Band - Song.cdg';
    writeMediaFile(workspace, audioRel, 'incomplete-audio-content');
    writeMediaFile(workspace, sidecarRel, 'incomplete-sidecar-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Band',
      artistNorm: 'Band',
      title: 'Song',
      titleNorm: 'Song',
      relPath: audioRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, audioRel)),
    });

    assert.equal((await scan(workspace, 'initial incomplete scan')).newUnits, 1);
    const unitId = trackedUnitByPath(workspace, audioRel).id;

    fs.rmSync(mediaPath(workspace, sidecarRel));
    const deleted = await scan(workspace, 'incomplete scan');
    assert.equal(deleted.incompletes, 1);

    const unit = workspace.repository.getUnit(unitId);
    assert.ok(unit);
    assert.equal(unit.status, 'incomplete');

    const report = workspace.service.listIncomplete();
    assert.ok(report.units.some((candidate) => candidate.id === unitId));
    assert.ok(report.issues.length >= 1);

    // No Eternal write: the media row is untouched and still points at the audio.
    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, audioRel);
    assert.equal(workspace.repository.listRenameEvents(10).length, 0);
  });

  it('reports duplicate content as a conflict and never auto-writes', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const relA = 'Artist - Duplicate.mp4';
    const relB = 'Copy - Artist - Duplicate.mp4';
    writeMediaFile(workspace, relA, 'identical-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Artist',
      artistNorm: 'Artist',
      title: 'Duplicate',
      titleNorm: 'Duplicate',
      relPath: relA,
      mtimeSec: mtimeSecOf(mediaPath(workspace, relA)),
    });
    assert.equal((await scan(workspace, 'initial duplicate scan')).newUnits, 1);

    writeMediaFile(workspace, relB, 'identical-content');
    const conflicted = await scan(workspace, 'duplicate scan');
    assert.ok(conflicted.conflicts >= 1);

    const report = workspace.service.listConflicts();
    assert.equal(report.units.length, 1);
    assert.equal(report.units[0]?.status, 'conflict');

    // Nothing in Eternal changed: no second media row, original path intact.
    assert.equal(workspace.fixture.listMedia().length, 1);
    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, relA);
    assert.equal(workspace.repository.listRenameEvents(10).length, 0);
  });

  it('marks missing files and keeps their tracker rows', async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.dispose());

    const rel = 'Artist - Gone.mp4';
    writeMediaFile(workspace, rel, 'gone-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Artist',
      artistNorm: 'Artist',
      title: 'Gone',
      titleNorm: 'Gone',
      relPath: rel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, rel)),
    });
    assert.equal((await scan(workspace, 'initial missing scan')).newUnits, 1);
    const unitId = trackedUnitByPath(workspace, rel).id;

    fs.rmSync(mediaPath(workspace, rel));
    const missing = await scan(workspace, 'missing scan');
    assert.equal(missing.error, null);

    const unit = workspace.repository.getUnit(unitId);
    assert.ok(unit, 'row must not be deleted');
    assert.equal(unit.status, 'missing');
    assert.equal(workspace.repository.countUnits(), 1);

    const names = workspace.service.getOriginalNames();
    assert.equal(names.units.length, 1);
    assert.equal(names.units[0]?.status, 'missing');

    // A vanished file does not cause any Eternal write.
    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, rel);
  });

  it('serves the provider-facing HTTP API against the real service', async (t) => {
    const workspace = createWorkspace();
    let api: ApiServer | null = null;
    t.after(async () => {
      await api?.close().catch(() => undefined);
      await workspace.dispose();
    });

    const singleOldRel = 'Queen - Bohemian Rhapsody.mp4';
    const singleNewRel = 'Queen - Bohemian Rhapsody (Remastered).mp4';
    const pairAudioRel = 'AC-DC - Thunderstruck.mp3';
    const pairSidecarRel = 'AC-DC - Thunderstruck.cdg';
    writeMediaFile(workspace, singleOldRel, 'api-single-content');
    writeMediaFile(workspace, pairAudioRel, 'api-pair-audio-content');
    writeMediaFile(workspace, pairSidecarRel, 'api-pair-sidecar-content');
    workspace.fixture.insertLibraryEntry({
      artist: 'Queen',
      artistNorm: 'Queen',
      title: 'Bohemian Rhapsody',
      titleNorm: 'Bohemian Rhapsody',
      relPath: singleOldRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, singleOldRel)),
    });
    workspace.fixture.insertLibraryEntry({
      artist: 'AC-DC',
      artistNorm: 'ACDC',
      title: 'Thunderstruck',
      titleNorm: 'Thunderstruck',
      relPath: pairAudioRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, pairAudioRel)),
    });

    assert.equal((await scan(workspace, 'api initial scan')).newUnits, 2);
    renameMediaFile(workspace, singleOldRel, singleNewRel);
    const renamed = await scan(workspace, 'api rename scan');
    assert.equal(renamed.renamesDetected, 1);

    api = createApiServer({ service: workspace.service, config: workspace.config, logger });
    const server = await api.start(0, '127.0.0.1');
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const healthResponse = await fetch(`${baseUrl}/health`);
    assert.equal(healthResponse.status, 200);
    const health = (await healthResponse.json()) as Record<string, unknown>;
    assert.equal(health.dryRun, false);
    assert.equal(health.eternalWriteEnabled, true);
    assert.equal(health.eternalDbAvailable, true);
    assert.equal(health.trackedUnits, 2);
    assert.equal(health.scanning, false);

    const lookupResponse = await fetch(
      `${baseUrl}/api/tracked/lookup?filename=${encodeURIComponent(singleNewRel)}`,
    );
    assert.equal(lookupResponse.status, 200);
    const lookup = (await lookupResponse.json()) as Record<string, unknown>;
    assert.equal(lookup.tracked, true);
    assert.equal(lookup.mediaKind, 'single');
    assert.equal(lookup.currentFilename, singleNewRel);
    assert.equal(lookup.originalFilename, singleOldRel);

    const cdgResponse = await fetch(
      `${baseUrl}/api/tracked/lookup?filename=${encodeURIComponent(pairSidecarRel)}`,
    );
    assert.equal(cdgResponse.status, 200);
    const cdgLookup = (await cdgResponse.json()) as Record<string, unknown>;
    assert.equal(cdgLookup.tracked, true);
    assert.equal(cdgLookup.mediaKind, 'pair');
    assert.equal(cdgLookup.currentFilename, pairAudioRel);

    const namesResponse = await fetch(`${baseUrl}/api/tracked/original-names`);
    assert.equal(namesResponse.status, 200);
    const names = (await namesResponse.json()) as OriginalNamesResponse;
    assert.equal(names.units.length, 2);
    const pairNames = names.units.find(
      (unit) => unit.artistTitleKeys.includes('ac dc\nthunderstruck') ?? false,
    );
    assert.ok(pairNames, 'pair unit must be discoverable by artist/title');

    const renamedByArtistResponse = await fetch(
      `${baseUrl}/api/tracked/lookup?artist=${encodeURIComponent('The Beatles')}&title=${encodeURIComponent('Help!')}`,
    );
    assert.equal(renamedByArtistResponse.status, 200);
    assert.equal(((await renamedByArtistResponse.json()) as { tracked: boolean }).tracked, false);

    const renamesResponse = await fetch(`${baseUrl}/api/reports/renames`);
    assert.equal(renamesResponse.status, 200);
    const renames = (await renamesResponse.json()) as { renames: Array<Record<string, unknown>> };
    assert.equal(renames.renames.length, 1);
    assert.equal(renames.renames[0]?.appliedToEternal, true);

    const missingParamResponse = await fetch(`${baseUrl}/api/tracked/by-fingerprint`);
    assert.equal(missingParamResponse.status, 400);

    const rescanResponse = await fetch(`${baseUrl}/api/rescan`, { method: 'POST' });
    assert.equal(rescanResponse.status, 202);
    assert.equal(((await rescanResponse.json()) as { started: boolean }).started, true);

    // Wait for the manual rescan to finish before the test tears the service down.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const statusResponse = await fetch(`${baseUrl}/health`);
      const status = (await statusResponse.json()) as { scanning: boolean };
      if (!status.scanning) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });

  it('does not write to Eternal when ETERNAL_WRITE_ENABLED is false', async (t) => {
    const workspace = createWorkspace({ dryRun: false, eternalWriteEnabled: false });
    t.after(() => workspace.dispose());

    const oldRel = 'Band - Song.mp4';
    const newRel = 'Band - Song (Clean).mp4';
    writeMediaFile(workspace, oldRel, 'write-gate-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Band',
      artistNorm: 'Band',
      title: 'Song',
      titleNorm: 'Song',
      relPath: oldRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, oldRel)),
    });
    assert.equal((await scan(workspace, 'write-gate initial scan')).newUnits, 1);

    renameMediaFile(workspace, oldRel, newRel);
    const renamed = await scan(workspace, 'write-gate rename scan');
    assert.equal(renamed.renamesDetected, 1);

    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, oldRel);
    const events = workspace.repository.listRenameEvents(10);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.appliedToEternal, false);
    assert.equal(events[0]?.error, null);
  });

  it('replays a dry-run rename automatically once writes are enabled', async (t) => {
    const workspace = createWorkspace({ dryRun: true, eternalWriteEnabled: true });
    t.after(() => workspace.dispose());

    const oldRel = 'Queen - Bohemian Rhapsody.mp4';
    const newRel = 'Queen - Bohemian Rhapsody (Remastered).mp4';
    writeMediaFile(workspace, oldRel, 'replay-content');
    const link = workspace.fixture.insertLibraryEntry({
      artist: 'Queen',
      artistNorm: 'Queen',
      title: 'Bohemian Rhapsody',
      titleNorm: 'Bohemian Rhapsody',
      relPath: oldRel,
      mtimeSec: mtimeSecOf(mediaPath(workspace, oldRel)),
    });
    const userId = workspace.fixture.insertUser();
    workspace.fixture.insertSongStar(userId, link.songId);

    assert.equal((await scan(workspace, 'replay initial dry-run scan')).newUnits, 1);
    renameMediaFile(workspace, oldRel, newRel);
    const dryRunRename = await scan(workspace, 'replay dry-run rename scan');
    assert.equal(dryRunRename.renamesDetected, 1);

    const pending = workspace.repository.listRenameEvents(10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.appliedToEternal, false);
    assert.equal(workspace.fixture.getMedia(link.mediaId)?.relPath, oldRel);

    // Operator reviews the dry-run report, takes a backup and enables writes.
    reconfigureWorkspace(workspace, { dryRun: false, eternalWriteEnabled: true });
    const replayScan = await scan(workspace, 'replay write-enabled scan');
    assert.equal(replayScan.renamesDetected, 0);
    assert.equal(replayScan.conflicts, 0);
    assert.equal(replayScan.error, null);

    const eternalMedia = workspace.fixture.getMedia(link.mediaId);
    assert.ok(eternalMedia);
    assert.equal(eternalMedia.relPath, newRel);
    assert.equal(eternalMedia.dateUpdated, mtimeSecOf(mediaPath(workspace, newRel)));
    const song = workspace.fixture.getSong(link.songId);
    assert.ok(song);
    assert.equal(song.title, 'Bohemian Rhapsody (Remastered)');
    assert.equal(song.titleNorm, 'Bohemian Rhapsody Remastered');
    assert.equal(song.songId, link.songId);
    assertFavorite(workspace, link.songId, userId);

    const events = workspace.repository.listRenameEvents(10);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.appliedToEternal, true);
    assert.equal(events[0]?.error, null);

    const unit = trackedUnitByPath(workspace, newRel);
    assert.equal(unit.status, 'active');
    assert.equal(unit.eternalMediaId, link.mediaId);
    assert.equal(unit.eternalSongId, link.songId);

    // Replaying is idempotent: the next scan finds nothing left to do.
    const idleScan = await scan(workspace, 'replay idempotent scan');
    assert.equal(idleScan.renamesDetected, 0);
    assert.equal(workspace.repository.listRenameEvents(10).length, 1);
  });
});


