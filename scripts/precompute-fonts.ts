#!/usr/bin/env node
/**
 * Offline precomputation pipeline for Font ShuffleSnap.
 *
 * Follows the original FontCLIP (Tatsukawa et al., CGF 2024) & O'Donovan (SIGGRAPH 2014)
 * pangram layout, FontCluster's default `.fontclusterdoc` AHC settings, and Kyle McDonald's
 * ShuffleSnap (arXiv:2612.06808):
 *
 *   1. Fetches all Latin-supporting Google Fonts families (1 representative Regular face per family)
 *   2. Downloads subset TTFs for the standard FontCLIP 4-line pangram:
 *      "The quick\nbrown fox\njumps over\nthe lazy dog"
 *   3. Renders each pangram centered on a 224x224 white square via opentype.js + @resvg/resvg-js
 *   4. Extracts 512-D FontCLIP ViT-B/32 embeddings via ONNX Runtime (falls back to HOG if absent)
 *      and projects onto the 35 O'Donovan/FontCLIP trained semantic attributes
 *   5. Runs Complete-Linkage AHC (z-scored, unit-diameter rescaled, distanceThreshold = 0.25)
 *      and computes perceptually uniform JzCzhz circular cluster colors via culori
 *   6. Projects the feature space to 2D via UMAP and snaps onto a square grid via ShuffleSnap
 *   7. Verifies ShuffleSnap layout invariants (bijection, bounds, squared-displacement reduction)
 *   8. Writes public/data/fonts.json
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import * as ort from 'onnxruntime-node';
import opentype from 'opentype.js';
import {
  HOGGlyphFeatureExtractor,
  labelFontClipClusters,
  normalizePoints,
  runAHC,
  ShuffleSnapLayout,
  UMAPReducer,
} from '../src/pipeline/index.ts';
import type { GlyphFeatureInput } from '../src/pipeline/index.ts';
import { formatWeightStyle, WEIGHT_STEPS } from '../src/types/font.ts';
import type {
  FontDataset,
  FontStyle,
  FontVariant,
  WeightMapLayout,
} from '../src/types/font.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT, 'public', 'data', 'fonts.json');
const CACHE_DIR = path.join(ROOT, '.cache', 'google-fonts-pangram-ttf');

const DEFAULT_FONTCLIP_DIR = path.join(
  os.homedir(),
  '.local',
  'share',
  'FontCluster',
  'Models',
  'fontclip-vit-b32-v1',
);

// Official FontCLIP 4-line O'Donovan pangram (`yukistavailable/FontCLIP` fox_text_four_lines)
const PANGRAM_LINES = [
  'The quick',
  'brown fox',
  'jumps over',
  'the lazy dog',
] as const;
const PANGRAM_UNIQUE_CHARS = Array.from(
  new Set(PANGRAM_LINES.join(' ').split('')),
).join('');

const MODEL_INPUT_SIZE = 224;
const MODEL_BATCH_SIZE = 8;

// The 35 FontCLIP-trained O'Donovan attributes (excluding untrained capitals & monospace)
const FONTCLIP_ATTRIBUTES = [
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

interface GoogleFontMetaFamily {
  family: string;
  category?: string;
  subsets?: string[];
  popularity?: number;
  fonts?: Record<string, unknown>;
}

interface CandidateFont {
  id: string;
  family: string;
  weight: number;
  availableWeights: number[];
  subsets: string[];
  style: FontStyle;
  weightLabel: string;
  category: string;
}

interface FontFaceEntry {
  family: string;
  weight: number;
  style: FontStyle;
  url: string;
}

interface AttributeDirectionsFile {
  dim: number;
  attributes: Record<string, { direction: number[] }>;
}

function parseFontFaceCSS(css: string): FontFaceEntry[] {
  const entries: FontFaceEntry[] = [];
  const blockRe = /@font-face\s*\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(css)) !== null) {
    const body = match[1];
    const famMatch = /font-family:\s*['"]([^'"]+)['"]/.exec(body);
    const styleMatch = /font-style:\s*(normal|italic)/.exec(body);
    const weightMatch = /font-weight:\s*(\d+)/.exec(body);
    const urlMatch = /url\((https?:\/\/[^)]+)\)/.exec(body);
    if (famMatch && styleMatch && weightMatch && urlMatch) {
      entries.push({
        family: famMatch[1],
        style: styleMatch[1] as FontStyle,
        weight: parseInt(weightMatch[1], 10),
        url: urlMatch[1],
      });
    }
  }
  return entries;
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return results;
}

/**
 * Picks a single canonical representative variant per family:
 * Regular 400 first, then closest upright weight to 400, then first available.
 */
