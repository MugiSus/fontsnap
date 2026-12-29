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
  zoom: number;
  reducedMotion: boolean;
  easePosition: boolean;
}

export interface FisheyeAnchor {
  worldX: number;
  worldY: number;
  key: string;
  easePosition?: boolean;
}

export interface DualFisheyeStepInput {
  nowMs: number;
  enabled: boolean;
  navigating: boolean;
  mapKey?: string;
  selectedFont: FontVariant | undefined;
  hoveredFont: FontVariant | undefined;
  selectedAnchor?: FisheyeAnchor;
  hoveredAnchor?: FisheyeAnchor | null;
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
  lens3Strength: number;
  lens3CenterX: number;
  lens3CenterY: number;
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

function resetLensState(lens: FisheyeLensState): void {
  lens.strength = 0;
  lens.hasWorldAnchor = false;
  lens.targetKey = 'none';
  lens.settled = true;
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

function stepStrengthOnly(
  lens: FisheyeLensState,
  targetStrength: number,
  strengthRate: number,
  reducedMotion: boolean,
): boolean {
  let animating = false;
  if (Math.abs(lens.strength - targetStrength) > 0.001) {
    if (reducedMotion) {
      lens.strength = targetStrength;
    } else {
      lens.strength += (targetStrength - lens.strength) * strengthRate;
      if (Math.abs(lens.strength - targetStrength) <= 0.002) {
        lens.strength = targetStrength;
      } else {
        animating = true;
      }
    }
  }
  if (lens.strength <= 0.001 && targetStrength === 0) {
    lens.strength = 0;
    lens.hasWorldAnchor = false;
    lens.targetKey = 'none';
  }
  return animating;
}

function stepLens(lens: FisheyeLensState, p: LensStepParams): boolean {
  let animating = false;

  if (p.nextKey !== 'none') {
    if (p.nextKey !== lens.targetKey) {
      const hadActive = lens.targetKey !== 'none' || lens.strength > 0.002;
      const canEase = p.easePosition && hadActive && !p.reducedMotion;
      if (!canEase) {
        lens.worldX = p.targetWorldX;
        lens.worldY = p.targetWorldY;
        lens.settled = true;
      } else {
        lens.settled = false;
      }
      lens.targetKey = p.nextKey;
    } else if (lens.settled || p.reducedMotion || !p.easePosition) {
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

  if (
    stepStrengthOnly(lens, p.targetStrength, p.strengthRate, p.reducedMotion)
  ) {
    animating = true;
  }

  return animating;
}

/**
 * Manages world-anchored fisheye lenses:
 * - Lens 1: selected font cell — snaps in place and crossfades strength without
 *   sweeping across unrelated cells
 * - Lens 2: hovered font cell (or viewport center during touch crosshair navigation)
 * - Lens 3: fading-out previous selected cell so selection changes ease out smoothly
 *   in place while the newly selected cell eases in (or inherits Hover strength)
 *
 * Storing positions in world coordinates keeps hit-testing 0-frame-lag accurate
 * across camera pans and zooms.
 */
export class DualFisheyeController {
  private readonly lens1 = createLensState();
  private readonly lens2 = createLensState();
  private readonly lens3 = createLensState();
  private lastMapKey: string | undefined = undefined;
  private lastFrameMs = 0;

  getHitState(camX: number, camY: number, zoom: number): FisheyeHitState {
    return {
      strength: this.lens1.strength,
      centerX: (this.lens1.worldX - camX) * zoom,
      centerY: (this.lens1.worldY - camY) * zoom,
      strength2: this.lens2.strength,
      center2X: (this.lens2.worldX - camX) * zoom,
      center2Y: (this.lens2.worldY - camY) * zoom,
      strength3: this.lens3.strength,
      center3X: (this.lens3.worldX - camX) * zoom,
      center3Y: (this.lens3.worldY - camY) * zoom,
    };
  }

  step(input: DualFisheyeStepInput): DualFisheyeFrame {
    const {
      nowMs,
      enabled,
      navigating,
      mapKey,
      selectedFont,
      hoveredFont,
      selectedAnchor,
      hoveredAnchor,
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

    const mapLayoutChanged =
      mapKey !== undefined &&
      this.lastMapKey !== undefined &&
      mapKey !== this.lastMapKey;
    if (mapKey !== undefined) {
      this.lastMapKey = mapKey;
    }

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

    const selectedWorldX = selectedAnchor
      ? selectedAnchor.worldX
      : selectedFont
        ? (selectedFont.gridX + 0.5) * cellSize
        : viewCenterWorldX;
    const selectedWorldY = selectedAnchor
      ? selectedAnchor.worldY
      : selectedFont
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
        ? selectedAnchor
          ? selectedAnchor.key
          : `cell:${selectedFont.id}:${selectedFont.gridX},${selectedFont.gridY}`
        : 'none';
    const nextLens2Key = enabled
      ? hoveredAnchor === null
        ? navigating
          ? 'nav'
          : 'none'
        : hoveredAnchor
          ? hoveredAnchor.key
          : hoveredFont
            ? `cell:${hoveredFont.id}:${hoveredFont.gridX},${hoveredFont.gridY}`
            : navigating
              ? 'nav'
              : 'none'
      : 'none';

    if (mapLayoutChanged) {
      // Whole grid rearranged (e.g. weight switch): drop stale lenses and ease in fresh
      resetLensState(this.lens3);
      resetLensState(this.lens2);
      resetLensState(this.lens1);
    }

    // Selection changed to a different cell: crossfade strength in place instead of
    // translating the lens across intervening cells.
    if (nextLens1Key !== 'none' && nextLens1Key !== this.lens1.targetKey) {
      const sameAnchorAsPrev1 =
        this.lens1.hasWorldAnchor &&
        !mapLayoutChanged &&
        Math.hypot(
          selectedWorldX - this.lens1.worldX,
          selectedWorldY - this.lens1.worldY,
        ) <=
          cellSize * 0.25;

      const prev1WasActive =
        !sameAnchorAsPrev1 &&
        this.lens1.strength > 0.002 &&
        this.lens1.hasWorldAnchor &&
        !mapLayoutChanged &&
        isWorldPointInViewport(
          this.lens1.worldX,
          this.lens1.worldY,
          camX,
          camY,
          zoom,
          widthCss,
          heightCss,
          cellPx * 0.5,
        );

      // If switching quickly back to a cell still fading out in Lens 3, reuse its strength
      const resumeFromLens3 =
        this.lens3.strength > 0.002 && this.lens3.targetKey === nextLens1Key
          ? this.lens3.strength
          : 0;

      // Inherit active Hover/navigation strength when selecting the hovered/centered cell
      // so clicking or ending a touch drag never dips in magnification.
      const lens2OnSelection =
        this.lens2.strength > 0.002 &&
        (this.lens2.targetKey === nextLens1Key ||
          Math.hypot(
            selectedWorldX - this.lens2.worldX,
            selectedWorldY - this.lens2.worldY,
          ) <=
            cellSize * 1.1);
      const inheritedStrength = Math.max(
        sameAnchorAsPrev1 ? this.lens1.strength : 0,
        resumeFromLens3,
        lens2OnSelection ? this.lens2.strength : 0,
      );

      if (prev1WasActive) {
        this.lens3.worldX = this.lens1.worldX;
        this.lens3.worldY = this.lens1.worldY;
        this.lens3.strength = this.lens1.strength;
        this.lens3.targetKey = this.lens1.targetKey;
        this.lens3.hasWorldAnchor = true;
        this.lens3.settled = true;
      } else if (resumeFromLens3 > 0) {
        resetLensState(this.lens3);
      }

      // If touch navigation committed this cell and cleared hover simultaneously,
      // hand Lens 2 cleanly off to Lens 1 rather than keeping a duplicate lens at the same spot.
      if (lens2OnSelection && nextLens2Key === 'none') {
        resetLensState(this.lens2);
      }

      this.lens1.worldX = selectedWorldX;
      this.lens1.worldY = selectedWorldY;
      this.lens1.strength = inheritedStrength;
      this.lens1.targetKey = nextLens1Key;
      this.lens1.hasWorldAnchor = true;
      this.lens1.settled = true;
    }

    const strengthRate1 = 1 - Math.exp(-14 * dtSec);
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
      centerRate: 1,
      strengthRate: strengthRate1,
      zoom,
      reducedMotion,
      easePosition: false,
    });

    const animating2 = stepLens(this.lens2, {
      nextKey: nextLens2Key,
      targetStrength: nextLens2Key !== 'none' ? adaptiveStrength : 0,
      targetWorldX:
        nextLens2Key !== 'none'
          ? hoveredAnchor
            ? hoveredAnchor.worldX
            : hoveredAnchor !== null && hoveredFont
              ? (hoveredFont.gridX + 0.5) * cellSize
              : viewCenterWorldX
          : this.lens2.hasWorldAnchor
            ? this.lens2.worldX
            : viewCenterWorldX,
      targetWorldY:
        nextLens2Key !== 'none'
          ? hoveredAnchor
            ? hoveredAnchor.worldY
            : hoveredAnchor !== null && hoveredFont
              ? (hoveredFont.gridY + 0.5) * cellSize
              : viewCenterWorldY
          : this.lens2.hasWorldAnchor
            ? this.lens2.worldY
            : viewCenterWorldY,
      centerRate: 1 - Math.exp(-18 * dtSec),
      strengthRate: 1 - Math.exp(-18 * dtSec),
      zoom,
      reducedMotion,
      easePosition: hoveredAnchor?.easePosition ?? true,
    });

    const animating3 = stepStrengthOnly(
      this.lens3,
      0,
      strengthRate1,
      reducedMotion,
    );

    const animating = animating1 || animating2 || animating3;
    if (!animating) {
      this.lastFrameMs = 0;
    }

    const peakStrength = Math.max(
      this.lens1.strength,
      this.lens2.strength,
      this.lens3.strength,
    );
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
      lens3Strength: this.lens3.strength,
      lens3CenterX: (this.lens3.worldX - camX) * zoom,
      lens3CenterY: (this.lens3.worldY - camY) * zoom,
    };
  }
}
