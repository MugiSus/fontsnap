import type { FontDataset } from '../types/font.ts';
import { getCachedDataset, saveCachedDataset } from './db.ts';
import { mapWorkerClient } from './mapWorkerClient.ts';

export const DATASET_VERSION = '5.3.0';
const DATASET_URL = '/data/fonts.json';

export interface LoadedDatasetResult {
  dataset: FontDataset;
  gridIndex: Int32Array;
}

function isValidCachedDataset(value: unknown): value is FontDataset {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<FontDataset>;
  return (
    Array.isArray(candidate.fonts) &&
    typeof candidate.gridCols === 'number' &&
    candidate.gridCols > 0 &&
    typeof candidate.gridRows === 'number' &&
    candidate.gridRows > 0
  );
}

/**
 * Loads the precomputed Google Fonts dataset off the main thread via persistent
 * Web Worker, using IndexedDB as a persistent cache keyed by dataset version.
 */
export async function loadFontDataset(): Promise<LoadedDatasetResult> {
  const cached = await getCachedDataset(DATASET_VERSION);
  if (isValidCachedDataset(cached)) {
    try {
      return await mapWorkerClient.indexDataset(cached);
    } catch {
      // Fall through to fresh network fetch if cached data fails to index
    }
  }

  const result = await mapWorkerClient.loadDataset(DATASET_URL);
  void saveCachedDataset(result.dataset);
  return result;
}
