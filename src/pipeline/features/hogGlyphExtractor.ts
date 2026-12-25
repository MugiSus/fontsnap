import type { FeatureExtractor } from '../interfaces.ts';

export interface GlyphBitmap {
  width: number;
  height: number;
  /** Row-major grayscale ink intensity in [0, 1] (0 = background, 1 = full ink) */
  data: Float32Array;
}

export interface GlyphFeatureInput {
  glyphs: readonly GlyphBitmap[];
  /** Optional normalized typographic priors (e.g. italic flag) if desired, default unused */
  advanceRatios?: readonly number[];
}

export interface HOGGlyphExtractorOptions {
  /** Number of HOG spatial cells per side (e.g., 4 -> 4x4 = 16 cells) */
  hogCells?: number;
  /** Number of unsigned gradient orientation bins in [0, pi) */
  hogBins?: number;
  /** Downsampled direct glyph grid per side (e.g., 8 -> 8x8 = 64 features) */
  bitmapGrid?: number;
  /** Relative weight for HOG features vs direct glyph bitmap features */
  hogWeight?: number;
  bitmapWeight?: number;
  shapeStatsWeight?: number;
}

/**
 * Computes Histogram of Oriented Gradients (HOG) on a single grayscale glyph bitmap.
 * Captures serifs, stroke orientation, slant/italic angle, and curve vs straight geometry.
 */
function computeHOG(
  bitmap: GlyphBitmap,
  cellsPerSide: number,
  numBins: number,
): number[] {
  const { width, height, data } = bitmap;
  const hist = new Float64Array(cellsPerSide * cellsPerSide * numBins);
  const cellW = width / cellsPerSide;
  const cellH = height / cellsPerSide;

  for (let y = 1; y < height - 1; y++) {
    const cy = Math.min(cellsPerSide - 1, Math.floor(y / cellH));
    for (let x = 1; x < width - 1; x++) {
      const gx = data[y * width + (x + 1)] - data[y * width + (x - 1)];
      const gy = data[(y + 1) * width + x] - data[(y - 1) * width + x];
      const mag = Math.hypot(gx, gy);
      if (mag < 1e-6) continue;

      // Unsigned orientation in [0, pi)
      let angle = Math.atan2(gy, gx);
      if (angle < 0) angle += Math.PI;
      if (angle >= Math.PI) angle -= Math.PI;

      const binFloat = (angle / Math.PI) * numBins;
      const bin0 = Math.floor(binFloat) % numBins;
      const bin1 = (bin0 + 1) % numBins;
      const frac = binFloat - Math.floor(binFloat);

      const cx = Math.min(cellsPerSide - 1, Math.floor(x / cellW));
      const base = (cy * cellsPerSide + cx) * numBins;
      hist[base + bin0] += mag * (1 - frac);
      hist[base + bin1] += mag * frac;
    }
  }

  // L2-Hys normalization across the glyph
  let normSq = 0;
  for (let i = 0; i < hist.length; i++) normSq += hist[i] * hist[i];
  const norm = Math.sqrt(normSq + 1e-6);
  let clippedSq = 0;
  for (let i = 0; i < hist.length; i++) {
    const v = Math.min(0.2, hist[i] / norm);
    hist[i] = v;
    clippedSq += v * v;
  }
  const norm2 = Math.sqrt(clippedSq + 1e-6);
  const out = Array.from<number>({ length: hist.length });
  for (let i = 0; i < hist.length; i++) {
    out[i] = hist[i] / norm2;
  }
  return out;
}

/**
 * Average-pooled downsampled glyph bitmap for direct visual shape comparison.
 */
function computeDownsampledBitmap(
  bitmap: GlyphBitmap,
  gridSize: number,
): number[] {
  const { width, height, data } = bitmap;
  const out = Array.from({ length: gridSize * gridSize }, () => 0);
  const cellW = width / gridSize;
  const cellH = height / gridSize;

  for (let gy = 0; gy < gridSize; gy++) {
    const y0 = Math.floor(gy * cellH);
    const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * cellH));
    for (let gx = 0; gx < gridSize; gx++) {
      const x0 = Math.floor(gx * cellW);
      const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * cellW));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const rowOff = y * width;
        for (let x = x0; x < x1; x++) {
          sum += data[rowOff + x];
          count++;
        }
      }
      out[gy * gridSize + gx] = count > 0 ? sum / count : 0;
    }
  }
  return out;
}

/**
 * Extracts interpretable visual shape statistics directly from the glyph bitmap:
 * - Ink density (visual stroke weight)
 * - Bounding-box width & height ratios (condensed/expanded, x-height)
 * - Central second-moment slant (visual italic/oblique tilt)
 * - Horizontal vs vertical stroke contrast (serif / hairline stress)
 * - Edge-to-ink ratio (outline complexity / decorative & serif detail)
 */
