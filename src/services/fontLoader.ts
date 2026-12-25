import type { FontVariant } from '../types/font.ts';
import { getFontFaceKey } from '../types/font.ts';

type FontLoadedListener = (fontId: string, weight: number) => void;
type FontSettledListener = (
  fontId: string,
  weight: number,
  ok: boolean,
) => void;

interface QueuedFace {
  font: FontVariant;
  weight: number;
  faceKey: string;
  subsetKey: string;
  sampleText: string;
  full: boolean;
}

function uniqueChars(text: string): string {
  const set = new Set<string>();
  for (const ch of text) {
    if (ch.trim()) set.add(ch);
  }
  return Array.from(set).sort().join('');
}

/**
 * High-speed lazy Google Fonts CSS2 loader:
 * - Uses tiny `&text=` subset requests for map cells (1-3 KB per font even for CJK!)
 * - Requests full font stylesheet for the active Specimen detail view
 * - Preserves caller priority order (center-outward from viewport)
 * - Fires up to 4 parallel stylesheet batches immediately without artificial timer stalls
 */
class GoogleFontLoader {
  private fullAttached = new Set<string>();
  private loadingKeys = new Set<string>();
  private loadedCharsByFace = new Map<string, Set<string>>();
  private queued = new Map<string, QueuedFace>();
  private listeners = new Set<FontLoadedListener>();
  private settledListeners = new Set<FontSettledListener>();
  private flushScheduled = false;

  subscribe(listener: FontLoadedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private subscribeSettled(listener: FontSettledListener): () => void {
    this.settledListeners.add(listener);
    return () => {
      this.settledListeners.delete(listener);
    };
  }

  /**
   * Ensures all requested faces are loaded (or settled) for `sampleText`,
   * resolving early if aborted or after `idleTimeoutMs` without progress /
   * `maxTimeoutMs` total so a single slow CDN face never stalls layout.
   */
  ensureManyLoaded(
    entries: readonly { font: FontVariant; weight: number }[],
    sampleText: string,
    signal?: AbortSignal,
    idleTimeoutMs = 1500,
    maxTimeoutMs = 9000,
  ): Promise<void> {
    const text = sampleText.trim() || 'Aa';
    const remaining = new Set<string>();
    const pendingEntries: { font: FontVariant; weight: number }[] = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!this.isReady(entry.font, text, entry.weight)) {
        const key = `${entry.font.id}|${entry.weight}`;
        if (!remaining.has(key)) {
          remaining.add(key);
          pendingEntries.push(entry);
        }
      }
    }

