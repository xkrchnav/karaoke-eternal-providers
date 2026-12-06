/**
 * Content fingerprints for media files and logical media units.
 *
 * The scanner never identifies a file by path or mtime: renames and moves must
 * be detected from content alone. The fingerprint is deliberately cheap, so a
 * library scan does not read every byte of a multi-gigabyte video:
 *
 * - `sizeBytes <= 2 * chunkBytes`: the whole file is hashed once and that digest
 *   is used for both `firstChunkHash` and `lastChunkHash`.
 * - otherwise the first `chunkBytes` and the last `chunkBytes` are hashed.
 * - `fileHash = sha256("<sizeBytes>:<firstChunkHash>:<lastChunkHash>")`.
 *
 * Unit fingerprints compose the per-file hashes:
 *
 * - single mode: `sha256("single:<fileHash>")`
 * - pair mode:   `sha256("pair:<min>:<max>")` where the pair elements are
 *   `sha256("audio:<audioFileHash>")` and `sha256("sidecar:<sidecarFileHash>")`.
 *   Sorting the two makes the result independent of file order (and of which
 *   file the caller happens to hash first).
 *
 * These exact formulas are part of the tracker's stored contract (see
 * `FileFingerprint` / `ScannedUnit` in `../types.ts`); changing them would make
 * every tracked unit look new on the next scan.
 */

import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import type { FileFingerprint } from '../types.js';

/** Opens a file handle; only used to name the local helper's parameter type. */
type OpenedFile = Awaited<ReturnType<typeof open>>;

/** SHA-256 digest of `data` as lowercase hexadecimal. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function assertChunkBytes(chunkBytes: number): void {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new RangeError(`fingerprint chunk size must be a positive integer, got ${String(chunkBytes)}`);
  }
  // `2 * chunkBytes` has to stay an exact integer when the whole-file path is
  // chosen; anything bigger than this could never come from a real file anyway.
  if (chunkBytes > Number.MAX_SAFE_INTEGER / 2) {
    throw new RangeError(`fingerprint chunk size is too large: ${String(chunkBytes)}`);
  }
}

/**
 * Reads exactly `length` bytes at `position`, looping over short reads until the
 * buffer is full. A file that shrinks mid-scan must fail loudly rather than
 * produce a fingerprint from a partial chunk.
 */
async function readExact(handle: OpenedFile, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;

  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) {
      throw new Error(`unexpected end of file: wanted ${length} bytes at offset ${position}, got ${offset}`);
    }
    offset += bytesRead;
  }

  return buffer;
}

/**
 * Computes the content fingerprint of one file.
 *
 * mtime is intentionally not part of the result (copying a file with a new
 * timestamp must keep the same fingerprint). Throws on I/O errors; callers
 * decide whether to skip the file and log.
 */
export async function hashFileFingerprint(absPath: string, chunkBytes: number): Promise<FileFingerprint> {
  assertChunkBytes(chunkBytes);

  const handle = await open(absPath, 'r');
  try {
    const stats = await handle.stat();
    const sizeBytes = stats.size;

    let firstChunkHash: string;
    let lastChunkHash: string;

    if (sizeBytes <= 2 * chunkBytes) {
      const wholeFileHash = sha256Hex(await readExact(handle, 0, sizeBytes));
      firstChunkHash = wholeFileHash;
      lastChunkHash = wholeFileHash;
    } else {
      firstChunkHash = sha256Hex(await readExact(handle, 0, chunkBytes));
      lastChunkHash = sha256Hex(await readExact(handle, sizeBytes - chunkBytes, chunkBytes));
    }

    return {
      sizeBytes,
      firstChunkHash,
      lastChunkHash,
      fileHash: sha256Hex(`${sizeBytes}:${firstChunkHash}:${lastChunkHash}`),
    };
  } finally {
    await handle.close();
  }
}

/** Unit fingerprint of a single-file media unit: `sha256("single:<fileHash>")`. */
export function singleUnitFingerprint(fileHash: string): string {
  return sha256Hex(`single:${fileHash}`);
}

/**
 * Unit fingerprint of a paired audio + sidecar media unit:
 * `sha256("pair:<min>:<max>")` over the sorted `sha256("audio:...")` /
 * `sha256("sidecar:...")` values. Symmetric by construction, so a pair keeps
 * its identity no matter which file is discovered/hashed first.
 */
export function pairUnitFingerprint(audioFileHash: string, sidecarFileHash: string): string {
  const audioHash = sha256Hex(`audio:${audioFileHash}`);
  const sidecarHash = sha256Hex(`sidecar:${sidecarFileHash}`);

  const low = audioHash <= sidecarHash ? audioHash : sidecarHash;
  const high = audioHash <= sidecarHash ? sidecarHash : audioHash;

  return sha256Hex(`pair:${low}:${high}`);
}
