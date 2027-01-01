export * from './interfaces.ts';
export { PCAReducer } from './projection/pca.ts';
export { UMAPReducer } from './projection/umap.ts';
export type {
  UMAPFittedModel,
  UMAPHintOptions,
  UMAPProjectionResult,
  UMAPReducerOptions,
} from './projection/umap.ts';
export {
  CANONICAL_ATTRIBUTE_AXES,
  CANONICAL_GRADIENT_AXES,
  CANONICAL_STYLE_COMPASS,
  alignProcrustes2D,
  columnMoments,
  computeAttributeGradient2D,
  computeAttributeHintedInit,
  computeCanonicalAttributePca2D,
  computeStyleHintedInit,
  normalizePointsUnitSquare,
  orientByAttributeGradients,
  orientToAttributeAxes,
  orientToCanonicalAttributePca,
  orientToStyleCompass,
  scalePointsIsotropic,
  standardizeFeatureColumns,
} from './projection/styleHinting.ts';
export type {
  AttributeGradient2D,
  AttributeGradientAxesConfig,
  CanonicalAttributeAxesConfig,
  ProcrustesOptions,
} from './projection/styleHinting.ts';
export {
  ShuffleSnapLayout,
  normalizePoints,
  solveRectangularLAP,
} from './layout/shufflesnap.ts';
export { runAHC, angleToClusterColor } from './clustering/ahc.ts';
export type { AHCConfig, AHCResult, LinkageMethod } from './clustering/ahc.ts';
export { labelFontClipClusters } from './clustering/clusterLabeler.ts';
