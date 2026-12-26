import type { FontVariant } from '../types/font.ts';
import {
  computeMapFisheyeRadiusPx,
  computeMapFisheyeStrength,
  MAP_FISHEYE_FALLOFF,
  MAP_FISHEYE_K_SCALE,
  MAP_FISHEYE_MAX_K,
} from './fisheyeMath.ts';
import type { FisheyeHitState } from './mapCameraController.ts';

interface FisheyeLensState {
  strength: number;
  worldX: number;
  worldY: number;
  hasWorldAnchor: boolean;
  targetKey: string;
  settled: boolean;
}

interface LensStepParams {
  nextKey: string;
  targetStrength: number;
  targetWorldX: number;
  targetWorldY: number;
  centerRate: number;
  strengthRate: number;
  camX: number;
  camY: number;
  zoom: number;
  widthCss: number;
  heightCss: number;
  reducedMotion: boolean;
  requirePrevInViewport: boolean;
}

export interface DualFisheyeStepInput {
  nowMs: number;
  enabled: boolean;
  navigating: boolean;
  selectedFont: FontVariant | undefined;
  hoveredFont: FontVariant | undefined;
  cellSize: number;
  camX: number;
  camY: number;
  zoom: number;
  widthCss: number;
  heightCss: number;
  reducedMotion: boolean;
}

export interface DualFisheyeFrame {
  animating: boolean;
  radiusPx: number;
  falloff: number;
  peakMag: number;
  lens1Strength: number;
  lens1CenterX: number;
  lens1CenterY: number;
  lens2Strength: number;
  lens2CenterX: number;
  lens2CenterY: number;
}

function createLensState(): FisheyeLensState {
  return {
    strength: 0,
    worldX: 0,
    worldY: 0,
    hasWorldAnchor: false,
    targetKey: 'none',
    settled: true,
  };
}

function isWorldPointInViewport(
  worldX: number,
  worldY: number,
  camX: number,
  camY: number,
  zoom: number,
  widthCss: number,
  heightCss: number,
  margin = 0,
): boolean {
  const sx = (worldX - camX) * zoom;
  const sy = (worldY - camY) * zoom;
  return (
    sx >= -margin &&
    sx <= widthCss + margin &&
    sy >= -margin &&
    sy <= heightCss + margin
  );
}

function stepLens(lens: FisheyeLensState, p: LensStepParams): boolean {
  let animating = false;

  if (p.nextKey !== 'none') {
    if (p.nextKey !== lens.targetKey) {
      const hadActive = lens.targetKey !== 'none' || lens.strength > 0.002;
      let canEase = hadActive && !p.reducedMotion;
      if (canEase && p.requirePrevInViewport) {
        canEase = isWorldPointInViewport(
          lens.worldX,
          lens.worldY,
          p.camX,
          p.camY,
          p.zoom,
          p.widthCss,
          p.heightCss,
        );
      }
      if (!canEase) {
        lens.worldX = p.targetWorldX;
        lens.worldY = p.targetWorldY;
        lens.settled = true;
      } else {
        lens.settled = false;
      }
      lens.targetKey = p.nextKey;
    } else if (lens.settled || p.reducedMotion) {
      lens.worldX = p.targetWorldX;
      lens.worldY = p.targetWorldY;
      lens.settled = true;
    }
    lens.hasWorldAnchor = true;
  } else {
    lens.targetKey = 'none';
    lens.settled = true;
  }

  if (!lens.settled) {
    const dxW = p.targetWorldX - lens.worldX;
    const dyW = p.targetWorldY - lens.worldY;
    if (Math.hypot(dxW, dyW) * p.zoom <= 0.5) {
      lens.worldX = p.targetWorldX;
      lens.worldY = p.targetWorldY;
      lens.settled = true;
    } else {
      lens.worldX += dxW * p.centerRate;
      lens.worldY += dyW * p.centerRate;
      animating = true;
    }
  }

  if (Math.abs(lens.strength - p.targetStrength) > 0.001) {
    if (p.reducedMotion) {
      lens.strength = p.targetStrength;
    } else {
      lens.strength += (p.targetStrength - lens.strength) * p.strengthRate;
      if (Math.abs(lens.strength - p.targetStrength) <= 0.002) {
        lens.strength = p.targetStrength;
      } else {
        animating = true;
      }
    }
  }

  if (lens.strength <= 0.001 && p.targetStrength === 0) {
    lens.hasWorldAnchor = false;
  }

  return animating;
}

