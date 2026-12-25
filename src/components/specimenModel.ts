import type { FontVariant, SpecimenMetadataOptions } from '../types/font.ts';
import { formatWeightStyle } from '../types/font.ts';

export type SpecimenVariant = 'detail' | 'history' | 'cell';

export interface SpecimenColors {
  background: string;
  foreground: string;
  secondary: string;
}

export interface SpecimenModel {
  font: FontVariant;
  effectiveWeight: number;
  effectiveWeightLabel: string;
  displayText: string;
  cssFontFamily: string;
  selected: boolean;
  colors: SpecimenColors;
  metadata: Required<SpecimenMetadataOptions>;
}

export const SPECIMEN_CHARSET = {
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  digits: '0123456789 !?&@#$%',
} as const;

export const DEFAULT_SPECIMEN_TEXT = 'Aa';

/**
 * Derives a 2-letter badge abbreviation from a cluster label
 * (e.g. "Wide Sans-ish" -> "Ws", "Gentle Serif-ish" -> "Gs", "Serif-ish" -> "Se").
 */
export function getClusterAbbrev(label?: string): string {
  if (!label) return '';
  const cleaned = label.replace(/-ish$/i, '').trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0].toUpperCase()}${words[1][0].toLowerCase()}`;
  }
  if (words.length === 1 && words[0].length >= 2) {
    return `${words[0][0].toUpperCase()}${words[0][1].toLowerCase()}`;
  }
  return words[0]?.[0]?.toUpperCase() ?? '';
}

/**
 * Derives a 2-character periodic-table-style symbol from a font family name
 * (e.g. "Inter" -> "In", "Libre Baskerville" -> "Li", "K2D" -> "K2").
 */
export function getFontElementSymbol(family: string): string {
  const compact = family.replace(/\s+/g, '');
  const chars = Array.from(compact);
  if (chars.length === 0) return DEFAULT_SPECIMEN_TEXT;
  if (chars.length === 1) return chars[0].toUpperCase();
  return `${chars[0].toUpperCase()}${chars[1].toLowerCase()}`;
}

export function resolveDisplayText(
  previewText: string,
  font?: FontVariant,
): string {
  const trimmed = previewText.trim();
  if (trimmed.length > 0) return trimmed;
  return font ? getFontElementSymbol(font.family) : DEFAULT_SPECIMEN_TEXT;
}

export function buildCssFontFamily(font: FontVariant): string {
  const generic =
    font.category === 'sans serif' || font.category === 'sans-serif'
      ? 'sans-serif'
      : font.category === 'serif' || font.category === 'monospace'
        ? font.category
        : 'sans-serif';
  return `"${font.family}", ${generic}`;
}

export function buildCanvasFontShorthand(
  font: FontVariant,
  sizePx: number,
  weightOverride?: number,
): string {
  const w = weightOverride ?? font.weight;
  return `${font.style} ${w} ${sizePx}px ${buildCssFontFamily(font)}`;
}

export function computeCellGlyphSize(
  cellPx: number,
  displayText: string,
): number {
  const len = displayText.length;
  const factor = len <= 2 ? 0.42 : Math.max(0.15, 0.72 / Math.sqrt(len));
  return Math.max(10, Math.floor(cellPx * factor));
}

/**
 * Draws text centered horizontally and vertically using actual glyph ink bounds
 * (`actualBoundingBoxAscent`/`Descent`) rather than `textBaseline = 'middle'`.
 * This eliminates the 2-7px vertical jump that occurs in Chromium when a Google
 * Font upgrades from a `&text=` subset (whose `unicode-range` omits U+0020) to
 * the full font stylesheet.
 */
export function drawCenteredCanvasText(
  ctx: CanvasRenderingContext2D,
  displayText: string,
  cx: number,
  cy: number,
  maxWidth?: number,
): void {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const metrics = ctx.measureText(displayText);
  const ascent = metrics.actualBoundingBoxAscent;
  const descent = metrics.actualBoundingBoxDescent;

  let drawX = cx;
  if (
    maxWidth === undefined &&
    Number.isFinite(metrics.actualBoundingBoxLeft) &&
    Number.isFinite(metrics.actualBoundingBoxRight) &&
    metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight > 0
  ) {
    drawX =
      cx + (metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2;
  }

  let drawY = cy;
  if (
    Number.isFinite(ascent) &&
    Number.isFinite(descent) &&
    ascent + descent > 0
  ) {
    drawY = cy + (ascent - descent) / 2;
  } else {
    ctx.textBaseline = 'middle';
  }

  if (maxWidth !== undefined) {
    ctx.fillText(displayText, drawX, drawY, maxWidth);
  } else {
    ctx.fillText(displayText, drawX, drawY);
  }
}

export function createSpecimenModel(
  font: FontVariant,
  previewText: string,
  selected: boolean,
  metadata?: SpecimenMetadataOptions,
  weightOverride?: number,
): SpecimenModel {
  const effectiveWeight = weightOverride ?? font.weight;

  return {
    font,
    effectiveWeight,
    effectiveWeightLabel: formatWeightStyle(effectiveWeight, font.style),
    displayText: resolveDisplayText(previewText, font),
    cssFontFamily: buildCssFontFamily(font),
    selected,
    colors: selected
      ? { background: '#000000', foreground: '#FFFFFF', secondary: '#CCCCCC' }
      : { background: '#FFFFFF', foreground: '#000000', secondary: '#666666' },
    metadata: {
      showLabel: metadata?.showLabel ?? true,
      showFamily: metadata?.showFamily ?? true,
      showWeightStyle: metadata?.showWeightStyle ?? true,
      showCharset: metadata?.showCharset ?? true,
      showCategory: metadata?.showCategory ?? false,
      showClusterSwatch: metadata?.showClusterSwatch ?? true,
    },
  };
}