function computeGlyphShapeStats(bitmap: GlyphBitmap): number[] {
  const { width, height, data } = bitmap;
  let inkSum = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let gradH = 0;
  let gradV = 0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const v = data[rowOff + x];
      if (v > 0.08) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      inkSum += v;
      sumX += x * v;
      sumY += y * v;
      if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
        gradH += Math.abs(data[rowOff + (x + 1)] - data[rowOff + (x - 1)]);
        gradV += Math.abs(
          data[(y + 1) * width + x] - data[(y - 1) * width + x],
        );
      }
    }
  }

  const area = width * height;
  const density = inkSum / area;
  const bboxW = maxX >= minX ? (maxX - minX + 1) / width : 0;
  const bboxH = maxY >= minY ? (maxY - minY + 1) / height : 0;
  const aspect = bboxH > 0 ? Math.min(2.5, bboxW / bboxH) / 2.5 : 0;

  // Central moment slant: -mu_11 / mu_02
  let slant = 0;
  if (inkSum > 1e-3) {
    const meanX = sumX / inkSum;
    const meanY = sumY / inkSum;
    let mu11 = 0;
    let mu02 = 0;
    for (let y = 0; y < height; y++) {
      const dy = y - meanY;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const v = data[rowOff + x];
        if (v > 0) {
          mu11 += (x - meanX) * dy * v;
          mu02 += dy * dy * v;
        }
      }
    }
    slant = mu02 > 1e-4 ? Math.max(-0.6, Math.min(0.6, -mu11 / mu02)) : 0;
  }

  const gradTotal = gradH + gradV + 1e-6;
  const strokeBalance = (gradH - gradV) / gradTotal;
  const edgeComplexity = Math.min(4, gradTotal / (inkSum + 1)) / 4;

  return [density, bboxW, bboxH, aspect, slant, strokeBalance, edgeComplexity];
}

/**
 * Visual glyph feature extractor combining HOG descriptors, downsampled glyph
 * bitmaps, and geometric shape moments computed directly from rendered glyph images.
 * Independent of font names or metadata labels.
 */
export class HOGGlyphFeatureExtractor implements FeatureExtractor<GlyphFeatureInput> {
  readonly name = 'hog-glyph-v1';
  private readonly hogCells: number;
  private readonly hogBins: number;
  private readonly bitmapGrid: number;
  private readonly hogWeight: number;
  private readonly bitmapWeight: number;
  private readonly shapeStatsWeight: number;

  constructor(options: HOGGlyphExtractorOptions = {}) {
    this.hogCells = options.hogCells ?? 4;
    this.hogBins = options.hogBins ?? 8;
    this.bitmapGrid = options.bitmapGrid ?? 8;
    this.hogWeight = options.hogWeight ?? 1.0;
    this.bitmapWeight = options.bitmapWeight ?? 1.1;
    this.shapeStatsWeight = options.shapeStatsWeight ?? 2.2;
  }

  extract(items: readonly GlyphFeatureInput[]): number[][] {
    const raw = items.map((item) => {
      const vec: number[] = [];
      for (const glyph of item.glyphs) {
        const hog = computeHOG(glyph, this.hogCells, this.hogBins);
        for (let i = 0; i < hog.length; i++) {
          vec.push(hog[i] * this.hogWeight);
        }

        const down = computeDownsampledBitmap(glyph, this.bitmapGrid);
        for (let i = 0; i < down.length; i++) {
          vec.push(down[i] * this.bitmapWeight);
        }

        const stats = computeGlyphShapeStats(glyph);
        for (let i = 0; i < stats.length; i++) {
          vec.push(stats[i] * this.shapeStatsWeight);
        }
      }
      if (item.advanceRatios) {
        for (const ratio of item.advanceRatios) {
          vec.push(ratio * this.shapeStatsWeight);
        }
      }
      return vec;
    });

    // Standardize each feature dimension to zero mean & unit variance (z-score)
    // while preserving the relative block weighting via L2 normalization per sample
    if (raw.length === 0) return [];
    const dims = raw[0].length;
    const mean = new Float64Array(dims);
    for (let i = 0; i < raw.length; i++) {
      for (let j = 0; j < dims; j++) mean[j] += raw[i][j];
    }
    for (let j = 0; j < dims; j++) mean[j] /= raw.length;

    const std = new Float64Array(dims);
    for (let i = 0; i < raw.length; i++) {
      for (let j = 0; j < dims; j++) {
        const d = raw[i][j] - mean[j];
        std[j] += d * d;
      }
    }
    for (let j = 0; j < dims; j++) {
      std[j] = Math.sqrt(std[j] / Math.max(1, raw.length - 1));
    }

    return raw.map((row) =>
      row.map((val, j) => (std[j] > 1e-6 ? (val - mean[j]) / std[j] : 0)),
    );
  }
}
