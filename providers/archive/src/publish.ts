/**
 * Job-owned staging and no-replace publication of finished files.
 *
 * A file is first moved (or, across filesystems, exclusively copied) to a fresh hidden staging name
 * inside the destination directory, fsynced, and identified by device + inode. It is then placed
 * under its final name without ever replacing an existing entry: as a hard link, which fails with
 * `EEXIST` when the name is taken, or — on a filesystem without hard links — by "check, then rename"
 * serialized within this process. A placement can be undone. Each name is only ever compared with
 * the identity this job observed at that same name (the staging name right after staging, a final
 * name right after placing it), so nothing is ever deleted or moved by name alone.
 *
 * Staging names never end in a media extension, so neither Karaoke Eternal's scanner nor the media
 * tracker treats a half-published file as a song.
 */
import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const STAGING_NAME_RE = /^\.karaoke-archive-[0-9a-f-]{36}\.part$/;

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

/** Device + inode, as reported by `lstat`/`fstat`. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/**
 * A fsynced file under a job-owned staging name. Its identity is the one observed at `path` and is
 * only ever compared with `path`; an undo that moves the file back there records it again, because
 * some filesystems report a new identity after a rename.
 */
export interface StagedFile extends FileIdentity {
  readonly path: string;
}

type MoveFn = (from: string, to: string) => Promise<void>;

/** Replaceable filesystem primitives, so tests can exercise the no-hard-link and cross-device paths. */
export interface PublishOverrides {
  link?: MoveFn;
  rename?: MoveFn;
}

/** A staged file that is visible under its final name. */
export interface Placement {
  readonly target: string;
  /** `link`: a hard link beside the staging name; `rename`: the staging name itself was moved. */
  readonly mode: 'link' | 'rename';
  /** Takes the final name back, but only while it still refers to the entry observed right after placing it. */
  undo(): Promise<void>;
  /** Drops the job-owned staging name once the whole pair is placed. */
  finalize(): Promise<void>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** Identity of whatever `file` names right now, without following a symlink. */
async function observe(file: string): Promise<FileIdentity> {
  const stat = await fs.lstat(file, { bigint: true });
  return { dev: stat.dev, ino: stat.ino };
}

async function lstatOrNull(file: string): Promise<BigIntStats | null> {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/** Unlinks `file` only while it still has the identity this job observed there. */
async function removeIfSame(file: string, identity: FileIdentity): Promise<void> {
  const current = await lstatOrNull(file);
  if (current !== null && sameIdentity(current, identity)) await fs.unlink(file);
}

let fallbackQueue: Promise<unknown> = Promise.resolve();

/** Serializes "check, then rename" so two jobs of this process can never both claim one free name. */
function withFallbackLock<T>(task: () => Promise<T>): Promise<T> {
  const run = fallbackQueue.then(() => task());
  fallbackQueue = run.catch(() => undefined);
  return run;
}

/** Opens without following a symlink (Windows has no `O_NOFOLLOW`), fsyncs and reads the identity. */
async function syncAndIdentify(file: string): Promise<StagedFile> {
  const handle = await fs.open(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error(`Staged file is not a regular file: ${path.basename(file)}`);
    await handle.sync();
    return { path: file, dev: stat.dev, ino: stat.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Moves `source` to a fresh hidden staging name in `directory`: a rename on the same filesystem, or
 * on `EXDEV` an exclusive copy, so a planted entry makes the copy fail instead of receiving the bytes.
 */
export async function stageFile(
  source: string,
  directory: string,
  overrides: PublishOverrides = {},
): Promise<StagedFile> {
  const rename = overrides.rename ?? fs.rename;
  const staging = path.join(directory, `.karaoke-archive-${randomUUID()}.part`);

  try {
    await rename(source, staging);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error;
    await fs.copyFile(source, staging, fs.constants.COPYFILE_EXCL);
    await fs.unlink(source).catch(() => undefined);
  }

  try {
    return await syncAndIdentify(staging);
  } catch (error) {
    // This call just created the random name; do not leave it behind.
    await fs.unlink(staging).catch(() => undefined);
    throw error;
  }
}

async function placeByRename(staged: StagedFile, target: string, rename: MoveFn): Promise<Placement | null> {
  const placed = await withFallbackLock(async (): Promise<FileIdentity | null> => {
    if ((await lstatOrNull(target)) !== null) return null;

    // Never move a foreign entry into the library: the staging name must still hold the staged file.
    const current = await lstatOrNull(staged.path);
    if (current === null || !sameIdentity(current, staged)) {
      throw new Error(`The staging file for ${path.basename(target)} was moved or replaced`);
    }

    await rename(staged.path, target);
    return observe(target);
  });
  if (placed === null) return null;

  return {
    target,
    mode: 'rename',
    undo: () =>
      withFallbackLock(async () => {
        const current = await lstatOrNull(target);
        if (current === null || !sameIdentity(current, placed)) {
          throw new Error(`${path.basename(target)} no longer refers to the placed file; leaving it in place`);
        }
        if ((await lstatOrNull(staged.path)) !== null) {
          throw new Error(`The staging name for ${path.basename(target)} is taken; leaving the file in place`);
        }
        await rename(target, staged.path);

        // A rename can change the reported identity on some filesystems; re-read it at the staging name.
        const restored = await observe(staged.path);
        staged.dev = restored.dev;
        staged.ino = restored.ino;
      }),
    finalize: async () => undefined,
  };
}

/**
 * Makes `staged` visible as `target` without replacing anything; resolves `null` when the name is
 * taken. A hard link keeps the staging name until `finalize()`; a filesystem without hard links
 * falls back to a serialized "check, then rename" of the staging name.
 */
export async function placeStaged(
  staged: StagedFile,
  target: string,
  overrides: PublishOverrides = {},
): Promise<Placement | null> {
  const link = overrides.link ?? fs.link;

  try {
    await link(staged.path, target);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST') return null;
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) throw error;
    return placeByRename(staged, target, overrides.rename ?? fs.rename);
  }

  // Recorded from the new name itself: some filesystems (CIFS with `noserverino`) report a different
  // inode for every link, so the staged handle's identity cannot identify this entry.
  const placed = await observe(target);

  return {
    target,
    mode: 'link',
    undo: () => removeIfSame(target, placed),
    finalize: () => discardStaged(staged),
  };
}

/** Removes a staging file, but only while its name still refers to the staged file. */
export async function discardStaged(staged: StagedFile): Promise<void> {
  await removeIfSame(staged.path, staged);
}

/**
 * Removes staging files a crash left in `directory`: only regular files and symlinks whose names
 * match the exact staging pattern and are older than `maxAgeMs`. Nothing is followed or recursed
 * into, and a younger file may belong to a transfer that is publishing right now.
 */
export async function cleanupStaleStaging(directory: string, maxAgeMs = 3_600_000): Promise<number> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch {
    return 0;
  }

  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;

  for (const name of names) {
    if (!STAGING_NAME_RE.test(name)) continue;

    const full = path.join(directory, name);
    const stat = await fs.lstat(full).catch(() => null);
    if (stat === null || !(stat.isFile() || stat.isSymbolicLink()) || stat.mtimeMs > cutoff) continue;

    try {
      await fs.unlink(full);
      removed += 1;
    } catch {
      // Already gone, or not removable; it is retried on the next start.
    }
  }

  return removed;
}
