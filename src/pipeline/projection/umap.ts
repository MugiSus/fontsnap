import { UMAP } from 'umap-js';
import type { DimensionalityReducer, Point2D } from '../interfaces.ts';
import { PCAReducer } from './pca.ts';
import {
  alignProcrustes2D,
  normalizePointsUnitSquare,
  scalePointsIsotropic,
  standardizeFeatureColumns,
} from './styleHinting.ts';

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

export interface UMAPHintOptions {
  /** Optional warm-start initial coordinates (isotropically scaled to initScale). */
  initPoints?: readonly Point2D[];
  /** Optional soft-anchor target coordinates for AlignedUMAP-style hinting. */
  anchorPoints?: readonly Point2D[];
  /** Per-epoch pull strength toward anchorPoints (decayed linearly by 1 - epoch/nEpochs). Default 0. */
  anchorStrength?: number;
  /** Optional post-optimization rigid Procrustes alignment targets (same length as features). */
  postAlignAnchors?: readonly Point2D[];
  /** Allow reflection during postAlignAnchors Procrustes. Default true. */
  postAlignAllowReflection?: boolean;
  /** Target RMS radius when scaling init/anchor points into UMAP space. Default 4.0. */
  initScale?: number;
  /** Standardize feature columns (z-score) before UMAP. Default false (caller controls). */
  standardize?: boolean;
}

export interface UMAPProjectionResult {
  points: Point2D[];
  rawPoints: Point2D[];
}

export interface UMAPFittedModel extends UMAPProjectionResult {
  transform(
    newFeatures: readonly number[][],
    options?: { standardize?: boolean },
  ): UMAPProjectionResult;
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
    return normalizePointsUnitSquare(embedding.map(([x, y]) => ({ x, y })));
  }

  /**
   * Runs UMAP with optional warm-start initialization, linearly decayed
   * soft-anchor pulling, and post-optimization Orthogonal Procrustes alignment.
   */
  projectWithHints(
    features: readonly number[][],
    hints: UMAPHintOptions = {},
  ): UMAPProjectionResult {
    const { points, rawPoints } = this.fitAndTransformModel(features, hints);
    return { points, rawPoints };
  }

  /**
   * Fits a hinted UMAP model and exposes `transform()` for out-of-sample
   * projection into the fitted 2D embedding space.
   */
  fitAndTransformModel(
    baseFeatures: readonly number[][],
    hints: UMAPHintOptions = {},
  ): UMAPFittedModel {
    const n = baseFeatures.length;
    if (n === 0) {
      return {
        points: [],
        rawPoints: [],
        transform: () => ({ points: [], rawPoints: [] }),
      };
    }
    if (n < 4) {
      const fallback = new PCAReducer().project(baseFeatures);
      return {
        points: fallback,
        rawPoints: fallback.map((p) => ({ ...p })),
        transform: (newFeatures) => {
          const pts = new PCAReducer().project(newFeatures);
          return { points: pts, rawPoints: pts.map((p) => ({ ...p })) };
        },
      };
    }

    const standardize = hints.standardize ?? false;
    const prepared = standardize
      ? standardizeFeatureColumns(baseFeatures)
      : baseFeatures.map((row) => row.slice());
    const inputDims = prepared[0].length;
    const usePcaPre = inputDims > this.options.pcaPreDims;
    const data = usePcaPre
      ? new PCAReducer().reduce(prepared, this.options.pcaPreDims)
      : prepared;

    const umap = new UMAP({
      nComponents: 2,
      nNeighbors: Math.min(this.options.nNeighbors, n - 1),
      minDist: this.options.minDist,
      spread: this.options.spread,
      nEpochs: this.options.nEpochs,
      random: mulberry32(this.options.seed),
    });

    const totalEpochs = umap.initializeFit(data);
    const emb = umap.getEmbedding();
    const initScale = hints.initScale ?? 4.0;

    if (hints.initPoints && hints.initPoints.length === n) {
      const scaledInit = scalePointsIsotropic(hints.initPoints, initScale);
      for (let i = 0; i < n; i++) {
        emb[i][0] = scaledInit[i].x;
        emb[i][1] = scaledInit[i].y;
      }
    }

    const anchorStrength = hints.anchorStrength ?? 0;
    const scaledAnchors =
      hints.anchorPoints &&
      hints.anchorPoints.length === n &&
      anchorStrength > 0
        ? scalePointsIsotropic(hints.anchorPoints, initScale)
        : null;

    for (let epoch = 0; epoch < totalEpochs; epoch++) {
      umap.step();
      if (scaledAnchors) {
        const pull = anchorStrength * (1 - epoch / totalEpochs);
        if (pull > 0) {
          for (let i = 0; i < n; i++) {
            emb[i][0] += pull * (scaledAnchors[i].x - emb[i][0]);
            emb[i][1] += pull * (scaledAnchors[i].y - emb[i][1]);
          }
        }
      }
    }

    let rawPoints: Point2D[] = emb.map(([x, y]) => ({ x, y }));
    if (hints.postAlignAnchors && hints.postAlignAnchors.length === n) {
      rawPoints = alignProcrustes2D(
        rawPoints,
        rawPoints,
        hints.postAlignAnchors,
        {
          allowReflection: hints.postAlignAllowReflection ?? true,
          allowScale: true,
        },
      );
    }

    const points = normalizePointsUnitSquare(rawPoints);

    return {
      points,
      rawPoints,
      transform: (newFeatures, transformOptions) => {
        if (newFeatures.length === 0) {
          return { points: [], rawPoints: [] };
        }
        const doStd = transformOptions?.standardize ?? standardize;
        const prepNew = doStd
          ? standardizeFeatureColumns(newFeatures, baseFeatures)
          : newFeatures.map((row) => row.slice());
        // umap-js v1.4.0 uses `this.nEpochs / 3` and checks `epochCompleted === nEpochs`
        // (strict float equality), which infinite-loops when `nEpochs` is not divisible by 3.
        const safeTransformEpochs = Math.max(
          3,
          Math.round(this.options.nEpochs / 3) * 3,
        );
        const origEpochs = this.options.nEpochs;
        Object.assign(umap, { nEpochs: safeTransformEpochs });
        let transformed: number[][];
        try {
          transformed = umap.transform(prepNew);
        } finally {
          Object.assign(umap, { nEpochs: origEpochs });
        }
        const tRaw = transformed.map(([x, y]) => ({ x, y }));
        return {
          rawPoints: tRaw,
          points: normalizePointsUnitSquare(tRaw),
        };
      },
    };
  }
}
