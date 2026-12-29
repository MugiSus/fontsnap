import type { Point2D } from '../interfaces.ts';
import { PCAReducer } from './pca.ts';

export interface ProcrustesOptions {
  /** Optional non-negative weights per anchor pair (defaults to uniform). */
  weights?: readonly number[];
  /** Allow reflection (det = -1) in addition to rotation (det = +1). Default true. */
  allowReflection?: boolean;
  /** Allow isotropic scaling. Default false (rigid orthogonal transform). */
  allowScale?: boolean;
}

/**
 * Canonical semantic compass anchors in [0, 1]^2 for typographic categories.
 * Used to remove UMAP's arbitrary rotation/reflection indeterminacy across
 * random seeds, weight slices, and dataset refreshes without distorting
 * pairwise distances.
 */
export const CANONICAL_STYLE_COMPASS: Readonly<Record<string, Point2D>> = {
  'sans-serif': { x: 0.22, y: 0.55 },
  display: { x: 0.48, y: 0.25 },
  handwriting: { x: 0.82, y: 0.2 },
  monospace: { x: 0.78, y: 0.55 },
  serif: { x: 0.72, y: 0.85 },
};

export function columnMoments(features: readonly number[][]) {
  const n = features.length;
  if (n === 0) throw new Error('Missing standardization reference');
  return features[0].map((_, col) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += features[i][col];
    const mean = sum / n;

    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const diff = features[i][col] - mean;
      varSum += diff * diff;
    }
    return { mean, std: Math.sqrt(varSum / n) };
  });
}

/** Use the fitted population moments when projecting another set of faces. */
export function standardizeFeatureColumns(
  features: readonly number[][],
  reference: readonly number[][] = features,
): number[][] {
  if (!features.length) return [];
  const moments = columnMoments(reference);
  return features.map((row) =>
    row.map((x, j) => {
      const { mean, std } = moments[j];
      return std > 1e-12 ? (x - mean) / std : 0;
    }),
  );
}

/**
 * Exact closed-form 2x2 Orthogonal Procrustes alignment on weighted centered anchors.
 * Fits p' = s * R * (p - mean(p)) + mean(q) minimizing weighted squared error
 * between `sourceAnchors` and `targetAnchors`, then transforms `allPoints`.
 */
export function alignProcrustes2D(
  allPoints: readonly Point2D[],
  sourceAnchors: readonly Point2D[],
  targetAnchors: readonly Point2D[],
  options: ProcrustesOptions = {},
): Point2D[] {
  const m = Math.min(sourceAnchors.length, targetAnchors.length);
  if (allPoints.length === 0 || m === 0) {
    return allPoints.map((p) => ({ x: p.x, y: p.y }));
  }

  const allowReflection = options.allowReflection ?? true;
  const allowScale = options.allowScale ?? false;
  const weights = options.weights;

  let sumW = 0;
  let meanPX = 0;
  let meanPY = 0;
  let meanQX = 0;
  let meanQY = 0;

  for (let i = 0; i < m; i++) {
    const w = weights ? Math.max(0, weights[i] ?? 0) : 1;
    if (w === 0) continue;
    sumW += w;
    meanPX += w * sourceAnchors[i].x;
    meanPY += w * sourceAnchors[i].y;
    meanQX += w * targetAnchors[i].x;
    meanQY += w * targetAnchors[i].y;
  }

  if (sumW <= 1e-12) {
    return allPoints.map((p) => ({ x: p.x, y: p.y }));
  }

  meanPX /= sumW;
  meanPY /= sumW;
  meanQX /= sumW;
  meanQY /= sumW;

  let h00 = 0;
  let h01 = 0;
  let h10 = 0;
  let h11 = 0;
  let denom = 0;

  for (let i = 0; i < m; i++) {
    const w = weights ? Math.max(0, weights[i] ?? 0) : 1;
    if (w === 0) continue;
    const px = sourceAnchors[i].x - meanPX;
    const py = sourceAnchors[i].y - meanPY;
    const qx = targetAnchors[i].x - meanQX;
    const qy = targetAnchors[i].y - meanQY;
    h00 += w * px * qx;
    h01 += w * px * qy;
    h10 += w * py * qx;
    h11 += w * py * qy;
    denom += w * (px * px + py * py);
  }

  // Optimal rotation (det = +1): R = [[c, -s], [s, c]]
  const aPos = h00 + h11;
  const bPos = h01 - h10;
  const sPos = Math.hypot(aPos, bPos);
  const thetaPos = Math.atan2(bPos, aPos);

  // Optimal reflection (det = -1): R = [[c, s], [s, -c]]
  const aNeg = h00 - h11;
  const bNeg = h01 + h10;
  const sNeg = Math.hypot(aNeg, bNeg);
  const phiNeg = Math.atan2(bNeg, aNeg);

  let r00: number;
  let r01: number;
  let r10: number;
  let r11: number;
  let sBest: number;

  if (!allowReflection || sPos >= sNeg) {
    const c = Math.cos(thetaPos);
    const s = Math.sin(thetaPos);
    r00 = c;
    r01 = -s;
    r10 = s;
    r11 = c;
    sBest = sPos;
  } else {
    const c = Math.cos(phiNeg);
    const s = Math.sin(phiNeg);
    r00 = c;
    r01 = s;
    r10 = s;
    r11 = -c;
    sBest = sNeg;
  }

  const scale = allowScale && denom > 1e-12 ? sBest / denom : 1;

  return allPoints.map((p) => {
    const dx = p.x - meanPX;
    const dy = p.y - meanPY;
    return {
      x: scale * (r00 * dx + r01 * dy) + meanQX,
      y: scale * (r10 * dx + r11 * dy) + meanQY,
    };
  });
}

