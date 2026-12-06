/**
 * Offline unit tests for the central orchestration (`src/service.ts`).
 *
 * Everything runs against in-memory fakes implementing `TrackerRepository`,
 * `MediaScanner` and `EternalReconciler`; no filesystem, no SQLite, no network.
 * The tests encode the orchestration rules from the implementation brief:
 * rename detection by fingerprint, tracker updates, Eternal write gates, issue
 * handling, conflict safety and the provider-facing lookup/original-names API.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { artistTitleKey, filenameLookupKeys, normalizeSongText, splitFilename } from '../../src/normalize.js';
import { TrackerService } from '../../src/service.js';
import type {
  Config,
  EternalApplyResult,
  EternalChangePlan,
  EternalMediaRecord,
  EternalMetadataRenameInput,
  EternalPlanConflict,
  EternalPlanResult,
  EternalReconciler,
  EternalRenameInput,
  MediaScanner,
  MediaTrackerService,
  ParsedSongMeta,
  RenameEventInput,
  RenameEventRecord,
  ScanIssueInput,
  ScanIssueKind,
  ScanIssueRecord,
  ScanOutcome,
  ScanRunRecord,
  ScanRunSummary,
  ScannedFile,
  ScannedIssue,
  ScannedUnit,
  TrackedAliasRecord,
  TrackedFileInput,
  TrackedFileRecord,
  TrackedStatus,
  TrackedUnitInput,
  TrackedUnitRecord,
  TrackedUnitUpdate,
  TrackerRepository,
} from '../../src/types.js';

// ---------------------------------------------------------------------------
// Fixtures / builders
// ---------------------------------------------------------------------------

const MEDIA_ROOT = '/media';
const SINGLE_OLD = 'Artist - Song.mp4';
const SINGLE_NEW = 'Artist - Song (Cleaned).mp4';

const BASE_CONFIG: Config = {
  mediaRoot: MEDIA_ROOT,
  eternalDbDir: '/eternal-db',
  eternalDbFile: 'database.sqlite3',
  trackerDbPath: '/data/media-tracker.sqlite',
  scanIntervalMs: 300_000,
  fingerprintChunkBytes: 65_536,
  apiPort: 4300,
  apiHost: '0.0.0.0',
  dryRun: true,
  eternalWriteEnabled: false,
  logLevel: 'silent',
  singleFileExts: ['.mp4', '.mkv', '.webm'],
  pairedAudioExts: ['.mp3', '.ogg'],
  pairedSidecarExts: ['.cdg'],
};

function makeConfig(overrides: Partial<Config> = {}): Config {
  return { ...BASE_CONFIG, ...overrides };
}

function makeScannedFile(
  relPath: string,
  fileHash: string,
  sizeBytes = 1024,
  mtimeSec = 1_700_000_000,
): ScannedFile {
  const filename = relPath.substring(relPath.lastIndexOf('/') + 1);
  const { extension } = splitFilename(filename);
  return {
    relPath,
    absPath: `${MEDIA_ROOT}/${relPath}`,
    filename,
    extension,
    sizeBytes,
    mtimeSec,
    fingerprint: {
      sizeBytes,
      firstChunkHash: `first-${fileHash}`,
      lastChunkHash: `last-${fileHash}`,
      fileHash,
    },
  };
}

function makeParsed(artist: string, title: string): ParsedSongMeta {
  return {
    artist,
    artistNorm: normalizeSongText(artist),
    title,
    titleNorm: normalizeSongText(title),
  };
}

function makeSingleUnit(
  relPath: string,
  hash = 'single-1',
  parsed: ParsedSongMeta | null = makeParsed('Artist', 'Song'),
  mtimeSec = 1_700_000_000,
): ScannedUnit {
  const file = makeScannedFile(relPath, `file-${hash}`, 1024, mtimeSec);
  return {
    mediaKind: 'single',
    unitFingerprint: `single:${hash}`,
    files: [{ role: 'single', file }],
    primaryFile: file,
    sidecarFile: null,
    parsed,
    sizeBytesTotal: file.sizeBytes,
  };
}

interface PairUnitOptions {
  /** Base relative path without extension, e.g. `Artist - Song` or `sub/Artist - Song`. */
  baseRelPath: string;
  hash?: string;
  parsed?: ParsedSongMeta | null;
  mtimeSec?: number;
  audioRelPath?: string;
  sidecarRelPath?: string;
}

function makePairUnit(options: PairUnitOptions): ScannedUnit {
  const hash = options.hash ?? 'pair-1';
  const parsed = options.parsed === undefined ? makeParsed('Artist', 'Song') : options.parsed;
  const mtimeSec = options.mtimeSec ?? 1_700_000_000;
  const audioRelPath = options.audioRelPath ?? `${options.baseRelPath}.mp3`;
  const sidecarRelPath = options.sidecarRelPath ?? `${options.baseRelPath}.cdg`;
  const audio = makeScannedFile(audioRelPath, `audio-${hash}`, 2048, mtimeSec);
  const sidecar = makeScannedFile(sidecarRelPath, `sidecar-${hash}`, 512, mtimeSec);
  return {
    mediaKind: 'pair',
    unitFingerprint: `pair:${hash}`,
    files: [
      { role: 'audio', file: audio },
      { role: 'sidecar', file: sidecar },
    ],
    primaryFile: audio,
    sidecarFile: sidecar,
    parsed,
    sizeBytesTotal: audio.sizeBytes + sidecar.sizeBytes,
  };
}

function makeOutcome(units: ScannedUnit[] = [], issues: ScannedIssue[] = []): ScanOutcome {
  const filesSeen =
    units.reduce((total, unit) => total + unit.files.length, 0) +
    issues.reduce((total, issue) => total + issue.files.length, 0);
  return { units, issues, filesSeen, unsupportedFiles: 0 };
}

function makeEternalMedia(options: {
  mediaId: number;
  relPath: string;
  artist?: string;
  title?: string;
  songId?: number;
  artistId?: number;
  pathId?: number;
}): EternalMediaRecord {
  const artist = options.artist ?? 'Artist';
  const title = options.title ?? 'Song';
  return {
    mediaId: options.mediaId,
    songId: options.songId ?? options.mediaId + 100,
    pathId: options.pathId ?? 1,
    relPath: options.relPath,
    duration: 0,
    dateUpdated: 0,
    songTitle: title,
    songTitleNorm: normalizeSongText(title),
    artistId: options.artistId ?? 7,
    artistName: artist,
    artistNameNorm: normalizeSongText(artist),
  };
}

// ---------------------------------------------------------------------------
// Fake logger
// ---------------------------------------------------------------------------

type FakeLogLevel = 'error' | 'warn' | 'info' | 'debug';

interface FakeLogEntry {
  level: FakeLogLevel;
  message: string;
  meta: Record<string, unknown> | undefined;
}

class FakeLogger {
  readonly entries: FakeLogEntry[] = [];

  error(message: string, meta?: Record<string, unknown>): void {
    this.entries.push({ level: 'error', message, meta });
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.entries.push({ level: 'warn', message, meta });
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.entries.push({ level: 'info', message, meta });
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.entries.push({ level: 'debug', message, meta });
  }

