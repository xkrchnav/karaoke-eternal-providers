/**
 * Scan orchestration and the provider-facing read model.
 *
 * `TrackerService` is the only module that combines the scanner with the tracker
 * database:
 *
 *   scanner (filesystem, stateless) -> tracker repository (SQLite state)
 *                                   -> curation queue entries
 *
 * It never touches Karaoke Eternal's database. Safety rules implemented here:
 *
 * - Renames are matched by content fingerprint, never by mtime or path.
 * - A unit that matches tracked media only through one of its files never
 *   inherits an approval or skip: it continues the tracked identity only when
 *   that match is unambiguous, and then goes back to the review queue; any
 *   other overlap is reported as a conflict.
 * - `original_*` tracker fields are never rewritten; only `current_*` moves.
 * - A unit whose approval lock is held is skipped for this scan, so an approval
 *   and the scanner cannot fight over the same files.
 * - Rows are never deleted: files that disappeared become `status = 'missing'`
 *   and stop hiding provider results.
 * - The provider feed contains units whose files still exist (`missing` excluded)
 *   and always returns the immutable `original_*` names, so a curated rename does
 *   not make an already-downloaded song show up in search again.
 */

import {
  artistTitleKey,
  filenameLookupKeys,
  normalizeLookupKey,
  splitFilename,
} from './normalize.js';
import { buildRenameEvents, detectFileRenames, recordRenameEvents } from './events/renameEvents.js';
import type { Logger } from './logger.js';
import { relativeDirName } from './scanner/pathUtils.js';
import { curationEnabled } from './config.js';
import type {
  Config,
  CurationItem,
  FileRole,
  LookupQuery,
  LookupResult,
  MediaKind,
  MediaScanner,
  MediaTrackerService,
  OriginalNamesResponse,
  OriginalNamesUnit,
  RenameEventRecord,
  ReportResult,
  RescanTriggerResult,
  ScanIssueInput,
  ScanIssueKind,
  ScanOutcome,
  ScanRunRecord,
  ScanRunSummary,
  ScannedFile,
  ScannedIssue,
  ScannedUnit,
  ServiceStatus,
  TrackedAliasRecord,
  TrackedFileInput,
  TrackedStatus,
  TrackedUnitInput,
  TrackedUnitRecord,
  TrackerRepository,
} from './types.js';
import type { CurationService } from './curation/curationService.js';

/** Dependencies injected by the composition root (`src/index.ts`). */
export interface TrackerServiceDependencies {
  config: Config;
  repository: TrackerRepository;
  scanner: MediaScanner;
  curation: CurationService;
  logger: Logger;
}

/** Mutable counters collected while processing one scan outcome. */
interface ScanCounters {
  newUnits: number;
  renamesDetected: number;
  conflicts: number;
  incompletes: number;
  error: string | null;
}

const NO_SCAN_OUTCOME_MESSAGE = 'scanner returned no scan outcome';

const EMPTY_LOOKUP: Omit<LookupResult, 'matchedBy'> = {
  tracked: false,
  trackedMediaId: null,
  mediaKind: null,
  status: null,
  curationStatus: null,
  originalFilename: null,
  currentFilename: null,
  originalSidecarFilename: null,
  currentSidecarFilename: null,
  originalArtist: null,
  originalTitle: null,
  currentArtist: null,
  currentTitle: null,
};

