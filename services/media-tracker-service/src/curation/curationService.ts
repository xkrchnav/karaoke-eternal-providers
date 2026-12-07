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
import { curationEnabled } from '../config.js';
import type { Logger } from '../logger.js';
import { normalizeLookupKey } from '../normalize.js';
import { hashFileFingerprint, pairUnitFingerprint, singleUnitFingerprint } from '../scanner/fingerprint.js';
import { absolutePathFromRelative, isPathInsideRoot } from '../scanner/pathUtils.js';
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
  FileRole,
  IssuesResponse,
  KnownArtistRecord,
  RenamePreview,
  TrackedStatus,
  TrackedUnitRecord,
  TrackerRepository,
} from '../types.js';
import { FilenameError, planCuratedRenames } from './filename.js';
import type { CuratedRenamePlan } from './filename.js';
import {
  RenameExecutionError,
  RenameTargetExistsError,
  executeRenames,
  rollbackRenames,
} from './renameExecutor.js';
import type { FileIdentity, PerformedRename, RenameFileSystem } from './renameExecutor.js';

/**
 * Filesystem surface used by the curation service. `fs.promises` satisfies it;
 * tests can wrap it to fail links/renames or to fake `lstat`.
 */
export interface CurationFileSystem extends RenameFileSystem {
  realpath(filePath: string): Promise<string>;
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
/** Statuses shown in the skipped tab. */
const SKIPPED_STATUSES: readonly CurationStatus[] = ['skipped'];
/** Statuses that need attention in the issues tab. */
const ISSUE_STATUSES: readonly CurationStatus[] = ['conflict', 'incomplete'];

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class CurationService {
  readonly #config: Config;
  readonly #repository: TrackerRepository;
  readonly #logger: Logger;
  readonly #fileSystem: CurationFileSystem;
  readonly #now: () => Date;
  /** Target paths (case-folded) claimed by approvals that are still running in this process. */
  readonly #reservedTargets = new Set<string>();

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
   * When curation is enabled, `AUTO_APPROVE_KNOWN_ARTISTS=true` and the parsed
   * artist is a known, non-blocklisted artist, the unit is queued as
   * `auto_approved` and the normal approval flow runs immediately with the
   * stored display casing. A failing auto-approval falls back to `pending` with
   * the reason in `notes`; it never hides the item from the admin. Without an
   * admin (curation disabled) known artists kept in the database never cause a
   * rename.
   */
  async enqueueNewUnit(
    unit: TrackedUnitRecord,
    proposedArtist: string | null,
    proposedTitle: string | null,
  ): Promise<CurationItem> {
    let status: CurationStatus = 'pending';
    let autoApprovalReason: string | null = null;
    let knownDisplayArtist: string | null = null;

    if (
      this.#config.autoApproveKnownArtists &&
      curationEnabled(this.#config) &&
      proposedArtist !== null &&
      proposedTitle !== null
    ) {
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

  /** Items an admin chose to leave alone; they can be moved back to the queue. */
  listSkipped(query: CurationListQuery): CurationPage {
    return this.#repository.listCuration(SKIPPED_STATUSES, query);
  }

  /**
   * The exact file names an approval with this artist/title would write right
   * now, without touching the filesystem or reserving anything.
   */
  preview(queueId: number, decision: CurationDecision): RenamePreview {
    const item = this.#requireItem(queueId);
    const requestedArtist = decision.artist.trim();
    const title = decision.title.trim();
    if (requestedArtist === '' || title === '') {
      throw new AppError(400, 'artist and title are required');
    }

    const { artist, plan } = this.#planDecision(item.unit, requestedArtist, title);
    return {
      artist,
      title: plan.title,
      baseName: plan.baseName,
      files: plan.files
        .map((file) => ({
          role: file.role,
          currentFilename: file.oldFilename,
          newFilename: file.newFilename,
          unchanged: file.oldRelPath === file.newRelPath,
        }))
        // Show the primary file first; the plan orders sidecars first for renaming.
        .sort((left, right) => Number(left.role === 'sidecar') - Number(right.role === 'sidecar')),
    };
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

  /** Alphabetical known artists for the approval autocomplete. */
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

  /**
   * Resolves the artist spelling and plans the renames for a decision.
   *
   * Re-uses the canonical spelling when this normalized artist was approved
   * before, so "THE BEATLES" and "The Beatles" do not create two known-artist
   * entries (or two different filename spellings). Typos are prevented by the
   * admin UI's suggestion list; this is the server-side duplicate check.
   */
  #planDecision(
    unit: TrackedUnitRecord,
    requestedArtist: string,
    title: string,
  ): { artist: string; plan: CuratedRenamePlan } {
    const requestedArtistKey = normalizeLookupKey(requestedArtist);
    const knownArtist =
      requestedArtistKey === '' ? null : this.#repository.findKnownArtistByKey(requestedArtistKey);
    const artist = knownArtist?.displayArtist ?? requestedArtist;

    try {
      const plan = planCuratedRenames(unit, artist, title, {
        forbiddenChars: this.#config.filenameForbiddenChars,
        maxLength: this.#config.filenameMaxLength,
      });
      return { artist, plan };
    } catch (error) {
      if (error instanceof FilenameError) throw new AppError(400, error.message);
      throw error;
    }
  }

  async #approveInternal(
    queueId: number,
    decision: CurationDecision,
    reviewer: string,
    targetStatus: 'approved' | 'auto_approved',
  ): Promise<ApproveResult> {
    if (!curationEnabled(this.#config)) {
      throw new AppError(503, 'curation is disabled: configure an admin account to rename media');
    }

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

    const { artist, plan } = this.#planDecision(unit, requestedArtist, title);
    if (artist !== requestedArtist) {
      this.#logger.info('using the existing artist spelling for the approval', {
        queueId,
        requestedArtist,
        canonicalArtist: artist,
      });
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

    const reserved: string[] = [];
    try {
      for (const file of plan.files) {
        if (file.oldRelPath === file.newRelPath) continue;
        const key = absolutePathFromRelative(this.#config.mediaRoot, file.newRelPath).toLowerCase();
        if (this.#reservedTargets.has(key)) {
          throw conflict(`another approval is renaming a file to the same name: ${file.newRelPath}`);
        }
        this.#reservedTargets.add(key);
        reserved.push(key);
      }

      const identities = await this.#verifyOnDisk(unit, plan);
      await this.#verifyCollisions(unit, plan);

      let performed: PerformedRename[];
      try {
        performed = await executeRenames(
          this.#fileSystem,
          plan.files.map((file) => {
            const expected = identities.get(file.role);
            return {
              role: file.role,
              fromAbs: absolutePathFromRelative(this.#config.mediaRoot, file.oldRelPath),
              toAbs: absolutePathFromRelative(this.#config.mediaRoot, file.newRelPath),
              caseOnly: file.caseOnly,
              ...(expected === undefined ? {} : { expected }),
            };
          }),
        );
      } catch (error) {
        const occupied =
          error instanceof RenameExecutionError && error.cause instanceof RenameTargetExistsError
            ? error.cause
            : null;
        const message =
          occupied === null
            ? `could not rename the files: ${describeError(error)}`
            : `a file with the curated name already exists: ${path.basename(occupied.targetAbs)}`;
        this.#recordFailure(queueId, message);
        throw new AppError(occupied === null ? 500 : 409, message);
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
        await this.#rollbackRenames(performed);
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
      for (const key of reserved) this.#reservedTargets.delete(key);
      this.#repository.releaseLock(unit.id, holder);
    }
  }

  /**
   * Confirms the files are still exactly the unit the scan recorded: regular
   * files (never symlinks) in a folder that still resolves inside the media
   * root, whose content fingerprint matches the tracked unit fingerprint.
   * Returns the identity (device + inode) of each file for the rename step.
   */
  async #verifyOnDisk(unit: TrackedUnitRecord, plan: CuratedRenamePlan): Promise<Map<FileRole, FileIdentity>> {
    const identities = new Map<FileRole, FileIdentity>();
    const fileHashes = new Map<FileRole, string>();

    let realRoot: string;
    try {
      realRoot = await this.#fileSystem.realpath(this.#config.mediaRoot);
    } catch {
      throw conflict('the media root cannot be read; check that it is mounted');
    }

    for (const file of plan.files) {
      const absPath = absolutePathFromRelative(this.#config.mediaRoot, file.oldRelPath);

      let realDir: string;
      try {
        realDir = await this.#fileSystem.realpath(path.dirname(absPath));
      } catch (error) {
        if (isMissingFileError(error)) throw conflict(`the file is no longer on disk: ${file.oldRelPath}`);
        throw conflict(`cannot read the folder of: ${file.oldRelPath}`);
      }
      if (!isPathInsideRoot(realRoot, realDir)) {
        throw conflict(`the folder of this file now resolves outside the media root: ${file.oldRelPath}`);
      }

      let stats: Awaited<ReturnType<CurationFileSystem['lstat']>>;
      try {
        stats = await this.#fileSystem.lstat(absPath, { bigint: true });
      } catch (error) {
        if (isMissingFileError(error)) {
          throw conflict(`the file is no longer on disk: ${file.oldRelPath}`);
        }
        throw conflict(`cannot read the file: ${file.oldRelPath}`);
      }
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw conflict(`the path is not a regular file: ${file.oldRelPath}`);
      }
      identities.set(file.role, { dev: stats.dev, ino: stats.ino });

      try {
        const fingerprint = await hashFileFingerprint(absPath, this.#config.fingerprintChunkBytes);
        fileHashes.set(file.role, fingerprint.fileHash);
      } catch {
        throw conflict(`cannot read the file: ${file.oldRelPath}`);
      }
    }

    const singleHash = fileHashes.get('single');
    const audioHash = fileHashes.get('audio');
    const sidecarHash = fileHashes.get('sidecar');
    const actual =
      unit.mediaKind === 'pair'
        ? audioHash === undefined || sidecarHash === undefined
          ? null
          : pairUnitFingerprint(audioHash, sidecarHash)
        : singleHash === undefined
          ? null
          : singleUnitFingerprint(singleHash);
    if (actual !== unit.unitFingerprint) {
      throw conflict('the files changed since the last scan; rescan the library, then review this item again');
    }

    return identities;
  }

  /** Refuses a rename that would overwrite or fight another file or tracked unit. */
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

      // A case-only rename finds its own source under the new spelling on a
      // case-insensitive filesystem, and shares that number every name
      // separately (CIFS with noserverino) give that lookup another inode, so no
      // pre-check can tell the source from a distinct file. The executor's
      // no-replace move refuses a real occupant in its second phase and rolls back.
      const caseOnlySelfRename = file.caseOnly && fromAbs.toLowerCase() === toAbs.toLowerCase();
      if (!caseOnlySelfRename && (await this.#occupied(toAbs))) {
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

  /** True when anything (file, folder or link) uses `absPath`. */
  async #occupied(absPath: string): Promise<boolean> {
    try {
      await this.#fileSystem.lstat(absPath, { bigint: true });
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
  async #rollbackRenames(performed: readonly PerformedRename[]): Promise<void> {
    const errors = await rollbackRenames(this.#fileSystem, performed);
    if (errors.length === 0) {
      this.#logger.warn('rolled back curated renames after a database failure', {
        files: performed.length,
      });
      return;
    }
    this.#logger.error('could not roll back curated renames; manual repair needed', {
      files: performed.map((step) => `${step.fromAbs} -> ${step.toAbs}`),
      errors,
    });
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