  /** True when a message or serialized meta of `level` contains `needle`. */
  has(level: FakeLogLevel, needle: string): boolean {
    return this.entries.some(
      (entry) =>
        entry.level === level &&
        (entry.message.includes(needle) || JSON.stringify(entry.meta ?? {}).includes(needle)),
    );
  }

  withSql(needle: string): FakeLogEntry | undefined {
    return this.entries.find((entry) =>
      typeof entry.meta?.['sql'] === 'string' ? (entry.meta['sql'] as string).includes(needle) : false,
    );
  }
}

// ---------------------------------------------------------------------------
// Fake scanner
// ---------------------------------------------------------------------------

type ScanStep = ScanOutcome | (() => Promise<ScanOutcome>);

class FakeScanner implements MediaScanner {
  scanCalls = 0;
  private readonly steps: ScanStep[] = [];

  enqueue(step: ScanStep): void {
    this.steps.push(step);
  }

  scan(): Promise<ScanOutcome> {
    this.scanCalls += 1;
    const step = this.steps.shift();
    if (step === undefined) {
      return Promise.reject(new Error('FakeScanner: no scan outcome queued'));
    }
    return typeof step === 'function' ? step() : Promise.resolve(step);
  }
}

// ---------------------------------------------------------------------------
// Fake Eternal reconciler
// ---------------------------------------------------------------------------

function makePlan(
  kind: 'path' | 'metadata',
  media: EternalMediaRecord,
  input: EternalRenameInput,
  parsed?: ParsedSongMeta,
): EternalChangePlan {
  const statements: EternalChangePlan['statements'] =
    kind === 'path'
      ? [
          {
            description: 'update media relPath',
            sql: 'UPDATE media SET relPath = ?, dateUpdated = ? WHERE id = ? AND relPath = ?;',
            params: [input.newRelPath, input.mtimeSec, media.mediaId, media.relPath],
          },
        ]
      : [
          {
            description: 'rewrite song metadata',
            sql: 'UPDATE songs SET title = ?, titleNorm = ? WHERE id = ? AND titleNorm = ?;',
            params: [
              parsed?.title ?? media.songTitle,
              parsed?.titleNorm ?? media.songTitleNorm,
              media.songId,
              media.songTitleNorm,
            ],
          },
        ];

  return {
    kind,
    mediaId: media.mediaId,
    songId: media.songId,
    artistId: media.artistId,
    oldRelPath: media.relPath,
    newRelPath: input.newRelPath,
    mtimeSec: input.mtimeSec,
    statements,
    warnings: [],
    requiredDiskPaths: [...input.requiredDiskPaths],
    verification: {
      mediaId: media.mediaId,
      oldRelPath: media.relPath,
      songId: media.songId,
      artistId: media.artistId,
      oldTitleNorm: kind === 'metadata' ? media.songTitleNorm : null,
      oldArtistNorm: kind === 'metadata' ? media.artistNameNorm : null,
    },
  };
}

class FakeEternal implements EternalReconciler {
  available = true;
  closed = false;
  media: EternalMediaRecord[] = [];
  pathPlanCalls: Array<{ media: EternalMediaRecord; input: EternalRenameInput }> = [];
  metadataPlanCalls: Array<{ media: EternalMediaRecord; input: EternalMetadataRenameInput }> = [];
  appliedPlans: EternalChangePlan[] = [];
  applyResults: EternalApplyResult[] = [];
  metadataConflict: EternalPlanConflict | null = null;

  findMediaByRelPath(relPath: string): EternalMediaRecord[] {
    return this.media.filter((record) => record.relPath === relPath);
  }

  planPathRename(media: EternalMediaRecord, input: EternalRenameInput): EternalChangePlan {
    this.pathPlanCalls.push({ media, input });
    return makePlan('path', media, input);
  }

  planMetadataRename(media: EternalMediaRecord, input: EternalMetadataRenameInput): EternalPlanResult {
    this.metadataPlanCalls.push({ media, input });
    if (this.metadataConflict !== null) return this.metadataConflict;
    return { conflict: false, plan: makePlan('metadata', media, input, input.parsed) };
  }

  async applyPlan(plan: EternalChangePlan): Promise<EternalApplyResult> {
    this.appliedPlans.push(plan);
    const queued = this.applyResults.shift();
    return queued ?? { applied: true, statementsApplied: plan.statements.length, error: null, conflict: false };
  }

