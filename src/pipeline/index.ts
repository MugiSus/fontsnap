export * from './interfaces.ts';
export { HOGGlyphFeatureExtractor } from './features/hogGlyphExtractor.ts';
export type {
  GlyphBitmap,
  GlyphFeatureInput,
  HOGGlyphExtractorOptions,
} from './features/hogGlyphExtractor.ts';
export { TypographicFeatureExtractor } from './features/typographicExtractor.ts';
export type { FontFeatureInput } from './features/typographicExtractor.ts';
export { PCAReducer } from './projection/pca.ts';
export { UMAPReducer } from './projection/umap.ts';
export type {
  UMAPFittedModel,
  UMAPHintOptions,
  UMAPProjectionResult,
  UMAPReducerOptions,
} from './projection/umap.ts';
export {
  CANONICAL_STYLE_COMPASS,
  alignProcrustes2D,
  computeStyleHintedInit,
  normalizePointsUnitSquare,
  orientToStyleCompass,
  scalePointsIsotropic,
  standardizeFeatureColumns,
} from './projection/styleHinting.ts';
export type { ProcrustesOptions } from './projection/styleHinting.ts';
export {
  ShuffleSnapLayout,
  normalizePoints,
  solveRectangularLAP,
} from './layout/shufflesnap.ts';
export { runAHC, angleToClusterColor } from './clustering/ahc.ts';
export type { AHCConfig, AHCResult, LinkageMethod } from './clustering/ahc.ts';
export {
  labelFontClipClusters,
  labelLiveGlyphClusters,
} from './clustering/clusterLabeler.ts';
