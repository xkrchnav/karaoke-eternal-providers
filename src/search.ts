import type { SongRecord } from './archive.js';
import { normalizeForSearch } from './util.js';

export interface SearchableSong {
  artistText: string;
  titleText: string;
  fullText: string;
}

/**
 * Relevance score for a normalized query. Higher is better.
 *
 * Exact title matches rank above artist matches, which rank above a match somewhere in
 * "artist title". Token hits break ties, and a slight penalty for long titles keeps the obvious
 * answer first when several songs share a word.
 */
export function scoreSong(song: SearchableSong, normalizedQuery: string): number {
  const query = normalizedQuery.trim();
  if (query === '') return 0;

  const full = song.fullText;
  const title = song.titleText;
  const artist = song.artistText;

  let score = 0;

  if (full === query) score += 2_000;
  else if (full.startsWith(query)) score += 800;
  else if (full.includes(query)) score += 400;

  if (title === query) score += 1_000;
  else if (title.startsWith(query)) score += 350;
  else if (title.includes(query)) score += 180;

  if (artist.startsWith(query)) score += 150;
  else if (artist.includes(query)) score += 60;

  for (const token of query.split(' ')) {
    if (token === '') continue;
    if (title.split(' ').includes(token)) score += 20;
    else if (title.includes(token)) score += 8;

    if (artist.split(' ').includes(token)) score += 10;
    else if (artist.includes(token)) score += 4;
  }

  // Prefer the shorter (more specific) title when everything else ties.
  score -= Math.min(30, title.length / 20);

  return score;
}

/**
 * Filters `records` to those containing every query token, then sorts by relevance.
 * Every token must appear, so "doors kryptonite" finds "3 Doors Down - Kryptonite" but
 * "doors foo" does not. Returns all matches; callers apply their own limit.
 */
export function searchRecords<T extends SearchableSong>(records: readonly T[], query: string): T[] {
  const normalized = normalizeForSearch(query);
  if (normalized === '') return [];

  const tokens = normalized.split(' ').filter((token) => token !== '');
  if (tokens.length === 0) return [];

  const scored: Array<{ record: T; score: number }> = [];

  for (const record of records) {
    let matches = true;
    for (const token of tokens) {
      if (!record.fullText.includes(token)) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;

    scored.push({ record, score: scoreSong(record, normalized) });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.record.artistText.localeCompare(b.record.artistText) ||
      a.record.titleText.localeCompare(b.record.titleText),
  );

  return scored.map((entry) => entry.record);
}

/** Stable identity used to collapse the same song offered by several collections. */
export function songIdentity(record: Pick<SongRecord, 'artistText' | 'titleText'>): string {
  return `${record.artistText}\u0000${record.titleText}`;
}
