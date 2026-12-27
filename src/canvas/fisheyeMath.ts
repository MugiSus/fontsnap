/**
 * Shared optical radial fisheye parameters and exact inverse mapping used by
 * WebGLFontMapRenderer (vertex shader), DualFisheyeController, and MapCameraController.
 *
 * Each lens uses a smooth finite-support weight so distortion vanishes cleanly
 * at ~7 cells away and never leaks across viewport edges. Dual lenses combine
 * via `max(w1, w2)` so overlapping lenses match a single lens 1:1 everywhere.
 */
export const MAP_FISHEYE_STRENGTH = 0.68;
// Minimum ~1.11x magnification when zoomed in so fisheye stays subtly active while ON.
export const MAP_FISHEYE_MIN_STRENGTH = 0.065;
export const MAP_FISHEYE_MAX_STRENGTH = 1.15;
export const MAP_FISHEYE_RADIUS_CELLS = 1.45;
export const MAP_FISHEYE_FALLOFF = 1.0;
export const MAP_FISHEYE_K_SCALE = 1.65;
// Smooth finite-support cutoff (in units of lens radius): exact 0 at 4.8 * 1.45 ~= 7 cells.
export const MAP_FISHEYE_CUTOFF_R = 4.8;
export const MAP_FISHEYE_MAX_K = 2.4;

const CUTOFF_R_SQ = MAP_FISHEYE_CUTOFF_R * MAP_FISHEYE_CUTOFF_R;
const LOG_MIN_NORM = Math.log2(0.08);
const LOG_MAX_NORM = Math.log2(1.0);

function clampFisheyeK(strength: number): number {
  return Math.max(
    0,
    Math.min(MAP_FISHEYE_MAX_K, strength * MAP_FISHEYE_K_SCALE),
  );
}

function evalFisheyeWeight(r: number, k: number, falloff: number): number {
  if (k <= 0.0005 || r >= MAP_FISHEYE_CUTOFF_R) return 0;
  const r2 = r * r;
  const t = 1 - r2 / CUTOFF_R_SQ;
  return (k / Math.pow(1 + r2, falloff)) * t * t;
}

/**
 * Computes an adaptive fisheye strength that scales down to a subtle ~1.11x
 * when cells are already large (in absolute px or viewport share) and rises
 * smoothly as cells shrink when zoomed out.
 */
export function computeMapFisheyeStrength(
  cellPx: number,
  widthCss: number,
  heightCss: number,
): number {
  const minDim = Math.max(1, Math.min(widthCss, heightCss));
  const norm = Math.max(cellPx / 240, cellPx / (minDim * 0.34));
  const clamped = Math.max(0.05, norm);
  const t = Math.max(
    0,
    Math.min(
      1,
      (LOG_MAX_NORM - Math.log2(clamped)) / (LOG_MAX_NORM - LOG_MIN_NORM),
    ),
  );
  const curve = 1 - Math.pow(1 - t, 2.0);
  return (
    MAP_FISHEYE_MIN_STRENGTH +
    (MAP_FISHEYE_MAX_STRENGTH - MAP_FISHEYE_MIN_STRENGTH) * curve
  );
}

/**
 * Computes the localized fisheye lens radius in CSS pixels.
 */
export function computeMapFisheyeRadiusPx(
  cellPx: number,
  widthCss: number,
  heightCss: number,
): number {
  const minDim = Math.min(widthCss, heightCss);
  return Math.max(
    36,
    Math.min(MAP_FISHEYE_RADIUS_CELLS * cellPx, minDim * 0.28),
  );
}

/**
 * Forward radial warp: maps normalized radius `r` (relative to lens radius)
 * to warped normalized radius `r' = r * (1 + weight(r))`.
 */
export function forwardFisheyeRadius(
  r: number,
  k: number,
  falloff = MAP_FISHEYE_FALLOFF,
): number {
  return r * (1 + evalFisheyeWeight(r, k, falloff));
}

/**
 * Exact inverse of `forwardFisheyeRadius`: given warped normalized radius `rw`,
 * solves for the original normalized radius `r` such that `f(r) = rw`.
 */