function nowIso(): string {
  return new Date().toISOString();
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function toFileInput(role: FileRole, file: ScannedFile): TrackedFileInput {
  return {
    role,
    fileHash: file.fingerprint.fileHash,
    sizeBytes: file.sizeBytes,
    currentRelPath: file.relPath,
    currentFilename: file.filename,
    lastMtime: file.mtimeSec,
  };
}

function emptyLookupResult(): LookupResult {
  return { ...EMPTY_LOOKUP, matchedBy: null };
}

/** A scanned unit that shares a file with tracked media it cannot safely continue as. */
function sharedContentIssue(
  unit: ScannedUnit,
  trackedIds: readonly number[],
  scannedPeers: readonly string[] = [],
): ScannedIssue {
  const primary = unit.primaryFile;
  const others: string[] = [];
  if (scannedPeers.length > 0) others.push(scannedPeers.join(', '));
  if (trackedIds.length > 0) others.push(`tracked media ${trackedIds.map((id) => `#${id}`).join(', ')}`);
  const overlap = others.length > 0 ? `shares an identical file with ${others.join(' and ')}` : 'has two identical files';
  return {
    kind: 'conflict',
    dirRelPath: relativeDirName(primary.relPath),
    baseName: splitFilename(primary.filename).baseName.toLowerCase(),
    files: unit.files.map(({ role, file }) => ({ role, file })),
    detail: `${overlap}; keep one copy or replace the shared file, then rescan`,
  };
}

/** All non-empty normalized artist+title combinations of one tracked alias. */
function aliasArtistTitleKeys(alias: TrackedAliasRecord): Set<string> {
  const artists = new Set<string>();
  const titles = new Set<string>();
  for (const value of [alias.originalArtist, alias.currentArtist]) {
    if (typeof value === 'string') artists.add(value);
  }
  for (const value of [alias.originalTitle, alias.currentTitle]) {
    if (typeof value === 'string') titles.add(value);
  }

  const keys = new Set<string>();
  for (const artist of artists) {
    for (const title of titles) {
      const key = artistTitleKey(artist, title);
      if (key !== null) keys.add(key);
    }
  }
  return keys;
}

/** Normalized lookup keys for every filename stored for one tracked alias. */
function aliasFilenameKeys(alias: TrackedAliasRecord): Set<string> {
  const keys = new Set<string>();
  const filenames = [
    alias.originalFilename,
    alias.currentFilename,
    alias.originalSidecarFilename,
    alias.currentSidecarFilename,
  ];
  for (const filename of filenames) {
    if (typeof filename !== 'string' || filename === '') continue;
    for (const key of filenameLookupKeys(filename)) keys.add(key);
  }
  return keys;
}

/** Normalized base names (extension stripped) of every filename of one alias. */
function aliasBaseNameKeys(alias: TrackedAliasRecord): Set<string> {
  const keys = new Set<string>();
  const filenames = [
    alias.originalFilename,
    alias.currentFilename,
    alias.originalSidecarFilename,
    alias.currentSidecarFilename,
  ];
  for (const filename of filenames) {
    if (typeof filename !== 'string' || filename === '') continue;
    const key = normalizeLookupKey(splitFilename(filename).baseName);
    if (key !== '') keys.add(key);
  }
  return keys;
}

/**
 * Picks the most useful alias out of a match set: a unit that still exists wins
 * over a `missing` one, so providers do not unhide a song just because an
 * identical old copy once vanished.
 */
function pickAlias(candidates: readonly TrackedAliasRecord[]): TrackedAliasRecord | null {
  const preferred = candidates.find((candidate) => candidate.status !== 'missing') ?? candidates[0];
  return preferred ?? null;
}

/**
 * Scanner + queue orchestrator. Implements the `MediaTrackerService` facade
 * consumed by `src/api/**`.
 */
export class TrackerService implements MediaTrackerService {
  private readonly config: Config;
  private readonly repository: TrackerRepository;
  private readonly scanner: MediaScanner;
  private readonly curation: CurationService;
  private readonly logger: Logger;
  private scanning = false;

  constructor(dependencies: TrackerServiceDependencies) {
    this.config = dependencies.config;
    this.repository = dependencies.repository;
    this.scanner = dependencies.scanner;
    this.curation = dependencies.curation;
    this.logger = dependencies.logger;
  }

  // -------------------------------------------------------------------------
  // HTTP-facing facade
  // -------------------------------------------------------------------------

  getStatus(): ServiceStatus {
    return {
      ready: true,
      scanning: this.scanning,
      mediaRoot: this.config.mediaRoot,
      trackerDbPath: this.config.trackerDbPath,
      adminConfigured: curationEnabled(this.config),
      autoApproveKnownArtists: this.config.autoApproveKnownArtists && curationEnabled(this.config),
      lastScan: this.repository.getLastScanRun(),
      trackedUnits: this.repository.countUnits(),
      pendingCuration: this.curation.countPending(),
      knownArtists: this.repository.listKnownArtists().length,
    };
  }

  triggerRescan(): RescanTriggerResult {
    if (this.scanning) {
      return { started: false, reason: 'already-running' };
    }

    // Fire and forget: `runScan` sets the `scanning` flag synchronously before
    // its first await, so concurrent triggers observe the running scan.
    void this.runScan().catch((error: unknown) => {
      this.logger.error('background rescan failed', { error: describeError(error) });
    });
    return { started: true, reason: null };
  }

  lookup(query: LookupQuery): LookupResult {
    const fingerprint = typeof query.fingerprint === 'string' ? query.fingerprint.trim() : '';
    if (fingerprint !== '') {
      const unit =
        this.repository.findUnitByFingerprint(fingerprint) ??
        this.repository.findUnitByFileHash(fingerprint);
      if (unit !== null) return this.lookupResultFromUnit(unit, 'fingerprint');
    }

    const aliases = this.repository.listTrackedAliases();
    const filename = typeof query.filename === 'string' ? query.filename.trim() : '';
    if (filename !== '') {
      const alias = this.matchAliasByFilename(aliases, filename);
      if (alias !== null) return this.lookupResultFromAlias(alias, 'filename');
    }

    if (typeof query.artist === 'string' && typeof query.title === 'string') {
      const key = artistTitleKey(query.artist, query.title);
      if (key !== null) {
        const matches = aliases.filter((alias) => aliasArtistTitleKeys(alias).has(key));
        const alias = pickAlias(matches);
        if (alias !== null) return this.lookupResultFromAlias(alias, 'artist-title');
      }
    }

    return emptyLookupResult();
  }

  /**
   * Provider-facing dedupe feed.
   *
   * Only units whose files still exist are included: a `missing` row is a stale
   * memory of a deleted file and must not hide a search result. The original
   * names are always included, even after an admin curated (renamed) the file,
   * which is what lets providers keep hiding already-downloaded songs.
   */
  getOriginalNames(): OriginalNamesResponse {
    const units: OriginalNamesUnit[] = this.repository
      .listTrackedAliases()
      .filter((alias) => alias.status !== 'missing')
      .map((alias) => ({
        trackedMediaId: alias.trackedMediaId,
        mediaKind: alias.mediaKind,
        status: alias.status,
        originalFilename: alias.originalFilename,
        currentFilename: alias.currentFilename,
        originalSidecarFilename: alias.originalSidecarFilename,
        currentSidecarFilename: alias.currentSidecarFilename,
        originalArtist: alias.originalArtist,
        originalTitle: alias.originalTitle,
        currentArtist: alias.currentArtist,
        currentTitle: alias.currentTitle,
        artistTitleKeys: [...aliasArtistTitleKeys(alias)],
        filenameKeys: [...aliasFilenameKeys(alias)],
      }));

    return { generatedAt: nowIso(), units };
  }

  listRenames(limit: number): RenameEventRecord[] {
    return this.repository.listRenameEvents(limit);
  }

  listConflicts(): ReportResult {
    return {
      units: this.repository.listUnitsByStatus('conflict'),
      issues: this.repository.listOpenIssues('conflict'),
    };
  }

  listIncomplete(): ReportResult {
    return {
      units: this.repository.listUnitsByStatus('incomplete'),
      issues: this.repository.listOpenIssues('incomplete'),
    };
  }

  close(): void {
    this.repository.close();
  }

  // -------------------------------------------------------------------------
  // Scan orchestration
  // -------------------------------------------------------------------------

  /** Runs one full scan. Returns `null` when another scan is already running. */
  async runScan(): Promise<ScanRunRecord | null> {
    if (this.scanning) return null;
    this.scanning = true;
    const startedAt = nowIso();
    let scanRunId: number | null = null;

    try {
      scanRunId = this.repository.startScanRun(startedAt);
      const outcome = await this.scanner.scan();
      if (outcome === null || outcome === undefined) {
        throw new Error(NO_SCAN_OUTCOME_MESSAGE);
      }

      const summary = await this.processOutcome(scanRunId, outcome);
      this.repository.finishScanRun(scanRunId, summary);
      this.logger.info('scan finished', { scanRunId, ...summary });
      return { id: scanRunId, startedAt, ...summary };
    } catch (error) {
      const message = describeError(error);
      this.logger.error('scan failed', { error: message });

      if (scanRunId === null) throw error;

      const summary: ScanRunSummary = {
        finishedAt: nowIso(),
        unitsSeen: 0,
        filesSeen: 0,
        newUnits: 0,
        renamesDetected: 0,
        conflicts: 0,
        incompletes: 0,
        error: message,
      };
      try {
        this.repository.finishScanRun(scanRunId, summary);
      } catch (finishError) {
        this.logger.error('failed to finish failed scan run', { error: describeError(finishError) });
      }
      return { id: scanRunId, startedAt, ...summary };
    } finally {
      this.scanning = false;
    }
  }

  private async processOutcome(scanRunId: number, outcome: ScanOutcome): Promise<ScanRunSummary> {
    const now = nowIso();
    const counters: ScanCounters = {
      newUnits: 0,
      renamesDetected: 0,
      conflicts: 0,
      incompletes: 0,
      error: null,
    };
    const seen = new Set<number>();

    // Duplicate content in a single scan means the scan cannot tell which copy
    // is the tracked one: track it as a conflict and never auto-rename.
    const fingerprintCounts = new Map<string, number>();
    for (const unit of outcome.units) {
      fingerprintCounts.set(unit.unitFingerprint, (fingerprintCounts.get(unit.unitFingerprint) ?? 0) + 1);
    }
    const duplicateFingerprints = new Set<string>();
    for (const [fingerprint, count] of fingerprintCounts) {
      if (count > 1) duplicateFingerprints.add(fingerprint);
    }
    counters.conflicts += duplicateFingerprints.size;

    // A unit that keeps its whole fingerprint is the tracked unit, wherever it
    // moved. A unit that matches tracked media only through one of its files is
    // either that unit with a changed file, or different media that happens to
    // share a file: it may inherit the tracked identity only when exactly one
    // tracked unit qualifies and nothing else in this scan claims it.
    const wholeMatches = new Map<ScannedUnit, TrackedUnitRecord>();
    const claimedByWholeMatch = new Set<number>();
    for (const unit of outcome.units) {
      if (duplicateFingerprints.has(unit.unitFingerprint)) continue;
      const existing = this.repository.findUnitByFingerprint(unit.unitFingerprint);
      if (existing === null) continue;
      wholeMatches.set(unit, existing);
      claimedByWholeMatch.add(existing.id);
    }

    const componentMatches = new Map<ScannedUnit, number[]>();
    const componentClaims = new Map<number, number>();
    for (const unit of outcome.units) {
      if (duplicateFingerprints.has(unit.unitFingerprint) || wholeMatches.has(unit)) continue;
      const trackedIds = this.trackedIdsSharingFiles(unit);
      componentMatches.set(unit, trackedIds);
      for (const id of trackedIds) componentClaims.set(id, (componentClaims.get(id) ?? 0) + 1);
    }

    // Tracked files are unique by content, so units of this scan that share a
    // byte-identical file (a copied `.cdg`, say) cannot all be tracked. Apart from
    // a unit that continues tracked media as a whole, they are reported as a
    // conflict instead of being inserted or continued.
    const unitsByFileHash = new Map<string, ScannedUnit[]>();
    for (const unit of outcome.units) {
      for (const { file } of unit.files) {
        const owners = unitsByFileHash.get(file.fingerprint.fileHash);
        if (owners === undefined) unitsByFileHash.set(file.fingerprint.fileHash, [unit]);
        else owners.push(unit);
      }
    }
    const sharedInScan = (unit: ScannedUnit): ScannedUnit[] | null => {
      const peers = new Set<ScannedUnit>();
      let shared = false;
      for (const { file } of unit.files) {
        const owners = unitsByFileHash.get(file.fingerprint.fileHash) ?? [];
        if (owners.length < 2) continue;
        shared = true;
        for (const owner of owners) {
          // Whole matches are tracked media and are named by their id instead.
          if (owner !== unit && !wholeMatches.has(owner)) peers.add(owner);
        }
      }
      return shared ? [...peers] : null;
    };

    const issues: ScannedIssue[] = [...outcome.issues];

    for (const unit of outcome.units) {
      try {
        const whole = wholeMatches.get(unit);
        const sharedWith = componentMatches.get(unit) ?? [];
        const [onlyCandidate] = sharedWith;
        const scanPeers = whole === undefined ? sharedInScan(unit) : null;

        if (duplicateFingerprints.has(unit.unitFingerprint)) {
          this.processDuplicateUnit(unit, this.findExistingUnit(unit), counters, seen, now);
        } else if (whole !== undefined) {
          await this.processExistingUnit(unit, whole, counters, seen, now);
        } else if (scanPeers !== null) {
          const peerPaths = scanPeers.map((peer) => peer.primaryFile.relPath);
          issues.push(sharedContentIssue(unit, sharedWith, peerPaths));
          this.logger.warn('media shares a file with other media; reported as a conflict', {
            relPath: unit.primaryFile.relPath,
            sharedWith: peerPaths,
            trackedMediaIds: sharedWith,
          });
        } else if (onlyCandidate === undefined) {
          await this.insertScannedUnit(unit, counters, seen);
        } else if (
          sharedWith.length === 1 &&
          !claimedByWholeMatch.has(onlyCandidate) &&
          componentClaims.get(onlyCandidate) === 1
        ) {
          const existing = this.repository.getUnit(onlyCandidate);
          if (existing === null) throw new Error(`tracked media row ${onlyCandidate} disappeared during the scan`);
          await this.processExistingUnit(unit, existing, counters, seen, now, { contentChanged: true });
        } else {
          issues.push(sharedContentIssue(unit, sharedWith));
          this.logger.warn('media shares a file with other tracked media; reported as a conflict', {
            relPath: unit.primaryFile.relPath,
            trackedMediaIds: sharedWith,
          });
        }
      } catch (error) {
        const message = describeError(error);
        counters.error ??= message;
        this.logger.error('failed to process scanned media unit', {
          unitFingerprint: unit.unitFingerprint,
          relPath: unit.primaryFile.relPath,
          error: message,
        });
      }
    }

    this.persistScanIssues(scanRunId, issues, counters, seen, now);
    this.markUnseenUnitsMissing(seen, now);

    return {
      finishedAt: nowIso(),
      unitsSeen: outcome.units.length,
      filesSeen: outcome.filesSeen,
      newUnits: counters.newUnits,
      renamesDetected: counters.renamesDetected,
      conflicts: counters.conflicts,
      incompletes: counters.incompletes,
      error: counters.error,
    };
  }

  /**
   * Finds the tracked row for a duplicated scanned unit: fingerprint first, then
   * any file hash. Only used to put that row into conflict, never to rename.
   */
  private findExistingUnit(unit: ScannedUnit): TrackedUnitRecord | null {
    const byFingerprint = this.repository.findUnitByFingerprint(unit.unitFingerprint);
    if (byFingerprint !== null) return byFingerprint;

    for (const { file } of unit.files) {
      const byFileHash = this.repository.findUnitByFileHash(file.fingerprint.fileHash);
      if (byFileHash !== null) return byFileHash;
    }
    return null;
  }

  /** Distinct tracked units that own at least one of this unit's files (by content hash). */
  private trackedIdsSharingFiles(unit: ScannedUnit): number[] {
    const ids = new Set<number>();
    for (const { file } of unit.files) {
      const tracked = this.repository.findUnitByFileHash(file.fingerprint.fileHash);
      if (tracked !== null) ids.add(tracked.id);
    }
    return [...ids];
  }

  /**
   * One fingerprint matched several scanned units in the same pass. Track one
   * conflict row (when nothing is tracked yet) and never auto-rename.
   */
  private processDuplicateUnit(
    unit: ScannedUnit,
    existing: TrackedUnitRecord | null,
    counters: ScanCounters,
    seen: Set<number>,
    now: string,
  ): void {
    if (existing !== null) {
      this.repository.touchUnit(existing.id, now, unit.primaryFile.mtimeSec);
      this.repository.setUnitStatus(existing.id, 'conflict', now);
      seen.add(existing.id);
      this.markQueueStatus(existing, 'conflict');
      this.logger.warn('duplicate content fingerprint in one scan; keeping unit in conflict', {
        trackedMediaId: existing.id,
        unitFingerprint: unit.unitFingerprint,
        relPath: unit.primaryFile.relPath,
      });
      return;
    }

    const id = this.insertNewUnit(unit, 'conflict');
    this.curation.enqueueConflictUnit(
      this.requireUnit(id),
      unit.parsed?.artist ?? null,
      unit.parsed?.title ?? null,
    );
    counters.newUnits += 1;
    seen.add(id);
    this.logger.warn('duplicate content fingerprint in one scan; tracking one conflict unit', {
      trackedMediaId: id,
      unitFingerprint: unit.unitFingerprint,
      relPath: unit.primaryFile.relPath,
    });
  }

  /** New content: insert the tracker row and create its curation queue entry. */
  private async insertScannedUnit(
    unit: ScannedUnit,
    counters: ScanCounters,
    seen: Set<number>,
  ): Promise<void> {
    const id = this.insertNewUnit(unit, 'active');
    counters.newUnits += 1;
    seen.add(id);

    const record = this.requireUnit(id);
    try {
      const item = await this.curation.enqueueNewUnit(
        record,
        unit.parsed?.artist ?? null,
        unit.parsed?.title ?? null,
      );
      this.logger.info('tracked new media unit', {
        trackedMediaId: id,
        mediaKind: unit.mediaKind,
        relPath: unit.primaryFile.relPath,
        curationStatus: item.status,
      });
    } catch (error) {
      counters.error ??= describeError(error);
      this.logger.error('failed to create the curation queue entry for a new unit', {
        trackedMediaId: id,
        relPath: unit.primaryFile.relPath,
        error: describeError(error),
      });
    }
  }

  private async processExistingUnit(
    unit: ScannedUnit,
    existing: TrackedUnitRecord,
    counters: ScanCounters,
    seen: Set<number>,
    now: string,
    options: { contentChanged?: boolean } = {},
  ): Promise<void> {
    seen.add(existing.id);

    if (this.repository.isUnitLocked(existing.id, now)) {
      // An approval is renaming this unit right now. Leave every row alone for
      // this pass; the next scan will see the curated path.
      this.logger.debug('skipping a unit with a live approval lock', {
        trackedMediaId: existing.id,
        relPath: existing.currentRelPath,
      });
      return;
    }

    const sidecarRelPath = unit.sidecarFile?.relPath ?? null;
    const pathChanged =
      existing.currentRelPath !== unit.primaryFile.relPath ||
      existing.currentSidecarRelPath !== sidecarRelPath;

    if (!pathChanged) {
      this.handleUnchangedUnit(unit, existing, now);
    } else {
      this.handleRenamedUnit(unit, existing, counters, now);
    }

    if (options.contentChanged === true) this.reviewAgainAfterContentChange(unit, existing);
  }

  /**
   * A decision applies to the exact files that were reviewed. When a tracked
   * unit continues with a different file, its approval or skip is not carried
   * over: the unit goes back to the queue (approval history is kept).
   */
  private reviewAgainAfterContentChange(unit: ScannedUnit, existing: TrackedUnitRecord): void {
    const item = this.repository.getCurationItemForUnit(existing.id);
    if (item === null) return;
    if (item.status !== 'approved' && item.status !== 'auto_approved' && item.status !== 'skipped') return;

    this.repository.updateCuration(item.queueId, {
      status: 'pending',
      proposedArtist: unit.parsed?.artist ?? item.proposedArtist,
      proposedTitle: unit.parsed?.title ?? item.proposedTitle,
      notes: `the files changed after this item was ${item.status === 'skipped' ? 'skipped' : 'approved'}; review it again`,
    });
    this.logger.warn('tracked media changed after a curation decision; back in the queue', {
      trackedMediaId: existing.id,
      previousStatus: item.status,
      relPath: unit.primaryFile.relPath,
    });
  }

  /** Same primary and sidecar paths: refresh the row and heal status/queue drift. */
  private handleUnchangedUnit(unit: ScannedUnit, existing: TrackedUnitRecord, now: string): void {
    this.repository.touchUnit(existing.id, now, unit.primaryFile.mtimeSec);
    for (const { role, file } of unit.files) {
      this.repository.upsertFile(existing.id, toFileInput(role, file));
    }

    if (
      existing.unitFingerprint !== unit.unitFingerprint ||
      existing.mediaKind !== unit.mediaKind ||
      existing.sizeBytesTotal !== unit.sizeBytesTotal
    ) {
      this.repository.updateUnit(existing.id, {
        unitFingerprint: unit.unitFingerprint,
        mediaKind: unit.mediaKind,
        sizeBytesTotal: unit.sizeBytesTotal,
        lastMtime: unit.primaryFile.mtimeSec,
        lastSeenAt: now,
      });
      this.logger.info('media unit content changed without a path change; refreshed fingerprint', {
        trackedMediaId: existing.id,
        relPath: existing.currentRelPath,
        mediaKind: unit.mediaKind,
      });
    }

    if (existing.status !== 'active') {
      this.repository.setUnitStatus(existing.id, 'active', now);
    }

    this.refreshQueueEntry(existing, unit.parsed);
  }

  /**
   * Keeps the queue entry of a complete, active unit current: a pending item
   * gets the latest parsed proposal, and an item parked as conflict or
   * incomplete goes back to the queue once the scan sees the whole unit again.
   * An admin's approved or skipped decision is never changed here.
   */
  private refreshQueueEntry(existing: TrackedUnitRecord, parsed: ScannedUnit['parsed']): void {
    const item = this.ensureQueueEntry(existing);
    const proposal = {
      proposedArtist: parsed?.artist ?? item.proposedArtist,
      proposedTitle: parsed?.title ?? item.proposedTitle,
    };
    if (item.status === 'pending') {
      this.repository.updateCuration(item.queueId, proposal);
    } else if (item.status === 'conflict' || item.status === 'incomplete') {
      this.repository.updateCuration(item.queueId, { ...proposal, status: 'pending', notes: null });
    }
  }

  /**
   * A path changed: this is an external rename or move. Records one rename
   * event per changed physical file; the curation queue entry is left intact
   * (a curated item stays approved for audit) unless the caller reports that a
   * file changed too.
   */
  private handleRenamedUnit(
    unit: ScannedUnit,
    existing: TrackedUnitRecord,
    counters: ScanCounters,
    now: string,
  ): void {
    const primary = unit.primaryFile;
    const sidecar = unit.sidecarFile;
    const parsed = unit.parsed;

    // Compare the previously tracked physical files with what the scan found
    // (matched by content hash, never by path) so a rename of only one file of
    // a pair is detected too.
    const previousFiles = this.repository.listFilesForUnit(existing.id);
    const currentFiles = unit.files.map(({ role, file }) => toFileInput(role, file));
    const detectedRenames = detectFileRenames(previousFiles, currentFiles);

    for (const file of currentFiles) {
      this.repository.upsertFile(existing.id, file);
    }

    // Only current_* fields move; original_* is never touched by a rename.
    this.repository.updateUnit(existing.id, {
      unitFingerprint: unit.unitFingerprint,
      mediaKind: unit.mediaKind,
      sizeBytesTotal: unit.sizeBytesTotal,
      currentRelPath: primary.relPath,
      currentSidecarRelPath: sidecar?.relPath ?? null,
      currentFilename: primary.filename,
      currentSidecarFilename: sidecar?.filename ?? null,
      currentArtist: parsed?.artist ?? existing.currentArtist,
      currentTitle: parsed?.title ?? existing.currentTitle,
      lastMtime: primary.mtimeSec,
      lastSeenAt: now,
      status: 'active',
    });

    // One event per changed physical file, with its role.
    recordRenameEvents(
      this.repository,
      buildRenameEvents(existing.id, detectedRenames, now, 'scanner'),
      this.logger,
    );
    counters.renamesDetected += detectedRenames.length;

    this.logger.info('external rename detected for tracked media unit', {
      trackedMediaId: existing.id,
      mediaKind: unit.mediaKind,
      oldRelPath: existing.currentRelPath,
      newRelPath: primary.relPath,
      detectedRenames: detectedRenames.map(
        (rename) => `${rename.role}: ${rename.oldRelPath} -> ${rename.newRelPath}`,
      ),
    });

    this.refreshQueueEntry(existing, parsed);
  }

  // -------------------------------------------------------------------------
  // Issue handling / missing units
  // -------------------------------------------------------------------------

  /**
   * Persists incomplete/ambiguous scan issues and flags any already-tracked unit
   * whose file hashes appear in those issues. Never renames anything.
   */
  private persistScanIssues(
    scanRunId: number,
    issues: readonly ScannedIssue[],
    counters: ScanCounters,
    seen: Set<number>,
    now: string,
  ): void {
    const inputs: ScanIssueInput[] = issues.map((issue) => ({
      kind: issue.kind,
      relPaths: issue.files.map(({ file }) => file.relPath),
      detail: issue.detail,
      detectedAt: now,
    }));

    try {
      this.repository.syncScanIssues(scanRunId, inputs, now);
    } catch (error) {
      counters.error ??= describeError(error);
      this.logger.error('failed to persist scan issues', { error: describeError(error) });
    }

    const issueStatusByUnit = new Map<number, ScanIssueKind>();
    for (const issue of issues) {
      if (issue.kind === 'conflict') counters.conflicts += 1;
      else counters.incompletes += 1;

      this.logger.warn(`scan issue detected: ${issue.kind}`, {
        kind: issue.kind,
        dirRelPath: issue.dirRelPath,
        baseName: issue.baseName,
        detail: issue.detail,
        relPaths: issue.files.map(({ file }) => file.relPath),
      });

      for (const { role, file } of issue.files) {
        const tracked = this.repository.findUnitByFileHash(file.fingerprint.fileHash);
        if (tracked === null) continue;

        seen.add(tracked.id);
        this.repository.touchUnit(tracked.id, now, file.mtimeSec);
        const previous = issueStatusByUnit.get(tracked.id);
        if (previous !== 'conflict') {
          issueStatusByUnit.set(tracked.id, issue.kind);
        }
        this.logger.warn('tracked unit matched a scan issue by file hash', {
          trackedMediaId: tracked.id,
          role,
          relPath: file.relPath,
          issueKind: issue.kind,
        });
      }
    }

    for (const [trackedMediaId, kind] of issueStatusByUnit) {
      const status: TrackedStatus = kind === 'conflict' ? 'conflict' : 'incomplete';
      const current = this.repository.getUnit(trackedMediaId);
      if (current !== null && current.status === status) continue;
      this.repository.setUnitStatus(trackedMediaId, status, now);
      if (current !== null) this.markQueueStatus(current, kind);
    }
  }

  /** Tracked units that did not appear in this scan become `missing` (rows kept). */
  private markUnseenUnitsMissing(seen: ReadonlySet<number>, now: string): void {
    for (const tracked of this.repository.listUnits()) {
      if (seen.has(tracked.id)) continue;
      if (tracked.status === 'missing') continue;
      this.repository.setUnitStatus(tracked.id, 'missing', now);
      this.logger.info('tracked unit no longer present on disk; marked missing', {
        trackedMediaId: tracked.id,
        relPath: tracked.currentRelPath,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Tracker writes
  // -------------------------------------------------------------------------

  private insertNewUnit(unit: ScannedUnit, status: TrackedStatus): number {
    const primary = unit.primaryFile;
    const sidecar = unit.sidecarFile;
    const parsed = unit.parsed;

    const input: TrackedUnitInput = {
      unitFingerprint: unit.unitFingerprint,
      mediaKind: unit.mediaKind,
      sizeBytesTotal: unit.sizeBytesTotal,
      currentRelPath: primary.relPath,
      currentFilename: primary.filename,
      currentSidecarRelPath: sidecar?.relPath ?? null,
      currentSidecarFilename: sidecar?.filename ?? null,
      originalArtist: parsed?.artist ?? null,
      originalTitle: parsed?.title ?? null,
      currentArtist: parsed?.artist ?? null,
      currentTitle: parsed?.title ?? null,
      lastMtime: primary.mtimeSec,
      status,
    };

    const files: TrackedFileInput[] = unit.files.map(({ role, file }) => toFileInput(role, file));
    return this.repository.insertUnit(input, files);
  }

  private requireUnit(id: number): TrackedUnitRecord {
    const unit = this.repository.getUnit(id);
    if (unit === null) throw new Error(`tracked media row ${id} disappeared after insertion`);
    return unit;
  }

  private ensureQueueEntry(unit: TrackedUnitRecord): CurationItem {
    return this.curation.ensureQueueEntry(unit);
  }

  /**
   * Keeps the queue's conflict/incomplete badge in sync with the unit status,
   * without overwriting an admin's approved/skipped decision.
   */
  private markQueueStatus(unit: TrackedUnitRecord, status: 'conflict' | 'incomplete'): void {
    const item = this.repository.getCurationItemForUnit(unit.id);
    if (item === null) return;
    if (item.status === 'approved' || item.status === 'auto_approved' || item.status === 'skipped') return;
    if (item.status === status) return;
    this.repository.updateCuration(item.queueId, { status });
  }

  // -------------------------------------------------------------------------
  // Lookup helpers
  // -------------------------------------------------------------------------

  private matchAliasByFilename(
    aliases: readonly TrackedAliasRecord[],
    filename: string,
  ): TrackedAliasRecord | null {
    const { baseName, extension } = splitFilename(filename);

    // A `.cdg` query resolves to its paired audio unit by base name.
    if (extension !== '' && this.config.pairedSidecarExts.includes(extension)) {
      const baseKey = normalizeLookupKey(baseName);
      if (baseKey !== '') {
        const matches = aliases.filter(
          (alias) => alias.mediaKind === 'pair' && aliasBaseNameKeys(alias).has(baseKey),
        );
        const match = pickAlias(matches);
        if (match !== null) return match;
      }
    }

    const queryKeys = filenameLookupKeys(filename);
    if (queryKeys.length === 0) return null;
    const normalizedQueries = new Set(queryKeys);
    const matches = aliases.filter((alias) =>
      [...aliasFilenameKeys(alias)].some((key) => normalizedQueries.has(key)),
    );
    return pickAlias(matches);
  }

  private lookupResultFromUnit(
    unit: TrackedUnitRecord,
    matchedBy: LookupResult['matchedBy'],
  ): LookupResult {
    const curation = this.repository.getCurationItemForUnit(unit.id);
    return {
      tracked: true,
      trackedMediaId: unit.id,
      mediaKind: unit.mediaKind,
      status: unit.status,
      curationStatus: curation?.status ?? null,
      originalFilename: unit.originalFilename,
      currentFilename: unit.currentFilename,
      originalSidecarFilename: unit.originalSidecarFilename,
      currentSidecarFilename: unit.currentSidecarFilename,
      originalArtist: unit.originalArtist,
      originalTitle: unit.originalTitle,
      currentArtist: unit.currentArtist,
      currentTitle: unit.currentTitle,
      matchedBy,
    };
  }

  private lookupResultFromAlias(
    alias: TrackedAliasRecord,
    matchedBy: LookupResult['matchedBy'],
  ): LookupResult {
    const curation = this.repository.getCurationItemForUnit(alias.trackedMediaId);
    return {
      tracked: true,
      trackedMediaId: alias.trackedMediaId,
      mediaKind: alias.mediaKind,
      status: alias.status,
      curationStatus: curation?.status ?? null,
      originalFilename: alias.originalFilename,
      currentFilename: alias.currentFilename,
      originalSidecarFilename: alias.originalSidecarFilename,
      currentSidecarFilename: alias.currentSidecarFilename,
      originalArtist: alias.originalArtist,
      originalTitle: alias.originalTitle,
      currentArtist: alias.currentArtist,
      currentTitle: alias.currentTitle,
      matchedBy,
    };
  }
}
