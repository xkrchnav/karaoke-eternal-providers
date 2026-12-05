import path from 'node:path';

import { getJson } from './http.js';
import type { ArchiveFileRef } from './types.js';
import {
  archiveMetadataUrl,
  encodeItemId,
  normalizeForSearch,
  parseSongName,
  sanitizeArchivePath,
} from './util.js';

export const AUDIO_EXTENSION = '.mp3';
export const LYRICS_EXTENSION = '.cdg';

/** A validated MP3+G pair plus the text used for search. */
export interface SongRecord {
  itemId: string;
  identifier: string;
  collectionTitle: string;
  /** Item path without an extension, e.g. `Artist - Title [HM Karaoke]`. */
  baseName: string;
  artist: string;
  title: string;
  mp3: ArchiveFileRef;
  cdg: ArchiveFileRef;
  artistText: string;
  titleText: string;
  fullText: string;
}

interface CandidateFile extends ArchiveFileRef {
  original: boolean;
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function asMd5(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(normalized) ? normalized : null;
}

/** Prefer the original upload; among equals, prefer the larger file (more likely the full song). */
function isBetter(candidate: CandidateFile, existing: CandidateFile | undefined): boolean {
  if (existing === undefined) return true;
  if (candidate.original !== existing.original) return candidate.original;
  return (candidate.size ?? 0) > (existing.size ?? 0);
}

interface PairGroup {
  mp3?: CandidateFile;
  cdg?: CandidateFile;
  /** The file name that determines casing for the pair's base path. */
  displayName: string;
}

/**
 * Extracts every MP3+CDG pair from one archive.org metadata document. Files without a matching
 * partner, and everything that is not an MP3 or CDG (PNGs, .afpk peaks, zips, listings), are
 * ignored: the provider only offers songs Karaoke Eternal can actually play.
 */
export function parseCollectionMetadata(payload: unknown, identifier: string): SongRecord[] {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error(`archive.org returned an unexpected metadata document for "${identifier}"`);
  }

  const root = payload as Record<string, unknown>;
  const filesRaw = Array.isArray(root.files) ? root.files : [];

  const metadata =
    typeof root.metadata === 'object' && root.metadata !== null
      ? (root.metadata as Record<string, unknown>)
      : {};
  const rawTitle = typeof metadata.title === 'string' ? metadata.title.trim() : '';
  const collectionTitle = rawTitle === '' ? identifier : rawTitle;

  const groups = new Map<string, PairGroup>();

  for (const raw of filesRaw) {
    if (typeof raw !== 'object' || raw === null) continue;

    const file = raw as Record<string, unknown>;
    const name = typeof file.name === 'string' ? sanitizeArchivePath(file.name) : null;
    if (name === null) continue;

    const extension = path.posix.extname(name).toLowerCase();
    if (extension !== AUDIO_EXTENSION && extension !== LYRICS_EXTENSION) continue;

    const size = asNumber(file.size);
    if (size !== null && size <= 0) continue;

    const candidate: CandidateFile = {
      name,
      size,
      md5: asMd5(file.md5),
      original: typeof file.source === 'string' && file.source.toLowerCase() === 'original',
    };

    const key = name.slice(0, -extension.length).toLowerCase();
    let group = groups.get(key);
    if (group === undefined) {
      group = { displayName: name };
      groups.set(key, group);
    }

    if (extension === AUDIO_EXTENSION) {
      if (isBetter(candidate, group.mp3)) group.mp3 = candidate;
    } else if (isBetter(candidate, group.cdg)) {
      group.cdg = candidate;
    }
  }

  const records: SongRecord[] = [];

  for (const group of groups.values()) {
    const { mp3, cdg } = group;
    if (mp3 === undefined || cdg === undefined) continue;

    const baseName = mp3.name.slice(0, -AUDIO_EXTENSION.length);
    if (Buffer.byteLength(baseName, 'utf8') > 512) continue;

    const itemId = encodeItemId(identifier, baseName);
    if (itemId.length > 1024) continue;

    const { artist, title } = parseSongName(path.posix.basename(baseName));

    const artistText = normalizeForSearch(artist);
    const titleText = normalizeForSearch(title);

    records.push({
      itemId,
      identifier,
      collectionTitle,
      baseName,
      artist,
      title,
      mp3: { name: mp3.name, size: mp3.size, md5: mp3.md5 },
      cdg: { name: cdg.name, size: cdg.size, md5: cdg.md5 },
      artistText,
      titleText,
      fullText: `${artistText} ${titleText}`.trim(),
    });
  }

  records.sort(
    (a, b) =>
      a.artistText.localeCompare(b.artistText) ||
      a.titleText.localeCompare(b.titleText) ||
      a.baseName.localeCompare(b.baseName),
  );

  return records;
}

export interface FetchCollectionOptions {
  timeoutMs: number;
  /** Total attempts, including the first one. */
  attempts: number;
  signal?: AbortSignal;
}

/** Downloads and parses one collection's metadata document from the archive.org metadata API. */
export async function fetchCollectionMetadata(
  identifier: string,
  options: FetchCollectionOptions,
): Promise<SongRecord[]> {
  const payload = await getJson<unknown>(archiveMetadataUrl(identifier), {
    timeoutMs: options.timeoutMs,
    attempts: options.attempts,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  return parseCollectionMetadata(payload, identifier);
}
