#!/usr/bin/env node
/**
 * Offline precomputation pipeline for Font ShuffleSnap (style-hinting branch).
 *
 *   1. Fetches all Latin-supporting Google Fonts families (representative Regular face
 *      for canonical dataset metadata & AHC clusters, plus all upright weights 100..900)
 *   2. Downloads subset TTFs for the standard FontCLIP 4-line pangram:
 *      "The quick\nbrown fox\njumps over\nthe lazy dog"
 *   3. Renders each pangram centered on a 224x224 white square via opentype.js + @resvg/resvg-js
 *   4. Extracts 512-D FontCLIP ViT-B/32 embeddings via ONNX Runtime and projects onto
 *      the 35 O'Donovan/FontCLIP trained semantic attributes (cached per face in .cache/)
 *   5. Runs Complete-Linkage AHC (z-scored, unit-diameter rescaled, distanceThreshold = 0.25)
 *      on representative faces and computes perceptually uniform JzCzhz cluster colors
 *   6. Projects the base map via style-compass-oriented UMAP + ShuffleSnap
 *   7. Projects each weight slice (100..900) using genuine per-weight FontCLIP features
 *      with style-hinting alignment (or selected --mode) + ShuffleSnap
 *   8. Verifies ShuffleSnap layout invariants and writes public/data/fonts.json
 *
 * CLI flags:
 *   --cache-only              Reuse .cache/fontclip-catalog-v1.json & fontclip-features-v1.json
 *   --mode=<mode>             style-hinted | procrustes | transform | baseline (default: style-hinted)
 *   --anchor-strength=<num>   Linearly decayed anchor pull for style-hinted mode (default: 0.25)
 *   --standardize-base        Z-score 35-D features before base UMAP (default: true except baseline)
 *   --no-standardize-base     Use raw 35-D features before base UMAP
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
  ShuffleSnapLayout,
  UMAPReducer,
  computeStyleHintedInit,
  labelFontClipClusters,
  normalizePoints,
  normalizePointsUnitSquare,
  orientToStyleCompass,
  runAHC,
} from '../src/pipeline/index.ts';
import type { GlyphFeatureInput, Point2D } from '../src/pipeline/index.ts';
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
const FEATURE_CACHE_PATH = path.join(
  ROOT,
  '.cache',
  'fontclip-features-v1.json',
);
const CATALOG_CACHE_PATH = path.join(
  ROOT,
  '.cache',
  'fontclip-catalog-v1.json',
);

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

interface GoogleFontMetaFamily {
  family: string;
  category?: string;
  subsets?: string[];
  popularity?: number;
  fonts?: Record<string, unknown>;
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

interface FeatureCacheEntry {
  ttfSha1: string;
  attrs35: number[];
}

interface FeatureCacheFile {
  version: 1;
  algorithm: string;
  directionsSha1: string;
  entries: Record<string, FeatureCacheEntry>;
}

interface CatalogCacheFile {
  version: 1;
  generatedAt: string;
  algorithm: string;
  candidates: CandidateFont[];
  validFamilyIds: string[];
  faceCountResolved: number;
  faceCountExtracted: number;
  faceCountFallback: number;
}

interface FaceRequest {
  key: string;
  family: string;
  weight: number;
  style: FontStyle;
}

interface CliArgs {
  cacheOnly: boolean;
  mode: PrecomputeMode;
  anchorStrength: number;
  standardizeBase: boolean | null;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let cacheOnly = false;
  let mode: PrecomputeMode = 'style-hinted';
  let anchorStrength = 0.25;
  let standardizeBase: boolean | null = null;

  for (const arg of argv) {
    if (arg === '--cache-only') {
      cacheOnly = true;
    } else if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length);
      if (
        val === 'style-hinted' ||
        val === 'procrustes' ||
        val === 'transform' ||
        val === 'baseline'
      ) {
        mode = val;
      } else {
        throw new Error(`Unsupported --mode: ${val}`);
      }
    } else if (arg.startsWith('--anchor-strength=')) {
      const num = Number(arg.slice('--anchor-strength='.length));
      if (!Number.isFinite(num) || num < 0) {
        throw new Error(`Invalid --anchor-strength: ${arg}`);
      }
      anchorStrength = num;
    } else if (arg === '--standardize-base') {
      standardizeBase = true;
    } else if (arg === '--no-standardize-base') {
      standardizeBase = false;
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  return { cacheOnly, mode, anchorStrength, standardizeBase };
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

function buildFamilyAxes(candidate: CandidateFont): FaceRequest[] {
  const byKey = new Map<string, FaceRequest>();
  for (const w of candidate.availableWeights) {
    if ((WEIGHT_STEPS as readonly number[]).includes(w)) {
      const key = `${candidate.family}:${w}:normal`;
      byKey.set(key, {
        key,
        family: candidate.family,
        weight: w,
        style: 'normal',
      });
    }
  }
  // Ensure canonical representative face is always requested (handles italic-only families)
  if (!byKey.has(candidate.id)) {
    byKey.set(candidate.id, {
      key: candidate.id,
      family: candidate.family,
      weight: candidate.weight,
      style: candidate.style,
    });
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (a.style !== b.style) return a.style === 'normal' ? -1 : 1;
    return a.weight - b.weight;
  });
}

function formatFamilyParam(
  family: string,
  axes: readonly FaceRequest[],
): string {
  const encoded = encodeURIComponent(family).replace(/%20/g, '+');
  const pairs = axes.map((a) => `${a.style === 'italic' ? 1 : 0},${a.weight}`);
  return `family=${encoded}:ital,wght@${pairs.join(';')}`;
}

async function fetchSubsetUrlsForFamilies(
  candidates: readonly CandidateFont[],
): Promise<{ urlMap: Map<string, string>; allRequests: FaceRequest[] }> {
  const urlMap = new Map<string, string>();
  const allRequests: FaceRequest[] = [];
  const encodedText = encodeURIComponent(PANGRAM_UNIQUE_CHARS);
  const basePrefix = 'https://fonts.googleapis.com/css2?';
  const suffix = `&text=${encodedText}`;
  const MAX_URL_LEN = 1400;
  const MAX_FAMILIES_PER_BATCH = 12;

  const familyItems: {
    candidate: CandidateFont;
    axes: FaceRequest[];
    param: string;
  }[] = [];

  for (const candidate of candidates) {
    const axes = buildFamilyAxes(candidate);
    allRequests.push(...axes);
    familyItems.push({
      candidate,
      axes,
      param: formatFamilyParam(candidate.family, axes),
    });
  }

  const chunks: (typeof familyItems)[] = [];
  let current: typeof familyItems = [];
  let currentLen = basePrefix.length + suffix.length;

  for (const item of familyItems) {
    const extraLen = item.param.length + (current.length > 0 ? 1 : 0);
    if (
      current.length > 0 &&
      (current.length >= MAX_FAMILIES_PER_BATCH ||
        currentLen + extraLen > MAX_URL_LEN)
    ) {
      chunks.push(current);
      current = [];
      currentLen = basePrefix.length + suffix.length;
    }
    current.push(item);
    currentLen += item.param.length + (current.length > 1 ? 1 : 0);
  }
  if (current.length > 0) chunks.push(current);

  async function fetchSingleFace(req: FaceRequest): Promise<void> {
    const param = formatFamilyParam(req.family, [req]);
    const singleUrl = `${basePrefix}${param}${suffix}`;
    try {
      const res = await fetch(singleUrl);
      if (!res.ok) return;
      const css = await res.text();
      for (const face of parseFontFaceCSS(css)) {
        urlMap.set(`${face.family}:${face.weight}:${face.style}`, face.url);
      }
    } catch {
      // Ignore unreachable face
    }
  }

  await runPool(chunks, 8, async (chunk) => {
    const cssUrl = `${basePrefix}${chunk.map((c) => c.param).join('&')}${suffix}`;
    try {
      const res = await fetch(cssUrl);
      if (res.ok) {
        const css = await res.text();
        for (const face of parseFontFaceCSS(css)) {
          urlMap.set(`${face.family}:${face.weight}:${face.style}`, face.url);
        }
        // Retry any missing individual axes from partial responses
        for (const item of chunk) {
          for (const req of item.axes) {
            if (!urlMap.has(req.key)) {
              await fetchSingleFace(req);
            }
          }
        }
        return;
      }
    } catch {
      // Fall back to per-family requests
    }

    for (const item of chunk) {
      const familyUrl = `${basePrefix}${item.param}${suffix}`;
      let ok = false;
      try {
        const res = await fetch(familyUrl);
        if (res.ok) {
          const css = await res.text();
          for (const face of parseFontFaceCSS(css)) {
            urlMap.set(`${face.family}:${face.weight}:${face.style}`, face.url);
          }
          ok = true;
        }
      } catch {
        // Fall through to single-face fallback
      }

      for (const req of item.axes) {
        if (!ok || !urlMap.has(req.key)) {
          await fetchSingleFace(req);
        }
      }
    }
  });

  return { urlMap, allRequests };
}

async function downloadTtfCached(
  url: string,
): Promise<{ buf: ArrayBuffer; sha1: string }> {
  const urlHash = crypto.createHash('sha1').update(url).digest('hex');
  const cachePath = path.join(CACHE_DIR, `${urlHash}.ttf`);
  try {
    const raw = await fs.readFile(cachePath);
    const sha1 = crypto.createHash('sha1').update(raw).digest('hex');
    return {
      buf: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
      sha1,
    };
  } catch {
    // Cache miss
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  const nodeBuf = Buffer.from(ab);
  await fs.writeFile(cachePath, nodeBuf);
  const sha1 = crypto.createHash('sha1').update(nodeBuf).digest('hex');
  return { buf: ab, sha1 };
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

    if (start > 0 && start % 800 === 0) {
      console.log(`    FontCLIP progress: ${start}/${images.length}`);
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
      return Number(dot.toFixed(6));
    }),
  );
}

function verifyShuffleSnap(
  points: readonly { x: number; y: number }[],
  cells: readonly { col: number; row: number }[],
  cols: number,
  rows: number,
  label = 'base',
): void {
  const n = points.length;
  if (cells.length !== n) {
    throw new Error(
      `ShuffleSnap [${label}] output length mismatch: ${cells.length} !== ${n}`,
    );
  }

  const seen = new Set<number>();
  const { px, py } = normalizePoints(points, cols, rows, 'bbox');
  let snappedTotalSq = 0;

  for (let i = 0; i < n; i++) {
    const { col, row } = cells[i];
    if (col < 0 || col >= cols || row < 0 || row >= rows) {
      throw new Error(
        `ShuffleSnap [${label}] cell out of bounds: (${col}, ${row})`,
      );
    }
    const key = row * cols + col;
    if (seen.has(key)) {
      throw new Error(
        `ShuffleSnap [${label}] cell collision at (${col}, ${row})`,
      );
    }
    seen.add(key);
    const dx = px[i] - col;
    const dy = py[i] - row;
    snappedTotalSq += dx * dx + dy * dy;
  }

  const meanRms = Math.sqrt(snappedTotalSq / n);
  const randomExpectedRms = Math.sqrt((cols * cols + rows * rows) / 6);
  const reductionPct = (1 - meanRms / randomExpectedRms) * 100;
  console.log(
    `    ShuffleSnap [${label}] verified: ${n} unique cells (${cols}x${rows}), RMS = ${meanRms.toFixed(3)} cells (${reductionPct.toFixed(1)}% below random).`,
  );
}

async function readJsonIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const standardizeBase = args.standardizeBase ?? args.mode !== 'baseline';

  await fs.mkdir(CACHE_DIR, { recursive: true });

  let validCandidates: CandidateFont[];
  let featureEntries: Record<string, FeatureCacheEntry>;
  let featureAlgorithmName: string;

  if (args.cacheOnly) {
    console.log(
      '1-4/7 Loading cached catalog and per-weight FontCLIP features (--cache-only)...',
    );
    const catalog =
      await readJsonIfExists<CatalogCacheFile>(CATALOG_CACHE_PATH);
    const featCache =
      await readJsonIfExists<FeatureCacheFile>(FEATURE_CACHE_PATH);
    if (!catalog || !featCache) {
      throw new Error(
        'Missing .cache/fontclip-catalog-v1.json or .cache/fontclip-features-v1.json. Run without --cache-only first.',
      );
    }
    const validSet = new Set(catalog.validFamilyIds);
    validCandidates = catalog.candidates.filter((c) => validSet.has(c.id));
    featureEntries = featCache.entries;
    featureAlgorithmName = featCache.algorithm;
    console.log(
      `    Loaded ${validCandidates.length} families and ${Object.keys(featureEntries).length} cached face vectors.`,
    );
  } else {
    console.log(
      '1/7 Fetching Google Fonts metadata (all upright weights 100..900 per Latin family)...',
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
      `2/7 Resolving pangram TTF subsets for all upright weights across ${candidates.length} families...`,
    );
    const { urlMap, allRequests } =
      await fetchSubsetUrlsForFamilies(candidates);
    const resolvable = allRequests.filter((r) => urlMap.has(r.key));
    console.log(
      `    Resolved ${resolvable.length}/${allRequests.length} face subset URLs.`,
    );

    const modelDir = process.env.FONTCLIP_MODEL_DIR || DEFAULT_FONTCLIP_DIR;
    const modelPath = path.join(modelDir, 'model.onnx');
    const directionsPath = path.join(modelDir, 'attribute_directions.json');

    const hasFontCLIP = await fs
      .access(modelPath)
      .then(() => true)
      .catch(() => false);
    const hasDirections = await fs
      .access(directionsPath)
      .then(() => true)
      .catch(() => false);

    if (!hasFontCLIP || !hasDirections) {
      console.log(
        '3-4/7 FontCLIP ONNX or attribute_directions.json not found; falling back to HOGGlyphFeatureExtractor...',
      );
      const tRender = performance.now();
      const rendered = await runPool(resolvable, 24, async (req) => {
        const url = urlMap.get(req.key);
        if (!url) return null;
        try {
          const { buf, sha1 } = await downloadTtfCached(url);
          const img = renderPangramImage(buf);
          if (!img) return null;
          return { key: req.key, sha1, img };
        } catch {
          return null;
        }
      });
      const validRendered = rendered.filter(
        (e): e is { key: string; sha1: string; img: Float32Array } =>
          e !== null,
      );
      const hogInputs: GlyphFeatureInput[] = validRendered.map((v) => {
        const ink = new Float32Array(v.img.length);
        for (let i = 0; i < ink.length; i++) ink[i] = 1 - v.img[i];
        return {
          glyphs: [
            { width: MODEL_INPUT_SIZE, height: MODEL_INPUT_SIZE, data: ink },
          ],
        };
      });
      const extractor = new HOGGlyphFeatureExtractor();
      const matrix = extractor.extract(hogInputs);
      featureEntries = {};
      for (let i = 0; i < validRendered.length; i++) {
        featureEntries[validRendered[i].key] = {
          ttfSha1: validRendered[i].sha1,
          attrs35: matrix[i],
        };
      }
      featureAlgorithmName = extractor.name;
      console.log(
        `    Rendered & extracted ${validRendered.length} HOG faces in ${((performance.now() - tRender) / 1000).toFixed(2)}s.`,
      );
    } else {
      const dirRaw = await fs.readFile(directionsPath);
      const directionsSha1 = crypto
        .createHash('sha1')
        .update(dirRaw)
        .digest('hex');
      const dirJson = JSON.parse(
        dirRaw.toString('utf-8'),
      ) as AttributeDirectionsFile;
      featureAlgorithmName = 'fontclip-vit-b32-pangram-35attr';

      const prevCache =
        await readJsonIfExists<FeatureCacheFile>(FEATURE_CACHE_PATH);
      featureEntries =
        prevCache &&
        prevCache.version === 1 &&
        prevCache.algorithm === featureAlgorithmName &&
        prevCache.directionsSha1 === directionsSha1
          ? { ...prevCache.entries }
          : {};

      console.log(
        `3/7 Downloading TTFs & rendering FontCLIP 4-line pangrams (cache entries: ${Object.keys(featureEntries).length})...`,
      );
      const tRender = performance.now();
      let cacheHits = 0;
      let renderFailures = 0;
      const toInfer: { key: string; sha1: string; img: Float32Array }[] = [];

      const results = await runPool(resolvable, 24, async (req) => {
        const url = urlMap.get(req.key);
        if (!url) return null;
        try {
          const { buf, sha1 } = await downloadTtfCached(url);
          const existing = featureEntries[req.key];
          if (
            existing &&
            existing.ttfSha1 === sha1 &&
            existing.attrs35.length > 0
          ) {
            return { kind: 'hit' as const };
          }
          const img = renderPangramImage(buf);
          if (!img) return { kind: 'fail' as const };
          return { kind: 'infer' as const, key: req.key, sha1, img };
        } catch {
          return { kind: 'fail' as const };
        }
      });

      for (const r of results) {
        if (!r || r.kind === 'fail') {
          renderFailures += 1;
        } else if (r.kind === 'hit') {
          cacheHits += 1;
        } else {
          toInfer.push({ key: r.key, sha1: r.sha1, img: r.img });
        }
      }

      console.log(
        `    TTF/render stage done in ${((performance.now() - tRender) / 1000).toFixed(2)}s (hits=${cacheHits}, toInfer=${toInfer.length}, failed=${renderFailures}).`,
      );

      if (toInfer.length > 0) {
        console.log(
          `4/7 Running FontCLIP ViT-B/32 ONNX inference on ${toInfer.length} faces...`,
        );
        const tInf = performance.now();
        const embeddings = await runFontCLIPInference(
          modelPath,
          toInfer.map((item) => item.img),
        );
        const attrs = projectToAttributeScores(embeddings, dirJson);
        for (let i = 0; i < toInfer.length; i++) {
          featureEntries[toInfer[i].key] = {
            ttfSha1: toInfer[i].sha1,
            attrs35: attrs[i],
          };
        }
        console.log(
          `    FontCLIP inference completed in ${((performance.now() - tInf) / 1000).toFixed(2)}s.`,
        );
      } else {
        console.log(
          '4/7 All face vectors loaded from cache; skipping ONNX inference.',
        );
      }

      const featCacheOut: FeatureCacheFile = {
        version: 1,
        algorithm: featureAlgorithmName,
        directionsSha1,
        entries: featureEntries,
      };
      await fs.writeFile(FEATURE_CACHE_PATH, JSON.stringify(featCacheOut));
    }

    validCandidates = candidates.filter((c) => Boolean(featureEntries[c.id]));

    let extractedWeightFaces = 0;
    let fallbackWeightFaces = 0;
    for (const c of validCandidates) {
      for (const w of WEIGHT_STEPS) {
        if (!c.availableWeights.includes(w)) continue;
        const wKey = `${c.family}:${w}:normal`;
        if (featureEntries[wKey]) extractedWeightFaces += 1;
        else fallbackWeightFaces += 1;
      }
    }

    const totalExpected = extractedWeightFaces + fallbackWeightFaces;
    const covPct =
      totalExpected > 0 ? (extractedWeightFaces / totalExpected) * 100 : 0;
    console.log(
      `    Coverage across weights 100..900: ${extractedWeightFaces}/${totalExpected} genuine (${covPct.toFixed(2)}%), ${fallbackWeightFaces} fallback to representative.`,
    );

    const catalogOut: CatalogCacheFile = {
      version: 1,
      generatedAt: new Date().toISOString(),
      algorithm: featureAlgorithmName,
      candidates,
      validFamilyIds: validCandidates.map((c) => c.id),
      faceCountResolved: resolvable.length,
      faceCountExtracted: extractedWeightFaces,
      faceCountFallback: fallbackWeightFaces,
    };
    await fs.writeFile(CATALOG_CACHE_PATH, JSON.stringify(catalogOut));
  }

  // Coverage report & variable font sanity check
  let genuineCount = 0;
  let fallbackCount = 0;
  for (const c of validCandidates) {
    for (const w of WEIGHT_STEPS) {
      if (!c.availableWeights.includes(w)) continue;
      if (featureEntries[`${c.family}:${w}:normal`]) genuineCount += 1;
      else fallbackCount += 1;
    }
  }
  const totalWeightFaces = genuineCount + fallbackCount;
  console.log(
    `    Dataset families: ${validCandidates.length}, per-weight faces: ${genuineCount}/${totalWeightFaces} genuine (${((genuineCount / Math.max(1, totalWeightFaces)) * 100).toFixed(2)}%), ${fallbackCount} fallback.`,
  );

  const thinIdx = FONTCLIP_ATTRIBUTES.indexOf('thin');
  const strongIdx = FONTCLIP_ATTRIBUTES.indexOf('strong');
  if (thinIdx >= 0 && strongIdx >= 0) {
    for (const sampleWeight of [100, 400, 900]) {
      const sample = featureEntries[`Inter:${sampleWeight}:normal`];
      if (sample) {
        console.log(
          `    Sanity Inter:${sampleWeight} -> thin=${sample.attrs35[thinIdx].toFixed(4)}, strong=${sample.attrs35[strongIdx].toFixed(4)}`,
        );
      }
    }
  }

  const featureMatrix = validCandidates.map(
    (c) => featureEntries[c.id].attrs35,
  );
  const categories = validCandidates.map((c) => c.category);

  // 5. AHC matching FontCluster's default .fontclusterdoc (z-scored, complete linkage, threshold 0.25)
  console.log(
    '5/7 Running Complete-Linkage AHC (z-scored, threshold=0.25, JzCzhz colors)...',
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
          categories,
        )
      : categories.map((cat) => `${cat}-ish`);
  console.log(
    `    AHC produced ${ahc.clusterCount} clusters (cutHeight=${ahc.cutHeight.toFixed(4)}) in ${((performance.now() - tCluster) / 1000).toFixed(2)}s.`,
  );

  // 6. Base UMAP + ShuffleSnap
  console.log(
    `6/7 Projecting base map (mode=${args.mode}, standardizeBase=${standardizeBase}, anchorStrength=${args.anchorStrength}) + ShuffleSnap...`,
  );
  const cols = Math.ceil(Math.sqrt(validCandidates.length));
  const rows = Math.ceil(validCandidates.length / cols);
  const tLayout = performance.now();

  const baseReducer = new UMAPReducer({
    nNeighbors: 15,
    minDist: 0.12,
    nEpochs: 350,
    pcaPreDims: 35,
    seed: 42,
  });

  let baseRawPoints: Point2D[];
  let basePoints: Point2D[];
  let fittedBaseModel: ReturnType<UMAPReducer['fitAndTransformModel']> | null =
    null;

  if (args.mode === 'baseline') {
    const res = baseReducer.projectWithHints(featureMatrix, {
      standardize: standardizeBase,
    });
    baseRawPoints = res.rawPoints;
    basePoints = res.points;
  } else {
    const initPoints = computeStyleHintedInit(featureMatrix, categories);
    const model = baseReducer.fitAndTransformModel(featureMatrix, {
      standardize: standardizeBase,
      initPoints,
      initScale: 4.0,
    });
    baseRawPoints = orientToStyleCompass(model.rawPoints, categories);
    basePoints = normalizePointsUnitSquare(baseRawPoints);
    if (args.mode === 'transform') {
      fittedBaseModel = model;
    }
  }

  const layoutEngine = new ShuffleSnapLayout();
  const cells = layoutEngine.layout(basePoints, {
    cols,
    rows,
    seed: 0,
    windowSize: 8,
    ratio: Math.SQRT2,
    tol: 1e-12,
    normalize: 'bbox',
  });
  verifyShuffleSnap(basePoints, cells, cols, rows, 'base');

  const fonts: FontVariant[] = validCandidates.map((candidate, i) => ({
    id: candidate.id,
    family: candidate.family,
    weight: candidate.weight,
    availableWeights: candidate.availableWeights,
    subsets: candidate.subsets,
    style: candidate.style,
    weightLabel: candidate.weightLabel,
    category: candidate.category,
    gridX: cells[i].col,
    gridY: cells[i].row,
    embedX: Number(basePoints[i].x.toFixed(4)),
    embedY: Number(basePoints[i].y.toFixed(4)),
    clusterId: ahc.labels[i],
    clusterAngle: Number(ahc.colorAngles[i].toFixed(4)),
    clusterColor: ahc.rgbColors[i],
    clusterCssColor: ahc.cssColors[i],
    clusterLabel: clusterLabels[i],
  }));

  // 7. Build dedicated ShuffleSnap grid maps for each weight step (100..900)
  console.log('7/7 Building per-weight maps (100..900)...');
  const weightMaps: Record<string, WeightMapLayout> = {};

  for (const w of WEIGHT_STEPS) {
    const memberIndices: number[] = [];
    const memberBaseRaw: Point2D[] = [];
    const memberBaseNorm: Point2D[] = [];
    const memberFeatures: number[][] = [];

    for (let i = 0; i < fonts.length; i++) {
      if (!fonts[i].availableWeights.includes(w)) continue;
      memberIndices.push(i);
      memberBaseRaw.push(baseRawPoints[i]);
      memberBaseNorm.push(basePoints[i]);
      const wKey = `${fonts[i].family}:${w}:normal`;
      memberFeatures.push(featureEntries[wKey]?.attrs35 ?? featureMatrix[i]);
    }

    let wPoints: Point2D[];
    if (args.mode === 'baseline') {
      wPoints = memberBaseNorm;
    } else if (args.mode === 'procrustes') {
      const wReducer = new UMAPReducer({
        nNeighbors: 15,
        minDist: 0.12,
        nEpochs: 350,
        pcaPreDims: 35,
        seed: 42 + w,
      });
      wPoints = wReducer.projectWithHints(memberFeatures, {
        standardize: true,
        postAlignAnchors: memberBaseRaw,
        postAlignAllowReflection: true,
      }).points;
    } else if (args.mode === 'transform' && fittedBaseModel) {
      const tRes = fittedBaseModel.transform(memberFeatures, {
        standardize: true,
      });
      const aligned = orientToStyleCompass(
        tRes.rawPoints,
        memberIndices.map((idx) => fonts[idx].category),
      );
      wPoints = normalizePointsUnitSquare(aligned);
    } else {
      const wReducer = new UMAPReducer({
        nNeighbors: 15,
        minDist: 0.12,
        nEpochs: 350,
        pcaPreDims: 35,
        seed: 42,
      });
      wPoints = wReducer.projectWithHints(memberFeatures, {
        standardize: true,
        initPoints: memberBaseRaw,
        anchorPoints: memberBaseRaw,
        anchorStrength: args.anchorStrength,
        postAlignAnchors: memberBaseRaw,
        postAlignAllowReflection: true,
        initScale: 4.0,
      }).points;
    }

    const wCols = Math.max(1, Math.ceil(Math.sqrt(memberIndices.length)));
    const wRows = Math.max(1, Math.ceil(memberIndices.length / wCols));
    const wCells = layoutEngine.layout(wPoints, {
      cols: wCols,
      rows: wRows,
      seed: 0,
      windowSize: 8,
      ratio: Math.SQRT2,
      tol: 1e-12,
      normalize: 'bbox',
    });
    verifyShuffleSnap(wPoints, wCells, wCols, wRows, `w${w}`);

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

  console.log(
    `    Layout stage finished in ${((performance.now() - tLayout) / 1000).toFixed(2)}s.`,
  );

  const modeTag =
    args.mode === 'style-hinted'
      ? `style-hinted-umap-a${args.anchorStrength}`
      : args.mode === 'procrustes'
        ? 'procrustes-umap'
        : args.mode === 'transform'
          ? 'transform-umap'
          : 'umap-2d';

  const dataset: FontDataset = {
    version: '5.3.0',
    generatedAt: new Date().toISOString(),
    algorithm: `${featureAlgorithmName}+ahc-complete-0.25+${modeTag}+${layoutEngine.name}`,
    gridCols: cols,
    gridRows: rows,
    totalFonts: fonts.length,
    clusterCount: ahc.clusterCount,
    fonts,
    weightMaps,
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(dataset));
  const stat = await fs.stat(OUTPUT_PATH);
  console.log(
    `Done. Wrote ${OUTPUT_PATH} (${(stat.size / 1024).toFixed(1)} KB, ${fonts.length} families, ${ahc.clusterCount} clusters).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
