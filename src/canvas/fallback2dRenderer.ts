import type { FontVariant } from '../types/font.ts';
import {
  buildCanvasFontShorthand,
  computeCellGlyphSize,
  drawCenteredCanvasText,
  getClusterAbbrev,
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
  keyboardFocus: boolean;
  isFontReady: (font: FontVariant, displayText: string) => boolean;
  isFontFallback: (font: FontVariant, displayText: string) => boolean;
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
    keyboardFocus,
    isFontReady,
    isFontFallback,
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

  const shadowOffset =
    cellPx >= 16 ? 4 : Math.max(1, Math.floor(cellPx * 0.25));

  // Pass 1: extruded prism bottom-right hard shadow behind occupied cells
  ctx.fillStyle = '#B0B0B0';
  for (let r = minRow; r <= maxRow; r++) {
    const y = (r * cellSize - camY) * zoom;
    const rowOff = r * gridCols;
    for (let c = minCol; c <= maxCol; c++) {
      if (gridIndex[rowOff + c] < 0) continue;
      const x = (c * cellSize - camX) * zoom;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + cellPx, y);
      ctx.lineTo(x + cellPx + shadowOffset, y + shadowOffset);
      ctx.lineTo(x + cellPx + shadowOffset, y + cellPx + shadowOffset);
      ctx.lineTo(x + shadowOffset, y + cellPx + shadowOffset);
      ctx.lineTo(x, y + cellPx);
      ctx.closePath();
      ctx.fill();
    }
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Pass 2: zero-gap cells on top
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

      ctx.fillStyle = isSelected
        ? '#000000'
        : isHovered
          ? '#F2F2F2'
          : '#FFFFFF';
      ctx.fillRect(x, y, cellPx, cellPx);

      const cellText = resolveDisplayText(previewText, font);
      const ready = isFontReady(font, cellText);
      const fallback = ready && isFontFallback(font, cellText);
      const isDimmed =
        !isSelected &&
        selectedClusterId >= 0 &&
        font.clusterId !== selectedClusterId;

      ctx.save();
      const clusterSwatchAlpha = isDimmed ? 0.1 : 1.0;
      const clusterGlyphAlpha = isDimmed ? 0.75 : 1.0;
      const fallbackAlpha = fallback ? (isSelected ? 0.5 : 0.16) : 1.0;
      const swatchAlpha = Math.min(clusterSwatchAlpha, fallbackAlpha);
      const glyphAlpha = Math.min(clusterGlyphAlpha, fallbackAlpha);
      ctx.globalAlpha = swatchAlpha;

      if (font.clusterCssColor && cellPx >= 4) {
        const t = Math.max(0, Math.min(1, (cellPx - 12) / 32));
        const smooth = t * t * (3 - 2 * t);
        const ratio = 0.5 - 0.25 * smooth;
        const swatch = Math.max(2, Math.min(32, cellPx * ratio));
        ctx.fillStyle = font.clusterCssColor;
        ctx.fillRect(x, y, swatch, swatch);
        if (swatch >= 16) {
          const abbrev = getClusterAbbrev(font.clusterLabel);
          if (abbrev) {
            ctx.save();
            ctx.globalAlpha = 1.0;
            ctx.fillStyle = '#FFFFFF';
            ctx.font = `700 ${Math.round(swatch * 0.58)}px 'Libertinus Sans', Georgia, ui-serif, serif`;
            ctx.letterSpacing = '-0.06em';
            drawCenteredCanvasText(ctx, abbrev, x + swatch / 2, y + swatch / 2);
            ctx.restore();
          }
        }
      }

      const fontSize = computeCellGlyphSize(cellPx, cellText);
      ctx.globalAlpha = ready ? glyphAlpha : glyphAlpha * 0.16;
      ctx.fillStyle = isSelected ? '#FFFFFF' : '#000000';
      ctx.font = buildCanvasFontShorthand(font, fontSize, font.weight);
      drawCenteredCanvasText(
        ctx,
        cellText,
        x + cellPx / 2,
        y + cellPx / 2,
        cellPx - 10,
      );
      ctx.restore();

      if (isHovered && keyboardFocus) {
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = 2;
        ctx.strokeRect(
          Math.round(x) + 1,
          Math.round(y) + 1,
          Math.max(1, Math.round(cellPx) - 2),
          Math.max(1, Math.round(cellPx) - 2),
        );
      }
    }
  }

  // Crisp 1px grid lines
  ctx.strokeStyle = '#B0B0B0';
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
