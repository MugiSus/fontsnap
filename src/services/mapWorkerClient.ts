import type { Point2D } from '../pipeline/interfaces.ts';
import type { FontDataset } from '../types/font.ts';
import type {
  MapWorkerRequest,
  MapWorkerResponse,
} from '../workers/map.worker.ts';

export interface ShuffleSnapWorkerResult {
  cols: number;
  rows: number;
  cells: { col: number; row: number }[];
  gridIndex: Int32Array;
  elapsedMs: number;
}

export interface GlyphShuffleSnapWorkerResult {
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
}

export interface DatasetWorkerResult {
  dataset: FontDataset;
  gridIndex: Int32Array;
}

type PendingResolver = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

/**
 * Persistent Web Worker client shared across dataset loading, script-filtered
 * ShuffleSnap, and live glyph-bitmap HOG+UMAP+AHC+ShuffleSnap recomputation.
 */
class MapWorkerClient {
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private pending = new Map<number, PendingResolver>();

  private getWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(
      new URL('../workers/map.worker.ts', import.meta.url),
      { type: 'module' },
    );

    worker.onmessage = (event: MessageEvent<MapWorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.requestId);
      if (!entry) return;
      this.pending.delete(msg.requestId);

      if (msg.type === 'dataset-error') {
        entry.reject(new Error(msg.message));
      } else if (msg.type === 'dataset-ready') {
        entry.resolve({
          dataset: msg.dataset,
          gridIndex: msg.gridIndex,
        } satisfies DatasetWorkerResult);
      } else if (msg.type === 'shufflesnap-done') {
        entry.resolve({
          cols: msg.cols,
          rows: msg.rows,
          cells: msg.cells,
          gridIndex: msg.gridIndex,
          elapsedMs: msg.elapsedMs,
        } satisfies ShuffleSnapWorkerResult);
      } else if (msg.type === 'glyph-shufflesnap-done') {
        entry.resolve({
          cols: msg.cols,
          rows: msg.rows,
          cells: msg.cells,
          gridIndex: msg.gridIndex,
          points: msg.points,
          clusterIds: msg.clusterIds,
          clusterAngles: msg.clusterAngles,
          clusterColors: msg.clusterColors,
          clusterCssColors: msg.clusterCssColors,
          clusterLabels: msg.clusterLabels,
          elapsedMs: msg.elapsedMs,
        } satisfies GlyphShuffleSnapWorkerResult);
      }
    };

    const failPending = (message: string) => {
      const error = new Error(message);
      for (const [, entry] of this.pending) {
        entry.reject(error);
      }
      this.pending.clear();
      worker.terminate();
      this.worker = null;
    };

    worker.onerror = (err) => {
      failPending(err.message || 'Map worker failed');
    };

    worker.onmessageerror = () => {
      failPending('Map worker message deserialization failed');
    };

    this.worker = worker;
    return worker;
  }

  private send<T>(
    buildRequest: (requestId: number) => MapWorkerRequest,
    transfer?: Transferable[],
  ): Promise<T> {
    const requestId = this.nextRequestId++;
    const worker = this.getWorker();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (transfer && transfer.length > 0) {
        worker.postMessage(buildRequest(requestId), transfer);
      } else {
        worker.postMessage(buildRequest(requestId));
      }
    });
  }

  loadDataset(url: string): Promise<DatasetWorkerResult> {
    return this.send<DatasetWorkerResult>((requestId) => ({
      type: 'load-dataset',
      requestId,
      url,
    }));
  }

  indexDataset(dataset: FontDataset): Promise<DatasetWorkerResult> {
    return this.send<DatasetWorkerResult>((requestId) => ({
      type: 'index-dataset',
      requestId,
      dataset,
    }));
  }

  runShuffleSnap(
    points: Point2D[],
    cols: number,
    rows: number,
    seed = 0,
  ): Promise<ShuffleSnapWorkerResult> {
    return this.send<ShuffleSnapWorkerResult>((requestId) => ({
      type: 'shufflesnap',
      requestId,
      points,
      cols,
      rows,
      seed,
    }));
  }

  runGlyphShuffleSnap(
    bitmaps: Uint8Array,
    fontCount: number,
    tileSize: number,
    cols: number,
    rows: number,
    seed = 0,
  ): Promise<GlyphShuffleSnapWorkerResult> {
    return this.send<GlyphShuffleSnapWorkerResult>(
      (requestId) => ({
        type: 'glyph-shufflesnap',
        requestId,
        bitmaps,
        fontCount,
        tileSize,
        cols,
        rows,
        seed,
      }),
      [bitmaps.buffer],
    );
  }
}

export const mapWorkerClient = new MapWorkerClient();
