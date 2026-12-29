import type { FontVariant } from '../types/font.ts';
import {
  getClusterAbbrev,
  resolveDisplayText,
} from '../components/specimenModel.ts';
import { glyphTileCache } from '../services/glyphTileCache.ts';
import { MAP_FISHEYE_CUTOFF_R } from './fisheyeMath.ts';
import { TileRasterizer } from './glyphAtlasRasterizer.ts';
import {
  computeEmbedGridPos,
  computeFontStagger,
  evalShuffleInstanceState,
  SHUFFLE_SHADOW_FADE_START,
} from './shuffleMorph.ts';
import { FRAGMENT_SHADER_SRC, VERTEX_SHADER_SRC } from './webglShaders.ts';

export const BASE_TILE_PX = 128;
export const HIRES_THRESHOLD_PHYS_PX = 136;

const HIRES_TILE_PX = 512;
const BASE_TILES_PER_SIDE = 8; // 8x8 = 64 tiles per layer
const BASE_TILES_PER_LAYER = BASE_TILES_PER_SIDE * BASE_TILES_PER_SIDE;
const BASE_LAYER_PX = BASE_TILE_PX * BASE_TILES_PER_SIDE; // 1024
const HIRES_TILES_PER_SIDE = 4; // 4x4 = 16 tiles per layer
const HIRES_TILES_PER_LAYER = HIRES_TILES_PER_SIDE * HIRES_TILES_PER_SIDE;
const HIRES_LAYER_PX = HIRES_TILE_PX * HIRES_TILES_PER_SIDE; // 2048
const HIRES_LAYERS = 6; // 6 * 16 = 96 high-res 512px slots (24 MB VRAM)
const RASTER_BUDGET_IDLE_MS = 8.0;
const RASTER_BUDGET_INTERACTIVE_MS = 3.0;
const INSTANCE_VBO_RING_SIZE = 3;

// Unified per-instance layout (13 floats = 52 bytes):
// [gridX, gridY, fontIndex, borderFlags, clusterId, r, g, b, hiResSlot, isFallback, embedCol, embedRow, stagger]
const INSTANCE_FLOATS = 13;
const INSTANCE_STRIDE = INSTANCE_FLOATS * 4;
const HIRES_SLOT_OFFSET = 8;
const FALLBACK_OFFSET = 9;
const EMBED_COL_OFFSET = 10;
const EMBED_ROW_OFFSET = 11;
const STAGGER_OFFSET = 12;

// Cluster badge atlas: 16x8 = 128 slots of 64x64 R8 tiles (512 KB VRAM)
const BADGE_TILE_PX = 64;
const BADGE_COLS = 16;
const BADGE_ROWS = 8;
const BADGE_MAX_SLOTS = BADGE_COLS * BADGE_ROWS;
const BADGE_ATLAS_W = BADGE_TILE_PX * BADGE_COLS; // 1024
const BADGE_ATLAS_H = BADGE_TILE_PX * BADGE_ROWS; // 512

// Per-font base atlas upload states
const BASE_DIRTY = 0;
const BASE_PLACEHOLDER = 1; // Uploaded while webfont was still loading
const BASE_UNVERIFIED_READY = 2; // Uploaded ready, but fallback detector wasn't ready yet
const BASE_FINAL = 3; // Verified ready glyph or restored from IndexedDB cache

export interface WebGLRenderState {
  widthCss: number;
  heightCss: number;
  dpr: number;
  camX: number;
  camY: number;
  zoom: number;
  cellSize: number;
  selectedIndex: number;
  selectedClusterId: number;
  hoveredIndex: number;
  keyboardFocus: boolean;
  shuffleMorph?: number;
  fisheyeStrength?: number;
  fisheyeRadiusPx?: number;
  fisheyeFalloff?: number;
  fisheyeCenterX?: number;
  fisheyeCenterY?: number;
  fisheye2Strength?: number;
  fisheye2CenterX?: number;
  fisheye2CenterY?: number;
  fisheye3Strength?: number;
  fisheye3CenterX?: number;
  fisheye3CenterY?: number;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? 'Unknown shader error';
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const program = gl.createProgram();
  if (!program) throw new Error('Failed to create WebGL program');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) ?? 'Unknown link error';
    gl.deleteProgram(program);
    throw new Error(`Program link error: ${info}`);
  }
  return program;
}

function createAtlasTexture(
  gl: WebGL2RenderingContext,
  layerPx: number,
  layers: number,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('Failed to create WebGL2 atlas texture');
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8, layerPx, layerPx, layers);
  return tex;
}

/**
 * WebGL2 instanced renderer with dual-resolution R8 TEXTURE_2D_ARRAY atlases
 * (128px cached base + 512px LRU HiRes), Catmull-Rom bicubic magnification,
 * and per-cell AHC cluster color indicators in the top-left corner.
 */
