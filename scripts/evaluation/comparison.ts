import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from 'node:worker_threads';
import { WEIGHT_STEPS } from '../../src/types/font.ts';
import { fitBase, layoutWeight } from '../font-layout.ts';
import type { BaseMap, prepareSlices } from '../font-layout.ts';

export const BASES = [
  { name: 'base-raw-random', standardize: false, init: 'random' },
  { name: 'base-z-random', standardize: true, init: 'random' },
  { name: 'base-raw-hinted', standardize: false, init: 'hinted' },
  { name: 'base-z-pca', standardize: true, init: 'pca' },
  { name: 'base-z-category', standardize: true, init: 'category-hinted' },
  { name: 'base-z-hinted', standardize: true, init: 'hinted' },
] as const;

interface Trial {
  seed: number;
  anchors: number[];
  slices: ReturnType<typeof prepareSlices>;
}

function generate({ seed, anchors, slices }: Trial) {
  const baseMaps = new Map<string, BaseMap>();
  const bases = BASES.map((config) => {
    const base = fitBase(slices.base, { ...config, seed });
    if (config.name === 'base-z-hinted' || config.name === 'base-raw-random')
      baseMaps.set(config.name, base);
    const { cols, rows, points, cells } = base;
    return { name: config.name, grid: { cols, rows, points, cells } };
  });
  function variant(
    name: string,
    mode: Parameters<typeof layoutWeight>[3]['mode'],
    anchorStrength: number | null = null,
  ) {
    const baseName = name === 'baseline' ? 'base-raw-random' : 'base-z-hinted';
    const base = baseMaps.get(baseName)!;
    const maps = new Map(
      WEIGHT_STEPS.map((w) => [
        w,
        layoutWeight(w, slices.weights.get(w)!, base, {
          mode,
          seed,
          anchorStrength: anchorStrength ?? 0,
        }),
      ]),
    );
    return { name, baseName, anchorStrength, maps };
  }
  const variants = [
    variant('baseline', 'baseline'),
    variant('shared-hinted', 'baseline'),
    variant('independent', 'independent'),
    variant('procrustes', 'procrustes'),
    ...anchors.map((a) => variant('anchor-' + a, 'style-hinted', a)),
    variant('transform', 'transform'),
  ];
  return { seed, bases, variants };
}

if (!isMainThread && parentPort) parentPort.postMessage(generate(workerData));

function inWorker(trial: Trial) {
  return new Promise<ReturnType<typeof generate>>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: trial });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0)
        reject(new Error(`Seed ${trial.seed} exited with code ${code}`));
    });
  });
}

// Only generation is parallel. Scoring reuses the same reference ranks, and
// the ordering of seeds, maps and reports is independent of completion order.
export async function* comparisons(
  slices: Trial['slices'],
  seeds: number[],
  anchors: number[],
  jobs: number,
) {
  for (let i = 0; i < seeds.length; i += jobs) {
    const batch = seeds
      .slice(i, i + jobs)
      .map((seed) => ({ seed, anchors, slices }));
    if (jobs === 1) yield generate(batch[0]);
    else yield* await Promise.all(batch.map(inWorker));
  }
}
