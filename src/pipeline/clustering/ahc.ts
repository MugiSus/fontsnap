import { clampChroma, formatCss, rgb } from 'culori';
import type { Jch } from 'culori';

export type LinkageMethod = 'complete' | 'average' | 'single';

export interface AHCConfig {
  /** Standardize each feature column (zero mean, unit population std) before clustering */
  enableZScoring?: boolean;
  /** Linkage criterion (default: 'complete', matching FontCluster's default .fontclusterdoc) */
  method?: LinkageMethod;
  /** Cut dendrogram before merges exceeding this unit-diameter distance (default: 0.25) */
  distanceThreshold?: number;
  /** Optional explicit target cluster count (> 0 overrides threshold when reached first) */
  targetClusterCount?: number;
}

export interface AHCResult {
  labels: Int32Array;
  clusterCount: number;
  cutHeight: number;
  leafAngles: Float64Array;
  clusterAngles: Float64Array;
  colorAngles: Float64Array;
  rgbColors: [number, number, number][];
  cssColors: string[];
}

interface MergeNode {
  left: number;
  right: number;
  height: number;
  size: number;
}

// Vivid perceptually uniform JzCzhz constants (high chroma so cluster swatches pop cleanly on B&W UI)
const CLUSTER_JZ = 0.145;
const CLUSTER_CZ = 0.195;

/**
 * Converts a circular dendrogram angle (radians) to gamut-mapped sRGB [0, 1]^3
 * and a CSS color string using JzCzhz (polar JzAzBz) via culori.
 */
export function angleToClusterColor(angleRad: number): {
  rgb01: [number, number, number];
  css: string;
} {
  const jchColor: Jch = {
    mode: 'jch',
    j: CLUSTER_JZ,
    c: CLUSTER_CZ,
    h: ((((angleRad * 180) / Math.PI) % 360) + 360) % 360,
  };
  const mapped = rgb(clampChroma(jchColor, 'jch', 'rgb'));
  const r = Math.max(0, Math.min(1, mapped.r ?? 0));
  const g = Math.max(0, Math.min(1, mapped.g ?? 0));
  const b = Math.max(0, Math.min(1, mapped.b ?? 0));
  return {
    rgb01: [Number(r.toFixed(4)), Number(g.toFixed(4)), Number(b.toFixed(4))],
    css: formatCss(mapped),
  };
}

/**
 * Standardizes columns in-place to zero mean and unit population standard deviation.
 */
function standardizeColumns(features: readonly number[][]): Float64Array[] {
  const n = features.length;
  const d = features[0]?.length ?? 0;
  const rows = features.map((row) => Float64Array.from(row));

  for (let col = 0; col < d; col++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += rows[i][col];
    const mean = sum / n;

    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const diff = rows[i][col] - mean;
      varSum += diff * diff;
    }
    const std = Math.sqrt(varSum / n);
    if (std > 1e-12) {
      for (let i = 0; i < n; i++) {
        rows[i][col] = (rows[i][col] - mean) / std;
      }
    } else {
      for (let i = 0; i < n; i++) rows[i][col] = 0;
    }
  }
  return rows;
}

/**
 * Agglomerative Hierarchical Clustering (AHC) matching FontCluster's default
 * `.fontclusterdoc` settings:
 *   - Column-wise z-scoring (`enableZScoring: true`)
 *   - Euclidean pairwise distances uniformly rescaled by max pairwise distance (unit diameter)
 *   - Complete linkage (`method: 'complete'`)
 *   - Dendrogram cut at `distanceThreshold: 0.25`
 *   - Fast greedy adjacent-boundary leaf ordering + circular angles (`leafAngle`, `clusterAngle`)
 *   - Color angle `clusterAngle + (leafAngle - clusterAngle) * 0.1` -> JzCzhz color via `culori`
 */
