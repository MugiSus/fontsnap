export type FontStyle = 'normal' | 'italic';

export const WEIGHT_STEPS = [
  100, 200, 300, 400, 500, 600, 700, 800, 900,
] as const;
export type WeightStep = (typeof WEIGHT_STEPS)[number];

export interface FontVariant {
  /** Unique identifier for the family record, e.g. "Inter:400:normal" */
  id: string;
  /** Google Fonts family name, e.g. "Inter" */
  family: string;
  /** Rendered numeric weight 100..900 */
  weight: number;
  /** All upright numeric weights supported by this family on Google Fonts */
  availableWeights: number[];
  /** Supported Google Fonts script subsets (e.g. "latin", "japanese", "cyrillic") */
  subsets: string[];
  /** Font style */
  style: FontStyle;
  /** Human-readable weight & style label, e.g. "Regular 400", "Bold 700" */
  weightLabel: string;
  /** Google Fonts category: sans-serif, serif, display, handwriting, monospace */
  category: string;
  /** Grid column index (0 .. gridCols - 1) */
  gridX: number;
  /** Grid row index (0 .. gridRows - 1) */
  gridY: number;
  /** Normalized 2D embedding coordinate [0, 1] */
  embedX: number;
  /** Normalized 2D embedding coordinate [0, 1] */
  embedY: number;
  /** AHC cluster ID (0 .. clusterCount - 1) */
  clusterId: number;
  /** Circular dendrogram color angle in radians [0, 2*PI) */
  clusterAngle: number;
  /** Precomputed sRGB cluster color in [0, 1]^3 for WebGL shaders */
  clusterColor: [number, number, number];
  /** Precomputed CSS color string (JzCzhz gamut-mapped) */
  clusterCssColor: string;
  /** Heuristic typographic descriptor for this cluster (e.g. "Formal Serif-ish") */
  clusterLabel?: string;
}

/**
 * Compact per-weight ShuffleSnap grid layout.
 * Each entry is `[fontIndexInDataset, gridX, gridY, embedX?, embedY?]`.
 */
export type WeightMapEntry = [number, number, number, number?, number?];

export interface WeightMapLayout {
  weight: WeightStep;
  gridCols: number;
  gridRows: number;
  entries: WeightMapEntry[];
}

export interface FontDataset {
  version: string;
  generatedAt: string;
  algorithm: string;
  gridCols: number;
  gridRows: number;
  totalFonts: number;
  clusterCount: number;
  fonts: FontVariant[];
  weightMaps: Record<string, WeightMapLayout>;
}

/**
 * Canonical identity of a user font selection (family + weight at selection time).
 */
export interface FontSelectionKey {
  fontId: string;
  weight: WeightStep;
}

export interface SpecimenMetadataOptions {
  showLabel?: boolean;
  showFamily?: boolean;
  showWeightStyle?: boolean;
  showCharset?: boolean;
  showCategory?: boolean;
  showClusterSwatch?: boolean;
}

export const WEIGHT_NAMES: Record<number, string> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  400: 'Regular',
  500: 'Medium',
  600: 'SemiBold',
  700: 'Bold',
  800: 'ExtraBold',
  900: 'Black',
};

export function formatWeightStyle(weight: number, style: FontStyle): string {
  const name = WEIGHT_NAMES[weight] ?? `${weight}`;
  if (style === 'italic') {
    return weight === 400 ? `Italic ${weight}` : `${name} Italic ${weight}`;
  }
  return `${name} ${weight}`;
}

export function isWeightStep(value: number): value is WeightStep {
  return (WEIGHT_STEPS as readonly number[]).includes(value);
}

export function getSelectionKeyId(selection: FontSelectionKey): string {
  return `${selection.fontId}@${selection.weight}`;
}

/**
 * Builds the canonical Google Fonts face key for caching & lazy loading.
 */
export function getFontFaceKey(font: FontVariant, weight: number): string {
  return `${font.family}:${weight}:${font.style}`;
}

/**
 * Returns a copy of `font` materialized at a specific weight (for a weight map or history item).
 */
export function withFontWeight(
  font: FontVariant,
  weight: number,
  gridX = font.gridX,
  gridY = font.gridY,
  embedX = font.embedX,
  embedY = font.embedY,
): FontVariant {
  return {
    ...font,
    weight,
    weightLabel: formatWeightStyle(weight, font.style),
    gridX,
    gridY,
    embedX,
    embedY,
  };
}
