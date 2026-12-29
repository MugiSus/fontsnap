import type { FontVariant } from '../types/font.ts';
import { getFontFaceKey } from '../types/font.ts';
import { invalidateFallbackCache } from './fontFallbackDetector.ts';

const MAX_CONCURRENT_SUBSET_BATCHES = 3;
const MAX_FAMILIES_PER_SUBSET_BATCH = 20;
const FAILED_RETRY_COOLDOWN_MS = 4000;
const STYLESHEET_TIMEOUT_MS = 8000;
const FONT_LOAD_TIMEOUT_MS = 8000;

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
  private failedUntil = new Map<string, number>();
  private loadedCharsByFace = new Map<string, Set<string>>();
  private loadedFacesByKey = new Map<string, Set<FontFace>>();
  private fallbackCharsByFace = new Map<string, Set<string>>();
  private queuedFull = new Map<string, QueuedFace>();
  private queuedSubsets = new Map<string, QueuedFace>();
  private activeSubsetBatches = 0;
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

  /**
   * O(1) check that at least one confirmed FontFace for `(font, weight)` is still
   * in `'loaded'` state (detects iOS/iPadOS WebKit memory eviction without scanning
   * all thousands of entries in `document.fonts`).
   */
  hasLoadedFace(font: FontVariant, weight?: number): boolean {
    const w = weight ?? font.weight;
    const faces = this.loadedFacesByKey.get(getFontFaceKey(font, w));
    if (!faces || faces.size === 0) return false;
    for (const face of faces) {
      if (face.status === 'loaded') return true;
    }
    return false;
  }

  isReady(font: FontVariant, sampleText?: string, weight?: number): boolean {
    const w = weight ?? font.weight;
    const faceKey = getFontFaceKey(font, w);
    const loadedChars = this.loadedCharsByFace.get(faceKey);
    const fallbackChars = this.fallbackCharsByFace.get(faceKey);
    const hasLoaded = this.hasLoadedFace(font, w);
    if (!hasLoaded && !fallbackChars) return false;
    const text = (sampleText ?? 'Aa').trim() || 'Aa';
    for (const ch of text) {
      if (!ch.trim()) continue;
      const inLoaded = hasLoaded && (loadedChars?.has(ch) ?? false);
      const inFallback = fallbackChars?.has(ch) ?? false;
      if (!inLoaded && !inFallback) return false;
    }
    return true;
  }

  /**
   * Returns true if `sampleText` contains any character whose subset `.woff2` was
   * rejected by OTS as a 0-contour empty font (i.e. Google Fonts confirmed the
   * font has no glyphs for those characters).
   */
  isKnownFallback(
    font: FontVariant,
    sampleText?: string,
    weight?: number,
  ): boolean {
    const w = weight ?? font.weight;
    const fallbackChars = this.fallbackCharsByFace.get(getFontFaceKey(font, w));
    if (!fallbackChars || fallbackChars.size === 0) return false;
    const text = (sampleText ?? 'Aa').trim() || 'Aa';
    for (const ch of text) {
      if (ch.trim() && fallbackChars.has(ch)) return true;
    }
    return false;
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
   * Requests multiple faces in caller priority order (e.g., fisheye-largest first).
   * Replaces pending (not-yet-dispatched) subset requests with the latest viewport
   * priority list so panning/zooming immediately loads what is currently in view.
   */
  requestMany(
    entries: readonly {
      font: FontVariant;
      weight: number;
      sampleText?: string;
    }[],
    defaultSampleText?: string,
    replaceQueued = false,
  ): void {
    const fallbackText = (defaultSampleText ?? 'Aa').trim() || 'Aa';
    if (replaceQueued) {
      this.queuedSubsets.clear();
    }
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

    if (this.loadingKeys.has(subsetKey)) {
      return false;
    }

    if (!useFull) {
      const retryAt = this.failedUntil.get(subsetKey);
      if (retryAt !== undefined && performance.now() < retryAt) {
        return false;
      }
    }

    // If full stylesheet is already attached, load only the newly requested chars directly
    if (this.fullAttached.has(faceKey)) {
      this.loadingKeys.add(subsetKey);
      this.loadGlyphFaces(font, weight, faceKey, subsetKey, sampleText, 0);
      return false;
    }

    const queue = useFull ? this.queuedFull : this.queuedSubsets;
    if (queue.has(subsetKey)) {
      return false;
    }

    queue.set(subsetKey, {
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
    const MAX_URL_LENGTH = 1400;
    const BASE_URL_OVERHEAD = 64;

    // Priority 1: Full font requests (Specimen / History) always dispatch immediately
    if (this.queuedFull.size > 0) {
      const fullItems: QueuedFace[] = [];
      for (const [key, item] of this.queuedFull) {
        this.queuedFull.delete(key);
        this.loadingKeys.add(key);
        fullItems.push(item);
      }

      let currentBatch: QueuedFace[] = [];
      let currentLen = BASE_URL_OVERHEAD;
      for (let i = 0; i < fullItems.length; i++) {
        const item = fullItems[i];
        const estParamLen = encodeURIComponent(item.font.family).length + 24;
        if (
          currentBatch.length > 0 &&
          currentLen + estParamLen > MAX_URL_LENGTH
        ) {
          this.loadStylesheetBatch(currentBatch, null, false);
          currentBatch = [];
          currentLen = BASE_URL_OVERHEAD;
        }
        currentBatch.push(item);
        currentLen += estParamLen;
      }
      if (currentBatch.length > 0) {
        this.loadStylesheetBatch(currentBatch, null, false);
      }
    }

    // Priority 2: Bounded concurrent subset batches so mobile/iPad WebKit never gets
    // flooded by hundreds of simultaneous .woff2 fetches
    while (
      this.activeSubsetBatches < MAX_CONCURRENT_SUBSET_BATCHES &&
      this.queuedSubsets.size > 0
    ) {
      const currentBatch: QueuedFace[] = [];
      const currentChars = new Set<string>();
      let currentFamilyLen = BASE_URL_OVERHEAD;

      for (const [key, item] of this.queuedSubsets) {
        const estParamLen = encodeURIComponent(item.font.family).length + 24;
        const nextChars = new Set(currentChars);
        for (const ch of item.sampleText) {
          if (ch.trim()) nextChars.add(ch);
        }
        const textParamLen =
          encodeURIComponent(` ${Array.from(nextChars).join('')}`).length + 6;

        if (
          currentBatch.length > 0 &&
          (currentBatch.length >= MAX_FAMILIES_PER_SUBSET_BATCH ||
            currentFamilyLen + estParamLen + textParamLen > MAX_URL_LENGTH)
        ) {
          break;
        }

        this.queuedSubsets.delete(key);
        this.loadingKeys.add(key);
        currentBatch.push(item);
        currentFamilyLen += estParamLen;
        for (const ch of item.sampleText) {
          if (ch.trim()) currentChars.add(ch);
        }
      }

      if (currentBatch.length === 0) break;
      const charsStr = Array.from(currentChars).sort().join('');
      this.activeSubsetBatches++;
      this.loadStylesheetBatch(currentBatch, charsStr, true);
    }
  }

  private loadStylesheetBatch(
    batch: QueuedFace[],
    subsetChars: string | null,
    isSubsetBatch: boolean,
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

    let remaining = batch.length;
    const finishBatchSlot = () => {
      if (isSubsetBatch) {
        this.activeSubsetBatches = Math.max(0, this.activeSubsetBatches - 1);
        if (this.queuedSubsets.size > 0) {
          this.scheduleFlush();
        }
      }
    };
    const makeItemDone = () => {
      let called = false;
      return () => {
        if (called) return;
        called = true;
        remaining--;
        if (remaining === 0) {
          finishBatchSlot();
        }
      };
    };

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;

    let linkSettled = false;
    const failBatch = () => {
      if (linkSettled) return;
      linkSettled = true;
      clearTimeout(linkTimer);
      const retryAt = performance.now() + FAILED_RETRY_COOLDOWN_MS;
      for (const item of batch) {
        this.loadingKeys.delete(item.subsetKey);
        this.failedUntil.set(item.subsetKey, retryAt);
        for (const listener of this.settledListeners) {
          listener(item.font.id, item.weight, false);
        }
      }
      remaining = 0;
      finishBatchSlot();
    };

    const linkTimer = setTimeout(failBatch, STYLESHEET_TIMEOUT_MS);

    link.onload = () => {
      if (linkSettled) return;
      linkSettled = true;
      clearTimeout(linkTimer);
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
          0,
          makeItemDone(),
        );
      }
    };

    link.onerror = failBatch;

    document.head.appendChild(link);
  }

  private loadGlyphFaces(
    font: FontVariant,
    weight: number,
    faceKey: string,
    subsetKey: string,
    text: string,
    attempt: number,
    onDone?: () => void,
  ): void {
    const fontSpec = `${font.style} ${weight} 24px "${font.family}"`;
    // Include U+0020 space so full-stylesheet fonts (whose unicode-range may not
    // cover e.g. CJK preview chars) still match their loaded base face instead of
    // resolving `[]` and misreporting a network failure.
    const loadText = `${text} `;

    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.loadingKeys.delete(subsetKey);
      this.failedUntil.set(
        subsetKey,
        performance.now() + FAILED_RETRY_COOLDOWN_MS,
      );
      for (const listener of this.settledListeners) {
        listener(font.id, weight, false);
      }
      onDone?.();
    };

    const markMissingGlyphFallback = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.loadingKeys.delete(subsetKey);
      this.failedUntil.delete(subsetKey);
      let fbChars = this.fallbackCharsByFace.get(faceKey);
      if (!fbChars) {
        fbChars = new Set<string>();
        this.fallbackCharsByFace.set(faceKey, fbChars);
      }
      for (const ch of text) {
        if (ch.trim()) fbChars.add(ch);
      }
      for (const listener of this.listeners) {
        listener(font.id, weight);
      }
      for (const listener of this.settledListeners) {
        listener(font.id, weight, true);
      }
      onDone?.();
    };

    const timer = setTimeout(fail, FONT_LOAD_TIMEOUT_MS);

    document.fonts
      .load(fontSpec, loadText)
      .then((faces) => {
        if (settled) return;
        const loadedFaces = Array.isArray(faces)
          ? faces.filter((f) => f.status === 'loaded')
          : [];

        // On iOS/iPadOS WebKit, `<link>` onload can fire slightly before `@font-face`
        // rules are committed to `document.fonts`, causing `.load()` to resolve `[]`.
        // Retry once after a short delay instead of falsely marking the font ready.
        if (loadedFaces.length === 0 && attempt === 0) {
          settled = true;
          clearTimeout(timer);
          setTimeout(() => {
            this.loadGlyphFaces(
              font,
              weight,
              faceKey,
              subsetKey,
              text,
              1,
              onDone,
            );
          }, 120);
          return;
        }

        if (loadedFaces.length === 0) {
          fail();
          return;
        }

        settled = true;
        clearTimeout(timer);
        this.loadingKeys.delete(subsetKey);
        this.failedUntil.delete(subsetKey);

        let faceSet = this.loadedFacesByKey.get(faceKey);
        if (!faceSet) {
          faceSet = new Set<FontFace>();
          this.loadedFacesByKey.set(faceKey, faceSet);
        }
        for (let i = 0; i < loadedFaces.length; i++) {
          faceSet.add(loadedFaces[i]);
        }

        // Clear any prior fallback flags for chars that now loaded (e.g. full upgrade)
        const fbChars = this.fallbackCharsByFace.get(faceKey);
        if (fbChars) {
          for (const ch of text) {
            if (ch.trim()) fbChars.delete(ch);
          }
        }

        invalidateFallbackCache(faceKey);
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
        onDone?.();
      })
      .catch(() => {
        if (settled) return;
        // Google Fonts `&text=` returns a 0-contour space-only .woff2 when a font lacks
        // all requested glyphs (e.g. Japanese preview text in a Latin-only font), which
        // browser OTS rejects with `status: 'error'`. If the font already has a confirmed
        // loaded face (or still rejects after retry while online), treat as missing glyph.
        if (this.hasLoadedFace(font, weight)) {
          markMissingGlyphFallback();
          return;
        }
        if (attempt === 0) {
          settled = true;
          clearTimeout(timer);
          setTimeout(() => {
            this.loadGlyphFaces(
              font,
              weight,
              faceKey,
              subsetKey,
              text,
              1,
              onDone,
            );
          }, 200);
          return;
        }
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          markMissingGlyphFallback();
          return;
        }
        fail();
      });
  }
}

export const fontLoader = new GoogleFontLoader();
