import { WheelGestureClassifier } from './wheelGesture.ts';
import { MAP_FISHEYE_FALLOFF, unwarpFisheyePoint } from './fisheyeMath.ts';

export const BASE_CELL_SIZE = 96;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4.0;
const DRAG_THRESHOLD_PX = 4;
const WHEEL_NAV_END_MS = 160;

export interface GridCoord {
  col: number;
  row: number;
}

export interface CameraSnapshot {
  camX: number;
  camY: number;
  zoom: number;
}

export interface FisheyeHitState {
  strength: number;
  centerX: number;
  centerY: number;
}

export interface MapCameraCallbacks {
  getCanvasRect: () => DOMRect | null;
  getGridSize: () => { cols: number; rows: number };
  getFisheyeState?: () => FisheyeHitState;
  onRenderNeeded: () => void;
  onNavigatingChange: (navigating: boolean) => void;
  onHoverCellChange: (cell: GridCoord | null) => void;
  onCommitCenterCell: (cell: GridCoord | null) => void;
  onTapCell: (cell: GridCoord | null) => void;
}

type NavigationMode = 'idle' | 'drag' | 'pinch' | 'wheel';

/**
 * Single Source of Truth for map camera coordinates, pointer/touch/wheel
 * gestures, and the unified viewport-navigation lifecycle.
 *
 * Invariant:
 *   Whenever `isNavigating` is true (drag pan, 2-finger pinch/pan, wheel pan,
 *   or wheel zoom), the center crosshair is visible and the viewport center cell
 *   is live-hovered; the moment navigation ends, the crosshair hides and the
 *   viewport center cell is committed as the selection.
 */
export class MapCameraController {
  private readonly cb: MapCameraCallbacks;
  private readonly wheelClassifier = new WheelGestureClassifier();

  private camX = 0;
  private camY = 0;
  private zoom = 1.0;
  private prevGridCols = 0;
  private prevGridRows = 0;
  private hasInitialized = false;

  // Unified navigation state
  private mode: NavigationMode = 'idle';
  private wheelEndTimer: ReturnType<typeof setTimeout> | null = null;

  // Pointer tracking
  private readonly activePointers = new Map<number, { x: number; y: number }>();
  private pendingTap = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragCamStartX = 0;
  private dragCamStartY = 0;

  // Finger-locked pinch anchor
  private pinchStartDist = 0;
  private pinchStartZoom = 1.0;
  private pinchAnchorWorldX = 0;
  private pinchAnchorWorldY = 0;

  constructor(callbacks: MapCameraCallbacks) {
    this.cb = callbacks;
  }

  getSnapshot(): CameraSnapshot {
    return { camX: this.camX, camY: this.camY, zoom: this.zoom };
  }

  isInitialized(): boolean {
    return this.hasInitialized;
  }

  isNavigating(): boolean {
    return this.mode !== 'idle';
  }

  fitToGrid(): void {
    const rect = this.cb.getCanvasRect();
    const { cols, rows } = this.cb.getGridSize();
    if (!rect || rect.width === 0 || rect.height === 0 || cols === 0) return;

    const desiredCols = Math.max(
      4,
      Math.min(10, cols, Math.round(rect.width / BASE_CELL_SIZE)),
    );
    this.zoom = Math.max(
      MIN_ZOOM,
      Math.min(MAX_ZOOM, rect.width / (desiredCols * BASE_CELL_SIZE)),
    );

    const worldW = cols * BASE_CELL_SIZE;
    const worldH = rows * BASE_CELL_SIZE;
    this.camX = worldW / 2 - rect.width / (2 * this.zoom);
    this.camY = worldH / 2 - rect.height / (2 * this.zoom);
    this.prevGridCols = cols;
    this.prevGridRows = rows;
    this.hasInitialized = true;
    this.cb.onRenderNeeded();
  }

