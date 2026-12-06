/**
 * Admin curation workflow.
 *
 * Responsibilities:
 * - create the review queue entry for a newly scanned unit (and auto-approve it
 *   when the artist is already known),
 * - validate and perform approvals: filename sanitization, collision checks,
 *   on-disk verification, advisory locking, atomic-ish rename with rollback,
 *   and the tracker database update + audit trail,
 * - skip/unskip/reopen, the approved list, the issues list and known artists.
 *
 * The tracker never touches Karaoke Eternal's database: Karaoke Eternal picks
 * renamed files up through its own normal library scan.
 */

import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { AppError, conflict, isMissingFileError, notFound } from '../errors.js';
import type { Logger } from '../logger.js';
import { normalizeLookupKey } from '../normalize.js';
import { absolutePathFromRelative } from '../scanner/pathUtils.js';
import type {
  AppliedRename,
  ApproveResult,
  ArtistSuggestion,
  Config,
  CurationDecision,
  CurationItem,
  CurationListQuery,
  CurationPage,
  CurationStatus,
  CurationUpdate,
  IssuesResponse,
  KnownArtistRecord,
  TrackedStatus,
  TrackedUnitRecord,
  TrackerRepository,
} from '../types.js';
import { FilenameError, planCuratedRenames } from './filename.js';
import type { CuratedRenamePlan } from './filename.js';
import { executeRenames } from './renameExecutor.js';
import type { PerformedRename, RenameFileSystem } from './renameExecutor.js';

/**
 * Filesystem surface used by the curation service. `fs.promises` satisfies it;
 * tests can wrap it to fail renames or to fake `lstat`.
 */
export interface CurationFileSystem extends RenameFileSystem {
  lstat(filePath: string): Promise<{ isFile(): boolean; size: number }>;
}

export interface CurationServiceDependencies {
  config: Config;
  repository: TrackerRepository;
  logger: Logger;
  fileSystem?: CurationFileSystem;
  now?: () => Date;
}

/** Lock time-to-live; an approval never takes longer than this in practice. */
export const APPROVAL_LOCK_TTL_MS = 60_000;

/** Statuses shown in the admin queue. */
const QUEUE_STATUSES: readonly CurationStatus[] = ['pending'];
/** Statuses shown in the approved tab. */
const APPROVED_STATUSES: readonly CurationStatus[] = ['approved', 'auto_approved'];
/** Statuses that need attention in the issues tab. */
const ISSUE_STATUSES: readonly CurationStatus[] = ['conflict', 'incomplete'];

function describeError(error: unknown): string {  return error instanceof Error ? error.message : String(error);
}

export class CurationService {
  readonly #config: Config;
  readonly #repository: TrackerRepository;
  readonly #logger: Logger;
  readonly #fileSystem: CurationFileSystem;
  readonly #now: () => Date;

  constructor(dependencies: CurationServiceDependencies) {
    this.#config = dependencies.config;
    this.#repository = dependencies.repository;
    this.#logger = dependencies.logger;
    this.#fileSystem = dependencies.fileSystem ?? fs;
    this.#now = dependencies.now ?? (() => new Date());
  }

  // -------------------------------------------------------------------------
  // Queue creation / auto-approval
  // -------------------------------------------------------------------------

