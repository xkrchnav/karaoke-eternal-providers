/**
 * Wire types of the Karaoke Eternal Song Provider API (auth v0, song v0).
 * These mirror https://github.com/bhj/reference-provider-song/blob/main/src/types.ts
 */

/** Wire status of a download, as documented by the Song Provider API. */
export type DownloadStatus = 'pending' | 'downloading' | 'complete' | 'error' | 'canceled';

/** One file of an archive.org item, as listed in its metadata document. */
export interface ArchiveFileRef {
  /** Path inside the item, e.g. `Artist - Title [HM Karaoke].mp3`. */
  name: string;
  /** Byte size from the metadata document, when archive.org reports one. */
  size: number | null;
  /** Lowercase MD5 hex digest from the metadata document, used to verify the transfer. */
  md5: string | null;
}

export interface SongSearchResult {
  /** Item id; encodes the archive.org identifier and the MP3+G base name. */
  id: string;
  title: string;
  artist: string;
  source: string;
  iconUrl: string;
  duration?: number;
}

export interface SongItem extends SongSearchResult {
  /** archive.org item identifier that holds the pair. */
  collectionId: string;
  /** Human-readable title of that item, for logs and diagnostics. */
  collectionTitle: string;
  /** Item path without an extension, e.g. `Artist - Title [HM Karaoke]`. */
  baseName: string;
  /** Audio half of the MP3+G pair. */
  mp3: ArchiveFileRef;
  /** Lyric (CD Graphics) half of the MP3+G pair. */
  cdg: ArchiveFileRef;
  /** Canonical archive.org details page, for debugging. */
  webpageUrl: string;
}

export interface DownloadState {
  id: string;
  status: DownloadStatus;
  progress: number;
  eta?: number;
  timestamp: number;
  title: string;
  artist: string;
  source: string;
  iconUrl: string;
  error?: string;
  path?: string;
  meta?: Record<string, unknown>;
}

export interface DiscoveryResponse {
  name: string;
  auth: { versions: number[] };
  types: Record<string, { versions: number[] }>;
}
