import type { FontVariant } from '../types/font.ts';
import { getFontFaceKey } from '../types/font.ts';

type FontLoadedListener = (fontId: string, weight: number) => void;

interface QueuedFace {
  font: FontVariant;
  weight: number;
  faceKey: string;
}

/**
 * Lazy Google Fonts CSS2 loader supporting per-weight dynamic loading.
 * - Never loads all fonts at startup.
 * - Tracks stylesheet attachment & loaded characters per (family, weight, style).
 * - Batches visible font requests into compact CSS2 stylesheet requests.
 */
class GoogleFontLoader {
  private stylesheetAttached = new Set<string>();
  private loadingStylesheet = new Set<string>();
  private queued = new Map<string, QueuedFace>();
  private loadedCharsByFace = new Map<string, Set<string>>();
  private listeners = new Set<FontLoadedListener>();
  private flushTimer: number | null = null;
  private activeSampleText = 'Aa';

  subscribe(listener: FontLoadedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setSampleText(text: string): void {
    this.activeSampleText = text.trim() || 'Aa';
  }

  isReady(font: FontVariant, sampleText?: string, weight?: number): boolean {
    const w = weight ?? font.weight;
    const faceKey = getFontFaceKey(font, w);
    if (!this.stylesheetAttached.has(faceKey)) return false;
    const loadedChars = this.loadedCharsByFace.get(faceKey);
    if (!loadedChars) return false;
    const text = (sampleText ?? this.activeSampleText).trim() || 'Aa';
    for (const ch of text) {
      if (ch.trim() && !loadedChars.has(ch)) return false;
    }
    return true;
  }

  request(font: FontVariant, sampleText?: string, weight?: number): void {
    const w = weight ?? font.weight;
    const faceKey = getFontFaceKey(font, w);
    const text = (sampleText ?? this.activeSampleText).trim() || 'Aa';

    if (this.stylesheetAttached.has(faceKey)) {
      if (!this.isReady(font, text, w)) {
        this.loadGlyphSubset(font, w, faceKey, text);
      }
      return;
    }
    if (this.loadingStylesheet.has(faceKey) || this.queued.has(faceKey)) {
      return;
    }
    this.queued.set(faceKey, { font, weight: w, faceKey });
    this.scheduleFlush();
  }

  requestMany(
    entries: readonly { font: FontVariant; weight: number }[],
    sampleText?: string,
  ): void {
    const text = (sampleText ?? this.activeSampleText).trim() || 'Aa';
    let addedToQueue = false;

    for (const { font, weight } of entries) {
      const faceKey = getFontFaceKey(font, weight);
      if (this.stylesheetAttached.has(faceKey)) {
        if (!this.isReady(font, text, weight)) {
          this.loadGlyphSubset(font, weight, faceKey, text);
        }
        continue;
      }
      if (!this.loadingStylesheet.has(faceKey) && !this.queued.has(faceKey)) {
        this.queued.set(faceKey, { font, weight, faceKey });
        addedToQueue = true;
      }
    }

    if (addedToQueue) {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer === null) {
      this.flushTimer = window.setTimeout(() => this.flush(), 50);
    }
  }

  private flush(): void {
    this.flushTimer = null;
    if (this.queued.size === 0) return;

    const batch: QueuedFace[] = [];
    for (const [key, item] of this.queued) {
      batch.push(item);
      this.queued.delete(key);
      this.loadingStylesheet.add(key);
      if (batch.length >= 16) break;
    }

    if (this.queued.size > 0) {
      this.flushTimer = window.setTimeout(() => this.flush(), 70);
    }

    this.loadStylesheetBatch(batch);
  }

  private loadStylesheetBatch(batch: QueuedFace[]): void {
    const byFamily = new Map<string, Set<string>>();
    for (const item of batch) {
      let specs = byFamily.get(item.font.family);
      if (!specs) {
        specs = new Set();
        byFamily.set(item.font.family, specs);
      }
      specs.add(`${item.font.style === 'italic' ? 1 : 0},${item.weight}`);
    }

    const params: string[] = [];
    for (const [family, specs] of byFamily) {
      const encodedFamily = encodeURIComponent(family).replace(/%20/g, '+');
      const sorted = Array.from(specs).sort();
      params.push(`family=${encodedFamily}:ital,wght@${sorted.join(';')}`);
    }

    const href = `https://fonts.googleapis.com/css2?${params.join('&')}&display=swap`;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;

    link.onload = () => {
      for (const item of batch) {
        this.loadingStylesheet.delete(item.faceKey);
        this.stylesheetAttached.add(item.faceKey);
        this.loadGlyphSubset(
          item.font,
          item.weight,
          item.faceKey,
          this.activeSampleText,
        );
      }
    };

    link.onerror = () => {
      for (const item of batch) {
        this.loadingStylesheet.delete(item.faceKey);
      }
    };

    document.head.appendChild(link);
  }

  private loadGlyphSubset(
    font: FontVariant,
    weight: number,
    faceKey: string,
    text: string,
  ): void {
    const fontSpec = `${font.style} ${weight} 24px "${font.family}"`;
    document.fonts
      .load(fontSpec, text)
      .then(() => {
        let chars = this.loadedCharsByFace.get(faceKey);
        if (!chars) {
          chars = new Set<string>();
          this.loadedCharsByFace.set(faceKey, chars);
        }
        for (const ch of text) {
          if (ch.trim()) chars.add(ch);
        }
        for (const listener of this.listeners) {
          listener(font.id, weight);
        }
      })
      .catch(() => {
        // Fallback font remains visible
      });
  }
}

export const fontLoader = new GoogleFontLoader();
