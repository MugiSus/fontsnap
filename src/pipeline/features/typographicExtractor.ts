import type { FeatureExtractor } from '../interfaces.ts';
import type { FontStyle } from '../../types/font.ts';

export interface FontFeatureInput {
  family: string;
  weight: number;
  style: FontStyle;
  category: string;
  stroke?: string;
  classifications?: string[];
  widthMin?: number;
  widthMax?: number;
  isVariable?: boolean;
}

const CATEGORIES = [
  'sans-serif',
  'serif',
  'display',
  'handwriting',
  'monospace',
] as const;
const STROKES = ['Sans Serif', 'Serif', 'Slab Serif', ''] as const;

/**
 * Modular typographic feature extractor.
 * Encodes structural typographic attributes (category, stroke, weight, slant,
 * variable width/optical cues, classification tags) into a fixed-length vector.
 * Can be swapped with FontCLIP / RepViT / HOG glyph feature extractors without
 * changing downstream projection or ShuffleSnap layout modules.
 */
export class TypographicFeatureExtractor implements FeatureExtractor<FontFeatureInput> {
  readonly name = 'typographic-v1';

  extract(items: readonly FontFeatureInput[]): number[][] {
    return items.map((item) => {
      const vec: number[] = [];

      // 1. Category one-hot (weighted strongly so visual families cluster)
      const cat = item.category.toLowerCase();
      for (const c of CATEGORIES) {
        vec.push(cat === c ? 2.2 : 0);
      }

      // 2. Stroke type
      const stroke = item.stroke ?? '';
      for (const s of STROKES) {
        vec.push(stroke === s ? 1.4 : 0);
      }

      // 3. Weight (normalized 100..900 -> -1..1, emphasized)
      const normWeight = (item.weight - 400) / 400;
      vec.push(normWeight * 2.4);

      // 4. Italic / Slant
      vec.push(item.style === 'italic' ? 1.6 : -0.4);

      // 5. Classifications (Display, Monospace, Handwriting, Symbols, etc.)
      const cls = new Set(
        (item.classifications ?? []).map((c) => c.toLowerCase()),
      );
      vec.push(cls.has('display') ? 1.2 : 0);
      vec.push(cls.has('monospace') ? 1.5 : 0);
      vec.push(cls.has('handwriting') ? 1.4 : 0);

      // 6. Width & variable font cues
      const isCondensed = /condensed|narrow|compressed/i.test(item.family);
      const isExpanded = /expanded|extended|wide/i.test(item.family);
      const isRounded = /round|rubik|nunito|quicksand|comfortaa|varela/i.test(
        item.family,
      );
      const isGeometric =
        /geometric|futura|jost|poppins|montserrat|spartan|dm sans|space/i.test(
          item.family,
        );
      const isGrotesque =
        /grotesk|grotesque|inter|roboto|helvetica|archivo|work sans|plus jakarta/i.test(
          item.family,
        );
      const isSlab = /slab|arvo|zilla|rokkitt|bitter|alfa|crete/i.test(
        item.family,
      );
      const isScript =
        /script|pacifico|lobster|dancing|satisfy|great vibes|sacramento|caveat/i.test(
          item.family,
        );

      vec.push(isCondensed ? 1.1 : 0);
      vec.push(isExpanded ? 1.1 : 0);
      vec.push(isRounded ? 0.9 : 0);
      vec.push(isGeometric ? 0.9 : 0);
      vec.push(isGrotesque ? 0.8 : 0);
      vec.push(isSlab ? 1.3 : 0);
      vec.push(isScript ? 1.2 : 0);
      vec.push(item.isVariable ? 0.25 : 0);

      return vec;
    });
  }
}
