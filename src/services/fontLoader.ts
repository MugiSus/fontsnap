import type { FontStyle, FontVariant } from '../types/font.ts';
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

export interface ParsedFontFaceRule {
  family: string;
  src: string;
  style: string;
  weight: string;
  stretch?: string;
  unicodeRange?: string;
  display?: FontDisplay;
  featureSettings?: string;
  ascentOverride?: string;
  descentOverride?: string;
  lineGapOverride?: string;
}

const VALID_FONT_DISPLAYS = new Set<FontDisplay>([
  'auto',
  'block',
  'fallback',
  'optional',
  'swap',
]);

let fontFaceParsesCssFamily: boolean | null = null;

function formatFontFaceFamilyArg(rawFamily: string): string {
  if (fontFaceParsesCssFamily === null) {
    try {
      const probe = new FontFace('1Test', 'url(https://fonts.gstatic.com/)');
      fontFaceParsesCssFamily =
        probe.status === 'error' || !probe.family.includes('1Test');
    } catch {
      fontFaceParsesCssFamily = true;
    }
  }
  return fontFaceParsesCssFamily ? JSON.stringify(rawFamily) : rawFamily;
}

function unquoteCssString(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" || first === '"') && last === first) {
      return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
    }
  }
  return trimmed;
}

function stripCssComments(cssText: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < cssText.length; i++) {
    const ch = cssText[i];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < cssText.length) {
        out += cssText[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function splitCssDeclarations(block: string): string[] {
  const decls: string[] = [];
  let current = '';
  let quote: string | null = null;
  let parenDepth = 0;

  for (let i = 0; i < block.length; i++) {
    const ch = block[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && i + 1 < block.length) {
        current += block[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      current += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      current += ch;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) decls.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) decls.push(tail);
  return decls;
}

export function parseGoogleFontCss(cssText: string): ParsedFontFaceRule[] {
  const cleaned = stripCssComments(cssText);
  const rules: ParsedFontFaceRule[] = [];
  const blockRe = /@font-face\s*\{([^}]*)\}/gi;
  let match: RegExpExecArray | null;

  while ((match = blockRe.exec(cleaned)) !== null) {
    const decls = splitCssDeclarations(match[1]);
    let family = '';
    let src = '';
    let style = 'normal';
    let weight = '400';
    let stretch: string | undefined;
    let unicodeRange: string | undefined;
    let display: FontDisplay | undefined;
    let featureSettings: string | undefined;
    let ascentOverride: string | undefined;
    let descentOverride: string | undefined;
    let lineGapOverride: string | undefined;

    for (let i = 0; i < decls.length; i++) {
      const decl = decls[i];
      const colonIdx = decl.indexOf(':');
      if (colonIdx === -1) continue;
      const prop = decl.slice(0, colonIdx).trim().toLowerCase();
      const val = decl.slice(colonIdx + 1).trim();
      if (!val) continue;

      switch (prop) {
        case 'font-family':
          family = unquoteCssString(val);
          break;
        case 'src':
          src = val;
          break;
        case 'font-style':
          style = val.toLowerCase();
          break;
        case 'font-weight':
          weight = val.toLowerCase();
          break;
        case 'font-stretch':
          stretch = val;
          break;
        case 'unicode-range':
          unicodeRange = val;
          break;
        case 'font-display': {
          const candidate = val.toLowerCase() as FontDisplay;
          if (VALID_FONT_DISPLAYS.has(candidate)) {
            display = candidate;
          }
          break;
        }
        case 'font-feature-settings':
          featureSettings = val;
          break;
        case 'ascent-override':
          ascentOverride = val;
          break;
        case 'descent-override':
          descentOverride = val;
          break;
        case 'line-gap-override':
          lineGapOverride = val;
          break;
        default:
          break;
      }
    }

    if (!family || !src) continue;
    const rule: ParsedFontFaceRule = { family, src, style, weight };
    if (stretch !== undefined) rule.stretch = stretch;
    if (unicodeRange !== undefined) rule.unicodeRange = unicodeRange;
    if (display !== undefined) rule.display = display;
    if (featureSettings !== undefined) rule.featureSettings = featureSettings;
    if (ascentOverride !== undefined) rule.ascentOverride = ascentOverride;
    if (descentOverride !== undefined) rule.descentOverride = descentOverride;
    if (lineGapOverride !== undefined) rule.lineGapOverride = lineGapOverride;
    rules.push(rule);
  }

  return rules;
}

function parseWeightToken(token: string): number {
  if (token === 'normal') return 400;
  if (token === 'bold') return 700;
  return Number(token);
}

function weightMatchesRule(targetWeight: number, ruleWeight: string): boolean {
  const parts = ruleWeight.trim().toLowerCase().split(/\s+/);
  if (parts.length === 1) {
    return parseWeightToken(parts[0]) === targetWeight;
  }
  if (parts.length === 2) {
    const min = parseWeightToken(parts[0]);
    const max = parseWeightToken(parts[1]);
    return (
      Number.isFinite(min) &&
      Number.isFinite(max) &&
      targetWeight >= min &&
      targetWeight <= max
    );
  }
  return false;
}

export function matchesFontFaceRule(
  rule: ParsedFontFaceRule,
  family: string,
  weight: number,
  style: FontStyle,
): boolean {
  if (rule.family.toLowerCase() !== family.toLowerCase()) return false;
  const ruleStyle = rule.style.trim().toLowerCase();
  const styleOk =
    style === 'italic'
      ? ruleStyle === 'italic' || ruleStyle.startsWith('oblique')
      : ruleStyle === 'normal';
  if (!styleOk) return false;
  return weightMatchesRule(weight, rule.weight);
}

function createFontFace(rule: ParsedFontFaceRule): FontFace | null {
  if (typeof FontFace === 'undefined') return null;
  const familyArg = formatFontFaceFamilyArg(rule.family);
  const fullDescriptors: FontFaceDescriptors = {
    style: rule.style,
    weight: rule.weight,
  };
  if (rule.stretch !== undefined) fullDescriptors.stretch = rule.stretch;
  if (rule.unicodeRange !== undefined) {
    fullDescriptors.unicodeRange = rule.unicodeRange;
  }
  if (rule.display !== undefined) fullDescriptors.display = rule.display;
  if (rule.featureSettings !== undefined) {
    fullDescriptors.featureSettings = rule.featureSettings;
  }
  if (rule.ascentOverride !== undefined) {
    fullDescriptors.ascentOverride = rule.ascentOverride;
  }
  if (rule.descentOverride !== undefined) {
    fullDescriptors.descentOverride = rule.descentOverride;
  }
  if (rule.lineGapOverride !== undefined) {
    fullDescriptors.lineGapOverride = rule.lineGapOverride;
  }

  try {
    const face = new FontFace(familyArg, rule.src, fullDescriptors);
    if (face.status !== 'error') return face;
  } catch {
    // Retry below with core descriptors for older engines
  }

  const coreDescriptors: FontFaceDescriptors = {
    style: rule.style,
    weight: rule.weight,
  };
  if (rule.unicodeRange !== undefined) {
    coreDescriptors.unicodeRange = rule.unicodeRange;
  }
  if (rule.display !== undefined) coreDescriptors.display = rule.display;

  try {
    const face = new FontFace(familyArg, rule.src, coreDescriptors);
    return face.status !== 'error' ? face : null;
  } catch {
    return null;
  }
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
 * - Fetches CSS2 rules via `fetch()`, parses `@font-face` blocks, and registers
 *   `FontFace` instances synchronously with `document.fonts.add()` (avoiding
 *   `<link>` stylesheet accumulation and WebKit's delayed CSSOM commit race)
 * - Uses tiny `&text=` subset requests for map cells (1-3 KB per font even for CJK!)
 * - Registers full unicode-range faces for the active Specimen detail view and prunes
 *   superseded subset faces from `document.fonts`
 * - Preserves caller priority order (center-outward from viewport)
 * - Fires up to `MAX_CONCURRENT_SUBSET_BATCHES` parallel subset batches immediately
 */
export class GoogleFontLoader {
  private fullAttached = new Set<string>();
  private loadingKeys = new Set<string>();
  private failedUntil = new Map<string, number>();
  private loadedCharsByFace = new Map<string, Set<string>>();
  private loadedFacesByKey = new Map<string, Set<FontFace>>();
  private subsetFacesByKey = new Map<string, Map<string, FontFace>>();
  private fullFacesByKey = new Map<string, Map<string, FontFace>>();
  private fullRulesByKey = new Map<string, ParsedFontFaceRule[]>();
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
   * unicode-range faces) or `full = false` for compact `&text=` map subsetting.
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

    // If full faces are already registered, load only the newly requested chars directly
    if (this.fullAttached.has(faceKey)) {
      this.loadingKeys.add(subsetKey);
      this.loadFullGlyphFaces(
        font,
        weight,
        faceKey,
        subsetKey,
        sampleText,
        0,
        false,
      );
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

  private registerRules(
    registry: Map<string, Map<string, FontFace>>,
    faceKey: string,
    rules: readonly ParsedFontFaceRule[],
  ): FontFace[] {
    let map = registry.get(faceKey);
    if (!map) {
      map = new Map<string, FontFace>();
      registry.set(faceKey, map);
    }

    const seen = new Set<FontFace>();
    const result: FontFace[] = [];

    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      const existing = map.get(rule.src);
      if (existing) {
        if (existing.status !== 'error') {
          if (!seen.has(existing)) {
            seen.add(existing);
            result.push(existing);
          }
          continue;
        }
        document.fonts.delete(existing);
        map.delete(rule.src);
        this.loadedFacesByKey.get(faceKey)?.delete(existing);
      }

      const face = createFontFace(rule);
      if (!face) continue;
      map.set(rule.src, face);
      document.fonts.add(face);
      seen.add(face);
      result.push(face);
    }

    return result;
  }

  private failItem(item: QueuedFace, onDone?: () => void): void {
    this.loadingKeys.delete(item.subsetKey);
    this.failedUntil.set(
      item.subsetKey,
      performance.now() + FAILED_RETRY_COOLDOWN_MS,
    );
    for (const listener of this.settledListeners) {
      listener(item.font.id, item.weight, false);
    }
    onDone?.();
  }

  private recordLoadedFaces(
    font: FontVariant,
    weight: number,
    faceKey: string,
    subsetKey: string,
    text: string,
    loadedFaces: readonly FontFace[],
    resetLoadedChars: boolean,
  ): void {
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
    let chars = resetLoadedChars
      ? undefined
      : this.loadedCharsByFace.get(faceKey);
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

    const controller = new AbortController();
    let fetchSettled = false;
    const failBatch = () => {
      if (fetchSettled) return;
      fetchSettled = true;
      clearTimeout(fetchTimer);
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

    const fetchTimer = setTimeout(() => {
      controller.abort();
      failBatch();
    }, STYLESHEET_TIMEOUT_MS);

    fetch(href, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return res.text();
      })
      .then((cssText) => {
        if (fetchSettled) return;
        fetchSettled = true;
        clearTimeout(fetchTimer);
        const parsedRules = parseGoogleFontCss(cssText);

        for (const item of batch) {
          const done = makeItemDone();
          const matchingRules = parsedRules.filter((r) =>
            matchesFontFaceRule(
              r,
              item.font.family,
              item.weight,
              item.font.style,
            ),
          );

          if (item.full) {
            if (matchingRules.length === 0) {
              this.failItem(item, done);
              continue;
            }
            const registered = this.registerRules(
              this.fullFacesByKey,
              item.faceKey,
              matchingRules,
            );
            if (registered.length === 0) {
              this.failItem(item, done);
              continue;
            }
            this.fullRulesByKey.set(item.faceKey, matchingRules);
            this.fullAttached.add(item.faceKey);
            this.loadFullGlyphFaces(
              item.font,
              item.weight,
              item.faceKey,
              item.subsetKey,
              item.sampleText,
              0,
              true,
              done,
            );
          } else if (this.fullAttached.has(item.faceKey)) {
            // Full faces arrived while this subset fetch was in-flight; avoid
            // re-registering subset faces and load the chars from the full set.
            this.loadFullGlyphFaces(
              item.font,
              item.weight,
              item.faceKey,
              item.subsetKey,
              item.sampleText,
              0,
              false,
              done,
            );
          } else if (matchingRules.length === 0) {
            this.failItem(item, done);
          } else {
            this.loadSubsetFaces(item, matchingRules, 0, done);
          }
        }
      })
      .catch(failBatch);
  }

  private loadSubsetFaces(
    item: QueuedFace,
    rules: readonly ParsedFontFaceRule[],
    attempt: number,
    onDone?: () => void,
  ): void {
    const { font, weight, faceKey, subsetKey, sampleText: text } = item;

    if (this.fullAttached.has(faceKey)) {
      this.loadFullGlyphFaces(
        font,
        weight,
        faceKey,
        subsetKey,
        text,
        0,
        false,
        onDone,
      );
      return;
    }

    const facesToLoad = this.registerRules(
      this.subsetFacesByKey,
      faceKey,
      rules,
    );
    if (facesToLoad.length === 0) {
      this.failItem(item, onDone);
      return;
    }

    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.failItem(item, onDone);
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

    Promise.allSettled(facesToLoad.map((face) => face.load())).then(
      (results) => {
        if (settled) return;

        // Full upgraded while this subset `.load()` was in flight; clean up
        // the subset faces and avoid re-adding them to `loadedFacesByKey`.
        if (this.fullAttached.has(faceKey)) {
          const subsetMap = this.subsetFacesByKey.get(faceKey);
          const loadedSet = this.loadedFacesByKey.get(faceKey);
          for (let i = 0; i < facesToLoad.length; i++) {
            const sub = facesToLoad[i];
            document.fonts.delete(sub);
            loadedSet?.delete(sub);
            if (subsetMap) {
              for (const [src, entry] of subsetMap) {
                if (entry === sub) subsetMap.delete(src);
              }
            }
          }
          settled = true;
          clearTimeout(timer);
          if (this.isReady(font, text, weight)) {
            this.loadingKeys.delete(subsetKey);
            onDone?.();
          } else {
            this.loadFullGlyphFaces(
              font,
              weight,
              faceKey,
              subsetKey,
              text,
              0,
              false,
              onDone,
            );
          }
          return;
        }

        const loadedFaces: FontFace[] = [];
        const erroredFaces: FontFace[] = [];

        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          const face = facesToLoad[i];
          if (result.status === 'fulfilled' && face.status === 'loaded') {
            loadedFaces.push(face);
          } else {
            erroredFaces.push(face);
          }
        }

        if (erroredFaces.length > 0) {
          const subsetMap = this.subsetFacesByKey.get(faceKey);
          const loadedSet = this.loadedFacesByKey.get(faceKey);
          for (let i = 0; i < erroredFaces.length; i++) {
            const bad = erroredFaces[i];
            document.fonts.delete(bad);
            loadedSet?.delete(bad);
            if (subsetMap) {
              for (const [src, entry] of subsetMap) {
                if (entry === bad) subsetMap.delete(src);
              }
            }
          }
        }

        if (loadedFaces.length > 0) {
          settled = true;
          clearTimeout(timer);
          this.recordLoadedFaces(
            font,
            weight,
            faceKey,
            subsetKey,
            text,
            loadedFaces,
            false,
          );
          onDone?.();
          return;
        }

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
            this.loadSubsetFaces(item, rules, 1, onDone);
          }, 200);
          return;
        }
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          markMissingGlyphFallback();
          return;
        }
        fail();
      },
    );
  }

  private loadFullGlyphFaces(
    font: FontVariant,
    weight: number,
    faceKey: string,
    subsetKey: string,
    text: string,
    attempt: number,
    pruneSubsets: boolean,
    onDone?: () => void,
  ): void {
    // Replace any errored full faces before loading so retries via a fresh
    // `enqueue()` always construct new FontFace instances.
    const existingFullMap = this.fullFacesByKey.get(faceKey);
    if (existingFullMap) {
      let hasError = false;
      for (const face of existingFullMap.values()) {
        if (face.status === 'error') {
          hasError = true;
          break;
        }
      }
      if (hasError) {
        const rules = this.fullRulesByKey.get(faceKey);
        if (rules && rules.length > 0) {
          this.registerRules(this.fullFacesByKey, faceKey, rules);
        }
      }
    }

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

    const handleFullSuccess = (faces: FontFace[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pruneSubsets) {
        const oldSubsets = this.subsetFacesByKey.get(faceKey);
        if (oldSubsets) {
          const faceSet = this.loadedFacesByKey.get(faceKey);
          for (const subFace of oldSubsets.values()) {
            document.fonts.delete(subFace);
            faceSet?.delete(subFace);
          }
          this.subsetFacesByKey.delete(faceKey);
        }
      }
      this.recordLoadedFaces(
        font,
        weight,
        faceKey,
        subsetKey,
        text,
        faces,
        pruneSubsets,
      );
      onDone?.();
    };

    const handleFullError = () => {
      if (settled) return;
      if (attempt === 0) {
        settled = true;
        clearTimeout(timer);
        const rules = this.fullRulesByKey.get(faceKey);
        if (rules && rules.length > 0) {
          this.registerRules(this.fullFacesByKey, faceKey, rules);
        }
        setTimeout(() => {
          this.loadFullGlyphFaces(
            font,
            weight,
            faceKey,
            subsetKey,
            text,
            1,
            pruneSubsets,
            onDone,
          );
        }, 200);
        return;
      }
      fail();
    };

    const timer = setTimeout(fail, FONT_LOAD_TIMEOUT_MS);

    document.fonts
      .load(fontSpec, loadText)
      .then((faces) => {
        if (settled) return;
        const loadedFaces = Array.isArray(faces)
          ? faces.filter((f) => f.status === 'loaded')
          : [];

        const fullMap = this.fullFacesByKey.get(faceKey);
        if (fullMap && fullMap.size > 0) {
          const fullFaceSet = new Set(fullMap.values());
          const loadedFullFaces = loadedFaces.filter((f) => fullFaceSet.has(f));
          if (loadedFullFaces.length > 0) {
            handleFullSuccess(loadedFullFaces);
            return;
          }
          // None of the full unicode-range slices matched `loadText` (e.g. a
          // symbol/script font without U+0020 or requested chars); load the last
          // slice directly so the face is still confirmed usable.
          const fullValues = Array.from(fullMap.values());
          const fallbackFace = fullValues[fullValues.length - 1];
          fallbackFace
            .load()
            .then((loadedFallback) => {
              if (settled) return;
              if (loadedFallback.status === 'loaded') {
                handleFullSuccess([loadedFallback]);
              } else {
                handleFullError();
              }
            })
            .catch(() => {
              if (settled) return;
              handleFullError();
            });
          return;
        }

        if (loadedFaces.length > 0) {
          handleFullSuccess(loadedFaces);
          return;
        }
        fail();
      })
      .catch(handleFullError);
  }
}

export const fontLoader = new GoogleFontLoader();
