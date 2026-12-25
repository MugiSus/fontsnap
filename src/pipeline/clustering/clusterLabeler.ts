import type { GlyphBitmap } from '../features/hogGlyphExtractor.ts';

const ATTR_DISPLAY_MAP: Readonly<Record<string, string>> = {
  technical: 'Robotic',
  modern: 'Modern',
  formal: 'Formal',
  sharp: 'Sharp',
  angular: 'Angular',
  playful: 'Playful',
  graceful: 'Graceful',
  dramatic: 'Dramatic',
  delicate: 'Delicate',
  strong: 'Strong',
  warm: 'Warm',
  soft: 'Soft',
  calm: 'Calm',
  friendly: 'Friendly',
  gentle: 'Gentle',
  fresh: 'Fresh',
  artistic: 'Artistic',
  charming: 'Charming',
  complex: 'Ornate',
  thin: 'Thin',
  wide: 'Wide',
  'attention-grabbing': 'Bold',
};

function zScoreColumns(matrix: readonly number[][]): number[][] {
  const n = matrix.length;
  if (n === 0) return [];
  const d = matrix[0].length;
  const mean = new Float64Array(d);
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    for (let j = 0; j < d; j++) mean[j] += row[j];
  }
  for (let j = 0; j < d; j++) mean[j] /= n;

  const std = new Float64Array(d);
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    for (let j = 0; j < d; j++) {
      const diff = row[j] - mean[j];
      std[j] += diff * diff;
    }
  }
  for (let j = 0; j < d; j++) {
    std[j] = Math.sqrt(std[j] / Math.max(1, n));
  }

  return matrix.map((row) =>
    row.map((v, j) => (std[j] > 1e-9 ? (v - mean[j]) / std[j] : 0)),
  );
}

/**
 * Assigns a concise heuristic cluster descriptor (e.g. "Formal Serif-ish",
 * "Robotic Mono-ish", "Playful Display-ish") to every font based on its AHC
 * cluster's mean FontCLIP semantic attributes and dominant Google Fonts category.
 */
export function labelFontClipClusters(
  clusterIds: Int32Array | readonly number[],
  attributeMatrix: readonly number[][],
  attributeNames: readonly string[],
  categories: readonly string[],
): string[] {
  const n = clusterIds.length;
  if (n === 0) return [];

  const zScores = zScoreColumns(attributeMatrix);
  const d = attributeNames.length;
  const nameToIdx = new Map<string, number>();
  for (let j = 0; j < d; j++) nameToIdx.set(attributeNames[j], j);

  const membersByCluster = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const cid = clusterIds[i];
    let list = membersByCluster.get(cid);
    if (!list) {
      list = [];
      membersByCluster.set(cid, list);
    }
    list.push(i);
  }

  const labelByCluster = new Map<number, string>();

  for (const [cid, members] of membersByCluster) {
    const count = members.length;
    const meanZ = new Float64Array(d);
    const catCounts = new Map<string, number>();

    for (let m = 0; m < count; m++) {
      const idx = members[m];
      const row = zScores[idx];
      if (row) {
        for (let j = 0; j < d; j++) meanZ[j] += row[j];
      }
      const cat = categories[idx] ?? 'sans-serif';
      catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1);
    }
    for (let j = 0; j < d; j++) meanZ[j] /= count;

    let topCat = 'sans-serif';
    let topCatCount = 0;
    for (const [cat, c] of catCounts) {
      if (c > topCatCount) {
        topCat = cat;
        topCatCount = c;
      }
    }

    const monoRatio = (catCounts.get('monospace') ?? 0) / count;
    const serifZ = meanZ[nameToIdx.get('serif') ?? -1] ?? 0;
    const cursiveZ = meanZ[nameToIdx.get('cursive') ?? -1] ?? 0;
    const displayZ = meanZ[nameToIdx.get('display') ?? -1] ?? 0;
    const strongZ = meanZ[nameToIdx.get('strong') ?? -1] ?? 0;
    const angularZ = meanZ[nameToIdx.get('angular') ?? -1] ?? 0;

    let baseNoun: string;
    if (monoRatio >= 0.4) {
      baseNoun = 'Mono';
    } else if (topCat === 'handwriting' || cursiveZ > 0.75) {
      baseNoun = 'Script';
    } else if (topCat === 'serif' || serifZ > 0.55) {
      baseNoun = strongZ > 0.7 && angularZ > 0.4 ? 'Slab Serif' : 'Serif';
    } else if (topCat === 'display' && displayZ > 0.35) {
      baseNoun = 'Display';
    } else if (topCat === 'sans-serif') {
      baseNoun = 'Sans';
    } else {
      baseNoun = 'Display';
    }

    let bestAdj = '';
    let bestScore = 0.35;
    for (let j = 0; j < d; j++) {
      const attr = attributeNames[j];
      const label = ATTR_DISPLAY_MAP[attr];
      if (!label) continue;
      if (
        baseNoun === 'Slab Serif' &&
        (attr === 'strong' || attr === 'angular')
      ) {
        continue;
      }
      const score = meanZ[j];
      if (score > bestScore) {
        bestScore = score;
        bestAdj = label;
      }
    }

    const finalLabel = bestAdj
      ? `${bestAdj} ${baseNoun}-ish`
      : `${baseNoun}-ish`;
    labelByCluster.set(cid, finalLabel);
  }

  return Array.from({ length: n }, (_, i) => {
    return labelByCluster.get(clusterIds[i]) ?? 'Sans-ish';
  });
}

