/**
 * Filesystem rename execution with rollback.
 *
 * The curation service plans renames (pure), then calls `executeRenames` with a
 * filesystem adapter. Keeping the actual filesystem calls here makes the
 * failure behaviour testable: a fake adapter can fail on any step and the test
 * asserts that every performed rename was rolled back.
 *
 * Every move is **no-replace**: the new name is created as a hard link, which
 * fails with `EEXIST` when the name is taken, and only then is the old name
 * removed. A filesystem that cannot create hard links falls back to "check, then
 * rename", serialized inside this process so two approvals of this tracker can
 * never both claim one name. Each move also verifies that the source is still
 * the exact file (device + inode) the caller expects.
 *
 * Two modes:
 *
 * - **Direct** (the common case): sidecar first, then audio/single. If the
 *   second rename fails, the first is undone. The sidecar is smaller and less
 *   likely to be held open by a player.
 * - **Two-phase** (any case-only rename in the batch): every file first moves to
 *   a unique temporary name in the same directory, then to its final name. This
 *   is required on case-insensitive filesystems (Windows, default macOS), where
 *   `song.mp3 -> Song.mp3` is otherwise either a no-op or a collision. On a
 *   case-sensitive filesystem a distinct file that already uses the final name
 *   makes the second phase fail instead of being replaced.
 *
 * Rollback moves a file back only while the new name still holds the exact file
 * this batch moved, and never replaces whatever now occupies the old name.
 *
 * Temporary names never end in a configured media extension (`.tracker-tmp`),
 * so a concurrent scan cannot mistake a half-finished rename for a media unit.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { FileRole } from '../types.js';

/** Device and inode of a file; stable across renames and hard links. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/** The `lstat(..., { bigint: true })` fields the executor reads. */
export interface RenameStats extends FileIdentity {
  size: bigint;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** The subset of `fs/promises` the executor needs. */
export interface RenameFileSystem {
  link(existingPath: string, newPath: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  lstat(filePath: string, options: { bigint: true }): Promise<RenameStats>;
}

/** One rename to perform. `caseOnly` marks a filename that differs only in case. */
export interface RenameOperation {
  role: FileRole;
  fromAbs: string;
  toAbs: string;
  caseOnly: boolean;
  /** Identity the source must still have; the move is refused when it changed. */
  expected?: FileIdentity;
}

/** One rename that was actually performed (also used for the rollback log). */
export interface PerformedRename {
  role: FileRole;
  fromAbs: string;
  toAbs: string;
  identity: FileIdentity;
}

/** The target name is already taken; nothing was replaced. */
export class RenameTargetExistsError extends Error {
  readonly targetAbs: string;

