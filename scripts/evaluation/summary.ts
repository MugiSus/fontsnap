import { mean } from './metrics.ts';
import type { GridResult, Row, scoreMaps } from './score.ts';

export interface Run {
  variant: string;
  seed: number | null;
  base: string;
  anchorStrength: number | null;
  scores: ReturnType<typeof scoreMaps>;
}

export function csv(rows: Row[]) {
  if (!rows.length) return '';
  const keys = Object.keys(rows[0]);
  function cell(x: Row[string]) {
    if (x === null) return '';
    if (typeof x === 'number' && !Number.isFinite(x))
      throw new Error('Non-finite metric');
    return typeof x === 'string' && /[",\r\n]/.test(x)
      ? '"' + x.replaceAll('"', '""') + '"'
      : String(x);
  }
  return (
    keys.join(',') +
    '\n' +
    rows.map((row) => keys.map((k) => cell(row[k])).join(',')).join('\n') +
    '\n'
  );
}

export function gridRow(
  variant: string,
  seed: number | null,
  result: GridResult,
): Row {
  const {
    centers: _centers,
    matchedCentroids: _matched,
    from400,
    ...metrics
  } = result;
  return {
    variant,
    seed,
    ...metrics,
    nMatched: from400?.nMatched ?? null,
    nShift: from400?.nShift ?? null,
    moveMean: from400?.moveMean ?? null,
    moveMedian: from400?.moveMedian ?? null,
    moveRms: from400?.moveRms ?? null,
    moveP95: from400?.moveP95 ?? null,
    shiftCorr: from400?.shiftCorr ?? null,
    catDrift: from400?.catDrift ?? null,
    compassCos: from400?.compassCos ?? null,
    directions: from400?.directions ?? null,
  };
}

export function runRow({ variant, seed, scores }: Run): Row {
  const p = scores.pooledFrom400;
  return {
    variant,
    seed,
    ...scores.non400Macro,
    pooledN: p.nMatched,
    pooledMove: p.moveMean,
    pooledMedian: p.moveMedian,
    pooledP95: p.moveP95,
    pooledRms: p.moveRms,
  };
}

// Report dispersion of complete paired runs. Neither fonts, edges nor weight
// slices are treated as independent replications of an algorithm.
export function summarize(runs: Run[], bases: Row[]) {
  const rows: Row[] = [];
  function group(items: Row[], keys: string[], contrasts: [string, string][]) {
    const variants = new Set(items.map((r) => String(r.variant)));
    const series = Array.from(variants, (v) => [v, null] as [string, null]);
    for (const [name, against] of [...series, ...contrasts]) {
      if (!variants.has(name) || (against && !variants.has(against))) continue;
      const trials = items.filter((r) => r.variant === name);
      const reference = new Map(
        items.filter((r) => r.variant === against).map((r) => [r.seed, r]),
      );
      for (const key of keys) {
        const values: number[] = [];
        for (const row of trials) {
          const value = row[key];
          const other = against ? reference.get(row.seed)?.[key] : 0;
          if (typeof value === 'number' && typeof other === 'number')
            values.push(value - other);
        }
        const n = values.length;
        const avg = n ? mean(values) : null;
        const sd =
          n > 1
            ? Math.sqrt(
                values.reduce((s, x) => s + (x - avg!) ** 2, 0) / (n - 1),
              )
            : null;
        rows.push({
          variant: name,
          minus: against,
          metric: key,
          seeds: n,
          mean: avg,
          sd,
          mcse: sd !== null ? sd / Math.sqrt(n) : null,
          min: n ? Math.min(...values) : null,
          max: n ? Math.max(...values) : null,
        });
      }
    }
  }
  const layout = runs.filter((r) => r.seed !== null).map(runRow);
  if (layout.length) {
    const contrasts: [string, string][] = [
      ['shared-hinted', 'baseline'],
      ['procrustes', 'independent'],
      ['anchor-0', 'shared-hinted'],
      ['anchor-0.25', 'baseline'],
      ['anchor-0.25', 'anchor-0.12'],
    ];
    for (const variant of new Set(layout.map((r) => String(r.variant)))) {
      if (variant.startsWith('anchor-') && variant !== 'anchor-0')
        contrasts.push([variant, 'anchor-0']);
    }
    group(
      layout,
      Object.keys(layout[0]).filter(
        (k) => !['variant', 'seed', 'pooledN'].includes(k),
      ),
      contrasts,
    );
    group(
      bases.filter((r) => r.seed !== null),
      [
        'knn5',
        'knn10',
        'knn20',
        'trust12',
        'cont12',
        'distCorr',
        'targetCos',
        'targetDrift',
        'catPurity8',
        'snapRms',
      ],
      [
        ['base-z-random', 'base-raw-random'],
        ['base-z-pca', 'base-z-random'],
        ['base-z-hinted', 'base-z-pca'],
        ['base-z-hinted', 'base-z-category'],
        ['base-z-hinted', 'base-raw-hinted'],
      ],
    );
  }
  return rows;
}
