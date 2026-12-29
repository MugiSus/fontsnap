import type { FontVariant } from '../types/font.ts';
import { getFontFaceKey } from '../types/font.ts';

const SENTINEL_FAMILY = '__fontsnap_sentinel__';
const MEASURE_FONT_SIZE = 20;
// Sentinel glyph 1 has advanceWidth = 10000 / 1000 em = 10em -> 200px at 20px font-size.
const SENTINEL_WIDTH_THRESHOLD = MEASURE_FONT_SIZE * 7.5;

let sentinelReady = false;
let sentinelPromise: Promise<void> | null = null;
let measureCtx: CanvasRenderingContext2D | null = null;

// Cache: `${faceKey}\0${char}` -> true if glyph fell back to sentinel
const fallbackCache = new Map<string, boolean>();

function pad4(bytes: Uint8Array): Uint8Array {
  const rem = bytes.length % 4;
  if (rem === 0) return bytes;
  const out = new Uint8Array(bytes.length + (4 - rem));
  out.set(bytes);
  return out;
}

function sfntChecksum(bytes: Uint8Array): number {
  const padded = pad4(bytes);
  const dv = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) {
    sum = (sum + dv.getUint32(i)) >>> 0;
  }
  return sum;
}

/**
 * Builds a minimal 484-byte valid TrueType font using OpenType `cmap` format 13
 * (many-to-one range mapping) that maps every non-space Unicode code point
 * `U+0021..U+10FFFF` to a single empty glyph with an unmistakable 10em advance.
 *
 * Measuring a character with `"TargetFont", "__fontsnap_sentinel__"` detects
 * missing glyphs in microseconds with zero system-font ambiguity (even when the
 * target font is Noto Sans JP on a system whose CJK fallback is Noto Sans CJK).
 */
function buildSentinelTTF(): Uint8Array {
  // OS/2 (version 1, 86 bytes)
  const os2 = new Uint8Array(86);
  const os2v = new DataView(os2.buffer);
  os2v.setUint16(0, 1);
  os2v.setInt16(2, 500);
  os2v.setUint16(4, 400);
  os2v.setUint16(6, 5);
  os2v.setUint16(62, 0x0040); // REGULAR
  os2v.setUint16(64, 0x0021);
  os2v.setUint16(66, 0xffff);
  os2v.setInt16(68, 800);
  os2v.setInt16(70, -200);
  os2v.setUint16(74, 800);
  os2v.setUint16(76, 200);

  // cmap: format 13 mapping 0x0021..0x10FFFF -> glyph 1
  const cmap = new Uint8Array(40);
  const cmapv = new DataView(cmap.buffer);
  cmapv.setUint16(0, 0); // version
  cmapv.setUint16(2, 1); // numTables
  cmapv.setUint16(4, 3); // platformID: Windows
  cmapv.setUint16(6, 10); // encodingID: Unicode full repertoire
  cmapv.setUint32(8, 12); // subtable offset
  cmapv.setUint16(12, 13); // format 13 (many-to-one)
  cmapv.setUint16(14, 0);
  cmapv.setUint32(16, 28); // length
  cmapv.setUint32(20, 0); // language
  cmapv.setUint32(24, 1); // numGroups
  cmapv.setUint32(28, 0x0021); // startCharCode
  cmapv.setUint32(32, 0x10ffff); // endCharCode
  cmapv.setUint32(36, 1); // glyphID

  const glyf = new Uint8Array(4);

  const head = new Uint8Array(54);
  const headv = new DataView(head.buffer);
  headv.setUint32(0, 0x00010000);
  headv.setUint32(4, 0x00010000);
  headv.setUint32(12, 0x5f0f3cf5); // magicNumber
  headv.setUint16(16, 0x000b);
  headv.setUint16(18, 1000); // unitsPerEm
  headv.setUint16(46, 8);
  headv.setInt16(48, 2);
  headv.setInt16(50, 0); // short loca

  const hhea = new Uint8Array(36);
  const hheav = new DataView(hhea.buffer);
  hheav.setUint32(0, 0x00010000);
  hheav.setInt16(4, 800);
  hheav.setInt16(6, -200);
  hheav.setUint16(10, 10000);
  hheav.setInt16(22, 1);
  hheav.setUint16(34, 2); // numberOfHMetrics

  const hmtx = new Uint8Array(8);
  const hmtxv = new DataView(hmtx.buffer);
  hmtxv.setUint16(0, 0); // glyph 0 advance
  hmtxv.setUint16(4, 10000); // glyph 1 advance = 10em

  const loca = new Uint8Array(6);

  const maxp = new Uint8Array(32);
  const maxpv = new DataView(maxp.buffer);
  maxpv.setUint32(0, 0x00010000);
  maxpv.setUint16(4, 2); // numGlyphs

  const name = new Uint8Array(6);
  const namev = new DataView(name.buffer);
  namev.setUint16(4, 6);

  const post = new Uint8Array(32);
  const postv = new DataView(post.buffer);
  postv.setUint32(0, 0x00030000);

  const tables: readonly [string, Uint8Array][] = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
  ];

  const numTables = tables.length;
  let offset = 12 + numTables * 16;
  const records = tables.map(([tag, data]) => {
    const padded = pad4(data);
    const rec = {
      tag,
      padded,
      offset,
      length: data.length,
      cs: sfntChecksum(data),
    };
    offset += padded.length;
    return rec;
  });

  const out = new Uint8Array(offset);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, 128);
  dv.setUint16(8, 3);
  dv.setUint16(10, numTables * 16 - 128);

  let headOffset = 0;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const base = 12 + i * 16;
    for (let j = 0; j < 4; j++) out[base + j] = r.tag.charCodeAt(j);
    dv.setUint32(base + 4, r.cs);
    dv.setUint32(base + 8, r.offset);
    dv.setUint32(base + 12, r.length);
    out.set(r.padded, r.offset);
    if (r.tag === 'head') headOffset = r.offset;
  }

  dv.setUint32(headOffset + 8, (0xb1b0afba - sfntChecksum(out)) >>> 0);
  return out;
}