  constructor(targetAbs: string) {
    super(`a file named "${path.basename(targetAbs)}" already exists`);
    this.name = 'RenameTargetExistsError';
    this.targetAbs = targetAbs;
  }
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

/** `link()` errors that mean "this filesystem cannot create hard links", not "the name is taken". */
const LINK_UNSUPPORTED = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EMLINK',
  'EXDEV',
  'EISDIR',
  'EINVAL',
  'UNKNOWN',
]);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

let fallbackQueue: Promise<unknown> = Promise.resolve();

/** Runs the check-then-rename fallback one at a time within this process. */
function withFallbackLock<T>(task: () => Promise<T>): Promise<T> {
  const run = fallbackQueue.then(() => task());
  fallbackQueue = run.catch(() => undefined);
  return run;
}

async function lstatOrNull(fileSystem: RenameFileSystem, filePath: string): Promise<RenameStats | null> {
  try {
    return await fileSystem.lstat(filePath, { bigint: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Moves one regular file to a new name without replacing anything that already
 * uses that name. Returns the identity of the moved file as its new name
 * reports it.
 */
export async function moveNoReplace(
  fileSystem: RenameFileSystem,
  fromAbs: string,
  toAbs: string,
  expected?: FileIdentity,
): Promise<FileIdentity> {
  const source = await fileSystem.lstat(fromAbs, { bigint: true });
  if (!source.isFile() || source.isSymbolicLink()) {
    throw new Error(`not a regular file: ${path.basename(fromAbs)}`);
  }
  const identity: FileIdentity = { dev: source.dev, ino: source.ino };
  if (expected !== undefined && !sameIdentity(identity, expected)) {
    throw new Error(`the file was replaced on disk: ${path.basename(fromAbs)}`);
  }

  try {
    await fileSystem.link(fromAbs, toAbs);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST') throw new RenameTargetExistsError(toAbs);
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) throw error;

    return withFallbackLock(async () => {
      if ((await lstatOrNull(fileSystem, toAbs)) !== null) throw new RenameTargetExistsError(toAbs);
      await fileSystem.rename(fromAbs, toAbs);
      return identityAt(fileSystem, toAbs, identity);
    });
  }

  // The new name exists only because this call created it, so it may be removed
  // again if the old name turns out to hold a different file by now.
  try {
    const current = await fileSystem.lstat(fromAbs, { bigint: true });
    if (!sameIdentity(current, identity)) throw new Error(`the file was replaced on disk: ${path.basename(fromAbs)}`);
    await fileSystem.unlink(fromAbs);
  } catch (error) {
    await fileSystem.unlink(toAbs).catch(() => undefined);
    throw error;
  }
  return identityAt(fileSystem, toAbs, identity);
}

/**
 * Identity as reported at `filePath` after a move. Some network filesystems
 * number every link separately, so later steps (the second phase, rollback)
 * compare against what the new name reports rather than the old one.
 */
async function identityAt(fileSystem: RenameFileSystem, filePath: string, fallback: FileIdentity): Promise<FileIdentity> {
  const stats = await lstatOrNull(fileSystem, filePath);
  return stats === null ? fallback : { dev: stats.dev, ino: stats.ino };
}

/** Builds a unique temporary path next to `targetAbs` that is not a media extension. */
export function temporaryPathFor(targetAbs: string, role: FileRole): string {
  const dir = path.dirname(targetAbs);
  return path.join(dir, `.tracker-tmp-${randomUUID()}-${role}.tracker-tmp`);
}

/**
 * Undoes performed renames in reverse order. A step is only undone while its
 * new name still holds the moved file, and never over an existing old name.
 * Returns one message per step that could not be undone.
 */
export async function rollbackRenames(
  fileSystem: RenameFileSystem,
  performed: readonly PerformedRename[],
): Promise<string[]> {
  const errors: string[] = [];
  for (const step of [...performed].reverse()) {
    try {
      await moveNoReplace(fileSystem, step.toAbs, step.fromAbs, step.identity);
    } catch (error) {
      errors.push(
        `${step.role}: ${step.toAbs} -> ${step.fromAbs}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return errors;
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

  const move = async (
    operation: RenameOperation,
    fromAbs: string,
    toAbs: string,
    expected: FileIdentity | undefined,
  ): Promise<FileIdentity> => {
    const identity = await moveNoReplace(fileSystem, fromAbs, toAbs, expected);
    performed.push({ role: operation.role, fromAbs, toAbs, identity });
    return identity;
  };

  let currentRole: FileRole = active[0]?.role ?? 'single';
  try {
    if (active.some((operation) => operation.caseOnly)) {
      const staged = new Map<RenameOperation, { path: string; identity: FileIdentity }>();

      for (const operation of active) {
        currentRole = operation.role;
        const temporary = tempPath(operation);
        if (temporary === operation.fromAbs || temporary === operation.toAbs) {
          throw new Error(`temporary path for the ${operation.role} file collides with its source or target`);
        }
        const identity = await move(operation, operation.fromAbs, temporary, operation.expected);
        staged.set(operation, { path: temporary, identity });
      }

      for (const operation of active) {
        currentRole = operation.role;
        const entry = staged.get(operation);
        if (entry === undefined) throw new Error(`missing temporary path for the ${operation.role} file`);
        await move(operation, entry.path, operation.toAbs, entry.identity);
      }
    } else {
      for (const operation of active) {
        currentRole = operation.role;
        await move(operation, operation.fromAbs, operation.toAbs, operation.expected);
      }
    }
  } catch (error) {
    const rollbackErrors = await rollbackRenames(fileSystem, performed);
    throw new RenameExecutionError(currentRole, error, [...performed], rollbackErrors);
  }

  return performed;
}