  syncGridDimensions(nextCols: number, nextRows: number): void {
    if (
      !this.hasInitialized ||
      this.prevGridCols <= 0 ||
      this.prevGridRows <= 0
    ) {
      this.fitToGrid();
      return;
    }
    if (this.prevGridCols === nextCols && this.prevGridRows === nextRows) {
      return;
    }

    const rect = this.cb.getCanvasRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;

    const prevWorldW = this.prevGridCols * BASE_CELL_SIZE;
    const prevWorldH = this.prevGridRows * BASE_CELL_SIZE;
    const nextWorldW = nextCols * BASE_CELL_SIZE;
    const nextWorldH = nextRows * BASE_CELL_SIZE;

    const relCenterX = (this.camX + rect.width / (2 * this.zoom)) / prevWorldW;
    const relCenterY = (this.camY + rect.height / (2 * this.zoom)) / prevWorldH;

    this.camX = relCenterX * nextWorldW - rect.width / (2 * this.zoom);
    this.camY = relCenterY * nextWorldH - rect.height / (2 * this.zoom);
    this.prevGridCols = nextCols;
    this.prevGridRows = nextRows;
    this.cb.onRenderNeeded();
  }

  centerOnCell(col: number, row: number): void {
    const rect = this.cb.getCanvasRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;
    const cellCenterX = (col + 0.5) * BASE_CELL_SIZE;
    const cellCenterY = (row + 0.5) * BASE_CELL_SIZE;
    this.camX = cellCenterX - rect.width / (2 * this.zoom);
    this.camY = cellCenterY - rect.height / (2 * this.zoom);
    this.cb.onRenderNeeded();
  }

  /**
   * Pans the camera by the minimum amount required to keep `(col, row)` inside
   * the viewport with a small margin during keyboard arrow navigation.
   */
  ensureCellVisible(col: number, row: number): void {
    const rect = this.cb.getCanvasRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;

    const viewW = rect.width / this.zoom;
    const viewH = rect.height / this.zoom;
    const margin = Math.min(BASE_CELL_SIZE * 0.5, viewW * 0.2, viewH * 0.2);

    const cellLeft = col * BASE_CELL_SIZE;
    const cellRight = cellLeft + BASE_CELL_SIZE;
    const cellTop = row * BASE_CELL_SIZE;
    const cellBottom = cellTop + BASE_CELL_SIZE;

    let moved = false;
    if (cellLeft - margin < this.camX) {
      this.camX = cellLeft - margin;
      moved = true;
    } else if (cellRight + margin > this.camX + viewW) {
      this.camX = cellRight + margin - viewW;
      moved = true;
    }

    if (cellTop - margin < this.camY) {
      this.camY = cellTop - margin;
      moved = true;
    } else if (cellBottom + margin > this.camY + viewH) {
      this.camY = cellBottom + margin - viewH;
      moved = true;
    }

    if (moved) {
      this.cb.onRenderNeeded();
    }
  }