export function inverseFisheyeRadius(
  rw: number,
  k: number,
  falloff = MAP_FISHEYE_FALLOFF,
): number {
  if (k <= 0.0005 || rw <= 0) return rw;
  let lo = 0;
  let hi = rw;
  for (let i = 0; i < 18; i++) {
    const mid = 0.5 * (lo + hi);
    if (forwardFisheyeRadius(mid, k, falloff) < rw) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/**
 * Unwarps a viewport-local CSS coordinate `(sx, sy)` through a single lens
 * back to flat (pre-fisheye) viewport coordinates.
 */
export function unwarpFisheyePoint(
  sx: number,
  sy: number,
  widthCss: number,
  heightCss: number,
  cellPx: number,
  strength: number,
  falloff = MAP_FISHEYE_FALLOFF,
  centerX = widthCss * 0.5,
  centerY = heightCss * 0.5,
): { x: number; y: number } {
  const k = clampFisheyeK(strength);
  const radiusPx = computeMapFisheyeRadiusPx(cellPx, widthCss, heightCss);
  if (k <= 0.0005 || radiusPx <= 1) {
    return { x: sx, y: sy };
  }

  const dx = sx - centerX;
  const dy = sy - centerY;
  const distPx = Math.hypot(dx, dy);
  if (distPx < 1e-4) {
    return { x: sx, y: sy };
  }

  const rw = distPx / radiusPx;
  const r = inverseFisheyeRadius(rw, k, falloff);
  const scale = (r * radiusPx) / distPx;
  return {
    x: centerX + dx * scale,
    y: centerY + dy * scale,
  };
}

function warpTriCore(
  fx: number,
  fy: number,
  radiusPx: number,
  k1: number,
  c1x: number,
  c1y: number,
  k2: number,
  c2x: number,
  c2y: number,
  k3: number,
  c3x: number,
  c3y: number,
  falloff: number,
): { x: number; y: number } {
  const invR = 1 / radiusPx;
  const d1x = fx - c1x;
  const d1y = fy - c1y;
  const d2x = fx - c2x;
  const d2y = fy - c2y;
  const d3x = fx - c3x;
  const d3y = fy - c3y;
  const w1 =
    k1 > 0.0005
      ? evalFisheyeWeight(Math.hypot(d1x, d1y) * invR, k1, falloff)
      : 0;
  const w2 =
    k2 > 0.0005
      ? evalFisheyeWeight(Math.hypot(d2x, d2y) * invR, k2, falloff)
      : 0;
  const w3 =
    k3 > 0.0005
      ? evalFisheyeWeight(Math.hypot(d3x, d3y) * invR, k3, falloff)
      : 0;
  const wSum = w1 + w2 + w3;
  if (wSum <= 1e-6) {
    return { x: fx, y: fy };
  }
  const scale = Math.max(w1, w2, w3) / wSum;
  return {
    x: fx + scale * (d1x * w1 + d2x * w2 + d3x * w3),
    y: fy + scale * (d1y * w1 + d2y * w2 + d3y * w3),
  };
}

/**
 * Forward-warps a flat viewport coordinate through up to three symmetric fisheye lenses
 * blended with `max(w1, w2, w3)`, so overlapping lenses match a single lens 1:1
 * everywhere and combined magnification never exceeds a single lens's maximum.
 */
export function warpDualFisheyePoint(
  fx: number,
  fy: number,
  widthCss: number,
  heightCss: number,
  cellPx: number,
  strength1: number,
  center1X: number,
  center1Y: number,
  strength2 = 0,
  center2X = widthCss * 0.5,
  center2Y = heightCss * 0.5,
  falloff = MAP_FISHEYE_FALLOFF,
  strength3 = 0,
  center3X = widthCss * 0.5,
  center3Y = heightCss * 0.5,
): { x: number; y: number } {
  const k1 = clampFisheyeK(strength1);
  const k2 = clampFisheyeK(strength2);
  const k3 = clampFisheyeK(strength3);
  const radiusPx = computeMapFisheyeRadiusPx(cellPx, widthCss, heightCss);
  if (Math.max(k1, k2, k3) <= 0.0005 || radiusPx <= 1) {
    return { x: fx, y: fy };
  }
  return warpTriCore(
    fx,
    fy,
    radiusPx,
    k1,
    center1X,
    center1Y,
    k2,
    center2X,
    center2Y,
    k3,
    center3X,
    center3Y,
    falloff,
  );
}

/**
 * Fast O(1) upper-bound estimate of local cell magnification at flat viewport
 * coordinates `(fx, fy)` under the active fisheye lenses. Used to promote only
 * truly enlarged cells into the HiRes glyph atlas without LRU thrashing.
 */
export function estimateDualFisheyeCellMag(
  fx: number,
  fy: number,
  radiusPx: number,
  strength1: number,
  center1X: number,
  center1Y: number,
  strength2 = 0,
  center2X = 0,
  center2Y = 0,
  falloff = MAP_FISHEYE_FALLOFF,
  strength3 = 0,
  center3X = 0,
  center3Y = 0,
): number {
  const k1 = clampFisheyeK(strength1);
  const k2 = clampFisheyeK(strength2);
  const k3 = clampFisheyeK(strength3);
  if ((k1 <= 0.0005 && k2 <= 0.0005 && k3 <= 0.0005) || radiusPx <= 1) return 1;
  const invR = 1 / radiusPx;
  const w1 =
    k1 > 0.0005
      ? evalFisheyeWeight(
          Math.hypot(fx - center1X, fy - center1Y) * invR,
          k1,
          falloff,
        )
      : 0;
  const w2 =
    k2 > 0.0005
      ? evalFisheyeWeight(
          Math.hypot(fx - center2X, fy - center2Y) * invR,
          k2,
          falloff,
        )
      : 0;
  const w3 =
    k3 > 0.0005
      ? evalFisheyeWeight(
          Math.hypot(fx - center3X, fy - center3Y) * invR,
          k3,
          falloff,
        )
      : 0;
  return 1 + Math.max(w1, w2, w3);
}

/**
 * Exact inverse of the symmetric max-blended multi-lens fisheye warp.
 * Uses 1D binary search when only one lens is active, and damped 2D Newton
 * iteration (<0.005px error) when multiple lenses are active simultaneously.
 */
export function unwarpDualFisheyePoint(
  sx: number,
  sy: number,
  widthCss: number,
  heightCss: number,
  cellPx: number,
  strength1: number,
  center1X: number,
  center1Y: number,
  strength2 = 0,
  center2X = widthCss * 0.5,
  center2Y = heightCss * 0.5,
  falloff = MAP_FISHEYE_FALLOFF,
  strength3 = 0,
  center3X = widthCss * 0.5,
  center3Y = heightCss * 0.5,
): { x: number; y: number } {
  const active1 = strength1 > 0.001;
  const active2 = strength2 > 0.001;
  const active3 = strength3 > 0.001;
  const activeCount = (active1 ? 1 : 0) + (active2 ? 1 : 0) + (active3 ? 1 : 0);
  if (activeCount === 0) return { x: sx, y: sy };
  if (activeCount === 1) {
    if (active1) {
      return unwarpFisheyePoint(
        sx,
        sy,
        widthCss,
        heightCss,
        cellPx,
        strength1,
        falloff,
        center1X,
        center1Y,
      );
    }
    if (active2) {
      return unwarpFisheyePoint(
        sx,
        sy,
        widthCss,
        heightCss,
        cellPx,
        strength2,
        falloff,
        center2X,
        center2Y,
      );
    }
    return unwarpFisheyePoint(
      sx,
      sy,
      widthCss,
      heightCss,
      cellPx,
      strength3,
      falloff,
      center3X,
      center3Y,
    );
  }

  const k1 = clampFisheyeK(strength1);
  const k2 = clampFisheyeK(strength2);
  const k3 = clampFisheyeK(strength3);
  const radiusPx = computeMapFisheyeRadiusPx(cellPx, widthCss, heightCss);
  if (Math.max(k1, k2, k3) <= 0.0005 || radiusPx <= 1) {
    return { x: sx, y: sy };
  }

  let x = sx;
  let y = sy;
  const eps = 0.25;
  for (let i = 0; i < 10; i++) {
    const w0 = warpTriCore(
      x,
      y,
      radiusPx,
      k1,
      center1X,
      center1Y,
      k2,
      center2X,
      center2Y,
      k3,
      center3X,
      center3Y,
      falloff,
    );
    const ex = w0.x - sx;
    const ey = w0.y - sy;
    if (ex * ex + ey * ey < 1e-5) break;

    const wX = warpTriCore(
      x + eps,
      y,
      radiusPx,
      k1,
      center1X,
      center1Y,
      k2,
      center2X,
      center2Y,
      k3,
      center3X,
      center3Y,
      falloff,
    );
    const wY = warpTriCore(
      x,
      y + eps,
      radiusPx,
      k1,
      center1X,
      center1Y,
      k2,
      center2X,
      center2Y,
      k3,
      center3X,
      center3Y,
      falloff,
    );
    const j00 = (wX.x - w0.x) / eps;
    const j10 = (wX.y - w0.y) / eps;
    const j01 = (wY.x - w0.x) / eps;
    const j11 = (wY.y - w0.y) / eps;
    const det = j00 * j11 - j01 * j10;
    if (Math.abs(det) < 1e-6) break;

    const dx = (j11 * ex - j01 * ey) / det;
    const dy = (-j10 * ex + j00 * ey) / det;
    const step = Math.hypot(dx, dy);
    const damp = step > radiusPx ? radiusPx / step : 1;
    x -= dx * damp;
    y -= dy * damp;
  }
  return { x, y };
}