export function runAHC(
  features: readonly number[][],
  config: AHCConfig = {},
): AHCResult {
  const n = features.length;
  const enableZScoring = config.enableZScoring ?? true;
  const method = config.method ?? 'complete';
  const distanceThreshold = config.distanceThreshold ?? 0.25;
  const targetClusterCount = config.targetClusterCount ?? 0;

  if (n === 0) {
    return {
      labels: new Int32Array(0),
      clusterCount: 0,
      cutHeight: 0,
      leafAngles: new Float64Array(0),
      clusterAngles: new Float64Array(0),
      colorAngles: new Float64Array(0),
      rgbColors: [],
      cssColors: [],
    };
  }

  if (n === 1) {
    const color = angleToClusterColor(0);
    return {
      labels: new Int32Array([0]),
      clusterCount: 1,
      cutHeight: 0,
      leafAngles: new Float64Array([0]),
      clusterAngles: new Float64Array([0]),
      colorAngles: new Float64Array([0]),
      rgbColors: [color.rgb01],
      cssColors: [color.css],
    };
  }

  const pts = enableZScoring
    ? standardizeColumns(features)
    : features.map((row) => Float64Array.from(row));
  const dims = pts[0].length;

  // 1. Pairwise Euclidean distance matrix (N x N Float32Array for cache locality)
  const distMatrix = new Float32Array(n * n);
  let maxDist = 0;

  for (let i = 0; i < n; i++) {
    const pi = pts[i];
    const rowOff = i * n;
    for (let j = i + 1; j < n; j++) {
      const pj = pts[j];
      let sumSq = 0;
      for (let k = 0; k < dims; k++) {
        const diff = pi[k] - pj[k];
        sumSq += diff * diff;
      }
      const dist = Math.sqrt(sumSq);
      distMatrix[rowOff + j] = dist;
      distMatrix[j * n + i] = dist;
      if (dist > maxDist) maxDist = dist;
    }
  }

  // Unit-diameter rescaling (largest pairwise distance becomes 1.0)
  if (maxDist > 0) {
    const invMax = 1 / maxDist;
    for (let i = 0; i < distMatrix.length; i++) {
      distMatrix[i] *= invMax;
    }
  }

  // Keep immutable copy of normalized leaf distances for leaf ordering
  const leafDist = new Float32Array(distMatrix);

  // 2. Agglomerative clustering with nearest-neighbor cache (O(N^2) typical for Complete/Average/Single)
  const active = new Uint8Array(n).fill(1);
  const nodeId = new Int32Array(n);
  const clusterSize = new Int32Array(n).fill(1);
  const nnIdx = new Int32Array(n).fill(-1);
  const nnDist = new Float32Array(n).fill(Infinity);

  for (let i = 0; i < n; i++) {
    nodeId[i] = i;
    const rowOff = i * n;
    let bestJ = -1;
    let bestD = Infinity;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const d = distMatrix[rowOff + j];
      if (d < bestD) {
        bestD = d;
        bestJ = j;
      }
    }
    nnIdx[i] = bestJ;
    nnDist[i] = bestD;
  }

  const merges: MergeNode[] = [];

  for (let step = 0; step < n - 1; step++) {
    // Find globally closest active pair using cached nearest neighbors
    let a = -1;
    let b = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      if (active[i] && nnDist[i] < bestD) {
        bestD = nnDist[i];
        a = i;
        b = nnIdx[i];
      }
    }

    if (a < 0 || b < 0) break;
    if (a > b) {
      const tmp = a;
      a = b;
      b = tmp;
    }

    const leftNode = nodeId[a];
    const rightNode = nodeId[b];
    const sizeA = clusterSize[a];
    const sizeB = clusterSize[b];
    const newSize = sizeA + sizeB;
    const newNode = n + step;

    merges.push({
      left: leftNode,
      right: rightNode,
      height: bestD,
      size: newSize,
    });

    // Merge b into a, deactivate b
    active[b] = 0;
    nodeId[a] = newNode;
    clusterSize[a] = newSize;

    const rowA = a * n;
    const rowB = b * n;
    let newBestJ = -1;
    let newBestD = Infinity;

    for (let k = 0; k < n; k++) {
      if (!active[k] || k === a) continue;
      const da = distMatrix[rowA + k];
      const db = distMatrix[rowB + k];

      let mergedDist: number;
      if (method === 'complete') {
        mergedDist = da >= db ? da : db;
      } else if (method === 'single') {
        mergedDist = da <= db ? da : db;
      } else {
        mergedDist = (da * sizeA + db * sizeB) / newSize;
      }

      distMatrix[rowA + k] = mergedDist;
      distMatrix[k * n + a] = mergedDist;

      if (mergedDist < newBestD) {
        newBestD = mergedDist;
        newBestJ = k;
      }

      // Update k's cached nearest neighbor
      if (nnIdx[k] === a || nnIdx[k] === b) {
        if (mergedDist <= nnDist[k]) {
          nnIdx[k] = a;
          nnDist[k] = mergedDist;
        } else {
          // Rescan row k to find its new nearest active neighbor
          const rowK = k * n;
          let kBestJ = -1;
          let kBestD = Infinity;
          for (let m = 0; m < n; m++) {
            if (!active[m] || m === k) continue;
            const d = distMatrix[rowK + m];
            if (d < kBestD) {
              kBestD = d;
              kBestJ = m;
            }
          }
          nnIdx[k] = kBestJ;
          nnDist[k] = kBestD;
        }
      } else if (mergedDist < nnDist[k]) {
        nnIdx[k] = a;
        nnDist[k] = mergedDist;
      }
    }

    nnIdx[a] = newBestJ;
    nnDist[a] = newBestD;
  }

  // 3. Smooth leaf ordering: orient each merge's left/right children to minimize
  //    adjacent boundary distance between subtrees (fast O(N) bottom-up heuristic)
  const totalNodes = 2 * n - 1;
  const firstLeaf = new Int32Array(totalNodes);
  const lastLeaf = new Int32Array(totalNodes);
  for (let i = 0; i < n; i++) {
    firstLeaf[i] = i;
    lastLeaf[i] = i;
  }

  for (let step = 0; step < merges.length; step++) {
    const merge = merges[step];
    const l = merge.left;
    const r = merge.right;
    const dLL = leafDist[firstLeaf[l] * n + firstLeaf[r]];
    const dLR = leafDist[firstLeaf[l] * n + lastLeaf[r]];
    const dRL = leafDist[lastLeaf[l] * n + firstLeaf[r]];
    const dRR = leafDist[lastLeaf[l] * n + lastLeaf[r]];
    const minKeep = Math.min(dRL, dRR);
    const minSwap = Math.min(dLL, dLR);

    if (minSwap < minKeep) {
      merge.left = r;
      merge.right = l;
    }

    const node = n + step;
    firstLeaf[node] = firstLeaf[merge.left];
    lastLeaf[node] = lastLeaf[merge.right];
  }

  // Left-first pre-order leaf traversal -> circular leaf angles [0, 2*PI)
  const orderedLeaves: number[] = [];
  const stack: number[] = [totalNodes - 1];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if (node < n) {
      orderedLeaves.push(node);
    } else {
      const m = merges[node - n];
      stack.push(m.right);
      stack.push(m.left);
    }
  }

  const leafAngles = new Float64Array(n);
  const twoPi = Math.PI * 2;
  for (let rank = 0; rank < orderedLeaves.length; rank++) {
    leafAngles[orderedLeaves[rank]] = (twoPi * (rank + 0.5)) / n;
  }

  // 4. Replay merges up to cut criterion (exact match to FontCluster's clusterer.rs)
  const clusters: number[][] = Array.from({ length: totalNodes }, (_, i) =>
    i < n ? [i] : [],
  );
  const activeNode = new Uint8Array(totalNodes);
  for (let i = 0; i < n; i++) activeNode[i] = 1;

  let activeCount = n;
  let cutHeight = 0;
  const clampedTarget =
    targetClusterCount > 0 ? Math.max(1, Math.min(n, targetClusterCount)) : 0;

  for (let step = 0; step < merges.length; step++) {
    const m = merges[step];
    if (clampedTarget > 0 && activeCount <= clampedTarget) break;
    if (clampedTarget === 0 && distanceThreshold <= 0) break;
    if (distanceThreshold > 0 && m.height > distanceThreshold) break;

    const newNode = n + step;
    clusters[newNode] = [...clusters[m.left], ...clusters[m.right]];
    cutHeight = m.height;
    activeNode[m.left] = 0;
    activeNode[m.right] = 0;
    activeNode[newNode] = 1;
    activeCount--;
  }

  const activeClusters: number[][] = [];
  for (let node = 0; node < totalNodes; node++) {
    if (activeNode[node]) activeClusters.push(clusters[node]);
  }
  activeClusters.sort((a, b) => Math.min(...a) - Math.min(...b));

  const labels = new Int32Array(n);
  const clusterAngles = new Float64Array(n);
  const colorAngles = new Float64Array(n);
  const rgbColors: [number, number, number][] = Array.from({ length: n });
  const cssColors: string[] = Array.from({ length: n });

  for (let cid = 0; cid < activeClusters.length; cid++) {
    const members = activeClusters[cid];
    let angleSum = 0;
    for (let i = 0; i < members.length; i++) {
      angleSum += leafAngles[members[i]];
    }
    const meanClusterAngle = angleSum / members.length;

    for (let i = 0; i < members.length; i++) {
      const idx = members[i];
      labels[idx] = cid;
      clusterAngles[idx] = meanClusterAngle;
      // Match FontCluster: cluster_angle + (leaf_angle - cluster_angle) * 0.1
      const cAngle =
        meanClusterAngle + (leafAngles[idx] - meanClusterAngle) * 0.1;
      colorAngles[idx] = cAngle;
      const color = angleToClusterColor(cAngle);
      rgbColors[idx] = color.rgb01;
      cssColors[idx] = color.css;
    }
  }

  return {
    labels,
    clusterCount: activeClusters.length,
    cutHeight,
    leafAngles,
    clusterAngles,
    colorAngles,
    rgbColors,
    cssColors,
  };
}
