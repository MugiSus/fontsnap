import { UMAP } from 'umap-js';
import type { DimensionalityReducer, Point2D } from '../interfaces.ts';
import { PCAReducer } from './pca.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface UMAPReducerOptions {
  nNeighbors?: number;
  minDist?: number;
  spread?: number;
  nEpochs?: number;
  pcaPreDims?: number;
  seed?: number;
}

/**
 * Modular 2D UMAP dimensionality reducer backed by `umap-js`.
 * Optionally denoises high-dimensional visual descriptors with PCA first,
 * then produces a neighborhood-preserving 2D embedding normalized to [0, 1]^2.
 */
export class UMAPReducer implements DimensionalityReducer {
  readonly name = 'umap-2d';
  private readonly options: Required<UMAPReducerOptions>;

  constructor(options: UMAPReducerOptions = {}) {
    this.options = {
      nNeighbors: options.nNeighbors ?? 18,
      minDist: options.minDist ?? 0.15,
      spread: options.spread ?? 1.0,
      nEpochs: options.nEpochs ?? 350,
      pcaPreDims: options.pcaPreDims ?? 32,
      seed: options.seed ?? 42,
    };
  }

  project(features: readonly number[][]): Point2D[] {
    const n = features.length;
    if (n === 0) return [];
    if (n < 4) {
      return new PCAReducer().project(features);
    }

    const inputDims = features[0].length;
    const data =
      inputDims > this.options.pcaPreDims
        ? new PCAReducer().reduce(features, this.options.pcaPreDims)
        : features.map((row) => row.slice());

    const umap = new UMAP({
      nComponents: 2,
      nNeighbors: Math.min(this.options.nNeighbors, n - 1),
      minDist: this.options.minDist,
      spread: this.options.spread,
      nEpochs: this.options.nEpochs,
      random: mulberry32(this.options.seed),
    });

    const embedding = umap.fit(data);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < n; i++) {
      const x = embedding[i][0];
      const y = embedding[i][1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }

    const spanX = maxX - minX || 1;
    const spanY = maxY - minY || 1;

    return embedding.map(([x, y]) => ({
      x: (x - minX) / spanX,
      y: (y - minY) / spanY,
    }));
  }
}
