import type { FontDataset } from '../types/font.ts';
import type {
  MapWorkerRequest,
  MapWorkerResponse,
} from '../workers/map.worker.ts';

export interface DatasetWorkerResult {
  dataset: FontDataset;
  gridIndex: Int32Array;
}

type PendingResolver = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

/**
 * Persistent Web Worker client for off-main-thread dataset fetching and grid indexing.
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
  ): Promise<T> {
    const requestId = this.nextRequestId++;
    const worker = this.getWorker();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage(buildRequest(requestId));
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
}

export const mapWorkerClient = new MapWorkerClient();
