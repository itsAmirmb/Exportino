import type {
  CollectedAssetRecord,
  CollectedMessageItem,
  CollectionAddEntry,
  CollectionAddResult,
} from './collectionTypes';

const DEFAULT_DB_NAME = 'exportino_collection_v1';
const DB_VERSION = 1;
const ITEMS_STORE = 'items';
const ASSETS_STORE = 'assets';

/**
 * Local-only Persistent Collection Store backed by IndexedDB.
 * Survives conversation navigation, page reloads, and closing/reopening the Side Panel.
 * Stores binary Uint8Array assets in a dedicated object store so large PNGs/SVGs/charts
 * never overflow chrome.storage.local quotas or suffer Base64 bloat.
 */
export class CollectionStore {
  private dbName: string;
  private channel: BroadcastChannel | null = null;
  private listeners = new Set<() => void>();
  private memoryFallbackItems = new Map<string, CollectedMessageItem>();
  private memoryFallbackAssets = new Map<string, CollectedAssetRecord>();

  constructor(dbName = DEFAULT_DB_NAME) {
    this.dbName = dbName;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(`exportino_sync_${dbName}`);
        this.channel.onmessage = () => {
          this.listeners.forEach((fn) => fn());
        };
      } catch {
        this.channel = null;
      }
    }
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public dispose(): void {
    this.listeners.clear();
    this.channel?.close();
    this.channel = null;
  }

  private notifyChanged(): void {
    this.listeners.forEach((fn) => fn());
    try {
      this.channel?.postMessage({ type: 'COLLECTION_UPDATED', at: Date.now() });
    } catch {
      // Ignore closed channel
    }
  }

  private isIndexedDbAvailable(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ITEMS_STORE)) {
          const store = db.createObjectStore(ITEMS_STORE, { keyPath: 'itemId' });
          store.createIndex('compositeKey', 'source.compositeKey', { unique: true });
          store.createIndex('order', 'order', { unique: false });
        }
        if (!db.objectStoreNames.contains(ASSETS_STORE)) {
          db.createObjectStore(ASSETS_STORE, { keyPath: 'storageKey' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
    });
  }

  public async loadAll(): Promise<CollectedMessageItem[]> {
    if (!this.isIndexedDbAvailable()) {
      return Array.from(this.memoryFallbackItems.values()).sort((a, b) => a.order - b.order);
    }

    const db = await this.openDb();
    try {
      const items = await new Promise<CollectedMessageItem[]>((resolve, reject) => {
        const tx = db.transaction(ITEMS_STORE, 'readonly');
        const req = tx.objectStore(ITEMS_STORE).getAll();
        req.onsuccess = () => resolve((req.result as CollectedMessageItem[]) ?? []);
        req.onerror = () => reject(req.error);
      });
      return items.sort((a, b) => a.order - b.order);
    } finally {
      db.close();
    }
  }

  public async getAsset(storageKey: string): Promise<CollectedAssetRecord | undefined> {
    if (!this.isIndexedDbAvailable()) {
      return this.memoryFallbackAssets.get(storageKey);
    }

    const db = await this.openDb();
    try {
      const record = await new Promise<CollectedAssetRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(ASSETS_STORE, 'readonly');
        const req = tx.objectStore(ASSETS_STORE).get(storageKey);
        req.onsuccess = () => resolve(req.result as CollectedAssetRecord | undefined);
        req.onerror = () => reject(req.error);
      });
      if (!record) return undefined;
      // Normalize bytes back into a fresh Uint8Array in case structured clone returned ArrayBufferView
      const bytes =
        record.bytes instanceof Uint8Array
          ? record.bytes
          : new Uint8Array(record.bytes as ArrayBufferLike);
      return { ...record, bytes };
    } finally {
      db.close();
    }
  }

  public async getAssetsByKeys(storageKeys: string[]): Promise<Map<string, CollectedAssetRecord>> {
    const result = new Map<string, CollectedAssetRecord>();
    const unique = Array.from(new Set(storageKeys));
    if (unique.length === 0) return result;

    if (!this.isIndexedDbAvailable()) {
      for (const k of unique) {
        const found = this.memoryFallbackAssets.get(k);
        if (found) result.set(k, found);
      }
      return result;
    }

    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(ASSETS_STORE, 'readonly');
        const store = tx.objectStore(ASSETS_STORE);
        for (const key of unique) {
          const req = store.get(key);
          req.onsuccess = () => {
            const rec = req.result as CollectedAssetRecord | undefined;
            if (rec) {
              const bytes =
                rec.bytes instanceof Uint8Array
                  ? rec.bytes
                  : new Uint8Array(rec.bytes as ArrayBufferLike);
              result.set(key, { ...rec, bytes });
            }
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return result;
    } finally {
      db.close();
    }
  }

  public async addMessages(entries: CollectionAddEntry[]): Promise<CollectionAddResult> {
    if (entries.length === 0) {
      return { added: [], skippedDuplicates: [] };
    }

    const existing = await this.loadAll();
    const existingKeys = new Set(existing.map((i) => i.source.compositeKey));
    let nextOrder = existing.length > 0 ? Math.max(...existing.map((i) => i.order)) + 1 : 0;

    // Preserve original message order within the newly added batch
    const orderedBatch = [...entries].sort((a, b) => a.source.originalIndex - b.source.originalIndex);

    const added: CollectedMessageItem[] = [];
    const skippedDuplicates: CollectionAddEntry['source'][] = [];
    const assetsToPersist: CollectedAssetRecord[] = [];

    for (const entry of orderedBatch) {
      if (existingKeys.has(entry.source.compositeKey)) {
        skippedDuplicates.push(entry.source);
        continue;
      }

      existingKeys.add(entry.source.compositeKey);
      const itemId = `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}-${nextOrder}`;
      const item: CollectedMessageItem = {
        itemId,
        source: entry.source,
        extracted: {
          ...entry.extracted,
          source: entry.source,
        },
        assetKeyMap: entry.assetKeyMap,
        diagnostics: entry.diagnostics,
        previewText: entry.previewText,
        wordCount: entry.wordCount,
        features: entry.features,
        order: nextOrder,
      };
      nextOrder += 1;
      added.push(item);
      for (const asset of entry.assets) {
        assetsToPersist.push(asset);
      }
    }

    if (added.length === 0) {
      return { added, skippedDuplicates };
    }

    if (!this.isIndexedDbAvailable()) {
      for (const asset of assetsToPersist) {
        this.memoryFallbackAssets.set(asset.storageKey, asset);
      }
      for (const item of added) {
        this.memoryFallbackItems.set(item.itemId, item);
      }
      this.notifyChanged();
      return { added, skippedDuplicates };
    }

    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([ITEMS_STORE, ASSETS_STORE], 'readwrite');
        const assetStore = tx.objectStore(ASSETS_STORE);
        const itemStore = tx.objectStore(ITEMS_STORE);

        for (const asset of assetsToPersist) {
          assetStore.put(asset);
        }
        for (const item of added) {
          itemStore.put(item);
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    this.notifyChanged();
    return { added, skippedDuplicates };
  }

  public async removeItem(itemId: string): Promise<void> {
    const items = await this.loadAll();
    const remaining = items
      .filter((i) => i.itemId !== itemId)
      .map((item, idx) => ({ ...item, order: idx }));

    const referencedAssetKeys = new Set<string>();
    for (const item of remaining) {
      for (const key of Object.values(item.assetKeyMap)) {
        referencedAssetKeys.add(key);
      }
    }

    if (!this.isIndexedDbAvailable()) {
      this.memoryFallbackItems.delete(itemId);
      for (const item of remaining) {
        this.memoryFallbackItems.set(item.itemId, item);
      }
      for (const key of Array.from(this.memoryFallbackAssets.keys())) {
        if (!referencedAssetKeys.has(key)) {
          this.memoryFallbackAssets.delete(key);
        }
      }
      this.notifyChanged();
      return;
    }

    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([ITEMS_STORE, ASSETS_STORE], 'readwrite');
        const itemStore = tx.objectStore(ITEMS_STORE);
        const assetStore = tx.objectStore(ASSETS_STORE);

        itemStore.delete(itemId);
        for (const item of remaining) {
          itemStore.put(item);
        }

        // Clean up orphaned binary assets no longer referenced by any collected item
        const keysReq = assetStore.getAllKeys();
        keysReq.onsuccess = () => {
          const allKeys = (keysReq.result as string[]) ?? [];
          for (const key of allKeys) {
            if (!referencedAssetKeys.has(key)) {
              assetStore.delete(key);
            }
          }
        };

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    this.notifyChanged();
  }

  public async reorderItems(orderedItemIds: string[]): Promise<void> {
    const items = await this.loadAll();
    const byId = new Map(items.map((i) => [i.itemId, i]));
    const updated: CollectedMessageItem[] = [];

    orderedItemIds.forEach((id) => {
      const found = byId.get(id);
      if (found) {
        updated.push({ ...found, order: updated.length });
        byId.delete(id);
      }
    });
    // Append any items not explicitly listed so nothing is silently lost
    for (const leftover of byId.values()) {
      updated.push({ ...leftover, order: updated.length });
    }

    if (!this.isIndexedDbAvailable()) {
      for (const item of updated) {
        this.memoryFallbackItems.set(item.itemId, item);
      }
      this.notifyChanged();
      return;
    }

    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(ITEMS_STORE, 'readwrite');
        const store = tx.objectStore(ITEMS_STORE);
        for (const item of updated) {
          store.put(item);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    this.notifyChanged();
  }

  public async clearAll(): Promise<void> {
    if (!this.isIndexedDbAvailable()) {
      this.memoryFallbackItems.clear();
      this.memoryFallbackAssets.clear();
      this.notifyChanged();
      return;
    }

    const db = await this.openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([ITEMS_STORE, ASSETS_STORE], 'readwrite');
        tx.objectStore(ITEMS_STORE).clear();
        tx.objectStore(ASSETS_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    this.notifyChanged();
  }

  public static async deleteDatabase(dbName: string): Promise<void> {
    if (typeof indexedDB === 'undefined') return;
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(dbName);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  }
}