export class WebGLFontMapRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly quadVbo: WebGLBuffer;
  private readonly quadIbo: WebGLBuffer;
  private readonly frameInstanceVbos: WebGLBuffer[];
  private frameVboRingIdx = 0;

  private baseAtlasTex: WebGLTexture | null = null;
  private baseAtlasLayers = 0;

  private readonly hiResEnabled: boolean;
  private hiResAtlasTex: WebGLTexture | null = null;
  private readonly hiResTotalSlots: number;
  private readonly badgeAtlasTex: WebGLTexture;

  // Offscreen tile rasterizers
  private readonly baseRasterizer: TileRasterizer;
  private readonly hiResRasterizer: TileRasterizer | null;
  private readonly badgeRasterizer: TileRasterizer;

  // Uniform locations
  private readonly uResolution: WebGLUniformLocation | null;
  private readonly uCam: WebGLUniformLocation | null;
  private readonly uZoom: WebGLUniformLocation | null;
  private readonly uCellSize: WebGLUniformLocation | null;
  private readonly uBaseAtlas: WebGLUniformLocation | null;
  private readonly uHiResAtlas: WebGLUniformLocation | null;
  private readonly uBadgeAtlas: WebGLUniformLocation | null;
  private readonly uDpr: WebGLUniformLocation | null;
  private readonly uSelectedIndex: WebGLUniformLocation | null;
  private readonly uSelectedClusterId: WebGLUniformLocation | null;
  private readonly uHoveredIndex: WebGLUniformLocation | null;
  private readonly uKeyboardFocus: WebGLUniformLocation | null;
  private readonly uShuffleMorph: WebGLUniformLocation | null;
  private readonly uShadowPass: WebGLUniformLocation | null;
  private readonly uPassWarped: WebGLUniformLocation | null;
  private readonly uBaseTilesPerSide: WebGLUniformLocation | null;
  private readonly uBaseTilesPerLayer: WebGLUniformLocation | null;
  private readonly uHiResTilesPerSide: WebGLUniformLocation | null;
  private readonly uHiResTilesPerLayer: WebGLUniformLocation | null;
  private readonly uBaseTilePx: WebGLUniformLocation | null;
  private readonly uHiResTilePx: WebGLUniformLocation | null;
  private readonly uFisheyeStrength: WebGLUniformLocation | null;
  private readonly uFisheyeRadiusPx: WebGLUniformLocation | null;
  private readonly uFisheyeFalloff: WebGLUniformLocation | null;
  private readonly uFisheyeCenter: WebGLUniformLocation | null;
  private readonly uFisheye2Strength: WebGLUniformLocation | null;
  private readonly uFisheye2Center: WebGLUniformLocation | null;
  private readonly uFisheye3Strength: WebGLUniformLocation | null;
  private readonly uFisheye3Center: WebGLUniformLocation | null;
  private readonly flatQuadIndexCount: number;
  private readonly flatShadowIndexCount: number;
  private readonly fisheyeQuadIndexOffset: number;
  private readonly fisheyeQuadIndexCount: number;
  private readonly fisheyeShadowIndexCount: number;

  // Per-font & grid state
  private fontCount = 0;
  private gridIndex: Int32Array = new Int32Array(0);
  private gridCols = 0;
  private gridRows = 0;
  private currentPreviewText = '';
  private baseState = new Uint8Array(0);
  private masterInstanceBuf = new Float32Array(0);
  private frameInstanceBuf = new Float32Array(0);
  private exposedShadowFlags = new Uint8Array(0);
  private flatIdxScratch = new Int32Array(0);
  private warpedIdxScratch = new Int32Array(0);
  private shadowFlatIdxScratch = new Int32Array(0);
  private shadowWarpedIdxScratch = new Int32Array(0);

  // Hi-res LRU upgrade state
  private frameCounter = 0;
  private hiResSlotOfFont = new Int32Array(0);
  private hiResDirty = new Uint8Array(0);
  private fontOfHiResSlot = new Int32Array(0);
  private hiResSlotLastUsed = new Uint32Array(0);
  private freeHiResSlots: number[] = [];

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.program = createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);

    const vao = gl.createVertexArray();
    const quadVbo = gl.createBuffer();
    const quadIbo = gl.createBuffer();
    const frameInstanceVbos: WebGLBuffer[] = [];
    for (let i = 0; i < INSTANCE_VBO_RING_SIZE; i++) {
      const b = gl.createBuffer();
      if (!b) throw new Error('Failed to allocate WebGL2 instance ring buffer');
      frameInstanceVbos.push(b);
    }
    if (!vao || !quadVbo || !quadIbo) {
      throw new Error('Failed to allocate WebGL2 buffers');
    }
    this.vao = vao;
    this.quadVbo = quadVbo;
    this.quadIbo = quadIbo;
    this.frameInstanceVbos = frameInstanceVbos;

    this.uResolution = gl.getUniformLocation(this.program, 'uResolution');
    this.uCam = gl.getUniformLocation(this.program, 'uCam');
    this.uZoom = gl.getUniformLocation(this.program, 'uZoom');
    this.uCellSize = gl.getUniformLocation(this.program, 'uCellSize');
    this.uBaseAtlas = gl.getUniformLocation(this.program, 'uBaseAtlas');
    this.uHiResAtlas = gl.getUniformLocation(this.program, 'uHiResAtlas');
    this.uBadgeAtlas = gl.getUniformLocation(this.program, 'uBadgeAtlas');
    this.uDpr = gl.getUniformLocation(this.program, 'uDpr');
    this.uSelectedIndex = gl.getUniformLocation(this.program, 'uSelectedIndex');
    this.uSelectedClusterId = gl.getUniformLocation(
      this.program,
      'uSelectedClusterId',
    );
    this.uHoveredIndex = gl.getUniformLocation(this.program, 'uHoveredIndex');
    this.uKeyboardFocus = gl.getUniformLocation(this.program, 'uKeyboardFocus');
    this.uShuffleMorph = gl.getUniformLocation(this.program, 'uShuffleMorph');
    this.uShadowPass = gl.getUniformLocation(this.program, 'uShadowPass');
    this.uPassWarped = gl.getUniformLocation(this.program, 'uPassWarped');
    this.uBaseTilesPerSide = gl.getUniformLocation(
      this.program,
      'uBaseTilesPerSide',
    );
    this.uBaseTilesPerLayer = gl.getUniformLocation(
      this.program,
      'uBaseTilesPerLayer',
    );
    this.uHiResTilesPerSide = gl.getUniformLocation(
      this.program,
      'uHiResTilesPerSide',
    );
    this.uHiResTilesPerLayer = gl.getUniformLocation(
      this.program,
      'uHiResTilesPerLayer',
    );
    this.uBaseTilePx = gl.getUniformLocation(this.program, 'uBaseTilePx');
    this.uHiResTilePx = gl.getUniformLocation(this.program, 'uHiResTilePx');
    this.uFisheyeStrength = gl.getUniformLocation(
      this.program,
      'uFisheyeStrength',
    );
    this.uFisheyeRadiusPx = gl.getUniformLocation(
      this.program,
      'uFisheyeRadiusPx',
    );
    this.uFisheyeFalloff = gl.getUniformLocation(
      this.program,
      'uFisheyeFalloff',
    );
    this.uFisheyeCenter = gl.getUniformLocation(this.program, 'uFisheyeCenter');
    this.uFisheye2Strength = gl.getUniformLocation(
      this.program,
      'uFisheye2Strength',
    );
    this.uFisheye2Center = gl.getUniformLocation(
      this.program,
      'uFisheye2Center',
    );
    this.uFisheye3Strength = gl.getUniformLocation(
      this.program,
      'uFisheye3Strength',
    );
    this.uFisheye3Center = gl.getUniformLocation(
      this.program,
      'uFisheye3Center',
    );

    gl.bindVertexArray(this.vao);

    // Indexed 8x8 subdivided unit quad (81 shared vertices, 128 tris) used ONLY for
    // cells inside the finite-support fisheye cutoff; flat cells use the 2-triangle quad.
    const subdiv = 8;
    const rowStride = subdiv + 1;
    const verts: number[] = [];
    for (let y = 0; y <= subdiv; y++) {
      const v = y / subdiv;
      for (let x = 0; x <= subdiv; x++) {
        verts.push(x / subdiv, v);
      }
    }
    // (2, 0) maps to front top-right corner; (0, 2) maps to front bottom-left corner.
    const frontTopRightIdx = verts.length / 2;
    verts.push(2, 0);
    const frontBottomLeftIdx = verts.length / 2;
    verts.push(0, 2);

    const topLeftIdx = 0;
    const topRightIdx = subdiv;
    const bottomLeftIdx = subdiv * rowStride;
    const bottomRightIdx = subdiv * rowStride + subdiv;
    const centerIdx = (subdiv / 2) * rowStride + subdiv / 2;

    const indices: number[] = [];
    // Range 1: Fast 2-triangle flat quad (6 indices) + 2 shadow bevel triangles (12 total)
    indices.push(
      topLeftIdx,
      topRightIdx,
      bottomLeftIdx,
      topRightIdx,
      bottomRightIdx,
      bottomLeftIdx,
    );
    this.flatQuadIndexCount = 6;
    indices.push(
      frontTopRightIdx,
      topRightIdx,
      centerIdx,
      frontBottomLeftIdx,
      centerIdx,
      bottomLeftIdx,
    );
    this.flatShadowIndexCount = 12;

    // Range 2: Curved 8x8 fisheye mesh (384 indices) + 2 shadow bevel triangles (390 total)
    this.fisheyeQuadIndexOffset = indices.length;
    for (let y = 0; y < subdiv; y++) {
      for (let x = 0; x < subdiv; x++) {
        const i00 = y * rowStride + x;
        const i10 = i00 + 1;
        const i01 = i00 + rowStride;
        const i11 = i01 + 1;
        indices.push(i00, i10, i01, i10, i11, i01);
      }
    }
    this.fisheyeQuadIndexCount = indices.length - this.fisheyeQuadIndexOffset;
    indices.push(
      frontTopRightIdx,
      topRightIdx,
      centerIdx,
      frontBottomLeftIdx,
      centerIdx,
      bottomLeftIdx,
    );
    this.fisheyeShadowIndexCount = indices.length - this.fisheyeQuadIndexOffset;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.quadIbo);
    gl.bufferData(
      gl.ELEMENT_ARRAY_BUFFER,
      new Uint16Array(indices),
      gl.STATIC_DRAW,
    );

    // Unified dynamic per-instance VBO ring (13 floats = 52 bytes)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.frameInstanceVbos[0]);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribDivisor(3, 1);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribDivisor(4, 1);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribDivisor(5, 1);
    this.bindInstanceOffset(0);

    gl.bindVertexArray(null);

    this.baseRasterizer = new TileRasterizer(BASE_TILE_PX);
    this.badgeRasterizer = new TileRasterizer(BADGE_TILE_PX);

    const badgeTex = gl.createTexture();
    if (!badgeTex) throw new Error('Failed to create badge atlas texture');
    gl.bindTexture(gl.TEXTURE_2D, badgeTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, BADGE_ATLAS_W, BADGE_ATLAS_H);
    this.badgeAtlasTex = badgeTex;

    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.hiResEnabled = maxTexSize >= HIRES_LAYER_PX;
    this.hiResTotalSlots = this.hiResEnabled
      ? HIRES_LAYERS * HIRES_TILES_PER_LAYER
      : 0;

    if (this.hiResEnabled) {
      this.hiResAtlasTex = createAtlasTexture(gl, HIRES_LAYER_PX, HIRES_LAYERS);
      this.hiResRasterizer = new TileRasterizer(HIRES_TILE_PX);
    } else {
      this.hiResAtlasTex = createAtlasTexture(gl, 8, 1);
      this.hiResRasterizer = null;
    }
  }

  private bindInstanceOffset(instanceIndex: number): void {
    const gl = this.gl;
    const base = instanceIndex * INSTANCE_STRIDE;
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, INSTANCE_STRIDE, base);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, INSTANCE_STRIDE, base + 8);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, INSTANCE_STRIDE, base + 20);
    gl.vertexAttribPointer(4, 2, gl.FLOAT, false, INSTANCE_STRIDE, base + 32);
    gl.vertexAttribPointer(5, 3, gl.FLOAT, false, INSTANCE_STRIDE, base + 40);
  }

  setFonts(
    fonts: readonly FontVariant[],
    gridIndex: Int32Array,
    gridCols: number,
    gridRows: number,
  ): void {
    const gl = this.gl;
    const count = fonts.length;
    this.fontCount = count;
    this.gridIndex = gridIndex;
    this.gridCols = gridCols;
    this.gridRows = gridRows;

    const master = new Float32Array(count * INSTANCE_FLOATS);
    const exposedShadow = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const f = fonts[i];
      const col = f.gridX;
      const row = f.gridY;

      const hasLeftNeighbor =
        col > 0 &&
        row >= 0 &&
        row < gridRows &&
        gridIndex[row * gridCols + (col - 1)] >= 0;
      const hasTopNeighbor =
        row > 0 &&
        col >= 0 &&
        col < gridCols &&
        gridIndex[(row - 1) * gridCols + col] >= 0;
      const hasRightNeighbor =
        col + 1 < gridCols &&
        row >= 0 &&
        row < gridRows &&
        gridIndex[row * gridCols + (col + 1)] >= 0;
      const hasBottomNeighbor =
        row + 1 < gridRows &&
        col >= 0 &&
        col < gridCols &&
        gridIndex[(row + 1) * gridCols + col] >= 0;
      const hasBottomRightNeighbor =
        col + 1 < gridCols &&
        row + 1 < gridRows &&
        gridIndex[(row + 1) * gridCols + (col + 1)] >= 0;

      // Pass 1 bottom-right shadow can only ever be visible if right, bottom, or
      // bottom-right neighbor is missing (~5% of cells instead of 100%).
      exposedShadow[i] =
        !hasRightNeighbor || !hasBottomNeighbor || !hasBottomRightNeighbor
          ? 1
          : 0;

      const borderFlags =
        (hasLeftNeighbor ? 0 : 1) |
        (hasTopNeighbor ? 0 : 2) |
        (hasRightNeighbor ? 0 : 4) |
        (hasBottomNeighbor ? 0 : 8);
      const color = f.clusterColor ?? [0, 0, 0];
      const embedPos = computeEmbedGridPos(
        f.embedX,
        f.embedY,
        gridCols,
        gridRows,
      );
      const stagger = computeFontStagger(f.embedX, f.embedY);

      const off = i * INSTANCE_FLOATS;
      master[off] = col;
      master[off + 1] = row;
      master[off + 2] = i;
      master[off + 3] = borderFlags;
      master[off + 4] = f.clusterId;
      master[off + 5] = color[0];
      master[off + 6] = color[1];
      master[off + 7] = color[2];
      master[off + HIRES_SLOT_OFFSET] = -1;
      master[off + FALLBACK_OFFSET] = 0;
      master[off + EMBED_COL_OFFSET] = embedPos.col;
      master[off + EMBED_ROW_OFFSET] = embedPos.row;
      master[off + STAGGER_OFFSET] = stagger;
    }

    this.masterInstanceBuf = master;
    this.exposedShadowFlags = exposedShadow;
    // Capacity for all visible cells + all exposed shadow cells in one dynamic buffer
    this.frameInstanceBuf = new Float32Array(
      Math.max(1, count * 2) * INSTANCE_FLOATS,
    );
    this.flatIdxScratch = new Int32Array(count);
    this.warpedIdxScratch = new Int32Array(count);
    this.shadowFlatIdxScratch = new Int32Array(count);
    this.shadowWarpedIdxScratch = new Int32Array(count);

    for (let i = 0; i < this.frameInstanceVbos.length; i++) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.frameInstanceVbos[i]);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        this.frameInstanceBuf.byteLength,
        gl.STREAM_DRAW,
      );
    }

    const neededLayers = Math.max(1, Math.ceil(count / BASE_TILES_PER_LAYER));
    if (!this.baseAtlasTex || neededLayers !== this.baseAtlasLayers) {
      if (this.baseAtlasTex) gl.deleteTexture(this.baseAtlasTex);
      this.baseAtlasTex = createAtlasTexture(gl, BASE_LAYER_PX, neededLayers);
      this.baseAtlasLayers = neededLayers;
    }

    this.baseState = new Uint8Array(count);
    this.hiResSlotOfFont = new Int32Array(count).fill(-1);
    this.hiResDirty = new Uint8Array(count).fill(1);
    this.fontOfHiResSlot = new Int32Array(this.hiResTotalSlots).fill(-1);
    this.hiResSlotLastUsed = new Uint32Array(this.hiResTotalSlots);
    this.freeHiResSlots = Array.from(
      { length: this.hiResTotalSlots },
      (_, i) => this.hiResTotalSlots - 1 - i,
    );

    this.uploadClusterBadges(fonts);
  }

  refreshClusterBadges(fonts: readonly FontVariant[]): void {
    this.uploadClusterBadges(fonts);
  }

  private uploadClusterBadges(fonts: readonly FontVariant[]): void {
    const gl = this.gl;
    const seen = new Set<number>();

    gl.bindTexture(gl.TEXTURE_2D, this.badgeAtlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    for (let i = 0; i < fonts.length; i++) {
      const f = fonts[i];
      const cid = f.clusterId;
      if (cid < 0 || cid >= BADGE_MAX_SLOTS || seen.has(cid)) continue;
      seen.add(cid);

      const buf = this.badgeRasterizer.rasterizeBadge(
        getClusterAbbrev(f.clusterLabel),
      );
      const bRow = Math.floor(cid / BADGE_COLS);
      const bCol = cid - bRow * BADGE_COLS;
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        bCol * BADGE_TILE_PX,
        bRow * BADGE_TILE_PX,
        BADGE_TILE_PX,
        BADGE_TILE_PX,
        gl.RED,
        gl.UNSIGNED_BYTE,
        buf,
      );
    }
  }

  setPreviewText(previewText: string): void {
    const trimmed = previewText.trim();
    if (trimmed === this.currentPreviewText) return;

    this.currentPreviewText = trimmed;
    this.baseState.fill(BASE_DIRTY);
    this.hiResDirty.fill(1);
    this.clearAllHiResSlotsAndFallbacks();
  }

  isBaseFinal(fontIndex: number): boolean {
    if (fontIndex < 0 || fontIndex >= this.baseState.length) return false;
    return (
      this.baseState[fontIndex] === BASE_FINAL &&
      this.masterInstanceBuf[fontIndex * INSTANCE_FLOATS + FALLBACK_OFFSET] ===
        0
    );
  }

  invalidateFontIndex(fontIndex: number): void {
    if (fontIndex < 0 || fontIndex >= this.baseState.length) return;
    // Keep already-finalized non-fallback base tiles untouched; refresh fallback & non-final base
    if (
      this.baseState[fontIndex] !== BASE_FINAL ||
      this.masterInstanceBuf[fontIndex * INSTANCE_FLOATS + FALLBACK_OFFSET] !==
        0
    ) {
      this.baseState[fontIndex] = BASE_DIRTY;
    }
    this.hiResDirty[fontIndex] = 1;
  }

  /**
   * Re-queues only placeholder (unready) base tiles so newly hydrated IndexedDB
   * cache entries swap in immediately without touching already-finalized tiles.
   */
  invalidatePlaceholderTiles(): void {
    for (let i = 0; i < this.baseState.length; i++) {
      if (this.baseState[i] === BASE_PLACEHOLDER) {
        this.baseState[i] = BASE_DIRTY;
      }
    }
  }

  /**
   * Re-queues base tiles that were rasterized before the fallback sentinel was
   * ready, ensuring accurate fallback dimming and clean cache persistence.
   */
  invalidateUnverifiedTiles(): void {
    for (let i = 0; i < this.baseState.length; i++) {
      if (this.baseState[i] === BASE_UNVERIFIED_READY) {
        this.baseState[i] = BASE_DIRTY;
      }
    }
  }

  private clearAllHiResSlotsAndFallbacks(): void {
    for (let i = 0; i < this.fontCount; i++) {
      this.hiResSlotOfFont[i] = -1;
      const off = i * INSTANCE_FLOATS;
      this.masterInstanceBuf[off + HIRES_SLOT_OFFSET] = -1;
      this.masterInstanceBuf[off + FALLBACK_OFFSET] = 0;
    }
    this.fontOfHiResSlot.fill(-1);
    this.hiResSlotLastUsed.fill(0);
    this.freeHiResSlots = Array.from(
      { length: this.hiResTotalSlots },
      (_, i) => this.hiResTotalSlots - 1 - i,
    );
  }

  private releaseHiResSlot(fontIndex: number): boolean {
    const slot = this.hiResSlotOfFont[fontIndex];
    if (slot < 0) return false;
    this.hiResSlotOfFont[fontIndex] = -1;
    this.masterInstanceBuf[fontIndex * INSTANCE_FLOATS + HIRES_SLOT_OFFSET] =
      -1;
    this.fontOfHiResSlot[slot] = -1;
    this.hiResSlotLastUsed[slot] = 0;
    this.freeHiResSlots.push(slot);
    return true;
  }

  private acquireHiResSlot(fontIndex: number, currentFrame: number): number {
    if (!this.hiResEnabled) return -1;
    const existing = this.hiResSlotOfFont[fontIndex];
    if (existing >= 0) {
      this.hiResSlotLastUsed[existing] = currentFrame;
      return existing;
    }

    let slot = -1;
    if (this.freeHiResSlots.length > 0) {
      slot = this.freeHiResSlots.pop() ?? -1;
    } else {
      let oldestFrame = currentFrame;
      for (let s = 0; s < this.hiResTotalSlots; s++) {
        const last = this.hiResSlotLastUsed[s];
        if (last < oldestFrame) {
          oldestFrame = last;
          slot = s;
        }
      }
      if (slot < 0) return -1;

      const evictedFont = this.fontOfHiResSlot[slot];
      if (evictedFont >= 0) {
        this.hiResSlotOfFont[evictedFont] = -1;
        this.masterInstanceBuf[
          evictedFont * INSTANCE_FLOATS + HIRES_SLOT_OFFSET
        ] = -1;
        this.hiResDirty[evictedFont] = 1;
      }
    }

    this.hiResSlotOfFont[fontIndex] = slot;
    this.masterInstanceBuf[fontIndex * INSTANCE_FLOATS + HIRES_SLOT_OFFSET] =
      slot;
    this.fontOfHiResSlot[slot] = fontIndex;
    this.hiResSlotLastUsed[slot] = currentFrame;
    return slot;
  }

  private uploadTileBuffer(
    slotIndex: number,
    tilePx: number,
    tilesPerSide: number,
    tilesPerLayer: number,
    alphaBuf: Uint8Array,
  ): void {
    const layer = Math.floor(slotIndex / tilesPerLayer);
    const local = slotIndex - layer * tilesPerLayer;
    const tileY = Math.floor(local / tilesPerSide);
    const tileX = local - tileY * tilesPerSide;

    this.gl.texSubImage3D(
      this.gl.TEXTURE_2D_ARRAY,
      0,
      tileX * tilePx,
      tileY * tilePx,
      layer,
      tilePx,
      tilePx,
      1,
      this.gl.RED,
      this.gl.UNSIGNED_BYTE,
      alphaBuf,
    );
  }

  uploadVisibleDirtyGlyphs(
    fonts: readonly FontVariant[],
    visibleIndices: readonly number[],
    hiResIndices: readonly number[],
    isFontReady: (font: FontVariant, displayText: string) => boolean,
    isFontFallback: (font: FontVariant, displayText: string) => boolean,
    canVerifyFallback: boolean,
    interactive = false,
    allowHiRes = true,
  ): boolean {
    if (
      !this.baseAtlasTex ||
      (visibleIndices.length === 0 && hiResIndices.length === 0)
    ) {
      return false;
    }

    const gl = this.gl;
    const rawPreview = this.currentPreviewText;
    const isDefaultTwoChar = rawPreview.length === 0;
    const currentFrame = ++this.frameCounter;
    const budgetMs = interactive
      ? RASTER_BUDGET_INTERACTIVE_MS
      : RASTER_BUDGET_IDLE_MS;
    const minBaseUploads = interactive ? 1 : 4;

    // Pin currently large cells in the HiRes LRU before allocating new slots
    if (this.hiResEnabled && hiResIndices.length > 0) {
      for (let i = 0; i < hiResIndices.length; i++) {
        const slot = this.hiResSlotOfFont[hiResIndices[i]];
        if (slot >= 0) this.hiResSlotLastUsed[slot] = currentFrame;
      }
    }

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    const start = performance.now();
    let baseUploaded = 0;
    let hiResUploaded = 0;
    let hasMore = false;

    if (visibleIndices.length > 0) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.baseAtlasTex);

      for (let i = 0; i < visibleIndices.length; i++) {
        const idx = visibleIndices[i];
        if (this.baseState[idx] !== BASE_DIRTY) continue;

        if (
          baseUploaded >= minBaseUploads &&
          performance.now() - start >= budgetMs
        ) {
          hasMore = true;
          break;
        }

        const font = fonts[idx];
        if (!font) continue;
        const cellText = resolveDisplayText(rawPreview, font);
        const fallbackIdx = idx * INSTANCE_FLOATS + FALLBACK_OFFSET;

        if (
          isDefaultTwoChar &&
          glyphTileCache.unpackInto(
            font,
            BASE_TILE_PX,
            cellText,
            this.baseRasterizer.alphaBuf,
          )
        ) {
          this.masterInstanceBuf[fallbackIdx] = 0;
          this.uploadTileBuffer(
            idx,
            BASE_TILE_PX,
            BASE_TILES_PER_SIDE,
            BASE_TILES_PER_LAYER,
            this.baseRasterizer.alphaBuf,
          );
          this.baseState[idx] = BASE_FINAL;
          baseUploaded++;
          continue;
        }

        const ready = isFontReady(font, cellText);
        const fallbackVal = ready && isFontFallback(font, cellText) ? 1 : 0;
        this.masterInstanceBuf[fallbackIdx] = fallbackVal;

        const alphaBuf = this.baseRasterizer.rasterizeGlyph(
          font,
          font.weight,
          cellText,
          ready,
        );
        this.uploadTileBuffer(
          idx,
          BASE_TILE_PX,
          BASE_TILES_PER_SIDE,
          BASE_TILES_PER_LAYER,
          alphaBuf,
        );

        if (!ready) {
          this.baseState[idx] = BASE_PLACEHOLDER;
        } else if (!canVerifyFallback) {
          this.baseState[idx] = BASE_UNVERIFIED_READY;
        } else {
          this.baseState[idx] = BASE_FINAL;
          if (isDefaultTwoChar && fallbackVal === 0) {
            glyphTileCache.set(font, BASE_TILE_PX, cellText, alphaBuf);
          }
        }
        baseUploaded++;
      }
    }

    if (
      !hasMore &&
      allowHiRes &&
      this.hiResEnabled &&
      this.hiResAtlasTex &&
      this.hiResRasterizer &&
      hiResIndices.length > 0
    ) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hiResAtlasTex);

      for (let i = 0; i < hiResIndices.length; i++) {
        const idx = hiResIndices[i];
        const hasSlot = this.hiResSlotOfFont[idx] >= 0;
        if (hasSlot && this.hiResDirty[idx] === 0) continue;

        const font = fonts[idx];
        if (!font) continue;
        const cellText = resolveDisplayText(rawPreview, font);

        // Never promote an unready face into HiRes: doing so would overwrite a
        // sharp cached Base tile with a faded placeholder fallback glyph.
        if (!isFontReady(font, cellText)) {
          if (hasSlot) {
            this.releaseHiResSlot(idx);
          }
          continue;
        }

        if (hiResUploaded >= 1 && performance.now() - start >= budgetMs) {
          hasMore = true;
          break;
        }

        const slot = this.acquireHiResSlot(idx, currentFrame);
        if (slot < 0) break;

        const alphaBuf = this.hiResRasterizer.rasterizeGlyph(
          font,
          font.weight,
          cellText,
          true,
        );
        this.uploadTileBuffer(
          slot,
          HIRES_TILE_PX,
          HIRES_TILES_PER_SIDE,
          HIRES_TILES_PER_LAYER,
          alphaBuf,
        );
        this.hiResDirty[idx] = 0;
        hiResUploaded++;
      }
    }

    return hasMore;
  }

  private packInstances(
    indices: Int32Array,
    count: number,
    dstStart: number,
  ): void {
    const src = this.masterInstanceBuf;
    const dst = this.frameInstanceBuf;
    for (let i = 0; i < count; i++) {
      const s = indices[i] * INSTANCE_FLOATS;
      const d = (dstStart + i) * INSTANCE_FLOATS;
      dst[d] = src[s];
      dst[d + 1] = src[s + 1];
      dst[d + 2] = src[s + 2];
      dst[d + 3] = src[s + 3];
      dst[d + 4] = src[s + 4];
      dst[d + 5] = src[s + 5];
      dst[d + 6] = src[s + 6];
      dst[d + 7] = src[s + 7];
      dst[d + 8] = src[s + 8];
      dst[d + 9] = src[s + 9];
      dst[d + 10] = src[s + 10];
      dst[d + 11] = src[s + 11];
      dst[d + 12] = src[s + 12];
    }
  }

  render(state: WebGLRenderState): void {
    const gl = this.gl;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(1, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (this.fontCount === 0 || !this.baseAtlasTex || !this.hiResAtlasTex) {
      return;
    }

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.baseAtlasTex);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hiResAtlasTex);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.badgeAtlasTex);

    gl.uniform2f(this.uResolution, state.widthCss, state.heightCss);
    gl.uniform2f(this.uCam, state.camX, state.camY);
    gl.uniform1f(this.uZoom, state.zoom);
    gl.uniform1f(this.uCellSize, state.cellSize);
    gl.uniform1i(this.uBaseAtlas, 0);
    gl.uniform1i(this.uHiResAtlas, 1);
    gl.uniform1i(this.uBadgeAtlas, 2);
    gl.uniform1f(this.uDpr, state.dpr);
    gl.uniform1f(this.uSelectedIndex, state.selectedIndex);
    gl.uniform1f(this.uSelectedClusterId, state.selectedClusterId);
    const morph = state.shuffleMorph ?? 1.0;
    const isMorphing = morph < 0.999;

    if (isMorphing) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    } else {
      gl.disable(gl.BLEND);
    }

    gl.uniform1f(this.uHoveredIndex, state.hoveredIndex);
    gl.uniform1f(this.uKeyboardFocus, state.keyboardFocus ? 1.0 : 0.0);
    gl.uniform1f(this.uShuffleMorph, morph);
    gl.uniform1f(this.uBaseTilesPerSide, BASE_TILES_PER_SIDE);
    gl.uniform1f(this.uBaseTilesPerLayer, BASE_TILES_PER_LAYER);
    gl.uniform1f(this.uHiResTilesPerSide, HIRES_TILES_PER_SIDE);
    gl.uniform1f(this.uHiResTilesPerLayer, HIRES_TILES_PER_LAYER);
    gl.uniform1f(this.uBaseTilePx, BASE_TILE_PX);
    gl.uniform1f(this.uHiResTilePx, HIRES_TILE_PX);
    gl.uniform1f(this.uFisheyeStrength, state.fisheyeStrength ?? 0.0);
    gl.uniform1f(this.uFisheyeRadiusPx, state.fisheyeRadiusPx ?? 180.0);
    gl.uniform1f(this.uFisheyeFalloff, state.fisheyeFalloff ?? 1.85);
    gl.uniform2f(
      this.uFisheyeCenter,
      state.fisheyeCenterX ?? state.widthCss * 0.5,
      state.fisheyeCenterY ?? state.heightCss * 0.5,
    );
    gl.uniform1f(this.uFisheye2Strength, state.fisheye2Strength ?? 0.0);
    gl.uniform2f(
      this.uFisheye2Center,
      state.fisheye2CenterX ?? state.widthCss * 0.5,
      state.fisheye2CenterY ?? state.heightCss * 0.5,
    );
    gl.uniform1f(this.uFisheye3Strength, state.fisheye3Strength ?? 0.0);
    gl.uniform2f(
      this.uFisheye3Center,
      state.fisheye3CenterX ?? state.widthCss * 0.5,
      state.fisheye3CenterY ?? state.heightCss * 0.5,
    );

    const s1 = state.fisheyeStrength ?? 0.0;
    const s2 = state.fisheye2Strength ?? 0.0;
    const s3 = state.fisheye3Strength ?? 0.0;
    const hasFisheye = s1 > 0.001 || s2 > 0.001 || s3 > 0.001;
    const radiusPx = Math.max(state.fisheyeRadiusPx ?? 180.0, 1.0);
    const c1x = state.fisheyeCenterX ?? state.widthCss * 0.5;
    const c1y = state.fisheyeCenterY ?? state.heightCss * 0.5;
    const c2x = state.fisheye2CenterX ?? state.widthCss * 0.5;
    const c2y = state.fisheye2CenterY ?? state.heightCss * 0.5;
    const c3x = state.fisheye3CenterX ?? state.widthCss * 0.5;
    const c3y = state.fisheye3CenterY ?? state.heightCss * 0.5;

    // Partition ONLY viewport-visible cells into flat (2 tris, 0 warp math) vs
    // warped (8x8 curved mesh inside the finite-support fisheye cutoff), and only
    // emit Pass 1 shadow instances for cells with an exposed right/bottom edge.
    const cols = this.gridCols;
    const rows = this.gridRows;
    const cellSize = state.cellSize;
    const zoom = state.zoom;
    const cellPx = cellSize * zoom;
    const padCells = hasFisheye ? 2 : 1;
    const minCol = Math.max(0, Math.floor(state.camX / cellSize) - padCells);
    const maxCol = Math.min(
      cols - 1,
      Math.ceil((state.camX + state.widthCss / zoom) / cellSize) + padCells,
    );
    const minRow = Math.max(0, Math.floor(state.camY / cellSize) - padCells);
    const maxRow = Math.min(
      rows - 1,
      Math.ceil((state.camY + state.heightCss / zoom) / cellSize) + padCells,
    );

    const cutoffPx = MAP_FISHEYE_CUTOFF_R * radiusPx + cellPx * 0.75 + 8.0;
    const cutoffSq = cutoffPx * cutoffPx;
    const active1 = s1 > 0.001;
    const active2 = s2 > 0.001;
    const active3 = s3 > 0.001;

    let flatCount = 0;
    let warpedCount = 0;
    let shadowFlatCount = 0;
    let shadowWarpedCount = 0;

    if (isMorphing) {
      const emitShadows = morph > SHUFFLE_SHADOW_FADE_START;
      const pushInstance = (idx: number) => {
        let isWarped = false;
        if (hasFisheye) {
          const off = idx * INSTANCE_FLOATS;
          const { posT } = evalShuffleInstanceState(
            morph,
            this.masterInstanceBuf[off + STAGGER_OFFSET],
          );
          const col =
            this.masterInstanceBuf[off + EMBED_COL_OFFSET] +
            (this.masterInstanceBuf[off] -
              this.masterInstanceBuf[off + EMBED_COL_OFFSET]) *
              posT;
          const row =
            this.masterInstanceBuf[off + EMBED_ROW_OFFSET] +
            (this.masterInstanceBuf[off + 1] -
              this.masterInstanceBuf[off + EMBED_ROW_OFFSET]) *
              posT;
          const cx = ((col + 0.5) * cellSize - state.camX) * zoom;
          const cy = ((row + 0.5) * cellSize - state.camY) * zoom;
          if (active1) {
            const dx = cx - c1x;
            const dy = cy - c1y;
            if (dx * dx + dy * dy <= cutoffSq) isWarped = true;
          }
          if (!isWarped && active2) {
            const dx = cx - c2x;
            const dy = cy - c2y;
            if (dx * dx + dy * dy <= cutoffSq) isWarped = true;
          }
          if (!isWarped && active3) {
            const dx = cx - c3x;
            const dy = cy - c3y;
            if (dx * dx + dy * dy <= cutoffSq) isWarped = true;
          }
        }
        if (isWarped) {
          this.warpedIdxScratch[warpedCount++] = idx;
          if (emitShadows && this.exposedShadowFlags[idx] !== 0) {
            this.shadowWarpedIdxScratch[shadowWarpedCount++] = idx;
          }
        } else {
          this.flatIdxScratch[flatCount++] = idx;
          if (emitShadows && this.exposedShadowFlags[idx] !== 0) {
            this.shadowFlatIdxScratch[shadowFlatCount++] = idx;
          }
        }
      };

      for (let i = 0; i < this.fontCount; i++) {
        if (i === state.selectedIndex || i === state.hoveredIndex) continue;
        pushInstance(i);
      }
      if (state.selectedIndex >= 0 && state.selectedIndex < this.fontCount) {
        pushInstance(state.selectedIndex);
      }
      if (
        state.hoveredIndex >= 0 &&
        state.hoveredIndex < this.fontCount &&
        state.hoveredIndex !== state.selectedIndex
      ) {
        pushInstance(state.hoveredIndex);
      }
    } else {
      for (let r = minRow; r <= maxRow; r++) {
        const rowOff = r * cols;
        const cy = ((r + 0.5) * cellSize - state.camY) * zoom;
        for (let c = minCol; c <= maxCol; c++) {
          const idx = this.gridIndex[rowOff + c];
          if (idx < 0) continue;

          let isWarped = false;
          if (hasFisheye) {
            const cx = ((c + 0.5) * cellSize - state.camX) * zoom;
            if (active1) {
              const dx = cx - c1x;
              const dy = cy - c1y;
              if (dx * dx + dy * dy <= cutoffSq) isWarped = true;
            }
            if (!isWarped && active2) {
              const dx = cx - c2x;
              const dy = cy - c2y;
              if (dx * dx + dy * dy <= cutoffSq) isWarped = true;
            }
            if (!isWarped && active3) {
              const dx = cx - c3x;
              const dy = cy - c3y;
              if (dx * dx + dy * dy <= cutoffSq) isWarped = true;
            }
          }

          if (isWarped) {
            this.warpedIdxScratch[warpedCount++] = idx;
            if (this.exposedShadowFlags[idx] !== 0) {
              this.shadowWarpedIdxScratch[shadowWarpedCount++] = idx;
            }
          } else {
            this.flatIdxScratch[flatCount++] = idx;
            if (this.exposedShadowFlags[idx] !== 0) {
              this.shadowFlatIdxScratch[shadowFlatCount++] = idx;
            }
          }
        }
      }
    }

    const totalInstances =
      shadowFlatCount + shadowWarpedCount + flatCount + warpedCount;
    if (totalInstances === 0) {
      gl.bindVertexArray(null);
      return;
    }

    const offShadowFlat = 0;
    const offShadowWarped = offShadowFlat + shadowFlatCount;
    const offFlat = offShadowWarped + shadowWarpedCount;
    const offWarped = offFlat + flatCount;

    if (shadowFlatCount > 0) {
      this.packInstances(
        this.shadowFlatIdxScratch,
        shadowFlatCount,
        offShadowFlat,
      );
    }
    if (shadowWarpedCount > 0) {
      this.packInstances(
        this.shadowWarpedIdxScratch,
        shadowWarpedCount,
        offShadowWarped,
      );
    }
    if (flatCount > 0) {
      this.packInstances(this.flatIdxScratch, flatCount, offFlat);
    }
    if (warpedCount > 0) {
      this.packInstances(this.warpedIdxScratch, warpedCount, offWarped);
    }

    // Cycle through a 3-VBO ring so Metal/ANGLE never stalls waiting for the
    // previous frame's command buffer to finish reading the instance buffer.
    const activeVbo = this.frameInstanceVbos[this.frameVboRingIdx];
    this.frameVboRingIdx =
      (this.frameVboRingIdx + 1) % this.frameInstanceVbos.length;
    gl.bindBuffer(gl.ARRAY_BUFFER, activeVbo);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      this.frameInstanceBuf.subarray(0, totalInstances * INSTANCE_FLOATS),
    );

    const fisheyeByteOffset = this.fisheyeQuadIndexOffset * 2;

    // Pass 1: extruded prism bottom-right hard shadow (perimeter-only instances)
    if (shadowFlatCount > 0 || shadowWarpedCount > 0) {
      gl.uniform1f(this.uShadowPass, 1.0);
      if (shadowFlatCount > 0) {
        gl.uniform1f(this.uPassWarped, 0.0);
        this.bindInstanceOffset(offShadowFlat);
        gl.drawElementsInstanced(
          gl.TRIANGLES,
          this.flatShadowIndexCount,
          gl.UNSIGNED_SHORT,
          0,
          shadowFlatCount,
        );
      }
      if (shadowWarpedCount > 0) {
        gl.uniform1f(this.uPassWarped, 1.0);
        this.bindInstanceOffset(offShadowWarped);
        gl.drawElementsInstanced(
          gl.TRIANGLES,
          this.fisheyeShadowIndexCount,
          gl.UNSIGNED_SHORT,
          fisheyeByteOffset,
          shadowWarpedCount,
        );
      }
    }

    // Pass 2: zero-gap cells on top (flat 2-tri cells + curved 8x8 fisheye cells)
    gl.uniform1f(this.uShadowPass, 0.0);
    if (flatCount > 0) {
      gl.uniform1f(this.uPassWarped, 0.0);
      this.bindInstanceOffset(offFlat);
      gl.drawElementsInstanced(
        gl.TRIANGLES,
        this.flatQuadIndexCount,
        gl.UNSIGNED_SHORT,
        0,
        flatCount,
      );
    }
    if (warpedCount > 0) {
      gl.uniform1f(this.uPassWarped, 1.0);
      this.bindInstanceOffset(offWarped);
      if (morph <= 0.001) {
        gl.drawElementsInstanced(
          gl.TRIANGLES,
          this.flatQuadIndexCount,
          gl.UNSIGNED_SHORT,
          0,
          warpedCount,
        );
      } else {
        gl.drawElementsInstanced(
          gl.TRIANGLES,
          this.fisheyeQuadIndexCount,
          gl.UNSIGNED_SHORT,
          fisheyeByteOffset,
          warpedCount,
        );
      }
    }

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    if (this.baseAtlasTex) gl.deleteTexture(this.baseAtlasTex);
    if (this.hiResAtlasTex) gl.deleteTexture(this.hiResAtlasTex);
    gl.deleteTexture(this.badgeAtlasTex);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteBuffer(this.quadIbo);
    for (let i = 0; i < this.frameInstanceVbos.length; i++) {
      gl.deleteBuffer(this.frameInstanceVbos[i]);
    }
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
