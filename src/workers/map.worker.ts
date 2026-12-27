import { runAHC } from '../pipeline/clustering/ahc.ts';
import { labelLiveGlyphClusters } from '../pipeline/clustering/clusterLabeler.ts';
import { HOGGlyphFeatureExtractor } from '../pipeline/features/hogGlyphExtractor.ts';
import type { GlyphFeatureInput } from '../pipeline/features/hogGlyphExtractor.ts';
import type { Point2D } from '../pipeline/interfaces.ts';
import { ShuffleSnapLayout } from '../pipeline/layout/shufflesnap.ts';
import { PCAReducer } from '../pipeline/projection/pca.ts';
import { UMAPReducer } from '../pipeline/projection/umap.ts';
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
    }
  | {
      type: 'glyph-shufflesnap';
      requestId: number;
      bitmaps: Uint8Array;
      fontCount: number;
      tileSize: number;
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
    }
  | {
      type: 'glyph-shufflesnap-done';
      requestId: number;
      cols: number;
      rows: number;
      cells: { col: number; row: number }[];
      gridIndex: Int32Array;
      points: Point2D[];
      clusterIds: Int32Array;
      clusterAngles: Float64Array;
      clusterColors: [number, number, number][];
      clusterCssColors: string[];
      clusterLabels: string[];
      elapsedMs: number;
    };

const layoutEngine = new ShuffleSnapLayout();
const hogExtractor = new HOGGlyphFeatureExtractor();
const pcaReducer = new PCAReducer();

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
    return;
  }

  if (msg.type === 'glyph-shufflesnap') {
    const t0 = performance.now();
    const { bitmaps, fontCount, tileSize, cols, rows } = msg;
    const pixelsPerTile = tileSize * tileSize;

    const inputs: GlyphFeatureInput[] = Array.from({ length: fontCount });
    for (let i = 0; i < fontCount; i++) {
      const data = new Float32Array(pixelsPerTile);
      const offset = i * pixelsPerTile;
      for (let p = 0; p < pixelsPerTile; p++) {
        data[p] = bitmaps[offset + p] / 255;
      }
      inputs[i] = {
        glyphs: [{ width: tileSize, height: tileSize, data }],
      };
    }

    const features = hogExtractor.extract(inputs);
    const reduced = fontCount >= 4 ? pcaReducer.reduce(features, 24) : features;

    const umap = new UMAPReducer({
      nNeighbors: Math.min(15, Math.max(2, fontCount - 1)),
      minDist: 0.12,
      nEpochs: 160,
      pcaPreDims: 24,
      seed: 42,
    });
    const points = umap.project(reduced);

    // Preserve PCA variance weighting (do not re-z-score PCs) and form cohesive glyph clusters
    const targetClusters =
      fontCount <= 2
        ? fontCount
        : Math.max(3, Math.min(80, Math.round(Math.sqrt(fontCount) * 1.3)));
    const ahc = runAHC(reduced, {
      enableZScoring: false,
      method: 'complete',
      distanceThreshold: 0,
      targetClusterCount: targetClusters,
    });
    const clusterLabels = labelLiveGlyphClusters(
      ahc.labels,
      inputs.map((inp) => inp.glyphs[0]),
    );

    const cells = layoutEngine.layout(points, {
      cols,
      rows,
      seed: msg.seed ?? 0,
      windowSize: 8,
      ratio: Math.SQRT2,
      tol: 1e-12,
      normalize: 'bbox',
    });

    const gridIndex = new Int32Array(cols * rows).fill(-1);
    for (let i = 0; i < cells.length; i++) {
      const { col, row } = cells[i];
      if (col >= 0 && col < cols && row >= 0 && row < rows) {
        gridIndex[row * cols + col] = i;
      }
    }

    const response: MapWorkerResponse = {
      type: 'glyph-shufflesnap-done',
      requestId: msg.requestId,
      cols,
      rows,
      cells,
      gridIndex,
      points,
      clusterIds: ahc.labels,
      clusterAngles: ahc.colorAngles,
      clusterColors: ahc.rgbColors,
      clusterCssColors: ahc.cssColors,
      clusterLabels,
      elapsedMs: performance.now() - t0,
    };
    self.postMessage(response, {
      transfer: [gridIndex.buffer, ahc.labels.buffer, ahc.colorAngles.buffer],
    });
  }
};
