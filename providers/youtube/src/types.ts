/**
 * Wire types of the Karaoke Eternal Song Provider API (auth v0, song v0).
 * These mirror https://github.com/bhj/reference-provider-song/blob/main/src/types.ts
 */

/** Wire status of a download, as documented by the Song Provider API. */
export type DownloadStatus = 'pending' | 'downloading' | 'complete' | 'error' | 'canceled';

export interface SongSearchResult {
  /** Item id. This provider uses the YouTube video id, which is stable and durable. */
  id: string;
  title: string;
  artist: string;
  source: string;
  iconUrl: string;
  duration?: number;
}

export interface SongItem extends SongSearchResult {
  /** Canonical watch URL, used as the yt-dlp input. */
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
