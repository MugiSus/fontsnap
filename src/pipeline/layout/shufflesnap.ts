import type {
  GridCell,
  GridLayoutAlgorithm,
  GridLayoutOptions,
  NormalizeMode,
  Point2D,
} from '../interfaces.ts';

/**
 * Deterministic PRNG (Mulberry32) for reproducible ShuffleSnap initialization.
 */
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

/**
 * Maps input 2D points into the grid coordinate frame [0, cols - 1] x [0, rows - 1].
 * Matches `shufflesnap.normalize.normalize_points` ("bbox" | "fit" | "none").
 */
export function normalizePoints(
  points: readonly Point2D[],
  cols: number,
  rows: number,
  mode: NormalizeMode = 'bbox',
): { px: Float64Array; py: Float64Array } {
  const n = points.length;
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  if (n === 0) return { px, py };

  if (mode === 'none') {
    for (let i = 0; i < n; i++) {
      px[i] = points[i].x;
      py[i] = points[i].y;
    }
    return { px, py };
  }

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

  const pextX = maxX - minX;
  const pextY = maxY - minY;
  const cextX = Math.max(0, cols - 1);
  const cextY = Math.max(0, rows - 1);

  if (mode === 'bbox') {
    const midX = 0.5 * cextX;
    const midY = 0.5 * cextY;
    for (let i = 0; i < n; i++) {
      px[i] = pextX > 0 ? ((points[i].x - minX) / pextX) * cextX : midX;
      py[i] = pextY > 0 ? ((points[i].y - minY) / pextY) * cextY : midY;
    }
    return { px, py };
  }

  // mode === 'fit' (uniform scale preserving aspect ratio, centered in grid)
  const ratioX = pextX > 0 ? cextX / pextX : Infinity;
  const ratioY = pextY > 0 ? cextY / pextY : Infinity;
  const scale = Math.min(ratioX, ratioY);
  const s = Number.isFinite(scale) ? scale : 1;
  const midPX = 0.5 * (minX + maxX);
  const midPY = 0.5 * (minY + maxY);
  const midCX = 0.5 * cextX;
  const midCY = 0.5 * cextY;

  for (let i = 0; i < n; i++) {
    px[i] = midCX + (points[i].x - midPX) * s;
    py[i] = midCY + (points[i].y - midPY) * s;
  }
  return { px, py };
}

/**
 * Exact rectangular Linear Assignment Problem solver (Hungarian / Jonker-Volgenant
 * shortest augmenting path algorithm) for numRows <= numCols.
 * `cost` is a row-major Float64Array of size numRows * numCols.
 * Returns `assignment` of length numRows where assignment[r] is the assigned column index.
 */
