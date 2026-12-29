import { WEIGHT_STEPS } from '../../src/types/font.ts';
import type { WeightStep } from '../../src/types/font.ts';
import type { Row } from './score.ts';
import { mean } from './metrics.ts';

export const BOOTSTRAP = {
  replicates: 10000,
  seed: 20261230,
  unit: 'query family',
  generator: 'xorshift32',
} as const;
export type Queries = Map<WeightStep, Row[]>;

function interval(samples: number[]) {
  samples.sort((a, b) => a - b);
  const quantile = (p: number) => {
    const index = (samples.length - 1) * p;
    const lower = Math.floor(index);
    return (
      samples[lower] +
      (samples[Math.ceil(index)] - samples[lower]) * (index - lower)
    );
  };
  return { low: quantile(0.025), high: quantile(0.975) };
}

// Conditional on two fixed grids and their full neighbor sets. The query
// family is sampled once with all its weights, using the same draws on both
// sides of a contrast. No inference about refitting or human participants.
export function bootstrap(saved: Queries, against?: Queries) {
  const weights = WEIGHT_STEPS.filter((w) => w !== 400);
  const clusters = new Map<
    string,
    { slot: number; knn: number | null; move: number | null }[]
  >();
  for (const [slot, w] of weights.entries()) {
    const left = saved.get(w)!;
    const right = against?.get(w);
    for (const [j, a] of left.entries()) {
      const b = right?.[j];
      if (against && (!b || a.family !== b.family))
        throw new Error('Unmatched family in contrast');
      const delta = (key: 'knn10' | 'move') => {
        const x = a[key],
          y = b ? b[key] : 0;
        return typeof x === 'number' && typeof y === 'number' ? x - y : null;
      };
      const family = String(a.family);
      const cluster = clusters.get(family) ?? [];
      cluster.push({ slot, knn: delta('knn10'), move: delta('move') });
      clusters.set(family, cluster);
    }
  }
  const queries = Array.from(clusters.values());
  let state: number = BOOTSTRAP.seed;
  const sample = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return queries[Math.floor(((state >>> 0) * queries.length) / 4294967296)];
  };
  const overlap: number[] = [],
    movement: number[] = [];
  const sums = new Float64Array(weights.length),
    counts = new Uint32Array(weights.length);
  for (let r = 0; r < BOOTSTRAP.replicates; r++) {
    sums.fill(0);
    counts.fill(0);
    let move = 0,
      n = 0;
    for (let i = 0; i < queries.length; i++) {
      for (const item of sample()) {
        if (item.knn !== null) {
          sums[item.slot] += item.knn;
          counts[item.slot]++;
        }
        if (item.move !== null) {
          move += item.move;
          n++;
        }
      }
    }
    if (counts.every((c) => c > 0))
      overlap.push(mean(Array.from(sums, (s, i) => s / counts[i])));
    if (n) movement.push(move / n);
  }
  return {
    families: queries.length,
    macroKnn10: { replicates: overlap.length, ...interval(overlap) },
    pooledMove: { replicates: movement.length, ...interval(movement) },
  };
}
