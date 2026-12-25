import type { FontVariant } from '../types/font.ts';
import {
  buildCanvasFontShorthand,
  computeCellGlyphSize,
  drawCenteredCanvasText,
  resolveDisplayText,
} from '../components/specimenModel.ts';

export interface Fallback2DRenderParams {
  ctx: CanvasRenderingContext2D;
  fonts: readonly FontVariant[];
  gridIndex: Int32Array;
  gridCols: number;
  gridRows: number;
  widthCss: number;
  heightCss: number;
  dpr: number;
  camX: number;
  camY: number;
  zoom: number;
  cellSize: number;
  previewText: string;
  selectedIndex: number;
  selectedClusterId: number;
  hoveredIndex: number;
  isFontReady: (font: FontVariant, displayText: string) => boolean;
}

/**
 * Lightweight Canvas 2D fallback used only when WebGL2 is unavailable.
 */
export function renderFallback2D(params: Fallback2DRenderParams): void {
  const {
    ctx,
    fonts,
    gridIndex,
    gridCols,
    gridRows,
    widthCss,
    heightCss,
    dpr,
    camX,
    camY,
    zoom,
    cellSize,
    previewText,
    selectedIndex,
    selectedClusterId,
    hoveredIndex,
    isFontReady,
  } = params;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, widthCss, heightCss);

  const cellPx = cellSize * zoom;
  const minCol = Math.max(0, Math.floor(camX / cellSize));
  const maxCol = Math.min(
    gridCols - 1,
    Math.ceil((camX + widthCss / zoom) / cellSize),
  );
  const minRow = Math.max(0, Math.floor(camY / cellSize));
  const maxRow = Math.min(
    gridRows - 1,
    Math.ceil((camY + heightCss / zoom) / cellSize),
  );

  const display = resolveDisplayText(previewText);
  const fontSize = computeCellGlyphSize(cellPx, display);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (let r = minRow; r <= maxRow; r++) {
    const y = (r * cellSize - camY) * zoom;
    const rowOff = r * gridCols;
    for (let c = minCol; c <= maxCol; c++) {
      const idx = gridIndex[rowOff + c];
      if (idx < 0) continue;
      const font = fonts[idx];
      if (!font) continue;

      const x = (c * cellSize - camX) * zoom;
      const isSelected = idx === selectedIndex;
      const isHovered = !isSelected && idx === hoveredIndex;

      if (isSelected) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(x, y, cellPx, cellPx);
      } else if (isHovered) {
        ctx.fillStyle = '#F2F2F2';
        ctx.fillRect(x, y, cellPx, cellPx);
      }

      const isDimmed =
        !isSelected &&
        selectedClusterId >= 0 &&
        font.clusterId !== selectedClusterId;

      ctx.save();
      const baseAlpha = isDimmed ? 0.1 : 1.0;
      ctx.globalAlpha = baseAlpha;

      if (font.clusterCssColor) {
        const swatch = Math.max(5, Math.min(24, cellPx * 0.25));
        ctx.fillStyle = font.clusterCssColor;
        ctx.fillRect(x, y, swatch, swatch);
      }

      const ready = isFontReady(font, display);
      ctx.globalAlpha = ready ? baseAlpha : baseAlpha * 0.16;
      ctx.fillStyle = isSelected ? '#FFFFFF' : '#000000';
      ctx.font = buildCanvasFontShorthand(font, fontSize, font.weight);
      drawCenteredCanvasText(
        ctx,
        display,
        x + cellPx / 2,
        y + cellPx / 2,
        cellPx - 10,
      );
      ctx.restore();
    }
  }

  // Crisp 1px grid lines
  ctx.strokeStyle = '#D8D8D8';
  ctx.lineWidth = 1;
  ctx.beginPath();
  const gridLeft = Math.max(0, (minCol * cellSize - camX) * zoom);
  const gridRight = Math.min(widthCss, ((maxCol + 1) * cellSize - camX) * zoom);
  const gridTop = Math.max(0, (minRow * cellSize - camY) * zoom);
  const gridBottom = Math.min(
    heightCss,
    ((maxRow + 1) * cellSize - camY) * zoom,
  );
  for (let c = minCol; c <= maxCol + 1; c++) {
    const x = Math.round((c * cellSize - camX) * zoom) + 0.5;
    ctx.moveTo(x, gridTop);
    ctx.lineTo(x, gridBottom);
  }
  for (let r = minRow; r <= maxRow + 1; r++) {
    const y = Math.round((r * cellSize - camY) * zoom) + 0.5;
    ctx.moveTo(gridLeft, y);
    ctx.lineTo(gridRight, y);
  }
  ctx.stroke();
  ctx.restore();
}
