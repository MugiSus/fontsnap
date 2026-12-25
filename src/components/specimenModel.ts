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

export function resolveDisplayText(previewText: string): string {
  const trimmed = previewText.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_SPECIMEN_TEXT;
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
    displayText: resolveDisplayText(previewText),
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
