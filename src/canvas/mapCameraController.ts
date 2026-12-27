import { WheelGestureClassifier } from './wheelGesture.ts';
import { MAP_FISHEYE_FALLOFF, unwarpDualFisheyePoint } from './fisheyeMath.ts';

export const BASE_CELL_SIZE = 96;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4.0;
const DRAG_THRESHOLD_PX = 4;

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
  strength2?: number;
  center2X?: number;
  center2Y?: number;
  strength3?: number;
  center3X?: number;
  center3Y?: number;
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

type NavigationMode = 'idle' | 'drag' | 'pinch';

/**
 * Single Source of Truth for map camera coordinates, pointer/touch/wheel
 * gestures, and the viewport-navigation lifecycle.
 *
 * Touch vs Mouse separation:
 * - Touch gestures (1-finger drag, 2-finger pinch/pan) have no cursor hover,
 *   so they show the center crosshair, live-hover the viewport center cell,
 *   and commit that center cell as the selection when navigation ends.
 * - Mouse drag and wheel pan/zoom keep the current selection untouched and
 *   hide the crosshair; hover tracks the pointer naturally.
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
  private lastViewportRect: {
    left: number;
    top: number;
    width: number;
    height: number;
  } | null = null;

  // Navigation state
  private mode: NavigationMode = 'idle';
  private crosshairActive = false;

  // Pointer tracking
  private readonly activePointers = new Map<
    number,
    { x: number; y: number; isTouch: boolean }
  >();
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
    return this.crosshairActive;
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
    this.lastViewportRect = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
    this.cb.onRenderNeeded();
  }

  /**
   * Keeps world coordinates visually anchored on screen when the canvas grows
   * or shrinks from its top/left edges (e.g. hiding/showing a left-docked panel
   * or top toolbar), while avoiding compensation on pure side-to-side swaps
   * where the canvas dimensions do not change.
   */
  handleViewportChange(rect: DOMRect): void {
    if (rect.width <= 0 || rect.height <= 0) return;
    if (this.hasInitialized && this.lastViewportRect) {
      const sizeChanged =
        Math.abs(rect.width - this.lastViewportRect.width) > 0.5 ||
        Math.abs(rect.height - this.lastViewportRect.height) > 0.5;
      if (sizeChanged) {
        const dx = rect.left - this.lastViewportRect.left;
        const dy = rect.top - this.lastViewportRect.top;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          this.camX += dx / this.zoom;
          this.camY += dy / this.zoom;
        }
      }
    }
    this.lastViewportRect = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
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

  zoomAtCell(col: number, row: number, factor: number): void {
    const rect = this.cb.getCanvasRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom * factor));
    if (nextZoom === this.zoom) return;
    const worldX = (col + 0.5) * BASE_CELL_SIZE;
    const worldY = (row + 0.5) * BASE_CELL_SIZE;
    const sx = (worldX - this.camX) * this.zoom;
    const sy = (worldY - this.camY) * this.zoom;
    this.zoom = nextZoom;
    this.camX = worldX - sx / this.zoom;
    this.camY = worldY - sy / this.zoom;
    this.ensureCellVisible(col, row);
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
    const strength2 = fisheye?.strength2 ?? 0;
    const strength3 = fisheye?.strength3 ?? 0;
    const { x: sx, y: sy } =
      strength > 0.001 || strength2 > 0.001 || strength3 > 0.001
        ? unwarpDualFisheyePoint(
            rawSx,
            rawSy,
            rect.width,
            rect.height,
            BASE_CELL_SIZE * this.zoom,
            strength,
            fisheye?.centerX ?? rect.width * 0.5,
            fisheye?.centerY ?? rect.height * 0.5,
            strength2,
            fisheye?.center2X ?? rect.width * 0.5,
            fisheye?.center2Y ?? rect.height * 0.5,
            MAP_FISHEYE_FALLOFF,
            strength3,
            fisheye?.center3X ?? rect.width * 0.5,
            fisheye?.center3Y ?? rect.height * 0.5,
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

  private hasActiveTouchPointer(): boolean {
    for (const pt of this.activePointers.values()) {
      if (pt.isTouch) return true;
    }
    return false;
  }

  /**
   * Enters or refreshes active pointer navigation.
   * Only touch navigation activates the center crosshair and center-cell hover;
   * mouse drag keeps the grabbed cell hovered while panning without hijacking selection.
   */
  private enterOrUpdateNavigation(
    nextMode: Exclude<NavigationMode, 'idle'>,
    useCrosshair: boolean,
  ): void {
    this.mode = nextMode;
    if (useCrosshair !== this.crosshairActive) {
      this.crosshairActive = useCrosshair;
      this.cb.onNavigatingChange(useCrosshair);
    }
    if (useCrosshair) {
      this.cb.onHoverCellChange(this.getViewportCenterCell());
    }
    this.cb.onRenderNeeded();
  }

  /**
   * Ends active pointer navigation.
   * Commits the viewport center cell only when ending a touch-crosshair gesture.
   */
  private endNavigation(commitCenter: boolean): void {
    if (this.mode === 'idle' && !this.crosshairActive) return;
    const wasCrosshair = this.crosshairActive;
    this.mode = 'idle';
    if (wasCrosshair) {
      this.crosshairActive = false;
      this.cb.onNavigatingChange(false);
      const center = this.getViewportCenterCell();
      if (commitCenter) {
        this.cb.onCommitCenterCell(center);
      }
      this.cb.onHoverCellChange(null);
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
    this.activePointers.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      isTouch: e.pointerType === 'touch',
    });

    if (this.activePointers.size >= 2) {
      this.pendingTap = false;
      this.anchorPinch();
      this.enterOrUpdateNavigation('pinch', this.hasActiveTouchPointer());
      return;
    }

    if (this.activePointers.size === 1) {
      this.pendingTap = true;
      this.anchorDrag(e.clientX, e.clientY);
      if (e.pointerType !== 'touch') {
        this.cb.onHoverCellChange(this.screenToCell(e.clientX, e.clientY));
      }
    }
  }

  handlePointerMove(e: PointerEvent): void {
    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY,
        isTouch: e.pointerType === 'touch',
      });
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
        this.enterOrUpdateNavigation('pinch', this.hasActiveTouchPointer());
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
      }
      if (!this.pendingTap) {
        this.camX = this.dragCamStartX - dx / this.zoom;
        this.camY = this.dragCamStartY - dy / this.zoom;
        this.enterOrUpdateNavigation('drag', this.hasActiveTouchPointer());
      }
      return;
    }

    // Idle mouse/pen hover (ignore synthetic hover from touch)
    if (this.mode === 'idle' && e.pointerType !== 'touch') {
      this.cb.onHoverCellChange(this.screenToCell(e.clientX, e.clientY));
    }
  }

  private isInsideCanvas(clientX: number, clientY: number): boolean {
    const rect = this.cb.getCanvasRect();
    return (
      rect !== null &&
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    );
  }

  /**
   * Re-anchors remaining active pointers after one pointer lifts or cancels,
   * preserving seamless 2-finger pinch -> 1-finger pan handoff.
   * Returns true if at least one pointer remains active.
   */
  private reanchorRemainingPointers(): boolean {
    if (this.activePointers.size >= 2) {
      this.anchorPinch();
      this.enterOrUpdateNavigation('pinch', this.hasActiveTouchPointer());
      return true;
    }

    if (this.activePointers.size === 1) {
      const remaining = Array.from(this.activePointers.values())[0];
      this.pinchStartDist = 0;
      this.pendingTap = false;
      this.anchorDrag(remaining.x, remaining.y);
      this.enterOrUpdateNavigation('drag', this.hasActiveTouchPointer());
      return true;
    }

    return false;
  }

  handlePointerUp(e: PointerEvent): void {
    this.activePointers.delete(e.pointerId);
    if (this.reanchorRemainingPointers()) return;

    this.pinchStartDist = 0;

    if (this.mode === 'drag' || this.mode === 'pinch') {
      this.pendingTap = false;
      const wasCrosshair = this.crosshairActive;
      this.endNavigation(true);
      if (!wasCrosshair && e.pointerType !== 'touch') {
        this.cb.onHoverCellChange(
          this.isInsideCanvas(e.clientX, e.clientY)
            ? this.screenToCell(e.clientX, e.clientY)
            : null,
        );
      }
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
    if (this.reanchorRemainingPointers()) return;

    this.pinchStartDist = 0;
    this.pendingTap = false;
    const wasCrosshair = this.crosshairActive;
    this.endNavigation(false);
    if (!wasCrosshair && e.pointerType !== 'touch') {
      this.cb.onHoverCellChange(
        this.isInsideCanvas(e.clientX, e.clientY)
          ? this.screenToCell(e.clientX, e.clientY)
          : null,
      );
    }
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

    if (this.crosshairActive) {
      this.endNavigation(false);
    }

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

    this.cb.onHoverCellChange(this.screenToCell(e.clientX, e.clientY));
    this.cb.onRenderNeeded();
  }

  dispose(): void {
    this.activePointers.clear();
  }
}
