import type { FontVariant } from '../types/font.ts';
import {
  buildCanvasFontShorthand,
  computeCellGlyphSize,
  drawCenteredCanvasText,
} from '../components/specimenModel.ts';

const REFERENCE_TILE_PX = 128;

const IS_LITTLE_ENDIAN =
  new Uint32Array(new Uint8Array([1, 0, 0, 0]).buffer)[0] === 1;

/**
 * Computes a glyph font size strictly proportional to `tilePx` using
 * `REFERENCE_TILE_PX` as the baseline so Base (128px) and HiRes (512px)
 * tiles align 1:1 with zero size pop on promotion.
 */
function computeProportionalGlyphSize(
  tilePx: number,
  displayText: string,
): number {
  const refSize = computeCellGlyphSize(REFERENCE_TILE_PX, displayText);
  return refSize * (tilePx / REFERENCE_TILE_PX);
}

/**
 * Extracts the alpha channel from an ImageData RGBA buffer into a single-channel
 * R8 `Uint8Array`. Uses a 32-bit view on little-endian hosts for 512x512 tiles.
 */
function extractAlphaChannel(rgba: Uint8ClampedArray, dst: Uint8Array): void {
  const len = dst.length;
  if (IS_LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, len);
    for (let i = 0; i < len; i++) {
      dst[i] = u32[i] >>> 24;
    }
    return;
  }
  for (let i = 0; i < len; i++) {
    dst[i] = rgba[i * 4 + 3];
  }
}

/**
 * Reusable offscreen Canvas 2D rasterizer that produces single-channel R8
 * alpha masks for glyph and cluster-badge atlas tiles.
 */
export class TileRasterizer {
  readonly tilePx: number;
  readonly alphaBuf: Uint8Array;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(tilePx: number) {
    this.tilePx = tilePx;
    this.alphaBuf = new Uint8Array(tilePx * tilePx);

    const canvas = document.createElement('canvas');
    canvas.width = tilePx;
    canvas.height = tilePx;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error(`Failed to create ${tilePx}px offscreen 2D context`);
    }
    this.ctx = ctx;
  }

  rasterizeGlyph(
    font: FontVariant,
    effectiveWeight: number,
    displayText: string,
    ready: boolean,
  ): Uint8Array {
    const ctx = this.ctx;
    const tilePx = this.tilePx;

    ctx.clearRect(0, 0, tilePx, tilePx);
    ctx.globalAlpha = ready ? 1.0 : 0.16;
    ctx.fillStyle = '#000000';

    // Scale down fontSize if extreme ascenders/descenders or wide swashes would clip tile bounds.
    // Keep floating-point precision so Base and HiRes tiles stay proportionally identical.
    let fittedFontSize = computeProportionalGlyphSize(tilePx, displayText);
    ctx.font = buildCanvasFontShorthand(font, fittedFontSize, effectiveWeight);
    const probe = ctx.measureText(displayText);
    const inkH = probe.actualBoundingBoxAscent + probe.actualBoundingBoxDescent;
    const inkW = probe.actualBoundingBoxLeft + probe.actualBoundingBoxRight;
    const maxInkH = tilePx * 0.84;
    const maxInkW = tilePx * 0.86;
    if (
      (Number.isFinite(inkH) && inkH > maxInkH) ||
      (displayText.length <= 2 && Number.isFinite(inkW) && inkW > maxInkW)
    ) {
      const scaleH = inkH > maxInkH ? maxInkH / inkH : 1;
      const scaleW =
        displayText.length <= 2 && inkW > maxInkW ? maxInkW / inkW : 1;
      fittedFontSize = Math.max(8, fittedFontSize * Math.min(scaleH, scaleW));
      ctx.font = buildCanvasFontShorthand(
        font,
        fittedFontSize,
        effectiveWeight,
      );
    }

    const center = tilePx * 0.5;
    drawCenteredCanvasText(
      ctx,
      displayText,
      center,
      center,
      displayText.length > 2 ? tilePx * 0.88 : undefined,
    );
    ctx.globalAlpha = 1.0;

    const rgba = ctx.getImageData(0, 0, tilePx, tilePx).data;
    extractAlphaChannel(rgba, this.alphaBuf);
    return this.alphaBuf;
  }

  rasterizeBadge(abbrev: string): Uint8Array {
    const ctx = this.ctx;
    const tilePx = this.tilePx;

    ctx.clearRect(0, 0, tilePx, tilePx);
    if (abbrev) {
      ctx.fillStyle = '#000000';
      ctx.font = `700 ${Math.round(tilePx * 0.59375)}px 'Libertinus Sans', Georgia, ui-serif, serif`;
      ctx.letterSpacing = '-0.06em';
      drawCenteredCanvasText(ctx, abbrev, tilePx * 0.5, tilePx * 0.5);
      ctx.letterSpacing = '0px';
    }

    const rgba = ctx.getImageData(0, 0, tilePx, tilePx).data;
    extractAlphaChannel(rgba, this.alphaBuf);
    return this.alphaBuf;
  }
}
