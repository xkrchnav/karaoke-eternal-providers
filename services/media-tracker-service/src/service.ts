/**
 * Central orchestration for the media tracker service.
 *
 * `TrackerService` is the only module that combines the three halves of the
 * service:
 *
 *   scanner (filesystem, stateless)  ->  tracker repository (SQLite state)
 *                                   ->  Eternal reconciler (Karaoke Eternal DB)
 *
 * The orchestration rules live here so that neither the scanner nor the
 * repository ever has to know about the other. Safety rules implemented in this
 * module:
 *
 * - Renames are matched by content fingerprint, never by mtime or path.
 * - `original_*` tracker fields are never rewritten; only `current_*` moves.
 * - Eternal writes only happen for a complete, unambiguous unit with an
 *   existing link, and only when `dryRun === false` **and**
 *   `eternalWriteEnabled === true`.
 * - Dry-run and write-disabled scans log the planned SQL but never call
 *   `eternal.applyPlan`; rename events stay `appliedToEternal = false`.
 * - Conflicts (duplicate content in one scan, ambiguous Eternal rows, failed
 *   verification, unsafe metadata rewrite) set `status = 'conflict'` and never
 *   auto-write.
 * - Rows are never deleted: files that disappeared become `status = 'missing'`.
 */

import {
  artistTitleKey,
  filenameLookupKeys,
  normalizeLookupKey,
  splitFilename,
} from './normalize.js';
import { buildRenameEvents, detectFileRenames, recordRenameEvents } from './events/renameEvents.js';
import type { Logger } from './logger.js';
import type {
  Config,
  EternalChangePlan,
  EternalLink,
  EternalMediaRecord,
  EternalReconciler,
  EternalRenameInput,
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

/** Dependencies injected by the composition root (`src/index.ts`). */
export interface TrackerServiceDependencies {
  config: Config;
  repository: TrackerRepository;
  scanner: MediaScanner;
  eternal: EternalReconciler;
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
  originalFilename: null,
  currentFilename: null,
  originalSidecarFilename: null,
  currentSidecarFilename: null,
  originalArtist: null,
  originalTitle: null,
  currentArtist: null,
  currentTitle: null,
  eternalSongId: null,
  eternalMediaId: null,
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
    currentAbsPath: file.absPath,
    currentFilename: file.filename,
    lastMtime: file.mtimeSec,
  };
}

/** Role of the physical file that Karaoke Eternal stores as `media.relPath`. */
function primaryRoleOf(mediaKind: MediaKind): FileRole {
  return mediaKind === 'pair' ? 'audio' : 'single';
}

