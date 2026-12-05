import type { SongItem, DownloadState, DownloadStatus } from './types.js';

/**
 * Lifecycle of a download.
 *
 *   queued -> downloading -> processing -> done
 *      \_________\______________\________-> error
 *       \____________________________-> canceled
 *
 * `done`, `error` and `canceled` are terminal; a repeat fetch creates a new download.
 * On the wire `queued` is `pending`, `processing` is still `downloading` (progress keeps
 * its last value), which is exactly what the Song Provider API allows.
 */
export type Phase = 'queued' | 'downloading' | 'processing' | 'done' | 'error' | 'canceled';

const TRANSITIONS: Readonly<Record<Phase, readonly Phase[]>> = {
  queued: ['downloading', 'error', 'canceled'],
  downloading: ['processing', 'done', 'error', 'canceled'],
  processing: ['done', 'error', 'canceled'],
  done: [],
  error: [],
  canceled: [],
};

export function canTransition(from: Phase, to: Phase): boolean {
  return TRANSITIONS[from].includes(to);
}

export function toWireStatus(phase: Phase): DownloadStatus {
  switch (phase) {
    case 'queued':
      return 'pending';
    case 'downloading':
    case 'processing':
      return 'downloading';
    case 'done':
      return 'complete';
    case 'error':
      return 'error';
    case 'canceled':
      return 'canceled';
  }
}

/** Keep SSE traffic sane: emit a progress event at most once per second or per percent. */
const PROGRESS_EMIT_INTERVAL_MS = 1_000;
const PROGRESS_EMIT_STEP = 0.01;
/** `processing` reports the highest value that is not `complete`. */
const MAX_DOWNLOADING_PROGRESS = 0.99;

export interface DownloadInit {
  id: string;
  consumerId: string;
  item: SongItem;
  timestamp: number;
  meta?: Record<string, unknown>;
}

export type DownloadListener = (download: Download) => void;

export class Download {
  readonly id: string;
  readonly consumerId: string;
  readonly item: SongItem;
  readonly createdAt: number;

  timestamp: number;
  meta?: Record<string, unknown>;
  phase: Phase = 'queued';
  progress = 0;
  eta?: number;
  error?: string;
  path?: string;
  updatedAt: number;

  #listener?: DownloadListener;
  #lastEmittedProgress = 0;
  #lastEmittedAt = 0;

  constructor(init: DownloadInit, listener?: DownloadListener) {
    this.id = init.id;
    this.consumerId = init.consumerId;
    this.item = init.item;
    this.timestamp = init.timestamp;
    if (init.meta !== undefined) this.meta = init.meta;
    this.#listener = listener;
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
  }

  get key(): string {
    return `${this.consumerId}\u0000${this.id}`;
  }

  get isTerminal(): boolean {
    return this.phase === 'done' || this.phase === 'error' || this.phase === 'canceled';
  }

  get isCanceled(): boolean {
    return this.phase === 'canceled';
  }

  setListener(listener: DownloadListener | undefined): void {
    this.#listener = listener;
  }

  transition(to: Phase, patch: { error?: string; path?: string } = {}): void {
    if (!canTransition(this.phase, to)) {
      throw new Error(`Invalid download transition ${this.phase} -> ${to} (item ${this.id})`);
    }

    this.phase = to;
    if (to === 'done') {
      this.progress = 1;
      this.error = undefined;
    }
    if (to === 'error' || to === 'canceled') this.eta = undefined;
    if (patch.error !== undefined) this.error = patch.error;
    if (patch.path !== undefined) this.path = patch.path;

    this.#emit(true);
  }

  /** Monotonic and capped below 1 while the file is not final. */
  setProgress(progress: number, eta?: number): void {
    if (this.phase !== 'downloading' && this.phase !== 'processing') return;

    if (Number.isFinite(progress)) {
      const clamped = Math.max(0, Math.min(MAX_DOWNLOADING_PROGRESS, progress));
      if (clamped > this.progress) this.progress = clamped;
    }

    if (eta !== undefined && Number.isFinite(eta) && eta >= 0) {
      this.eta = Math.round(eta);
    }

    this.#emit(false);
  }

