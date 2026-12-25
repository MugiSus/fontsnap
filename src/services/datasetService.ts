import type { FontDataset } from '../types/font.ts';
import type {
  MapWorkerRequest,
  MapWorkerResponse,
} from '../workers/map.worker.ts';
import { getCachedDataset, saveCachedDataset } from './db.ts';

export const DATASET_VERSION = '5.0.0';
const DATASET_URL = '/data/fonts.json';

export interface LoadedDatasetResult {
  dataset: FontDataset;
  gridIndex: Int32Array;
}

function runWorkerRequest(
  request: MapWorkerRequest,
): Promise<LoadedDatasetResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../workers/map.worker.ts', import.meta.url),
      { type: 'module' },
    );

    const cleanup = () => {
      worker.terminate();
    };

    worker.onmessage = (event: MessageEvent<MapWorkerResponse>) => {
      const msg = event.data;
      if (msg.type === 'dataset-ready') {
        cleanup();
        resolve({ dataset: msg.dataset, gridIndex: msg.gridIndex });
      } else if (msg.type === 'dataset-error') {
        cleanup();
        reject(new Error(msg.message));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || 'Map worker failed'));
    };

    worker.postMessage(request);
  });
}

/**
 * Loads the precomputed Google Fonts dataset off the main thread via Web Worker,
 * using IndexedDB as a persistent cache keyed by dataset version.
 */
export async function loadFontDataset(): Promise<LoadedDatasetResult> {
  const cached = await getCachedDataset(DATASET_VERSION);
  if (cached) {
    return runWorkerRequest({ type: 'index-dataset', dataset: cached });
  }

  const result = await runWorkerRequest({
    type: 'load-dataset',
    url: DATASET_URL,
  });
  void saveCachedDataset(result.dataset);
  return result;
}