  zoomAtCenter(factor: number): void {
    const rect = this.cb.getCanvasRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom * factor));
    if (nextZoom === this.zoom) return;
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const worldX = this.camX + cx / this.zoom;
    const worldY = this.camY + cy / this.zoom;
    this.zoom = nextZoom;
    this.camX = worldX - cx / this.zoom;
    this.camY = worldY - cy / this.zoom;
    this.cb.onRenderNeeded();
  }

  screenToCell(clientX: number, clientY: number): GridCoord | null {
    const rect = this.cb.getCanvasRect();
    const { cols, rows } = this.cb.getGridSize();
    if (!rect || cols === 0 || rows === 0) return null;
    const rawSx = clientX - rect.left;
    const rawSy = clientY - rect.top;
    const fisheye = this.cb.getFisheyeState?.();
    const strength = fisheye?.strength ?? 0;
    const { x: sx, y: sy } =
      strength > 0.001
        ? unwarpFisheyePoint(
            rawSx,
            rawSy,
            rect.width,
            rect.height,
            BASE_CELL_SIZE * this.zoom,
            strength,
            MAP_FISHEYE_FALLOFF,
            fisheye?.centerX ?? rect.width * 0.5,
            fisheye?.centerY ?? rect.height * 0.5,
          )
        : { x: rawSx, y: rawSy };
    const wx = this.camX + sx / this.zoom;
    const wy = this.camY + sy / this.zoom;
    const col = Math.floor(wx / BASE_CELL_SIZE);
    const row = Math.floor(wy / BASE_CELL_SIZE);
    if (col < 0 || col >= cols || row < 0 || row >= rows) return null;
    return { col, row };
  }

  getViewportCenterCell(): GridCoord | null {
    const rect = this.cb.getCanvasRect();
    const { cols, rows } = this.cb.getGridSize();
    if (
      !rect ||
      rect.width === 0 ||
      rect.height === 0 ||
      cols === 0 ||
      rows === 0
    ) {
      return null;
    }
    const wx = this.camX + rect.width / (2 * this.zoom);
    const wy = this.camY + rect.height / (2 * this.zoom);
    const col = Math.floor(wx / BASE_CELL_SIZE);
    const row = Math.floor(wy / BASE_CELL_SIZE);
    if (col < 0 || col >= cols || row < 0 || row >= rows) return null;
    return { col, row };
  }

  private clearWheelTimer(): void {
    if (this.wheelEndTimer !== null) {
      clearTimeout(this.wheelEndTimer);
      this.wheelEndTimer = null;
    }
  }

  /**
   * Enters or refreshes active viewport navigation.
   * Always pairs crosshair visibility with live center-cell hovering.
   */
  private enterOrUpdateNavigation(
    nextMode: Exclude<NavigationMode, 'idle'>,
  ): void {
    const wasIdle = this.mode === 'idle';
    this.mode = nextMode;
    if (wasIdle) {
      this.cb.onNavigatingChange(true);
    }
    this.cb.onHoverCellChange(this.getViewportCenterCell());
    this.cb.onRenderNeeded();
  }

  /**
   * Ends active viewport navigation.
   * Always hides crosshair and commits the viewport center cell as selection.
   */
  private endNavigation(commitCenter: boolean): void {
    this.clearWheelTimer();
    if (this.mode === 'idle') return;
    this.mode = 'idle';
    this.cb.onNavigatingChange(false);
    const center = this.getViewportCenterCell();
    this.cb.onHoverCellChange(center);
    if (commitCenter) {
      this.cb.onCommitCenterCell(center);
    }
    this.cb.onRenderNeeded();
  }

  private getPinchMetrics(): {
    dist: number;
    midX: number;
    midY: number;
  } | null {
    const rect = this.cb.getCanvasRect();
    if (this.activePointers.size < 2 || !rect) return null;
    const pts = Array.from(this.activePointers.values());
    const p0 = pts[0];
    const p1 = pts[1];
    return {
      dist: Math.hypot(p1.x - p0.x, p1.y - p0.y),
      midX: (p0.x + p1.x) / 2 - rect.left,
      midY: (p0.y + p1.y) / 2 - rect.top,
    };
  }

  private anchorPinch(): void {
    const metrics = this.getPinchMetrics();
    if (!metrics || metrics.dist <= 0) {
      this.pinchStartDist = 0;
      return;
    }
    this.pinchStartDist = metrics.dist;
    this.pinchStartZoom = this.zoom;
    this.pinchAnchorWorldX = this.camX + metrics.midX / this.zoom;
    this.pinchAnchorWorldY = this.camY + metrics.midY / this.zoom;
  }

  private anchorDrag(clientX: number, clientY: number): void {
    this.dragStartX = clientX;
    this.dragStartY = clientY;
    this.dragCamStartX = this.camX;
    this.dragCamStartY = this.camY;
  }

  handlePointerDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this.activePointers.size >= 2) {
      this.pendingTap = false;
      this.clearWheelTimer();
      this.anchorPinch();
      this.enterOrUpdateNavigation('pinch');
      return;
    }

    if (this.activePointers.size === 1) {
      this.pendingTap = true;
      this.anchorDrag(e.clientX, e.clientY);
    }
  }

  handlePointerMove(e: PointerEvent): void {
    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    // Active 2-finger pinch-zoom + simultaneous 2-finger pan
    if (this.activePointers.size >= 2) {
      const metrics = this.getPinchMetrics();
      if (metrics && this.pinchStartDist > 0 && metrics.dist > 0) {
        this.zoom = Math.max(
          MIN_ZOOM,
          Math.min(
            MAX_ZOOM,
            this.pinchStartZoom * (metrics.dist / this.pinchStartDist),
          ),
        );
        this.camX = this.pinchAnchorWorldX - metrics.midX / this.zoom;
        this.camY = this.pinchAnchorWorldY - metrics.midY / this.zoom;
        this.enterOrUpdateNavigation('pinch');
      } else if (metrics && metrics.dist > 0) {
        this.anchorPinch();
      }
      return;
    }

    // Active 1-finger / mouse drag
    if (this.activePointers.size === 1) {
      const dx = e.clientX - this.dragStartX;
      const dy = e.clientY - this.dragStartY;
      if (this.pendingTap && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        this.pendingTap = false;
        this.clearWheelTimer();
      }
      if (!this.pendingTap) {
        this.camX = this.dragCamStartX - dx / this.zoom;
        this.camY = this.dragCamStartY - dy / this.zoom;
        this.enterOrUpdateNavigation('drag');
      }
      return;
    }

    // Idle mouse hover
    if (this.mode === 'idle') {
      this.cb.onHoverCellChange(this.screenToCell(e.clientX, e.clientY));
    }
  }

  handlePointerUp(e: PointerEvent): void {
    this.activePointers.delete(e.pointerId);

    if (this.activePointers.size >= 2) {
      this.anchorPinch();
      this.enterOrUpdateNavigation('pinch');
      return;
    }

    if (this.activePointers.size === 1) {
      // Seamless handoff from 2-finger pinch to 1-finger pan while staying in navigation
      const remaining = Array.from(this.activePointers.values())[0];
      this.pinchStartDist = 0;
      this.pendingTap = false;
      this.anchorDrag(remaining.x, remaining.y);
      this.enterOrUpdateNavigation('drag');
      return;
    }

    this.pinchStartDist = 0;

    if (this.mode === 'drag' || this.mode === 'pinch') {
      this.pendingTap = false;
      this.endNavigation(true);
      return;
    }

    if (this.pendingTap) {
      this.pendingTap = false;
      this.endNavigation(false);
      this.cb.onTapCell(this.screenToCell(e.clientX, e.clientY));
    }
  }

  handlePointerCancel(e: PointerEvent): void {
    this.activePointers.delete(e.pointerId);

    if (this.activePointers.size >= 2) {
      this.anchorPinch();
      this.enterOrUpdateNavigation('pinch');
      return;
    }

    if (this.activePointers.size === 1) {
      const remaining = Array.from(this.activePointers.values())[0];
      this.pinchStartDist = 0;
      this.pendingTap = false;
      this.anchorDrag(remaining.x, remaining.y);
      this.enterOrUpdateNavigation('drag');
      return;
    }

    this.pinchStartDist = 0;
    this.pendingTap = false;
    this.endNavigation(true);
  }

  handlePointerLeave(): void {
    if (this.mode === 'idle') {
      this.cb.onHoverCellChange(null);
    }
  }

  handleWheel(e: WheelEvent): void {
    e.preventDefault();
    const rect = this.cb.getCanvasRect();
    if (!rect) return;
    const action = this.wheelClassifier.classify(e, rect.height);
    if (!action) return;

    if (action.type === 'pan') {
      this.camX += action.dx / this.zoom;
      this.camY += action.dy / this.zoom;
    } else {
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const nextZoom = Math.max(
        MIN_ZOOM,
        Math.min(MAX_ZOOM, this.zoom * action.factor),
      );
      if (nextZoom !== this.zoom) {
        const worldX = this.camX + mx / this.zoom;
        const worldY = this.camY + my / this.zoom;
        this.zoom = nextZoom;
        this.camX = worldX - mx / this.zoom;
        this.camY = worldY - my / this.zoom;
      }
    }

    this.enterOrUpdateNavigation('wheel');
    this.clearWheelTimer();
    this.wheelEndTimer = setTimeout(() => {
      this.wheelEndTimer = null;
      this.endNavigation(true);
    }, WHEEL_NAV_END_MS);
  }

  dispose(): void {
    this.clearWheelTimer();
    this.activePointers.clear();
  }
}
