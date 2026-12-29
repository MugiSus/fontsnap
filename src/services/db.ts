import type { FontDataset, FontSelectionKey } from '../types/font.ts';
import { isWeightStep } from '../types/font.ts';

const DB_NAME = 'font-shufflesnap-db';
const DB_VERSION = 4;
const DB_OPEN_TIMEOUT_MS = 2000;
const DB_BLOCKED_TIMEOUT_MS = 300;
const STORE_DATASET = 'dataset';
const STORE_STATE = 'state';
const STORE_GLYPH_TILES = 'glyph_tiles';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
      reject(new Error('IndexedDB is unavailable'));
      return;
    }

    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      clearTimeout(openTimer);
      if (blockedTimer !== null) {
        clearTimeout(blockedTimer);
        blockedTimer = null;
      }
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (dbPromise === promise) {
        dbPromise = null;
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const openTimer = setTimeout(() => {
      fail(new Error('IndexedDB open timed out'));
    }, DB_OPEN_TIMEOUT_MS);

    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      fail(err);
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DATASET)) {
        db.createObjectStore(STORE_DATASET);
      }
      if (!db.objectStoreNames.contains(STORE_STATE)) {
        db.createObjectStore(STORE_STATE);
      }
      if (!db.objectStoreNames.contains(STORE_GLYPH_TILES)) {
        db.createObjectStore(STORE_GLYPH_TILES);
      }
    };
    req.onblocked = () => {
      if (settled || blockedTimer !== null) return;
      blockedTimer = setTimeout(() => {
        fail(new Error('IndexedDB open blocked by another tab'));
      }, DB_BLOCKED_TIMEOUT_MS);
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      clearTimers();
      db.onversionchange = () => {
        db.close();
        if (dbPromise === promise) {
          dbPromise = null;
        }
      };
      db.onclose = () => {
        if (dbPromise === promise) {
          dbPromise = null;
        }
      };
      resolve(db);
    };
    req.onerror = () => {
      fail(req.error ?? new Error('Failed to open IndexedDB'));
    };
  });
  dbPromise = promise;
  return promise;
}

export async function getCachedDataset(
  version: string,
): Promise<FontDataset | null> {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_DATASET, 'readonly');
      const req = tx.objectStore(STORE_DATASET).get(`dataset:${version}`);
      req.onsuccess = () => resolve((req.result as FontDataset) ?? null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveCachedDataset(dataset: FontDataset): Promise<void> {
  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_DATASET, 'readwrite');
      tx.objectStore(STORE_DATASET).put(dataset, `dataset:${dataset.version}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    // Ignore storage quota or private-mode errors gracefully
  }
}

function normalizeHistoryEntry(raw: unknown): FontSelectionKey | null {
  if (typeof raw === 'string') {
    return { fontId: raw, weight: 400 };
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as { fontId?: unknown; weight?: unknown };
    if (
      typeof rec.fontId === 'string' &&
      typeof rec.weight === 'number' &&
      isWeightStep(rec.weight)
    ) {
      return { fontId: rec.fontId, weight: rec.weight };
    }
  }
  return null;
}

export async function getSavedHistory(): Promise<FontSelectionKey[]> {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_STATE, 'readonly');
      const req = tx.objectStore(STORE_STATE).get('history-v2');
      req.onsuccess = () => {
        if (!Array.isArray(req.result)) {
          resolve([]);
          return;
        }
        const parsed: FontSelectionKey[] = [];
        for (const item of req.result) {
          const entry = normalizeHistoryEntry(item);
          if (entry) parsed.push(entry);
        }
        resolve(parsed);
      };
      req.onerror = () => resolve([]);
      tx.onabort = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveHistory(
  entries: readonly FontSelectionKey[],
): Promise<void> {
  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_STATE, 'readwrite');
      tx.objectStore(STORE_STATE).put(
        entries.map((e) => ({ fontId: e.fontId, weight: e.weight })),
        'history-v2',
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    // Ignore storage errors
  }
}

export async function loadGlyphTilesByPrefix(
  prefix: string,
): Promise<Map<string, Uint8Array>> {
  const result = new Map<string, Uint8Array>();
  try {
    const db = await openDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_GLYPH_TILES, 'readonly');
      const store = tx.objectStore(STORE_GLYPH_TILES);
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      // Use getAllKeys + getAll (2 IPC roundtrips instead of N sequential openCursor hops,
      // which is 10-20x faster on iOS/iPadOS WebKit IndexedDB).
      const keysReq = store.getAllKeys(range);
      const valsReq = store.getAll(range);
      let keys: IDBValidKey[] | null = null;
      let vals: unknown[] | null = null;

      const tryAssemble = () => {
        if (keys === null || vals === null) return;
        const len = Math.min(keys.length, vals.length);
        for (let i = 0; i < len; i++) {
          const key = keys[i];
          const val = vals[i];
          if (typeof key === 'string') {
            if (val instanceof Uint8Array) {
              result.set(key, val);
            } else if (val instanceof ArrayBuffer) {
              result.set(key, new Uint8Array(val));
            }
          }
        }
        resolve();
      };

      keysReq.onsuccess = () => {
        keys = keysReq.result;
        tryAssemble();
      };
      valsReq.onsuccess = () => {
        vals = valsReq.result;
        tryAssemble();
      };
      keysReq.onerror = () => resolve();
      valsReq.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Ignore storage errors
  }
  return result;
}

export async function saveGlyphTilesBatch(
  entries: ReadonlyArray<readonly [string, Uint8Array]>,
): Promise<void> {
  if (entries.length === 0) return;
  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_GLYPH_TILES, 'readwrite');
      const store = tx.objectStore(STORE_GLYPH_TILES);
      for (let i = 0; i < entries.length; i++) {
        const [key, data] = entries[i];
        store.put(data, key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    // Ignore storage quota or private-mode errors gracefully
  }
}

export async function pruneGlyphTilesOutsideVersion(
  activePrefix: string,
): Promise<void> {
  try {
    const db = await openDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_GLYPH_TILES, 'readwrite');
      const store = tx.objectStore(STORE_GLYPH_TILES);
      const req = store.openKeyCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const key = cursor.key;
        if (typeof key === 'string' && !key.startsWith(activePrefix)) {
          store.delete(key);
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Ignore storage errors
  }
}
