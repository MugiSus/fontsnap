import type { FontVariant } from '../types/font.ts';

export interface CruiseWaypoint {
  /** Grid column (float, in 0..gridCols) */
  x: number;
  /** Grid row (float, in 0..gridRows) */
  y: number;
  /** Human-readable cluster / category label for HUD */
  label: string;
  /** Sample font family near this waypoint */
  sampleFamily: string;
}

export interface PromoConfig {
  durationSec: number;
  fisheyeStrength: number;
  fisheyeRadius: number;
  fisheyeSoftness: number;
  cruiseZoom: number;
  clusterColorIntensity: number;
}

export const DEFAULT_PROMO_CONFIG: PromoConfig = {
  durationSec: 20.0,
  fisheyeStrength: 0.9,
  fisheyeRadius: 0.3,
  fisheyeSoftness: 1.5,
  cruiseZoom: 3.0,
  clusterColorIntensity: 0.9,
};

export type PromoActId = 'scatter' | 'morph' | 'cruise' | 'finale';

export interface PromoFrameState {
  timeSec: number;
  normalizedTime: number;
  act: PromoActId;
  actLabel: string;
  /** 0 = pure 2D embedding scatter, 1 = ShuffleSnap grid */
  morph: number;
  /** 0 = dark mono, 1 = full cluster color bloom */
  clusterAlpha: number;
  /** 0 = no fisheye, >0 = active Dock/fisheye lens strength */
  lensStrength: number;
  /** Normalized lens radius relative to min(width, height) */
  lensRadius: number;
  /** World-space camera center in grid units (0..gridCols, 0..gridRows) */
  camCenterX: number;
  camCenterY: number;
  /** World-space lens focus in grid units (0..gridCols, 0..gridRows) */
  lensWorldX: number;
  lensWorldY: number;
  /** Zoom multiplier relative to "fit entire grid with margin" (1.0 = full grid fits) */
  zoomFactor: number;
  /** Active waypoint index during cruise (-1 outside cruise) */
  activeWaypointIndex: number;
  /** Fade-in at very start (0..1) */
  introFade: number;
  /** Rollsign (回転幕) progress for the title left word: 0 = UMAP/t-SNE, 1 = ShuffleSnap */
  titleRoll: number;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function easeInOutQuint(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 16 * x * x * x * x * x : 1 - Math.pow(-2 * x + 2, 5) / 2;
}

export function easeOutCubic(t: number): number {
  const x = clamp01(t);
  return 1 - Math.pow(1 - x, 3);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothSegment(t: number, start: number, end: number): number {
  if (end <= start) return t >= end ? 1 : 0;
  return clamp01((t - start) / (end - start));
}

/**
 * Picks 5 well-spaced, visually diverse waypoints across the ShuffleSnap grid
 * so the Dock/Fisheye cruise glides across distinct font clusters (serif, sans,
 * display, handwriting, monospace, etc.).
 */
export function buildCruiseWaypoints(
  fonts: readonly FontVariant[],
  gridCols: number,
  gridRows: number,
): CruiseWaypoint[] {
  if (fonts.length === 0) {
    return [
      {
        x: gridCols * 0.5,
        y: gridRows * 0.5,
        label: 'Center',
        sampleFamily: '',
      },
    ];
  }

  // Compute centroids of each cluster
  const clusterStats = new Map<
    number,
    {
      sumX: number;
      sumY: number;
      count: number;
      label: string;
      category: string;
      fonts: FontVariant[];
    }
  >();

  for (let i = 0; i < fonts.length; i++) {
    const f = fonts[i];
    let entry = clusterStats.get(f.clusterId);
    if (!entry) {
      entry = {
        sumX: 0,
        sumY: 0,
        count: 0,
        label: f.clusterLabel ?? f.category,
        category: f.category,
        fonts: [],
      };
      clusterStats.set(f.clusterId, entry);
    }
    entry.sumX += f.gridX + 0.5;
    entry.sumY += f.gridY + 0.5;
    entry.count += 1;
    entry.fonts.push(f);
  }

  const candidates = Array.from(clusterStats.values())
    .filter((c) => c.count >= 12)
    .map((c) => {
      const cx = c.sumX / c.count;
      const cy = c.sumY / c.count;
      // Pick the font closest to the cluster centroid as sample
      let bestFont = c.fonts[0];
      let bestDist = Infinity;
      for (let i = 0; i < c.fonts.length; i++) {
        const f = c.fonts[i];
        const dx = f.gridX + 0.5 - cx;
        const dy = f.gridY + 0.5 - cy;
        const d = dx * dx + dy * dy;
        if (d < bestDist) {
          bestDist = d;
          bestFont = f;
        }
      }
      return {
        // Snap waypoint to the exact center of a real font cell
        x: bestFont.gridX + 0.5,
        y: bestFont.gridY + 0.5,
        count: c.count,
        label: c.label,
        category: c.category,
        sampleFamily: bestFont.family,
      };
    });

  // Target 5 zones in a cinematic S-curve / loop across the grid interior
  // (avoiding the outermost 15% edge so the fisheye lens always has rich neighbors)
  const targetZones: [number, number][] = [
    [gridCols * 0.26, gridRows * 0.28],
    [gridCols * 0.72, gridRows * 0.26],
    [gridCols * 0.52, gridRows * 0.52],
    [gridCols * 0.76, gridRows * 0.74],
    [gridCols * 0.24, gridRows * 0.72],
  ];

  const chosen: CruiseWaypoint[] = [];
  const usedLabels = new Set<string>();

  for (const [tx, ty] of targetZones) {
    let best: (typeof candidates)[number] | null = null;
    let bestScore = Infinity;

    for (const c of candidates) {
      // Keep within safe interior margin
      if (
        c.x < gridCols * 0.14 ||
        c.x > gridCols * 0.86 ||
        c.y < gridRows * 0.14 ||
        c.y > gridRows * 0.86
      ) {
        continue;
      }
      const distToZone = Math.hypot(c.x - tx, c.y - ty);
      const duplicatePenalty = usedLabels.has(c.label) ? 14 : 0;
      let tooClosePenalty = 0;
      for (const prev of chosen) {
        const dPrev = Math.hypot(c.x - prev.x, c.y - prev.y);
        if (dPrev < gridCols * 0.22) {
          tooClosePenalty += 25;
        }
      }
      const score = distToZone + duplicatePenalty + tooClosePenalty;
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (best) {
      usedLabels.add(best.label);
      chosen.push({
        x: best.x,
        y: best.y,
        label: best.label,
        sampleFamily: best.sampleFamily,
      });
    } else {
      chosen.push({
        x: tx,
        y: ty,
        label: 'Cluster',
        sampleFamily: '',
      });
    }
  }

  return chosen;
}

/**
 * Evaluates the full 20-second (or scaled durationSec) animation state at `timeSec`.
 *
 * Normalized timeline breakdown (at 20.0s default):
 * - 0.00 .. 0.11 (0.0s – 2.2s):  Act 1: Dark-mode 2D Embedding Scatter (white dots)
 * - 0.11 .. 0.25 (2.2s – 5.0s):  Act 2: Ease-in-out morph into ShuffleSnap Grid + Cluster Color bloom
 * - 0.25 .. 0.84 (5.0s – 16.8s): Act 3: 5-stop Dock / Curved Fisheye Cruise across clusters
 * - 0.84 .. 1.00 (16.8s – 20.0s): Act 4: Fisheye release + Zoom out to full grid finale
 */
export function evaluatePromoTimeline(
  timeSec: number,
  config: PromoConfig,
  gridCols: number,
  gridRows: number,
  waypoints: readonly CruiseWaypoint[],
): PromoFrameState {
  const duration = Math.max(4, config.durationSec);
  const t = Math.max(0, Math.min(duration, timeSec));
  const u = t / duration;

  const centerX = gridCols * 0.5;
  // Optically center the combined [title at -3.0 + 43-row grid]
  const overviewCenterY = gridRows * 0.455;

  // Act boundaries (normalized 0..1)
  const MORPH_START = 0.11; // 2.2s
  const MORPH_END = 0.24; // 4.8s
  const CRUISE_START = 0.25; // 5.0s
  const CRUISE_END = 0.84; // 16.8s
  const ZOOM_OUT_END = 0.94; // 18.8s (1.2s final poised hold)

  // Keep frame 0 fully visible so the scatter plot + title serve as an instant crisp SNS thumbnail
  const introFade = 1.0;

  // Morph 0 -> 1 (keep the dramatic whip-like double ease-in-out curve)
  const morphRaw = smoothSegment(u, MORPH_START, MORPH_END);
  const morph = easeInOutCubic(morphRaw);

  // Rollsign (回転幕) flip on the title left word: UMAP/t-SNE -> ShuffleSnap as morph lifts off
  const rollStart = MORPH_START + 0.035; // 2.9s at 20s duration
  const rollEnd = rollStart + 0.055; // 1.1s smooth rollsign turn
  const titleRoll = easeInOutCubic(smoothSegment(u, rollStart, rollEnd));

  // Cluster color blooms smoothly in the second half of the morph into cruise start
  const colorRaw = smoothSegment(u, 0.16, 0.27);
  const clusterAlpha = easeInOutCubic(colorRaw) * config.clusterColorIntensity;

  // Camera & Fisheye Lens state
  let camCenterX = centerX;
  let camCenterY = overviewCenterY;
  let lensWorldX = centerX;
  let lensWorldY = overviewCenterY;
  let zoomFactor = 1.0;
  let lensStrength = 0.0;
  let activeWaypointIndex = -1;

  const wpCount = waypoints.length;

  if (u < CRUISE_START) {
    // Subtle breathing zoom during scatter -> grid lock-in
    const preZoom = lerp(
      0.92,
      1.0,
      easeInOutCubic(smoothSegment(u, 0.0, MORPH_END)),
    );
    zoomFactor = preZoom;
    camCenterX = centerX;
    camCenterY = overviewCenterY;
    lensWorldX = centerX;
    lensWorldY = overviewCenterY;
    lensStrength = 0.0;
  } else if (u <= CRUISE_END && wpCount > 0) {
    // Cruise across waypoints:
    // Segment 0: center -> wp[0] (lens ramps in & camera zooms in)
    // Segments 1..wpCount-1: wp[k-1] -> wp[k] with smooth ease-in-out + clean rest at each stop
    const cruiseU = (u - CRUISE_START) / (CRUISE_END - CRUISE_START);

    // Ramp zoom & lens strength in over first 12% of cruise
    const rampIn = easeInOutCubic(smoothSegment(cruiseU, 0.0, 0.13));
    zoomFactor = lerp(1.0, config.cruiseZoom, rampIn);
    lensStrength = config.fisheyeStrength * rampIn;

    // Build path points starting from grid overview center -> wp[0] -> wp[1] -> ... -> wp[N-1]
    const totalLegs = wpCount;
    const scaled = cruiseU * totalLegs;
    const legIdx = Math.min(totalLegs - 1, Math.floor(scaled));
    const legLocal = scaled - legIdx;

    // Spend 80% of each leg gliding smoothly with quintic ease-in-out, 20% cleanly resting
    const moveRatio = 0.8;
    const moveT = easeInOutQuint(clamp01(legLocal / moveRatio));

    const fromX = legIdx === 0 ? centerX : waypoints[legIdx - 1].x;
    const fromY = legIdx === 0 ? overviewCenterY : waypoints[legIdx - 1].y;
    const toX = waypoints[legIdx].x;
    const toY = waypoints[legIdx].y;

    lensWorldX = lerp(fromX, toX, moveT);
    lensWorldY = lerp(fromY, toY, moveT);

    // Keep the fisheye lens locked dead-center on screen while the grid pans underneath
    camCenterX = lensWorldX;
    camCenterY = lensWorldY;

    activeWaypointIndex = legIdx;
  } else {
    // Act 4: Release fisheye & zoom back out to reveal the entire grid + title above it
    const outT = easeInOutCubic(smoothSegment(u, CRUISE_END, ZOOM_OUT_END));
    const lastWp =
      wpCount > 0 ? waypoints[wpCount - 1] : { x: centerX, y: overviewCenterY };

    camCenterX = lerp(lastWp.x, centerX, outT);
    camCenterY = lerp(lastWp.y, overviewCenterY, outT);
    lensWorldX = camCenterX;
    lensWorldY = camCenterY;
    zoomFactor = lerp(config.cruiseZoom, 0.96, outT);
    lensStrength = lerp(
      config.fisheyeStrength,
      0.0,
      easeOutCubic(smoothSegment(u, CRUISE_END, CRUISE_END + 0.07)),
    );
    activeWaypointIndex = -1;
  }

  let act: PromoActId = 'scatter';
  let actLabel = '1. Embedding Scatter';
  if (u >= CRUISE_END) {
    act = 'finale';
    actLabel = '4. Full Grid Reveal';
  } else if (u >= CRUISE_START) {
    act = 'cruise';
    const wp =
      activeWaypointIndex >= 0 ? waypoints[activeWaypointIndex] : undefined;
    actLabel = wp ? `3. Dock Cruise — ${wp.label}` : '3. Dock Cruise';
  } else if (u >= MORPH_START) {
    act = 'morph';
    actLabel = '2. Morph to Grid';
  }

  return {
    timeSec: t,
    normalizedTime: u,
    act,
    actLabel,
    morph,
    clusterAlpha,
    lensStrength,
    lensRadius: config.fisheyeRadius,
    camCenterX,
    camCenterY,
    lensWorldX,
    lensWorldY,
    zoomFactor,
    activeWaypointIndex,
    introFade,
    titleRoll,
  };
}