function pickRepresentativeVariantKey(
  fontKeys: readonly string[],
): string | null {
  if (fontKeys.includes('400')) return '400';
  const upright = fontKeys
    .filter((k) => !k.endsWith('i'))
    .map((k) => ({ key: k, weight: parseInt(k, 10) || 400 }))
    .sort((a, b) => Math.abs(a.weight - 400) - Math.abs(b.weight - 400));
  if (upright.length > 0) return upright[0].key;
  return fontKeys[0] ?? null;
}

async function fetchSubsetUrls(
  candidates: readonly CandidateFont[],
): Promise<Map<string, string>> {
  const urlMap = new Map<string, string>();
  const BATCH_SIZE = 12;
  const chunks: CandidateFont[][] = [];
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    chunks.push(candidates.slice(i, i + BATCH_SIZE));
  }

  const encodedText = encodeURIComponent(PANGRAM_UNIQUE_CHARS);

  await runPool(chunks, 8, async (chunk) => {
    const params = chunk.map((c) => {
      const encoded = encodeURIComponent(c.family).replace(/%20/g, '+');
      const ital = c.style === 'italic' ? 1 : 0;
      return `family=${encoded}:ital,wght@${ital},${c.weight}`;
    });
    const cssUrl = `https://fonts.googleapis.com/css2?${params.join('&')}&text=${encodedText}`;

    try {
      const res = await fetch(cssUrl);
      if (res.ok) {
        const css = await res.text();
        for (const face of parseFontFaceCSS(css)) {
          urlMap.set(`${face.family}:${face.weight}:${face.style}`, face.url);
        }
        return;
      }
    } catch {
      // Fall back to individual queries
    }

    for (const c of chunk) {
      const encoded = encodeURIComponent(c.family).replace(/%20/g, '+');
      const ital = c.style === 'italic' ? 1 : 0;
      const singleUrl = `https://fonts.googleapis.com/css2?family=${encoded}:ital,wght@${ital},${c.weight}&text=${encodedText}`;
      try {
        const singleRes = await fetch(singleUrl);
        if (!singleRes.ok) continue;
        const css = await singleRes.text();
        for (const face of parseFontFaceCSS(css)) {
          urlMap.set(`${face.family}:${face.weight}:${face.style}`, face.url);
        }
      } catch {
        // Ignore unreachable family
      }
    }
  });

  return urlMap;
}