  /**
   * Creates the review queue entry for a newly tracked unit.
   *
   * When `AUTO_APPROVE_KNOWN_ARTISTS=true` and the parsed artist is a known,
   * non-blocklisted artist, the unit is queued as `auto_approved` and the normal
   * approval flow runs immediately with the stored display casing. A failing
   * auto-approval falls back to `pending` with the reason in `notes`; it never
   * hides the item from the admin.
   */
  async enqueueNewUnit(
    unit: TrackedUnitRecord,
    proposedArtist: string | null,
    proposedTitle: string | null,
  ): Promise<CurationItem> {
    let status: CurationStatus = 'pending';
    let autoApprovalReason: string | null = null;
    let knownDisplayArtist: string | null = null;

    if (this.#config.autoApproveKnownArtists && proposedArtist !== null && proposedTitle !== null) {
      const artistKey = normalizeLookupKey(proposedArtist);
      const known = artistKey === '' ? null : this.#repository.findKnownArtistByKey(artistKey);

      if (known !== null && this.#config.autoApproveBlocklist.includes(artistKey)) {
        autoApprovalReason = `artist "${known.displayArtist}" is on the auto-approval blocklist`;
      } else if (known !== null) {
        status = 'auto_approved';
        knownDisplayArtist = known.displayArtist;
        autoApprovalReason = `known artist "${known.displayArtist}"`;
      }
    }

    const queueId = this.#repository.insertCuration({
      trackedMediaId: unit.id,
      status,
      proposedArtist,
      proposedTitle,
      autoApprovalReason,
      notes: null,
      reviewedBy: null,
      reviewedAt: null,
    });

    if (status === 'auto_approved' && knownDisplayArtist !== null && proposedTitle !== null) {
      try {
        const result = await this.#approveInternal(
          queueId,
          { artist: knownDisplayArtist, title: proposedTitle },
          'auto',
          'auto_approved',
        );
        return result.item;
      } catch (error) {
        const message = describeError(error);
        this.#logger.warn('auto-approval failed; leaving the unit pending', {
          trackedMediaId: unit.id,
          queueId,
          error: message,
        });
        this.#repository.updateCuration(queueId, {
          status: 'pending',
          notes: `auto-approval failed: ${message}`,
        });
      }
    }

    const item = this.#repository.getCurationItem(queueId);
    if (item === null) throw new Error(`curation queue row ${queueId} disappeared after insertion`);
    return item;
  }

  /**
   * Ensures a unit that predates the queue (or lost its row) still gets a queue
   * entry. Called by the scanner for existing units.
   */
  ensureQueueEntry(unit: TrackedUnitRecord): CurationItem {
    const existing = this.#repository.getCurationItemForUnit(unit.id);
    if (existing !== null) return existing;

    const queueId = this.#repository.insertCuration({
      trackedMediaId: unit.id,
      status: 'pending',
      proposedArtist: unit.currentArtist,
      proposedTitle: unit.currentTitle,
      autoApprovalReason: null,
      notes: null,
      reviewedBy: null,
      reviewedAt: null,
    });
    const item = this.#repository.getCurationItem(queueId);
    if (item === null) throw new Error(`curation queue row ${queueId} disappeared after insertion`);
    return item;
  }

  /**
   * Queue entry for a unit the scanner already knows is ambiguous (duplicate
   * content). It is visible in the issues tab and cannot be approved until the
   * duplicate is resolved.
   */
  enqueueConflictUnit(
    unit: TrackedUnitRecord,
    proposedArtist: string | null,
    proposedTitle: string | null,
  ): CurationItem {
    const queueId = this.#repository.insertCuration({
      trackedMediaId: unit.id,
      status: 'conflict',
      proposedArtist,
      proposedTitle,
      autoApprovalReason: null,
      notes: 'duplicate content fingerprint in one scan',
      reviewedBy: null,
      reviewedAt: null,
    });
    const item = this.#repository.getCurationItem(queueId);
    if (item === null) throw new Error(`curation queue row ${queueId} disappeared after insertion`);
    return item;
  }

  // -------------------------------------------------------------------------
  // Admin actions
  // -------------------------------------------------------------------------

  /** Approves a pending item: renames the file(s) and records the audit trail. */
  async approve(queueId: number, decision: CurationDecision, reviewer: string): Promise<ApproveResult> {
    return this.#approveInternal(queueId, decision, reviewer, 'approved');
  }

  /** Consciously leaves an item untouched. */
  skip(queueId: number, reviewer: string): CurationItem {
    const item = this.#requireItem(queueId);
    if (item.status !== 'pending') {
      throw conflict(`cannot skip an item with status "${item.status}"`);
    }

    const now = this.#now().toISOString();
    this.#repository.updateCuration(queueId, {
      status: 'skipped',
      reviewedBy: reviewer,
      reviewedAt: now,
      notes: null,
    });
    return this.#requireItem(queueId);
  }

  /** Moves a skipped item back to pending. */
  unskip(queueId: number): CurationItem {
    const item = this.#requireItem(queueId);
    if (item.status !== 'skipped') {
      throw conflict(`cannot unskip an item with status "${item.status}"`);
    }

    this.#repository.updateCuration(queueId, {
      status: 'pending',
      reviewedBy: null,
      reviewedAt: null,
    });
    return this.#requireItem(queueId);
  }

  /**
   * Moves an approved/auto-approved item back to pending for another edit.
   * `approved_*` history is preserved on purpose.
   */
  reopen(queueId: number, reviewer: string): CurationItem {
    const item = this.#requireItem(queueId);
    if (item.status !== 'approved' && item.status !== 'auto_approved') {
      throw conflict(`cannot reopen an item with status "${item.status}"`);
    }

    this.#repository.updateCuration(queueId, {
      status: 'pending',
      reviewedBy: reviewer,
      reviewedAt: this.#now().toISOString(),
    });
    return this.#requireItem(queueId);
  }

  listQueue(query: CurationListQuery): CurationPage {
    return this.#repository.listCuration(QUEUE_STATUSES, query);
  }

  listApproved(query: CurationListQuery): CurationPage {
    return this.#repository.listCuration(APPROVED_STATUSES, query);
  }

  /** Units and scanner issues that need a human. */
  listIssues(): IssuesResponse {
    const units = ISSUE_STATUSES.flatMap((status) =>
      this.#repository.listUnitsByStatus(status as TrackedStatus),
    );
    const issues = [
      ...this.#repository.listOpenIssues('conflict'),
      ...this.#repository.listOpenIssues('incomplete'),
    ];
    return { units, issues };
  }

  countPending(): number {
    return this.#repository.countCuration(QUEUE_STATUSES);
  }

  listKnownArtists(): KnownArtistRecord[] {
    return this.#repository.listKnownArtists();
  }

  /** Alphabetical artist names (known + library + queue) for the approval autocomplete. */
  listArtistSuggestions(): ArtistSuggestion[] {
    return this.#repository.listArtistSuggestions();
  }

  deleteKnownArtist(id: number): void {
    const deleted = this.#repository.deleteKnownArtist(id);
    if (!deleted) throw notFound(`known artist ${id} does not exist`);
  }

  // -------------------------------------------------------------------------
  // Approval internals
  // -------------------------------------------------------------------------

  async #approveInternal(
    queueId: number,
    decision: CurationDecision,
    reviewer: string,
    targetStatus: 'approved' | 'auto_approved',
  ): Promise<ApproveResult> {
    const item = this.#requireItem(queueId);

    const allowedFrom: readonly CurationStatus[] =
      targetStatus === 'auto_approved' ? ['pending', 'auto_approved'] : ['pending'];
    if (!allowedFrom.includes(item.status)) {
      throw conflict(`cannot approve an item with status "${item.status}"`);
    }

    const unit = item.unit;
    if (unit.status !== 'active') {
      throw conflict(`cannot approve a unit whose files are ${unit.status}`);
    }
    if (unit.mediaKind === 'pair' && unit.currentSidecarRelPath === null) {
      throw conflict('cannot approve a pair whose sidecar is missing');
    }

    const requestedArtist = decision.artist.trim();
    const title = decision.title.trim();
    if (requestedArtist === '' || title === '') {
      throw new AppError(400, 'artist and title are required');
    }

    // Re-use the canonical spelling when this normalized artist was approved
    // before, so "THE BEATLES" and "The Beatles" do not create two known-artist
    // entries (or two different filename spellings). Typos are prevented by the
    // admin UI's suggestion list; this is the server-side duplicate check.
    const requestedArtistKey = normalizeLookupKey(requestedArtist);
    const knownArtist =
      requestedArtistKey === '' ? null : this.#repository.findKnownArtistByKey(requestedArtistKey);
    const artist = knownArtist?.displayArtist ?? requestedArtist;
    if (knownArtist !== null && artist !== requestedArtist) {
      this.#logger.info('using the existing artist spelling for the approval', {
        queueId,
        requestedArtist,
        canonicalArtist: artist,
      });
    }

    let plan: CuratedRenamePlan;
    try {
      plan = planCuratedRenames(unit, artist, title, {
        forbiddenChars: this.#config.filenameForbiddenChars,
        maxLength: this.#config.filenameMaxLength,
      });
    } catch (error) {
      if (error instanceof FilenameError) throw new AppError(400, error.message);
      throw error;
    }

    const holder = `${reviewer}:${queueId}:${randomUUID()}`;
    const lockedAt = this.#now();
    const expiresAt = new Date(lockedAt.getTime() + APPROVAL_LOCK_TTL_MS);
    const acquired = this.#repository.acquireLock(
      unit.id,
      holder,
      lockedAt.toISOString(),
      expiresAt.toISOString(),
    );
    if (!acquired) {
      throw conflict('another approval or rescan is already working on this unit; try again in a minute');
    }

    try {
      const trackedFiles = this.#repository.listFilesForUnit(unit.id);
      await this.#verifyOnDisk(plan, trackedFiles);
      await this.#verifyCollisions(unit, plan);

      let performed: PerformedRename[];
      try {
        performed = await executeRenames(
          this.#fileSystem,
          plan.files.map((file) => ({
            role: file.role,
            fromAbs: absolutePathFromRelative(this.#config.mediaRoot, file.oldRelPath),
            toAbs: absolutePathFromRelative(this.#config.mediaRoot, file.newRelPath),
            caseOnly: file.caseOnly,
          })),
        );
      } catch (error) {
        const message = `could not rename the files: ${describeError(error)}`;
        this.#recordFailure(queueId, message);
        throw new AppError(500, message);
      }

      const applied: AppliedRename[] = plan.files
        .filter((file) => file.oldRelPath !== file.newRelPath)
        .map((file) => ({
          role: file.role,
          oldRelPath: file.oldRelPath,
          newRelPath: file.newRelPath,
        }));

      try {
        this.#persistApproval(queueId, item, plan, applied, reviewer, targetStatus);
      } catch (error) {
        const message = `tracker state could not be updated after renaming the files: ${describeError(error)}`;
        this.#logger.error('approval database update failed; rolling back renames', {
          trackedMediaId: unit.id,
          queueId,
          error: describeError(error),
          renamedFiles: performed.length,
        });
        await this.#rollbackRenames(plan);
        this.#recordFailure(queueId, message);
        throw new AppError(500, message);
      }

      this.#logger.info('media unit curated', {
        trackedMediaId: unit.id,
        queueId,
        mediaKind: unit.mediaKind,
        artist,
        title,
        reviewer,
        status: targetStatus,
        renamed: applied.length,
      });

      return { item: this.#requireItem(queueId), renamed: applied };
    } finally {
      this.#repository.releaseLock(unit.id, holder);
    }
  }

  /** Confirms every tracked file is still exactly the file the scan recorded. */
  async #verifyOnDisk(
    plan: CuratedRenamePlan,
    trackedFiles: readonly { role: string; sizeBytes: number }[],
  ): Promise<void> {
    const sizeByRole = new Map(trackedFiles.map((file) => [file.role, file.sizeBytes]));

    for (const file of plan.files) {
      const expectedSize = sizeByRole.get(file.role);
      if (expectedSize === undefined) {
        throw conflict(`the ${file.role} file of this unit is no longer tracked`);
      }

      const absPath = absolutePathFromRelative(this.#config.mediaRoot, file.oldRelPath);
      let stats: { isFile(): boolean; size: number };
      try {
        stats = await this.#fileSystem.lstat(absPath);
      } catch (error) {
        if (isMissingFileError(error)) {
          throw conflict(`the file is no longer on disk: ${file.oldRelPath}`);
        }
        throw conflict(`cannot read the file: ${file.oldRelPath}`);
      }

      if (!stats.isFile()) {
        throw conflict(`the path is not a regular file: ${file.oldRelPath}`);
      }
      if (stats.size !== expectedSize) {
        throw conflict(
          `the file changed since it was scanned (expected ${expectedSize} bytes, found ${stats.size}): ${file.oldRelPath}`,
        );
      }
    }
  }

  /** Refuses a rename that would overwrite or fight another tracked unit. */
  async #verifyCollisions(unit: TrackedUnitRecord, plan: CuratedRenamePlan): Promise<void> {
    const units = this.#repository.listUnits();
    const targets = new Set<string>();

    for (const file of plan.files) {
      if (file.oldRelPath === file.newRelPath) continue;

      const fromAbs = absolutePathFromRelative(this.#config.mediaRoot, file.oldRelPath);
      const toAbs = absolutePathFromRelative(this.#config.mediaRoot, file.newRelPath);

      if (targets.has(toAbs.toLowerCase())) {
        throw conflict(`the curated name would create two identical files: ${file.newFilename}`);
      }
      targets.add(toAbs.toLowerCase());

      const caseOnlySelfRename = file.caseOnly && fromAbs.toLowerCase() === toAbs.toLowerCase();
      if (!caseOnlySelfRename && (await this.#exists(toAbs))) {
        throw conflict(`a file with the curated name already exists: ${file.newRelPath}`);
      }

      const clash = units.find((candidate) => {
        if (candidate.id === unit.id) return false;
        const paths = [candidate.currentRelPath, candidate.currentSidecarRelPath];
        return paths.some(
          (candidatePath) =>
            candidatePath !== null && candidatePath.toLowerCase() === file.newRelPath.toLowerCase(),
        );
      });
      if (clash !== undefined) {
        throw conflict(`the curated name is already used by tracked media #${clash.id}`);
      }
    }
  }

  async #exists(absPath: string): Promise<boolean> {
    try {
      await this.#fileSystem.lstat(absPath);
      return true;
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw conflict(`cannot check whether the target path exists: ${path.basename(absPath)}`);
    }
  }

  /** Updates the unit, queue row, rename audit trail and known artists in one transaction. */
  #persistApproval(
    queueId: number,
    item: CurationItem,
    plan: CuratedRenamePlan,
    applied: readonly AppliedRename[],
    reviewer: string,
    targetStatus: 'approved' | 'auto_approved',
  ): void {
    const unit = item.unit;
    const now = this.#now().toISOString();
    const primary = plan.files.find((file) => file.role !== 'sidecar');
    const sidecar = plan.files.find((file) => file.role === 'sidecar') ?? null;
    if (primary === undefined) throw new Error('curated rename plan has no primary file');

    const update: CurationUpdate = {
      status: targetStatus,
      approvedArtist: plan.artist,
      approvedTitle: plan.title,
      approvedFilename: primary.newFilename,
      approvedSidecarFilename: sidecar?.newFilename ?? null,
      reviewedBy: reviewer,
      reviewedAt: now,
      notes: null,
    };

    this.#repository.transaction(() => {
      this.#repository.updateUnit(unit.id, {
        currentRelPath: primary.newRelPath,
        currentFilename: primary.newFilename,
        currentSidecarRelPath: sidecar?.newRelPath ?? null,
        currentSidecarFilename: sidecar?.newFilename ?? null,
        currentArtist: plan.artist,
        currentTitle: plan.title,
        lastSeenAt: now,
        status: 'active',
      });

      this.#repository.updateCuration(queueId, update);

      for (const rename of applied) {
        this.#repository.insertRenameEvent({
          trackedMediaId: unit.id,
          role: rename.role,
          oldRelPath: rename.oldRelPath,
          newRelPath: rename.newRelPath,
          performedBy: reviewer,
          detectedAt: now,
        });
      }

      const artistKey = normalizeLookupKey(plan.artist);
      if (artistKey !== '') {
        this.#repository.recordArtistApproval(artistKey, plan.artist, now);
      }
    });
  }

  /** Best-effort reverse of a completed rename batch (used when the DB update fails). */
  async #rollbackRenames(plan: CuratedRenamePlan): Promise<void> {
    const inverse = plan.files
      .filter((file) => file.oldRelPath !== file.newRelPath)
      .map((file) => {
        const fromAbs = absolutePathFromRelative(this.#config.mediaRoot, file.newRelPath);
        const toAbs = absolutePathFromRelative(this.#config.mediaRoot, file.oldRelPath);
        return {
          role: file.role,
          fromAbs,
          toAbs,
          caseOnly: fromAbs.toLowerCase() === toAbs.toLowerCase(),
        };
      });

    try {
      await executeRenames(this.#fileSystem, inverse);
      this.#logger.warn('rolled back curated renames after a database failure', {
        files: inverse.length,
      });
    } catch (error) {
      this.#logger.error('could not roll back curated renames; manual repair needed', {
        files: inverse.map((file) => `${file.fromAbs} -> ${file.toAbs}`),
        error: describeError(error),
      });
    }
  }

  #recordFailure(queueId: number, message: string): void {
    try {
      this.#repository.updateCuration(queueId, {
        status: 'pending',
        notes: message,
      });
    } catch (error) {
      this.#logger.error('could not record the approval failure on the queue item', {
        queueId,
        error: describeError(error),
      });
    }
  }

  #requireItem(queueId: number): CurationItem {
    const item = this.#repository.getCurationItem(queueId);
    if (item === null) throw notFound(`curation queue item ${queueId} does not exist`);
    return item;
  }
}
