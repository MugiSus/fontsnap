import type { FontDataset } from '../types/font.ts';
import { getCachedDataset, saveCachedDataset } from './db.ts';
import { mapWorkerClient } from './mapWorkerClient.ts';

export const DATASET_VERSION = '5.2.0';
const DATASET_URL = '/data/fonts.json';

export interface LoadedDatasetResult {
  dataset: FontDataset;
  gridIndex: Int32Array;
}

/**
 * Loads the precomputed Google Fonts dataset off the main thread via persistent
 * Web Worker, using IndexedDB as a persistent cache keyed by dataset version.
 */
export async function loadFontDataset(): Promise<LoadedDatasetResult> {
  const cached = await getCachedDataset(DATASET_VERSION);
  if (cached) {
    return mapWorkerClient.indexDataset(cached);
  }

  const result = await mapWorkerClient.loadDataset(DATASET_URL);
  void saveCachedDataset(result.dataset);
  return result;
}