  close(): void {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// Fake tracker repository
// ---------------------------------------------------------------------------

class FakeRepository implements TrackerRepository {
  readonly units = new Map<number, TrackedUnitRecord>();
  readonly files = new Map<number, TrackedFileRecord>();
  readonly renameEvents: RenameEventRecord[] = [];
  readonly scanRuns: ScanRunRecord[] = [];
  readonly issues = new Map<number, ScanIssueRecord>();
  readonly insertCalls: Array<{ input: TrackedUnitInput; files: TrackedFileInput[] }> = [];
  readonly statusHistory: Array<{ id: number; status: TrackedStatus; at: string }> = [];
  lastSyncIssues: { scanRunId: number; seen: ScanIssueInput[]; now: string } | null = null;
  closed = false;

  private nextUnitId = 1;
  private nextFileId = 1;
  private nextRenameEventId = 1;
  private nextScanRunId = 1;
  private nextIssueId = 1;

  findUnitByFingerprint(unitFingerprint: string): TrackedUnitRecord | null {
    for (const unit of this.units.values()) {
      if (unit.unitFingerprint === unitFingerprint) return unit;
    }
    return null;
  }

  findUnitByFileHash(fileHash: string): TrackedUnitRecord | null {
    for (const file of this.files.values()) {
      if (file.fileHash === fileHash) return this.units.get(file.trackedMediaId) ?? null;
    }
    return null;
  }

  getUnit(id: number): TrackedUnitRecord | null {
    return this.units.get(id) ?? null;
  }

  listUnitsByStatus(status: TrackedStatus): TrackedUnitRecord[] {
    return [...this.units.values()].filter((unit) => unit.status === status);
  }

  listAllUnits(): TrackedUnitRecord[] {
    return [...this.units.values()];
  }

  countUnits(): number {
    return this.units.size;
  }

  listFilesForUnit(trackedMediaId: number): TrackedFileRecord[] {
    return [...this.files.values()].filter((file) => file.trackedMediaId === trackedMediaId);
  }

  insertUnit(unit: TrackedUnitInput, files: TrackedFileInput[]): number {
    const timestamp = new Date().toISOString();
    const id = this.nextUnitId;
    this.nextUnitId += 1;
    const record: TrackedUnitRecord = {
      id,
      unitFingerprint: unit.unitFingerprint,
      mediaKind: unit.mediaKind,
      sizeBytesTotal: unit.sizeBytesTotal,
      currentRelPath: unit.currentRelPath,
      originalRelPath: unit.currentRelPath,
      currentAbsPath: unit.currentAbsPath,
      currentSidecarRelPath: unit.currentSidecarRelPath,
      originalSidecarRelPath: unit.currentSidecarRelPath,
      currentSidecarAbsPath: unit.currentSidecarAbsPath,
      originalFilename: unit.originalFilename,
      currentFilename: unit.currentFilename,
      originalSidecarFilename: unit.originalSidecarFilename,
      currentSidecarFilename: unit.currentSidecarFilename,
      originalArtist: unit.originalArtist,
      originalTitle: unit.originalTitle,
      currentArtist: unit.currentArtist,
      currentTitle: unit.currentTitle,
      eternalPathId: unit.eternalPathId,
      eternalMediaId: unit.eternalMediaId,
      eternalSongId: unit.eternalSongId,
      lastMtime: unit.lastMtime,
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
      status: unit.status,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.units.set(id, record);
    this.insertCalls.push({ input: { ...unit }, files: files.map((file) => ({ ...file })) });
    for (const file of files) this.upsertFile(id, file);
    return id;
  }

  updateUnit(id: number, update: TrackedUnitUpdate): void {
    const unit = this.units.get(id);
    if (unit === undefined) throw new Error(`FakeRepository.updateUnit: unknown unit ${id}`);
    Object.assign(unit, update, { updatedAt: new Date().toISOString() });
  }

  upsertFile(trackedMediaId: number, file: TrackedFileInput): void {
    const timestamp = new Date().toISOString();
    for (const existing of this.files.values()) {
      if (existing.fileHash !== file.fileHash) continue;
      existing.trackedMediaId = trackedMediaId;
      existing.role = file.role;
      existing.sizeBytes = file.sizeBytes;
      existing.currentRelPath = file.currentRelPath;
      existing.currentAbsPath = file.currentAbsPath;
      existing.currentFilename = file.currentFilename;
      existing.lastMtime = file.lastMtime;
      existing.lastSeenAt = timestamp;
      return;
    }

    const id = this.nextFileId;
    this.nextFileId += 1;
    this.files.set(id, {
      id,
      trackedMediaId,
      role: file.role,
      fileHash: file.fileHash,
      sizeBytes: file.sizeBytes,
      currentRelPath: file.currentRelPath,
      originalRelPath: file.currentRelPath,
      currentAbsPath: file.currentAbsPath,
      currentFilename: file.currentFilename,
      originalFilename: file.currentFilename,
      lastMtime: file.lastMtime,
      lastSeenAt: timestamp,
    });
  }

  touchUnit(id: number, lastSeenAt: string, lastMtime: number | null): void {
    const unit = this.units.get(id);
    if (unit === undefined) return;
    unit.lastSeenAt = lastSeenAt;
    unit.lastMtime = lastMtime;
    unit.updatedAt = lastSeenAt;
  }

  setUnitStatus(id: number, status: TrackedStatus, updatedAt: string): void {
    const unit = this.units.get(id);
    if (unit === undefined) return;
    unit.status = status;
    unit.updatedAt = updatedAt;
    this.statusHistory.push({ id, status, at: updatedAt });
  }

  setUnitEternalLink(id: number, link: { pathId: number; mediaId: number; songId: number } | null, updatedAt: string): void {
    const unit = this.units.get(id);
    if (unit === undefined) return;
    unit.eternalPathId = link?.pathId ?? null;
    unit.eternalMediaId = link?.mediaId ?? null;
    unit.eternalSongId = link?.songId ?? null;
    unit.updatedAt = updatedAt;
  }

  listTrackedAliases(): TrackedAliasRecord[] {
    return [...this.units.values()].map((unit) => ({
      trackedMediaId: unit.id,
      mediaKind: unit.mediaKind,
      status: unit.status,
      originalFilename: unit.originalFilename,
      currentFilename: unit.currentFilename,
      originalSidecarFilename: unit.originalSidecarFilename,
      currentSidecarFilename: unit.currentSidecarFilename,
      originalArtist: unit.originalArtist,
      originalTitle: unit.originalTitle,
      currentArtist: unit.currentArtist,
      currentTitle: unit.currentTitle,
    }));
  }

  insertRenameEvent(event: RenameEventInput): number {
    const id = this.nextRenameEventId;
    this.nextRenameEventId += 1;
    this.renameEvents.push({ ...event, id });
    return id;
  }

  updateRenameEventApplied(id: number, applied: boolean, error: string | null): void {
    const event = this.renameEvents.find((candidate) => candidate.id === id);
    if (event === undefined) return;
    event.appliedToEternal = applied;
    event.error = error;
  }

  listRenameEvents(limit: number): RenameEventRecord[] {
    return [...this.renameEvents].sort((a, b) => b.id - a.id).slice(0, Math.max(0, limit));
  }

  listRenameEventsForUnit(trackedMediaId: number): RenameEventRecord[] {
    return this.renameEvents
      .filter((event) => event.trackedMediaId === trackedMediaId)
      .sort((a, b) => a.id - b.id);
  }

  startScanRun(startedAt: string): number {
    const id = this.nextScanRunId;
    this.nextScanRunId += 1;
    this.scanRuns.push({
      id,
      startedAt,
      finishedAt: '',
      unitsSeen: 0,
      filesSeen: 0,
      newUnits: 0,
      renamesDetected: 0,
      conflicts: 0,
      incompletes: 0,
      error: null,
    });
    return id;
  }

  finishScanRun(id: number, summary: ScanRunSummary): void {
    const run = this.scanRuns.find((candidate) => candidate.id === id);
    if (run === undefined) return;
    Object.assign(run, summary);
  }

  getLastScanRun(): ScanRunRecord | null {
    const last = this.scanRuns[this.scanRuns.length - 1];
    return last ?? null;
  }

  syncScanIssues(scanRunId: number, seen: ScanIssueInput[], now: string): void {
    this.lastSyncIssues = { scanRunId, seen: seen.map((issue) => ({ ...issue, relPaths: [...issue.relPaths] })), now };

    const key = (kind: ScanIssueKind, relPaths: readonly string[]): string =>
      `${kind}\u0000${[...relPaths].sort().join('\u0000')}`;
    const seenKeys = new Set(seen.map((issue) => key(issue.kind, issue.relPaths)));

    for (const issue of this.issues.values()) {
      if (issue.resolvedAt === null && !seenKeys.has(key(issue.kind, issue.relPaths))) {
        issue.resolvedAt = now;
      }
    }
    for (const issue of seen) {
      const alreadyOpen = [...this.issues.values()].some(
        (candidate) =>
          candidate.resolvedAt === null && key(candidate.kind, candidate.relPaths) === key(issue.kind, issue.relPaths),
      );
      if (alreadyOpen) continue;
      const id = this.nextIssueId;
      this.nextIssueId += 1;
      this.issues.set(id, {
        id,
        kind: issue.kind,
        relPaths: [...issue.relPaths],
        detail: issue.detail,
        detectedAt: issue.detectedAt,
        resolvedAt: null,
      });
    }
  }

  listOpenIssues(kind: ScanIssueKind): ScanIssueRecord[] {
    return [...this.issues.values()].filter((issue) => issue.kind === kind && issue.resolvedAt === null);
  }

  close(): void {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// Service factory / helpers
// ---------------------------------------------------------------------------

function makeService(
  options: {
    config?: Partial<Config>;
    repository?: FakeRepository;
    scanner?: FakeScanner;
    eternal?: FakeEternal;
    logger?: FakeLogger;
  } = {},
): {
  service: TrackerService;
  repository: FakeRepository;
  scanner: FakeScanner;
  eternal: FakeEternal;
  logger: FakeLogger;
  config: Config;
} {
  const repository = options.repository ?? new FakeRepository();
  const scanner = options.scanner ?? new FakeScanner();
  const eternal = options.eternal ?? new FakeEternal();
  const logger = options.logger ?? new FakeLogger();
  const config = makeConfig(options.config);
  const service = new TrackerService({ config, repository, scanner, eternal, logger });
  return { service, repository, scanner, eternal, logger, config };
}

/** Scans one linked single unit and returns the context plus its tracked id. */
async function setupLinkedSingle(options: {
  config?: Partial<Config>;
  relPath?: string;
} = {}): Promise<{
  service: TrackerService;
  repository: FakeRepository;
  scanner: FakeScanner;
  eternal: FakeEternal;
  logger: FakeLogger;
  media: EternalMediaRecord;
  trackedMediaId: number;
}> {
  const context = makeService({ config: options.config });
  const relPath = options.relPath ?? SINGLE_OLD;
  const media = makeEternalMedia({
    mediaId: 11,
    songId: 22,
    pathId: 3,
    relPath,
    artist: 'Artist',
    title: 'Song',
  });
  context.eternal.media.push(media);
  context.scanner.enqueue(makeOutcome([makeSingleUnit(relPath)]));
  const record = await context.service.runScan();
  assert.ok(record, 'initial scan must complete');
  const units = context.repository.listAllUnits();
  assert.equal(units.length, 1);
  const unit = units[0];
  assert.ok(unit, 'initial scan must insert the tracked unit');
  return { ...context, media, trackedMediaId: unit.id };
}

async function waitUntilIdle(service: MediaTrackerService, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (service.getStatus().scanning) {
    if (Date.now() > deadline) throw new Error('service did not become idle');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Same fakes, different write gates: simulates enabling writes after a dry-run phase. */
function makeConfiguredService(
  context: { repository: FakeRepository; scanner: FakeScanner; eternal: FakeEternal; logger: FakeLogger },
  config: Partial<Config>,
): TrackerService {
  return new TrackerService({
    config: makeConfig(config),
    repository: context.repository,
    scanner: context.scanner,
    eternal: context.eternal,
    logger: context.logger,
  });
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

// ---------------------------------------------------------------------------
// Indexing and linking
// ---------------------------------------------------------------------------

test('new single unit is inserted with original_* = current and linked to Eternal by primary relPath', async () => {
  const context = makeService();
  context.eternal.media.push(
    makeEternalMedia({ mediaId: 11, songId: 22, pathId: 3, relPath: SINGLE_OLD, artist: 'Artist', title: 'Song' }),
  );
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_OLD)]));

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.error, null);
  assert.equal(record.unitsSeen, 1);
  assert.equal(record.newUnits, 1);
  assert.equal(record.renamesDetected, 0);
  assert.equal(record.conflicts, 0);
  assert.equal(record.incompletes, 0);

  const units = context.repository.listAllUnits();
  assert.equal(units.length, 1);
  const unit = units[0];
  assert.ok(unit);
  assert.equal(unit.mediaKind, 'single');
  assert.equal(unit.status, 'active');
  assert.equal(unit.eternalPathId, 3);
  assert.equal(unit.eternalMediaId, 11);
  assert.equal(unit.eternalSongId, 22);
  assert.equal(unit.originalRelPath, SINGLE_OLD);
  assert.equal(unit.currentRelPath, SINGLE_OLD);
  assert.equal(unit.originalFilename, 'Artist - Song.mp4');
  assert.equal(unit.currentFilename, 'Artist - Song.mp4');
  assert.equal(unit.originalArtist, 'Artist');
  assert.equal(unit.originalTitle, 'Song');

  const files = context.repository.listFilesForUnit(unit.id);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.role, 'single');
  assert.equal(files[0]?.fileHash, 'file-single-1');
  assert.equal(context.eternal.pathPlanCalls.length, 0);
  assert.equal(context.eternal.appliedPlans.length, 0);
});

test('new unit without an Eternal row stays unlinked and links once the row appears', async () => {
  const context = makeService();
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_OLD)]));

  const first = await context.service.runScan();
  assert.ok(first);
  let unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'unlinked');
  assert.equal(unit.eternalMediaId, null);
  assert.equal(first.newUnits, 1);

  context.eternal.media.push(makeEternalMedia({ mediaId: 11, relPath: SINGLE_OLD }));
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_OLD)]));
  const second = await context.service.runScan();
  assert.ok(second);
  assert.equal(second.newUnits, 0);
  assert.equal(second.renamesDetected, 0);

  unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'active');
  assert.equal(unit.eternalMediaId, 11);
  assert.equal(context.eternal.pathPlanCalls.length, 0);
});

