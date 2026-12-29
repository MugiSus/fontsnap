import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FontDataset } from '../../src/types/font.ts';
import { WEIGHT_STEPS, isWeightStep } from '../../src/types/font.ts';
import { FONTCLIP_ATTRIBUTES, prepareSlices } from '../font-layout.ts';
import type {
  CandidateFont,
  CatalogCacheFile,
  FeatureCacheFile,
  Grid,
  Slice,
} from '../font-layout.ts';

export function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function validateGrid(grid: Grid, n: number, label: string) {
  const { cols, rows, cells } = grid;
  if (
    ![cols, rows].every((x) => Number.isSafeInteger(x) && x > 0 && x <= n) ||
    cells.length !== n
  )
    throw new Error(`${label}: inconsistent grid dimensions or family count`);
  const seen = new Set<number>();
  for (const { col, row } of cells) {
    const key = row * cols + col;
    if (
      !Number.isInteger(col) ||
      !Number.isInteger(row) ||
      col < 0 ||
      col >= cols ||
      row < 0 ||
      row >= rows ||
      seen.has(key)
    )
      throw new Error(`${label}: invalid or repeated cell (${col},${row})`);
    seen.add(key);
  }
}

// Align the snapshot to the catalog by family ID, never by file position.
function readGrids(
  data: FontDataset,
  families: CandidateFont[],
  slices: ReturnType<typeof prepareSlices>,
) {
  const index = new Map(families.map((f, i) => [f.id, i]));
  const order = data.fonts.map((f) => {
    const i = index.get(f.id);
    if (
      i === undefined ||
      f.category !== families[i].category ||
      f.family !== families[i].family ||
      f.style !== families[i].style ||
      f.weight !== families[i].weight ||
      f.availableWeights.length !== families[i].availableWeights.length ||
      !families[i].availableWeights.every((w) => f.availableWeights.includes(w))
    )
      throw new Error(`Dataset does not match catalog for ${f.id}`);
    return i;
  });
  if (
    data.totalFonts !== families.length ||
    order.length !== families.length ||
    new Set(order).size !== order.length ||
    Object.keys(data.weightMaps).length !== WEIGHT_STEPS.length
  )
    throw new Error('Dataset inventory differs from catalog');
  const base: Grid = { cols: data.gridCols, rows: data.gridRows, cells: [] };
  data.fonts.forEach((f, i) => {
    base.cells[order[i]] = { col: f.gridX, row: f.gridY };
  });
  validateGrid(base, families.length, 'saved/base');
  const weights = new Map(
    WEIGHT_STEPS.map((w) => {
      const map = data.weightMaps[w];
      const indices = slices.weights.get(w)!.indices;
      if (!map || map.weight !== w || map.entries.length !== indices.length)
        throw new Error(`Missing or inconsistent weight map ${w}`);
      const byFamily = new Map<number, Grid['cells'][number]>();
      for (const [i, col, row] of map.entries) {
        if (
          !Number.isInteger(i) ||
          order[i] === undefined ||
          byFamily.has(order[i])
        )
          throw new Error(`Invalid family index ${i} at ${w}`);
        byFamily.set(order[i], { col, row });
      }
      const cells = indices.map((i) => {
        const cell = byFamily.get(i);
        if (!cell) throw new Error(`Missing ${families[i].family} at ${w}`);
        return cell;
      });
      const grid = { cols: map.gridCols, rows: map.gridRows, cells };
      validateGrid(grid, indices.length, `saved/${w}`);
      return [w, grid];
    }),
  );
  return { base, weights };
}

export function observed(
  slice: Slice,
  families: CandidateFont[],
  weight: number | 'base',
  j: number,
) {
  const f = families[slice.indices[j]];
  return (
    weight === 'base' ||
    slice.faceKeys[j] === `${f.family}:${weight}:${f.style}`
  );
}

