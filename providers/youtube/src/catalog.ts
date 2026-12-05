import type { SongItem } from './types.js';

/**
 * Remembers the metadata behind each item id, so `fetch` can describe a download
 * without blocking on a second yt-dlp call. YouTube ids are long-lived, so this is
 * only a metadata cache; the id stays fetchable after it expires (it is re-probed).
 */
export class ItemCatalog {
  #items = new Map<string, { item: SongItem; storedAt: number }>();
  #ttlMs: number;
  #maxItems: number;

  constructor(ttlMs = 6 * 60 * 60 * 1_000, maxItems = 5_000) {
    this.#ttlMs = ttlMs;
    this.#maxItems = maxItems;
  }

  get(id: string): SongItem | undefined {
    const entry = this.#items.get(id);
    if (entry === undefined) return undefined;

    if (Date.now() - entry.storedAt > this.#ttlMs) {
      this.#items.delete(id);
      return undefined;
    }

    // Refresh LRU order.
    this.#items.delete(id);
    this.#items.set(id, entry);
    return entry.item;
  }

  add(item: SongItem): SongItem {
    this.#items.set(item.id, { item, storedAt: Date.now() });
    this.#evict();
    return item;
  }

  addMany(items: SongItem[]): SongItem[] {
    for (const item of items) this.add(item);
    return items;
  }

  clear(): void {
    this.#items.clear();
  }

  get size(): number {
    return this.#items.size;
  }

  #evict(): void {
    while (this.#items.size > this.#maxItems) {
      const oldest = this.#items.keys().next();
      if (oldest.done === true) return;
      this.#items.delete(oldest.value);
    }
  }
}
