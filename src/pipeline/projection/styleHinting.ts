import { EigenvalueDecomposition, Matrix } from 'ml-matrix';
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

export interface CanonicalAttributeAxesConfig {
  /** Attribute aligned with +y (bottom / south in screen coordinates). */
  readonly verticalPositive: string;
  /** Attribute aligned with +x (right / east in screen coordinates). */
  readonly horizontalPositive: string;
}

/**
 * Default sign-fixing attributes for label-free 2D PCA canonicalization.
 * Uses only the embedding's own attribute matrix (no external category labels).
 */
export const CANONICAL_ATTRIBUTE_AXES: CanonicalAttributeAxesConfig = {
  verticalPositive: 'formal',
  horizontalPositive: 'delicate',
};

function dotProduct(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function resolveSignFixIndex(
  eigenvector: readonly number[],
  attributeNames: readonly string[],
  preferredAttribute: string,
): number {
  const preferredIdx = attributeNames.indexOf(preferredAttribute);
  if (preferredIdx >= 0 && Math.abs(eigenvector[preferredIdx] ?? 0) > 1e-12) {
    return preferredIdx;
  }
  let best = 0;
  for (let i = 1; i < eigenvector.length; i++) {
    if (Math.abs(eigenvector[i]) > Math.abs(eigenvector[best])) best = i;
  }
  return best;
}

/**
 * Computes a deterministic, external-label-free 2D PCA reference layout from
 * z-score standardized attribute features. PC1 maps to y (vertical) and PC2
 * maps to x (horizontal), with sign ambiguity fixed via `config`.
 */
export function computeCanonicalAttributePca2D(
  features: readonly number[][],
  attributeNames: readonly string[],
  config: CanonicalAttributeAxesConfig = CANONICAL_ATTRIBUTE_AXES,
): Point2D[] {
  const n = features.length;
  if (n === 0) return [];
  const dim = features[0]?.length ?? 0;
  if (n < 2 || dim < 2) return features.map(() => ({ x: 0, y: 0 }));

  const standardized = standardizeFeatureColumns(features);
  const mat = new Matrix(standardized);
  const cov = mat.transpose().mmul(mat).div(n);
  const eig = new EigenvalueDecomposition(cov, { assumeSymmetric: true });
  const values = eig.realEigenvalues;
  const order = values.map((_, i) => i).sort((a, b) => values[b] - values[a]);

  const v1 = eig.eigenvectorMatrix.getColumn(order[0]);
  const v2 = eig.eigenvectorMatrix.getColumn(order[1]);
  const s1Idx = resolveSignFixIndex(
    v1,
    attributeNames,
    config.verticalPositive,
  );
  const s2Idx = resolveSignFixIndex(
    v2,
    attributeNames,
    config.horizontalPositive,
  );
  const s1 = Math.sign(v1[s1Idx] ?? 0) || 1;
  const s2 = Math.sign(v2[s2Idx] ?? 0) || 1;

  return standardized.map((row) => ({
    x: dotProduct(row, v2) * s2,
    y: dotProduct(row, v1) * s1,
  }));
}

/**
 * Rigidly rotates/reflects a 2D embedding to align with sign-fixed standardized
 * 2D PCA of the embedding's own attribute matrix. Requires no external labels
 * and preserves all pairwise distances verbatim.
 */
export function orientToCanonicalAttributePca(
  points: readonly Point2D[],
  features: readonly number[][],
  attributeNames: readonly string[],
  config: CanonicalAttributeAxesConfig = CANONICAL_ATTRIBUTE_AXES,
): Point2D[] {
  const n = Math.min(points.length, features.length);
  if (n < 2) return points.map((p) => ({ x: p.x, y: p.y }));
  const pcaRef = computeCanonicalAttributePca2D(
    features.slice(0, n),
    attributeNames,
    config,
  );
  return alignProcrustes2D(points, points.slice(0, n), pcaRef, {
    allowReflection: true,
    allowScale: false,
  });
}

export interface AttributeGradient2D {
  readonly x: number;
  readonly y: number;
  readonly r2: number;
}

/**
 * Estimates the OLS linear gradient direction of a scalar attribute across a 2D
 * embedding (`score ~ b0 + bx*(x - meanX) + by*(y - meanY)`).
 */
export function computeAttributeGradient2D(
  points: readonly Point2D[],
  scores: readonly number[],
): AttributeGradient2D {
  const n = Math.min(points.length, scores.length);
  if (n < 3) return { x: 0, y: -1, r2: 0 };
  let meanX = 0,
    meanY = 0,
    meanV = 0;
  for (let i = 0; i < n; i++) {
    meanX += points[i].x;
    meanY += points[i].y;
    meanV += scores[i];
  }
  meanX /= n;
  meanY /= n;
  meanV /= n;
  let sxx = 0,
    syy = 0,
    sxy = 0,
    sxv = 0,
    syv = 0;
  for (let i = 0; i < n; i++) {
    const dx = points[i].x - meanX;
    const dy = points[i].y - meanY;
    const dv = scores[i] - meanV;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
    sxv += dx * dv;
    syv += dy * dv;
  }
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) <= 1e-12) return { x: 0, y: -1, r2: 0 };
  const bx = (syy * sxv - sxy * syv) / det;
  const by = (sxx * syv - sxy * sxv) / det;
  const norm = Math.hypot(bx, by);
  if (norm <= 1e-12) return { x: 0, y: -1, r2: 0 };
  let ssTot = 0,
    ssRes = 0;
  for (let i = 0; i < n; i++) {
    const dv = scores[i] - meanV;
    const pred = bx * (points[i].x - meanX) + by * (points[i].y - meanY);
    ssTot += dv * dv;
    ssRes += (dv - pred) ** 2;
  }
  return {
    x: bx / norm,
    y: by / norm,
    r2: ssTot > 1e-12 ? 1 - ssRes / ssTot : 0,
  };
}