export function isFallbackDetectorReady(): boolean {
  return sentinelReady;
}

export function initFallbackDetector(): Promise<void> {
  if (sentinelReady) return Promise.resolve();
  if (sentinelPromise) return sentinelPromise;
  if (typeof FontFace === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve();
  }

  sentinelPromise = (async () => {
    try {
      const bytes = buildSentinelTTF();
      const buffer = bytes.buffer as ArrayBuffer;
      const normalFace = new FontFace(SENTINEL_FAMILY, buffer, {
        weight: '100 900',
        style: 'normal',
      });
      const italicFace = new FontFace(SENTINEL_FAMILY, buffer, {
        weight: '100 900',
        style: 'italic',
      });
      await Promise.all([normalFace.load(), italicFace.load()]);
      document.fonts.add(normalFace);
      document.fonts.add(italicFace);
      sentinelReady = true;
    } catch {
      sentinelReady = false;
    }
  })();

  return sentinelPromise;
}

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx;
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 4;
  measureCtx = c.getContext('2d');
  return measureCtx;
}

/**
 * Clears cached fallback results for a font face (e.g. after newly loaded subsets
 * or full stylesheets arrive).
 */
export function invalidateFallbackCache(faceKey: string): void {
  const prefix = `${faceKey}\0`;
  for (const key of fallbackCache.keys()) {
    if (key.startsWith(prefix)) {
      fallbackCache.delete(key);
    }
  }
}

/**
 * Returns true if any non-whitespace character in `text` falls back out of
 * `font` (i.e. the loaded font face has no glyph for that character).
 * Should only be called once `fontLoader.isReady(font, text, weight)` is true
 * (which already verifies in O(1) that a loaded FontFace exists).
 */
export function isFallbackText(
  font: FontVariant,
  text: string,
  weight?: number,
): boolean {
  if (!sentinelReady) return false;
  const ctx = getMeasureCtx();
  if (!ctx) return false;

  const w = weight ?? font.weight;
  const faceKey = getFontFaceKey(font, w);
  let fontSpecSet = false;

  for (const ch of text) {
    if (!ch.trim()) continue;
    const cacheKey = `${faceKey}\0${ch}`;
    const cached = fallbackCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached) return true;
      continue;
    }

    if (!fontSpecSet) {
      ctx.font = `${font.style} ${w} ${MEASURE_FONT_SIZE}px "${font.family}", "${SENTINEL_FAMILY}"`;
      fontSpecSet = true;
    }
    const m = ctx.measureText(ch);
    const isFallback =
      m.width >= SENTINEL_WIDTH_THRESHOLD &&
      m.actualBoundingBoxAscent === 0 &&
      m.actualBoundingBoxDescent === 0;
    fallbackCache.set(cacheKey, isFallback);
    if (isFallback) return true;
  }

  return false;
}