/**
 * Assigns a concise heuristic visual descriptor to live glyph clusters
 * (e.g. "Bold-ish", "Thin Clean-ish", "Ornate Brush-ish", "Wide-ish")
 * directly from rendered glyph bitmaps.
 */
export function labelLiveGlyphClusters(
  clusterIds: Int32Array | readonly number[],
  bitmaps: readonly GlyphBitmap[],
): string[] {
  const n = clusterIds.length;
  if (n === 0) return [];

  // Extract 5 interpretable visual stats per glyph: [density, aspect, slant, strokeBalance, edgeComplexity]
  const rawStats: number[][] = Array.from({ length: n });
  for (let i = 0; i < n; i++) {
    const bmp = bitmaps[i];
    const { width, height, data } = bmp;
    let ink = 0;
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
        ink += v;
        sumX += x * v;
        sumY += y * v;
        if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
          gradH += Math.abs(data[rowOff + x + 1] - data[rowOff + x - 1]);
          gradV += Math.abs(
            data[(y + 1) * width + x] - data[(y - 1) * width + x],
          );
        }
      }
    }

    const density = ink / (width * height);
    const bboxW = maxX >= minX ? (maxX - minX + 1) / width : 0;
    const bboxH = maxY >= minY ? (maxY - minY + 1) / height : 0;
    const aspect = bboxH > 0 ? bboxW / bboxH : 1;

    let slant = 0;
    if (ink > 1e-3) {
      const mx = sumX / ink;
      const my = sumY / ink;
      let mu11 = 0;
      let mu02 = 0;
      for (let y = 0; y < height; y++) {
        const dy = y - my;
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
          const v = data[rowOff + x];
          if (v > 0) {
            mu11 += (x - mx) * dy * v;
            mu02 += dy * dy * v;
          }
        }
      }
      slant = mu02 > 1e-4 ? Math.abs(mu11 / mu02) : 0;
    }

    const gradTotal = gradH + gradV + 1e-6;
    const strokeContrast = Math.abs(gradH - gradV) / gradTotal;
    const edgeComplexity = gradTotal / (ink + 1);
    rawStats[i] = [density, aspect, slant, strokeContrast, edgeComplexity];
  }

  const z = zScoreColumns(rawStats);
  const membersByCluster = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const cid = clusterIds[i];
    let list = membersByCluster.get(cid);
    if (!list) {
      list = [];
      membersByCluster.set(cid, list);
    }
    list.push(i);
  }

  const labelByCluster = new Map<number, string>();
  for (const [cid, members] of membersByCluster) {
    const avg = [0, 0, 0, 0, 0];
    for (const idx of members) {
      for (let k = 0; k < 5; k++) avg[k] += z[idx][k];
    }
    for (let k = 0; k < 5; k++) avg[k] /= members.length;

    const candidates: { label: string; score: number }[] = [
      { label: 'Bold', score: avg[0] },
      { label: 'Thin', score: -avg[0] },
      { label: 'Wide', score: avg[1] },
      { label: 'Condensed', score: -avg[1] },
      { label: 'Slanted', score: avg[2] },
      { label: 'High-Contrast', score: avg[3] },
      { label: 'Ornate', score: avg[4] },
      { label: 'Geometric', score: -avg[4] },
    ];
    candidates.sort((a, b) => b.score - a.score);

    const first = candidates[0];
    const second = candidates[1];
    let text: string;
    if (first && first.score > 0.3) {
      if (second && second.score > 0.55) {
        text = `${second.label} ${first.label}-ish`;
      } else {
        text = `${first.label}-ish`;
      }
    } else {
      text = 'Regular-ish';
    }
    labelByCluster.set(cid, text);
  }

  return Array.from({ length: n }, (_, i) => {
    return labelByCluster.get(clusterIds[i]) ?? 'Regular-ish';
  });
}
