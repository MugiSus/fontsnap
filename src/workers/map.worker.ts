import { ShuffleSnapLayout } from '../pipeline/layout/shufflesnap.ts';
import type { Point2D } from '../pipeline/interfaces.ts';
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
    }
  | {
      type: 'shufflesnap';
      requestId: number;
      points: Point2D[];
      cols: number;
      rows: number;
      seed?: number;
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
    }
  | {
      type: 'shufflesnap-done';
      requestId: number;
      cols: number;
      rows: number;
      cells: { col: number; row: number }[];
      gridIndex: Int32Array;
      elapsedMs: number;
    };

const layoutEngine = new ShuffleSnapLayout();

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
    const gridIndex = buildGridIndex(msg.dataset);
    const response: MapWorkerResponse = {
      type: 'dataset-ready',
      requestId: msg.requestId,
      dataset: msg.dataset,
      gridIndex,
    };
    self.postMessage(response, { transfer: [gridIndex.buffer] });
    return;
  }

  if (msg.type === 'shufflesnap') {
    const t0 = performance.now();
    const cells = layoutEngine.layout(msg.points, {
      cols: msg.cols,
      rows: msg.rows,
      seed: msg.seed ?? 0,
      windowSize: 8,
      ratio: Math.SQRT2,
      tol: 1e-12,
      normalize: 'bbox',
    });
    const gridIndex = new Int32Array(msg.cols * msg.rows).fill(-1);
    for (let i = 0; i < cells.length; i++) {
      const { col, row } = cells[i];
      if (col >= 0 && col < msg.cols && row >= 0 && row < msg.rows) {
        gridIndex[row * msg.cols + col] = i;
      }
    }
    const response: MapWorkerResponse = {
      type: 'shufflesnap-done',
      requestId: msg.requestId,
      cols: msg.cols,
      rows: msg.rows,
      cells,
      gridIndex,
      elapsedMs: performance.now() - t0,
    };
    self.postMessage(response, { transfer: [gridIndex.buffer] });
  }
};
