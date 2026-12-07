import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import {
  fingerprintFromBytes,
  hashFileFingerprint,
  pairUnitFingerprint,
  sha256Hex,
  singleUnitFingerprint,
} from '../../src/scanner/fingerprint.js';

/** Independent reference implementation used to verify the formula composition. */
function referenceSha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-tracker-fingerprint-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function writeFile(dir: string, name: string, content: string | Uint8Array): Promise<string> {
  const absPath = path.join(dir, name);
  await fs.writeFile(absPath, content);
  return absPath;
}

test('sha256Hex returns lowercase SHA-256 hex for strings and bytes', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(Buffer.from('abc')), sha256Hex('abc'));
});

test('fingerprintFromBytes matches hashing the same bytes on disk', async (t) => {
  const dir = await makeTempDir(t);
  for (const content of [Buffer.from('short'), Buffer.from('a much longer body than two chunks of eight bytes')]) {
    const absPath = await writeFile(dir, `bytes-${content.length}.mp4`, content);
    assert.deepEqual(fingerprintFromBytes(content, 8), await hashFileFingerprint(absPath, 8));
  }
});

test('small file hashes the whole file once and reuses it for both chunks', async (t) => {
  const dir = await makeTempDir(t);
  const content = Buffer.from('hello karaoke world');
  const absPath = await writeFile(dir, 'small.mp4', content);

  const fingerprint = await hashFileFingerprint(absPath, 64);
  const wholeHash = referenceSha256(content);

  assert.equal(fingerprint.sizeBytes, content.length);
  assert.equal(fingerprint.firstChunkHash, wholeHash);
  assert.equal(fingerprint.lastChunkHash, wholeHash);
  assert.equal(
    fingerprint.fileHash,
    referenceSha256(`${content.length}:${wholeHash}:${wholeHash}`),
  );
});