test('ambiguous Eternal relPath leaves a new unit unlinked and warns', async () => {
  const context = makeService();
  context.eternal.media.push(makeEternalMedia({ mediaId: 11, relPath: SINGLE_OLD }));
  context.eternal.media.push(makeEternalMedia({ mediaId: 12, relPath: SINGLE_OLD }));
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_OLD)]));

  const record = await context.service.runScan();
  assert.ok(record);
  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'unlinked');
  assert.equal(unit.eternalMediaId, null);
  assert.ok(context.logger.has('warn', 'multiple Eternal media rows match a new unit relPath'));
});

test('scanning the same unchanged unit twice creates no duplicate and no rename event', async () => {
  const context = await setupLinkedSingle();
  const outcome = makeOutcome([makeSingleUnit(SINGLE_OLD)]);
  context.scanner.enqueue(outcome);
  context.scanner.enqueue(outcome);

  const second = await context.service.runScan();
  const third = await context.service.runScan();
  assert.ok(second);
  assert.ok(third);
  assert.equal(context.repository.listAllUnits().length, 1);
  assert.equal(context.repository.renameEvents.length, 0);
  assert.equal(second.newUnits, 0);
  assert.equal(second.renamesDetected, 0);
  assert.equal(third.newUnits, 0);
  assert.equal(context.eternal.pathPlanCalls.length, 0);
  assert.equal(context.repository.listAllUnits()[0]?.status, 'active');
});

// ---------------------------------------------------------------------------
// Rename: dry-run / write-disabled / applied
// ---------------------------------------------------------------------------

test('dry-run rename updates the tracker, logs the planned SQL and never applies', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: true, eternalWriteEnabled: true } });
  context.scanner.enqueue(
    makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1', makeParsed('Artist', 'Song'))]),
  );

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.renamesDetected, 1);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.currentRelPath, SINGLE_NEW);
  assert.equal(unit.originalRelPath, SINGLE_OLD);
  assert.equal(unit.status, 'active');
  assert.equal(unit.eternalMediaId, 11, 'link must survive a dry-run rename');

  assert.equal(context.repository.renameEvents.length, 1);
  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.role, 'single');
  assert.equal(event.oldRelPath, SINGLE_OLD);
  assert.equal(event.newRelPath, SINGLE_NEW);
  assert.equal(event.appliedToEternal, false);
  assert.equal(event.error, null);

  assert.equal(context.eternal.pathPlanCalls.length, 1);
  assert.equal(context.eternal.metadataPlanCalls.length, 0);
  assert.equal(context.eternal.appliedPlans.length, 0);
  assert.ok(context.logger.withSql('UPDATE media SET relPath'), 'planned SQL must be logged');
  assert.ok(context.logger.has('info', 'dry-run'));
});