export async function loadInputs(
  cacheDir: string,
  dataset: string,
  reference?: string,
) {
  const files = [
    path.join(cacheDir, 'fontclip-catalog-v1.json'),
    path.join(cacheDir, 'fontclip-features-v1.json'),
    dataset,
  ];
  const [catalogBytes, featureBytes, gridBytes] = await Promise.all(
    files.map((f) => readFile(f)),
  );
  const catalog = JSON.parse(catalogBytes.toString()) as CatalogCacheFile;
  const cache = JSON.parse(featureBytes.toString()) as FeatureCacheFile;
  const data = JSON.parse(gridBytes.toString()) as FontDataset;
  if (
    catalog.version !== 1 ||
    cache.version !== 1 ||
    cache.algorithm !== 'fontclip-vit-b32-pangram-35attr' ||
    catalog.algorithm !== cache.algorithm ||
    !data.algorithm.startsWith(cache.algorithm + '+') ||
    !cache.directionsSha1
  )
    throw new Error(
      'Expected matching FontCLIP v1 catalog, feature cache and map',
    );
  const valid = new Set(catalog.validFamilyIds);
  const families = catalog.candidates.filter((f) => valid.has(f.id));
  if (
    !families.length ||
    families.length !== valid.size ||
    valid.size !== catalog.validFamilyIds.length ||
    new Set(families.map((f) => f.id)).size !== valid.size ||
    new Set(families.map((f) => f.family)).size !== valid.size
  )
    throw new Error('Missing or duplicate family in catalog');
  for (const f of families) {
    if (
      f.id !== `${f.family}:${f.weight}:${f.style}` ||
      !f.availableWeights.length ||
      new Set(f.availableWeights).size !== f.availableWeights.length ||
      !f.availableWeights.every(isWeightStep)
    )
      throw new Error(`Invalid catalog record ${f.id}`);
  }
  const slices = prepareSlices(families, cache.entries);
  const substitutions = [];
  for (const [w, slice] of slices.weights) {
    for (const [j, i] of slice.indices.entries()) {
      const f = families[i];
      if (slice.faceKeys[j] !== `${f.family}:${w}:normal`) {
        substitutions.push({
          family: f.family,
          weight: w,
          used: slice.faceKeys[j],
          observed: observed(slice, families, w, j),
        });
      }
    }
  }
  for (const slice of [slices.base, ...slices.weights.values()]) {
    if (slice.features.some((row) => row.length !== FONTCLIP_ATTRIBUTES.length))
      throw new Error('All faces must use 35 finite FontCLIP scores');
  }
  if (
    substitutions.length !== catalog.faceCountFallback ||
    catalog.faceCountExtracted + catalog.faceCountFallback !==
      Array.from(slices.weights.values()).reduce(
        (n, s) => n + s.indices.length,
        0,
      )
  )
    throw new Error(
      'Coverage differs from the feature cache used to generate the catalog',
    );
  const saved = readGrids(data, families, slices);
  const archiveBytes = reference ? await readFile(reference) : null;
  const archive = archiveBytes
    ? (JSON.parse(archiveBytes.toString()) as FontDataset)
    : null;
  if (archive && !archive.algorithm.startsWith(cache.algorithm + '+'))
    throw new Error('Reference grid feature model differs from catalog');
  const archived = archive ? readGrids(archive, families, slices) : null;
  const provenance = {
    catalogSha256: digest(catalogBytes),
    featuresSha256: digest(featureBytes),
    datasetSha256: digest(gridBytes),
    reference:
      archive && archiveBytes
        ? {
            datasetSha256: digest(archiveBytes),
            algorithm: archive.algorithm,
            version: archive.version,
            generatedAt: archive.generatedAt,
          }
        : null,
    directionsSha1: cache.directionsSha1,
    algorithm: data.algorithm,
    version: data.version,
    generatedAt: data.generatedAt,
    families: families.length,
    substitutions,
  };
  return {
    families,
    slices,
    saved,
    archived,
    provenance,
    inputs: {
      'fontclip-catalog-v1.json': catalogBytes,
      'fontclip-features-v1.json': featureBytes,
      'fonts.json': gridBytes,
      ...(archiveBytes ? { 'reference.json': archiveBytes } : {}),
    },
  };
}