test('empty file is fingerprinted consistently', async (t) => {
  const dir = await makeTempDir(t);
  const absPath = await writeFile(dir, 'empty.mp4', Buffer.alloc(0));

  const fingerprint = await hashFileFingerprint(absPath, 16);
  const emptyHash = referenceSha256(Buffer.alloc(0));

  assert.equal(fingerprint.sizeBytes, 0);
  assert.equal(fingerprint.firstChunkHash, emptyHash);
  assert.equal(fingerprint.lastChunkHash, emptyHash);
  assert.equal(fingerprint.fileHash, referenceSha256(`0:${emptyHash}:${emptyHash}`));

  // The empty-file digest is the well-known SHA-256 of an empty input.
  assert.equal(emptyHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('file exactly 2 * chunkBytes uses the whole-file hash', async (t) => {
  const dir = await makeTempDir(t);
  const chunkBytes = 8;
  const content = Buffer.from('abcdefgh01234567'); // 16 bytes, two chunks
  const absPath = await writeFile(dir, 'boundary.mp4', content);

  const fingerprint = await hashFileFingerprint(absPath, chunkBytes);
  const wholeHash = referenceSha256(content);

  assert.equal(fingerprint.sizeBytes, 16);
  assert.equal(fingerprint.firstChunkHash, wholeHash);
  assert.equal(fingerprint.lastChunkHash, wholeHash);
  assert.equal(fingerprint.fileHash, referenceSha256(`16:${wholeHash}:${wholeHash}`));
});

test('large file hashes only the first and last chunk', async (t) => {
  const dir = await makeTempDir(t);
  const chunkBytes = 16;
  const content = Buffer.alloc(16 * 5);
  for (let index = 0; index < content.length; index += 1) content[index] = index % 251;
  const absPath = await writeFile(dir, 'large.mkv', content);

  const fingerprint = await hashFileFingerprint(absPath, chunkBytes);
  const firstChunkHash = referenceSha256(content.subarray(0, chunkBytes));
  const lastChunkHash = referenceSha256(content.subarray(content.length - chunkBytes));

  assert.equal(fingerprint.sizeBytes, content.length);
  assert.equal(fingerprint.firstChunkHash, firstChunkHash);
  assert.equal(fingerprint.lastChunkHash, lastChunkHash);
  assert.equal(fingerprint.fileHash, referenceSha256(`${content.length}:${firstChunkHash}:${lastChunkHash}`));
});

test('identical size but different content produces different fingerprints', async (t) => {
  const dir = await makeTempDir(t);
  // Equal length; first and last chunks both differ (only those are hashed).
  const first = await writeFile(dir, 'first.mp4', Buffer.from('AAA-different-tail-1111'));
  const second = await writeFile(dir, 'second.mp4', Buffer.from('BBB-different-tail-2222'));

  const left = await hashFileFingerprint(first, 8);
  const right = await hashFileFingerprint(second, 8);

  assert.equal(left.sizeBytes, right.sizeBytes);
  assert.notEqual(left.firstChunkHash, right.firstChunkHash);
  assert.notEqual(left.lastChunkHash, right.lastChunkHash);
  assert.notEqual(left.fileHash, right.fileHash);
});

test('mtime is not part of the fingerprint', async (t) => {
  const dir = await makeTempDir(t);
  const absPath = await writeFile(dir, 'song.mp3', Buffer.from('stable bytes'));

  const before = await hashFileFingerprint(absPath, 8);
  await fs.utimes(absPath, new Date('2020-01-02T03:04:05Z'), new Date('2021-02-03T04:05:06Z'));
  const after = await hashFileFingerprint(absPath, 8);

  assert.deepEqual(after, before);
});

test('renaming a file keeps its fingerprint', async (t) => {
  const dir = await makeTempDir(t);
  const original = await writeFile(dir, 'Artist - Song.mp4', Buffer.from('rename me'));
  const renamed = path.join(dir, 'Artist - Song (Cleaned).mp4');

  const before = await hashFileFingerprint(original, 8);
  await fs.rename(original, renamed);
  const after = await hashFileFingerprint(renamed, 8);

  assert.deepEqual(after, before);
  await assert.rejects(hashFileFingerprint(original, 8), /ENOENT/);
});

test('rejects invalid chunk sizes', async (t) => {
  const dir = await makeTempDir(t);
  const absPath = await writeFile(dir, 'song.mp4', Buffer.from('x'));

  await assert.rejects(hashFileFingerprint(absPath, 0), RangeError);
  await assert.rejects(hashFileFingerprint(absPath, -8), RangeError);
  await assert.rejects(hashFileFingerprint(absPath, 1.5), RangeError);
  await assert.rejects(hashFileFingerprint(absPath, Number.MAX_SAFE_INTEGER), RangeError);
});

test('rejects a missing file', async (t) => {
  const dir = await makeTempDir(t);
  await assert.rejects(hashFileFingerprint(path.join(dir, 'missing.mp4'), 8), /ENOENT/);
});

test('singleUnitFingerprint follows the documented formula', () => {
  const fileHash = referenceSha256('single file content');
  const expected = referenceSha256(`single:${fileHash}`);
  assert.equal(singleUnitFingerprint(fileHash), expected);

  // Different content, different unit fingerprint.
  assert.notEqual(singleUnitFingerprint(fileHash), singleUnitFingerprint(referenceSha256('other content')));
});

test('pairUnitFingerprint follows the documented formula', () => {
  const audioFileHash = referenceSha256('audio content');
  const sidecarFileHash = referenceSha256('sidecar content');

  const audioPart = referenceSha256(`audio:${audioFileHash}`);
  const sidecarPart = referenceSha256(`sidecar:${sidecarFileHash}`);
  const low = audioPart <= sidecarPart ? audioPart : sidecarPart;
  const high = audioPart <= sidecarPart ? sidecarPart : audioPart;
  const expected = referenceSha256(`pair:${low}:${high}`);

  assert.equal(pairUnitFingerprint(audioFileHash, sidecarFileHash), expected);
  // Deterministic for repeated calls.
  const again = pairUnitFingerprint(audioFileHash, sidecarFileHash);
  assert.equal(again, expected);
});

test('pair fingerprint is independent of the order the files are discovered in', () => {
  // The arguments carry roles (audio vs sidecar); the hash composition sorts the
  // role-prefixed hashes, so discovery/hashing order does not matter.
  const discovered = [
    { role: 'audio' as const, fileHash: referenceSha256('audio content') },
    { role: 'sidecar' as const, fileHash: referenceSha256('sidecar content') },
  ];

  const fingerprintFor = (files: typeof discovered): string => {
    const audio = files.find((file) => file.role === 'audio');
    const sidecar = files.find((file) => file.role === 'sidecar');
    if (audio === undefined || sidecar === undefined) throw new Error('missing pair role');
    return pairUnitFingerprint(audio.fileHash, sidecar.fileHash);
  };

  assert.equal(fingerprintFor([...discovered].reverse()), fingerprintFor(discovered));
});

test('pairUnitFingerprint handles equal audio and sidecar hashes', () => {
  const fileHash = referenceSha256('identical bytes');

  const audioPart = referenceSha256(`audio:${fileHash}`);
  const sidecarPart = referenceSha256(`sidecar:${fileHash}`);
  const low = audioPart <= sidecarPart ? audioPart : sidecarPart;
  const high = audioPart <= sidecarPart ? sidecarPart : audioPart;

  assert.equal(pairUnitFingerprint(fileHash, fileHash), referenceSha256(`pair:${low}:${high}`));
});

test('unit fingerprints do not collide across kinds', () => {
  const fileHash = referenceSha256('same content');
  assert.notEqual(singleUnitFingerprint(fileHash), pairUnitFingerprint(fileHash, fileHash));
});