test('write-disabled rename (dryRun=false) also logs instead of applying', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: false, eternalWriteEnabled: false } });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.renamesDetected, 1);
  assert.equal(context.eternal.pathPlanCalls.length, 1);
  assert.equal(context.eternal.appliedPlans.length, 0);
  assert.equal(context.repository.renameEvents[0]?.appliedToEternal, false);
  assert.ok(context.logger.withSql('UPDATE media SET relPath'));
  assert.ok(context.logger.has('info', 'eternal-write-disabled'));
});

test('rename is applied when writes are enabled and keeps mediaId/songId', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: false, eternalWriteEnabled: true } });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.renamesDetected, 1);

  assert.equal(context.eternal.pathPlanCalls.length, 1);
  assert.equal(context.eternal.appliedPlans.length, 1);
  const appliedPlan = context.eternal.appliedPlans[0];
  assert.ok(appliedPlan);
  assert.equal(appliedPlan.kind, 'path');
  assert.equal(appliedPlan.newRelPath, SINGLE_NEW);

  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.appliedToEternal, true);
  assert.equal(event.error, null);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'active');
  assert.equal(unit.eternalMediaId, 11);
  assert.equal(unit.eternalSongId, 22);
  assert.equal(unit.currentRelPath, SINGLE_NEW);
  assert.equal(unit.originalRelPath, SINGLE_OLD);
});

// ---------------------------------------------------------------------------
// Pending rename replay (dry-run -> writes enabled)
// ---------------------------------------------------------------------------

test('a pending dry-run rename is replayed when writes are enabled on a later scan', async () => {
  const context = await setupLinkedSingle();
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  const dryRunScan = await context.service.runScan();
  assert.ok(dryRunScan);
  assert.equal(dryRunScan.renamesDetected, 1);
  assert.equal(context.eternal.appliedPlans.length, 0, 'dry-run must never apply');
  assert.equal(context.repository.renameEvents.length, 1);
  assert.equal(context.repository.renameEvents[0]?.appliedToEternal, false);
  assert.equal(context.repository.getUnit(context.trackedMediaId)?.currentRelPath, SINGLE_NEW);

  // A dry-run rescan of the already-moved unit only notes that a replay waits.
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  const waitingScan = await context.service.runScan();
  assert.ok(waitingScan);
  assert.equal(context.eternal.appliedPlans.length, 0);
  assert.ok(context.logger.has('debug', 'pending Eternal rename events are waiting for writes to be enabled'));

  // Operator enables writes (new config, same tracker + Eternal fakes).
  const writeService = makeConfiguredService(context, { dryRun: false, eternalWriteEnabled: true });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  const replayScan = await writeService.runScan();
  assert.ok(replayScan);
  assert.equal(replayScan.renamesDetected, 0, 'a replay is not a newly detected rename');
  assert.equal(replayScan.error, null);

  assert.equal(context.eternal.appliedPlans.length, 1);
  const plan = context.eternal.appliedPlans[0];
  assert.ok(plan);
  assert.equal(plan.kind, 'path');
  assert.equal(plan.oldRelPath, SINGLE_OLD, 'Eternal still pointed at the pre-dry-run path');
  assert.equal(plan.newRelPath, SINGLE_NEW);
  assert.equal(plan.mediaId, 11);
  assert.equal(plan.songId, 22);

  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.appliedToEternal, true);
  assert.equal(event.error, null);

  const unit = context.repository.getUnit(context.trackedMediaId);
  assert.ok(unit);
  assert.equal(unit.status, 'active');
  assert.equal(unit.eternalMediaId, 11, 'replay must never change mediaId');
  assert.equal(unit.eternalSongId, 22, 'replay must never change songId');
  assert.ok(context.logger.has('info', 'pending Eternal rename replayed'));
});

test('pending rename replay refuses when the Eternal row at the pending old path is missing', async () => {
  const context = await setupLinkedSingle();
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  await context.service.runScan();
  assert.equal(context.repository.renameEvents.length, 1);

  context.eternal.media = [];
  const writeService = makeConfiguredService(context, { dryRun: false, eternalWriteEnabled: true });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  const scan = await writeService.runScan();
  assert.ok(scan);
  assert.ok(scan.conflicts >= 1);
  assert.equal(context.eternal.appliedPlans.length, 0, 'no write without a verified linked row');

  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.appliedToEternal, false);
  assert.ok(event.error?.includes('not found'), `expected a "not found" error, got ${String(event.error)}`);

  const unit = context.repository.getUnit(context.trackedMediaId);
  assert.ok(unit);
  assert.equal(unit.status, 'active', 'unit lifecycle status is left as-is');
  assert.ok(context.logger.has('warn', 'pending Eternal rename replay is unsafe'));
});

test('chained rename while a dry-run rename is pending applies A->C and settles both events', async () => {
  const context = await setupLinkedSingle();
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  await context.service.runScan();
  assert.equal(context.repository.renameEvents.length, 1);
  assert.equal(context.eternal.appliedPlans.length, 0);

  const finalRelPath = 'Artist - Song (Final).mp4';
  const writeService = makeConfiguredService(context, { dryRun: false, eternalWriteEnabled: true });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(finalRelPath, 'single-1')]));
  const scan = await writeService.runScan();
  assert.ok(scan);
  assert.equal(scan.renamesDetected, 1);

  assert.equal(context.eternal.appliedPlans.length, 1);
  const plan = context.eternal.appliedPlans[0];
  assert.ok(plan);
  assert.equal(plan.oldRelPath, SINGLE_OLD, 'Eternal was still at the dry-run old path');
  assert.equal(plan.newRelPath, finalRelPath, 'the pending and the new rename settle in one apply');

  assert.equal(context.repository.renameEvents.length, 2);
  assert.ok(
    context.repository.renameEvents.every((event) => event.appliedToEternal),
    'pending and new rename events must both be settled',
  );
  assert.equal(context.repository.renameEvents[0]?.oldRelPath, SINGLE_OLD);
  assert.equal(context.repository.renameEvents[0]?.newRelPath, SINGLE_NEW);
  assert.equal(context.repository.renameEvents[1]?.oldRelPath, SINGLE_NEW);
  assert.equal(context.repository.renameEvents[1]?.newRelPath, finalRelPath);

  const unit = context.repository.getUnit(context.trackedMediaId);
  assert.ok(unit);
  assert.equal(unit.currentRelPath, finalRelPath);
  assert.equal(unit.eternalMediaId, 11);
  assert.equal(unit.eternalSongId, 22);
});

test('multiple chained dry-run renames replay straight to the final path in one apply', async () => {
  const context = await setupLinkedSingle();
  const secondRelPath = 'Artist - Song (Second).mp4';
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  await context.service.runScan();
  context.scanner.enqueue(makeOutcome([makeSingleUnit(secondRelPath, 'single-1')]));
  await context.service.runScan();
  assert.equal(context.repository.renameEvents.length, 2);
  assert.ok(context.repository.renameEvents.every((event) => !event.appliedToEternal));
  assert.equal(context.eternal.appliedPlans.length, 0);

  const writeService = makeConfiguredService(context, { dryRun: false, eternalWriteEnabled: true });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(secondRelPath, 'single-1')]));
  const scan = await writeService.runScan();
  assert.ok(scan);
  assert.equal(scan.renamesDetected, 0);

  assert.equal(context.eternal.appliedPlans.length, 1);
  const plan = context.eternal.appliedPlans[0];
  assert.ok(plan);
  assert.equal(plan.oldRelPath, SINGLE_OLD);
  assert.equal(plan.newRelPath, secondRelPath);
  assert.ok(context.repository.renameEvents.every((event) => event.appliedToEternal));

  const unit = context.repository.getUnit(context.trackedMediaId);
  assert.ok(unit);
  assert.equal(unit.currentRelPath, secondRelPath);
  assert.equal(unit.eternalMediaId, 11);
});

