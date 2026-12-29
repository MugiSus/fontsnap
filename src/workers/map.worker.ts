import type { FontDataset } from '../types/font.ts';

export type MapWorkerRequest =
  | {
      type: 'load-dataset';
      requestId: number;
      url: string;
    }
  | {
      type: 'index-dataset';
      requestId: number;
      dataset: FontDataset;
    };

export type MapWorkerResponse =
  | {
      type: 'dataset-ready';
      requestId: number;
      dataset: FontDataset;
      gridIndex: Int32Array;
    }
  | {
      type: 'dataset-error';
      requestId: number;
      message: string;
    };

function buildGridIndex(dataset: FontDataset): Int32Array {
  const { gridCols, gridRows, fonts } = dataset;
  const gridIndex = new Int32Array(gridCols * gridRows).fill(-1);
  for (let i = 0; i < fonts.length; i++) {
    const f = fonts[i];
    if (
      f.gridX >= 0 &&
      f.gridX < gridCols &&
      f.gridY >= 0 &&
      f.gridY < gridRows
    ) {
      gridIndex[f.gridY * gridCols + f.gridX] = i;
    }
  }
  return gridIndex;
}

self.onmessage = async (event: MessageEvent<MapWorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'load-dataset') {
    try {
      const res = await fetch(msg.url);
      if (!res.ok) {
        throw new Error(`Failed to fetch font dataset (HTTP ${res.status})`);
      }
      const dataset = (await res.json()) as FontDataset;
      const gridIndex = buildGridIndex(dataset);
      const response: MapWorkerResponse = {
        type: 'dataset-ready',
        requestId: msg.requestId,
        dataset,
        gridIndex,
      };
      self.postMessage(response, { transfer: [gridIndex.buffer] });
    } catch (err) {
      const response: MapWorkerResponse = {
        type: 'dataset-error',
        requestId: msg.requestId,
        message: err instanceof Error ? err.message : 'Unknown worker error',
      };
      self.postMessage(response);
    }
    return;
  }

  if (msg.type === 'index-dataset') {
    try {
      const gridIndex = buildGridIndex(msg.dataset);
      const response: MapWorkerResponse = {
        type: 'dataset-ready',
        requestId: msg.requestId,
        dataset: msg.dataset,
        gridIndex,
      };
      self.postMessage(response, { transfer: [gridIndex.buffer] });
    } catch (err) {
      const response: MapWorkerResponse = {
        type: 'dataset-error',
        requestId: msg.requestId,
        message: err instanceof Error ? err.message : 'Unknown worker error',
      };
      self.postMessage(response);
    }
  }
};
