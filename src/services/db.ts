import type { FontDataset, FontSelectionKey } from '../types/font.ts';
import { isWeightStep } from '../types/font.ts';

const DB_NAME = 'font-shufflesnap-db';
const DB_VERSION = 3;
const STORE_DATASET = 'dataset';
const STORE_STATE = 'state';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DATASET)) {
        db.createObjectStore(STORE_DATASET);
      }
      if (!db.objectStoreNames.contains(STORE_STATE)) {
        db.createObjectStore(STORE_STATE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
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
    });
  } catch {
    // Ignore storage errors
  }
}