test('a sidecar-only pending rename is marked applied without an Eternal apply', async () => {
  const context = makeService();
  const pair = makePairUnit({ baseRelPath: 'Artist - Song', hash: 'pair-1' });
  context.eternal.media.push(makeEternalMedia({ mediaId: 11, relPath: 'Artist - Song.mp3' }));
  context.scanner.enqueue(makeOutcome([pair]));
  await context.service.runScan();
  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.eternalMediaId, 11);

  // A pending sidecar event can survive from a scan that had writes disabled.
  context.repository.insertRenameEvent({
    trackedMediaId: unit.id,
    role: 'sidecar',
    oldRelPath: 'Artist - Song.CDG',
    newRelPath: 'Artist - Song.cdg',
    detectedAt: new Date().toISOString(),
    appliedToEternal: false,
    error: null,
  });

  const writeService = makeConfiguredService(context, { dryRun: false, eternalWriteEnabled: true });
  context.scanner.enqueue(makeOutcome([makePairUnit({ baseRelPath: 'Artist - Song', hash: 'pair-1' })]));
  const scan = await writeService.runScan();
  assert.ok(scan);
  assert.equal(context.eternal.pathPlanCalls.length, 0);
  assert.equal(context.eternal.metadataPlanCalls.length, 0);
  assert.equal(context.eternal.appliedPlans.length, 0, 'sidecar moves need no Eternal write');

  const events = context.repository.listRenameEventsForUnit(unit.id);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.appliedToEternal, true);
  assert.equal(events[0]?.error, null);
  assert.ok(context.logger.has('info', 'pending sidecar rename events marked applied'));
});

// ---------------------------------------------------------------------------
// Rename: metadata changes
// ---------------------------------------------------------------------------

test('metadata rename uses the metadata plan and applies it when safe', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: false, eternalWriteEnabled: true } });
  const newRelPath = 'New Artist - New Title.mp4';
  context.scanner.enqueue(
    makeOutcome([makeSingleUnit(newRelPath, 'single-1', makeParsed('New Artist', 'New Title'))]),
  );

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(context.eternal.metadataPlanCalls.length, 1);
  assert.equal(context.eternal.pathPlanCalls.length, 0);
  const metadataCall = context.eternal.metadataPlanCalls[0];
  assert.ok(metadataCall);
  assert.equal(metadataCall.input.parsed.artist, 'New Artist');
  assert.equal(metadataCall.input.parsed.title, 'New Title');
  assert.equal(metadataCall.input.newRelPath, newRelPath);

  assert.equal(context.eternal.appliedPlans.length, 1);
  assert.equal(context.repository.renameEvents[0]?.appliedToEternal, true);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'active');
  assert.equal(unit.originalArtist, 'Artist');
  assert.equal(unit.originalTitle, 'Song');
  assert.equal(unit.currentArtist, 'New Artist');
  assert.equal(unit.currentTitle, 'New Title');
  assert.equal(unit.eternalSongId, 22, 'metadata rewrites must preserve songId');
  assert.equal(unit.eternalMediaId, 11);
});

test('unsafe metadata rename becomes a conflict with suggested SQL and is not applied', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: false, eternalWriteEnabled: true } });
  context.eternal.metadataConflict = {
    conflict: true,
    reason: 'song row is shared by several media rows',
    suggestedSql: 'UPDATE songs SET title = "Manual" WHERE id = 22;',
    warnings: ['shared song row'],
  };
  context.scanner.enqueue(
    makeOutcome([makeSingleUnit('New Artist - New Title.mp4', 'single-1', makeParsed('New Artist', 'New Title'))]),
  );

  const record = await context.service.runScan();
  assert.ok(record);
  assert.ok(record.conflicts >= 1);
  assert.equal(context.eternal.appliedPlans.length, 0);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'conflict');
  assert.equal(unit.originalArtist, 'Artist', 'original_* fields never change');
  assert.equal(unit.originalTitle, 'Song');

  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.appliedToEternal, false);
  assert.equal(event.error, 'song row is shared by several media rows');

  const conflictReport = context.service.listConflicts();
  assert.equal(conflictReport.units.length, 1);
  assert.ok(context.logger.has('warn', 'Eternal metadata rewrite is unsafe'));
  const suggested = context.logger.entries.find((entry) => entry.meta?.['sql'] === context.eternal.metadataConflict?.suggestedSql);
  assert.ok(suggested, 'suggested SQL must be surfaced for manual review');
});

test('Eternal verification failure marks the unit conflict and is not retried', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: false, eternalWriteEnabled: true } });
  context.eternal.applyResults.push({
    applied: false,
    statementsApplied: 0,
    error: 'verification failed: media.relPath changed',
    conflict: true,
  });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(context.eternal.appliedPlans.length, 1, 'no retry inside the same scan');

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'conflict');
  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.appliedToEternal, false);
  assert.equal(event.error, 'verification failed: media.relPath changed');
});

// ---------------------------------------------------------------------------
// Missing units
// ---------------------------------------------------------------------------

test('tracked units missing from a scan become missing without deleting rows or repeating updates', async () => {
  const context = await setupLinkedSingle();
  context.scanner.enqueue(makeOutcome([]));

  const second = await context.service.runScan();
  assert.ok(second);
  assert.equal(second.unitsSeen, 0);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'missing');
  assert.equal(context.repository.countUnits(), 1, 'missing rows are kept');
  const missingUpdates = context.repository.statusHistory.filter((entry) => entry.status === 'missing');
  assert.equal(missingUpdates.length, 1);

  context.scanner.enqueue(makeOutcome([]));
  await context.service.runScan();
  assert.equal(
    context.repository.statusHistory.filter((entry) => entry.status === 'missing').length,
    1,
    'already-missing units are not updated again',
  );
});

test('a missing unit becomes active again when it reappears', async () => {
  const context = await setupLinkedSingle();
  context.scanner.enqueue(makeOutcome([]));
  await context.service.runScan();
  assert.equal(context.repository.listAllUnits()[0]?.status, 'missing');

  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_OLD)]));
  await context.service.runScan();
  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'active');
});

// ---------------------------------------------------------------------------
// Issues / conflicts
// ---------------------------------------------------------------------------

