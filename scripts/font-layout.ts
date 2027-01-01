// Shared by the offline generator and the layout benchmark. No I/O or CLI side effects.
import {
  ShuffleSnapLayout,
  PCAReducer,
  UMAPReducer,
  computeAttributeHintedInit,
  computeStyleHintedInit,
  normalizePoints,
  orientToAttributeAxes,
  orientToStyleCompass,
} from '../src/pipeline/index.ts';
import type { GridCell, Point2D } from '../src/pipeline/index.ts';
import { WEIGHT_STEPS } from '../src/types/font.ts';
import type { FontStyle, WeightStep } from '../src/types/font.ts';

// The 35 FontCLIP-trained O'Donovan attributes (excluding untrained capitals & monospace)
export const FONTCLIP_ATTRIBUTES = [
  'angular',
  'artistic',
  'attention-grabbing',
  'attractive',
  'bad',
  'boring',
  'calm',
  'charming',
  'clumsy',
  'complex',
  'cursive',
  'delicate',
  'disorderly',
  'display',
  'dramatic',
  'formal',
  'fresh',
  'friendly',
  'gentle',
  'graceful',
  'happy',
  'italic',
  'legible',
  'modern',
  'playful',
  'pretentious',
  'serif',
  'sharp',
  'sloppy',
  'soft',
  'strong',
  'technical',
  'thin',
  'warm',
  'wide',
] as const;

export type PrecomputeMode =
  | 'style-hinted'
  | 'procrustes'
  | 'transform'
  | 'baseline';

export interface CandidateFont {
  id: string;
  family: string;
  weight: number;
  availableWeights: number[];
  subsets: string[];
  style: FontStyle;
  weightLabel: string;
  category: string;
}

export interface FeatureCacheEntry {
  ttfSha1: string;
  attrs35: number[];
}

export interface FeatureCacheFile {
  version: 1;
  algorithm: string;
  directionsSha1: string;
  entries: Record<string, FeatureCacheEntry>;
}

export interface CatalogCacheFile {
  version: 1;
  generatedAt: string;
  algorithm: string;
  candidates: CandidateFont[];
  validFamilyIds: string[];
  faceCountResolved: number;
  faceCountExtracted: number;
  faceCountFallback: number;
}

export const DEFAULT_SEED = 42;
export const DEFAULT_ANCHOR = 0.25;
export const UMAP_OPTIONS = {
  nNeighbors: 15,
  minDist: 0.12,
  spread: 1,
  nEpochs: 350,
  pcaPreDims: 35,
};
export const INIT_SCALE = 4;
export const SNAP_OPTIONS = {
  seed: 0,
  windowSize: 8,
  ratio: Math.SQRT2,
  tol: 1e-12,
  normalize: 'fit',
} as const;

export interface Slice {
  indices: number[];
  features: number[][];
  categories: string[];
  // Keys actually used in the generator. Distinguish italic-only faces from
  // missing weights that had to borrow another face's feature vector.
  faceKeys: string[];
}

export function prepareSlices(
  families: CandidateFont[],
  entries: FeatureCacheFile['entries'],
) {
  function slice(weight?: WeightStep): Slice {
    const indices: number[] = [];
    const features: number[][] = [];
    const categories: string[] = [];
    const faceKeys: string[] = [];
    families.forEach((font, i) => {
      if (weight && !font.availableWeights.includes(weight)) return;
      const normal = `${font.family}:${weight}:normal`;
      const key = weight && entries[normal] ? normal : font.id;
      const row = entries[key]?.attrs35;
      if (!row?.length || !row.every(Number.isFinite))
        throw new Error(`Invalid features for ${key}`);
      indices.push(i);
      features.push(row);
      categories.push(font.category);
      faceKeys.push(key);
    });
    return { indices, features, categories, faceKeys };
  }
  return {
    base: slice(),
    weights: new Map(WEIGHT_STEPS.map((w) => [w, slice(w)])),
  };
}

const snap = new ShuffleSnapLayout();
export const SNAP_NAME = snap.name;

export interface Grid {
  cols: number;
  rows: number;
  cells: GridCell[];
}

export function snapToGrid(rawPoints: Point2D[]) {
  const cols = Math.max(1, Math.ceil(Math.sqrt(rawPoints.length)));
  const rows = Math.max(1, Math.ceil(rawPoints.length / cols));
  const cells = snap.layout(rawPoints, { cols, rows, ...SNAP_OPTIONS });
  const { px, py } = normalizePoints(
    rawPoints,
    cols,
    rows,
    SNAP_OPTIONS.normalize,
  );
  const maxCol = Math.max(1, cols - 1);
  const maxRow = Math.max(1, rows - 1);
  const points = rawPoints.map((_, i) => ({
    x: cols > 1 ? px[i] / maxCol : 0.5,
    y: rows > 1 ? py[i] / maxRow : 0.5,
  }));
  return { cols, rows, points, cells };
}

export function fitBase(
  base: Slice,
  options: {
    seed: number;
    standardize: boolean;
    init: 'random' | 'pca' | 'hinted' | 'category-hinted';
  },
) {
  const { seed, standardize, init } = options;
  const initPoints =
    init === 'hinted'
      ? computeAttributeHintedInit(base.features, FONTCLIP_ATTRIBUTES)
      : init === 'category-hinted'
        ? computeStyleHintedInit(base.features, base.categories)
        : init === 'pca'
          ? new PCAReducer()
              .reduce(base.features, 2)
              .map(([x, y]) => ({ x, y }))
          : undefined;
  const model = new UMAPReducer({ ...UMAP_OPTIONS, seed }).fitAndTransformModel(
    base.features,
    { standardize, initPoints, initScale: INIT_SCALE },
  );
  const rawPoints =
    init === 'hinted'
      ? orientToAttributeAxes(
          model.rawPoints,
          base.features,
          FONTCLIP_ATTRIBUTES,
        )
      : init === 'category-hinted'
        ? orientToStyleCompass(model.rawPoints, base.categories)
        : model.rawPoints;
  return {
    ...snapToGrid(rawPoints),
    rawPoints,
    model,
  };
}

export type BaseMap = ReturnType<typeof fitBase>;

export function layoutWeight(
  weight: WeightStep,
  slice: Slice,
  base: BaseMap,
  options: {
    mode: PrecomputeMode | 'independent';
    seed: number;
    anchorStrength: number;
  },
) {
  const { mode, seed, anchorStrength } = options;
  const anchors = slice.indices.map((i) => base.rawPoints[i]);
  if (mode === 'baseline')
    return snapToGrid(slice.indices.map((i) => base.rawPoints[i]));
  if (mode === 'transform') {
    const transformed = base.model.transform(slice.features);
    return snapToGrid(
      orientToAttributeAxes(
        transformed.rawPoints,
        slice.features,
        FONTCLIP_ATTRIBUTES,
      ),
    );
  }
  const hinted = mode === 'style-hinted';
  const reducer = new UMAPReducer({
    ...UMAP_OPTIONS,
    seed: hinted ? seed : seed + weight,
  });
  const projected = reducer.projectWithHints(slice.features, {
    standardize: true,
    initPoints: hinted ? anchors : undefined,
    anchorPoints: hinted ? anchors : undefined,
    anchorStrength: hinted ? anchorStrength : 0,
    postAlignAnchors: mode === 'independent' ? undefined : anchors,
    postAlignAllowReflection: true,
    initScale: INIT_SCALE,
  });
  return snapToGrid(projected.rawPoints);
}