/**
 * Rigidly rotates/reflects a 2D embedding so category centroids align with
 * `CANONICAL_STYLE_COMPASS`, preserving all pairwise distances verbatim.
 */
export function orientToStyleCompass(
  points: readonly Point2D[],
  categories: readonly string[],
): Point2D[] {
  const n = Math.min(points.length, categories.length);
  if (n === 0) return [];

  const stats = new Map<string, { sx: number; sy: number; count: number }>();
  for (let i = 0; i < n; i++) {
    const cat = categories[i];
    if (!(cat in CANONICAL_STYLE_COMPASS)) continue;
    let entry = stats.get(cat);
    if (!entry) {
      entry = { sx: 0, sy: 0, count: 0 };
      stats.set(cat, entry);
    }
    entry.sx += points[i].x;
    entry.sy += points[i].y;
    entry.count += 1;
  }

  if (stats.size < 2) {
    return points.map((p) => ({ x: p.x, y: p.y }));
  }

  const sourceAnchors: Point2D[] = [];
  const targetAnchors: Point2D[] = [];
  const weights: number[] = [];

  for (const [cat, entry] of stats.entries()) {
    sourceAnchors.push({
      x: entry.sx / entry.count,
      y: entry.sy / entry.count,
    });
    targetAnchors.push(CANONICAL_STYLE_COMPASS[cat]);
    weights.push(Math.sqrt(entry.count));
  }

  return alignProcrustes2D(points, sourceAnchors, targetAnchors, {
    weights,
    allowReflection: true,
    allowScale: false,
  });
}

/**
 * Computes a deterministic, style-compass-oriented 2D PCA warm start
 * for UMAP initialization.
 */
export function computeStyleHintedInit(
  features: readonly number[][],
  categories: readonly string[],
): Point2D[] {
  if (features.length === 0) return [];
  const reduced = new PCAReducer().reduce(features, 2);
  const pcaPoints: Point2D[] = reduced.map((row) => ({
    x: row[0] ?? 0,
    y: row[1] ?? 0,
  }));
  return orientToStyleCompass(pcaPoints, categories);
}

/**
 * Zero-centers and isotropically scales points so RMS distance from centroid
 * equals `targetRmsRadius` (preserving aspect ratio and relative distances).
 */
export function scalePointsIsotropic(
  points: readonly Point2D[],
  targetRmsRadius = 4.0,
): Point2D[] {
  const n = points.length;
  if (n === 0) return [];

  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += points[i].x;
    meanY += points[i].y;
  }
  meanX /= n;
  meanY /= n;

  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const dx = points[i].x - meanX;
    const dy = points[i].y - meanY;
    sumSq += dx * dx + dy * dy;
  }

  const rms = Math.sqrt(sumSq / n);
  if (rms <= 1e-12) {
    return points.map(() => ({ x: 0, y: 0 }));
  }
  const scale = targetRmsRadius / rms;
  return points.map((p) => ({
    x: (p.x - meanX) * scale,
    y: (p.y - meanY) * scale,
  }));
}

/**
 * Normalizes x and y coordinates independently to [0, 1]^2.
 */
export function normalizePointsUnitSquare(
  points: readonly Point2D[],
): Point2D[] {
  const n = points.length;
  if (n === 0) return [];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < n; i++) {
    const { x, y } = points[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;

  return points.map((p) => ({
    x: (p.x - minX) / spanX,
    y: (p.y - minY) / spanY,
  }));
}
