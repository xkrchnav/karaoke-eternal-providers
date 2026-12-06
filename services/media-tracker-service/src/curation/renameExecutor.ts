/**
 * Filesystem rename execution with rollback.
 *
 * The curation service plans renames (pure), then calls `executeRenames` with a
 * filesystem adapter. Keeping the actual `fs.rename` calls here makes the
 * failure behaviour testable: a fake adapter can fail on any step and the test
 * asserts that every performed rename was rolled back.
 *
 * Two modes:
 *
 * - **Direct** (the common case): sidecar first, then audio/single. If the
 *   second rename fails, the first is undone. This is the brief's §5.4 order:
 *   the sidecar is smaller and less likely to be held open by a player.
 * - **Two-phase** (any case-only rename in the batch): every file first moves to
 *   a unique temporary name in the same directory, then to its final name. This
 *   is required on case-insensitive filesystems (Windows, default macOS), where
 *   `song.mp3 -> Song.mp3` is otherwise either a no-op or a collision.
 *
 * Temporary names never end in a configured media extension (`.tracker-tmp`),
 * so a concurrent scan cannot mistake a half-finished rename for a media unit.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { FileRole } from '../types.js';

/** The subset of `fs/promises` the executor needs. */
export interface RenameFileSystem {
  rename(oldPath: string, newPath: string): Promise<void>;
}

/** One rename to perform. `caseOnly` marks a filename that differs only in case. */
export interface RenameOperation {
  role: FileRole;
  fromAbs: string;
  toAbs: string;
  caseOnly: boolean;
}

/** One rename that was actually performed (also used for the rollback log). */
export interface PerformedRename {
  role: FileRole;
  fromAbs: string;
  toAbs: string;
}

/** Raised when a rename failed; the batch has been rolled back as far as possible. */
export class RenameExecutionError extends Error {
  readonly failedRole: FileRole;
  readonly performed: readonly PerformedRename[];
  readonly rollbackErrors: readonly string[];

  constructor(
    failedRole: FileRole,
    cause: unknown,
    performed: readonly PerformedRename[],
    rollbackErrors: readonly string[],
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `rename of the ${failedRole} file failed: ${reason}` +
        (rollbackErrors.length > 0 ? ` (rollback issues: ${rollbackErrors.join('; ')})` : ''),
      { cause },
    );
    this.name = 'RenameExecutionError';
    this.failedRole = failedRole;
    this.performed = performed;
    this.rollbackErrors = rollbackErrors;
  }
}

/** Builds a unique temporary path next to `targetAbs` that is not a media extension. */
export function temporaryPathFor(targetAbs: string, role: FileRole): string {
  const dir = path.dirname(targetAbs);
  return path.join(dir, `.tracker-tmp-${randomUUID()}-${role}.tracker-tmp`);
}

/**
 * Executes the operations in order (the caller already sorted them: sidecar
 * first, audio last). Returns the performed renames in execution order.
 *
 * On any failure every performed rename is undone in reverse order and a
 * `RenameExecutionError` is thrown. A rollback failure is reported inside the
 * error instead of being swallowed, because a half-renamed pair needs an
 * operator's attention.
 */
export async function executeRenames(
  fileSystem: RenameFileSystem,
  operations: readonly RenameOperation[],
  tempPath: (operation: RenameOperation) => string = (operation) =>
    temporaryPathFor(operation.toAbs, operation.role),
): Promise<PerformedRename[]> {
  const active = operations.filter((operation) => operation.fromAbs !== operation.toAbs);
  if (active.length === 0) return [];

  const performed: PerformedRename[] = [];
  const rollbackErrors: string[] = [];

  const move = async (operation: RenameOperation, fromAbs: string, toAbs: string): Promise<void> => {
    await fileSystem.rename(fromAbs, toAbs);
    performed.push({ role: operation.role, fromAbs, toAbs });
  };

  const rollback = async (): Promise<void> => {
    for (const step of [...performed].reverse()) {
      try {
        await fileSystem.rename(step.toAbs, step.fromAbs);
      } catch (error) {
        rollbackErrors.push(
          `${step.role}: ${step.toAbs} -> ${step.fromAbs}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  let currentRole: FileRole = active[0]?.role ?? 'single';
  try {
    if (active.some((operation) => operation.caseOnly)) {
      const temporaryPaths = new Map<RenameOperation, string>();

      for (const operation of active) {
        currentRole = operation.role;
        const temporary = tempPath(operation);
        if (temporary === operation.fromAbs || temporary === operation.toAbs) {
          throw new Error(`temporary path for the ${operation.role} file collides with its source or target`);
        }
        await move(operation, operation.fromAbs, temporary);
        temporaryPaths.set(operation, temporary);
      }

      for (const operation of active) {
        currentRole = operation.role;
        const temporary = temporaryPaths.get(operation);
        if (temporary === undefined) throw new Error(`missing temporary path for the ${operation.role} file`);
        await move(operation, temporary, operation.toAbs);
      }
    } else {
      for (const operation of active) {
        currentRole = operation.role;
        await move(operation, operation.fromAbs, operation.toAbs);
      }
    }
  } catch (error) {
    await rollback();
    throw new RenameExecutionError(currentRole, error, [...performed], rollbackErrors);
  }

  return performed;
}
