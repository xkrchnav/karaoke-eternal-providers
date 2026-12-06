/**
 * Central query keys. Every consumer uses these so prefix invalidation (for
 * example `queryKeys.queueRoot`) reliably reaches all pages of a list.
 */
export const queryKeys = {
  me: ['me'] as const,
  queueRoot: ['queue'] as const,
  queue: (page: number) => ['queue', page] as const,
  approvedRoot: ['approved'] as const,
  approved: (page: number, search: string) => ['approved', page, search] as const,
  issues: ['issues'] as const,
  knownArtists: ['known-artists'] as const,
  artistSuggestions: ['artist-suggestions'] as const,
  settings: ['settings'] as const,
};
