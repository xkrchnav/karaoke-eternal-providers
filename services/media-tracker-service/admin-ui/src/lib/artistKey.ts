/**
 * Normalized artist key used to detect duplicate spellings in the approval UI.
 *
 * This is a copy of `normalizeLookupKey` from the tracker service (and the
 * providers). It must stay in sync: the same algorithm produces the `key` field
 * of `GET /admin/api/artists`, which the duplicate hint compares against.
 *
 * The module deliberately imports nothing so the tracker's Node test runner can
 * exercise the pure matching helpers in `artistMatch.ts` as well.
 */

/**
 * Minimal shape of an artist suggestion: a display name and its normalized key.
 * `ArtistSuggestion` from `types.ts` satisfies it structurally.
 */
export interface ArtistKeyEntry {
  readonly name: string;
  readonly key: string;
}

const DEFAULT_ARTICLES: readonly string[] = ['A', 'An', 'The'];

export function normalizeArtistKey(value: string): string {
  let normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*&\s*/g, ' and ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const article of DEFAULT_ARTICLES) {
    const lower = article.toLowerCase();
    if (normalized.startsWith(`${lower} `)) {
      normalized = normalized.substring(lower.length + 1);
      break;
    }
    if (normalized.endsWith(` ${lower}`)) {
      normalized = normalized.substring(0, normalized.length - lower.length - 1);
      break;
    }
  }

  return normalized.replace(/\s+/g, ' ').trim();
}

/**
 * True when two normalized keys differ by at most one edit: one substitution,
 * one insertion/deletion, or one adjacent transposition. Used only as a
 * "did you mean" hint, never to change the admin's input automatically.
 */
function isNearKey(left: string, right: string): boolean {
  if (left === right) return false;

  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  if (longer.length - shorter.length > 1) return false;

  if (shorter.length === longer.length) {
    let first = -1;
    let second = -1;
    let differences = 0;

    for (let index = 0; index < shorter.length; index += 1) {
      if (shorter[index] === longer[index]) continue;
      differences += 1;
      if (differences > 2) return false;
      if (first < 0) first = index;
      else second = index;
    }

    if (differences === 1) return true;
    return (
      differences === 2 &&
      second === first + 1 &&
      shorter[first] === longer[second] &&
      shorter[second] === longer[first]
    );
  }

  let shortIndex = 0;
  let longIndex = 0;
  let differences = 0;

  while (shortIndex < shorter.length && longIndex < longer.length) {
    if (shorter[shortIndex] === longer[longIndex]) {
      shortIndex += 1;
      longIndex += 1;
      continue;
    }
    differences += 1;
    if (differences > 1) return false;
    longIndex += 1;
  }

  return true;
}

/**
 * Finds an existing artist whose normalized key is one edit away from `key`.
 * Returns `undefined` when the key is too short or no close match exists.
 */
export function findSimilarArtist<T extends ArtistKeyEntry>(
  key: string,
  suggestions: readonly T[],
): T | undefined {
  if (key.length < 4) return undefined;

  for (const suggestion of suggestions) {
    if (suggestion.key.length < 4 || suggestion.key === key) continue;
    if (isNearKey(key, suggestion.key)) return suggestion;
  }
  return undefined;
}