/**
 * Rigidly rotates/reflects a 2D embedding so the OLS gradient of `northScores`
 * points to screen north (0, -1), then reflects horizontally if the OLS
 * gradient of `eastScores` points west (x < 0).
 */
export function orientByAttributeGradients(
  points: readonly Point2D[],
  northScores: readonly number[],
  eastScores: readonly number[],
): Point2D[] {
  if (points.length < 3) return points.map((p) => ({ x: p.x, y: p.y }));
  const northGrad = computeAttributeGradient2D(points, northScores);
  const rot = -Math.PI / 2 - Math.atan2(northGrad.y, northGrad.x);
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const rotated = points.map((p) => ({
    x: c * p.x - s * p.y,
    y: s * p.x + c * p.y,
  }));
  const eastGrad = computeAttributeGradient2D(rotated, eastScores);
  return eastGrad.x < 0 ? rotated.map((p) => ({ x: -p.x, y: p.y })) : rotated;
}

export interface AttributeGradientAxesConfig {
  readonly northPositive: readonly string[];
  readonly northNegative: readonly string[];
  readonly eastPositive: readonly string[];
  readonly eastNegative: readonly string[];
}

/**
 * Default semantic axes for external-label-free 2-axis OLS gradient orientation.
 * North aligns with playful - formal; East aligns with delicate - strong.
 */
export const CANONICAL_GRADIENT_AXES: AttributeGradientAxesConfig = {
  northPositive: ['playful'],
  northNegative: ['formal'],
  eastPositive: ['delicate'],
  eastNegative: ['strong'],
};

function combineStandardizedScores(
  standardized: readonly number[][],
  attributeNames: readonly string[],
  positive: readonly string[],
  negative: readonly string[],
): number[] {
  const posIdx = positive
    .map((name) => attributeNames.indexOf(name))
    .filter((i) => i >= 0);
  const negIdx = negative
    .map((name) => attributeNames.indexOf(name))
    .filter((i) => i >= 0);
  return standardized.map((row) => {
    let score = 0;
    for (const i of posIdx) score += row[i] ?? 0;
    for (const i of negIdx) score -= row[i] ?? 0;
    return score;
  });
}

/**
 * Rigidly rotates/reflects a 2D embedding using 2-axis OLS attribute gradients
 * computed from z-score standardized attributes. Requires no external labels and
 * preserves all pairwise distances verbatim.
 */
export function orientToAttributeAxes(
  points: readonly Point2D[],
  features: readonly number[][],
  attributeNames: readonly string[],
  config: AttributeGradientAxesConfig = CANONICAL_GRADIENT_AXES,
): Point2D[] {
  const n = Math.min(points.length, features.length);
  if (n < 3) {
    return points.map((p) => ({ x: p.x, y: p.y }));
  }
  const standardized = standardizeFeatureColumns(features.slice(0, n));
  const northScores = combineStandardizedScores(
    standardized,
    attributeNames,
    config.northPositive,
    config.northNegative,
  );
  const eastScores = combineStandardizedScores(
    standardized,
    attributeNames,
    config.eastPositive,
    config.eastNegative,
  );
  return orientByAttributeGradients(points, northScores, eastScores);
}

/**
 * Computes a deterministic centered raw PCA warm start (matching main's UMAP
 * initialization) oriented via external-label-free 2-axis OLS attribute gradients.
 */
export function computeAttributeHintedInit(
  features: readonly number[][],
  attributeNames: readonly string[],
  config: AttributeGradientAxesConfig = CANONICAL_GRADIENT_AXES,
): Point2D[] {
  if (features.length === 0) return [];
  const reduced = new PCAReducer().reduce(features, 2);
  const pcaPoints: Point2D[] = reduced.map((row) => ({
    x: row[0] ?? 0,
    y: row[1] ?? 0,
  }));
  return orientToAttributeAxes(pcaPoints, features, attributeNames, config);
}
