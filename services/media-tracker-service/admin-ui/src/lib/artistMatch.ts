/**
 * Matching rules for the approval autocomplete.
 *
 * The combobox only offers known artists, so the ranking is deliberately
 * simple and predictable:
 *
 * 1. names that start with the query (plain "starts with" behavior);
 * 2. names that contain the query, once the query is at least
 *    `ARTIST_SUGGEST_MIN_CHARS` long;
 * 3. names contained in the query, for the pre-filled full artist name from a
 *    filename (for example typing "The Beatles - Live" still finds "Beatles").
 *
 * Comparisons use `normalizeArtistKey`, which folds case, diacritics, `&` and
 * leading/trailing articles, so the match is case- and culture-insensitive.
 */

import { normalizeArtistKey } from './artistKey.js';
import type { ArtistKeyEntry } from './artistKey.js';

/**
 * Filters and ranks `suggestions` for `query`.
 *
 * An empty (or whitespace-only) query returns every suggestion unchanged; the
 * server already sorts them alphabetically. Suggestions are never repeated, and
 * their relative order inside each match bucket is preserved.
 */
export function matchArtistSuggestions<T extends ArtistKeyEntry>(
  suggestions: readonly T[],
  query: string,
  minChars: number,
): T[] {
  const normalizedQuery = normalizeArtistKey(query.trim());
  if (normalizedQuery === '') return [...suggestions];

  const threshold = Math.max(1, Math.floor(minChars));
  const allowPartial = normalizedQuery.length >= threshold;

  const prefixes: T[] = [];
  const contains: T[] = [];
  const contained: T[] = [];

  for (const suggestion of suggestions) {
    if (suggestion.key.startsWith(normalizedQuery)) {
      prefixes.push(suggestion);
      continue;
    }
    if (!allowPartial) continue;

    if (suggestion.key.includes(normalizedQuery)) {
      contains.push(suggestion);
      continue;
    }
    if (suggestion.key.length >= threshold && normalizedQuery.includes(suggestion.key)) {
      contained.push(suggestion);
    }
  }

  return [...prefixes, ...contains, ...contained];
}