export function solveRectangularLAP(
  cost: Float64Array,
  numRows: number,
  numCols: number,
): Int32Array {
  const u = new Float64Array(numRows + 1);
  const v = new Float64Array(numCols + 1);
  const p = new Int32Array(numCols + 1);
  const way = new Int32Array(numCols + 1);
  const minv = new Float64Array(numCols + 1);
  const used = new Uint8Array(numCols + 1);

  for (let i = 1; i <= numRows; i++) {
    p[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);

    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      const rowOffset = (i0 - 1) * numCols;

      for (let j = 1; j <= numCols; j++) {
        if (!used[j]) {
          const cur = cost[rowOffset + (j - 1)] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= numCols; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Int32Array(numRows);
  for (let j = 1; j <= numCols; j++) {
    if (p[j] > 0) {
      assignment[p[j] - 1] = j - 1;
    }
  }
  return assignment;
}

/**
 * Strides on one axis: the first window spans the axis, then divide by `ratio`.
 * Matches `shufflesnap.reference.strides(length, w, ratio)`.
 */
function computeStrides(length: number, w: number, ratio: number): number[] {
  let s = 1;
  while (w * s < length) {
    s *= 2;
  }
  const out: number[] = [];
  while (s > 1 + 1e-9) {
    out.push(Math.max(1, Math.round(s)));
    s /= ratio;
  }
  return out;
}

/**
 * Stride pairs (sx, sy) before stride (1, 1); the shorter axis waits at 1.
 * Matches `shufflesnap.reference.schedule(width, height, w, ratio)`.
 */
function computeSchedule(
  width: number,
  height: number,
  w: number,
  ratio: number,
): [number, number][] {
  const sx = computeStrides(width, w, ratio);
  const sy = computeStrides(height, w, ratio);
  const maxLen = Math.max(sx.length, sy.length);
  const pairs: [number, number][] = [];

  for (let i = 0; i < maxLen; i++) {
    const px = i < sx.length ? sx[i] : 1;
    const py = i < sy.length ? sy[i] : 1;
    if (px === 1 && py === 1) continue;
    const prev = pairs[pairs.length - 1];
    if (prev && prev[0] === px && prev[1] === py) continue;
    pairs.push([px, py]);
  }
  return pairs;
}

/**
 * Exact residue-class & tile partitioning for a strided tiling with offset (ox, oy).
 * Matches `shufflesnap.reference.windows(cx, cy, sx, sy, w, ox, oy)`.
 */
function buildWindows(
  cols: number,
  rows: number,
  sx: number,
  sy: number,
  w: number,
  ox: number,
  oy: number,
): number[][] {
  const groups = new Map<string, number[]>();
  for (let cy = 0; cy < rows; cy++) {
    const ry = cy % sy;
    const ty = Math.floor((Math.floor(cy / sy) + w - oy) / w);
    const rowOff = cy * cols;
    for (let cx = 0; cx < cols; cx++) {
      const rx = cx % sx;
      const tx = Math.floor((Math.floor(cx / sx) + w - ox) / w);
      const key = `${rx},${ry},${tx},${ty}`;
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(rowOff + cx);
    }
  }
  return Array.from(groups.values());
}

/**
 * ShuffleSnap: strided windowed exact reassignment for point-to-grid layout.
 * Faithfully implements Kyle McDonald's reference algorithm (arXiv:2612.06808 /
 * `github.com/kylemcdonald/shufflesnap/src/shufflesnap/reference.py`).
 */
export class ShuffleSnapLayout implements GridLayoutAlgorithm {
  readonly name = 'shufflesnap';

  layout(points: readonly Point2D[], options: GridLayoutOptions): GridCell[] {
    const n = points.length;
    const {
      cols,
      rows,
      seed = 0,
      windowSize = 8,
      ratio = Math.SQRT2,
      tol = 1e-12,
      normalize = 'bbox',
    } = options;

    const totalCells = cols * rows;
    if (n === 0) return [];
    if (totalCells < n) {
      throw new Error(
        `Grid (${cols}x${rows}=${totalCells}) is smaller than point count (${n})`,
      );
    }

    const { px, py } = normalizePoints(points, cols, rows, normalize);

    // Precompute cell center coordinates (cx, cy)
    const cxArr = new Float64Array(totalCells);
    const cyArr = new Float64Array(totalCells);
    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        cxArr[rowOff + c] = c;
        cyArr[rowOff + c] = r;
      }
    }

    // Step 1: Random shuffle start
    const rand = mulberry32(seed);
    const perm = new Int32Array(totalCells);
    for (let i = 0; i < totalCells; i++) perm[i] = i;
    for (let i = totalCells - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = perm[i];
      perm[i] = perm[j];
      perm[j] = tmp;
    }

    const pos = new Int32Array(n); // cell index of each point
    const occ = new Int32Array(totalCells).fill(-1); // point index in each cell, -1 if empty
    for (let pt = 0; pt < n; pt++) {
      const cell = perm[pt];
      pos[pt] = cell;
      occ[cell] = pt;
    }

    const h = Math.floor(windowSize / 2);
    const offsets: readonly [number, number][] = [
      [0, 0],
      [0, h],
      [h, 0],
      [h, h],
    ];

    const solveWindow = (cells: readonly number[]): boolean => {
      const m = cells.length;
      if (m <= 1) return false;

      const pts: number[] = [];
      for (let i = 0; i < m; i++) {
        const pt = occ[cells[i]];
        if (pt >= 0) pts.push(pt);
      }
      const k = pts.length;
      if (k === 0) return false;

      // Rectangular k x m squared Euclidean distance cost matrix
      const cost = new Float64Array(k * m);
      let oldCost = 0;
      for (let i = 0; i < k; i++) {
        const pt = pts[i];
        const x = px[pt];
        const y = py[pt];
        const curCell = pos[pt];
        const odx = x - cxArr[curCell];
        const ody = y - cyArr[curCell];
        oldCost += odx * odx + ody * ody;

        const rowOff = i * m;
        for (let j = 0; j < m; j++) {
          const cell = cells[j];
          const dx = x - cxArr[cell];
          const dy = y - cyArr[cell];
          cost[rowOff + j] = dx * dx + dy * dy;
        }
      }

      const assign = solveRectangularLAP(cost, k, m);

      let newCost = 0;
      for (let i = 0; i < k; i++) {
        newCost += cost[i * m + assign[i]];
      }

      // Strict improvement check matching reference.py
      if (newCost >= oldCost * (1 - tol)) {
        return false;
      }

      for (let i = 0; i < m; i++) {
        occ[cells[i]] = -1;
      }
      for (let i = 0; i < k; i++) {
        const pt = pts[i];
        const nextCell = cells[assign[i]];
        occ[nextCell] = pt;
        pos[pt] = nextCell;
      }
      return true;
    };

    const oneRound = (sx: number, sy: number): number => {
      let moved = 0;
      for (const [ox, oy] of offsets) {
        const winList = buildWindows(cols, rows, sx, sy, windowSize, ox, oy);
        for (let i = 0; i < winList.length; i++) {
          if (solveWindow(winList[i])) moved++;
        }
      }
      return moved;
    };

    // Step 2: Strided schedule down to stride 1
    for (const [sx, sy] of computeSchedule(cols, rows, windowSize, ratio)) {
      oneRound(sx, sy);
    }

    // Step 3: Stride (1, 1) until exact local convergence
    const maxConvergenceRounds = 64;
    for (let iter = 0; iter < maxConvergenceRounds; iter++) {
      if (oneRound(1, 1) === 0) break;
    }

    // Convert cell indices to (col, row)
    const result: GridCell[] = Array.from({ length: n });
    for (let pt = 0; pt < n; pt++) {
      const cell = pos[pt];
      const col = cell % cols;
      const row = (cell - col) / cols;
      result[pt] = { col, row };
    }
    return result;
  }
}
