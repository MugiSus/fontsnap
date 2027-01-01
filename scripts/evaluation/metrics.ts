import {
  CANONICAL_STYLE_COMPASS,
  standardizeFeatureColumns,
} from '../../src/pipeline/index.ts';
import type { Point2D } from '../../src/pipeline/index.ts';
import type { Grid, Slice } from '../font-layout.ts';

export const K = [5, 10, 20] as const;
export const TRUST_K = 12;

export function mean(xs: number[]) {
  if (!xs.length) throw new Error('Empty mean');
  return xs.reduce((sum, x) => sum + x, 0) / xs.length;
}

export function distance(a: number[], b: number[]) {
  let sq = 0;
  for (let j = 0; j < a.length; j++) sq += (a[j] - b[j]) ** 2;
  return Math.sqrt(sq);
}

// Online centered products, one observation per unordered pair.
class Pearson {
  private n = 0;
  private x = 0;
  private y = 0;
  private xx = 0;
  private xy = 0;
  private yy = 0;
  add(x: number, y: number) {
    const dx = x - this.x;
    const dy = y - this.y;
    this.n++;
    this.x += dx / this.n;
    this.y += dy / this.n;
    this.xx += dx * (x - this.x);
    this.xy += dx * (y - this.y);
    this.yy += dy * (y - this.y);
  }
  value() {
    return this.xx > 0 && this.yy > 0
      ? this.xy / Math.sqrt(this.xx * this.yy)
      : null;
  }
}

// One-based inclusive rank bounds. Self is removed, including when other
// faces have zero distance to the query.
function rankRow(
  dist: Float64Array,
  self: number,
  lo: Uint32Array,
  hi: Uint32Array,
  offset: number,
) {
  const order = [];
  for (let j = 0; j < dist.length; j++) if (j !== self) order.push(j);
  order.sort((a, b) => dist[a] - dist[b]);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && dist[order[start]] === dist[order[end]]) end++;
    for (let p = start; p < end; p++) {
      lo[offset + order[p]] = start + 1;
      hi[offset + order[p]] = end;
    }
    start = end;
  }
}

// Expected indicator of R <= k and expected positive part of R-k under
// a uniform permutation of tied ranks R in [lo, hi].
function inTop(lo: number, hi: number, k: number) {
  return lo > k ? 0 : hi <= k ? 1 : (k - lo + 1) / (hi - lo + 1);
}
function excess(lo: number, hi: number, k: number) {
  if (hi <= k) return 0;
  const first = Math.max(k + 1, lo);
  return ((hi - first + 1) * (first + hi - 2 * k)) / (2 * (hi - lo + 1));
}

export function prepareReference(slice: Slice, members: number[]) {
  const n = members.length;
  if (n <= 2 * TRUST_K)
    throw new Error(`Need more than ${2 * TRUST_K} scored faces for fixed k`);
  const z = standardizeFeatureColumns(members.map((j) => slice.features[j]));
  const dist = new Float64Array(n * n);
  const lo = new Uint32Array(n * n),
    hi = new Uint32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++)
      dist[i * n + j] = dist[j * n + i] = distance(z[i], z[j]);
    rankRow(dist.subarray(i * n, (i + 1) * n), i, lo, hi, i * n);
  }
  return { members, dist, lo, hi };
}

export function neighborhood(
  ref: ReturnType<typeof prepareReference>,
  grid: Grid,
) {
  const cells = ref.members.map((j) => grid.cells[j]);
  const n = cells.length;
  const corr = new Pearson();
  const dist = new Float64Array(n);
  const lo = new Uint32Array(n),
    hi = new Uint32Array(n);
  const totals = K.map(() => 0);
  const byQuery = new Map<
    number,
    { knn10: number; trust12: number; cont12: number }
  >();
  let trustLoss = 0,
    contLoss = 0,
    tied10 = 0;
  const norm = 2 / (TRUST_K * (2 * n - 3 * TRUST_K - 1));
  for (let i = 0; i < n; i++) {
    const a = cells[i];
    // Use integer squared distances in the unit square, scaled by a common
    // denominator. Subtracting rounded normalized coordinates breaks ties.
    for (let j = 0; j < n; j++) {
      const dx = (a.col - cells[j].col) * Math.max(1, grid.rows - 1);
      const dy = (a.row - cells[j].row) * Math.max(1, grid.cols - 1);
      dist[j] = dx * dx + dy * dy;
      if (j > i) corr.add(ref.dist[i * n + j], Math.sqrt(dist[j]));
    }
    rankRow(dist, i, lo, hi, 0);
    const hits = K.map(() => 0);
    let t = 0,
      c = 0,
      tied = false;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const l = ref.lo[i * n + j],
        h = ref.hi[i * n + j];
      if (lo[j] <= 10 && hi[j] > 10) tied = true;
      if (l <= TRUST_K || lo[j] <= TRUST_K) {
        t += inTop(lo[j], hi[j], TRUST_K) * excess(l, h, TRUST_K);
        c += inTop(l, h, TRUST_K) * excess(lo[j], hi[j], TRUST_K);
      }
      if (l <= 20 && lo[j] <= 20) {
        for (let q = 0; q < K.length; q++)
          hits[q] += inTop(l, h, K[q]) * inTop(lo[j], hi[j], K[q]);
      }
    }
    for (let q = 0; q < K.length; q++) totals[q] += hits[q];
    trustLoss += t;
    contLoss += c;
    if (tied) tied10++;
    byQuery.set(ref.members[i], {
      knn10: hits[1] / 10,
      trust12: 1 - t * norm,
      cont12: 1 - c * norm,
    });
  }
  const [knn5, knn10, knn20] = totals.map((hits, q) => hits / (n * K[q]));
  return {
    byQuery,
    metrics: {
      knn5,
      knn10,
      knn20,
      chance10: 10 / (n - 1),
      tiedGrid10: tied10 / n,
      trust12: 1 - (norm * trustLoss) / n,
      cont12: 1 - (norm * contLoss) / n,
      distCorr: corr.value(),
    },
  };
}

