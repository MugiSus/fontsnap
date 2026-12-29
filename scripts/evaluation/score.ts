import {
  CANONICAL_STYLE_COMPASS,
  standardizeFeatureColumns,
} from '../../src/pipeline/index.ts';
import type { Point2D } from '../../src/pipeline/index.ts';
import type { WeightStep } from '../../src/types/font.ts';
import type {
  CandidateFont,
  Grid,
  Slice,
  prepareSlices,
} from '../font-layout.ts';
import { digest, observed, validateGrid } from './data.ts';
import {
  categoryPurity8,
  centroids,
  compareCentroids,
  coordinates,
  distance,
  mean,
  motion,
  neighborhood,
  prepareReference,
  snapRms,
} from './metrics.ts';

export type Row = Record<string, number | string | null>;
export type Weight = 'base' | WeightStep;
type Frame = {
  weight: Weight;
  slice: Slice;
  ref: ReturnType<typeof prepareReference>;
  positions: Map<number, number>;
  shifts: (number | null)[];
};

export function prepareFrames(
  families: CandidateFont[],
  slices: ReturnType<typeof prepareSlices>,
  includeFallback: boolean,
) {
  const source = slices.weights.get(400)!;
  const sourcePositions = new Map(source.indices.map((i, j) => [i, j]));
  // Displacements are meaningful only in the same feature coordinate system.
  const z400 = standardizeFeatureColumns(source.features);
  function frame(weight: Weight, slice: Slice): Frame {
    const positions = new Map(slice.indices.map((i, j) => [i, j]));
    const members = slice.indices
      .map((_, j) => j)
      .filter((j) => includeFallback || observed(slice, families, weight, j));
    const z = standardizeFeatureColumns(slice.features, source.features);
    const shifts = slice.indices.map((idx, j) => {
      const p = sourcePositions.get(idx);
      if (
        weight === 'base' ||
        weight === 400 ||
        p === undefined ||
        !observed(slice, families, weight, j) ||
        !observed(source, families, 400, p)
      )
        return null;
      return distance(z[j], z400[p]);
    });
    return {
      weight,
      slice,
      positions,
      ref: prepareReference(slice, members),
      shifts,
    };
  }
  const weights = new Map(
    Array.from(slices.weights, ([w, slice]) => [w, frame(w, slice)]),
  );
  return { families, base: frame('base', slices.base), weights };
}

type Frames = ReturnType<typeof prepareFrames>;

function paired(
  frame: Frame,
  coords: Point2D[],
  reference: Frame,
  origin: Point2D[],
) {
  const displacements = new Map<number, number>();
  const shifts: (number | null)[] = [];
  const categories: string[] = [],
    from: Point2D[] = [],
    to: Point2D[] = [];
  for (const [j, i] of frame.slice.indices.entries()) {
    const p = reference.positions.get(i);
    if (p === undefined) continue;
    displacements.set(
      j,
      Math.hypot(coords[j].x - origin[p].x, coords[j].y - origin[p].y),
    );
    categories.push(frame.slice.categories[j]);
    from.push(origin[p]);
    to.push(coords[j]);
    shifts.push(frame.shifts[j]);
  }
  const start = centroids(from, categories),
    end = centroids(to, categories);
  const metrics = {
    ...motion([...displacements.values()], shifts),
    ...compareCentroids(start, end),
  };
  return { metrics, displacements, shifts, start, end };
}

export function acrossSeeds(frame: Frame, a: Grid, b: Grid) {
  const { metrics } = paired(frame, coordinates(a), frame, coordinates(b));
  const {
    moveMean,
    moveMedian,
    moveRms,
    moveP95,
    compassCos,
    catDrift,
    directions,
    nMatched,
  } = metrics;
  return {
    moveMean,
    moveMedian,
    moveRms,
    moveP95,
    compassCos,
    catDrift,
    directions,
    nMatched,
  };
}

export function scoreGrid(
  frames: Frames,
  frame: Frame,
  grid: Grid,
  source: Grid | null,
) {
  const { slice, ref, weight } = frame;
  validateGrid(grid, slice.indices.length, String(weight));
  const { byQuery, metrics } = neighborhood(ref, grid);
  const coords = coordinates(grid);
  const centers = centroids(coords, slice.categories);
  const target = compareCentroids(centers, CANONICAL_STYLE_COMPASS);
  const switchData = source
    ? paired(frame, coords, frames.weights.get(400)!, coordinates(source))
    : null;
  const rows: Row[] = slice.indices.map((idx, j) => {
    const query = byQuery.get(j);
    return {
      family: frames.families[idx].family,
      faceKey: slice.faceKeys[j],
      category: slice.categories[j],
      col: grid.cells[j].col,
      row: grid.cells[j].row,
      knn10: query?.knn10 ?? null,
      trust12: query?.trust12 ?? null,
      cont12: query?.cont12 ?? null,
      shift: frame.shifts[j],
      move: switchData?.displacements.get(j) ?? null,
    };
  });
  const result = {
    weight,
    cols: grid.cols,
    rows: grid.rows,
    n: slice.indices.length,
    nScored: ref.members.length,
    cellSha256: digest(
      JSON.stringify([
        grid.cols,
        grid.rows,
        ...grid.cells.map((c) => [c.col, c.row]),
      ]),
    ),
    ...metrics,
    catPurity8: categoryPurity8(grid, slice.categories),
    snapRms: snapRms(grid),
    targetCos: target.compassCos,
    targetDrift: target.catDrift,
    targetDirections: target.directions,
    centers,
    from400: switchData?.metrics ?? null,
    matchedCentroids: switchData
      ? { from: switchData.start, to: switchData.end }
      : null,
  };
  return { result, rows, switchData };
}

export type GridResult = ReturnType<typeof scoreGrid>['result'];

export function scoreMaps(
  frames: Frames,
  grids: Map<WeightStep, Grid>,
  record: (weight: WeightStep, rows: Row[]) => void,
) {
  const results: GridResult[] = [];
  const moves: number[] = [],
    shifts: (number | null)[] = [];
  for (const [w, frame] of frames.weights) {
    const { result, rows, switchData } = scoreGrid(
      frames,
      frame,
      grids.get(w)!,
      w === 400 ? null : grids.get(400)!,
    );
    results.push(result);
    record(w, rows);
    if (switchData) {
      moves.push(...switchData.displacements.values());
      shifts.push(...switchData.shifts);
    }
  }
  const non400 = results.filter((r) => r.weight !== 400);
  const macro = (fn: (r: GridResult) => number | null) => {
    const vals = non400.map(fn);
    return vals.every((v) => v !== null) ? mean(vals) : null;
  };
  return {
    results,
    non400Macro: {
      knn5: macro((r) => r.knn5),
      knn10: macro((r) => r.knn10),
      knn20: macro((r) => r.knn20),
      trust12: macro((r) => r.trust12),
      cont12: macro((r) => r.cont12),
      distCorr: macro((r) => r.distCorr),
      chance10: macro((r) => r.chance10),
      catPurity8: macro((r) => r.catPurity8),
      snapRms: macro((r) => r.snapRms),
      moveMean: macro((r) => r.from400!.moveMean),
      catDrift: macro((r) => r.from400!.catDrift),
      compassCos: macro((r) => r.from400!.compassCos),
      shiftCorr: macro((r) => r.from400!.shiftCorr),
    },
    pooledFrom400: motion(moves, shifts),
  };
}
