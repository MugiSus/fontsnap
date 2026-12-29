import {
  createEffect,
  createSignal,
  onCleanup,
  onMount,
  Show,
  untrack,
} from 'solid-js';
import type {
  FontSelectionKey,
  FontVariant,
  WeightStep,
} from '../types/font.ts';
import type { FocusRequest } from '../state/appState.ts';
import { fontLoader } from '../services/fontLoader.ts';
import {
  initFallbackDetector,
  isFallbackDetectorReady,
  isFallbackText,
} from '../services/fontFallbackDetector.ts';
import { resolveDisplayText } from './specimenModel.ts';
import {
  BASE_TILE_PX,
  HIRES_THRESHOLD_PHYS_PX,
  WebGLFontMapRenderer,
} from '../canvas/webglRenderer.ts';
import { glyphTileCache } from '../services/glyphTileCache.ts';
import {
  BASE_CELL_SIZE,
  MapCameraController,
} from '../canvas/mapCameraController.ts';
import type { GridCoord } from '../canvas/mapCameraController.ts';
import { DualFisheyeController } from '../canvas/fisheyeController.ts';
import type {
  DualFisheyeFrame,
  FisheyeAnchor,
} from '../canvas/fisheyeController.ts';
import {
  computeMapFisheyeRadiusPx,
  estimateDualFisheyeCellMag,
  MAP_FISHEYE_CUTOFF_R,
} from '../canvas/fisheyeMath.ts';
import {
  computeEmbedGridPos,
  computeFontStagger,
  computeScatterDotPx,
  evalShuffleInstanceState,
  findNextScatterFontIndex,
  ShuffleMorphController,
} from '../canvas/shuffleMorph.ts';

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
  shuffleSnapEnabled?: boolean;
  fisheyeEnabled?: boolean;
  onSelectFont: (
    font: FontVariant,
    options?: { allowToggle?: boolean },
  ) => void;
  onHoverFont?: (font: FontVariant | null) => void;
  onClearSelection: () => void;
}

