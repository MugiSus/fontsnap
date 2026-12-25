import { createEffect, createSignal, onCleanup, onMount, Show } from 'solid-js';
import type {
  FontSelectionKey,
  FontVariant,
  WeightStep,
} from '../types/font.ts';
import type { FocusRequest } from '../state/appState.ts';
import { fontLoader } from '../services/fontLoader.ts';
import { WebGLFontMapRenderer } from '../canvas/webglRenderer.ts';
import { renderFallback2D } from '../canvas/fallback2dRenderer.ts';
import { WheelGestureClassifier } from '../canvas/wheelGesture.ts';

export interface FontMapCanvasProps {
  fonts: readonly FontVariant[];
  gridIndex: Int32Array;
  gridCols: number;
  gridRows: number;
  mapWeight: WeightStep;
  previewText: string;
  selectedSelection: FontSelectionKey | null;
  selectedClusterId: number;
  focusRequest: FocusRequest | null;
  onSelectFont: (
    font: FontVariant,
    options?: { allowToggle?: boolean },
  ) => void;
  onClearSelection: () => void;
}

const BASE_CELL_SIZE = 96;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4.0;
const DRAG_THRESHOLD_PX = 4;
const WHEEL_PAN_END_MS = 160;
const WHEEL_ZOOM_END_MS = 180;

