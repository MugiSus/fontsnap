import type { FontVariant } from '../types/font.ts';
import {
  loadGlyphTilesByPrefix,
  pruneGlyphTilesOutsideVersion,
  saveGlyphTilesBatch,
} from './db.ts';

// Bump when tile rasterization geometry or packing format changes
const CACHE_SCHEMA_VERSION = 'v2';
const FLUSH_DELAY_MS = 800;
const PACKED_HEADER_BYTES = 4;

/**
 * Packs a square R8 alpha tile (side <= 255) by cropping to its tight non-zero
 * bounding box: `[minX, minY, width, height, ...rowMajorInkAlpha]`.
 * Typically shrinks 128x128 (16 KB) tiles down to ~2.5-3.5 KB (~80% reduction).
 */
export function packAlphaTile(
  alphaBuf: Uint8Array,
  tilePx: number,
): Uint8Array {
  let minX = tilePx;
  let minY = tilePx;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < tilePx; y++) {
    const rowOff = y * tilePx;
    for (let x = 0; x < tilePx; x++) {
      if (alphaBuf[rowOff + x] !== 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return new Uint8Array(PACKED_HEADER_BYTES);
  }

  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const packed = new Uint8Array(PACKED_HEADER_BYTES + w * h);
  packed[0] = minX;
  packed[1] = minY;
  packed[2] = w;
  packed[3] = h;

  for (let row = 0; row < h; row++) {
    const srcStart = (minY + row) * tilePx + minX;
    packed.set(
      alphaBuf.subarray(srcStart, srcStart + w),
      PACKED_HEADER_BYTES + row * w,
    );
  }
  return packed;
}

/**
 * Unpacks a tight-bbox packed tile directly into a reusable `tilePx * tilePx`
 * destination buffer without allocating. Returns false if the payload is invalid.
 */
export function unpackAlphaTileInto(
  packed: Uint8Array,
  tilePx: number,
  dst: Uint8Array,
): boolean {
  if (packed.length < PACKED_HEADER_BYTES || dst.length !== tilePx * tilePx) {
    return false;
  }
  const minX = packed[0];
  const minY = packed[1];
  const w = packed[2];
  const h = packed[3];

  if (w === 0 || h === 0) return false;
  if (minX + w > tilePx || minY + h > tilePx) {
    return false;
  }
  if (packed.length !== PACKED_HEADER_BYTES + w * h) {
    return false;
  }

  dst.fill(0);

  for (let row = 0; row < h; row++) {
    const srcStart = PACKED_HEADER_BYTES + row * w;
    dst.set(
      packed.subarray(srcStart, srcStart + w),
      (minY + row) * tilePx + minX,
    );
  }
  return true;
}

/**
 * Two-tier (in-memory + IndexedDB) cache for default 2-character font element
 * symbol base tiles.
 *
 * - Stores tight-bbox-cropped R8 alpha payloads (~80% smaller in RAM & IDB)
 * - Hydrates lazily per weight via IndexedDB prefix range scans
 * - Flushes writes in debounced batches and on pagehide/visibilitychange
 * - Prunes obsolete schema versions automatically in the background
 */
class GlyphTileCache {
  private readonly mem = new Map<string, Uint8Array>();
  private readonly pendingWrites = new Map<string, Uint8Array>();
  private readonly hydrationPromises = new Map<string, Promise<number>>();
  private readonly hydratedPrefixes = new Set<string>();
  private flushTimer: number | null = null;
  private lifecycleBound = false;
  private prunedObsolete = false;

  makeKey(font: FontVariant, tilePx: number, displayText: string): string {
    return `${CACHE_SCHEMA_VERSION}:${tilePx}:${font.weight}:${font.id}:${font.style}:${displayText}`;
  }

  isWeightHydrated(tilePx: number, weight: number): boolean {
    return this.hydratedPrefixes.has(
      `${CACHE_SCHEMA_VERSION}:${tilePx}:${weight}:`,
    );
  }

  has(font: FontVariant, tilePx: number, displayText: string): boolean {
    return this.mem.has(this.makeKey(font, tilePx, displayText));
  }

  unpackInto(
    font: FontVariant,
    tilePx: number,
    displayText: string,
    dst: Uint8Array,
  ): boolean {
    const key = this.makeKey(font, tilePx, displayText);
    const packed = this.mem.get(key);
    if (!packed) return false;
    if (!unpackAlphaTileInto(packed, tilePx, dst)) {
      this.mem.delete(key);
      return false;
    }
    return true;
  }

  set(
    font: FontVariant,
    tilePx: number,
    displayText: string,
    alphaBuf: Uint8Array,
  ): void {
    const packed = packAlphaTile(alphaBuf, tilePx);
    // Never cache blank 0-ink tiles (e.g. COLRv1 or mid-decode WebKit frames)
    if (packed.length <= PACKED_HEADER_BYTES) return;
    const key = this.makeKey(font, tilePx, displayText);
    this.mem.set(key, packed);
    this.pendingWrites.set(key, packed);
    this.ensureLifecycleListeners();
    this.scheduleFlush();
  }

  hydrateWeight(tilePx: number, weight: number): Promise<number> {
    const prefix = `${CACHE_SCHEMA_VERSION}:${tilePx}:${weight}:`;
    const existing = this.hydrationPromises.get(prefix);
    if (existing) return existing;

    if (!this.prunedObsolete) {
      this.prunedObsolete = true;
      void pruneGlyphTilesOutsideVersion(`${CACHE_SCHEMA_VERSION}:`);
    }

    const promise = loadGlyphTilesByPrefix(prefix)
      .then((loaded) => {
        let added = 0;
        for (const [key, packed] of loaded) {
          if (packed.length > PACKED_HEADER_BYTES && !this.mem.has(key)) {
            this.mem.set(key, packed);
            added++;
          }
        }
        return added;
      })
      .finally(() => {
        this.hydratedPrefixes.add(prefix);
      });
    this.hydrationPromises.set(prefix, promise);
    return promise;
  }

  private ensureLifecycleListeners(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;
    window.addEventListener('pagehide', () => {
      void this.flush();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        void this.flush();
      }
    });
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null || typeof window === 'undefined') return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingWrites.size === 0) return;
    const batch = Array.from(this.pendingWrites.entries());
    this.pendingWrites.clear();
    await saveGlyphTilesBatch(batch);
  }
}

export const glyphTileCache = new GlyphTileCache();