test('incomplete pair issue flags the tracked unit, persists the issue and writes nothing', async () => {
  const context = makeService();
  const pair = makePairUnit({ baseRelPath: 'Artist - Song' });
  context.eternal.media.push(makeEternalMedia({ mediaId: 11, relPath: 'Artist - Song.mp3' }));
  context.scanner.enqueue(makeOutcome([pair]));
  await context.service.runScan();

  const issue: ScannedIssue = {
    kind: 'incomplete',
    dirRelPath: '',
    baseName: 'artist - song',
    files: [{ role: 'audio', file: pair.primaryFile }],
    detail: 'audio file has no sidecar',
  };
  context.scanner.enqueue(makeOutcome([], [issue]));
  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.incompletes, 1);
  assert.equal(record.unitsSeen, 0);

  assert.ok(context.repository.lastSyncIssues);
  assert.equal(context.repository.lastSyncIssues.scanRunId, record.id);
  assert.deepEqual(
    context.repository.lastSyncIssues.seen.map((input) => ({ kind: input.kind, relPaths: input.relPaths })),
    [{ kind: 'incomplete', relPaths: ['Artist - Song.mp3'] }],
  );

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'incomplete');
  assert.equal(unit.eternalMediaId, 11, 'link is kept for reporting');

  const incompleteReport = context.service.listIncomplete();
  assert.equal(incompleteReport.units.length, 1);
  assert.equal(incompleteReport.issues.length, 1);
  assert.equal(context.eternal.pathPlanCalls.length, 0);
  assert.equal(context.eternal.appliedPlans.length, 0);
});

test('duplicate content fingerprints in one scan become one conflict unit and are never written', async () => {
  const context = makeService();
  context.eternal.media.push(makeEternalMedia({ mediaId: 11, relPath: 'dir1/Artist - Song.mp4' }));
  context.scanner.enqueue(
    makeOutcome([
      makeSingleUnit('dir1/Artist - Song.mp4', 'duplicate-1'),
      makeSingleUnit('dir2/Artist - Song.mp4', 'duplicate-1'),
    ]),
  );

  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.conflicts, 1);
  assert.equal(record.newUnits, 1);
  assert.equal(context.repository.listAllUnits().length, 1);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'conflict');
  assert.equal(unit.eternalMediaId, null, 'ambiguous content is not auto-linked or written');
  assert.equal(context.eternal.pathPlanCalls.length, 0);
  assert.equal(context.eternal.metadataPlanCalls.length, 0);
  assert.equal(context.eternal.appliedPlans.length, 0);
  assert.ok(context.logger.has('warn', 'duplicate content fingerprint'));

  context.scanner.enqueue(
    makeOutcome([
      makeSingleUnit('dir1/Artist - Song.mp4', 'duplicate-1'),
      makeSingleUnit('dir2/Artist - Song.mp4', 'duplicate-1'),
    ]),
  );
  const second = await context.service.runScan();
  assert.ok(second);
  assert.equal(second.newUnits, 0);
  assert.equal(context.repository.listAllUnits().length, 1);
  assert.equal(context.repository.listAllUnits()[0]?.status, 'conflict');
});

// ---------------------------------------------------------------------------
// Rescan concurrency
// ---------------------------------------------------------------------------

test('triggerRescan reports already-running while a scan is in flight', async () => {
  const context = makeService();
  let release!: (outcome: ScanOutcome) => void;
  context.scanner.enqueue(
    () =>
      new Promise<ScanOutcome>((resolve) => {
        release = resolve;
      }),
  );

  const inFlight = context.service.runScan();
  assert.equal(context.service.getStatus().scanning, true);
  assert.equal(await context.service.runScan(), null, 'runScan returns null when busy');
  assert.deepEqual(context.service.triggerRescan(), { started: false, reason: 'already-running' });

  release(makeOutcome([]));
  const firstRecord = await inFlight;
  assert.ok(firstRecord);
  assert.equal(context.service.getStatus().scanning, false);

  context.scanner.enqueue(makeOutcome([]));
  assert.deepEqual(context.service.triggerRescan(), { started: true, reason: null });
  await waitUntilIdle(context.service);
  assert.equal(context.scanner.scanCalls, 2);
  assert.equal(context.repository.scanRuns.length, 2);
});

// ---------------------------------------------------------------------------
// Lookup / original names
// ---------------------------------------------------------------------------

test('lookup resolves renames by original/current filename, artist-title and fingerprint', async () => {
  const context = await setupLinkedSingle({ config: { dryRun: false, eternalWriteEnabled: true } });
  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_NEW, 'single-1')]));
  await context.service.runScan();
  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.currentRelPath, SINGLE_NEW);

  const byOriginalFilename = context.service.lookup({ filename: SINGLE_OLD });
  assert.equal(byOriginalFilename.tracked, true);
  assert.equal(byOriginalFilename.matchedBy, 'filename');
  assert.equal(byOriginalFilename.trackedMediaId, unit.id);
  assert.equal(byOriginalFilename.originalFilename, 'Artist - Song.mp4');
  assert.equal(byOriginalFilename.currentFilename, 'Artist - Song (Cleaned).mp4');
  assert.equal(byOriginalFilename.status, 'active');
  assert.equal(byOriginalFilename.mediaKind, 'single');
  assert.equal(byOriginalFilename.originalArtist, 'Artist');
  assert.equal(byOriginalFilename.originalTitle, 'Song');
  assert.equal(byOriginalFilename.eternalSongId, 22);
  assert.equal(byOriginalFilename.eternalMediaId, 11);

  const byNewFilename = context.service.lookup({ filename: SINGLE_NEW });
  assert.equal(byNewFilename.tracked, true);
  assert.equal(byNewFilename.matchedBy, 'filename');

  const byArtistTitle = context.service.lookup({ artist: 'Artist', title: 'Song' });
  assert.equal(byArtistTitle.tracked, true);
  assert.equal(byArtistTitle.matchedBy, 'artist-title');

  const byFingerprint = context.service.lookup({ fingerprint: unit.unitFingerprint });
  assert.equal(byFingerprint.tracked, true);
  assert.equal(byFingerprint.matchedBy, 'fingerprint');
  assert.equal(byFingerprint.trackedMediaId, unit.id);

  const byFileHash = context.service.lookup({ fingerprint: 'file-single-1' });
  assert.equal(byFileHash.tracked, true);
  assert.equal(byFileHash.matchedBy, 'fingerprint');

  const unknown = context.service.lookup({ filename: 'Nobody - Nothing.mp4' });
  assert.deepEqual(
    { tracked: unknown.tracked, matchedBy: unknown.matchedBy, trackedMediaId: unknown.trackedMediaId },
    { tracked: false, matchedBy: null, trackedMediaId: null },
  );
});