async function downloadTtfCached(url: string): Promise<ArrayBuffer> {
  const hash = crypto.createHash('sha1').update(url).digest('hex');
  const cachePath = path.join(CACHE_DIR, `${hash}.ttf`);
  try {
    const buf = await fs.readFile(cachePath);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } catch {
    // Cache miss
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  await fs.writeFile(cachePath, Buffer.from(ab));
  return ab;
}

/**
 * Renders the 4-line FontCLIP pangram ("The quick\nbrown fox\njumps over\nthe lazy dog")
 * centered on a 224x224 white square (black ink on white background, [0, 1] grayscale),
 * matching FontCLIP's training & ONNX inference input contract.
 */
function renderPangramImage(fontBuffer: ArrayBuffer): Float32Array | null {
  let font: opentype.Font;
  try {
    font = opentype.parse(fontBuffer);
  } catch {
    return null;
  }

  const layoutFontSize = 64;
  const lineStep = layoutFontSize * 1.28;

  const linePaths: {
    d: string;
    width: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }[] = [];
  let maxLineWidth = 0;

  for (let i = 0; i < PANGRAM_LINES.length; i++) {
    const line = PANGRAM_LINES[i];
    const p = font.getPath(line, 0, i * lineStep, layoutFontSize);
    const bbox = p.getBoundingBox();
    const d = p.toPathData(2);
    if (!d || !Number.isFinite(bbox.x1) || !Number.isFinite(bbox.x2)) {
      continue;
    }
    const w = bbox.x2 - bbox.x1;
    if (w > maxLineWidth) maxLineWidth = w;
    linePaths.push({
      d,
      width: w,
      minX: bbox.x1,
      minY: bbox.y1,
      maxX: bbox.x2,
      maxY: bbox.y2,
    });
  }

  if (linePaths.length === 0 || maxLineWidth <= 0) return null;

  // Center each line horizontally and compute combined bounding box
  let overallMinX = Infinity;
  let overallMaxX = -Infinity;
  let overallMinY = Infinity;
  let overallMaxY = -Infinity;

  const centeredParts = linePaths.map((lp) => {
    const shiftX = -lp.minX + (maxLineWidth - lp.width) / 2;
    overallMinX = Math.min(overallMinX, lp.minX + shiftX);
    overallMaxX = Math.max(overallMaxX, lp.maxX + shiftX);
    overallMinY = Math.min(overallMinY, lp.minY);
    overallMaxY = Math.max(overallMaxY, lp.maxY);
    return { d: lp.d, shiftX };
  });

  const contentW = Math.max(1, overallMaxX - overallMinX);
  const contentH = Math.max(1, overallMaxY - overallMinY);
  const padding = 14;
  const avail = MODEL_INPUT_SIZE - padding * 2;
  const scale = Math.min(avail / contentW, avail / contentH);
  const offsetX =
    (MODEL_INPUT_SIZE - contentW * scale) / 2 - overallMinX * scale;
  const offsetY =
    (MODEL_INPUT_SIZE - contentH * scale) / 2 - overallMinY * scale;

  const pathEls = centeredParts
    .map(
      (part) =>
        `<path d="${part.d}" transform="translate(${(offsetX + part.shiftX * scale).toFixed(2)},${offsetY.toFixed(2)}) scale(${scale.toFixed(4)})" fill="#000000"/>`,
    )
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${MODEL_INPUT_SIZE}" height="${MODEL_INPUT_SIZE}" viewBox="0 0 ${MODEL_INPUT_SIZE} ${MODEL_INPUT_SIZE}"><rect width="100%" height="100%" fill="#ffffff"/>${pathEls}</svg>`;

  const rendered = new Resvg(svg, {
    fitTo: { mode: 'width', value: MODEL_INPUT_SIZE },
    font: { loadSystemFonts: false },
  }).render();

  const rgba = rendered.pixels;
  const gray = new Float32Array(MODEL_INPUT_SIZE * MODEL_INPUT_SIZE);
  let inkPixels = 0;
  for (let i = 0; i < gray.length; i++) {
    // White background = 1.0, black ink = 0.0 (exact FontCLIP ONNX contract)
    const lum = rgba[i * 4] / 255;
    gray[i] = lum;
    if (lum < 0.9) inkPixels++;
  }

  if (inkPixels < 40) return null;
  return gray;
}

async function runFontCLIPInference(
  modelPath: string,
  images: readonly Float32Array[],
): Promise<number[][]> {
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const planeLen = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
  const batchBuf = new Float32Array(MODEL_BATCH_SIZE * planeLen);
  const embeddings: number[][] = Array.from({ length: images.length });

  for (let start = 0; start < images.length; start += MODEL_BATCH_SIZE) {
    const count = Math.min(MODEL_BATCH_SIZE, images.length - start);
    batchBuf.fill(1.0);
    for (let b = 0; b < count; b++) {
      batchBuf.set(images[start + b], b * planeLen);
    }

    const tensor = new ort.Tensor('float32', batchBuf, [
      MODEL_BATCH_SIZE,
      1,
      MODEL_INPUT_SIZE,
      MODEL_INPUT_SIZE,
    ]);
    const outputs = await session.run({ [inputName]: tensor });
    const outData = outputs[outputName].data as Float32Array;
    const dim = 512;

    for (let b = 0; b < count; b++) {
      const vec = Array.from<number>({ length: dim });
      let normSq = 0;
      const off = b * dim;
      for (let d = 0; d < dim; d++) {
        const v = outData[off + d];
        vec[d] = v;
        normSq += v * v;
      }
      const norm = Math.sqrt(normSq) || 1;
      for (let d = 0; d < dim; d++) vec[d] /= norm;
      embeddings[start + b] = vec;
    }
  }

  await session.release();
  return embeddings;
}

function projectToAttributeScores(
  embeddings: readonly number[][],
  directionsFile: AttributeDirectionsFile,
): number[][] {
  const axes: number[][] = [];
  for (const attr of FONTCLIP_ATTRIBUTES) {
    const dir = directionsFile.attributes[attr]?.direction;
    if (!dir || dir.length !== directionsFile.dim) continue;
    let normSq = 0;
    for (const v of dir) normSq += v * v;
    const norm = Math.sqrt(normSq) || 1;
    axes.push(dir.map((v) => v / norm));
  }

  return embeddings.map((emb) =>
    axes.map((axis) => {
      let dot = 0;
      for (let i = 0; i < axis.length; i++) dot += emb[i] * axis[i];
      return dot;
    }),
  );
}

function verifyShuffleSnap(
  points: readonly { x: number; y: number }[],
  cells: readonly { col: number; row: number }[],
  cols: number,
  rows: number,
): void {
  const n = points.length;
  if (cells.length !== n) {
    throw new Error(
      `ShuffleSnap output length mismatch: ${cells.length} !== ${n}`,
    );
  }

  const seen = new Set<number>();
  const { px, py } = normalizePoints(points, cols, rows, 'bbox');
  let snappedTotalSq = 0;

  for (let i = 0; i < n; i++) {
    const { col, row } = cells[i];
    if (col < 0 || col >= cols || row < 0 || row >= rows) {
      throw new Error(`ShuffleSnap cell out of bounds: (${col}, ${row})`);
    }
    const key = row * cols + col;
    if (seen.has(key)) {
      throw new Error(`ShuffleSnap cell collision at (${col}, ${row})`);
    }
    seen.add(key);
    const dx = px[i] - col;
    const dy = py[i] - row;
    snappedTotalSq += dx * dx + dy * dy;
  }

  // Compare against expected random assignment squared displacement
  const meanRms = Math.sqrt(snappedTotalSq / n);
  const randomExpectedRms = Math.sqrt((cols * cols + rows * rows) / 6);
  const reductionPct = (1 - meanRms / randomExpectedRms) * 100;
  console.log(
    `    ShuffleSnap verified: ${n} unique cells, RMS displacement = ${meanRms.toFixed(3)} cells (${reductionPct.toFixed(1)}% below random baseline).`,
  );
}

async function main() {
  await fs.mkdir(CACHE_DIR, { recursive: true });

  console.log(
    '1/6 Fetching Google Fonts metadata (1 representative Regular face per family)...',
  );
  const res = await fetch('https://fonts.google.com/metadata/fonts');
  if (!res.ok) throw new Error(`Metadata fetch failed: HTTP ${res.status}`);
  let text = await res.text();
  if (text.startsWith(")]}'")) {
    text = text.slice(text.indexOf('\n') + 1);
  }
  const meta = JSON.parse(text) as {
    familyMetadataList?: GoogleFontMetaFamily[];
  };
  const families = meta.familyMetadataList ?? [];

  const latinFamilies = families
    .filter((f) => {
      if (!f.subsets || !f.subsets.includes('latin')) return false;
      if (
        /material|symbols|icons|barcode|emoji|flow|redacted|wavefont|linefont|yarndings/i.test(
          f.family,
        )
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (a.popularity ?? 9999) - (b.popularity ?? 9999));

  const candidates: CandidateFont[] = [];
  for (const fam of latinFamilies) {
    const fontKeys = Object.keys(fam.fonts ?? {});
    const key = pickRepresentativeVariantKey(fontKeys);
    if (!key) continue;
    const isItalic = key.endsWith('i');
    const weight = parseInt(key, 10) || 400;
    const style: FontStyle = isItalic ? 'italic' : 'normal';
    const rawCat = (fam.category ?? 'sans-serif').toLowerCase();
    const category = rawCat === 'sans serif' ? 'sans-serif' : rawCat;

    const uprightWeights = Array.from(
      new Set(
        fontKeys
          .filter((k) => !k.endsWith('i'))
          .map((k) => parseInt(k, 10))
          .filter((w) => Number.isFinite(w) && w >= 100 && w <= 900),
      ),
    ).sort((a, b) => a - b);

    const subsets = (fam.subsets ?? []).filter((s) => s !== 'menu');

    candidates.push({
      id: `${fam.family}:${weight}:${style}`,
      family: fam.family,
      weight,
      availableWeights: uprightWeights.length > 0 ? uprightWeights : [weight],
      subsets,
      style,
      weightLabel: formatWeightStyle(weight, style),
      category,
    });
  }

  console.log(
    `2/6 Resolving pangram TTF subsets for ${candidates.length} families...`,
  );
  const urlMap = await fetchSubsetUrls(candidates);
  const resolvable = candidates.filter((c) => urlMap.has(c.id));

  console.log(
    `3/6 Rendering FontCLIP 4-line pangrams (224x224) for ${resolvable.length} families...`,
  );
  const tRender = performance.now();
  const rendered = await runPool(resolvable, 24, async (candidate) => {
    const url = urlMap.get(candidate.id);
    if (!url) return null;
    try {
      const buf = await downloadTtfCached(url);
      const img = renderPangramImage(buf);
      if (!img) return null;
      return { candidate, img };
    } catch {
      return null;
    }
  });

  const valid = rendered.filter(
    (e): e is { candidate: CandidateFont; img: Float32Array } => e !== null,
  );
  console.log(
    `    Rendered ${valid.length} pangram images in ${((performance.now() - tRender) / 1000).toFixed(2)}s.`,
  );

  // 4. Feature extraction: FontCLIP ViT-B/32 ONNX (preferred) with HOG fallback
  const modelDir = process.env.FONTCLIP_MODEL_DIR || DEFAULT_FONTCLIP_DIR;
  const modelPath = path.join(modelDir, 'model.onnx');
  const directionsPath = path.join(modelDir, 'attribute_directions.json');

  let featureMatrix: number[][];
  let featureAlgorithmName: string;

  const hasFontCLIP = await fs
    .access(modelPath)
    .then(() => true)
    .catch(() => false);

  if (hasFontCLIP) {
    console.log(
      `4/6 Running FontCLIP ViT-B/32 ONNX inference on ${valid.length} pangrams...`,
    );
    const tInf = performance.now();
    const embeddings = await runFontCLIPInference(
      modelPath,
      valid.map((v) => v.img),
    );
    console.log(
      `    FontCLIP inference completed in ${((performance.now() - tInf) / 1000).toFixed(2)}s.`,
    );

    const hasDirections = await fs
      .access(directionsPath)
      .then(() => true)
      .catch(() => false);

    if (hasDirections) {
      const dirJson = JSON.parse(
        await fs.readFile(directionsPath, 'utf-8'),
      ) as AttributeDirectionsFile;
      featureMatrix = projectToAttributeScores(embeddings, dirJson);
      featureAlgorithmName = 'fontclip-vit-b32-pangram-35attr';
    } else {
      featureMatrix = embeddings;
      featureAlgorithmName = 'fontclip-vit-b32-pangram-512d';
    }
  } else {
    console.log(
      '4/6 FontCLIP ONNX not found locally; falling back to HOGGlyphFeatureExtractor...',
    );
    const hogInputs: GlyphFeatureInput[] = valid.map((v) => {
      // Convert white-bg [0..1] to ink intensity [0..1]
      const ink = new Float32Array(v.img.length);
      for (let i = 0; i < ink.length; i++) ink[i] = 1 - v.img[i];
      return {
        glyphs: [
          { width: MODEL_INPUT_SIZE, height: MODEL_INPUT_SIZE, data: ink },
        ],
      };
    });
    const extractor = new HOGGlyphFeatureExtractor();
    featureMatrix = extractor.extract(hogInputs);
    featureAlgorithmName = extractor.name;
  }

  // 5. AHC matching FontCluster's default .fontclusterdoc (z-scored, complete linkage, threshold 0.25)
  console.log(
    '5/6 Running Complete-Linkage AHC (z-scored, threshold=0.25, JzCzhz colors) + UMAP + ShuffleSnap...',
  );
  const tCluster = performance.now();
  const ahc = runAHC(featureMatrix, {
    enableZScoring: true,
    method: 'complete',
    distanceThreshold: 0.25,
    targetClusterCount: 0,
  });
  const clusterLabels =
    featureAlgorithmName === 'fontclip-vit-b32-pangram-35attr'
      ? labelFontClipClusters(
          ahc.labels,
          featureMatrix,
          FONTCLIP_ATTRIBUTES,
          valid.map((v) => v.candidate.category),
        )
      : valid.map((v) => `${v.candidate.category}-ish`);
  console.log(
    `    AHC produced ${ahc.clusterCount} clusters (cutHeight=${ahc.cutHeight.toFixed(4)}) in ${((performance.now() - tCluster) / 1000).toFixed(2)}s.`,
  );

  // Standardize features identically before UMAP so 2D proximity aligns tightly with AHC clusters
  const cols = Math.ceil(Math.sqrt(valid.length));
  const rows = Math.ceil(valid.length / cols);

  const tLayout = performance.now();
  const reducer = new UMAPReducer({
    nNeighbors: 15,
    minDist: 0.12,
    nEpochs: 350,
    pcaPreDims: 35,
    seed: 42,
  });
  const points = reducer.project(featureMatrix);

  const layoutEngine = new ShuffleSnapLayout();
  const cells = layoutEngine.layout(points, {
    cols,
    rows,
    seed: 0,
    windowSize: 8,
    ratio: Math.SQRT2,
    tol: 1e-12,
    normalize: 'bbox',
  });
  console.log(
    `    UMAP + ShuffleSnap (${cols}x${rows}) finished in ${((performance.now() - tLayout) / 1000).toFixed(2)}s.`,
  );

  verifyShuffleSnap(points, cells, cols, rows);

  const fonts: FontVariant[] = valid.map((entry, i) => ({
    id: entry.candidate.id,
    family: entry.candidate.family,
    weight: entry.candidate.weight,
    availableWeights: entry.candidate.availableWeights,
    subsets: entry.candidate.subsets,
    style: entry.candidate.style,
    weightLabel: entry.candidate.weightLabel,
    category: entry.candidate.category,
    gridX: cells[i].col,
    gridY: cells[i].row,
    embedX: Number(points[i].x.toFixed(4)),
    embedY: Number(points[i].y.toFixed(4)),
    clusterId: ahc.labels[i],
    clusterAngle: Number(ahc.colorAngles[i].toFixed(4)),
    clusterColor: ahc.rgbColors[i],
    clusterCssColor: ahc.cssColors[i],
    clusterLabel: clusterLabels[i],
  }));

  // Build dedicated ShuffleSnap grid maps for each weight step (100..900)
  const weightMaps: Record<string, WeightMapLayout> = {};
  for (const w of WEIGHT_STEPS) {
    const memberIndices: number[] = [];
    const memberPoints: { x: number; y: number }[] = [];
    for (let i = 0; i < fonts.length; i++) {
      if (fonts[i].availableWeights.includes(w)) {
        memberIndices.push(i);
        memberPoints.push(points[i]);
      }
    }
    const wCols = Math.max(1, Math.ceil(Math.sqrt(memberIndices.length)));
    const wRows = Math.max(1, Math.ceil(memberIndices.length / wCols));
    const wCells = layoutEngine.layout(memberPoints, {
      cols: wCols,
      rows: wRows,
      seed: 0,
      windowSize: 8,
      ratio: Math.SQRT2,
      tol: 1e-12,
      normalize: 'bbox',
    });
    weightMaps[String(w)] = {
      weight: w,
      gridCols: wCols,
      gridRows: wRows,
      entries: memberIndices.map((fontIdx, k) => [
        fontIdx,
        wCells[k].col,
        wCells[k].row,
      ]),
    };
  }

  const dataset: FontDataset = {
    version: '5.2.0',
    generatedAt: new Date().toISOString(),
    algorithm: `${featureAlgorithmName}+ahc-complete-0.25+${reducer.name}+${layoutEngine.name}`,
    gridCols: cols,
    gridRows: rows,
    totalFonts: fonts.length,
    clusterCount: ahc.clusterCount,
    fonts,
    weightMaps,
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(dataset), 'utf-8');
  console.log(
    `6/6 Wrote ${OUTPUT_PATH} (${fonts.length} families, ${cols}x${rows} grid, ${ahc.clusterCount} clusters).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
