/**
 * Shared ShuffleSnap morph constants, math helpers, and animation controller.
 * Keeps WebGL2 shaders and scatter-mode hit-testing
 * bit-consistent across both transitions:
 * - Turning OFF (1 -> 0): square cells shrink into circles first, then glide to UMAP positions.
 * - Turning ON  (0 -> 1): circles glide into grid slots first, then expand into square cells.
 */
export const SHUFFLE_MORPH_DURATION_MS = 1050;
export const SHUFFLE_STAGGER_SPAN = 0.16;
export const SHUFFLE_POS_END = 0.74;
export const SHUFFLE_SHAPE_START = 0.58;
export const SHUFFLE_SHADOW_FADE_START = 0.82;
export const SHUFFLE_SELECTED_DOT_SCALE = 2.1;
export const SHUFFLE_SELECTED_FOCUS_DOT_SCALE = 2.45;
export const SHUFFLE_HOVERED_DOT_SCALE = 1.8;
export const SHUFFLE_DOT_MAX_CELL_RATIO = 0.36;
export const SHUFFLE_DOT_BASE_PX = 1.8;
export const SHUFFLE_DOT_SQRT_COEFF = 0.48;
export const SHUFFLE_DOT_MIN_PX = 2.8;
export const SHUFFLE_DOT_MAX_PX = 10.0;

export function clamp01(t: number): number {
  return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/**
 * Maps normalized [0, 1] UMAP embedding coordinates into the grid coordinate
 * frame `[0, cols - 1] x [0, rows - 1]`, matching ShuffleSnap's normalized grid coordinates.
 */
export function computeEmbedGridPos(
  embedX: number,
  embedY: number,
  gridCols: number,
  gridRows: number,
): { col: number; row: number } {
  return {
    col: embedX * Math.max(0, gridCols - 1),
    row: embedY * Math.max(0, gridRows - 1),
  };
}

/**
 * Computes a gentle radial stagger in [0, 1] from the embedding center so
 * transitions ripple organically without breaking spatial coherence.
 */
export function computeFontStagger(embedX: number, embedY: number): number {
  return Math.min(1, Math.hypot(embedX - 0.5, embedY - 0.5) / 0.72);
}

/**
 * Target visual diameter (in CSS px) of a scatter dot for a given base cell size.
 */
export function computeScatterDotPx(cellPx: number): number {
  const clamped = Math.max(
    SHUFFLE_DOT_MIN_PX,
    Math.min(
      SHUFFLE_DOT_MAX_PX,
      SHUFFLE_DOT_BASE_PX +
        Math.sqrt(Math.max(cellPx, 1.0)) * SHUFFLE_DOT_SQRT_COEFF,
    ),
  );
  return Math.min(cellPx * SHUFFLE_DOT_MAX_CELL_RATIO, clamped);
}

/**
 * Finds the next font in scatter mode along cardinal direction `(dCol, dRow)`.
 * Steps through stacked exact-duplicate coordinates in index order, then searches
 * a primary ±45° cone followed by a ±67.5° fallback cone to avoid abrupt ~90° jumps.
 */
export function findNextScatterFontIndex(
  fonts: readonly { embedX: number; embedY: number }[],
  startIdx: number,
  gridCols: number,
  gridRows: number,
  dCol: number,
  dRow: number,
): number {
  const startFont = fonts[startIdx];
  if (!startFont) return -1;
  const maxCol = Math.max(0, gridCols - 1);
  const maxRow = Math.max(0, gridRows - 1);
  const startCol = startFont.embedX * maxCol;
  const startRow = startFont.embedY * maxRow;
  const dirSign = dCol + dRow;

  let dupIdx = -1;
  let primaryIdx = -1;
  let primaryScore = Infinity;
  let fallbackIdx = -1;
  let fallbackScore = Infinity;

  for (let i = 0; i < fonts.length; i++) {
    if (i === startIdx) continue;
    const f = fonts[i];
    const dx = f.embedX * maxCol - startCol;
    const dy = f.embedY * maxRow - startRow;
    if (Math.abs(dx) <= 1e-5 && Math.abs(dy) <= 1e-5) {
      if (dirSign > 0 ? i > startIdx : i < startIdx) {
        if (dupIdx < 0 || (dirSign > 0 ? i < dupIdx : i > dupIdx)) {
          dupIdx = i;
        }
      }
      continue;
    }

    const forward = dx * dCol + dy * dRow;
    if (forward <= 1e-5) continue;
    const lateral = Math.abs(dx * dRow - dy * dCol);
    if (lateral > forward * 2.414) continue;
    const score = Math.hypot(forward, 2.0 * lateral);
    if (lateral <= forward) {
      if (score < primaryScore) {
        primaryScore = score;
        primaryIdx = i;
      }
    } else if (score < fallbackScore) {
      fallbackScore = score;
      fallbackIdx = i;
    }
  }

  return dupIdx >= 0 ? dupIdx : primaryIdx >= 0 ? primaryIdx : fallbackIdx;
}

/**
 * Evaluates per-instance eased position and shape progress for a global `morph` in [0, 1].
 * - `posT`: 0 = UMAP scatter position, 1 = snapped ShuffleSnap grid position
 * - `shapeT`: 0 = small cluster-colored circle, 1 = full square font cell
 */
export function evalShuffleInstanceState(
  morph: number,
  stagger: number,
): { posT: number; shapeT: number } {
  if (morph >= 0.999) {
    return { posT: 1, shapeT: 1 };
  }
  if (morph <= 0.001) {
    return { posT: 0, shapeT: 0 };
  }
  const localT = clamp01(
    morph * (1 + SHUFFLE_STAGGER_SPAN) - stagger * SHUFFLE_STAGGER_SPAN,
  );
  const posT = easeInOutCubic(localT / SHUFFLE_POS_END);
  const shapeT = easeInOutCubic(
    (localT - SHUFFLE_SHAPE_START) / (1 - SHUFFLE_SHAPE_START),
  );
  return { posT, shapeT };
}

export interface ShuffleMorphFrame {
  morph: number;
  animating: boolean;
}

export class ShuffleMorphController {
  private morph = 1;
  private lastFrameMs = 0;

  getMorph(): number {
    return this.morph;
  }

  step(
    nowMs: number,
    enabled: boolean,
    reducedMotion: boolean,
  ): ShuffleMorphFrame {
    const target = enabled ? 1 : 0;

    if (reducedMotion) {
      this.morph = target;
      this.lastFrameMs = 0;
      return { morph: target, animating: false };
    }

    const diff = target - this.morph;
    if (Math.abs(diff) <= 0.0005) {
      this.morph = target;
      this.lastFrameMs = 0;
      return { morph: target, animating: false };
    }

    const dtMs =
      this.lastFrameMs > 0
        ? Math.min(50, Math.max(1, nowMs - this.lastFrameMs))
        : 16;
    this.lastFrameMs = nowMs;

    const maxStep = dtMs / SHUFFLE_MORPH_DURATION_MS;
    if (Math.abs(diff) <= maxStep) {
      this.morph = target;
      this.lastFrameMs = 0;
      return { morph: target, animating: false };
    }

    this.morph += Math.sign(diff) * maxStep;
    return { morph: this.morph, animating: true };
  }
}