  /** A repeat fetch replaces the consumer's opaque timestamp and meta, then re-emits. */
  updateRequest(timestamp: number, meta?: Record<string, unknown>): void {
    this.timestamp = timestamp;
    this.meta = meta;
    this.#emit(true);
  }

  reemit(): void {
    this.#emit(true);
  }

  toWire(): DownloadState {
    const state: DownloadState = {
      id: this.id,
      status: toWireStatus(this.phase),
      progress: this.phase === 'done' ? 1 : Math.round(this.progress * 1000) / 1000,
      timestamp: this.timestamp,
      title: this.item.title,
      artist: this.item.artist,
      source: this.item.source,
      iconUrl: this.item.iconUrl,
    };

    if (this.eta !== undefined && (this.phase === 'queued' || this.phase === 'downloading')) {
      state.eta = this.eta;
    }
    if (this.error !== undefined) state.error = this.error;
    if (this.path !== undefined) state.path = this.path;
    if (this.meta !== undefined) state.meta = this.meta;

    return state;
  }

  #emit(force: boolean): void {
    const now = Date.now();
    if (!force) {
      const progressed = this.progress - this.#lastEmittedProgress >= PROGRESS_EMIT_STEP;
      const elapsed = now - this.#lastEmittedAt >= PROGRESS_EMIT_INTERVAL_MS;
      if (!progressed && !elapsed) return;
    }

    this.#lastEmittedProgress = this.progress;
    this.#lastEmittedAt = now;
    this.updatedAt = now;
    this.#listener?.(this);
  }
}

export type StateListener = (state: DownloadState) => void;

/**
 * In-memory download registry, scoped per consumer as the contract requires:
 * a consumer only ever sees, starts and cancels its own downloads.
 */
export class DownloadStore {
  #downloads = new Map<string, Download>();
  #listeners = new Map<string, Set<StateListener>>();
  #maxRecords: number;

  constructor(maxRecords = 2_000) {
    this.#maxRecords = maxRecords;
  }

  create(init: DownloadInit): Download {
    const existing = this.get(init.consumerId, init.id);
    if (existing !== undefined) return existing;

    const download = new Download(init, (record) => this.#publish(record));
    this.#downloads.set(download.key, download);
    this.#prune();
    this.#publish(download);
    return download;
  }

  get(consumerId: string, id: string): Download | undefined {
    return this.#downloads.get(`${consumerId}\u0000${id}`);
  }

  list(consumerId: string): Download[] {
    const result: Download[] = [];
    for (const download of this.#downloads.values()) {
      if (download.consumerId === consumerId) result.push(download);
    }
    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  delete(consumerId: string, id: string): boolean {
    return this.#downloads.delete(`${consumerId}\u0000${id}`);
  }

  subscribe(consumerId: string, listener: StateListener): () => void {
    let set = this.#listeners.get(consumerId);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(consumerId, set);
    }
    set.add(listener);

    return () => {
      set.delete(listener);
      if (set.size === 0) this.#listeners.delete(consumerId);
    };
  }

  #publish(download: Download): void {
    const set = this.#listeners.get(download.consumerId);
    if (set === undefined || set.size === 0) return;

    const state = download.toWire();
    for (const listener of set) {
      try {
        listener(state);
      } catch {
        // A broken stream must not break the download.
      }
    }
  }

  #prune(): void {
    if (this.#downloads.size <= this.#maxRecords) return;

    const terminal = [...this.#downloads.values()]
      .filter((download) => download.isTerminal)
      .sort((a, b) => a.updatedAt - b.updatedAt);

    for (const download of terminal) {
      if (this.#downloads.size <= this.#maxRecords) break;
      this.#downloads.delete(download.key);
    }
  }
}
