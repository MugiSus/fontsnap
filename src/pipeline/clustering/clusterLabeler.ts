const ATTR_DISPLAY_MAP: Readonly<Record<string, string>> = {
  technical: 'Technical',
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
  complex: 'Complex',
  thin: 'Thin',
  wide: 'Wide',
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

    let baseNoun: string;
    if (monoRatio >= 0.4) {
      baseNoun = 'Mono';
    } else if (topCat === 'handwriting' || cursiveZ > 0.75) {
      baseNoun = 'Script';
    } else if (topCat === 'serif' || serifZ > 0.55) {
      baseNoun = 'Serif';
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
