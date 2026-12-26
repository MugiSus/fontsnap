/**
 * Shared optical radial fisheye parameters and exact inverse mapping
 * used by both WebGLFontMapRenderer (vertex shader) and MapCameraController (hit-testing).
 *
 * The lens radius is defined in cell units (~2.2 cells radius => ~5 cells diameter)
 * so the magnification stays tightly localized like the macOS Dock.
 */
export const MAP_FISHEYE_STRENGTH = 0.68;
export const MAP_FISHEYE_RADIUS_CELLS = 2.15;
export const MAP_FISHEYE_FALLOFF = 1.9;
export const MAP_FISHEYE_K_SCALE = 1.65;

/**
 * Computes the localized fisheye lens radius in CSS pixels (~5 cells across).
 */
export function computeMapFisheyeRadiusPx(
  cellPx: number,
  widthCss: number,
  heightCss: number,
): number {
  const minDim = Math.min(widthCss, heightCss);
  return Math.max(
    36,
    Math.min(MAP_FISHEYE_RADIUS_CELLS * cellPx, minDim * 0.34),
  );
}

/**
 * Forward radial warp: maps normalized radius `r` (relative to lens radius)
 * to warped normalized radius `r' = r * (1 + k / (1 + r^2)^falloff)`.
 */
export function forwardFisheyeRadius(
  r: number,
  k: number,
  falloff = MAP_FISHEYE_FALLOFF,
): number {
  return r * (1 + k / Math.pow(1 + r * r, falloff));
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
 * Unwarps a viewport-local CSS coordinate `(sx, sy)` back to flat (pre-fisheye)
 * viewport coordinates so hit-testing matches the rendered fisheye cells 1:1.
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
  const k = Math.max(0, Math.min(2.05, strength * MAP_FISHEYE_K_SCALE));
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
