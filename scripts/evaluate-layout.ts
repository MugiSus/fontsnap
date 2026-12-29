#!/usr/bin/env node
/**
 * Quantitative & qualitative benchmark for Fontsnap per-weight layout strategies.
 *
 * Reads cached FontCLIP catalog & per-weight 35-D features from `.cache/`
 * and compares:
 *   1. baseline-shared-400 (current main behavior)
 *   2. naive-per-weight-umap (independent UMAP per weight, no alignment)
 *   3. per-weight-procrustes (style-hinted base + independent UMAP + Procrustes)
 *   4. weight-zscore-transform (style-hinted base + umap.transform())
 *   5. style-hinted-anchor sweep (lambda = 0, 0.015, 0.03, 0.06, 0.12)
 *   + base 400 raw vs z-scored comparison
 *   + 3-seed orientation determinism check (seed = 42, 100, 999)
 *   + concrete top-5 high-shift family neighbors at weights 100 and 900
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_STYLE_COMPASS,
  ShuffleSnapLayout,
  UMAPReducer,
  alignProcrustes2D,
  computeStyleHintedInit,
  normalizePoints,
  normalizePointsUnitSquare,
  orientToStyleCompass,
  standardizeFeatureColumns,
} from '../src/pipeline/index.ts';
import type { GridCell, Point2D } from '../src/pipeline/index.ts';
import { WEIGHT_STEPS } from '../src/types/font.ts';
import type { WeightStep } from '../src/types/font.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FEATURE_CACHE_PATH = path.join(
  ROOT,
  '.cache',
  'fontclip-features-v1.json',
);
const CATALOG_CACHE_PATH = path.join(
  ROOT,
  '.cache',
  'fontclip-catalog-v1.json',
);

const COMPASS_CATEGORIES = Object.keys(CANONICAL_STYLE_COMPASS);

interface CandidateFont {
  id: string;
  family: string;
  weight: number;
  availableWeights: number[];
  category: string;
}

interface FeatureCacheFile {
  entries: Record<string, { ttfSha1: string; attrs35: number[] }>;
}

interface CatalogCacheFile {
  candidates: CandidateFont[];
  validFamilyIds: string[];
}

interface WeightMetrics {
  weight: WeightStep;
  n: number;
  knn10: number;
  trust12: number;
  cont12: number;
  distCorr: number;
  compassCos: number;
  catDrift: number;
  famMoveMed: number;
  famMoveRms: number;
  shiftCorr: number;
  catPurity8: number;
  snapRms: number;
}

interface VariantResult {
  name: string;
  baseMetrics: WeightMetrics;
  byWeight: Map<WeightStep, WeightMetrics>;
  non400Macro: Omit<WeightMetrics, 'weight' | 'n'>;
  gridsByWeight: Map<
    WeightStep,
    { memberIndices: number[]; cells: GridCell[]; cols: number; rows: number }
  >;
}

function euclideanDistVec(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    s += d * d;
  }
  return Math.sqrt(s);
}

function computePairwiseDistances(vectors: readonly number[][]): Float64Array {
  const n = vectors.length;
  const dist = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const vi = vectors[i];
    for (let j = i + 1; j < n; j++) {
      const d = euclideanDistVec(vi, vectors[j]);
      dist[i * n + j] = d;
      dist[j * n + i] = d;
    }
  }
  return dist;
}

function computeGridDistances(
  cells: readonly GridCell[],
  cols: number,
  rows: number,
): Float64Array {
  const n = cells.length;
  const sx = cols > 1 ? 1 / (cols - 1) : 1;
  const sy = rows > 1 ? 1 / (rows - 1) : 1;
  const dist = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const xi = cells[i].col * sx;
    const yi = cells[i].row * sy;
    for (let j = i + 1; j < n; j++) {
      const dx = xi - cells[j].col * sx;
      const dy = yi - cells[j].row * sy;
      const d = Math.hypot(dx, dy);
      dist[i * n + j] = d;
      dist[j * n + i] = d;
    }
  }
  return dist;
}

function pearson(
  x: readonly number[] | Float64Array,
  y: readonly number[] | Float64Array,
): number {
  const n = Math.min(x.length, y.length);
  if (n < 2) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 1e-12 ? num / denom : 0;
}

function computeNeighborhoodMetrics(
  trueDist: Float64Array,
  gridDist: Float64Array,
  n: number,
  knnK = 10,
  tcK = 12,
): { knn10: number; trust12: number; cont12: number; distCorr: number } {
  const effKnn = Math.min(knnK, n - 1);
  const effTc = Math.min(tcK, Math.floor((n - 2) / 3));

  const indices = Array.from({ length: n - 1 }, (_, i) => i);
  const trueRank = new Int32Array(n);
  const gridRank = new Int32Array(n);
  const isTrueTop = new Uint8Array(n);
  const isGridTop = new Uint8Array(n);

  let knnSum = 0;
  let trustSum = 0;
  let contSum = 0;

  for (let i = 0; i < n; i++) {
    const off = i * n;
    let p = 0;
    for (let j = 0; j < n; j++) {
      if (j !== i) indices[p++] = j;
    }

    // Sort by true distance
    indices.sort((a, b) => {
      const da = trueDist[off + a];
      const db = trueDist[off + b];
      return da !== db ? da - db : a - b;
    });
    isTrueTop.fill(0);
    for (let r = 0; r < n - 1; r++) {
      const j = indices[r];
      trueRank[j] = r + 1;
      if (r < effTc) isTrueTop[j] = 1;
    }

    // kNN@10 true set
    const trueKnnSet = new Set<number>();
    for (let r = 0; r < effKnn; r++) trueKnnSet.add(indices[r]);

    // Sort by grid distance
    indices.sort((a, b) => {
      const da = gridDist[off + a];
      const db = gridDist[off + b];
      return da !== db ? da - db : a - b;
    });
    isGridTop.fill(0);
    for (let r = 0; r < n - 1; r++) {
      const j = indices[r];
      gridRank[j] = r + 1;
      if (r < effTc) isGridTop[j] = 1;
    }

    let hit = 0;
    for (let r = 0; r < effKnn; r++) {
      if (trueKnnSet.has(indices[r])) hit += 1;
    }
    knnSum += hit / effKnn;

    // Trustworthiness: points in grid top-k but not true top-k
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      if (isGridTop[j] && !isTrueTop[j]) {
        trustSum += trueRank[j] - effTc;
      }
      if (isTrueTop[j] && !isGridTop[j]) {
        contSum += gridRank[j] - effTc;
      }
    }
  }

  const tcNorm = 2 / (n * effTc * (2 * n - 3 * effTc - 1));
  const trust12 = 1 - tcNorm * trustSum;
  const cont12 = 1 - tcNorm * contSum;

  // Exact upper-triangle Pearson correlation
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumYY = 0;
  let sumXY = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const off = i * n;
    for (let j = i + 1; j < n; j++) {
      const x = trueDist[off + j];
      const y = gridDist[off + j];
      sumX += x;
      sumY += y;
      sumXX += x * x;
      sumYY += y * y;
      sumXY += x * y;
      count += 1;
    }
  }
  const num = count * sumXY - sumX * sumY;
  const den = Math.sqrt(
    (count * sumXX - sumX * sumX) * (count * sumYY - sumY * sumY),
  );
  const distCorr = den > 1e-12 ? num / den : 0;

  return { knn10: knnSum / n, trust12, cont12, distCorr };
}

function computeCategoryCentroids(
  normCoords: readonly Point2D[],
  categories: readonly string[],
): Map<string, Point2D> {
  const acc = new Map<string, { sx: number; sy: number; count: number }>();
  for (let i = 0; i < normCoords.length; i++) {
    const cat = categories[i];
    if (!(cat in CANONICAL_STYLE_COMPASS)) continue;
    let entry = acc.get(cat);
    if (!entry) {
      entry = { sx: 0, sy: 0, count: 0 };
      acc.set(cat, entry);
    }
    entry.sx += normCoords[i].x;
    entry.sy += normCoords[i].y;
    entry.count += 1;
  }
  const out = new Map<string, Point2D>();
  for (const [cat, entry] of acc.entries()) {
    out.set(cat, { x: entry.sx / entry.count, y: entry.sy / entry.count });
  }
  return out;
}

function computeCompassMetrics(
  centroids: Map<string, Point2D>,
  refCentroids: Map<string, Point2D>,
): { compassCos: number; catDrift: number } {
  let cosSum = 0;
  let driftSq = 0;
  let count = 0;
  for (const cat of COMPASS_CATEGORIES) {
    const a = centroids.get(cat);
    const b = refCentroids.get(cat);
    if (!a || !b) continue;
    const ax = a.x - 0.5;
    const ay = a.y - 0.5;
    const bx = b.x - 0.5;
    const by = b.y - 0.5;
    const na = Math.hypot(ax, ay);
    const nb = Math.hypot(bx, by);
    if (na > 1e-12 && nb > 1e-12) {
      cosSum += (ax * bx + ay * by) / (na * nb);
    }
    driftSq += (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
    count += 1;
  }
  return {
    compassCos: count > 0 ? cosSum / count : 1,
    catDrift: count > 0 ? Math.sqrt(driftSq / count) : 0,
  };
}

function computeCategoryPurity8(
  cells: readonly GridCell[],
  categories: readonly string[],
  cols: number,
  rows: number,
): number {
  const grid = new Int32Array(cols * rows).fill(-1);
  for (let i = 0; i < cells.length; i++) {
    grid[cells[i].row * cols + cells[i].col] = i;
  }
  let puritySum = 0;
  let counted = 0;
  for (let i = 0; i < cells.length; i++) {
    const { col, row } = cells[i];
    const cat = categories[i];
    let total = 0;
    let same = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = col + dx;
        const ny = row + dy;
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const idx = grid[ny * cols + nx];
        if (idx === -1) continue;
        total += 1;
        if (categories[idx] === cat) same += 1;
      }
    }
    if (total > 0) {
      puritySum += same / total;
      counted += 1;
    }
  }
  return counted > 0 ? puritySum / counted : 0;
}

function computeSnapRms(
  points: readonly Point2D[],
  cells: readonly GridCell[],
  cols: number,
  rows: number,
): number {
  const { px, py } = normalizePoints(points, cols, rows, 'bbox');
  let sumSq = 0;
  for (let i = 0; i < cells.length; i++) {
    const dx = px[i] - cells[i].col;
    const dy = py[i] - cells[i].row;
    sumSq += dx * dx + dy * dy;
  }
  return Math.sqrt(sumSq / Math.max(1, cells.length));
}

function cellToUnitCoord(cell: GridCell, cols: number, rows: number): Point2D {
  return {
    x: cols > 1 ? cell.col / (cols - 1) : 0.5,
    y: rows > 1 ? cell.row / (rows - 1) : 0.5,
  };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function fmt(n: number, digits = 3): string {
  return n.toFixed(digits);
}

function printRow(label: string, m: Omit<WeightMetrics, 'weight' | 'n'>): void {
  console.log(
    `${label.padEnd(28)} ${fmt(m.knn10)}   ${fmt(m.trust12)}   ${fmt(m.cont12)}   ${fmt(m.distCorr)}   ${fmt(m.compassCos)}   ${fmt(m.catDrift)}   ${fmt(m.famMoveMed)}/${fmt(m.famMoveRms)}  ${fmt(m.shiftCorr)}   ${fmt(m.catPurity8)}   ${fmt(m.snapRms, 2)}`,
  );
}

function printTableHeader(title: string): void {
  console.log(`\n=== ${title} ===`);
  console.log(
    `${'Variant'.padEnd(28)} kNN@10  Trust12 Cont12  DistCor CompCos CatDrft Move(m/r)   ShftCor Purity8 SnapRMS`,
  );
}

async function main() {
  const catalog = JSON.parse(
    await fs.readFile(CATALOG_CACHE_PATH, 'utf-8'),
  ) as CatalogCacheFile;
  const featCache = JSON.parse(
    await fs.readFile(FEATURE_CACHE_PATH, 'utf-8'),
  ) as FeatureCacheFile;

  const validSet = new Set(catalog.validFamilyIds);
  const families = catalog.candidates.filter((c) => validSet.has(c.id));
  const baseFeatures = families.map((c) => featCache.entries[c.id].attrs35);
  const baseZFeatures = standardizeFeatureColumns(baseFeatures);
  const categories = families.map((c) => c.category);
  const nBase = families.length;
  const baseCols = Math.ceil(Math.sqrt(nBase));
  const baseRows = Math.ceil(nBase / baseCols);
  const layoutEngine = new ShuffleSnapLayout();

  console.log(`Loaded ${nBase} families from cache.`);

  // Precompute ground-truth z-scored 35-D features and pairwise distances per weight
  const weightData = new Map<
    WeightStep,
    {
      memberIndices: number[];
      cats: string[];
      rawFeatures: number[][];
      zFeatures: number[][];
      trueDist: Float64Array;
      cols: number;
      rows: number;
    }
  >();

  for (const w of WEIGHT_STEPS) {
    const memberIndices: number[] = [];
    const cats: string[] = [];
    const rawFeatures: number[][] = [];
    for (let i = 0; i < nBase; i++) {
      if (!families[i].availableWeights.includes(w)) continue;
      memberIndices.push(i);
      cats.push(categories[i]);
      const wKey = `${families[i].family}:${w}:normal`;
      rawFeatures.push(featCache.entries[wKey]?.attrs35 ?? baseFeatures[i]);
    }
    const zFeatures = standardizeFeatureColumns(rawFeatures);
    const cols = Math.max(1, Math.ceil(Math.sqrt(memberIndices.length)));
    const rows = Math.max(1, Math.ceil(memberIndices.length / cols));
    weightData.set(w, {
      memberIndices,
      cats,
      rawFeatures,
      zFeatures,
      trueDist: computePairwiseDistances(zFeatures),
      cols,
      rows,
    });
  }

  const baseTrueDist = computePairwiseDistances(baseZFeatures);

  function evaluateGrid(
    weight: WeightStep,
    memberIndices: number[],
    pts: Point2D[],
    cells: GridCell[],
    cols: number,
    rows: number,
    refCoordsByFam: Point2D[],
    refCentroids: Map<string, Point2D>,
    trueDist: Float64Array,
    zFeatures: number[][],
    cats: string[],
  ): WeightMetrics {
    const gridDist = computeGridDistances(cells, cols, rows);
    const nb = computeNeighborhoodMetrics(
      trueDist,
      gridDist,
      memberIndices.length,
    );
    const normCoords = cells.map((c) => cellToUnitCoord(c, cols, rows));
    const centroids = computeCategoryCentroids(normCoords, cats);
    const comp = computeCompassMetrics(centroids, refCentroids);

    const moves: number[] = [];
    const featShifts: number[] = [];
    let moveSq = 0;
    for (let k = 0; k < memberIndices.length; k++) {
      const fIdx = memberIndices[k];
      const d = Math.hypot(
        normCoords[k].x - refCoordsByFam[fIdx].x,
        normCoords[k].y - refCoordsByFam[fIdx].y,
      );
      moves.push(d);
      moveSq += d * d;
      featShifts.push(euclideanDistVec(zFeatures[k], baseZFeatures[fIdx]));
    }

    return {
      weight,
      n: memberIndices.length,
      knn10: nb.knn10,
      trust12: nb.trust12,
      cont12: nb.cont12,
      distCorr: nb.distCorr,
      compassCos: comp.compassCos,
      catDrift: comp.catDrift,
      famMoveMed: median(moves),
      famMoveRms: Math.sqrt(moveSq / Math.max(1, moves.length)),
      shiftCorr: weight === 400 ? 0 : pearson(featShifts, moves),
      catPurity8: computeCategoryPurity8(cells, cats, cols, rows),
      snapRms: computeSnapRms(pts, cells, cols, rows),
    };
  }

  function runBaseVariant(
    standardize: boolean,
    styleHinted: boolean,
    seed: number,
  ): {
    rawPoints: Point2D[];
    points: Point2D[];
    cells: GridCell[];
    normCoords: Point2D[];
    centroids: Map<string, Point2D>;
  } {
    const reducer = new UMAPReducer({
      nNeighbors: 15,
      minDist: 0.12,
      nEpochs: 350,
      pcaPreDims: 35,
      seed,
    });
    let rawPoints: Point2D[];
    if (styleHinted) {
      const initPoints = computeStyleHintedInit(
        standardize ? baseZFeatures : baseFeatures,
        categories,
      );
      const res = reducer.projectWithHints(baseFeatures, {
        standardize,
        initPoints,
        initScale: 4.0,
      });
      rawPoints = orientToStyleCompass(res.rawPoints, categories);
    } else {
      rawPoints = reducer.projectWithHints(baseFeatures, {
        standardize,
      }).rawPoints;
    }
    const points = normalizePointsUnitSquare(rawPoints);
    const cells = layoutEngine.layout(points, {
      cols: baseCols,
      rows: baseRows,
      seed: 0,
      windowSize: 8,
      ratio: Math.SQRT2,
      tol: 1e-12,
      normalize: 'bbox',
    });
    const normCoords = cells.map((c) => cellToUnitCoord(c, baseCols, baseRows));
    const centroids = computeCategoryCentroids(normCoords, categories);
    return { rawPoints, points, cells, normCoords, centroids };
  }

  // 1. Compare Base Map (400): raw vs z-score, random init vs style-hinted
  printTableHeader('Base Map (Representative 400) — Raw vs Z-Score & Init');
  const baseConfigs = [
    { label: 'base-raw-random (main)', std: false, hinted: false },
    { label: 'base-zscore-random', std: true, hinted: false },
    { label: 'base-raw-style-hinted', std: false, hinted: true },
    { label: 'base-zscore-style-hinted', std: true, hinted: true },
  ];
  const baseRuns = new Map<string, ReturnType<typeof runBaseVariant>>();
  for (const cfg of baseConfigs) {
    const run = runBaseVariant(cfg.std, cfg.hinted, 42);
    baseRuns.set(cfg.label, run);
    const m = evaluateGrid(
      400,
      Array.from({ length: nBase }, (_, i) => i),
      run.points,
      run.cells,
      baseCols,
      baseRows,
      run.normCoords,
      run.centroids,
      baseTrueDist,
      baseZFeatures,
      categories,
    );
    printRow(cfg.label, m);
  }

  // 2. 3-Seed orientation determinism check (seed = 42, 100, 999)
  console.log('\n=== 3-Seed Orientation Determinism (seeds 42, 100, 999) ===');
  for (const mode of [
    { label: 'baseline (raw, random)', std: false, hinted: false },
    { label: 'style-hinted (zscore)', std: true, hinted: true },
  ]) {
    const runs = [42, 100, 999].map((seed) =>
      runBaseVariant(mode.std, mode.hinted, seed),
    );
    const pairs: [number, number][] = [
      [0, 1],
      [0, 2],
      [1, 2],
    ];
    let cosSum = 0;
    let driftSum = 0;
    for (const [a, b] of pairs) {
      const c = computeCompassMetrics(runs[b].centroids, runs[a].centroids);
      cosSum += c.compassCos;
      driftSum += c.catDrift;
    }
    const compassTargetCentroids = new Map<string, Point2D>(
      Object.entries(CANONICAL_STYLE_COMPASS),
    );
    const targetCos =
      runs.reduce(
        (s, r) =>
          s +
          computeCompassMetrics(r.centroids, compassTargetCentroids).compassCos,
        0,
      ) / runs.length;
    console.log(
      `  ${mode.label.padEnd(26)} cross-seed CompCos=${fmt(cosSum / 3)}  CatDrift=${fmt(driftSum / 3)}  vs-Canonical=${fmt(targetCos)}`,
    );
  }

  // Fit shared base model for style-hinted variants (z-scored)
  const baselineBase = baseRuns.get('base-raw-random (main)')!;
  const hintedBaseReducer = new UMAPReducer({
    nNeighbors: 15,
    minDist: 0.12,
    nEpochs: 350,
    pcaPreDims: 35,
    seed: 42,
  });
  const hintedInit = computeStyleHintedInit(baseZFeatures, categories);
  const hintedBaseModel = hintedBaseReducer.fitAndTransformModel(baseFeatures, {
    standardize: true,
    initPoints: hintedInit,
    initScale: 4.0,
  });
  const hintedBaseRaw = orientToStyleCompass(
    hintedBaseModel.rawPoints,
    categories,
  );
  const hintedBasePoints = normalizePointsUnitSquare(hintedBaseRaw);
  const hintedBaseCells = layoutEngine.layout(hintedBasePoints, {
    cols: baseCols,
    rows: baseRows,
    seed: 0,
    windowSize: 8,
    ratio: Math.SQRT2,
    tol: 1e-12,
    normalize: 'bbox',
  });
  const hintedBaseNormCoords = hintedBaseCells.map((c) =>
    cellToUnitCoord(c, baseCols, baseRows),
  );
  const hintedBaseCentroids = computeCategoryCentroids(
    hintedBaseNormCoords,
    categories,
  );

  // Helper to evaluate a complete multi-weight variant
  function runMultiWeightVariant(
    name: string,
    useHintedBase: boolean,
    projectWeight: (
      w: WeightStep,
      wd: NonNullable<ReturnType<typeof weightData.get>>,
      memberBaseRaw: Point2D[],
      memberBaseNorm: Point2D[],
    ) => Point2D[],
  ): VariantResult {
    const refCoords = useHintedBase
      ? hintedBaseNormCoords
      : baselineBase.normCoords;
    const refCentroids = useHintedBase
      ? hintedBaseCentroids
      : baselineBase.centroids;
    const baseRaw = useHintedBase ? hintedBaseRaw : baselineBase.rawPoints;
    const baseNorm = useHintedBase ? hintedBasePoints : baselineBase.points;
    const baseCellsRun = useHintedBase ? hintedBaseCells : baselineBase.cells;

    const baseMetrics = evaluateGrid(
      400,
      Array.from({ length: nBase }, (_, i) => i),
      baseNorm,
      baseCellsRun,
      baseCols,
      baseRows,
      refCoords,
      refCentroids,
      baseTrueDist,
      baseZFeatures,
      categories,
    );

    const byWeight = new Map<WeightStep, WeightMetrics>();
    const gridsByWeight = new Map<
      WeightStep,
      { memberIndices: number[]; cells: GridCell[]; cols: number; rows: number }
    >();

    for (const w of WEIGHT_STEPS) {
      const wd = weightData.get(w)!;
      const memberBaseRaw = wd.memberIndices.map((idx) => baseRaw[idx]);
      const memberBaseNorm = wd.memberIndices.map((idx) => baseNorm[idx]);
      const wPoints = projectWeight(w, wd, memberBaseRaw, memberBaseNorm);
      const wCells = layoutEngine.layout(wPoints, {
        cols: wd.cols,
        rows: wd.rows,
        seed: 0,
        windowSize: 8,
        ratio: Math.SQRT2,
        tol: 1e-12,
        normalize: 'bbox',
      });
      gridsByWeight.set(w, {
        memberIndices: wd.memberIndices,
        cells: wCells,
        cols: wd.cols,
        rows: wd.rows,
      });
      byWeight.set(
        w,
        evaluateGrid(
          w,
          wd.memberIndices,
          wPoints,
          wCells,
          wd.cols,
          wd.rows,
          refCoords,
          refCentroids,
          wd.trueDist,
          wd.zFeatures,
          wd.cats,
        ),
      );
    }

    const non400 = WEIGHT_STEPS.filter((w) => w !== 400).map((w) =>
      byWeight.get(w)!,
    );
    const avg = (fn: (m: WeightMetrics) => number) =>
      non400.reduce((s, m) => s + fn(m), 0) / non400.length;

    return {
      name,
      baseMetrics,
      byWeight,
      gridsByWeight,
      non400Macro: {
        knn10: avg((m) => m.knn10),
        trust12: avg((m) => m.trust12),
        cont12: avg((m) => m.cont12),
        distCorr: avg((m) => m.distCorr),
        compassCos: avg((m) => m.compassCos),
        catDrift: avg((m) => m.catDrift),
        famMoveMed: avg((m) => m.famMoveMed),
        famMoveRms: avg((m) => m.famMoveRms),
        shiftCorr: avg((m) => m.shiftCorr),
        catPurity8: avg((m) => m.catPurity8),
        snapRms: avg((m) => m.snapRms),
      },
    };
  }

  const variants: VariantResult[] = [];

  variants.push(
    runMultiWeightVariant(
      'baseline-shared-400',
      false,
      (_w, _wd, _raw, memberBaseNorm) => memberBaseNorm,
    ),
  );

  variants.push(
    runMultiWeightVariant('naive-per-weight-umap', true, (w, wd) => {
      const r = new UMAPReducer({
        nNeighbors: 15,
        minDist: 0.12,
        nEpochs: 350,
        pcaPreDims: 35,
        seed: 42 + w,
      });
      return r.projectWithHints(wd.rawFeatures, { standardize: true }).points;
    }),
  );

  variants.push(
    runMultiWeightVariant(
      'per-weight-procrustes',
      true,
      (w, wd, memberBaseRaw) => {
        const r = new UMAPReducer({
          nNeighbors: 15,
          minDist: 0.12,
          nEpochs: 350,
          pcaPreDims: 35,
          seed: 42 + w,
        });
        return r.projectWithHints(wd.rawFeatures, {
          standardize: true,
          postAlignAnchors: memberBaseRaw,
          postAlignAllowReflection: true,
        }).points;
      },
    ),
  );

  variants.push(
    runMultiWeightVariant(
      'weight-zscore-transform',
      true,
      (_w, wd, memberBaseRaw) => {
        const t = hintedBaseModel.transform(wd.rawFeatures, {
          standardize: true,
        });
        const aligned = alignProcrustes2D(
          t.rawPoints,
          t.rawPoints,
          memberBaseRaw,
          { allowReflection: true, allowScale: true },
        );
        return normalizePointsUnitSquare(aligned);
      },
    ),
  );

  for (const lambda of [0, 0.03, 0.06, 0.12, 0.18, 0.25, 0.35, 0.5]) {
    variants.push(
      runMultiWeightVariant(
        `style-hinted-a${lambda}`,
        true,
        (_w, wd, memberBaseRaw) => {
          const r = new UMAPReducer({
            nNeighbors: 15,
            minDist: 0.12,
            nEpochs: 350,
            pcaPreDims: 35,
            seed: 42,
          });
          return r.projectWithHints(wd.rawFeatures, {
            standardize: true,
            initPoints: memberBaseRaw,
            anchorPoints: memberBaseRaw,
            anchorStrength: lambda,
            postAlignAnchors: memberBaseRaw,
            postAlignAllowReflection: true,
            initScale: 4.0,
          }).points;
        },
      ),
    );
  }

  printTableHeader(
    'Macro-Average Non-400 Weights (100,200,300,500,600,700,800,900)',
  );
  for (const v of variants) printRow(v.name, v.non400Macro);

  for (const targetW of [100, 900] as const) {
    printTableHeader(
      `Extreme Weight ${targetW} (${weightData.get(targetW)!.memberIndices.length} families)`,
    );
    for (const v of variants) printRow(v.name, v.byWeight.get(targetW)!);
  }

  // Pick winning variant by Pareto score: maximize kNN@10 + Trust12 + Cont12 subject to CompassCos >= 0.90
  const nonBaseline = variants.filter(
    (v) => v.name !== 'baseline-shared-400' && v.non400Macro.compassCos >= 0.9,
  );
  const winner = (nonBaseline.length > 0 ? nonBaseline : variants).reduce(
    (best, cur) => {
      const score = (m: Omit<WeightMetrics, 'weight' | 'n'>) =>
        m.knn10 * 2 +
        m.trust12 +
        m.cont12 +
        m.shiftCorr * 0.25 -
        m.catDrift * 0.25;
      return score(cur.non400Macro) > score(best.non400Macro) ? cur : best;
    },
  );
  console.log(`\n>>> Suggested Pareto winner: ${winner.name}`);

  // Per-category counts & centroids at weight 900 vs 400
  const baselineVar = variants[0];
  {
    const w900 = weightData.get(900)!;
    const catCounts = new Map<string, number>();
    for (const c of w900.cats) catCounts.set(c, (catCounts.get(c) ?? 0) + 1);
    console.log('\n=== Weight 900 vs 400 Category Centroids ===');
    for (const [label, vr, refCentroids] of [
      ['baseline-shared-400', baselineVar, baselineBase.centroids],
      [winner.name, winner, hintedBaseCentroids],
    ] as const) {
      const g = vr.gridsByWeight.get(900)!;
      const normCoords = g.cells.map((c) => cellToUnitCoord(c, g.cols, g.rows));
      const c900 = computeCategoryCentroids(normCoords, w900.cats);
      console.log(`  ${label}:`);
      for (const cat of COMPASS_CATEGORIES) {
        const cnt = catCounts.get(cat) ?? 0;
        const a = c900.get(cat);
        const b = refCentroids.get(cat);
        if (!a || !b) continue;
        const ax = a.x - 0.5;
        const ay = a.y - 0.5;
        const bx = b.x - 0.5;
        const by = b.y - 0.5;
        const na = Math.hypot(ax, ay);
        const nb = Math.hypot(bx, by);
        const cos =
          na > 1e-12 && nb > 1e-12 ? (ax * bx + ay * by) / (na * nb) : 1;
        const drift = Math.hypot(a.x - b.x, a.y - b.y);
        console.log(
          `    ${cat.padEnd(13)} n=${String(cnt).padStart(3)}  400=(${fmt(b.x, 2)},${fmt(b.y, 2)})  900=(${fmt(a.x, 2)},${fmt(a.y, 2)})  cos=${fmt(cos)}  drift=${fmt(drift)}`,
        );
      }
    }
  }

  // Qualitative top-5 highest-shift families at weights 100 and 900
  for (const targetW of [100, 900] as const) {
    const wd = weightData.get(targetW)!;
    const shifts = wd.memberIndices.map((fIdx, k) => ({
      k,
      fIdx,
      family: families[fIdx].family,
      cat: families[fIdx].category,
      shift: euclideanDistVec(wd.zFeatures[k], baseZFeatures[fIdx]),
    }));
    shifts.sort((a, b) => b.shift - a.shift);

    console.log(
      `\n=== Top-5 Highest-Shift Families at Weight ${targetW}: baseline vs ${winner.name} ===`,
    );
    for (const item of shifts.slice(0, 5)) {
      console.log(
        `  ${item.family} (${item.cat}, Δz=${item.shift.toFixed(2)}):`,
      );
      for (const vr of [baselineVar, winner]) {
        const g = vr.gridsByWeight.get(targetW)!;
        const cSelf = g.cells[item.k];
        const neighbors: { fam: string; gd: number; td: number }[] = [];
        for (let j = 0; j < g.memberIndices.length; j++) {
          if (j === item.k) continue;
          const gd = Math.hypot(
            g.cells[j].col - cSelf.col,
            g.cells[j].row - cSelf.row,
          );
          const td = wd.trueDist[item.k * g.memberIndices.length + j];
          neighbors.push({ fam: families[g.memberIndices[j]].family, gd, td });
        }
        neighbors.sort((a, b) => (a.gd !== b.gd ? a.gd - b.gd : a.td - b.td));
        const top4 = neighbors.slice(0, 4);
        const meanTd = top4.reduce((s, x) => s + x.td, 0) / top4.length;
        const desc = top4
          .map((x) => `${x.fam}(d=${x.td.toFixed(2)})`)
          .join(', ');
        console.log(
          `    ${vr.name.padEnd(22)} meanTrueD=${meanTd.toFixed(2)} | ${desc}`,
        );
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