export function FontMapCanvas(props: FontMapCanvasProps) {
  let containerRef: HTMLDivElement | undefined = undefined;
  let canvasRef: HTMLCanvasElement | undefined = undefined;

  let webglRenderer: WebGLFontMapRenderer | null = null;
  let fontIdToIndex = new Map<string, number>();
  let currentMapWeight: WeightStep = 400;
  let hoveredFontIndex = -1;
  let lastHandledFocusSeq = -1;
  let isKeyboardFocus = false;
  let lastInputWasKeyboard = false;
  const isShuffleSnapEnabled = () => props.shuffleSnapEnabled !== false;
  const fisheye = new DualFisheyeController();
  const shuffleMorph = new ShuffleMorphController();
  let lastShuffleSnapEnabled = untrack(() => isShuffleSnapEnabled());
  let savedPreScatterCamera: {
    centerX: number;
    centerY: number;
    zoom: number;
    selectedFontId: string | null;
    selectedWeight: WeightStep | null;
  } | null = null;
  let lastGridCols = 0;
  let lastGridRows = 0;

  const [isNavigating, setIsNavigating] = createSignal(false);
  const [webglUnavailable, setWebglUnavailable] = createSignal(false);
  const [liveAnnouncement, setLiveAnnouncement] = createSignal('');

  // Reusable per-frame buffers
  const visibleEntries: { idx: number; order: number }[] = [];
  const visibleIndices: number[] = [];
  const hiResEntries: { idx: number; physPx: number }[] = [];
  const hiResIndices: number[] = [];
  const visibleFontsToLoad: {
    font: FontVariant;
    weight: number;
    sampleText: string;
    physPx: number;
  }[] = [];

  let rafId: number | null = null;
  let needsRender = true;

  function scheduleRender(): void {
    needsRender = true;
    if (rafId === null) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function renderNow(): void {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    needsRender = true;
    renderFrame();
  }

  function setHoveredIndex(nextIdx: number): void {
    if (nextIdx === hoveredFontIndex) return;
    hoveredFontIndex = nextIdx;
    props.onHoverFont?.(nextIdx >= 0 ? (props.fonts[nextIdx] ?? null) : null);
    scheduleRender();
  }

  function resolveFontIndex(cell: GridCoord | null): number {
    if (!cell) return -1;
    const idx = props.gridIndex[cell.row * props.gridCols + cell.col];
    return idx !== undefined && idx >= 0 ? idx : -1;
  }

  /**
   * Finds the next occupied cell in `(dCol, dRow)` following text-editor
   * navigation conventions:
   * - Up/Down: move to the adjacent row at the same column, or the nearest
   *   occupied column on that row when hitting an uneven edge.
   * - Left/Right: advance strictly in left-to-right, top-to-bottom reading
   *   order (wrapping to the next row's leftmost cell on Right, or the
   *   previous row's rightmost cell on Left).
   */
  function findNextOccupiedIndex(
    startCol: number,
    startRow: number,
    dCol: number,
    dRow: number,
  ): number {
    const cols = props.gridCols;
    const rows = props.gridRows;

    if (dRow !== 0) {
      for (let r = startRow + dRow; r >= 0 && r < rows; r += dRow) {
        const direct = props.gridIndex[r * cols + startCol];
        if (direct !== undefined && direct >= 0) return direct;

        let bestIdx = -1;
        let bestDist = Infinity;
        const rowOff = r * cols;
        for (let c = 0; c < cols; c++) {
          const idx = props.gridIndex[rowOff + c];
          if (idx !== undefined && idx >= 0) {
            const dist = Math.abs(c - startCol);
            if (dist < bestDist) {
              bestDist = dist;
              bestIdx = idx;
            }
          }
        }
        if (bestIdx >= 0) return bestIdx;
      }
      return -1;
    }

    if (dCol !== 0) {
      const total = cols * rows;
      const startSlot = startRow * cols + startCol;
      for (
        let slot = startSlot + dCol;
        slot >= 0 && slot < total;
        slot += dCol
      ) {
        const idx = props.gridIndex[slot];
        if (idx !== undefined && idx >= 0) return idx;
      }
    }

    return -1;
  }

  function announceFont(font: FontVariant, selected: boolean): void {
    setLiveAnnouncement(
      `${font.family}, ${font.weightLabel}${selected ? ', selected' : ''}`,
    );
  }

  function resolveInitialKeyboardIndex(): number {
    if (hoveredFontIndex >= 0 && hoveredFontIndex < props.fonts.length) {
      return hoveredFontIndex;
    }
    const sel = props.selectedSelection;
    if (sel && sel.weight === props.mapWeight) {
      const selIdx = fontIdToIndex.get(sel.fontId);
      if (selIdx !== undefined) return selIdx;
    }
    const centerIdx = resolveFontIndex(camera.getViewportCenterCell());
    if (centerIdx >= 0) return centerIdx;
    return props.fonts.length > 0 ? 0 : -1;
  }

  function isCanvasFocusVisible(): boolean {
    if (!canvasRef) return false;
    try {
      return canvasRef.matches(':focus-visible');
    } catch {
      return true;
    }
  }

  function handleCanvasFocus(): void {
    if (!lastInputWasKeyboard || !isCanvasFocusVisible()) {
      isKeyboardFocus = false;
      return;
    }
    isKeyboardFocus = true;
    const idx = resolveInitialKeyboardIndex();
    if (idx >= 0) {
      setHoveredIndex(idx);
      const font = props.fonts[idx];
      if (font) {
        const sel = props.selectedSelection;
        const isSel =
          sel !== null &&
          sel.fontId === font.id &&
          sel.weight === props.mapWeight;
        announceFont(font, isSel);
      }
      scheduleRender();
    }
  }

  function handleCanvasBlur(): void {
    if (isKeyboardFocus) {
      isKeyboardFocus = false;
      setHoveredIndex(-1);
    }
  }

  function getFontCoord(font: FontVariant): GridCoord {
    if (isShuffleSnapEnabled()) {
      return { col: font.gridX, row: font.gridY };
    }
    return computeEmbedGridPos(
      font.embedX,
      font.embedY,
      props.gridCols,
      props.gridRows,
    );
  }

  function isFullGridVisible(): boolean {
    if (!canvasRef) return false;
    const rect = canvasRef.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const { camX, camY, zoom } = camera.getSnapshot(rect.width, rect.height);
    const worldW = props.gridCols * BASE_CELL_SIZE;
    const worldH = props.gridRows * BASE_CELL_SIZE;
    const viewW = rect.width / zoom;
    const viewH = rect.height / zoom;
    return (
      camX <= 1 &&
      camY <= 1 &&
      camX + viewW >= worldW - 1 &&
      camY + viewH >= worldH - 1
    );
  }

  function isReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function zoomFromKeyboard(factor: number): void {
    if (isKeyboardFocus && hoveredFontIndex >= 0) {
      const focusedFont = props.fonts[hoveredFontIndex];
      if (focusedFont) {
        const coord = getFontCoord(focusedFont);
        camera.zoomAtCell(coord.col, coord.row, factor);
        return;
      }
    }
    camera.zoomAtCenter(factor);
  }

  function handleKeyDown(e: KeyboardEvent): void {
    if (props.fonts.length === 0) return;

    if (
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight'
    ) {
      e.preventDefault();
      isKeyboardFocus = true;
      const currentIdx = resolveInitialKeyboardIndex();
      if (currentIdx < 0) return;
      const currentFont = props.fonts[currentIdx];
      if (!currentFont) return;

      const dCol = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      const dRow = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;

      const sel = props.selectedSelection;
      const selectedIdx =
        sel && sel.weight === props.mapWeight
          ? (fontIdToIndex.get(sel.fontId) ?? -1)
          : -1;
      const nextIdx =
        hoveredFontIndex < 0 && currentIdx !== selectedIdx
          ? currentIdx
          : isShuffleSnapEnabled()
            ? findNextOccupiedIndex(
                currentFont.gridX,
                currentFont.gridY,
                dCol,
                dRow,
              )
            : findNextScatterFontIndex(
                props.fonts,
                currentIdx,
                props.gridCols,
                props.gridRows,
                dCol,
                dRow,
              );
      const targetIdx = nextIdx >= 0 ? nextIdx : currentIdx;
      const targetFont = props.fonts[targetIdx];
      if (!targetFont) return;

      setHoveredIndex(targetIdx);
      const targetCoord = getFontCoord(targetFont);
      camera.ensureCellVisible(targetCoord.col, targetCoord.row);
      const isSel =
        sel !== null &&
        sel.fontId === targetFont.id &&
        sel.weight === props.mapWeight;
      announceFont(targetFont, isSel);
      scheduleRender();
      return;
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const idx = resolveInitialKeyboardIndex();
      if (idx < 0) return;
      const font = props.fonts[idx];
      if (!font) return;
      const sel = props.selectedSelection;
      const wasSelected =
        sel !== null &&
        sel.fontId === font.id &&
        sel.weight === props.mapWeight;
      props.onSelectFont(font, { allowToggle: true });
      setLiveAnnouncement(
        wasSelected
          ? `${font.family} deselected`
          : `${font.family}, ${font.weightLabel}, selected`,
      );
      scheduleRender();
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      props.onClearSelection();
      setLiveAnnouncement('Selection cleared');
      scheduleRender();
      return;
    }

    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomFromKeyboard(1.25);
      return;
    }

    if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      zoomFromKeyboard(1 / 1.25);
      return;
    }

    if (e.key === '0') {
      e.preventDefault();
      if (isShuffleSnapEnabled()) {
        camera.fitToGrid();
      } else {
        camera.fitAllToGrid();
      }
    }
  }

  const camera: MapCameraController = new MapCameraController({
    getCanvasRect: () => canvasRef?.getBoundingClientRect() ?? null,
    getGridSize: () => ({ cols: props.gridCols, rows: props.gridRows }),
    getFisheyeState: () => {
      const { camX, camY, zoom } = camera.getSnapshot();
      return fisheye.getHitState(camX, camY, zoom);
    },
    pickWorldCell: (worldX, worldY, zoom) => {
      const morph = shuffleMorph.getMorph();
      if (morph >= 0.999) return undefined;
      let localMag = 1;
      const rect = canvasRef?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const { camX, camY } = camera.getSnapshot(rect.width, rect.height);
        const hitState = fisheye.getHitState(camX, camY, zoom);
        if (
          hitState.strength > 0.001 ||
          (hitState.strength2 ?? 0) > 0.001 ||
          (hitState.strength3 ?? 0) > 0.001
        ) {
          const sx = (worldX - camX) * zoom;
          const sy = (worldY - camY) * zoom;
          const radiusPx = computeMapFisheyeRadiusPx(
            BASE_CELL_SIZE * zoom,
            rect.width,
            rect.height,
          );
          localMag = estimateDualFisheyeCellMag(
            sx,
            sy,
            radiusPx,
            hitState.strength,
            hitState.centerX,
            hitState.centerY,
            hitState.strength2,
            hitState.center2X,
            hitState.center2Y,
            undefined,
            hitState.strength3,
            hitState.center3X,
            hitState.center3Y,
          );
        }
      }
      const hitRadiusWorld =
        Math.max(computeScatterDotPx(BASE_CELL_SIZE * zoom) * 0.5 + 8, 12) /
        Math.max(zoom * localMag, 1e-4);
      let bestIdx = -1;
      let bestDistSq = hitRadiusWorld * hitRadiusWorld;
      const cols = props.gridCols;
      const rows = props.gridRows;
      for (let i = 0; i < props.fonts.length; i++) {
        const f = props.fonts[i];
        if (!f) continue;
        const embedPos = computeEmbedGridPos(f.embedX, f.embedY, cols, rows);
        const stagger = computeFontStagger(f.embedX, f.embedY);
        const { posT } = evalShuffleInstanceState(morph, stagger);
        const col = embedPos.col + (f.gridX - embedPos.col) * posT;
        const row = embedPos.row + (f.gridY - embedPos.row) * posT;
        const fx = (col + 0.5) * BASE_CELL_SIZE;
        const fy = (row + 0.5) * BASE_CELL_SIZE;
        const dx = worldX - fx;
        const dy = worldY - fy;
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
          bestDistSq = dSq;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) return null;
      const hitFont = props.fonts[bestIdx];
      return { col: hitFont.gridX, row: hitFont.gridY };
    },
    onRenderNeeded: scheduleRender,
    onNavigatingChange: setIsNavigating,
    onHoverCellChange: (cell) => {
      setHoveredIndex(resolveFontIndex(cell));
    },
    onCommitCenterCell: (cell) => {
      const idx = resolveFontIndex(cell);
      if (idx >= 0) {
        const font = props.fonts[idx];
        if (font) props.onSelectFont(font, { allowToggle: false });
      }
    },
    onTapCell: (cell) => {
      const idx = resolveFontIndex(cell);
      if (idx >= 0) {
        const font = props.fonts[idx];
        if (font) {
          props.onSelectFont(font, { allowToggle: true });
          return;
        }
      }
      props.onClearSelection();
    },
  });

  function resizeCanvas(): void {
    if (!containerRef || !canvasRef) return;
    const rect = containerRef.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const targetW = Math.floor(w * dpr);
    const targetH = Math.floor(h * dpr);
    const sizeChanged =
      canvasRef.width !== targetW || canvasRef.height !== targetH;
    if (sizeChanged) {
      canvasRef.width = targetW;
      canvasRef.height = targetH;
      canvasRef.style.width = `${w}px`;
      canvasRef.style.height = `${h}px`;
    }
    if (!camera.isInitialized()) {
      if (isShuffleSnapEnabled()) {
        camera.fitToGrid();
      } else {
        camera.fitAllToGrid();
      }
    }
    // Resizing a WebGL canvas immediately clears its drawing buffer to black;
    // render synchronously in the same frame so dock/window resizes never flash black.
    if (sizeChanged) {
      renderNow();
    } else {
      scheduleRender();
    }
  }

  function collectVisibleCells(
    widthCss: number,
    heightCss: number,
    dpr: number,
    camX: number,
    camY: number,
    zoom: number,
    lensFrame: DualFisheyeFrame,
  ): void {
    visibleEntries.length = 0;
    visibleIndices.length = 0;
    hiResEntries.length = 0;
    hiResIndices.length = 0;
    visibleFontsToLoad.length = 0;

    const cols = props.gridCols;
    const rows = props.gridRows;
    if (cols === 0 || rows === 0) return;

    const cellPx = BASE_CELL_SIZE * zoom;
    const basePhysPx = cellPx * dpr;
    const hasFisheye =
      lensFrame.lens1Strength > 0.001 ||
      lensFrame.lens2Strength > 0.001 ||
      lensFrame.lens3Strength > 0.001;
    const preview = props.previewText;
    const isDefaultTwoChar = preview.trim().length === 0;
    const weightCacheReady = glyphTileCache.isWeightHydrated(
      BASE_TILE_PX,
      props.mapWeight,
    );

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

    const cutoffPx = MAP_FISHEYE_CUTOFF_R * lensFrame.radiusPx + cellPx;
    const cutoffSq = cutoffPx * cutoffPx;
    const active1 = lensFrame.lens1Strength > 0.001;
    const active2 = lensFrame.lens2Strength > 0.001;
    const active3 = lensFrame.lens3Strength > 0.001;
    const baseNeedsHiRes = basePhysPx >= HIRES_THRESHOLD_PHYS_PX;

    // Zero-allocation steady-state scan: skip scatter-sorting and fisheye math
    // for already-finalized flat cells outside the finite-support lens cutoff.
    for (let r = minRow; r <= maxRow; r++) {
      const rowOff = r * cols;
      const fy = ((r + 0.5) * BASE_CELL_SIZE - camY) * zoom;
      for (let c = minCol; c <= maxCol; c++) {
        const idx = props.gridIndex[rowOff + c];
        if (idx < 0) continue;

        const baseFinal =
          webglRenderer !== null && webglRenderer.isBaseFinal(idx);

        let nearLens = false;
        let fx = 0;
        if (hasFisheye) {
          fx = ((c + 0.5) * BASE_CELL_SIZE - camX) * zoom;
          if (active1) {
            const dx = fx - lensFrame.lens1CenterX;
            const dy = fy - lensFrame.lens1CenterY;
            if (dx * dx + dy * dy <= cutoffSq) nearLens = true;
          }
          if (!nearLens && active2) {
            const dx = fx - lensFrame.lens2CenterX;
            const dy = fy - lensFrame.lens2CenterY;
            if (dx * dx + dy * dy <= cutoffSq) nearLens = true;
          }
          if (!nearLens && active3) {
            const dx = fx - lensFrame.lens3CenterX;
            const dy = fy - lensFrame.lens3CenterY;
            if (dx * dx + dy * dy <= cutoffSq) nearLens = true;
          }
        }

        // Hot steady-state path: finalized cell outside fisheye cutoff & below HiRes
        if (baseFinal && !nearLens && !baseNeedsHiRes) {
          continue;
        }

        const font = props.fonts[idx];
        if (!font) continue;

        let cellPhysPx = basePhysPx;
        if (nearLens) {
          cellPhysPx =
            basePhysPx *
            estimateDualFisheyeCellMag(
              fx,
              fy,
              lensFrame.radiusPx,
              lensFrame.lens1Strength,
              lensFrame.lens1CenterX,
              lensFrame.lens1CenterY,
              lensFrame.lens2Strength,
              lensFrame.lens2CenterX,
              lensFrame.lens2CenterY,
              lensFrame.falloff,
              lensFrame.lens3Strength,
              lensFrame.lens3CenterX,
              lensFrame.lens3CenterY,
            );
        }

        const needsHiRes = cellPhysPx >= HIRES_THRESHOLD_PHYS_PX;
        if (needsHiRes) {
          hiResEntries.push({ idx, physPx: cellPhysPx });
        }

        if (!baseFinal) {
          const hash = Math.imul(idx ^ 0x9e3779b9, 2654435761) >>> 0;
          visibleEntries.push({ idx, order: hash });
        } else if (!needsHiRes) {
          continue;
        }

        // Check effective magnified CSS size so fisheye-enlarged cells load even when zoomed out
        const effCellCss = cellPhysPx / dpr;
        if (effCellCss >= 18 || needsHiRes) {
          const cellText = resolveDisplayText(preview, font);
          // Defer Base-only default 2-char network loads until IndexedDB hydration finishes,
          // and skip them completely when a cached WebGL Base tile already satisfies the cell.
          const deferOrSatisfiedByCache =
            webglRenderer !== null &&
            !needsHiRes &&
            isDefaultTwoChar &&
            (!weightCacheReady ||
              glyphTileCache.has(font, BASE_TILE_PX, cellText));
          if (
            !deferOrSatisfiedByCache &&
            !fontLoader.isReady(font, cellText, font.weight)
          ) {
            visibleFontsToLoad.push({
              font,
              weight: font.weight,
              sampleText: cellText,
              physPx: cellPhysPx,
            });
          }
        }
      }
    }

    if (visibleEntries.length > 0) {
      visibleEntries.sort((a, b) => a.order - b.order);
      for (let i = 0; i < visibleEntries.length; i++) {
        visibleIndices.push(visibleEntries[i].idx);
      }
    }

    // Prioritize the largest cells (e.g. fisheye focus / deep zoom) for HiRes & network loading
    if (hiResEntries.length > 0) {
      hiResEntries.sort((a, b) => b.physPx - a.physPx);
      for (let i = 0; i < hiResEntries.length; i++) {
        hiResIndices.push(hiResEntries[i].idx);
      }
    }
    if (visibleFontsToLoad.length > 1 && hasFisheye) {
      visibleFontsToLoad.sort((a, b) => b.physPx - a.physPx);
    }
  }

  function renderFrame(): void {
    rafId = null;
    if (!needsRender || !canvasRef) return;
    needsRender = false;
    if (!webglRenderer) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const widthCss = canvasRef.width / dpr;
    const heightCss = canvasRef.height / dpr;

    const nowMs = performance.now();
    const reducedMotion = isReducedMotion();
    const shuffleEnabled = isShuffleSnapEnabled();
    const shuffleFrame = shuffleMorph.step(
      nowMs,
      shuffleEnabled,
      reducedMotion,
    );
    const cameraAnimating = camera.stepAnimation(nowMs);
    const { camX, camY, zoom } = camera.getSnapshot(widthCss, heightCss);

    const sel = props.selectedSelection;
    const selectedIndex =
      sel && sel.weight === props.mapWeight
        ? (fontIdToIndex.get(sel.fontId) ?? -1)
        : -1;
    const selectedFont =
      selectedIndex >= 0 ? props.fonts[selectedIndex] : undefined;
    const hoveredFont =
      hoveredFontIndex >= 0 ? props.fonts[hoveredFontIndex] : undefined;

    let selectedAnchor: FisheyeAnchor | undefined = undefined;
    let hoveredAnchor: FisheyeAnchor | null | undefined = undefined;
    if (shuffleFrame.morph <= 0.08) {
      if (selectedFont) {
        const sPos = computeEmbedGridPos(
          selectedFont.embedX,
          selectedFont.embedY,
          props.gridCols,
          props.gridRows,
        );
        selectedAnchor = {
          worldX: (sPos.col + 0.5) * BASE_CELL_SIZE,
          worldY: (sPos.row + 0.5) * BASE_CELL_SIZE,
          key: `scatter:${selectedFont.id}`,
        };
      }
      if (isKeyboardFocus && hoveredFont) {
        const hPos = computeEmbedGridPos(
          hoveredFont.embedX,
          hoveredFont.embedY,
          props.gridCols,
          props.gridRows,
        );
        hoveredAnchor = {
          worldX: (hPos.col + 0.5) * BASE_CELL_SIZE,
          worldY: (hPos.row + 0.5) * BASE_CELL_SIZE,
          key: `scatter:${hoveredFont.id}`,
          easePosition: true,
        };
      } else {
        hoveredAnchor = null;
      }
    }

    const lensFrame = fisheye.step({
      nowMs,
      enabled:
        Boolean(props.fisheyeEnabled) &&
        (shuffleFrame.morph >= 0.92 || shuffleFrame.morph <= 0.08),
      navigating: isNavigating(),
      mapKey: String(props.mapWeight),
      selectedFont,
      hoveredFont,
      selectedAnchor,
      hoveredAnchor,
      cellSize: BASE_CELL_SIZE,
      camX,
      camY,
      zoom,
      widthCss,
      heightCss,
      reducedMotion,
    });

    if (shuffleFrame.morph >= 0.5) {
      collectVisibleCells(
        widthCss,
        heightCss,
        dpr,
        camX,
        camY,
        zoom,
        lensFrame,
      );
    } else {
      visibleEntries.length = 0;
      visibleIndices.length = 0;
      hiResEntries.length = 0;
      hiResIndices.length = 0;
      visibleFontsToLoad.length = 0;
    }

    // Hover (mouse, keyboard arrow focus, or touch crosshair) highlights its cluster
    // by dimming non-matching cluster swatches (1.0 vs 0.1) while keeping glyphs crisp.
    const hoveredClusterId =
      hoveredFontIndex >= 0
        ? (props.fonts[hoveredFontIndex]?.clusterId ?? -1)
        : -1;

    const isFontReady = (font: FontVariant, displayText: string) =>
      fontLoader.isReady(font, displayText, font.weight);
    const isFontFallback = (font: FontVariant, displayText: string) =>
      fontLoader.isKnownFallback(font, displayText, font.weight) ||
      isFallbackText(font, displayText, font.weight);

    const navigating = isNavigating();
    const hasMoreDirty = webglRenderer.uploadVisibleDirtyGlyphs(
      props.fonts,
      visibleIndices,
      hiResIndices,
      isFontReady,
      isFontFallback,
      isFallbackDetectorReady(),
      navigating ||
        lensFrame.animating ||
        shuffleFrame.animating ||
        cameraAnimating,
      !navigating,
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
      selectedClusterId: hoveredClusterId,
      hoveredIndex: hoveredFontIndex,
      keyboardFocus: isKeyboardFocus,
      shuffleMorph: shuffleFrame.morph,
      fisheyeStrength: lensFrame.lens1Strength,
      fisheyeRadiusPx: lensFrame.radiusPx,
      fisheyeFalloff: lensFrame.falloff,
      fisheyeCenterX: lensFrame.lens1CenterX,
      fisheyeCenterY: lensFrame.lens1CenterY,
      fisheye2Strength: lensFrame.lens2Strength,
      fisheye2CenterX: lensFrame.lens2CenterX,
      fisheye2CenterY: lensFrame.lens2CenterY,
      fisheye3Strength: lensFrame.lens3Strength,
      fisheye3CenterX: lensFrame.lens3CenterX,
      fisheye3CenterY: lensFrame.lens3CenterY,
    });

    if (
      hasMoreDirty ||
      lensFrame.animating ||
      shuffleFrame.animating ||
      cameraAnimating
    ) {
      scheduleRender();
    }

    if (visibleFontsToLoad.length > 0) {
      if (visibleFontsToLoad.length > 120) {
        visibleFontsToLoad.length = 120;
      }
      fontLoader.requestMany(visibleFontsToLoad, props.previewText, true);
    }
  }

  function initRenderer(): void {
    if (!canvasRef) return;
    try {
      // Analytical shader AA handles all curved borders, swatches, and selected cells
      // without paying the 4x Retina MSAA renderbuffer/resolve penalty on iPadOS WebKit.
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
        setWebglUnavailable(false);
        return;
      }
    } catch {
      webglRenderer = null;
    }

    webglRenderer = null;
    setWebglUnavailable(true);
  }

  // Rebuild GPU instance data and preserve camera across map / weight changes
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
    setHoveredIndex(-1);
    currentMapWeight = weight;

    webglRenderer?.setFonts(fonts, gridIndex, gridCols, gridRows);
    if (!untrack(isShuffleSnapEnabled)) {
      if (
        savedPreScatterCamera &&
        lastGridCols > 0 &&
        lastGridRows > 0 &&
        (lastGridCols !== gridCols || lastGridRows !== gridRows)
      ) {
        savedPreScatterCamera.centerX =
          (savedPreScatterCamera.centerX / lastGridCols) * gridCols;
        savedPreScatterCamera.centerY =
          (savedPreScatterCamera.centerY / lastGridRows) * gridRows;
      }
      camera.fitAllToGrid();
    } else {
      camera.cancelAnimation();
      savedPreScatterCamera = null;
      camera.syncGridDimensions(gridCols, gridRows);
    }
    lastGridCols = gridCols;
    lastGridRows = gridRows;
    scheduleRender();

    // Lazily hydrate cached 2-letter base tiles for the active weight only
    void glyphTileCache.hydrateWeight(BASE_TILE_PX, weight).then((count) => {
      if (currentMapWeight !== weight) return;
      if (count > 0) {
        webglRenderer?.invalidatePlaceholderTiles();
      }
      // Always re-render once hydration settles so cache misses kick off font loading
      scheduleRender();
    });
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

  // Focus camera when user re-selects a font from Selection History or follows selection across weights
  createEffect(() => {
    const req = props.focusRequest;
    if (
      !req ||
      req.seq === lastHandledFocusSeq ||
      req.weight !== props.mapWeight
    ) {
      return;
    }
    const idx = fontIdToIndex.get(req.fontId);
    if (idx !== undefined) {
      const target = props.fonts[idx];
      if (target) {
        lastHandledFocusSeq = req.seq;
        const shuffleEnabled = untrack(isShuffleSnapEnabled);
        const coord = untrack(() => getFontCoord(target));
        if (req.mode === 'ensureVisible') {
          camera.ensureCellVisible(coord.col, coord.row);
        } else if (shuffleEnabled || !untrack(() => isFullGridVisible())) {
          camera.centerOnCell(coord.col, coord.row);
        }
      }
    }
  });

  // Orchestrate camera fit-all / restore and wake morph loop on ShuffleSnap toggle
  createEffect(() => {
    const enabled = isShuffleSnapEnabled();
    if (enabled !== lastShuffleSnapEnabled) {
      lastShuffleSnapEnabled = enabled;
      untrack(() => {
        const reducedMotion = isReducedMotion();
        if (!enabled) {
          if (!savedPreScatterCamera && isFullGridVisible()) {
            return;
          }
          const fitAll = camera.computeFitAllView(0.88);
          if (fitAll) {
            if (!savedPreScatterCamera) {
              const view = camera.getViewportState();
              const sel = props.selectedSelection;
              savedPreScatterCamera = {
                centerX: view.centerX,
                centerY: view.centerY,
                zoom: view.zoom,
                selectedFontId: sel?.fontId ?? null,
                selectedWeight: sel?.weight ?? null,
              };
            }
            camera.animateTo(fitAll, {
              durationMs: 700,
              reducedMotion,
            });
          }
        } else {
          if (savedPreScatterCamera) {
            const saved = savedPreScatterCamera;
            const target = {
              centerX: saved.centerX,
              centerY: saved.centerY,
              zoom: saved.zoom,
            };
            const sel = props.selectedSelection;
            const mapWeight = props.mapWeight;
            if (
              sel &&
              sel.weight === mapWeight &&
              (sel.fontId !== saved.selectedFontId ||
                sel.weight !== saved.selectedWeight)
            ) {
              const idx = fontIdToIndex.get(sel.fontId);
              const selectedFont =
                idx !== undefined ? props.fonts[idx] : undefined;
              if (selectedFont) {
                target.centerX = (selectedFont.gridX + 0.5) * BASE_CELL_SIZE;
                target.centerY = (selectedFont.gridY + 0.5) * BASE_CELL_SIZE;
              }
            }
            const clearSaved = () => {
              savedPreScatterCamera = null;
            };
            camera.animateTo(target, {
              delayMs: 760,
              durationMs: 560,
              reducedMotion,
              onComplete: clearSaved,
              onCancel: clearSaved,
            });
          }
        }
      });
    }
    scheduleRender();
  });

  // Wake animation loop whenever fisheye inputs (toggle, navigation, selection) change
  createEffect(() => {
    void props.fisheyeEnabled;
    void isNavigating();
    void props.selectedSelection;
    void props.mapWeight;
    scheduleRender();
  });

  onMount(() => {
    void initFallbackDetector().then(() => {
      webglRenderer?.invalidateUnverifiedTiles();
      scheduleRender();
    });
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
    const onWheel = (e: WheelEvent) => {
      isKeyboardFocus = false;
      lastInputWasKeyboard = false;
      camera.handleWheel(e);
    };
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        e.key === 'Shift' ||
        e.key === 'Control' ||
        e.key === 'Alt' ||
        e.key === 'Meta'
      ) {
        return;
      }
      lastInputWasKeyboard = true;
    };
    const onWindowPointerDown = () => {
      lastInputWasKeyboard = false;
    };

    window.addEventListener('keydown', onWindowKeyDown, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointerdown', onWindowPointerDown, {
      capture: true,
      passive: true,
    });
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

    // Re-rasterize cluster badge atlas once Libertinus Sans finishes loading
    void document.fonts
      .load(
        "700 38px 'Libertinus Sans'",
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
      )
      .then(() => {
        if (webglRenderer && props.fonts.length > 0) {
          webglRenderer.refreshClusterBadges(props.fonts);
          scheduleRender();
        }
      })
      .catch(() => {});

    onCleanup(() => {
      camera.dispose();
      ro.disconnect();
      unsubFonts();
      window.removeEventListener('keydown', onWindowKeyDown, true);
      window.removeEventListener('pointerdown', onWindowPointerDown, true);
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
      class='relative size-full'
    >
      <canvas
        ref={(el) => {
          canvasRef = el;
        }}
        class='block size-full cursor-grab touch-none focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-black active:cursor-grabbing'
        tabIndex={0}
        role='application'
        aria-roledescription={
          isShuffleSnapEnabled() ? '2D font grid' : '2D font scatter map'
        }
        aria-label='Font ShuffleSnap map. Use arrow keys to move focus, Enter or Space to select, Escape to clear selection, plus or minus to zoom, 0 to reset view.'
        onFocus={handleCanvasFocus}
        onBlur={handleCanvasBlur}
        onKeyDown={handleKeyDown}
        onPointerDown={(e) => {
          isKeyboardFocus = false;
          camera.handlePointerDown(e);
        }}
        onPointerMove={(e) => {
          isKeyboardFocus = false;
          camera.handlePointerMove(e);
        }}
        onPointerUp={(e) => camera.handlePointerUp(e)}
        onPointerCancel={(e) => camera.handlePointerCancel(e)}
        onPointerLeave={() => camera.handlePointerLeave()}
      />
      <div class='sr-only' aria-live='polite' aria-atomic='true'>
        {liveAnnouncement()}
      </div>
      <Show when={isNavigating()}>
        <div
          class="pointer-events-none absolute top-1/2 left-1/2 size-[25px] -translate-1/2 mix-blend-difference before:absolute before:top-3 before:left-0 before:h-px before:w-[25px] before:bg-white before:content-[''] after:absolute after:top-0 after:left-3 after:h-[25px] after:w-px after:bg-white after:content-['']"
          aria-hidden='true'
        />
      </Show>
      <Show when={webglUnavailable()}>
        <div
          role='alert'
          class='absolute inset-0 flex items-center justify-center bg-white p-6 text-center text-black'
        >
          <div class='max-w-sm space-y-2 border border-black/15 bg-white px-6 py-5'>
            <p class='text-sm font-semibold tracking-tight'>
              WebGL2 is required
            </p>
            <p class='text-xs leading-relaxed text-black/65'>
              Font ShuffleSnap requires WebGL2 to render the interactive font
              map. Enable hardware acceleration or open this page in a browser
              with WebGL2 support.
            </p>
          </div>
        </div>
      </Show>
    </div>
  );
}
