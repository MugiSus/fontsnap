export interface Point2D {
  x: number;
  y: number;
}

export interface GridCell {
  col: number;
  row: number;
}

export type NormalizeMode = 'bbox' | 'fit' | 'none';

export interface FeatureExtractor<TInput> {
  readonly name: string;
  extract(items: readonly TInput[]): number[][];
}

export interface DimensionalityReducer {
  readonly name: string;
  project(features: readonly number[][]): Point2D[];
}

export interface GridLayoutOptions {
  cols: number;
  rows: number;
  seed?: number;
  windowSize?: number;
  ratio?: number;
  tol?: number;
  normalize?: NormalizeMode;
}

export interface GridLayoutAlgorithm {
  readonly name: string;
  layout(points: readonly Point2D[], options: GridLayoutOptions): GridCell[];
}