test('.cdg lookup resolves to the paired unit before and after a pair rename', async () => {
  const context = makeService();
  const pair = makePairUnit({ baseRelPath: 'Artist - Song', hash: 'pair-1' });
  context.eternal.media.push(
    makeEternalMedia({ mediaId: 11, songId: 22, relPath: 'Artist - Song.mp3', artist: 'Artist', title: 'Song' }),
  );
  context.scanner.enqueue(makeOutcome([pair]));
  await context.service.runScan();

  const bySidecar = context.service.lookup({ filename: 'Artist - Song.cdg' });
  assert.equal(bySidecar.tracked, true);
  assert.equal(bySidecar.matchedBy, 'filename');
  assert.equal(bySidecar.mediaKind, 'pair');
  assert.equal(bySidecar.currentFilename, 'Artist - Song.mp3');
  assert.equal(bySidecar.originalFilename, 'Artist - Song.mp3');
  assert.equal(bySidecar.originalSidecarFilename, 'Artist - Song.cdg');
  assert.equal(bySidecar.currentSidecarFilename, 'Artist - Song.cdg');

  // Rename both files of the pair (dry-run keeps Eternal untouched, tracker moves).
  context.scanner.enqueue(
    makeOutcome([
      makePairUnit({
        baseRelPath: 'Artist - Song (Live)',
        hash: 'pair-1',
        parsed: makeParsed('Artist', 'Song'),
      }),
    ]),
  );
  await context.service.runScan();
  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.currentRelPath, 'Artist - Song (Live).mp3');
  assert.equal(unit.currentSidecarRelPath, 'Artist - Song (Live).cdg');

  const oldSidecarAfterRename = context.service.lookup({ filename: 'Artist - Song.cdg' });
  assert.equal(oldSidecarAfterRename.tracked, true);
  assert.equal(oldSidecarAfterRename.currentFilename, 'Artist - Song (Live).mp3');
  assert.equal(oldSidecarAfterRename.currentSidecarFilename, 'Artist - Song (Live).cdg');
  assert.equal(oldSidecarAfterRename.originalSidecarFilename, 'Artist - Song.cdg');

  const newSidecarAfterRename = context.service.lookup({ filename: 'Artist - Song (Live).cdg' });
  assert.equal(newSidecarAfterRename.tracked, true);
  assert.equal(newSidecarAfterRename.currentFilename, 'Artist - Song (Live).mp3');

  const oldAudioAfterRename = context.service.lookup({ filename: 'Artist - Song.mp3' });
  assert.equal(oldAudioAfterRename.tracked, true);
  assert.equal(oldAudioAfterRename.currentFilename, 'Artist - Song (Live).mp3');
});

test('pair sidecar-only rename is tracked and needs no Eternal write', async () => {
  const context = makeService();
  const pair = makePairUnit({ baseRelPath: 'Artist - Song', hash: 'pair-1' });
  context.eternal.media.push(makeEternalMedia({ mediaId: 11, relPath: 'Artist - Song.mp3' }));
  context.scanner.enqueue(makeOutcome([pair]));
  await context.service.runScan();

  context.scanner.enqueue(
    makeOutcome([
      makePairUnit({
        baseRelPath: 'Artist - Song',
        hash: 'pair-1',
        sidecarRelPath: 'Artist - Song.CDG',
        parsed: makeParsed('Artist', 'Song'),
      }),
    ]),
  );
  const record = await context.service.runScan();
  assert.ok(record);
  assert.equal(record.renamesDetected, 1);
  assert.equal(context.eternal.pathPlanCalls.length, 0, 'Eternal stores only the audio path');
  assert.equal(context.eternal.metadataPlanCalls.length, 0);
  assert.equal(context.eternal.appliedPlans.length, 0);

  const unit = context.repository.listAllUnits()[0];
  assert.ok(unit);
  assert.equal(unit.status, 'active');
  assert.equal(unit.currentSidecarFilename, 'Artist - Song.CDG');
  assert.equal(unit.originalSidecarFilename, 'Artist - Song.cdg');

  const event = context.repository.renameEvents[0];
  assert.ok(event);
  assert.equal(event.role, 'sidecar');
  assert.equal(event.appliedToEternal, true);
});

test('getOriginalNames exposes raw fields plus artist-title and filename keys, including missing units', async () => {
  const context = makeService();
  const media = makeEternalMedia({ mediaId: 11, relPath: 'Artist - Song.mp4', artist: 'Artist', title: 'Song' });
  context.eternal.media.push(media);
  context.scanner.enqueue(
    makeOutcome([makeSingleUnit('Artist - Song.mp4', 'single-a'), makeSingleUnit('Other - Track.mp4', 'single-b')]),
  );
  await context.service.runScan();

  context.scanner.enqueue(
    makeOutcome([makeSingleUnit('New Artist - New Title.mp4', 'single-a', makeParsed('New Artist', 'New Title'))]),
  );
  await context.service.runScan();

  const response = context.service.getOriginalNames();
  assert.ok(!Number.isNaN(Date.parse(response.generatedAt)));
  assert.equal(response.units.length, 2);

  const renamed = response.units.find((unit) => unit.originalFilename === 'Artist - Song.mp4');
  assert.ok(renamed, 'renamed unit must be present');
  assert.equal(renamed.status, 'active');
  assert.equal(renamed.mediaKind, 'single');
  assert.equal(renamed.currentFilename, 'New Artist - New Title.mp4');
  assert.equal(renamed.originalSidecarFilename, null);
  assert.equal(renamed.currentSidecarFilename, null);

  const expectedArtistTitleKeys = uniqueSorted([
    artistTitleKey('Artist', 'Song') ?? '',
    artistTitleKey('Artist', 'New Title') ?? '',
    artistTitleKey('New Artist', 'Song') ?? '',
    artistTitleKey('New Artist', 'New Title') ?? '',
  ]);
  assert.deepEqual(uniqueSorted(renamed.artistTitleKeys), expectedArtistTitleKeys);
  assert.ok(renamed.artistTitleKeys.includes(artistTitleKey('Artist', 'Song') ?? '<never>'));

  const expectedFilenameKeys = uniqueSorted([
    ...filenameLookupKeys('Artist - Song.mp4'),
    ...filenameLookupKeys('New Artist - New Title.mp4'),
  ]);
  assert.deepEqual(uniqueSorted(renamed.filenameKeys), expectedFilenameKeys);
  assert.ok(renamed.filenameKeys.includes('artist song'));
  assert.ok(renamed.filenameKeys.includes('new artist new title'));

  const missing = response.units.find((unit) => unit.originalFilename === 'Other - Track.mp4');
  assert.ok(missing, 'missing units are reported too (the provider decides they are not tracked)');
  assert.equal(missing.status, 'missing');
  assert.equal(missing.currentFilename, 'Other - Track.mp4');
});

// ---------------------------------------------------------------------------
// Status facade
// ---------------------------------------------------------------------------

test('getStatus reports the write gates, Eternal availability and scan state', async () => {
  const context = makeService({ config: { dryRun: true, eternalWriteEnabled: false } });
  context.eternal.available = false;

  const status = context.service.getStatus();
  assert.equal(status.ready, true);
  assert.equal(status.scanning, false);
  assert.equal(status.dryRun, true);
  assert.equal(status.eternalWriteEnabled, false);
  assert.equal(status.eternalDbAvailable, false);
  assert.equal(status.mediaRoot, MEDIA_ROOT);
  assert.equal(status.trackerDbPath, '/data/media-tracker.sqlite');
  assert.equal(status.trackedUnits, 0);
  assert.equal(status.lastScan, null);

  context.scanner.enqueue(makeOutcome([makeSingleUnit(SINGLE_OLD)]));
  const record = await context.service.runScan();
  const after = context.service.getStatus();
  assert.ok(record);
  assert.equal(after.trackedUnits, 1);
  assert.equal(after.lastScan?.id, record.id);
  assert.equal(after.lastScan?.unitsSeen, 1);
});

test('close closes the repository but leaves the Eternal reconciler to the composition root', () => {
  const context = makeService();
  context.service.close();
  assert.equal(context.repository.closed, true);
  assert.equal(context.eternal.closed, false);
});
