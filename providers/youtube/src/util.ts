import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { SongItem } from './types.js';

/** YouTube video ids are 11 characters of URL-safe base64. */
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

/**
 * Extracts a YouTube video id from a bare id or a watch/shorts/embed/`youtu.be` URL.
 * Returns `null` for anything else; callers must never pass unvalidated input to yt-dlp.
 */
export function extractVideoId(input: string): string | null {
  const value = input.trim();
  if (VIDEO_ID_RE.test(value)) return value;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) return null;

  const casedPath = url.pathname.replace(/^\/+/, '').split('/');

  if (url.hostname.toLowerCase() === 'youtu.be') {
    const [id] = casedPath;
    return id !== undefined && VIDEO_ID_RE.test(id) ? id : null;
  }

  if (casedPath[0] === 'watch') {
    const v = url.searchParams.get('v');
    return v !== null && VIDEO_ID_RE.test(v) ? v : null;
  }

  if (casedPath[0] === 'shorts' || casedPath[0] === 'embed' || casedPath[0] === 'live' || casedPath[0] === 'v') {
    const id = casedPath[1];
    return id !== undefined && VIDEO_ID_RE.test(id) ? id : null;
  }

  return null;
}

/** Constant-time comparison that does not leak the key length through an early return. */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

/** Stable, non-reversible consumer identity derived from its API key. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Makes a string usable as a single path segment on every supported OS.
 * Karaoke Eternal reads the library from `Artist - Title.ext`, so the result must
 * survive that parser unchanged.
 */
export function sanitizeFilenamePart(input: string, maxLength = 120): string {
  let value = input
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/g, '');

  if (value.length > maxLength) value = value.slice(0, maxLength).trim();

  // Leading dots would hide the file from some scanners; trailing dots are invalid on Windows.
  value = value.replace(/^\.+/, '').trim();

  if (value.length === 0) return 'Unknown';
  if (RESERVED_WINDOWS_NAMES.test(value)) return `_${value}`;
  return value;
}

const TITLE_JUNK =
  /\s*[([【]\s*(?:official\s*(?:music\s*|lyric\s*)?video|official\s*audio|official\s*lyrics?|lyric\s*video|lyrics?|audio|hd|hq|4k|8k|mv|m\/v|visuali[sz]er)\s*[)\]】]/gi;

/**
 * Strips the marketing decoration that YouTube titles carry, so the Karaoke Eternal
 * library shows "Bohemian Rhapsody" instead of "Bohemian Rhapsody (Official Video) [HD]".
 */
export function cleanTitle(input: string | undefined): string {
  if (input === undefined) return 'Unknown';
  let value = input;
  for (let i = 0; i < 5; i += 1) {
    const next = value.replace(TITLE_JUNK, ' ');
    if (next === value) break;
    value = next;
  }
  value = value.replace(/\s+/g, ' ').trim();
  return value.length > 0 ? value : input.trim();
}

/** yt-dlp gives us `artist`, `creator`, `uploader` or `channel`, depending on the video. */
export function deriveArtist(info: { artist?: unknown; creator?: unknown; uploader?: unknown; channel?: unknown }): string {
  const candidate = info.artist ?? info.creator ?? info.uploader ?? info.channel;
  if (typeof candidate !== 'string' || candidate.trim() === '') return 'YouTube';

  const value = candidate
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\s*VEVO$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

  return value.length > 0 ? value : 'YouTube';
}

export function deriveTitle(info: { track?: unknown; title?: unknown }): string {
  const candidate = typeof info.track === 'string' && info.track.trim() !== '' ? info.track : info.title;
  return apiTitle(candidate);
}

/** Unicode-safe title for the wire; filenames are sanitized separately. */
export function apiTitle(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return 'Unknown';
  return cleanTitle(value);
}

/** `Artist - Title.mp4`, the format Karaoke Eternal's default metadata parser expects. */
export function buildFilename(item: Pick<SongItem, 'artist' | 'title'>, extension = '.mp4'): string {
  return `${sanitizeFilenamePart(item.artist)} - ${sanitizeFilenamePart(item.title)}${extension}`;
}

/** A trailing `.ext` of letters and digits; "Mr. Brightside" has none (a space follows the dot). */
const FILE_EXTENSION_RE = /\.([A-Za-z0-9]{1,10})$/;

/**
 * Validates a client-chosen file name (convenience `POST /fetch`): a single file name inside
 * MEDIA_ROOT, without folders, optionally ending in `.mp4`. Returns the sanitised `<stem>.mp4`.
 */
export function parseRequestedFilename(value: unknown): { filename: string } | { error: string } {
  if (typeof value !== 'string' || value.trim() === '') {
    return { error: 'filename must be a non-empty string' };
  }

  const name = value.trim();
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return { error: 'filename must be a file name inside MEDIA_ROOT, without folders' };
  }

  const isMp4 = /\.mp4$/i.test(name);
  const stem = isMp4 ? name.slice(0, -'.mp4'.length) : name;
  if (stem.trim() === '') return { error: 'filename must not be empty' };

  // A dotted suffix only counts as an extension when it has a letter, so "Song 2.0" stays valid.
  const extension = isMp4 ? undefined : FILE_EXTENSION_RE.exec(name)?.[1];
  if (extension !== undefined && /[A-Za-z]/.test(extension)) {
    return {
      error: `filename must end in .mp4 or have no extension (got ".${extension}"); add ".mp4" if the dot belongs to the name`,
    };
  }

  return { filename: `${sanitizeFilenamePart(stem, 180)}.mp4` };
}

/**
 * True when `candidate` resolves to a path inside `root`.
 * Used to keep the convenience API from writing anywhere on the filesystem.
 */
export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function fileExists(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** Parses `?since=` without ever treating the value as a date. */
export function parseSince(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
