#!/usr/bin/env node
/** Reproducible offline evaluation of saved and regenerated Fontsnap grids. */
import { execFileSync } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CANONICAL_GRADIENT_AXES,
  CANONICAL_STYLE_COMPASS,
} from '../src/pipeline/index.ts';
import { WEIGHT_STEPS } from '../src/types/font.ts';
import type { WeightStep } from '../src/types/font.ts';
import {
  DEFAULT_ANCHOR,
  DEFAULT_SEED,
  INIT_SCALE,
  UMAP_OPTIONS,
  SNAP_OPTIONS,
  snapToGrid,
} from './font-layout.ts';
import type { Grid } from './font-layout.ts';
import { BASES, comparisons } from './evaluation/comparison.ts';
import { analyzeAxes, fixedCoordinates } from './evaluation/axes.ts';
import { BOOTSTRAP, bootstrap } from './evaluation/bootstrap.ts';
import type { Queries } from './evaluation/bootstrap.ts';
import { digest, loadInputs } from './evaluation/data.ts';
import { K, TRUST_K } from './evaluation/metrics.ts';
import {
  acrossSeeds,
  prepareFrames,
  scoreGrid,
  scoreMaps,
} from './evaluation/score.ts';
import type { GridResult, Row, Weight } from './evaluation/score.ts';
import { csv, gridRow, runRow, summarize } from './evaluation/summary.ts';
import type { Run } from './evaluation/summary.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function list(raw: string, kind: 'seeds' | 'anchors') {
  const values = raw.split(',').map((x) => (x.trim() ? Number(x) : NaN));
  const valid = values.every(
    (x) =>
      Number.isFinite(x) &&
      x >= 0 &&
      (kind === 'seeds'
        ? Number.isInteger(x) && x <= 0xffffffff - 900
        : x <= 1),
  );
  if (!valid || new Set(values).size !== values.length)
    throw new Error(`Expected distinct ${kind}: ${raw}`);
  return values;
}

