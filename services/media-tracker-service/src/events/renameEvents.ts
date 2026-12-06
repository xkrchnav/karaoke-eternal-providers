/**
 * Helpers for detecting and recording media renames.
 *
 * The scanner's job is to produce the current set of logical units; the service
 * uses these helpers to compare a known unit's previously tracked files with the
 * files it just found and to persist one `rename_events` row per changed file.
 *
 * Keeping the comparison here means "what counts as a rename" is testable in
 * isolation and every caller records events with the same shape.
 */

import type { Logger } from '../logger.js';
import type {
  FileRole,
  RenameEventInput,
  TrackedFileInput,
  TrackedFileRecord,
  TrackerRepository,
} from '../types.js';

/** One physical file of a tracked unit whose relative path changed. */
export interface DetectedFileRename {
  role: FileRole;
  oldRelPath: string;
  newRelPath: string;
}

/** Options shared by the event builders. */
export interface RenameOutcome {
  /** Whether the planned Eternal DB change for this event was applied. */
  appliedToEternal?: boolean;
  /** Reconciliation error for this event, `null` when it succeeded/was skipped. */
  error?: string | null;
}

/**
 * Compares the tracked files of a unit with the files found for the same unit in
 * the current scan. Files are matched by content hash (`file_hash`), never by
 * path or mtime, so a single renamed file inside a pair is still found.
 *
 * The returned order follows `current`, which for pairs is `audio` then
 * `sidecar`.
 */
export function detectFileRenames(
  previous: readonly TrackedFileRecord[],
  current: readonly TrackedFileInput[],
): DetectedFileRename[] {
  const previousByHash = new Map<string, TrackedFileRecord>();
  for (const file of previous) previousByHash.set(file.fileHash, file);

  const renames: DetectedFileRename[] = [];
  for (const file of current) {
    const before = previousByHash.get(file.fileHash);
    if (before === undefined) continue;
    if (before.currentRelPath === file.currentRelPath) continue;
    renames.push({
      role: file.role,
      oldRelPath: before.currentRelPath,
      newRelPath: file.currentRelPath,
    });
  }
  return renames;
}

/** One-line description of a file rename, e.g. `audio: "a.mp3" -> "b.mp3"`. */
export function describeFileRename(rename: DetectedFileRename): string {
  return `${rename.role}: ${JSON.stringify(rename.oldRelPath)} -> ${JSON.stringify(rename.newRelPath)}`;
}

/** All file changes of a unit on one line, `'; '` separated. */
export function describeUnitRename(renames: readonly DetectedFileRename[]): string {
  if (renames.length === 0) return 'no file changes';
  return renames.map(describeFileRename).join('; ');
}

/** Turns one detected file rename into the row the repository persists. */
export function toRenameEventInput(
  trackedMediaId: number,
  rename: DetectedFileRename,
  detectedAt: string,
  outcome: RenameOutcome = {},
): RenameEventInput {
  return {
    trackedMediaId,
    role: rename.role,
    oldRelPath: rename.oldRelPath,
    newRelPath: rename.newRelPath,
    detectedAt,
    appliedToEternal: outcome.appliedToEternal ?? false,
    error: outcome.error ?? null,
  };
}

/**
 * Builds one rename event per changed file.
 *
 * The spec requires one event per changed file with its `role`, even when a pair
 * rename is a single logical operation and a single Eternal DB transaction.
 */
export function buildRenameEvents(
  trackedMediaId: number,
  renames: readonly DetectedFileRename[],
  detectedAt: string,
  outcome: RenameOutcome = {},
): RenameEventInput[] {
  return renames.map((rename) => toRenameEventInput(trackedMediaId, rename, detectedAt, outcome));
}

/**
 * Persists the events and returns their ids. Failures propagate: losing the audit
 * trail silently would hide a failed rename from `/api/reports/renames`.
 */
export function recordRenameEvents(
  repository: TrackerRepository,
  events: readonly RenameEventInput[],
  logger?: Logger,
): number[] {
  const ids = events.map((event) => repository.insertRenameEvent(event));
  if (ids.length > 0) {
    logger?.debug('rename events recorded', {
      count: ids.length,
      trackedMediaId: events[0]?.trackedMediaId,
    });
  }
  return ids;
}