    if (remaining.size === 0 || signal?.aborted) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let finished = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let maxTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (idleTimer !== null) clearTimeout(idleTimer);
        if (maxTimer !== null) clearTimeout(maxTimer);
        unsub();
        signal?.removeEventListener('abort', finish);
        resolve();
      };

      const resetIdle = () => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(finish, idleTimeoutMs);
      };

      const unsub = this.subscribeSettled((fontId, weight) => {
        const key = `${fontId}|${weight}`;
        if (!remaining.has(key)) return;
        remaining.delete(key);
        if (remaining.size === 0) {
          finish();
        } else {
          resetIdle();
        }
      });

      signal?.addEventListener('abort', finish, { once: true });
      maxTimer = setTimeout(finish, maxTimeoutMs);
      resetIdle();
      this.requestMany(pendingEntries, text);
    });
  }

  setSampleText(_text: string): void {
    // Sample text is passed explicitly per request
  }

  isReady(font: FontVariant, sampleText?: string, weight?: number): boolean {
    const w = weight ?? font.weight;
    const faceKey = getFontFaceKey(font, w);
    const loadedChars = this.loadedCharsByFace.get(faceKey);
    if (!loadedChars) return false;
    const text = (sampleText ?? 'Aa').trim() || 'Aa';
    for (const ch of text) {
      if (ch.trim() && !loadedChars.has(ch)) return false;
    }
    return true;
  }

  /**
   * Requests a font face. Pass `full = true` for the detail Specimen (loads full
   * unicode-range stylesheet) or `full = false` for compact `&text=` map subsetting.
   */
  request(
    font: FontVariant,
    sampleText?: string,
    weight?: number,
    full = true,
  ): void {
    const w = weight ?? font.weight;
    const text = (sampleText ?? 'Aa').trim() || 'Aa';
    if (this.isReady(font, text, w)) return;
    this.enqueue(font, w, text, full);
    this.scheduleFlush();
  }

  /**
   * Requests multiple faces in caller priority order (e.g., center-outward).
   * Uses compact `&text=` subsetting so even CJK fonts load in milliseconds.
   */
  requestMany(
    entries: readonly {
      font: FontVariant;
      weight: number;
      sampleText?: string;
    }[],
    defaultSampleText?: string,
  ): void {
    const fallbackText = (defaultSampleText ?? 'Aa').trim() || 'Aa';
    let added = false;
    for (let i = 0; i < entries.length; i++) {
      const { font, weight, sampleText } = entries[i];
      const text = (sampleText ?? fallbackText).trim() || fallbackText;
      if (this.isReady(font, text, weight)) continue;
      if (this.enqueue(font, weight, text, false)) {
        added = true;
      }
    }
    if (added) {
      this.scheduleFlush();
    }
  }

  private enqueue(
    font: FontVariant,
    weight: number,
    sampleText: string,
    full: boolean,
  ): boolean {
    const faceKey = getFontFaceKey(font, weight);
    const chars = uniqueChars(sampleText);
    const useFull = full || this.fullAttached.has(faceKey);
    const subsetKey = useFull ? `${faceKey}#full` : `${faceKey}#${chars}`;

    if (this.loadingKeys.has(subsetKey) || this.queued.has(subsetKey)) {
      return false;
    }

    // If full stylesheet is already attached, load only the newly requested chars directly
    if (this.fullAttached.has(faceKey)) {
      this.loadingKeys.add(subsetKey);
      this.loadGlyphFaces(font, weight, faceKey, subsetKey, sampleText);
      return false;
    }

    this.queued.set(subsetKey, {
      font,
      weight,
      faceKey,
      subsetKey,
      sampleText,
      full: useFull,
    });
    return true;
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    if (this.queued.size === 0) return;

    const fullItems: QueuedFace[] = [];
    const subsetItems: QueuedFace[] = [];
    for (const [key, item] of this.queued) {
      this.queued.delete(key);
      this.loadingKeys.add(key);
      if (item.full) {
        fullItems.push(item);
      } else {
        subsetItems.push(item);
      }
    }

    // Pack stylesheet requests up to ~1600 URL chars (~40-50 families per CSS2 request).
    // For subset batches, take the union of unique chars across the batch so even
    // per-font periodic-table symbols ("In", "Ro", "Li", ...) load in 1-2 requests.
    const MAX_URL_LENGTH = 1600;
    const BASE_URL_OVERHEAD = 64;

    if (fullItems.length > 0) {
      let currentBatch: QueuedFace[] = [];
      let currentLen = BASE_URL_OVERHEAD;
      for (let i = 0; i < fullItems.length; i++) {
        const item = fullItems[i];
        const estParamLen = encodeURIComponent(item.font.family).length + 24;
        if (
          currentBatch.length > 0 &&
          currentLen + estParamLen > MAX_URL_LENGTH
        ) {
          this.loadStylesheetBatch(currentBatch, null);
          currentBatch = [];
          currentLen = BASE_URL_OVERHEAD;
        }
        currentBatch.push(item);
        currentLen += estParamLen;
      }
      if (currentBatch.length > 0) {
        this.loadStylesheetBatch(currentBatch, null);
      }
    }

    if (subsetItems.length > 0) {
      let currentBatch: QueuedFace[] = [];
      let currentChars = new Set<string>();
      let currentFamilyLen = BASE_URL_OVERHEAD;

      const emitSubsetBatch = () => {
        if (currentBatch.length === 0) return;
        const charsStr = Array.from(currentChars).sort().join('');
        this.loadStylesheetBatch(currentBatch, charsStr);
        currentBatch = [];
        currentChars = new Set<string>();
        currentFamilyLen = BASE_URL_OVERHEAD;
      };

      for (let i = 0; i < subsetItems.length; i++) {
        const item = subsetItems[i];
        const estParamLen = encodeURIComponent(item.font.family).length + 24;
        const nextChars = new Set(currentChars);
        for (const ch of item.sampleText) {
          if (ch.trim()) nextChars.add(ch);
        }
        const textParamLen =
          encodeURIComponent(` ${Array.from(nextChars).join('')}`).length + 6;

        if (
          currentBatch.length > 0 &&
          currentFamilyLen + estParamLen + textParamLen > MAX_URL_LENGTH
        ) {
          emitSubsetBatch();
        }
        currentBatch.push(item);
        currentFamilyLen += estParamLen;
        for (const ch of item.sampleText) {
          if (ch.trim()) currentChars.add(ch);
        }
      }
      emitSubsetBatch();
    }
  }

  private loadStylesheetBatch(
    batch: QueuedFace[],
    subsetChars: string | null,
  ): void {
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

    // Always include U+0020 (space) in `&text=` subsets so Chromium/Blink resolves
    // primary font line-box metrics from the subset font instead of falling back to
    // system `sans-serif` metrics (which caused a vertical shift when upgrading to full).
    const textParam =
      subsetChars && subsetChars.length > 0
        ? `&text=${encodeURIComponent(` ${subsetChars}`)}`
        : '';
    const href = `https://fonts.googleapis.com/css2?${params.join('&')}${textParam}&display=swap`;

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;

    link.onload = () => {
      for (const item of batch) {
        if (item.full) {
          this.fullAttached.add(item.faceKey);
        }
        this.loadGlyphFaces(
          item.font,
          item.weight,
          item.faceKey,
          item.subsetKey,
          item.sampleText,
        );
      }
    };

    link.onerror = () => {
      for (const item of batch) {
        this.loadingKeys.delete(item.subsetKey);
        for (const listener of this.settledListeners) {
          listener(item.font.id, item.weight, false);
        }
      }
    };

    document.head.appendChild(link);
  }

  private loadGlyphFaces(
    font: FontVariant,
    weight: number,
    faceKey: string,
    subsetKey: string,
    text: string,
  ): void {
    const fontSpec = `${font.style} ${weight} 24px "${font.family}"`;
    document.fonts
      .load(fontSpec, text)
      .then(() => {
        this.loadingKeys.delete(subsetKey);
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
        for (const listener of this.settledListeners) {
          listener(font.id, weight, true);
        }
      })
      .catch(() => {
        this.loadingKeys.delete(subsetKey);
        for (const listener of this.settledListeners) {
          listener(font.id, weight, false);
        }
      });
  }
}

export const fontLoader = new GoogleFontLoader();