export function FontMapCanvas(props: FontMapCanvasProps) {
  let containerRef: HTMLDivElement | undefined = undefined;
  let canvasRef: HTMLCanvasElement | undefined = undefined;

  let webglRenderer: WebGLFontMapRenderer | null = null;
  let fallbackCtx2D: CanvasRenderingContext2D | null = null;
  let fontIdToIndex = new Map<string, number>();
  const wheelClassifier = new WheelGestureClassifier();

  // Camera state
  let camX = 0;
  let camY = 0;
  let zoom = 1.0;
  let currentMapWeight: WeightStep = 400;
  let prevGridCols = 0;
  let prevGridRows = 0;
  let hasInitializedCamera = false;

  // Ephemeral pointer state (UI-only)
  const activePointers = new Map<number, { x: number; y: number }>();
  let pinchStartDist = 0;
  let pinchStartZoom = 1.0;
  let pinchAnchorWorldX = 0;
  let pinchAnchorWorldY = 0;
  let wasPinching = false;
  let isDragging = false;
  let didDrag = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragCamStartX = 0;
  let dragCamStartY = 0;
  let hoveredFontIndex = -1;
  let wheelPanEndTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelZoomEndTimer: ReturnType<typeof setTimeout> | null = null;
  let isDragPanning = false;
  let isPinching = false;
  const [showCrosshair, setShowCrosshair] = createSignal(false);

  function syncCrosshair(): void {
    setShowCrosshair(
      isDragPanning ||
        isPinching ||
        wheelPanEndTimer !== null ||
        wheelZoomEndTimer !== null,
    );
  }

  // Reusable per-frame buffers
  const visibleEntries: { idx: number; order: number }[] = [];
  const visibleIndices: number[] = [];
  const visibleFontsToLoad: { font: FontVariant; weight: number }[] = [];

  let rafId: number | null = null;
  let needsRender = true;

  function scheduleRender(): void {
    needsRender = true;
    if (rafId === null) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function getCellFontIndex(col: number, row: number): number {
    const idx = props.gridIndex[row * props.gridCols + col];
    return idx !== undefined && idx >= 0 ? idx : -1;
  }

  function getViewportCenterFontIndex(): number {
    if (!canvasRef || props.gridCols === 0 || props.gridRows === 0) return -1;
    const rect = canvasRef.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return -1;
    const wx = camX + rect.width / (2 * zoom);
    const wy = camY + rect.height / (2 * zoom);
    const col = Math.floor(wx / BASE_CELL_SIZE);
    const row = Math.floor(wy / BASE_CELL_SIZE);
    if (col < 0 || col >= props.gridCols || row < 0 || row >= props.gridRows) {
      return -1;
    }
    return getCellFontIndex(col, row);
  }

  function clearWheelPanEndTimer(): void {
    if (wheelPanEndTimer !== null) {
      clearTimeout(wheelPanEndTimer);
      wheelPanEndTimer = null;
      syncCrosshair();
    }
  }

  function clearWheelZoomEndTimer(): void {
    if (wheelZoomEndTimer !== null) {
      clearTimeout(wheelZoomEndTimer);
      wheelZoomEndTimer = null;
      syncCrosshair();
    }
  }

  function fitCameraToGrid(): void {
    if (!containerRef || props.gridCols === 0) return;
    const rect = containerRef.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const desiredCols = Math.max(
      4,
      Math.min(10, props.gridCols, Math.round(rect.width / BASE_CELL_SIZE)),
    );
    zoom = Math.max(
      MIN_ZOOM,
      Math.min(MAX_ZOOM, rect.width / (desiredCols * BASE_CELL_SIZE)),
    );

    const worldW = props.gridCols * BASE_CELL_SIZE;
    const worldH = props.gridRows * BASE_CELL_SIZE;
    camX = worldW / 2 - rect.width / (2 * zoom);
    camY = worldH / 2 - rect.height / (2 * zoom);
    prevGridCols = props.gridCols;
    prevGridRows = props.gridRows;
    hasInitializedCamera = true;
  }

  /**
   * Preserves zoom level and relative viewport center when switching between
   * weight maps of different grid dimensions so the camera doesn't jump away.
   */
  function preserveCameraAcrossGridChange(
    nextCols: number,
    nextRows: number,
  ): void {
    if (!containerRef || prevGridCols <= 0 || prevGridRows <= 0) {
      fitCameraToGrid();
      return;
    }
    const rect = containerRef.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const prevWorldW = prevGridCols * BASE_CELL_SIZE;
    const prevWorldH = prevGridRows * BASE_CELL_SIZE;
    const nextWorldW = nextCols * BASE_CELL_SIZE;
    const nextWorldH = nextRows * BASE_CELL_SIZE;

    const relCenterX = (camX + rect.width / (2 * zoom)) / prevWorldW;
    const relCenterY = (camY + rect.height / (2 * zoom)) / prevWorldH;

    camX = relCenterX * nextWorldW - rect.width / (2 * zoom);
    camY = relCenterY * nextWorldH - rect.height / (2 * zoom);
    prevGridCols = nextCols;
    prevGridRows = nextRows;
  }

  function centerOnFont(font: FontVariant): void {
    if (!containerRef) return;
    const rect = containerRef.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const cellCenterX = (font.gridX + 0.5) * BASE_CELL_SIZE;
    const cellCenterY = (font.gridY + 0.5) * BASE_CELL_SIZE;
    camX = cellCenterX - rect.width / (2 * zoom);
    camY = cellCenterY - rect.height / (2 * zoom);
    scheduleRender();
  }

  function resizeCanvas(): void {
    if (!containerRef || !canvasRef) return;
    const rect = containerRef.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const targetW = Math.floor(w * dpr);
    const targetH = Math.floor(h * dpr);
    if (canvasRef.width !== targetW || canvasRef.height !== targetH) {
      canvasRef.width = targetW;
      canvasRef.height = targetH;
      canvasRef.style.width = `${w}px`;
      canvasRef.style.height = `${h}px`;
    }
    if (!hasInitializedCamera) {
      fitCameraToGrid();
    }
    scheduleRender();
  }

  function screenToCell(
    clientX: number,
    clientY: number,
  ): { col: number; row: number } | null {
    if (!canvasRef) return null;
    const rect = canvasRef.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const wx = camX + sx / zoom;
    const wy = camY + sy / zoom;
    const col = Math.floor(wx / BASE_CELL_SIZE);
    const row = Math.floor(wy / BASE_CELL_SIZE);
    if (col < 0 || col >= props.gridCols || row < 0 || row >= props.gridRows) {
      return null;
    }
    return { col, row };
  }

  function applyZoomAt(factor: number, screenX: number, screenY: number): void {
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
    if (nextZoom === zoom) return;
    const worldX = camX + screenX / zoom;
    const worldY = camY + screenY / zoom;
    zoom = nextZoom;
    camX = worldX - screenX / zoom;
    camY = worldY - screenY / zoom;
    scheduleRender();
  }

  function collectVisibleCells(widthCss: number, heightCss: number): void {
    visibleEntries.length = 0;
    visibleIndices.length = 0;
    visibleFontsToLoad.length = 0;

    const cols = props.gridCols;
    const rows = props.gridRows;
    if (cols === 0 || rows === 0) return;

    const cellPx = BASE_CELL_SIZE * zoom;
    const shouldLoadFonts = cellPx >= 20;
    const preview = props.previewText;

    const minCol = Math.max(0, Math.floor(camX / BASE_CELL_SIZE));
    const maxCol = Math.min(
      cols - 1,
      Math.ceil((camX + widthCss / zoom) / BASE_CELL_SIZE),
    );
    const minRow = Math.max(0, Math.floor(camY / BASE_CELL_SIZE));
    const maxRow = Math.min(
      rows - 1,
      Math.ceil((camY + heightCss / zoom) / BASE_CELL_SIZE),
    );

    // Deterministic spatial scatter across the viewport (avoids top-left sweep or circular ripple)
    for (let r = minRow; r <= maxRow; r++) {
      const rowOff = r * cols;
      for (let c = minCol; c <= maxCol; c++) {
        const idx = props.gridIndex[rowOff + c];
        if (idx < 0) continue;
        const hash = Math.imul(idx ^ 0x9e3779b9, 2654435761) >>> 0;
        visibleEntries.push({ idx, order: hash });
      }
    }

    visibleEntries.sort((a, b) => a.order - b.order);

    for (let i = 0; i < visibleEntries.length; i++) {
      const idx = visibleEntries[i].idx;
      visibleIndices.push(idx);
      if (shouldLoadFonts) {
        const font = props.fonts[idx];
        if (font && !fontLoader.isReady(font, preview, font.weight)) {
          visibleFontsToLoad.push({ font, weight: font.weight });
        }
      }
    }
  }

  function renderFrame(): void {
    rafId = null;
    if (!needsRender || !canvasRef) return;
    needsRender = false;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const widthCss = canvasRef.width / dpr;
    const heightCss = canvasRef.height / dpr;

    collectVisibleCells(widthCss, heightCss);

    const sel = props.selectedSelection;
    const selectedIndex =
      sel && sel.weight === props.mapWeight
        ? (fontIdToIndex.get(sel.fontId) ?? -1)
        : -1;

    // Hovering a font highlights its cluster (1.0 vs 0.1) without changing selection;
    // when not hovering, falls back to the selected font's cluster.
    const hoveredClusterId =
      hoveredFontIndex >= 0
        ? (props.fonts[hoveredFontIndex]?.clusterId ?? -1)
        : -1;
    const activeHighlightClusterId =
      hoveredClusterId >= 0 ? hoveredClusterId : props.selectedClusterId;

    const isFontReady = (font: FontVariant, displayText: string) =>
      fontLoader.isReady(font, displayText, font.weight);

    if (webglRenderer) {
      const physCellPx = BASE_CELL_SIZE * zoom * dpr;
      const hasMoreDirty = webglRenderer.uploadVisibleDirtyGlyphs(
        props.fonts,
        visibleIndices,
        physCellPx,
        isFontReady,
      );

      webglRenderer.render({
        widthCss,
        heightCss,
        dpr,
        camX,
        camY,
        zoom,
        cellSize: BASE_CELL_SIZE,
        selectedIndex,
        selectedClusterId: activeHighlightClusterId,
        hoveredIndex: hoveredFontIndex,
      });

      if (hasMoreDirty) {
        scheduleRender();
      }
    } else if (fallbackCtx2D) {
      renderFallback2D({
        ctx: fallbackCtx2D,
        fonts: props.fonts,
        gridIndex: props.gridIndex,
        gridCols: props.gridCols,
        gridRows: props.gridRows,
        widthCss,
        heightCss,
        dpr,
        camX,
        camY,
        zoom,
        cellSize: BASE_CELL_SIZE,
        previewText: props.previewText,
        selectedIndex,
        selectedClusterId: activeHighlightClusterId,
        hoveredIndex: hoveredFontIndex,
        isFontReady,
      });
    }

    if (visibleFontsToLoad.length > 0) {
      fontLoader.requestMany(visibleFontsToLoad, props.previewText);
    }
  }

  function initRenderer(): void {
    if (!canvasRef) return;
    try {
      const gl = canvasRef.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
      });
      if (gl) {
        webglRenderer = new WebGLFontMapRenderer(gl);
        webglRenderer.setFonts(
          props.fonts,
          props.gridIndex,
          props.gridCols,
          props.gridRows,
        );
        webglRenderer.setPreviewText(props.previewText);
        return;
      }
    } catch {
      webglRenderer = null;
    }

    fallbackCtx2D = canvasRef.getContext('2d');
  }

  // Rebuild GPU instance data and re-center camera when switching weight maps
  createEffect(() => {
    const fonts = props.fonts;
    const gridIndex = props.gridIndex;
    const gridCols = props.gridCols;
    const gridRows = props.gridRows;
    const weight = props.mapWeight;

    const map = new Map<string, number>();
    for (let i = 0; i < fonts.length; i++) {
      map.set(fonts[i].id, i);
    }
    fontIdToIndex = map;
    hoveredFontIndex = -1;
    currentMapWeight = weight;

    webglRenderer?.setFonts(fonts, gridIndex, gridCols, gridRows);
    if (!hasInitializedCamera) {
      fitCameraToGrid();
    } else if (prevGridCols !== gridCols || prevGridRows !== gridRows) {
      preserveCameraAcrossGridChange(gridCols, gridRows);
    }
    scheduleRender();
  });

  // Sync previewText (read reactive prop before optional-chaining webglRenderer)
  createEffect(() => {
    const text = props.previewText;
    webglRenderer?.setPreviewText(text);
    scheduleRender();
  });

  // Re-render on selection or cluster highlight change
  createEffect(() => {
    void props.selectedSelection;
    void props.selectedClusterId;
    scheduleRender();
  });

  // Focus camera when user re-selects a font from Selection History
  createEffect(() => {
    const req = props.focusRequest;
    if (!req || req.weight !== props.mapWeight) return;
    const idx = fontIdToIndex.get(req.fontId);
    if (idx !== undefined) {
      const target = props.fonts[idx];
      if (target) centerOnFont(target);
    }
  });

  function getPinchMetrics(): {
    dist: number;
    midX: number;
    midY: number;
  } | null {
    if (activePointers.size < 2 || !canvasRef) return null;
    const pts = Array.from(activePointers.values());
    const p0 = pts[0];
    const p1 = pts[1];
    const rect = canvasRef.getBoundingClientRect();
    return {
      dist: Math.hypot(p1.x - p0.x, p1.y - p0.y),
      midX: (p0.x + p1.x) / 2 - rect.left,
      midY: (p0.y + p1.y) / 2 - rect.top,
    };
  }

  function beginPinchAnchor(): void {
    const metrics = getPinchMetrics();
    if (!metrics || metrics.dist <= 0) {
      pinchStartDist = 0;
      return;
    }
    pinchStartDist = metrics.dist;
    pinchStartZoom = zoom;
    pinchAnchorWorldX = camX + metrics.midX / zoom;
    pinchAnchorWorldY = camY + metrics.midY / zoom;
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size >= 2) {
      isDragging = false;
      didDrag = false;
      isDragPanning = false;
      isPinching = true;
      wasPinching = true;
      clearWheelPanEndTimer();
      clearWheelZoomEndTimer();
      syncCrosshair();
      beginPinchAnchor();
      return;
    }

    if (activePointers.size === 1) {
      isDragging = true;
      didDrag = false;
      wasPinching = false;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      dragCamStartX = camX;
      dragCamStartY = camY;
    }
  }

  function onPointerMove(e: PointerEvent): void {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (activePointers.size >= 2) {
      const metrics = getPinchMetrics();
      if (metrics && pinchStartDist > 0 && metrics.dist > 0) {
        const nextZoom = Math.max(
          MIN_ZOOM,
          Math.min(MAX_ZOOM, pinchStartZoom * (metrics.dist / pinchStartDist)),
        );
        zoom = nextZoom;
        // Lock the initial world midpoint directly under the live finger midpoint
        camX = pinchAnchorWorldX - metrics.midX / zoom;
        camY = pinchAnchorWorldY - metrics.midY / zoom;
        scheduleRender();
      } else if (metrics && metrics.dist > 0) {
        beginPinchAnchor();
      }
      return;
    }

    if (isDragging) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (!didDrag && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        didDrag = true;
        isDragPanning = true;
        clearWheelPanEndTimer();
        clearWheelZoomEndTimer();
        syncCrosshair();
      }
      if (didDrag) {
        camX = dragCamStartX - dx / zoom;
        camY = dragCamStartY - dy / zoom;
        hoveredFontIndex = getViewportCenterFontIndex();
        scheduleRender();
      }
      return;
    }

    const cell = screenToCell(e.clientX, e.clientY);
    const nextIdx = cell ? getCellFontIndex(cell.col, cell.row) : -1;
    if (nextIdx !== hoveredFontIndex) {
      hoveredFontIndex = nextIdx;
      scheduleRender();
    }
  }

  function onPointerUp(e: PointerEvent): void {
    activePointers.delete(e.pointerId);

    if (activePointers.size >= 2) {
      isPinching = true;
      syncCrosshair();
      beginPinchAnchor();
      return;
    }

    isPinching = false;
    if (activePointers.size === 1) {
      const remaining = Array.from(activePointers.values())[0];
      isDragging = true;
      didDrag = false;
      isDragPanning = false;
      dragStartX = remaining.x;
      dragStartY = remaining.y;
      dragCamStartX = camX;
      dragCamStartY = camY;
      pinchStartDist = 0;
      syncCrosshair();
      return;
    }

    pinchStartDist = 0;
    if (!isDragging) {
      isDragPanning = false;
      wasPinching = false;
      syncCrosshair();
      return;
    }
    isDragging = false;
    isDragPanning = false;
    syncCrosshair();
    if (didDrag) {
      wasPinching = false;
      const centerIdx = getViewportCenterFontIndex();
      hoveredFontIndex = centerIdx;
      if (centerIdx >= 0) {
        const font = props.fonts[centerIdx];
        if (font) {
          props.onSelectFont(font, { allowToggle: false });
        }
      }
      scheduleRender();
      return;
    }

    if (wasPinching) {
      wasPinching = false;
      return;
    }

    clearWheelPanEndTimer();
    const cell = screenToCell(e.clientX, e.clientY);
    const idx = cell ? getCellFontIndex(cell.col, cell.row) : -1;
    if (idx >= 0) {
      const font = props.fonts[idx];
      if (font) {
        props.onSelectFont(font, { allowToggle: true });
        return;
      }
    }
    props.onClearSelection();
  }

  function onPointerCancel(e: PointerEvent): void {
    activePointers.delete(e.pointerId);
    if (activePointers.size >= 2) {
      isPinching = true;
      syncCrosshair();
      beginPinchAnchor();
      return;
    }
    isPinching = false;
    if (activePointers.size === 1) {
      const remaining = Array.from(activePointers.values())[0];
      isDragging = true;
      didDrag = false;
      isDragPanning = false;
      dragStartX = remaining.x;
      dragStartY = remaining.y;
      dragCamStartX = camX;
      dragCamStartY = camY;
      pinchStartDist = 0;
      syncCrosshair();
      return;
    }
    isDragging = false;
    isDragPanning = false;
    wasPinching = false;
    pinchStartDist = 0;
    syncCrosshair();
  }

  function onPointerLeave(): void {
    if (hoveredFontIndex !== -1) {
      hoveredFontIndex = -1;
      scheduleRender();
    }
  }

  function onWheel(e: WheelEvent): void {
    e.preventDefault();
    if (!canvasRef) return;
    const rect = canvasRef.getBoundingClientRect();
    const action = wheelClassifier.classify(e, rect.height);
    if (!action) return;

    if (action.type === 'pan') {
      camX += action.dx / zoom;
      camY += action.dy / zoom;
      hoveredFontIndex = getViewportCenterFontIndex();
      if (wheelPanEndTimer !== null) {
        clearTimeout(wheelPanEndTimer);
      }
      wheelPanEndTimer = setTimeout(() => {
        wheelPanEndTimer = null;
        syncCrosshair();
        const centerIdx = getViewportCenterFontIndex();
        hoveredFontIndex = centerIdx;
        if (centerIdx >= 0) {
          const font = props.fonts[centerIdx];
          if (font) {
            props.onSelectFont(font, { allowToggle: false });
          }
        }
        scheduleRender();
      }, WHEEL_PAN_END_MS);
      syncCrosshair();
      scheduleRender();
      return;
    }

    clearWheelPanEndTimer();
    if (wheelZoomEndTimer !== null) {
      clearTimeout(wheelZoomEndTimer);
    }
    wheelZoomEndTimer = setTimeout(() => {
      wheelZoomEndTimer = null;
      syncCrosshair();
    }, WHEEL_ZOOM_END_MS);
    syncCrosshair();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    applyZoomAt(action.factor, mx, my);
  }

  onMount(() => {
    initRenderer();
    resizeCanvas();

    const ro = new ResizeObserver(() => resizeCanvas());
    if (containerRef) ro.observe(containerRef);

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      webglRenderer = null;
    };
    const handleContextRestored = () => {
      initRenderer();
      scheduleRender();
    };
    const preventSafariGesture = (e: Event) => {
      e.preventDefault();
    };
    canvasRef?.addEventListener('wheel', onWheel, { passive: false });
    canvasRef?.addEventListener('gesturestart', preventSafariGesture, {
      passive: false,
    });
    canvasRef?.addEventListener('gesturechange', preventSafariGesture, {
      passive: false,
    });
    canvasRef?.addEventListener('webglcontextlost', handleContextLost);
    canvasRef?.addEventListener('webglcontextrestored', handleContextRestored);

    const unsubFonts = fontLoader.subscribe((fontId, loadedWeight) => {
      if (loadedWeight !== currentMapWeight) return;
      const idx = fontIdToIndex.get(fontId);
      if (idx !== undefined) {
        webglRenderer?.invalidateFontIndex(idx);
      }
      scheduleRender();
    });

    onCleanup(() => {
      clearWheelPanEndTimer();
      clearWheelZoomEndTimer();
      ro.disconnect();
      unsubFonts();
      canvasRef?.removeEventListener('wheel', onWheel);
      canvasRef?.removeEventListener('gesturestart', preventSafariGesture);
      canvasRef?.removeEventListener('gesturechange', preventSafariGesture);
      canvasRef?.removeEventListener('webglcontextlost', handleContextLost);
      canvasRef?.removeEventListener(
        'webglcontextrestored',
        handleContextRestored,
      );
      webglRenderer?.dispose();
      webglRenderer = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
    });
  });

  return (
    <div
      ref={(el) => {
        containerRef = el;
      }}
      class='map-canvas-container'
    >
      <canvas
        ref={(el) => {
          canvasRef = el;
        }}
        class='map-canvas'
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={onPointerLeave}
      />
      <Show when={showCrosshair()}>
        <div class='map-pan-crosshair' aria-hidden='true' />
      </Show>
    </div>
  );
}