function emptyLookupResult(): LookupResult {
  return { ...EMPTY_LOOKUP, matchedBy: null };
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
 * Picks the most useful alias out of a match set: a unit that is known to be
 * tracked (`active`/`unlinked`/...) wins over a `missing` one, so providers do
 * not unhide a song just because an identical old copy once vanished.
 */
function pickAlias(candidates: readonly TrackedAliasRecord[]): TrackedAliasRecord | null {
  const preferred = candidates.find((candidate) => candidate.status !== 'missing') ?? candidates[0];
  return preferred ?? null;
}

/**
 * Scanner + tracker + Eternal orchestrator. Implements the whole
 * `MediaTrackerService` facade consumed by `src/api/**`.
 */
export class TrackerService implements MediaTrackerService {
  private readonly config: Config;
  private readonly repository: TrackerRepository;
  private readonly scanner: MediaScanner;
  private readonly eternal: EternalReconciler;
  private readonly logger: Logger;
  private scanning = false;

  constructor(dependencies: TrackerServiceDependencies) {
    this.config = dependencies.config;
    this.repository = dependencies.repository;
    this.scanner = dependencies.scanner;
    this.eternal = dependencies.eternal;
    this.logger = dependencies.logger;
  }

  // -------------------------------------------------------------------------
  // HTTP-facing facade
  // -------------------------------------------------------------------------

  getStatus(): ServiceStatus {
    return {
      ready: true,
      scanning: this.scanning,
      dryRun: this.config.dryRun,
      eternalWriteEnabled: this.config.eternalWriteEnabled,
      eternalDbAvailable: this.eternal.available,
      mediaRoot: this.config.mediaRoot,
      trackerDbPath: this.config.trackerDbPath,
      lastScan: this.repository.getLastScanRun(),
      trackedUnits: this.repository.countUnits(),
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

  getOriginalNames(): OriginalNamesResponse {
    const units: OriginalNamesUnit[] = this.repository.listTrackedAliases().map((alias) => ({
      trackedMediaId: alias.trackedMediaId,
      mediaKind: alias.mediaKind,
      status: alias.status,
      originalFilename: alias.originalFilename,
      currentFilename: alias.currentFilename,
      originalSidecarFilename: alias.originalSidecarFilename,
      currentSidecarFilename: alias.currentSidecarFilename,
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
    // Eternal reconciler lifetime is owned by the composition root.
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
    // is the tracked one: track it as a conflict and never auto-write.
    const fingerprintCounts = new Map<string, number>();
    for (const unit of outcome.units) {
      fingerprintCounts.set(unit.unitFingerprint, (fingerprintCounts.get(unit.unitFingerprint) ?? 0) + 1);
    }
    const duplicateFingerprints = new Set<string>();
    for (const [fingerprint, count] of fingerprintCounts) {
      if (count > 1) duplicateFingerprints.add(fingerprint);
    }
    counters.conflicts += duplicateFingerprints.size;

    for (const unit of outcome.units) {
      try {
        const existing = this.findExistingUnit(unit);
        if (duplicateFingerprints.has(unit.unitFingerprint)) {
          this.processDuplicateUnit(unit, existing, counters, seen, now);
        } else if (existing === null) {
          this.insertScannedUnit(unit, counters, seen);
        } else {
          await this.processExistingUnit(unit, existing, counters, seen, now);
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

    this.persistScanIssues(scanRunId, outcome.issues, counters, seen, now);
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

  /** Finds the tracked row for a scanned unit: fingerprint first, then any file hash. */
  private findExistingUnit(unit: ScannedUnit): TrackedUnitRecord | null {
    const byFingerprint = this.repository.findUnitByFingerprint(unit.unitFingerprint);
    if (byFingerprint !== null) return byFingerprint;

    for (const { file } of unit.files) {
      const byFileHash = this.repository.findUnitByFileHash(file.fingerprint.fileHash);
      if (byFileHash !== null) return byFileHash;
    }
    return null;
  }

  /**
   * One fingerprint matched several scanned units in the same pass. Track one
   * conflict row (when nothing is tracked yet) and never touch Eternal.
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
      this.logger.warn('duplicate content fingerprint in one scan; keeping unit in conflict', {
        trackedMediaId: existing.id,
        unitFingerprint: unit.unitFingerprint,
        relPath: unit.primaryFile.relPath,
      });
      return;
    }

    const id = this.insertNewUnit(unit, null, 'conflict');
    counters.newUnits += 1;
    seen.add(id);
    this.logger.warn('duplicate content fingerprint in one scan; tracking one conflict unit', {
      trackedMediaId: id,
      unitFingerprint: unit.unitFingerprint,
      relPath: unit.primaryFile.relPath,
    });
  }

  /** New content: insert the tracker row and try to link it to Eternal by path. */
  private insertScannedUnit(unit: ScannedUnit, counters: ScanCounters, seen: Set<number>): void {
    let link: EternalLink | null = null;
    let status: TrackedStatus = 'unlinked';

    if (this.eternal.available) {
      const matches = this.eternal.findMediaByRelPath(unit.primaryFile.relPath);
      if (matches.length === 1) {
        const media = matches[0];
        if (media !== undefined) {
          link = { pathId: media.pathId, mediaId: media.mediaId, songId: media.songId };
          status = 'active';
        }
      } else if (matches.length > 1) {
        this.logger.warn('multiple Eternal media rows match a new unit relPath; leaving it unlinked', {
          relPath: unit.primaryFile.relPath,
          matches: matches.length,
        });
      } else {
        this.logger.debug('new unit has no Eternal media row yet; leaving it unlinked', {
          relPath: unit.primaryFile.relPath,
        });
      }
    } else {
      this.logger.debug('Eternal DB unavailable; leaving new unit unlinked', {
        relPath: unit.primaryFile.relPath,
      });
    }

    const id = this.insertNewUnit(unit, link, status);
    counters.newUnits += 1;
    seen.add(id);
    this.logger.info('tracked new media unit', {
      trackedMediaId: id,
      mediaKind: unit.mediaKind,
      relPath: unit.primaryFile.relPath,
      status,
      linked: link !== null,
    });
  }

  private async processExistingUnit(
    unit: ScannedUnit,
    existing: TrackedUnitRecord,
    counters: ScanCounters,
    seen: Set<number>,
    now: string,
  ): Promise<void> {
    seen.add(existing.id);

    const sidecarRelPath = unit.sidecarFile?.relPath ?? null;
    const pathChanged =
      existing.currentRelPath !== unit.primaryFile.relPath ||
      existing.currentSidecarRelPath !== sidecarRelPath;

    if (!pathChanged) {
      await this.handleUnchangedUnit(unit, existing, counters, now);
      return;
    }
    await this.handleRenamedUnit(unit, existing, counters, now);
  }

  /**
   * Same primary and sidecar paths: refresh the row and re-link if needed.
   *
   * This is also where renames detected while Eternal writes were disabled are
   * replayed: the tracker already points at the new path, so only the pending
   * rename events reveal that the Eternal row has not moved yet.
   */
  private async handleUnchangedUnit(
    unit: ScannedUnit,
    existing: TrackedUnitRecord,
    counters: ScanCounters,
    now: string,
  ): Promise<void> {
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

    const desiredStatus =
      existing.eternalMediaId !== null
        ? 'active'
        : this.tryLinkUnit(existing.id, unit.primaryFile.relPath, now);

    if (existing.status !== desiredStatus) {
      this.repository.setUnitStatus(existing.id, desiredStatus, now);
    }

    if (existing.eternalMediaId === null) return;

    const pending = this.pendingRenameEvents(existing.id);
    if (pending.length === 0) return;

    if (!this.eternal.available || this.config.dryRun || !this.config.eternalWriteEnabled) {
      this.logger.debug('pending Eternal rename events are waiting for writes to be enabled', {
        trackedMediaId: existing.id,
        pendingEvents: pending.length,
        reason: !this.eternal.available
          ? 'eternal-db-unavailable'
          : this.config.dryRun
            ? 'dry-run'
            : 'eternal-write-disabled',
      });
      return;
    }

    await this.replayPendingRename(unit, existing, pending, counters);
  }

  /** Rename events still waiting for an Eternal write (oldest first). */
  private pendingRenameEvents(trackedMediaId: number): RenameEventRecord[] {
    return this.repository
      .listRenameEventsForUnit(trackedMediaId)
      .filter((event) => !event.appliedToEternal && event.error === null);
  }

  /**
   * Replays a rename that was recorded while Eternal writes were disabled.
   *
   * The tracker is already at the current paths; the linked Eternal row still
   * sits at the oldest pending primary event's `oldRelPath` (dry-run renames may
   * have chained, so the current path is the *newest* pending event's target).
   * One transaction moves the Eternal row straight to the current path.
   */
  private async replayPendingRename(
    unit: ScannedUnit,
    existing: TrackedUnitRecord,
    pending: readonly RenameEventRecord[],
    counters: ScanCounters,
  ): Promise<void> {
    const primaryRole = primaryRoleOf(unit.mediaKind);
    const pendingPrimary = pending.filter((event) => event.role === primaryRole);
    const pendingSidecar = pending.filter((event) => event.role === 'sidecar');

    // A sidecar move is never stored in Eternal (the sidecar path is derived
    // from the audio path by extension swap), so those events are complete
    // without a write.
    this.setRenameEventsApplied(
      pendingSidecar.map((event) => event.id),
      true,
      null,
    );
    if (pendingPrimary.length === 0) {
      if (pendingSidecar.length > 0) {
        this.logger.info('pending sidecar rename events marked applied; no Eternal write required', {
          trackedMediaId: existing.id,
          events: pendingSidecar.length,
        });
      }
      return;
    }

    const oldestPrimary = pendingPrimary[0];
    const newestPrimary = pendingPrimary[pendingPrimary.length - 1];
    if (oldestPrimary === undefined || newestPrimary === undefined) return;

    // The last pending primary event must target the tracked current path;
    // otherwise tracker and rename events disagree and the replay is unsafe.
    if (newestPrimary.newRelPath !== existing.currentRelPath) {
      const reason = 'pending rename events do not match the tracked current path';
      this.setRenameEventsApplied(
        pendingPrimary.map((event) => event.id),
        false,
        reason,
      );
      counters.conflicts += 1;
      this.logger.warn('pending Eternal rename cannot be replayed', {
        trackedMediaId: existing.id,
        currentRelPath: existing.currentRelPath,
        pendingNewRelPath: newestPrimary.newRelPath,
        reason,
      });
      return;
    }

    // The Eternal row is still where the oldest pending event started.
    const lookupRelPath = oldestPrimary.oldRelPath;
    const matches = this.eternal.findMediaByRelPath(lookupRelPath);
    const media: EternalMediaRecord | undefined = matches.length === 1 ? matches[0] : undefined;

    let conflictReason: string | null = null;
    if (matches.length === 0) {
      conflictReason = 'pending rename replay: Eternal media row was not found at the pending old path';
    } else if (matches.length > 1) {
      conflictReason = 'pending rename replay: multiple Eternal media rows share the pending old path';
    } else if (
      media !== undefined &&
      existing.eternalMediaId !== null &&
      media.mediaId !== existing.eternalMediaId
    ) {
      conflictReason = 'pending rename replay: Eternal media row no longer matches the tracked media id';
    }

    if (conflictReason !== null || media === undefined) {
      const reason = conflictReason ?? 'pending rename replay: Eternal media row is ambiguous';
      this.setRenameEventsApplied(
        pendingPrimary.map((event) => event.id),
        false,
        reason,
      );
      counters.conflicts += 1;
      this.logger.warn('pending Eternal rename replay is unsafe; not applying', {
        trackedMediaId: existing.id,
        mediaId: existing.eternalMediaId,
        lookupRelPath,
        reason,
      });
      return;
    }

    const renameInput: EternalRenameInput = {
      newRelPath: existing.currentRelPath,
      mtimeSec: unit.primaryFile.mtimeSec,
      requiredDiskPaths: unit.files.map(({ file }) => file.absPath),
    };
    const parsed = unit.parsed;

    let plan: EternalChangePlan;
    if (
      parsed !== null &&
      (parsed.artistNorm !== media.artistNameNorm || parsed.titleNorm !== media.songTitleNorm)
    ) {
      const planResult = this.eternal.planMetadataRename(media, { ...renameInput, parsed });
      if (planResult.conflict) {
        counters.conflicts += 1;
        this.setRenameEventsApplied(
          pendingPrimary.map((event) => event.id),
          false,
          planResult.reason,
        );
        this.logger.warn('pending Eternal metadata rewrite is unsafe; not applying', {
          trackedMediaId: existing.id,
          oldRelPath: lookupRelPath,
          newRelPath: existing.currentRelPath,
          reason: planResult.reason,
          suggestedSql: planResult.suggestedSql,
          warnings: planResult.warnings,
        });
        if (planResult.suggestedSql !== null) {
          this.logger.info('suggested SQL for manual review', {
            trackedMediaId: existing.id,
            sql: planResult.suggestedSql,
          });
        }
        return;
      }
      plan = planResult.plan;
    } else {
      plan = this.eternal.planPathRename(media, renameInput);
    }

    for (const warning of plan.warnings) {
      this.logger.warn('pending Eternal rename plan warning', { trackedMediaId: existing.id, warning });
    }

    const applyResult = await this.eternal.applyPlan(plan);
    if (!applyResult.applied || applyResult.error !== null) {
      const error =
        applyResult.error ??
        (applyResult.conflict
          ? 'Eternal state changed before the pending rename could be replayed'
          : 'Eternal pending rename replay was not applied');
      counters.conflicts += 1;
      this.setRenameEventsApplied(
        pendingPrimary.map((event) => event.id),
        false,
        error,
      );
      this.logger.error('pending Eternal rename replay failed', {
        trackedMediaId: existing.id,
        mediaId: plan.mediaId,
        songId: plan.songId,
        planKind: plan.kind,
        conflict: applyResult.conflict,
        error,
      });
      return;
    }

    this.setRenameEventsApplied(
      pending.map((event) => event.id),
      true,
      null,
    );
    this.logger.info('pending Eternal rename replayed', {
      trackedMediaId: existing.id,
      planKind: plan.kind,
      mediaId: plan.mediaId,
      songId: plan.songId,
      oldRelPath: plan.oldRelPath,
      newRelPath: plan.newRelPath,
      statementsApplied: applyResult.statementsApplied,
      pendingEvents: pending.length,
    });
  }

  /**
   * A path changed but the unit fingerprint did not: this is a rename or move.
   * Records one rename event per changed physical file, then reconciles with
   * Eternal when possible.
   */
  private async handleRenamedUnit(
    unit: ScannedUnit,
    existing: TrackedUnitRecord,
    counters: ScanCounters,
    now: string,
  ): Promise<void> {
    const primary = unit.primaryFile;
    const sidecar = unit.sidecarFile;
    const parsed = unit.parsed;
    const oldPrimaryRelPath = existing.currentRelPath;
    const oldSidecarRelPath = existing.currentSidecarRelPath;
    const primaryChanged = oldPrimaryRelPath !== primary.relPath;
    const sidecarChanged = oldSidecarRelPath !== (sidecar?.relPath ?? null);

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
      currentAbsPath: primary.absPath,
      currentSidecarRelPath: sidecar?.relPath ?? null,
      currentSidecarAbsPath: sidecar?.absPath ?? null,
      currentFilename: primary.filename,
      currentSidecarFilename: sidecar?.filename ?? null,
      currentArtist: parsed?.artist ?? null,
      currentTitle: parsed?.title ?? null,
      lastMtime: primary.mtimeSec,
      lastSeenAt: now,
    });

    // One event per changed physical file, with its role.
    const eventIds = recordRenameEvents(
      this.repository,
      buildRenameEvents(existing.id, detectedRenames, now),
      this.logger,
    );
    counters.renamesDetected += detectedRenames.length;

    this.logger.info('rename detected for tracked media unit', {
      trackedMediaId: existing.id,
      mediaKind: unit.mediaKind,
      oldRelPath: oldPrimaryRelPath,
      newRelPath: primary.relPath,
      sidecarChanged,
      detectedRenames: detectedRenames.map((rename) => `${rename.role}: ${rename.oldRelPath} -> ${rename.newRelPath}`),
      renameEvents: eventIds.length,
    });

    let status: TrackedStatus;
    if (existing.eternalMediaId === null) {
      // No linked Eternal row yet: refresh the tracker and try to link by the
      // new primary path. If the new path already exists in Eternal, the
      // rename needs no write at all.
      status = this.tryLinkUnit(existing.id, primary.relPath, now);
      if (status === 'active' || !primaryChanged) {
        this.setRenameEventsApplied(eventIds, true, null);
      }
    } else if (!primaryChanged) {
      // Pair sidecar-only move: Eternal stores the audio path only and derives
      // the sidecar by extension swap, so no Eternal write is required.
      this.setRenameEventsApplied(eventIds, true, null);
      status = 'active';
      this.logger.info('sidecar-only rename recorded; no Eternal write required', {
        trackedMediaId: existing.id,
        oldRelPath: oldSidecarRelPath,
        newRelPath: sidecar?.relPath ?? null,
      });
    } else {
      // Chained rename while earlier renames are still pending (recorded while
      // Eternal writes were disabled): the Eternal row still sits at the oldest
      // pending event's old path, so look there and settle every pending event
      // together with the new ones once the jump to the current path applies.
      const pending = this.pendingRenameEvents(existing.id);
      const pendingPrimary = pending.filter((event) => event.role === primaryRoleOf(unit.mediaKind));
      const oldestPending = pendingPrimary[0];
      const lookupRelPath = oldestPending?.oldRelPath ?? oldPrimaryRelPath;
      const eventIdsToSettle = [...pending.map((event) => event.id), ...eventIds];
      status = await this.reconcileEternalRename(existing, unit, lookupRelPath, eventIdsToSettle, counters);
    }

    this.repository.setUnitStatus(existing.id, status, now);
  }

  /**
   * Plans and (when writes are enabled) applies the Eternal change for a
   * content-identical primary-file rename. Returns the status to persist.
   */
  private async reconcileEternalRename(
    existing: TrackedUnitRecord,
    unit: ScannedUnit,
    oldRelPath: string,
    eventIds: readonly number[],
    counters: ScanCounters,
  ): Promise<TrackedStatus> {
    const primary = unit.primaryFile;
    const parsed = unit.parsed;
    const requiredDiskPaths = unit.files.map(({ file }) => file.absPath);

    if (!this.eternal.available) {
      this.logger.warn('Eternal DB unavailable; rename recorded but not applied to Eternal', {
        trackedMediaId: existing.id,
        oldRelPath,
        newRelPath: primary.relPath,
      });
      return 'active';
    }

    // Locate the linked media row at its *old* path and verify the link is
    // still what the tracker thinks it is.
    const matches = this.eternal.findMediaByRelPath(oldRelPath);
    const media: EternalMediaRecord | undefined = matches.length === 1 ? matches[0] : undefined;

    let conflictReason: string | null = null;
    if (matches.length === 0) {
      conflictReason = 'linked Eternal media row was not found at the previous path';
    } else if (matches.length > 1) {
      conflictReason = 'multiple Eternal media rows share the previous path';
    } else if (
      media !== undefined &&
      existing.eternalMediaId !== null &&
      media.mediaId !== existing.eternalMediaId
    ) {
      conflictReason = 'linked Eternal media row no longer matches the tracked media id';
    }

    if (conflictReason !== null || media === undefined) {
      const reason = conflictReason ?? 'linked Eternal media row is ambiguous';
      this.failRename(existing, oldRelPath, eventIds, reason, counters);
      return 'conflict';
    }

    const renameInput: EternalRenameInput = {
      newRelPath: primary.relPath,
      mtimeSec: primary.mtimeSec,
      requiredDiskPaths,
    };

    let plan: EternalChangePlan;
    if (
      parsed !== null &&
      (parsed.artistNorm !== media.artistNameNorm || parsed.titleNorm !== media.songTitleNorm)
    ) {
      // Filename cleanup also changed parsed artist/title: only a metadata
      // rewrite can keep the existing songId, and it may be refused.
      const planResult = this.eternal.planMetadataRename(media, { ...renameInput, parsed });
      if (planResult.conflict) {
        counters.conflicts += 1;
        this.setRenameEventsApplied(eventIds, false, planResult.reason);
        this.logger.warn('Eternal metadata rewrite is unsafe; not auto-writing', {
          trackedMediaId: existing.id,
          oldRelPath,
          newRelPath: primary.relPath,
          reason: planResult.reason,
          suggestedSql: planResult.suggestedSql,
          warnings: planResult.warnings,
        });
        if (planResult.suggestedSql !== null) {
          this.logger.info('suggested SQL for manual review', {
            trackedMediaId: existing.id,
            sql: planResult.suggestedSql,
          });
        }
        return 'conflict';
      }
      plan = planResult.plan;
    } else {
      plan = this.eternal.planPathRename(media, renameInput);
    }

    for (const warning of plan.warnings) {
      this.logger.warn('Eternal rename plan warning', { trackedMediaId: existing.id, warning });
    }

    if (this.config.dryRun || !this.config.eternalWriteEnabled) {
      this.logDryRunPlan(existing.id, plan);
      return 'active';
    }

    const applyResult = await this.eternal.applyPlan(plan);
    if (!applyResult.applied || applyResult.error !== null) {
      const error =
        applyResult.error ??
        (applyResult.conflict
          ? 'Eternal state changed before the rename could be applied'
          : 'Eternal rename was not applied');
      counters.conflicts += 1;
      this.setRenameEventsApplied(eventIds, false, error);
      this.logger.error('Eternal rename failed; marking tracked unit conflict', {
        trackedMediaId: existing.id,
        mediaId: plan.mediaId,
        songId: plan.songId,
        planKind: plan.kind,
        conflict: applyResult.conflict,
        error,
      });
      return 'conflict';
    }

    this.setRenameEventsApplied(eventIds, true, null);
    this.logger.info('Eternal rename applied', {
      trackedMediaId: existing.id,
      planKind: plan.kind,
      mediaId: plan.mediaId,
      songId: plan.songId,
      oldRelPath: plan.oldRelPath,
      newRelPath: plan.newRelPath,
      statementsApplied: applyResult.statementsApplied,
    });
    return 'active';
  }

  private failRename(
    existing: TrackedUnitRecord,
    oldRelPath: string,
    eventIds: readonly number[],
    error: string,
    counters: ScanCounters,
  ): void {
    counters.conflicts += 1;
    this.setRenameEventsApplied(eventIds, false, error);
    this.logger.warn('Eternal rename is unsafe; not auto-writing', {
      trackedMediaId: existing.id,
      oldRelPath,
      error,
    });
  }

  private setRenameEventsApplied(
    eventIds: readonly number[],
    applied: boolean,
    error: string | null,
  ): void {
    for (const id of eventIds) {
      this.repository.updateRenameEventApplied(id, applied, error);
    }
  }

  /** Logs the exact SQL a dry-run/write-disabled scan would have executed. */
  private logDryRunPlan(trackedMediaId: number, plan: EternalChangePlan): void {
    const reason = this.config.dryRun ? 'dry-run' : 'eternal-write-disabled';
    this.logger.info('Eternal change plan not applied', {
      trackedMediaId,
      reason,
      planKind: plan.kind,
      mediaId: plan.mediaId,
      songId: plan.songId,
      oldRelPath: plan.oldRelPath,
      newRelPath: plan.newRelPath,
      mtimeSec: plan.mtimeSec,
      requiredDiskPaths: plan.requiredDiskPaths,
      statementCount: plan.statements.length,
    });
    for (const statement of plan.statements) {
      this.logger.info(`planned Eternal SQL (not applied): ${statement.description}`, {
        trackedMediaId,
        reason,
        sql: statement.sql,
        params: statement.params,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Issue handling / missing units
  // -------------------------------------------------------------------------

  /**
   * Persists incomplete/ambiguous scan issues and flags any already-tracked
   * unit whose file hashes appear in those issues. Never writes to Eternal.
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
      const message = describeError(error);
      counters.error ??= message;
      this.logger.error('failed to persist scan issues', { error: message });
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
    }
  }

  /** Tracked units that did not appear in this scan become `missing` (rows kept). */
  private markUnseenUnitsMissing(seen: ReadonlySet<number>, now: string): void {
    for (const tracked of this.repository.listAllUnits()) {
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

  private insertNewUnit(unit: ScannedUnit, link: EternalLink | null, status: TrackedStatus): number {
    const primary = unit.primaryFile;
    const sidecar = unit.sidecarFile;
    const parsed = unit.parsed;

    const input: TrackedUnitInput = {
      unitFingerprint: unit.unitFingerprint,
      mediaKind: unit.mediaKind,
      sizeBytesTotal: unit.sizeBytesTotal,
      currentRelPath: primary.relPath,
      currentAbsPath: primary.absPath,
      currentSidecarRelPath: sidecar?.relPath ?? null,
      currentSidecarAbsPath: sidecar?.absPath ?? null,
      originalFilename: primary.filename,
      currentFilename: primary.filename,
      originalSidecarFilename: sidecar?.filename ?? null,
      currentSidecarFilename: sidecar?.filename ?? null,
      originalArtist: parsed?.artist ?? null,
      originalTitle: parsed?.title ?? null,
      currentArtist: parsed?.artist ?? null,
      currentTitle: parsed?.title ?? null,
      eternalPathId: link?.pathId ?? null,
      eternalMediaId: link?.mediaId ?? null,
      eternalSongId: link?.songId ?? null,
      lastMtime: primary.mtimeSec,
      status,
    };

    const files: TrackedFileInput[] = unit.files.map(({ role, file }) => toFileInput(role, file));
    return this.repository.insertUnit(input, files);
  }

  /**
   * Links an unlinked tracked unit to an Eternal media row by its primary
   * relPath. Exactly one match links; zero or several stay unlinked.
   */
  private tryLinkUnit(trackedMediaId: number, relPath: string, now: string): TrackedStatus {
    if (!this.eternal.available) {
      this.logger.debug('Eternal DB unavailable; unit stays unlinked', { trackedMediaId, relPath });
      return 'unlinked';
    }

    const matches = this.eternal.findMediaByRelPath(relPath);
    if (matches.length === 1) {
      const media = matches[0];
      if (media !== undefined) {
        this.repository.setUnitEternalLink(
          trackedMediaId,
          { pathId: media.pathId, mediaId: media.mediaId, songId: media.songId },
          now,
        );
        this.logger.info('linked tracked unit to Eternal media row', {
          trackedMediaId,
          relPath,
          mediaId: media.mediaId,
          songId: media.songId,
        });
        return 'active';
      }
    }

    if (matches.length > 1) {
      this.logger.warn('multiple Eternal media rows match unit relPath; leaving it unlinked', {
        trackedMediaId,
        relPath,
        matches: matches.length,
      });
    } else {
      this.logger.debug('no Eternal media row found for unit relPath; unit stays unlinked', {
        trackedMediaId,
        relPath,
      });
    }
    return 'unlinked';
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
    return {
      tracked: true,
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
      eternalSongId: unit.eternalSongId,
      eternalMediaId: unit.eternalMediaId,
      matchedBy,
    };
  }

  private lookupResultFromAlias(
    alias: TrackedAliasRecord,
    matchedBy: LookupResult['matchedBy'],
  ): LookupResult {
    const unit = this.repository.getUnit(alias.trackedMediaId);
    return {
      tracked: true,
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
      eternalSongId: unit?.eternalSongId ?? null,
      eternalMediaId: unit?.eternalMediaId ?? null,
      matchedBy,
    };
  }
}