export function coordinates(grid: Grid): Point2D[] {
  return grid.cells.map(({ col, row }) => ({
    x: grid.cols > 1 ? col / (grid.cols - 1) : 0.5,
    y: grid.rows > 1 ? row / (grid.rows - 1) : 0.5,
  }));
}

export function centroids(points: Point2D[], categories: string[]) {
  const byCategory = new Map<string, { x: number; y: number; n: number }>();
  points.forEach((p, i) => {
    const category = categories[i];
    if (!Object.hasOwn(CANONICAL_STYLE_COMPASS, category)) return;
    const acc = byCategory.get(category) ?? { x: 0, y: 0, n: 0 };
    acc.x += p.x;
    acc.y += p.y;
    acc.n++;
    byCategory.set(category, acc);
  });
  return Object.fromEntries(
    Array.from(byCategory, ([key, p]) => [
      key,
      { x: p.x / p.n, y: p.y / p.n, n: p.n },
    ]),
  );
}

export function compareCentroids(
  a: Record<string, Point2D>,
  b: Record<string, Point2D>,
) {
  const cosines: number[] = [],
    squared: number[] = [];
  for (const key of Object.keys(CANONICAL_STYLE_COMPASS)) {
    if (!a[key] || !b[key]) continue;
    const ax = a[key].x - 0.5,
      ay = a[key].y - 0.5;
    const bx = b[key].x - 0.5,
      by = b[key].y - 0.5;
    const an = Math.hypot(ax, ay),
      bn = Math.hypot(bx, by);
    if (an > 1e-12 && bn > 1e-12) cosines.push((ax * bx + ay * by) / (an * bn));
    squared.push((ax - bx) ** 2 + (ay - by) ** 2);
  }
  return {
    compassCos: cosines.length ? mean(cosines) : null,
    catDrift: squared.length ? Math.sqrt(mean(squared)) : null,
    directions: cosines.length,
  };
}

export function motion(values: number[], shifts: (number | null)[]) {
  const corr = new Pearson();
  let nShift = 0;
  shifts.forEach((s, i) => {
    if (s !== null) {
      corr.add(s, values[i]);
      nShift++;
    }
  });
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  return {
    nMatched: n,
    nShift,
    moveMean: n ? mean(values) : null,
    moveMedian: n
      ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2
      : null,
    moveP95: n ? sorted[Math.ceil(n * 0.95) - 1] : null,
    moveRms: n ? Math.sqrt(mean(values.map((x) => x * x))) : null,
    shiftCorr: corr.value(),
  };
}

export function categoryPurity8(grid: Grid, categories: string[]) {
  const { cells, cols, rows } = grid;
  const ids = new Map(cells.map((p, i) => [p.row * cols + p.col, i]));
  const shares: number[] = [];
  cells.forEach(({ col, row }, i) => {
    let count = 0,
      same = 0;
    for (let y = Math.max(0, row - 1); y <= Math.min(rows - 1, row + 1); y++) {
      for (
        let x = Math.max(0, col - 1);
        x <= Math.min(cols - 1, col + 1);
        x++
      ) {
        const j = ids.get(y * cols + x);
        if (j === undefined || i === j) continue;
        count++;
        if (categories[i] === categories[j]) same++;
      }
    }
    if (count) shares.push(same / count);
  });
  return shares.length ? mean(shares) : null;
}

export function snapRms(grid: Grid & { points?: Point2D[] }) {
  if (!grid.points) return null;
  const maxCol = Math.max(0, grid.cols - 1);
  const maxRow = Math.max(0, grid.rows - 1);
  const pts = grid.points;
  return Math.sqrt(
    mean(
      grid.cells.map(
        (p, i) =>
          (pts[i].x * maxCol - p.col) ** 2 + (pts[i].y * maxRow - p.row) ** 2,
      ),
    ),
  );
}