/**
 * Manages the two independent world-anchored fisheye lenses:
 * - Lens 1: selected font cell (auto-fades off-screen; snaps instead of easing from off-screen)
 * - Lens 2: hovered font cell (or viewport center during touch crosshair navigation)
 *
 * Storing positions in world coordinates keeps hit-testing 0-frame-lag accurate
 * across camera pans and zooms.
 */
export class DualFisheyeController {
  private readonly lens1 = createLensState();
  private readonly lens2 = createLensState();
  private lastFrameMs = 0;

  getHitState(camX: number, camY: number, zoom: number): FisheyeHitState {
    return {
      strength: this.lens1.strength,
      centerX: (this.lens1.worldX - camX) * zoom,
      centerY: (this.lens1.worldY - camY) * zoom,
      strength2: this.lens2.strength,
      center2X: (this.lens2.worldX - camX) * zoom,
      center2Y: (this.lens2.worldY - camY) * zoom,
    };
  }

  step(input: DualFisheyeStepInput): DualFisheyeFrame {
    const {
      nowMs,
      enabled,
      navigating,
      selectedFont,
      hoveredFont,
      cellSize,
      camX,
      camY,
      zoom,
      widthCss,
      heightCss,
      reducedMotion,
    } = input;

    const dtSec =
      this.lastFrameMs > 0
        ? Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000))
        : 0.016;
    this.lastFrameMs = nowMs;

    const cellPx = cellSize * zoom;
    const radiusPx = computeMapFisheyeRadiusPx(cellPx, widthCss, heightCss);
    const adaptiveStrength = computeMapFisheyeStrength(
      cellPx,
      widthCss,
      heightCss,
    );
    const safeZoom = Math.max(zoom, 1e-4);
    const viewCenterWorldX = camX + (widthCss * 0.5) / safeZoom;
    const viewCenterWorldY = camY + (heightCss * 0.5) / safeZoom;

    const selectedWorldX = selectedFont
      ? (selectedFont.gridX + 0.5) * cellSize
      : viewCenterWorldX;
    const selectedWorldY = selectedFont
      ? (selectedFont.gridY + 0.5) * cellSize
      : viewCenterWorldY;

    const selectedVisible =
      selectedFont !== undefined &&
      isWorldPointInViewport(
        selectedWorldX,
        selectedWorldY,
        camX,
        camY,
        zoom,
        widthCss,
        heightCss,
        cellPx * 0.5,
      );

    const nextLens1Key =
      enabled && selectedFont && selectedVisible
        ? `cell:${selectedFont.id}`
        : 'none';
    const nextLens2Key =
      enabled && hoveredFont
        ? `cell:${hoveredFont.id}`
        : enabled && navigating
          ? 'nav'
          : 'none';

    // When touch navigation commits a cell and ends hover in the same transition
    // (nextLens2Key === 'none'), hand off Lens 2's active peak directly to Lens 1
    // so the committed cell never dips while fading out any previous selection lens.
    const lens2NearSelection =
      nextLens1Key !== 'none' &&
      this.lens2.strength > 0.002 &&
      (this.lens2.targetKey === nextLens1Key ||
        Math.hypot(
          selectedWorldX - this.lens2.worldX,
          selectedWorldY - this.lens2.worldY,
        ) <=
          cellSize * 1.6);

    if (
      nextLens1Key !== 'none' &&
      nextLens1Key !== this.lens1.targetKey &&
      nextLens2Key === 'none' &&
      lens2NearSelection
    ) {
      const prev1 = { ...this.lens1 };
      Object.assign(this.lens1, this.lens2);
      Object.assign(this.lens2, prev1);
    }

    // If Lens 1 is snapping from inactive/off-screen onto the currently hovered cell,
    // inherit Lens 2's strength immediately so moving the cursor away right after clicking never dips.
    const prevLens1OffscreenOrIdle =
      this.lens1.targetKey === 'none' ||
      this.lens1.strength <= 0.002 ||
      !isWorldPointInViewport(
        this.lens1.worldX,
        this.lens1.worldY,
        camX,
        camY,
        zoom,
        widthCss,
        heightCss,
      );
    if (
      nextLens1Key !== 'none' &&
      nextLens1Key !== this.lens1.targetKey &&
      nextLens1Key === this.lens2.targetKey &&
      this.lens2.strength > 0.002 &&
      prevLens1OffscreenOrIdle
    ) {
      this.lens1.strength = Math.max(this.lens1.strength, this.lens2.strength);
    }

    const animating1 = stepLens(this.lens1, {
      nextKey: nextLens1Key,
      targetStrength: nextLens1Key !== 'none' ? adaptiveStrength : 0,
      targetWorldX:
        enabled && selectedFont
          ? selectedWorldX
          : this.lens1.hasWorldAnchor
            ? this.lens1.worldX
            : viewCenterWorldX,
      targetWorldY:
        enabled && selectedFont
          ? selectedWorldY
          : this.lens1.hasWorldAnchor
            ? this.lens1.worldY
            : viewCenterWorldY,
      centerRate: 1 - Math.exp(-15 * dtSec),
      strengthRate: 1 - Math.exp(-14 * dtSec),
      camX,
      camY,
      zoom,
      widthCss,
      heightCss,
      reducedMotion,
      requirePrevInViewport: true,
    });

    const animating2 = stepLens(this.lens2, {
      nextKey: nextLens2Key,
      targetStrength: nextLens2Key !== 'none' ? adaptiveStrength : 0,
      targetWorldX:
        nextLens2Key !== 'none'
          ? hoveredFont
            ? (hoveredFont.gridX + 0.5) * cellSize
            : viewCenterWorldX
          : this.lens2.hasWorldAnchor
            ? this.lens2.worldX
            : viewCenterWorldX,
      targetWorldY:
        nextLens2Key !== 'none'
          ? hoveredFont
            ? (hoveredFont.gridY + 0.5) * cellSize
            : viewCenterWorldY
          : this.lens2.hasWorldAnchor
            ? this.lens2.worldY
            : viewCenterWorldY,
      centerRate: 1 - Math.exp(-18 * dtSec),
      strengthRate: 1 - Math.exp(-18 * dtSec),
      camX,
      camY,
      zoom,
      widthCss,
      heightCss,
      reducedMotion,
      requirePrevInViewport: false,
    });

    const animating = animating1 || animating2;
    if (!animating) {
      this.lastFrameMs = 0;
    }

    const peakStrength = Math.max(this.lens1.strength, this.lens2.strength);
    const peakMag =
      1 + Math.min(MAP_FISHEYE_MAX_K, peakStrength * MAP_FISHEYE_K_SCALE);

    return {
      animating,
      radiusPx,
      falloff: MAP_FISHEYE_FALLOFF,
      peakMag,
      lens1Strength: this.lens1.strength,
      lens1CenterX: (this.lens1.worldX - camX) * zoom,
      lens1CenterY: (this.lens1.worldY - camY) * zoom,
      lens2Strength: this.lens2.strength,
      lens2CenterX: (this.lens2.worldX - camX) * zoom,
      lens2CenterY: (this.lens2.worldY - camY) * zoom,
    };
  }
}