function options() {
  const { values: v } = parseArgs({
    options: {
      mode: { type: 'string', default: 'compare' },
      seeds: { type: 'string' },
      jobs: { type: 'string' },
      anchors: { type: 'string' },
      dataset: {
        type: 'string',
        default: path.join(ROOT, 'public/data/fonts.json'),
      },
      'cache-dir': { type: 'string', default: path.join(ROOT, '.cache') },
      reference: { type: 'string' },
      'include-fallback': { type: 'boolean', default: false },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (v.help) {
    console.log(`pnpm evaluate [--mode=compare|saved] [--out=DIR]
  saved     score an existing snapshot only, plus family-held-out PCA
  compare   also regenerate layouts and run paired comparisons
  --dataset=FILE     Fontsnap JSON (default public/data/fonts.json)
  --reference=FILE   compare another saved grid by family ID
  --cache-dir=DIR    catalog and features (default .cache)
  --seeds=42,100,999 paired UMAP seeds
  --jobs=1           number of concurrent seeds to generate
  --anchors=0,0.12,0.25  additional strengths allowed, 0 and 0.25 always included
  --include-fallback include imputed faces in grid fidelity (sensitivity analysis)
See docs/layout-evaluation.md for the protocol and output files.`);
    process.exit(0);
  }
  if (v.mode !== 'saved' && v.mode !== 'compare')
    throw new Error('Expected --mode=saved or --mode=compare');
  const compare = v.mode === 'compare';
  if (
    !compare &&
    (v.seeds !== undefined || v.anchors !== undefined || v.jobs !== undefined)
  )
    throw new Error('Seeds, anchors and jobs require --mode=compare');
  const jobs = Number(v.jobs ?? 1);
  if (!Number.isSafeInteger(jobs) || jobs < 1)
    throw new Error('Expected a positive integer for --jobs');
  const seeds = compare ? list(v.seeds ?? '42,100,999', 'seeds') : [];
  const anchors = compare
    ? Array.from(
        new Set([
          0,
          ...list(v.anchors ?? '0,0.12,0.25', 'anchors'),
          DEFAULT_ANCHOR,
        ]),
      ).sort((a, b) => a - b)
    : [];
  return {
    mode: v.mode,
    jobs,
    seeds,
    anchors,
    includeFallback: v['include-fallback'],
    dataset: v.dataset,
    reference: v.reference,
    cacheDir: v['cache-dir'],
    out: v.out ?? path.join(ROOT, '.cache', 'layout-' + v.mode),
  };
}

async function codeVersion() {
  const files = [
    'package.json',
    'pnpm-lock.yaml',
    'scripts/precompute-fonts.ts',
    'scripts/font-layout.ts',
    'scripts/evaluate-layout.ts',
    ...[
      'axes',
      'bootstrap',
      'comparison',
      'data',
      'metrics',
      'score',
      'summary',
    ].map((s) => 'scripts/evaluation/' + s + '.ts'),
    'src/types/font.ts',
    'src/pipeline/index.ts',
    'src/pipeline/layout/shufflesnap.ts',
    ...['umap', 'styleHinting', 'pca'].map(
      (s) => 'src/pipeline/projection/' + s + '.ts',
    ),
  ];
  const sha256 = Object.fromEntries(
    await Promise.all(
      files.map(async (f) => [f, digest(await readFile(path.join(ROOT, f)))]),
    ),
  );
  let git: { head: string; modified: boolean } | null = null;
  try {
    const read = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    git = {
      head: read('rev-parse', 'HEAD'),
      modified: Boolean(read('status', '--porcelain', '--', ...files)),
    };
  } catch {
    /* A source archive may not contain .git. */
  }
  const packages: Record<string, string> = {};
  for (const name of ['umap-js', 'ml-matrix']) {
    packages[name] = JSON.parse(
      await readFile(
        path.join(ROOT, 'node_modules', name, 'package.json'),
        'utf8',
      ),
    ).version;
  }
  return {
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    packages,
    git,
    sha256,
  };
}

async function main() {
  const args = options();
  const { seeds, anchors, includeFallback, out } = args;
  const { families, slices, saved, archived, provenance, inputs } =
    await loadInputs(args.cacheDir, args.dataset, args.reference);
  const version = await codeVersion();
  const axes = analyzeAxes(families, slices.weights);
  console.log(
    `${families.length} families · ${provenance.substitutions.filter((s) => !s.observed).length} imputed faces · ${includeFallback ? 'inclusive' : 'observed-only'} fidelity`,
  );
  console.log('PCA retained squared norm on held-out families (400 reference)');
  console.table(
    axes.report.heldOut.map((r) => ({
      weight: r.weight,
      n: r.n,
      pc1: r.pc1?.toFixed(4),
      pc12: r.pc12?.toFixed(4),
      pc123: r.pc123?.toFixed(4),
      within12: r.within.pc12?.toFixed(4),
    })),
  );
  const frames = prepareFrames(families, slices, includeFallback);
  const bases: { variant: string; seed: number | null; result: GridResult }[] =
    [];
  const runs: Run[] = [];
  const seedPairs: Row[] = [];
  const grids: Row[] = [];
  const observations: string[] = [];
  const queries = new Map<string, Queries>();
  const previous = new Map<string, { seed: number; grid: Grid }[]>();
  function record(
    variant: string,
    seed: number | null,
    weight: Weight,
    rows: Row[],
    grid: Grid,
  ) {
    const block = csv(rows.map((row) => ({ variant, seed, weight, ...row })));
    observations.push(
      observations.length ? block.slice(block.indexOf('\n') + 1) : block,
    );
    if (seed === null) {
      if (weight !== 'base') {
        const q = queries.get(variant) ?? new Map();
        q.set(weight, rows);
        queries.set(variant, q);
      }
      return;
    }
    const key = variant + '/' + weight;
    const earlier = previous.get(key) ?? [];
    for (const other of earlier) {
      const frame =
        weight === 'base' ? frames.base : frames.weights.get(weight)!;
      seedPairs.push({
        variant,
        weight,
        seedA: other.seed,
        seedB: seed,
        ...acrossSeeds(frame, other.grid, grid),
      });
    }
    earlier.push({
      seed,
      grid: { cols: grid.cols, rows: grid.rows, cells: grid.cells },
    });
    previous.set(key, earlier);
  }
  function baseResult(variant: string, seed: number | null, base: Grid) {
    const { result, rows } = scoreGrid(frames, frames.base, base, null);
    record(variant, seed, 'base', rows, base);
    grids.push(gridRow(variant, seed, result));
    bases.push({ variant, seed, result });
    return result;
  }
  function run(
    variant: string,
    seed: number | null,
    base: string,
    anchorStrength: number | null,
    maps: Map<WeightStep, Grid>,
  ) {
    const scores = scoreMaps(frames, maps, (w, rows) =>
      record(variant, seed, w, rows, maps.get(w)!),
    );
    runs.push({ variant, seed, base, anchorStrength, scores });
    for (const r of scores.results) grids.push(gridRow(variant, seed, r));
    console.log(
      `${String(seed ?? 'file').padStart(5)}  ${variant.padEnd(18)}  kNN@10=${scores.non400Macro.knn10?.toFixed(5)}  pooled movement=${scores.pooledFrom400.moveMean?.toFixed(5)}`,
    );
    return scores.results;
  }
  const savedBase = baseResult('saved-base', null, saved.base);
  const savedResults = run('saved', null, 'saved-base', null, saved.weights);
  if (archived) {
    baseResult('reference-base', null, archived.base);
    run('reference', null, 'reference-base', null, archived.weights);
  }
  if (args.mode === 'compare') {
    const fixedMaps = new Map(
      WEIGHT_STEPS.map((w) => [
        w,
        snapToGrid(fixedCoordinates(slices.weights.get(w)!, axes.report.model)),
      ]),
    );
    run('fixed-pca', null, 'pca-400', null, fixedMaps);
  }
  const queryIntervals = Array.from(queries, ([name, rows]) => ({
    variant: 'saved',
    minus: name === 'saved' ? null : name,
    ...bootstrap(queries.get('saved')!, name === 'saved' ? undefined : rows),
  }));

  // Compare all coordinates, not merely rounded scores. A different family
  // order in the file is harmless because loadInputs joins by ID first.
  function verifyReplay(
    variant: string,
    replay: GridResult[],
    reference: GridResult[],
  ) {
    for (const [i, r] of replay.entries()) {
      if (
        r.weight !== reference[i].weight ||
        r.cellSha256 !== reference[i].cellSha256
      ) {
        throw new Error(
          `Snapshot differs from ${variant} seed ${DEFAULT_SEED}, ${r.weight}. Check caches and source versions. Use --mode=saved for other snapshots.`,
        );
      }
    }
  }

  for await (const trial of comparisons(slices, seeds, anchors, args.jobs)) {
    const { seed } = trial;
    for (const { name, grid } of trial.bases) {
      const result = baseResult(name, seed, grid);
      if (seed === DEFAULT_SEED && name === 'base-z-hinted')
        verifyReplay(name, [result], [savedBase]);
    }
    for (const { name, baseName, anchorStrength, maps } of trial.variants) {
      const results = run(name, seed, baseName, anchorStrength, maps);
      if (seed === DEFAULT_SEED && anchorStrength === DEFAULT_ANCHOR)
        verifyReplay(name, results, savedResults);
    }
  }
  const summary = summarize(
    runs,
    grids.filter((g) => g.weight === 'base'),
  );
  const report = {
    schemaVersion: 1,
    version,
    provenance,
    protocol: {
      mode: args.mode,
      jobs: args.jobs,
      seeds,
      anchors,
      includeFallback,
      baseConfigs: BASES,
      umap: UMAP_OPTIONS,
      initScale: INIT_SCALE,
      shuffleSnap: SNAP_OPTIONS,
      compass: CANONICAL_STYLE_COMPASS,
      orientationAxes: CANONICAL_GRADIENT_AXES,
      referenceWeight: 400,
      weightSeedOffsetModes: ['independent', 'procrustes'],
      weights: WEIGHT_STEPS,
      overlapK: K,
      trustContinuityK: TRUST_K,
      ties: 'independent uniform permutations',
      bootstrap: BOOTSTRAP,
      replay: seeds.includes(DEFAULT_SEED)
        ? {
            seed: DEFAULT_SEED,
            anchorStrength: DEFAULT_ANCHOR,
            matched: 'base and all weight grids',
          }
        : null,
    },
    bases,
    runs,
    summary,
    queryIntervals,
    seedPairs,
    axes: axes.report,
  };
  const json =
    JSON.stringify(
      report,
      (_key, v) => {
        if (typeof v === 'number' && !Number.isFinite(v))
          throw new Error('Non-finite result');
        return v;
      },
      2,
    ) + '\n';
  await mkdir(path.join(out, 'inputs'), { recursive: true });
  for (const [name, data] of Object.entries(inputs))
    await writeFile(path.join(out, 'inputs', name), data);
  for (const [name, content] of Object.entries({
    'grids.csv': csv(grids),
    'runs.csv': csv(runs.map(runRow)),
    'summary.csv': csv(summary),
    'seed-pairs.csv': csv(seedPairs),
    'families.csv': observations.join(''),
    'axes.csv': csv(axes.scores),
    'report.json': json,
  }))
    await writeFile(path.join(out, name), content);
  console.log(`Report: ${path.resolve(out, 'report.json')}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
