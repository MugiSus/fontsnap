import type { FontVariant } from '../types/font.ts';

/**
 * Each requirement group is an OR-set of Google Fonts subset names; a font must
 * satisfy EVERY requirement group to render the input preview string.
 */
export interface ScriptFilter {
  /** Stable cache key for memoizing ShuffleSnap recomputations */
  key: string;
  /** True when only basic ASCII / punctuation is present (no subset filtering needed) */
  isDefault: boolean;
  /** List of OR-groups of required Google Fonts subsets */
  requiredGroups: readonly (readonly string[])[];
}

const DEFAULT_FILTER: ScriptFilter = {
  key: 'default',
  isDefault: true,
  requiredGroups: [],
};

const CJK_ANY_SUBSETS = [
  'japanese',
  'chinese-simplified',
  'chinese-traditional',
  'chinese-hongkong',
] as const;

/**
 * Analyzes Unicode code points in `previewText` and determines which Google Fonts
 * `subsets` are required to render the string.
 */
export function analyzePreviewScripts(previewText: string): ScriptFilter {
  const trimmed = previewText.trim();
  if (trimmed.length === 0) return DEFAULT_FILTER;

  let hasHiraganaOrKatakana = false;
  let hasCjkIdeograph = false;
  let hasKorean = false;
  let hasCyrillic = false;
  let hasGreek = false;
  let hasArabic = false;
  let hasHebrew = false;
  let hasThai = false;
  let hasDevanagari = false;
  let hasVietnamese = false;
  let hasLatinExt = false;

  for (const ch of trimmed) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp <= 0x7f) continue;

    if (
      (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
      (cp >= 0x31f0 && cp <= 0x31ff) || // Katakana Phonetic Extensions
      (cp >= 0xff65 && cp <= 0xff9f) // Halfwidth Katakana
    ) {
      hasHiraganaOrKatakana = true;
    } else if (
      (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
      (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
      (cp >= 0x3000 && cp <= 0x303f) // CJK Symbols & Punctuation
    ) {
      hasCjkIdeograph = true;
    } else if (
      (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
      (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
      (cp >= 0x3130 && cp <= 0x318f) // Hangul Compatibility Jamo
    ) {
      hasKorean = true;
    } else if (cp >= 0x0400 && cp <= 0x052f) {
      hasCyrillic = true;
    } else if (
      (cp >= 0x0370 && cp <= 0x03ff) ||
      (cp >= 0x1f00 && cp <= 0x1fff)
    ) {
      hasGreek = true;
    } else if (cp >= 0x0600 && cp <= 0x06ff) {
      hasArabic = true;
    } else if (cp >= 0x0590 && cp <= 0x05ff) {
      hasHebrew = true;
    } else if (cp >= 0x0e00 && cp <= 0x0e7f) {
      hasThai = true;
    } else if (cp >= 0x0900 && cp <= 0x097f) {
      hasDevanagari = true;
    } else if (cp >= 0x1ea0 && cp <= 0x1ef9) {
      hasVietnamese = true;
    } else if (cp >= 0x00c0 && cp <= 0x024f) {
      hasLatinExt = true;
    }
  }

  const groups: (readonly string[])[] = [];
  if (hasHiraganaOrKatakana) {
    groups.push(['japanese']);
  } else if (hasCjkIdeograph) {
    groups.push(CJK_ANY_SUBSETS);
  }
  if (hasKorean) groups.push(['korean']);
  if (hasCyrillic) groups.push(['cyrillic']);
  if (hasGreek) groups.push(['greek']);
  if (hasArabic) groups.push(['arabic']);
  if (hasHebrew) groups.push(['hebrew']);
  if (hasThai) groups.push(['thai']);
  if (hasDevanagari) groups.push(['devanagari']);
  if (hasVietnamese) groups.push(['vietnamese']);
  if (hasLatinExt) groups.push(['latin-ext']);

  if (groups.length === 0) return DEFAULT_FILTER;

  const key = groups.map((g) => g.join('|')).join('+');
  return {
    key,
    isDefault: false,
    requiredGroups: groups,
  };
}

export function fontSupportsScriptFilter(
  font: FontVariant,
  filter: ScriptFilter,
): boolean {
  if (filter.isDefault) return true;
  const subsets = font.subsets;
  if (!subsets || subsets.length === 0) return false;

  for (let i = 0; i < filter.requiredGroups.length; i++) {
    const group = filter.requiredGroups[i];
    let matched = false;
    for (let j = 0; j < group.length; j++) {
      if (subsets.includes(group[j])) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}
