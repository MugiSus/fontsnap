import type { FontVariant } from '../types/font.ts';
import {
  buildCanvasFontShorthand,
  computeCellGlyphSize,
  resolveDisplayText,
} from '../components/specimenModel.ts';

export const LIVE_GLYPH_TILE_PX = 48;
const FRAME_BUDGET_MS = 6;

let sharedCanvas: HTMLCanvasElement | null = null;
let sharedCtx: CanvasRenderingContext2D | null = null;

function getRasterContext(): CanvasRenderingContext2D {
  if (sharedCtx) return sharedCtx;
  const canvas = document.createElement('canvas');
  canvas.width = LIVE_GLYPH_TILE_PX;
  canvas.height = LIVE_GLYPH_TILE_PX;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Failed to create glyph rasterization context');
  sharedCanvas = canvas;
  sharedCtx = ctx;
  return ctx;
}

/**
 * Time-sliced Canvas 2D glyph rasterizer for live feature extraction.
 * Rasterizes any number of fonts without dropping frames, returning a single
 * compact packed Uint8Array (1 alpha byte per pixel) suitable for zero-copy
 * Transferable transfer to the Web Worker.
 */
export async function rasterizeGlyphBitmaps(
  fonts: readonly FontVariant[],
  previewText: string,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const count = fonts.length;
  const tile = LIVE_GLYPH_TILE_PX;
  const pixelsPerTile = tile * tile;
  const packed = new Uint8Array(count * pixelsPerTile);
  if (count === 0) return packed;

  const ctx = getRasterContext();
  if (sharedCanvas) {
    sharedCanvas.width = tile;
    sharedCanvas.height = tile;
  }

  const display = resolveDisplayText(previewText);
  const fontSize = computeCellGlyphSize(tile, display);
  const cx = tile / 2;
  const cy = tile / 2;
  const maxWidth = tile - Math.round(tile * 0.12);

  let idx = 0;

  while (idx < count) {
    if (signal?.aborted) return null;
    const frameStart = performance.now();

    while (idx < count) {
      const font = fonts[idx];
      ctx.clearRect(0, 0, tile, tile);
      ctx.fillStyle = '#000000';
      ctx.font = buildCanvasFontShorthand(font, fontSize, font.weight);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      if (display.length > 2) {
        ctx.fillText(display, cx, cy, maxWidth);
      } else {
        ctx.fillText(display, cx, cy);
      }

      const rgba = ctx.getImageData(0, 0, tile, tile).data;
      const offset = idx * pixelsPerTile;
      for (let p = 0; p < pixelsPerTile; p++) {
        packed[offset + p] = rgba[p * 4 + 3];
      }

      idx++;
      if (idx < count && performance.now() - frameStart >= FRAME_BUDGET_MS) {
        break;
      }
    }

    if (idx < count) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    }
  }

  return signal?.aborted ? null : packed;
}
