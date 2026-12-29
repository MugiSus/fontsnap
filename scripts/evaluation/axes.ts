// Exploratory linear projection. No category, UMAP or cell coordinates are inputs.
import { EigenvalueDecomposition, Matrix } from 'ml-matrix';
import { columnMoments } from '../../src/pipeline/index.ts';
import type { WeightStep } from '../../src/types/font.ts';
import { FONTCLIP_ATTRIBUTES } from '../font-layout.ts';
import type { Slice, CandidateFont } from '../font-layout.ts';
import { digest, observed } from './data.ts';

const FOLDS = 5;
const dot = (x: number[], y: number[]) =>
  x.reduce((s, v, i) => s + v * y[i], 0);

function zScore(row: number[], moments: ReturnType<typeof columnMoments>) {
  return row.map((v, i) =>
    moments[i].std > 1e-12 ? (v - moments[i].mean) / moments[i].std : 0,
  );
}

function fit(rows: number[][]) {
  if (rows.length < 4)
    throw new Error('Insufficient 400-weight families for PCA');
  const moments = columnMoments(rows);
  const z = new Matrix(rows.map((row) => zScore(row, moments)));
  const eig = new EigenvalueDecomposition(
    z.transpose().mmul(z).div(rows.length),
    { assumeSymmetric: true },
  );
  const values = eig.realEigenvalues;
  const order = values.map((_, i) => i).sort((a, b) => values[b] - values[a]);
  const variance = values.reduce((x, y) => x + y, 0);
  if (values[order[2]] <= 1e-12)
    throw new Error('Rank below three in 400-weight scores');
  const axes = order.slice(0, 3).map((i, k) => {
    const vector = eig.eigenvectorMatrix.getColumn(i);
    // Remove sign ambiguity only. The word choices are post hoc display conventions.
    const largest = vector.reduce(
      (best, x, j) => (Math.abs(x) > Math.abs(vector[best]) ? j : best),
      0,
    );
    const preferred =
      k === 0
        ? FONTCLIP_ATTRIBUTES.indexOf('formal')
        : k === 1
          ? FONTCLIP_ATTRIBUTES.indexOf('delicate')
          : largest;
    const positive = Math.abs(vector[preferred]) > 1e-12 ? preferred : largest;
    const coefficients = vector.map((x) => x * Math.sign(vector[positive]));
    return {
      positive: FONTCLIP_ATTRIBUTES[positive],
      coefficients,
      correlations: coefficients.map((x, j) =>
        moments[j].std > 1e-12 ? x * Math.sqrt(values[i]) : null,
      ),
      explainedVarianceRatio: values[i] / variance,
    };
  });
  return { n: rows.length, moments, axes };
}

function project(z: number[], model: ReturnType<typeof fit>) {
  return model.axes.map((axis) => dot(z, axis.coefficients));
}

// Project all faces with the same linear map, before any grid normalization.
export function fixedCoordinates(slice: Slice, model: ReturnType<typeof fit>) {
  return slice.features.map((row) => {
    const [y, x] = project(zScore(row, model.moments), model);
    return { x, y };
  });
}

function energy() {
  return { n: 0, total: 0, captured: [0, 0, 0] };
}

function accumulate(
  stats: ReturnType<typeof energy>,
  z: number[],
  m: ReturnType<typeof fit>,
) {
  stats.n++;
  stats.total += dot(z, z);
  let sum = 0;
  project(z, m).forEach((v, k) => {
    sum += v * v;
    stats.captured[k] += sum;
  });
}

function fractions(stats: ReturnType<typeof energy>) {
  const [pc1, pc12, pc123] = stats.captured.map((x) =>
    stats.total > 0 ? x / stats.total : null,
  );
  return { n: stats.n, pc1, pc12, pc123 };
}

export function analyzeAxes(
  families: CandidateFont[],
  weights: Map<WeightStep, Slice>,
) {
  const fold = families.map(
    (f) => Number.parseInt(digest(f.family).slice(0, 8), 16) % FOLDS,
  );
  const ref = weights.get(400)!;
  const referenceById = new Map<number, number[]>();
  ref.indices.forEach((i, j) => {
    if (observed(ref, families, 400, j)) referenceById.set(i, ref.features[j]);
  });
  const train = (heldOut: number) =>
    fit(
      ref.features.filter(
        (_, j) =>
          observed(ref, families, 400, j) && fold[ref.indices[j]] !== heldOut,
      ),
    );
  const model = train(-1);
  const models = Array.from({ length: FOLDS }, (_, i) => train(i));
  const foldStability = models.map((m, i) => ({
    fold: i,
    trainN: m.n,
    absoluteCosinesToFullFit: m.axes.map((a, k) =>
      Math.abs(dot(a.coefficients, model.axes[k].coefficients)),
    ),
  }));
  const scores = [];
  const heldOut = [];
  for (const [weight, slice] of weights) {
    const byFold = models.map(energy);
    const pooled = energy();
    const within = energy();
    const sameFamilies400 = energy();
    const sameFamiliesTarget = energy();
    const changes = energy();
    const groups = models.map(() => ({
      all: [] as number[][],
      source: [] as number[][],
      target: [] as number[][],
    }));
    for (const [j, i] of slice.indices.entries()) {
      if (!observed(slice, families, weight, j)) continue;
      const raw = slice.features[j];
      const [pc1, pc2, pc3] = project(zScore(raw, model.moments), model);
      scores.push({
        family: families[i].family,
        weight,
        fold: fold[i],
        pc1,
        pc2,
        pc3,
      });
      // The entire family, including its 400 face, is excluded from this fit.
      const m = models[fold[i]];
      const z = zScore(raw, m.moments);
      const group = groups[fold[i]];
      group.all.push(z);
      accumulate(byFold[fold[i]], z, m);
      accumulate(pooled, z, m);
      const baseline = referenceById.get(i);
      if (weight !== 400 && baseline) {
        const source = zScore(baseline, m.moments);
        group.source.push(source);
        group.target.push(z);
        accumulate(
          changes,
          z.map((v, j) => v - source[j]),
          m,
        );
      }
    }
    // Remove the held-out group centroid only for this within-weight diagnostic.
    // The projection coefficients and feature scales remain the training ones.
    groups.forEach((group, k) => {
      function centered(rows: number[][], dest: ReturnType<typeof energy>) {
        if (rows.length < 2) return;
        const center = columnMoments(rows);
        for (const z of rows)
          accumulate(
            dest,
            z.map((v, j) => v - center[j].mean),
            models[k],
          );
      }
      centered(group.all, within);
      centered(group.source, sameFamilies400);
      centered(group.target, sameFamiliesTarget);
    });
    heldOut.push({
      weight,
      ...fractions(pooled),
      within: fractions(within),
      matched:
        weight === 400
          ? null
          : {
              source: fractions(sameFamilies400),
              target: fractions(sameFamiliesTarget),
              change: fractions(changes),
            },
      byFold: byFold.map(fractions),
    });
  }
  return {
    scores,
    report: {
      attributes: FONTCLIP_ATTRIBUTES,
      referenceWeight: 400,
      model,
      foldStability,
      heldOut,
    },
  };
}
