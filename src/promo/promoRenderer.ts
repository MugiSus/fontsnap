import type { FontVariant } from '../types/font.ts';
import {
  buildCanvasFontShorthand,
  computeCellGlyphSize,
  drawCenteredCanvasText,
  getClusterAbbrev,
  resolveDisplayText,
} from '../components/specimenModel.ts';

const BASE_TILE_PX = 128;
const HIRES_TILE_PX = 256;
const ATLAS_TILES_PER_SIDE = 8; // 8x8 = 64 tiles per layer
const TILES_PER_LAYER = ATLAS_TILES_PER_SIDE * ATLAS_TILES_PER_SIDE;
const BASE_LAYER_PX = BASE_TILE_PX * ATLAS_TILES_PER_SIDE; // 1024
const HIRES_LAYER_PX = HIRES_TILE_PX * ATLAS_TILES_PER_SIDE; // 2048
const HIRES_LAYERS = 4; // 256 high-res slots
const RASTER_BUDGET_MS = 12.0;

// Cluster badge atlas: 16x8 = 128 slots of 64x64 R8 tiles
const BADGE_TILE_PX = 64;
const BADGE_COLS = 16;
const BADGE_ROWS = 8;
const BADGE_MAX_SLOTS = BADGE_COLS * BADGE_ROWS;
const BADGE_ATLAS_W = BADGE_TILE_PX * BADGE_COLS;
const BADGE_ATLAS_H = BADGE_TILE_PX * BADGE_ROWS;

// Center-cell full font name label texture (high-res crisp text strip)
const LABEL_TEX_W = 512;
const LABEL_TEX_H = 96;

// Opening title overlay texture ("ShuffleSnap × Google Fonts")
const TITLE_TEX_W = 1920;
const TITLE_TEX_H = 220;

const TITLE_VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;
uniform vec4 uRectNdc; // (left, top, right, bottom) in NDC

out vec2 vUv;

void main() {
  vec2 pos = vec2(mix(uRectNdc.x, uRectNdc.z, aPos.x), mix(uRectNdc.y, uRectNdc.w, aPos.y));
  gl_Position = vec4(pos, 0.0, 1.0);
  vUv = aPos;
}
`;

const TITLE_FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

uniform sampler2D uTitleTex;
uniform float uAlpha;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 tex = texture(uTitleTex, vUv);
  outColor = tex * uAlpha;
}
`;

// Subdivided cell mesh (10x10 quads) so cells curve smoothly under the fisheye lens
const CELL_SUBDIV = 10;

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Subdivided unit quad vertex position in [0, 1]^2
layout(location = 0) in vec2 aQuadPos;
// Per-instance static: (gridX, gridY, embedX, embedY)
layout(location = 1) in vec4 aPositions;
// Per-instance static: (fontIndex, clusterId, stagger)
layout(location = 2) in vec3 aMeta;
// Per-instance static: AHC JzCzhz cluster color (sRGB [0..1])
layout(location = 3) in vec3 aClusterColor;
// Per-instance dynamic: (hiResSlot, isFallback)
layout(location = 4) in vec2 aDynamicMeta;

uniform vec2 uResolution;
uniform vec2 uGridDims;
uniform vec2 uCamCenter; // in grid units
uniform float uCellPx;   // base cell size in output pixels
uniform float uMorph;    // 0 = embedding dots, 1 = ShuffleSnap grid
uniform float uLensStrength;
uniform float uLensRadius; // fraction of min(resolution)
uniform float uLensFalloff; // smaller = gentler, wider curve (0.55..1.6)
uniform vec2 uLensWorld; // in grid units
uniform float uLensMode; // 0 = curved radial fisheye, 1 = straight Cartesian Mac Dock, 2 = flat (off)

out vec2 vUv;
out vec2 vGlyphUv;
out float vFontIndex;
out float vClusterId;
out vec3 vClusterColor;
out float vHiResSlot;
out float vIsFallback;
out vec2 vCellSpan;
out float vGlyphPx;
out float vLocalMorph;
out float vLensBoost;

float easeInOutCubic(float x) {
  float c = clamp(x, 0.0, 1.0);
  return c < 0.5 ? 4.0 * c * c * c : 1.0 - pow(-2.0 * c + 2.0, 3.0) * 0.5;
}

vec2 applyLens(vec2 screenPos, vec2 lensCenterPx, float radiusPx, float k, float falloff, float mode) {
  if (mode > 1.5 || k <= 0.0005 || radiusPx <= 1.0) return screenPos;
  vec2 d = screenPos - lensCenterPx;
  if (mode > 0.5) {
    // 2D Cartesian Mac Dock / Table Lens: straight grid lines, gentle rational falloff
    vec2 u = d / radiusPx;
    vec2 factor = vec2(1.0) + vec2(k) / pow(vec2(1.0) + u * u, vec2(falloff));
    return lensCenterPx + d * factor;
  }
  // Curved radial optical fisheye with gentle rational falloff:
  // Preserves exact (1 + k) magnification at center while avoiding harsh pinch rings
  float r = length(d) / radiusPx;
  float factor = 1.0 + k / pow(1.0 + r * r, falloff);
  return lensCenterPx + d * factor;
}

void main() {
  // Per-instance staggered morph so dots sweep organically into grid positions
  float staggerSpan = 0.24;
  float localT = clamp((uMorph * (1.0 + staggerSpan) - aMeta.z * staggerSpan), 0.0, 1.0);
  float m = easeInOutCubic(localT);

  // Map normalized [0, 1] embedding cleanly onto the same footprint as the grid below the world-space title
  vec2 embedGrid = vec2(
    mix(uGridDims.x * 0.04, uGridDims.x * 0.96, aPositions.z),
    mix(uGridDims.y * 0.04, uGridDims.y * 0.96, aPositions.w)
  );
  vec2 targetGrid = aPositions.xy + vec2(0.5);
  vec2 cellCenterGrid = mix(embedGrid, targetGrid, m);

  // World-to-screen before fisheye
  vec2 viewCenter = uResolution * 0.5;
  vec2 cellCenterPx = viewCenter + (cellCenterGrid - uCamCenter) * uCellPx;
  vec2 lensCenterPx = viewCenter + (uLensWorld - uCamCenter) * uCellPx;

  // Refined delicate dot size in UMAP scatter mode -> full tile size in grid mode
  float dotPx = max(3.5, uCellPx * 0.22);
  float sizePx = mix(dotPx, uCellPx, smoothstep(0.15, 0.95, m));

  // Vertex position before fisheye
  vec2 flatPos = cellCenterPx + (aQuadPos - vec2(0.5)) * sizePx;

  float radiusPx = uLensRadius * min(uResolution.x, uResolution.y);
  float k = clamp(uLensStrength * 1.65, 0.0, 2.05);

  vec2 warpedPos = applyLens(flatPos, lensCenterPx, radiusPx, k, uLensFalloff, uLensMode);

  // Compute warped cell center and tightest isotropic inscribed square so font glyphs stay 100% unwarped
  float halfSize = sizePx * 0.5;
  vec2 warpedCenter = applyLens(cellCenterPx, lensCenterPx, radiusPx, k, uLensFalloff, uLensMode);
  vec2 wL = applyLens(cellCenterPx - vec2(halfSize, 0.0), lensCenterPx, radiusPx, k, uLensFalloff, uLensMode);
  vec2 wR = applyLens(cellCenterPx + vec2(halfSize, 0.0), lensCenterPx, radiusPx, k, uLensFalloff, uLensMode);
  vec2 wT = applyLens(cellCenterPx - vec2(0.0, halfSize), lensCenterPx, radiusPx, k, uLensFalloff, uLensMode);
  vec2 wB = applyLens(cellCenterPx + vec2(0.0, halfSize), lensCenterPx, radiusPx, k, uLensFalloff, uLensMode);
  float spanX = length(wR - wL);
  float spanY = length(wB - wT);
  float glyphBoxPx = max(4.0, min(spanX, spanY));
  vec2 glyphUv = (uLensMode > 1.5 || k <= 0.0005)
    ? aQuadPos
    : ((warpedPos - warpedCenter) / glyphBoxPx + vec2(0.5));

  float rc = length(cellCenterPx - lensCenterPx) / max(radiusPx, 1.0);
  float centerWeight = 1.0 / pow(1.0 + rc * rc, uLensFalloff);
  float lensBoost = (uLensMode > 1.5)
    ? 0.0
    : clamp(centerWeight * clamp(uLensStrength, 0.0, 1.2), 0.0, 1.0);

  vec2 ndc = (warpedPos / uResolution) * 2.0 - 1.0;
  ndc.y = -ndc.y;

  gl_Position = vec4(ndc, 0.0, 1.0);
  vUv = aQuadPos;
  vGlyphUv = glyphUv;
  vFontIndex = aMeta.x;
  vClusterId = aMeta.y;
  vClusterColor = aClusterColor;
  vHiResSlot = aDynamicMeta.x;
  vIsFallback = aDynamicMeta.y;
  vCellSpan = vec2(spanX, spanY);
  vGlyphPx = glyphBoxPx;
  vLocalMorph = m;
  vLensBoost = lensBoost;
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uBaseAtlas;
uniform sampler2DArray uHiResAtlas;
uniform sampler2D uBadgeAtlas;
uniform sampler2D uCenterLabelTex;
uniform float uAtlasTilesPerSide;
uniform float uTilesPerLayer;
uniform float uBaseTilePx;
uniform float uHiResTilePx;
uniform float uClusterAlpha;
uniform float uIntroFade;
uniform float uShowFontNames;
uniform float uCenterFontIndex;
uniform float uCenterLabelAlpha;

in vec2 vUv;
in vec2 vGlyphUv;
in float vFontIndex;
in float vClusterId;
in vec3 vClusterColor;
in float vHiResSlot;
in float vIsFallback;
in vec2 vCellSpan;
in float vGlyphPx;
in float vLocalMorph;
in float vLensBoost;

out vec4 outColor;

float sampleFromAtlas(
  sampler2DArray atlas,
  vec2 uv,
  float slotIdx,
  float tilePx,
  float physCellPx
) {
  float layer = floor(slotIdx / uTilesPerLayer);
  float local = slotIdx - layer * uTilesPerLayer;
  float tileY = floor(local / uAtlasTilesPerSide);
  float tileX = local - tileY * uAtlasTilesPerSide;

  float pad = 0.5 / tilePx;
  vec2 clampedUv = clamp(uv, vec2(pad), vec2(1.0 - pad));
  vec2 tileScale = vec2(1.0 / uAtlasTilesPerSide);
  vec2 baseUv = (vec2(tileX, tileY) + clampedUv) * tileScale;

  if (physCellPx < tilePx * 0.85) {
    float ratio = clamp(tilePx / max(physCellPx, 1.0), 1.0, 6.0);
    float stepUv = (0.35 * ratio / tilePx) * tileScale.x;
    float a0 = texture(atlas, vec3(baseUv + vec2( stepUv * 0.4,  stepUv), layer)).r;
    float a1 = texture(atlas, vec3(baseUv + vec2(-stepUv,  stepUv * 0.4), layer)).r;
    float a2 = texture(atlas, vec3(baseUv + vec2(-stepUv * 0.4, -stepUv), layer)).r;
    float a3 = texture(atlas, vec3(baseUv + vec2( stepUv, -stepUv * 0.4), layer)).r;
    return 0.25 * (a0 + a1 + a2 + a3);
  }

  return texture(atlas, vec3(baseUv, layer)).r;
}

float roundedBoxSdf(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

vec3 mixGamma(vec3 a, vec3 b, float t) {
  return sqrt(mix(a * a, b * b, t));
}

float sampleBadge(vec2 uv, float cid, float swatchPhys) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
  float bRow = floor(cid / 16.0);
  float bCol = cid - bRow * 16.0;
  float pad = 0.5 / 64.0;
  vec2 tileScale = vec2(1.0 / 16.0, 1.0 / 8.0);
  vec2 tileMin = (vec2(bCol, bRow) + vec2(pad)) * tileScale;
  vec2 tileMax = (vec2(bCol + 1.0, bRow + 1.0) - vec2(pad)) * tileScale;
  vec2 baseUv = clamp((vec2(bCol, bRow) + uv) * tileScale, tileMin, tileMax);
  if (swatchPhys < 64.0 * 0.85) {
    float ratio = clamp(64.0 / max(swatchPhys, 1.0), 1.0, 4.0);
    vec2 stepUv = (0.35 * ratio / 64.0) * tileScale;
    float a0 = texture(uBadgeAtlas, clamp(baseUv + vec2( stepUv.x * 0.4,  stepUv.y), tileMin, tileMax)).r;
    float a1 = texture(uBadgeAtlas, clamp(baseUv + vec2(-stepUv.x,  stepUv.y * 0.4), tileMin, tileMax)).r;
    float a2 = texture(uBadgeAtlas, clamp(baseUv + vec2(-stepUv.x * 0.4, -stepUv.y), tileMin, tileMax)).r;
    float a3 = texture(uBadgeAtlas, clamp(baseUv + vec2( stepUv.x, -stepUv.y * 0.4), tileMin, tileMax)).r;
    return 0.25 * (a0 + a1 + a2 + a3);
  }
  return texture(uBadgeAtlas, baseUv).r;
}

void main() {
  // Morph shape from circular dot (r = 0.5) -> sharp Swiss grid cell (r = 0.0)
  float shapeT = smoothstep(0.18, 0.92, vLocalMorph);
  float cornerRadius = mix(0.48, 0.0, shapeT);
  float halfExtent = mix(0.46, 0.50, shapeT);

  vec2 centeredUv = vUv - vec2(0.5);
  float sdf = roundedBoxSdf(centeredUv, vec2(halfExtent), cornerRadius);
  float sdfGrad = max(length(vec2(dFdx(sdf), dFdy(sdf))), 1e-5);
  float shapeMask = clamp(0.5 - sdf / sdfGrad, 0.0, 1.0);

  if (shapeMask < 0.004) {
    discard;
  }

  // Pure white scatter dot color -> dark charcoal tile surface
  vec3 dotColor = vec3(0.92, 0.93, 0.96);
  vec3 baseTileBg = vec3(0.105, 0.11, 0.125);
  // Subtle dark-mode cluster tint wash on the tile surface
  vec3 tintedTileBg = mix(baseTileBg, vClusterColor * 0.42 + baseTileBg * 0.58, 0.26 * uClusterAlpha);
  // Slight elevation brightness when magnified under the Dock/Fisheye lens
  tintedTileBg = mix(tintedTileBg, tintedTileBg + vec3(0.045), vLensBoost * 0.85);

  vec3 tileSurface = mix(dotColor, tintedTileBg, smoothstep(0.20, 0.78, vLocalMorph));

  // True Euclidean screen-space anti-aliased grid border so curved/diagonal lines stay uniform at all angles
  float borderReveal = smoothstep(0.55, 0.95, vLocalMorph);
  vec2 dUvDx = dFdx(vUv);
  vec2 dUvDy = dFdy(vUv);
  float pxPerU = inversesqrt(max(dUvDx.x * dUvDx.x + dUvDy.x * dUvDy.x, 1e-12));
  float pxPerV = inversesqrt(max(dUvDx.y * dUvDx.y + dUvDy.y * dUvDy.y, 1e-12));
  float distLeftPx = abs(vUv.x) * pxPerU;
  float distRightPx = abs(1.0 - vUv.x) * pxPerU;
  float distTopPx = abs(vUv.y) * pxPerV;
  float distBottomPx = abs(1.0 - vUv.y) * pxPerV;
  // Shared seam across adjacent cells: 0.65px..0.85px per side => ~1.3px..1.7px uniform anti-aliased hairline
  float halfBorderPx = mix(0.65, 0.85, vLensBoost);
  float borderLimit = halfBorderPx + 0.5;
  float covH = clamp(clamp(borderLimit - distLeftPx, 0.0, 1.0) + clamp(borderLimit - distRightPx, 0.0, 1.0), 0.0, 1.0);
  float covV = clamp(clamp(borderLimit - distTopPx, 0.0, 1.0) + clamp(borderLimit - distBottomPx, 0.0, 1.0), 0.0, 1.0);
  float borderMask = (1.0 - (1.0 - covH) * (1.0 - covV)) * borderReveal;

  vec3 borderColor = mix(
    vec3(0.24, 0.25, 0.30),
    mix(vec3(0.32, 0.34, 0.40), vClusterColor, 0.45 * uClusterAlpha),
    0.45 + 0.55 * vLensBoost
  );

  vec3 cellColor = tileSurface;

  // Signature FontSnap top-left cluster color swatch (with analytically anti-aliased edges)
  float minSpan = min(vCellSpan.x, vCellSpan.y);
  float swatchReveal = smoothstep(0.55, 0.98, vLocalMorph) * uClusterAlpha;
  float swatchRatio = mix(0.42, 0.24, smoothstep(14.0, 52.0, minSpan));
  float swatchSize = (minSpan >= 5.0) ? clamp(minSpan * swatchRatio, 2.5, 34.0) : 0.0;
  if (swatchReveal > 0.01 && swatchSize > 0.0) {
    vec2 safeSpan = max(vCellSpan, vec2(1.0));
    float swatchU1 = min(1.0, swatchSize / safeSpan.x);
    float swatchV1 = min(1.0, swatchSize / safeSpan.y);
    float covSwatchR = clamp((swatchU1 - vUv.x) * pxPerU + 0.5, 0.0, 1.0);
    float covSwatchB = clamp((swatchV1 - vUv.y) * pxPerV + 0.5, 0.0, 1.0);
    float swatchMask = covSwatchR * covSwatchB * swatchReveal;
    if (swatchMask > 0.004) {
      vec3 swatchColor = vClusterColor;
      if (swatchSize >= 15.0 && vClusterId >= 0.0 && vClusterId < 128.0) {
        vec2 badgeUv = vec2(vUv.x / max(swatchU1, 1e-5), vUv.y / max(swatchV1, 1e-5));
        float cid = floor(vClusterId + 0.5);
        float badgeAlpha = sampleBadge(badgeUv, cid, swatchSize);
        swatchColor = mix(swatchColor, vec3(1.0), badgeAlpha);
      }
      cellColor = mixGamma(cellColor, swatchColor, swatchMask);
    }
  }

  // Blend anti-aliased grid border cleanly on top of tile & swatch edges
  if (borderMask > 0.004) {
    cellColor = mixGamma(cellColor, borderColor, borderMask * 0.95);
  }

  // Sample unwarped font glyph (+ baked crisp full font name in bottom strip when cell is large enough)
  float glyphReveal = smoothstep(0.42, 0.92, vLocalMorph);
  if (
    glyphReveal > 0.005 &&
    vGlyphUv.x >= 0.0 &&
    vGlyphUv.x <= 1.0 &&
    vGlyphUv.y >= 0.0 &&
    vGlyphUv.y <= 1.0
  ) {
    float alpha = 0.0;
    if (vHiResSlot >= 0.0 && vGlyphPx >= uBaseTilePx * 0.72) {
      alpha = sampleFromAtlas(uHiResAtlas, vGlyphUv, vHiResSlot, uHiResTilePx, vGlyphPx);
    } else {
      alpha = sampleFromAtlas(uBaseAtlas, vGlyphUv, vFontIndex, uBaseTilePx, vGlyphPx);
    }
    float inNameStrip = smoothstep(0.71, 0.75, vGlyphUv.y);
    float nameLegibility = smoothstep(48.0, 84.0, vGlyphPx) * uShowFontNames;
    float stripFade = mix(1.0, nameLegibility, inNameStrip);

    float fallbackOpacity = vIsFallback > 0.5 ? 0.32 : 1.0;
    vec3 glyphColor = mix(vec3(0.92, 0.93, 0.96), vec3(1.0), vLensBoost);
    cellColor = mix(cellColor, glyphColor, alpha * stripFade * glyphReveal * fallbackOpacity);
  }

  float finalAlpha = shapeMask * uIntroFade;
  outColor = vec4(cellColor * finalAlpha, finalAlpha);
}
`;

export type PromoLensMode = 'fisheye' | 'dock' | 'flat';

export interface PromoRenderParams {
  widthPx: number;
  heightPx: number;
  camCenterX: number;
  camCenterY: number;
  zoomFactor: number;
  morph: number;
  clusterAlpha: number;
  lensStrength: number;
  lensRadius: number;
  lensFalloff: number;
  lensWorldX: number;
  lensWorldY: number;
  lensMode: PromoLensMode;
  introFade: number;
  /** Rollsign (回転幕) progress: 0 = UMAP/t-SNE, 1 = ShuffleSnap */
  titleRoll?: number;
  /** Initial embedding algorithm label on the left of the rollsign */
  titleStartWord?: 'UMAP' | 't-SNE';
  /** Whether to show the world-space title above the graph */
  showTitle?: boolean;
  /** Whether to show full font family names below magnified glyphs */
  showFontNames?: boolean;
  previewText: string;
  /** When true, finishes all dirty base + lens hi-res tiles synchronously before drawing */
  synchronousRaster?: boolean;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? 'unknown error';
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('Failed to create program');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) ?? 'unknown error';
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${info}`);
  }
  return prog;
}

function createAtlasTexture(
  gl: WebGL2RenderingContext,
  layerPx: number,
  layers: number,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('Failed to create texture');
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8, layerPx, layerPx, layers);
  return tex;
}

function buildSubdividedQuadVertices(subdiv: number): Float32Array {
  const verts: number[] = [];
  for (let y = 0; y < subdiv; y++) {
    const v0 = y / subdiv;
    const v1 = (y + 1) / subdiv;
    for (let x = 0; x < subdiv; x++) {
      const u0 = x / subdiv;
      const u1 = (x + 1) / subdiv;
      // Two triangles per sub-quad
      verts.push(u0, v0, u1, v0, u0, v1);
      verts.push(u1, v0, u1, v1, u0, v1);
    }
  }
  return new Float32Array(verts);
}

export class PromoWebGLRenderer {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private titleProgram: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private titleVao: WebGLVertexArrayObject;
  private titleQuadVbo: WebGLBuffer;
  private quadVbo: WebGLBuffer;
  private quadVertexCount: number;
  private staticInstanceVbo: WebGLBuffer;
  private dynamicInstanceVbo: WebGLBuffer;

  private uTitleRectNdc: WebGLUniformLocation | null;
  private uTitleTex: WebGLUniformLocation | null;
  private uTitleAlpha: WebGLUniformLocation | null;
  private titleTex: WebGLTexture;
  private titleCanvas: HTMLCanvasElement;
  private titleCtx: CanvasRenderingContext2D | null;
  private lastTitleRoll = -1;
  private lastTitleStartWord = '';

  private uResolution: WebGLUniformLocation | null;
  private uGridDims: WebGLUniformLocation | null;
  private uCamCenter: WebGLUniformLocation | null;
  private uCellPx: WebGLUniformLocation | null;
  private uMorph: WebGLUniformLocation | null;
  private uLensStrength: WebGLUniformLocation | null;
  private uLensRadius: WebGLUniformLocation | null;
  private uLensFalloff: WebGLUniformLocation | null;
  private uLensWorld: WebGLUniformLocation | null;
  private uLensMode: WebGLUniformLocation | null;
  private uBaseAtlas: WebGLUniformLocation | null;
  private uHiResAtlas: WebGLUniformLocation | null;
  private uBadgeAtlas: WebGLUniformLocation | null;
  private uCenterLabelTex: WebGLUniformLocation | null;
  private uAtlasTilesPerSide: WebGLUniformLocation | null;
  private uTilesPerLayer: WebGLUniformLocation | null;
  private uBaseTilePx: WebGLUniformLocation | null;
  private uHiResTilePx: WebGLUniformLocation | null;
  private uClusterAlpha: WebGLUniformLocation | null;
  private uIntroFade: WebGLUniformLocation | null;
  private uShowFontNames: WebGLUniformLocation | null;
  private uCenterFontIndex: WebGLUniformLocation | null;
  private uCenterLabelAlpha: WebGLUniformLocation | null;

  private baseAtlasTex: WebGLTexture | null = null;
  private baseAtlasLayers = 0;
  private hiResAtlasTex: WebGLTexture;
  private badgeAtlasTex: WebGLTexture;
  private centerLabelTex: WebGLTexture;

  private baseCtx: CanvasRenderingContext2D;
  private baseAlphaBuf: Uint8Array;
  private hiResCtx: CanvasRenderingContext2D | null = null;
  private hiResAlphaBuf: Uint8Array | null = null;
  private badgeCtx: CanvasRenderingContext2D;
  private badgeAlphaBuf: Uint8Array;
  private labelCtx: CanvasRenderingContext2D;
  private labelAlphaBuf: Uint8Array;
  private uploadedLabelFontIndex = -1;

  private hiResEnabled = false;
  private hiResTotalSlots = 0;
  private fonts: readonly FontVariant[] = [];
  private gridCols = 1;
  private gridRows = 1;
  private baseDirty: Uint8Array = new Uint8Array(0);
  private hiResDirty: Uint8Array = new Uint8Array(0);
  private hiResSlotOfFont: Int32Array = new Int32Array(0);
  private fontOfHiResSlot: Int32Array = new Int32Array(0);
  private hiResSlotLastUsed: Uint32Array = new Uint32Array(0);
  private freeHiResSlots: number[] = [];
  private dynamicBuf: Float32Array = new Float32Array(0);
  private dynamicDirty = false;
  private frameCounter = 0;
  private lastPreviewText = '';

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is not supported in this browser.');
    }
    this.gl = gl;
    this.program = createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);
    this.titleProgram = createProgram(
      gl,
      TITLE_VERTEX_SHADER_SRC,
      TITLE_FRAGMENT_SHADER_SRC,
    );

    const vao = gl.createVertexArray();
    const titleVao = gl.createVertexArray();
    const titleQuadVbo = gl.createBuffer();
    const quadVbo = gl.createBuffer();
    const staticVbo = gl.createBuffer();
    const dynamicVbo = gl.createBuffer();
    if (
      !vao ||
      !titleVao ||
      !titleQuadVbo ||
      !quadVbo ||
      !staticVbo ||
      !dynamicVbo
    ) {
      throw new Error('Failed to allocate WebGL2 buffers');
    }
    this.vao = vao;
    this.titleVao = titleVao;
    this.titleQuadVbo = titleQuadVbo;
    this.quadVbo = quadVbo;
    this.staticInstanceVbo = staticVbo;
    this.dynamicInstanceVbo = dynamicVbo;

    this.uTitleRectNdc = gl.getUniformLocation(this.titleProgram, 'uRectNdc');
    this.uTitleTex = gl.getUniformLocation(this.titleProgram, 'uTitleTex');
    this.uTitleAlpha = gl.getUniformLocation(this.titleProgram, 'uAlpha');

    gl.bindVertexArray(this.titleVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.titleQuadVbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    const titleTex = gl.createTexture();
    if (!titleTex) throw new Error('Failed to create title texture');
    gl.bindTexture(gl.TEXTURE_2D, titleTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.titleTex = titleTex;
    this.titleCanvas = document.createElement('canvas');
    this.titleCanvas.width = TITLE_TEX_W;
    this.titleCanvas.height = TITLE_TEX_H;
    this.titleCtx = this.titleCanvas.getContext('2d');
    this.uploadTitleOverlay(0, 'UMAP');

    const quadVerts = buildSubdividedQuadVertices(CELL_SUBDIV);
    this.quadVertexCount = quadVerts.length / 2;

    gl.bindVertexArray(this.vao);

    // Location 0: subdivided quad vertex
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Static per-instance: 10 floats (gridX, gridY, embedX, embedY, fontIdx, clusterId, stagger, r, g, b)
    const staticStride = 10 * 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.staticInstanceVbo);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, staticStride, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, staticStride, 4 * 4);
    gl.vertexAttribDivisor(2, 1);

    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, staticStride, 7 * 4);
    gl.vertexAttribDivisor(3, 1);

    // Dynamic per-instance: 2 floats (hiResSlot, isFallback)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynamicInstanceVbo);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 2, gl.FLOAT, false, 2 * 4, 0);
    gl.vertexAttribDivisor(4, 1);

    gl.bindVertexArray(null);

    this.uResolution = gl.getUniformLocation(this.program, 'uResolution');
    this.uGridDims = gl.getUniformLocation(this.program, 'uGridDims');
    this.uCamCenter = gl.getUniformLocation(this.program, 'uCamCenter');
    this.uCellPx = gl.getUniformLocation(this.program, 'uCellPx');
    this.uMorph = gl.getUniformLocation(this.program, 'uMorph');
    this.uLensStrength = gl.getUniformLocation(this.program, 'uLensStrength');
    this.uLensRadius = gl.getUniformLocation(this.program, 'uLensRadius');
    this.uLensFalloff = gl.getUniformLocation(this.program, 'uLensFalloff');
    this.uLensWorld = gl.getUniformLocation(this.program, 'uLensWorld');
    this.uLensMode = gl.getUniformLocation(this.program, 'uLensMode');
    this.uBaseAtlas = gl.getUniformLocation(this.program, 'uBaseAtlas');
    this.uHiResAtlas = gl.getUniformLocation(this.program, 'uHiResAtlas');
    this.uBadgeAtlas = gl.getUniformLocation(this.program, 'uBadgeAtlas');
    this.uCenterLabelTex = gl.getUniformLocation(
      this.program,
      'uCenterLabelTex',
    );
    this.uAtlasTilesPerSide = gl.getUniformLocation(
      this.program,
      'uAtlasTilesPerSide',
    );
    this.uTilesPerLayer = gl.getUniformLocation(this.program, 'uTilesPerLayer');
    this.uBaseTilePx = gl.getUniformLocation(this.program, 'uBaseTilePx');
    this.uHiResTilePx = gl.getUniformLocation(this.program, 'uHiResTilePx');
    this.uClusterAlpha = gl.getUniformLocation(this.program, 'uClusterAlpha');
    this.uIntroFade = gl.getUniformLocation(this.program, 'uIntroFade');
    this.uShowFontNames = gl.getUniformLocation(this.program, 'uShowFontNames');
    this.uCenterFontIndex = gl.getUniformLocation(
      this.program,
      'uCenterFontIndex',
    );
    this.uCenterLabelAlpha = gl.getUniformLocation(
      this.program,
      'uCenterLabelAlpha',
    );

    // Offscreen 2D canvases for glyph & badge rasterization
    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = BASE_TILE_PX;
    baseCanvas.height = BASE_TILE_PX;
    const baseCtx = baseCanvas.getContext('2d', { willReadFrequently: true });
    if (!baseCtx) throw new Error('Failed to create 2D base rasterizer');
    this.baseCtx = baseCtx;
    this.baseAlphaBuf = new Uint8Array(BASE_TILE_PX * BASE_TILE_PX);

    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = BADGE_TILE_PX;
    badgeCanvas.height = BADGE_TILE_PX;
    const badgeCtx = badgeCanvas.getContext('2d', { willReadFrequently: true });
    if (!badgeCtx) throw new Error('Failed to create 2D badge rasterizer');
    this.badgeCtx = badgeCtx;
    this.badgeAlphaBuf = new Uint8Array(BADGE_TILE_PX * BADGE_TILE_PX);

    const badgeTex = gl.createTexture();
    if (!badgeTex) throw new Error('Failed to create badge texture');
    gl.bindTexture(gl.TEXTURE_2D, badgeTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, BADGE_ATLAS_W, BADGE_ATLAS_H);
    this.badgeAtlasTex = badgeTex;

    const labelCanvas = document.createElement('canvas');
    labelCanvas.width = LABEL_TEX_W;
    labelCanvas.height = LABEL_TEX_H;
    const labelCtx = labelCanvas.getContext('2d', { willReadFrequently: true });
    if (!labelCtx) throw new Error('Failed to create 2D label rasterizer');
    this.labelCtx = labelCtx;
    this.labelAlphaBuf = new Uint8Array(LABEL_TEX_W * LABEL_TEX_H);

    const labelTex = gl.createTexture();
    if (!labelTex) throw new Error('Failed to create label texture');
    gl.bindTexture(gl.TEXTURE_2D, labelTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, LABEL_TEX_W, LABEL_TEX_H);
    this.centerLabelTex = labelTex;

    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.hiResEnabled = maxTexSize >= HIRES_LAYER_PX;
    this.hiResTotalSlots = this.hiResEnabled
      ? HIRES_LAYERS * TILES_PER_LAYER
      : 0;
    if (this.hiResEnabled) {
      this.hiResAtlasTex = createAtlasTexture(gl, HIRES_LAYER_PX, HIRES_LAYERS);
      const hiCanvas = document.createElement('canvas');
      hiCanvas.width = HIRES_TILE_PX;
      hiCanvas.height = HIRES_TILE_PX;
      this.hiResCtx = hiCanvas.getContext('2d', { willReadFrequently: true });
      this.hiResAlphaBuf = new Uint8Array(HIRES_TILE_PX * HIRES_TILE_PX);
    } else {
      this.hiResAtlasTex = createAtlasTexture(gl, 8, 1);
    }

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  setFonts(
    fonts: readonly FontVariant[],
    gridCols: number,
    gridRows: number,
  ): void {
    const gl = this.gl;
    this.fonts = fonts;
    this.gridCols = Math.max(1, gridCols);
    this.gridRows = Math.max(1, gridRows);
    const count = fonts.length;

    const staticData = new Float32Array(count * 10);
    for (let i = 0; i < count; i++) {
      const f = fonts[i];
      const color = f.clusterColor ?? [0.6, 0.6, 0.6];
      // Radial stagger from center so morph sweeps smoothly outward
      const dx = f.embedX - 0.5;
      const dy = f.embedY - 0.5;
      const distNorm = Math.min(1, Math.hypot(dx, dy) / 0.72);
      const off = i * 10;
      staticData[off] = f.gridX;
      staticData[off + 1] = f.gridY;
      staticData[off + 2] = f.embedX;
      staticData[off + 3] = f.embedY;
      staticData[off + 4] = i;
      staticData[off + 5] = f.clusterId;
      staticData[off + 6] = distNorm;
      staticData[off + 7] = color[0];
      staticData[off + 8] = color[1];
      staticData[off + 9] = color[2];
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, this.staticInstanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, staticData, gl.STATIC_DRAW);

    const neededLayers = Math.max(1, Math.ceil(count / TILES_PER_LAYER));
    if (!this.baseAtlasTex || neededLayers !== this.baseAtlasLayers) {
      if (this.baseAtlasTex) gl.deleteTexture(this.baseAtlasTex);
      this.baseAtlasTex = createAtlasTexture(gl, BASE_LAYER_PX, neededLayers);
      this.baseAtlasLayers = neededLayers;
    }

    this.baseDirty = new Uint8Array(count).fill(1);
    this.hiResDirty = new Uint8Array(count).fill(1);
    this.hiResSlotOfFont = new Int32Array(count).fill(-1);
    this.fontOfHiResSlot = new Int32Array(this.hiResTotalSlots).fill(-1);
    this.hiResSlotLastUsed = new Uint32Array(this.hiResTotalSlots);
    this.freeHiResSlots = Array.from(
      { length: this.hiResTotalSlots },
      (_, i) => this.hiResTotalSlots - 1 - i,
    );
    this.dynamicBuf = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      this.dynamicBuf[i * 2] = -1;
      this.dynamicBuf[i * 2 + 1] = 0;
    }
    this.dynamicDirty = true;
    this.uploadedLabelFontIndex = -1;

    this.uploadClusterBadges(fonts);
  }

  private uploadCenterLabel(fontIndex: number): void {
    if (fontIndex === this.uploadedLabelFontIndex) return;
    const font = this.fonts[fontIndex];
    if (!font) return;

    const ctx = this.labelCtx;
    const buf = this.labelAlphaBuf;
    ctx.clearRect(0, 0, LABEL_TEX_W, LABEL_TEX_H);
    ctx.fillStyle = '#000000';
    ctx.font = "500 52px 'Inter Variable', 'Inter', system-ui, sans-serif";
    drawCenteredCanvasText(
      ctx,
      font.family,
      LABEL_TEX_W * 0.5,
      LABEL_TEX_H * 0.5,
      LABEL_TEX_W * 0.94,
    );

    const pixels = ctx.getImageData(0, 0, LABEL_TEX_W, LABEL_TEX_H).data;
    for (let p = 0; p < buf.length; p++) {
      buf[p] = pixels[p * 4 + 3];
    }

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.centerLabelTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      LABEL_TEX_W,
      LABEL_TEX_H,
      gl.RED,
      gl.UNSIGNED_BYTE,
      buf,
    );
    this.uploadedLabelFontIndex = fontIndex;
  }

  refreshTitleOverlay(): void {
    const roll = this.lastTitleRoll >= 0 ? this.lastTitleRoll : 0;
    const word = this.lastTitleStartWord || 'UMAP';
    this.lastTitleRoll = -1;
    this.uploadTitleOverlay(roll, word);
  }

  /**
   * Renders the world-space header with a mechanical rollsign (回転幕) turn
   * on the left word (`UMAP` / `t-SNE` -> `ShuffleSnap`) followed by `× Google Fonts`.
   */
  private uploadTitleOverlay(roll: number, startWord: string): void {
    const quantizedRoll = Math.round(roll * 400) / 400;
    if (
      quantizedRoll === this.lastTitleRoll &&
      startWord === this.lastTitleStartWord
    ) {
      return;
    }
    this.lastTitleRoll = quantizedRoll;
    this.lastTitleStartWord = startWord;

    const ctx = this.titleCtx;
    if (!ctx) return;

    ctx.clearRect(0, 0, TITLE_TEX_W, TITLE_TEX_H);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    const endWord = 'ShuffleSnap';
    const crossText = ' × ';
    const rightText = 'Google Fonts';

    const fontStart =
      "400 96px 'Inter Variable', 'Inter', system-ui, sans-serif";
    const fontEnd = "700 96px 'Inter Variable', 'Inter', system-ui, sans-serif";
    const fontCross =
      "300 88px 'Inter Variable', 'Inter', system-ui, sans-serif";
    const fontRight =
      "400 96px 'Inter Variable', 'Inter', system-ui, sans-serif";

    ctx.font = fontStart;
    const wStart = ctx.measureText(startWord).width;
    ctx.font = fontEnd;
    const wEnd = ctx.measureText(endWord).width;
    const currentLeftW = wStart + (wEnd - wStart) * quantizedRoll;

    ctx.font = fontCross;
    const wCross = ctx.measureText(crossText).width;
    ctx.font = fontRight;
    const wRight = ctx.measureText(rightText).width;

    const totalW = currentLeftW + wCross + wRight;
    const startX = (TITLE_TEX_W - totalW) * 0.5;
    const cy = TITLE_TEX_H * 0.5;

    // Right-aligned edge of the left slot so `× Google Fonts` glides smoothly as width changes
    const leftSlotRightX = startX + currentLeftW;
    // Clean CSS overflow-clip style vertical slide with tight editorial gap between UMAP and ShuffleSnap
    const slotH = 100;
    const travelY = 100;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, cy - slotH * 0.5, leftSlotRightX + 12, slotH);
    ctx.clip();

    ctx.textAlign = 'right';

    // Outgoing word (`UMAP` in Regular 400) slides straight down out of the clip window
    if (quantizedRoll < 0.995) {
      const outY = cy + quantizedRoll * travelY;
      ctx.font = fontStart;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.fillText(startWord, leftSlotRightX, outY);
    }

    // Incoming word (`ShuffleSnap` in Bold 700) slides straight down tightly behind it
    if (quantizedRoll > 0.005) {
      const inY = cy - (1 - quantizedRoll) * travelY;
      ctx.font = fontEnd;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
      ctx.fillText(endWord, leftSlotRightX, inY);
    }

    ctx.restore();

    // Draw static `× Google Fonts` anchored immediately to the right of the rollsign slot
    ctx.textAlign = 'left';
    let x = leftSlotRightX;
    ctx.font = fontCross;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.fillText(crossText, x, cy - 4);
    x += wCross;

    ctx.font = fontRight;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    ctx.fillText(rightText, x, cy);

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.titleTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      this.titleCanvas,
    );
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
  }

  invalidateAll(): void {
    this.baseDirty.fill(1);
    this.hiResDirty.fill(1);
  }

  invalidateFont(fontIndex: number): void {
    if (fontIndex < 0 || fontIndex >= this.fonts.length) return;
    this.baseDirty[fontIndex] = 1;
    this.hiResDirty[fontIndex] = 1;
  }

  private uploadClusterBadges(fonts: readonly FontVariant[]): void {
    const gl = this.gl;
    const seen = new Set<number>();
    const ctx = this.badgeCtx;
    const buf = this.badgeAlphaBuf;

    gl.bindTexture(gl.TEXTURE_2D, this.badgeAtlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    for (let i = 0; i < fonts.length; i++) {
      const f = fonts[i];
      const cid = f.clusterId;
      if (cid < 0 || cid >= BADGE_MAX_SLOTS || seen.has(cid)) continue;
      seen.add(cid);

      const abbrev = getClusterAbbrev(f.clusterLabel);
      ctx.clearRect(0, 0, BADGE_TILE_PX, BADGE_TILE_PX);
      if (abbrev) {
        ctx.fillStyle = '#000000';
        ctx.font = "700 38px 'Libertinus Sans', Georgia, ui-serif, serif";
        drawCenteredCanvasText(
          ctx,
          abbrev,
          BADGE_TILE_PX * 0.5,
          BADGE_TILE_PX * 0.5,
        );
      }

      const pixels = ctx.getImageData(0, 0, BADGE_TILE_PX, BADGE_TILE_PX).data;
      for (let p = 0; p < buf.length; p++) {
        buf[p] = pixels[p * 4 + 3];
      }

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

  private rasterizeTile(
    font: FontVariant,
    previewText: string,
    ctx: CanvasRenderingContext2D,
    alphaBuf: Uint8Array,
    tilePx: number,
  ): void {
    const displayText = resolveDisplayText(previewText, font);
    const glyphSize = computeCellGlyphSize(tilePx, displayText);

    ctx.clearRect(0, 0, tilePx, tilePx);
    ctx.globalAlpha = 1.0;
    ctx.fillStyle = '#000000';
    ctx.font = buildCanvasFontShorthand(font, glyphSize);
    drawCenteredCanvasText(
      ctx,
      displayText,
      tilePx * 0.5,
      tilePx * 0.44,
      displayText.length > 2 ? tilePx * 0.86 : undefined,
    );

    // Bake crisp, readable full font family name into the bottom strip of every tile
    const nameFontPx = Math.max(11, Math.round(tilePx * 0.122));
    ctx.globalAlpha = 0.88;
    ctx.font = `500 ${nameFontPx}px 'Inter Variable', 'Inter', system-ui, sans-serif`;
    drawCenteredCanvasText(
      ctx,
      font.family,
      tilePx * 0.5,
      tilePx * 0.85,
      tilePx * 0.88,
    );
    ctx.globalAlpha = 1.0;

    const data = ctx.getImageData(0, 0, tilePx, tilePx).data;
    for (let i = 0; i < alphaBuf.length; i++) {
      alphaBuf[i] = data[i * 4 + 3];
    }
  }

  private uploadBaseTile(fontIndex: number, previewText: string): void {
    if (!this.baseAtlasTex) return;
    const font = this.fonts[fontIndex];
    if (!font) return;

    this.rasterizeTile(
      font,
      previewText,
      this.baseCtx,
      this.baseAlphaBuf,
      BASE_TILE_PX,
    );

    const gl = this.gl;
    const layer = Math.floor(fontIndex / TILES_PER_LAYER);
    const local = fontIndex - layer * TILES_PER_LAYER;
    const tileY = Math.floor(local / ATLAS_TILES_PER_SIDE);
    const tileX = local - tileY * ATLAS_TILES_PER_SIDE;

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.baseAtlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      tileX * BASE_TILE_PX,
      tileY * BASE_TILE_PX,
      layer,
      BASE_TILE_PX,
      BASE_TILE_PX,
      1,
      gl.RED,
      gl.UNSIGNED_BYTE,
      this.baseAlphaBuf,
    );
    this.baseDirty[fontIndex] = 0;
  }

  private ensureHiResSlot(fontIndex: number, previewText: string): void {
    if (!this.hiResEnabled || !this.hiResCtx || !this.hiResAlphaBuf) return;
    let slot = this.hiResSlotOfFont[fontIndex];
    if (slot >= 0) {
      this.hiResSlotLastUsed[slot] = this.frameCounter;
      if (!this.hiResDirty[fontIndex]) return;
    } else {
      if (this.freeHiResSlots.length > 0) {
        slot = this.freeHiResSlots.pop()!;
      } else {
        // Evict LRU slot
        let oldestSlot = 0;
        let oldestFrame = this.hiResSlotLastUsed[0];
        for (let s = 1; s < this.hiResTotalSlots; s++) {
          if (this.hiResSlotLastUsed[s] < oldestFrame) {
            oldestFrame = this.hiResSlotLastUsed[s];
            oldestSlot = s;
          }
        }
        slot = oldestSlot;
        const prevFont = this.fontOfHiResSlot[slot];
        if (prevFont >= 0) {
          this.hiResSlotOfFont[prevFont] = -1;
          this.dynamicBuf[prevFont * 2] = -1;
        }
      }
      this.hiResSlotOfFont[fontIndex] = slot;
      this.fontOfHiResSlot[slot] = fontIndex;
      this.hiResSlotLastUsed[slot] = this.frameCounter;
      this.dynamicBuf[fontIndex * 2] = slot;
      this.dynamicDirty = true;
    }

    const font = this.fonts[fontIndex];
    if (!font) return;
    this.rasterizeTile(
      font,
      previewText,
      this.hiResCtx,
      this.hiResAlphaBuf,
      HIRES_TILE_PX,
    );

    const gl = this.gl;
    const layer = Math.floor(slot / TILES_PER_LAYER);
    const local = slot - layer * TILES_PER_LAYER;
    const tileY = Math.floor(local / ATLAS_TILES_PER_SIDE);
    const tileX = local - tileY * ATLAS_TILES_PER_SIDE;

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hiResAtlasTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      tileX * HIRES_TILE_PX,
      tileY * HIRES_TILE_PX,
      layer,
      HIRES_TILE_PX,
      HIRES_TILE_PX,
      1,
      gl.RED,
      gl.UNSIGNED_BYTE,
      this.hiResAlphaBuf,
    );
    this.hiResDirty[fontIndex] = 0;
  }

  /**
   * Synchronously rasterizes all dirty base tiles (called once before recording
   * so every frame has 100% crisp glyphs with zero progressive pop-in).
   */
  flushAllBaseTiles(previewText: string): void {
    for (let i = 0; i < this.fonts.length; i++) {
      if (this.baseDirty[i]) {
        this.uploadBaseTile(i, previewText);
      }
    }
  }

  render(params: PromoRenderParams): boolean {
    const gl = this.gl;
    if (!this.baseAtlasTex || this.fonts.length === 0) return false;

    if (params.previewText !== this.lastPreviewText) {
      this.lastPreviewText = params.previewText;
      this.invalidateAll();
    }

    this.frameCounter++;

    const { widthPx, heightPx } = params;
    const canvas = gl.canvas as HTMLCanvasElement;
    if (canvas.width !== widthPx || canvas.height !== heightPx) {
      canvas.width = widthPx;
      canvas.height = heightPx;
    }

    // Compute base cellPx so that zoomFactor = 1.0 fills the frame boldly with tight, balanced vertical margins
    const padFactor = 0.92;
    const fitCellPx = Math.min(
      (widthPx * padFactor) / this.gridCols,
      (heightPx * padFactor) / (this.gridRows + 4.5),
    );
    const cellPx = fitCellPx * params.zoomFactor;

    // Budgeted rasterization: prioritize cells near the fisheye lens for hi-res,
    // and steadily fill dirty base tiles across the grid
    const syncRaster = Boolean(params.synchronousRaster);
    const t0 = performance.now();
    let hasPendingWork = false;

    // 1. Hi-res tiles near lens focus when lens is active
    if (this.hiResEnabled && params.lensStrength > 0.05) {
      const hiRadiusGrid = 6.5;
      for (let i = 0; i < this.fonts.length; i++) {
        const f = this.fonts[i];
        const dx = f.gridX + 0.5 - params.lensWorldX;
        const dy = f.gridY + 0.5 - params.lensWorldY;
        if (dx * dx + dy * dy <= hiRadiusGrid * hiRadiusGrid) {
          if (this.hiResSlotOfFont[i] < 0 || this.hiResDirty[i]) {
            this.ensureHiResSlot(i, params.previewText);
            if (!syncRaster && performance.now() - t0 > RASTER_BUDGET_MS) {
              hasPendingWork = true;
              break;
            }
          } else {
            this.hiResSlotLastUsed[this.hiResSlotOfFont[i]] = this.frameCounter;
          }
        }
      }
    }

    // 2. Base tiles
    if (!hasPendingWork) {
      for (let i = 0; i < this.fonts.length; i++) {
        if (this.baseDirty[i]) {
          this.uploadBaseTile(i, params.previewText);
          if (!syncRaster && performance.now() - t0 > RASTER_BUDGET_MS) {
            hasPendingWork = true;
            break;
          }
        }
      }
    }

    if (this.dynamicDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynamicInstanceVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.dynamicBuf, gl.DYNAMIC_DRAW);
      this.dynamicDirty = false;
    }

    gl.viewport(0, 0, widthPx, heightPx);
    // Dark charcoal background (#111115)
    gl.clearColor(0.067, 0.069, 0.082, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.baseAtlasTex);
    gl.uniform1i(this.uBaseAtlas, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hiResAtlasTex);
    gl.uniform1i(this.uHiResAtlas, 1);

    // Find the single font cell closest to the lens center for subtle full-name labeling
    let centerFontIndex = -1;
    let centerLabelAlpha = 0.0;
    if (params.morph > 0.92 && params.lensStrength > 0.12) {
      let bestIdx = -1;
      let bestDistSq = Infinity;
      for (let i = 0; i < this.fonts.length; i++) {
        const f = this.fonts[i];
        const dx = f.gridX + 0.5 - params.lensWorldX;
        const dy = f.gridY + 0.5 - params.lensWorldY;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = i;
        }
      }
      const dist = Math.sqrt(bestDistSq);
      if (bestIdx >= 0 && dist < 0.65) {
        centerFontIndex = bestIdx;
        const distFade = Math.max(0, Math.min(1, (0.65 - dist) / 0.35));
        const lensFade = Math.max(
          0,
          Math.min(1, (params.lensStrength - 0.12) / 0.35),
        );
        centerLabelAlpha = distFade * lensFade;
        this.uploadCenterLabel(bestIdx);
      }
    }

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.badgeAtlasTex);
    gl.uniform1i(this.uBadgeAtlas, 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.centerLabelTex);
    gl.uniform1i(this.uCenterLabelTex, 3);

    gl.uniform2f(this.uResolution, widthPx, heightPx);
    gl.uniform2f(this.uGridDims, this.gridCols, this.gridRows);
    gl.uniform2f(this.uCamCenter, params.camCenterX, params.camCenterY);
    gl.uniform1f(this.uCellPx, cellPx);
    gl.uniform1f(this.uMorph, params.morph);
    gl.uniform1f(this.uLensStrength, params.lensStrength);
    gl.uniform1f(this.uLensRadius, params.lensRadius);
    gl.uniform1f(this.uLensFalloff, params.lensFalloff);
    gl.uniform2f(this.uLensWorld, params.lensWorldX, params.lensWorldY);
    gl.uniform1f(
      this.uLensMode,
      params.lensMode === 'flat' ? 2.0 : params.lensMode === 'dock' ? 1.0 : 0.0,
    );
    gl.uniform1f(this.uAtlasTilesPerSide, ATLAS_TILES_PER_SIDE);
    gl.uniform1f(this.uTilesPerLayer, TILES_PER_LAYER);
    gl.uniform1f(this.uBaseTilePx, BASE_TILE_PX);
    gl.uniform1f(this.uHiResTilePx, HIRES_TILE_PX);
    gl.uniform1f(this.uClusterAlpha, params.clusterAlpha);
    gl.uniform1f(this.uIntroFade, params.introFade);
    gl.uniform1f(
      this.uShowFontNames,
      params.showFontNames === false ? 0.0 : 1.0,
    );
    gl.uniform1f(this.uCenterFontIndex, centerFontIndex);
    gl.uniform1f(this.uCenterLabelAlpha, centerLabelAlpha);

    gl.drawArraysInstanced(
      gl.TRIANGLES,
      0,
      this.quadVertexCount,
      this.fonts.length,
    );

    gl.bindVertexArray(null);

    // Draw world-space title (`UMAP / t-SNE` --rollsign--> `ShuffleSnap × Google Fonts`)
    // pinned directly above the graph so it moves & zooms naturally with the camera!
    if (params.showTitle !== false) {
      const roll = params.titleRoll ?? 1.0;
      const startWord = params.titleStartWord ?? 'UMAP';
      this.uploadTitleOverlay(roll, startWord);

      const titleWorldX = this.gridCols * 0.5;
      const titleWorldY = -3.0; // Clean 3-cell spacing above row 0 of the grid
      const titleWidthGrid = 44;
      const drawW = titleWidthGrid * cellPx;
      const drawH = drawW * (TITLE_TEX_H / TITLE_TEX_W);

      const viewCenterX = widthPx * 0.5;
      const viewCenterY = heightPx * 0.5;
      const screenCx = viewCenterX + (titleWorldX - params.camCenterX) * cellPx;
      const screenCy = viewCenterY + (titleWorldY - params.camCenterY) * cellPx;

      // Skip draw if completely scrolled outside viewport
      if (
        screenCy + drawH * 0.5 >= 0 &&
        screenCy - drawH * 0.5 <= heightPx &&
        screenCx + drawW * 0.5 >= 0 &&
        screenCx - drawW * 0.5 <= widthPx
      ) {
        const x0 = ((screenCx - drawW * 0.5) / widthPx) * 2 - 1;
        const x1 = ((screenCx + drawW * 0.5) / widthPx) * 2 - 1;
        const yTop = 1 - ((screenCy - drawH * 0.5) / heightPx) * 2;
        const yBot = 1 - ((screenCy + drawH * 0.5) / heightPx) * 2;

        gl.useProgram(this.titleProgram);
        gl.bindVertexArray(this.titleVao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.titleTex);
        gl.uniform1i(this.uTitleTex, 0);
        gl.uniform4f(this.uTitleRectNdc, x0, yTop, x1, yBot);
        gl.uniform1f(this.uTitleAlpha, params.introFade);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.bindVertexArray(null);
      }
    }

    return hasPendingWork;
  }

  dispose(): void {
    const gl = this.gl;
    if (this.baseAtlasTex) gl.deleteTexture(this.baseAtlasTex);
    gl.deleteTexture(this.hiResAtlasTex);
    gl.deleteTexture(this.badgeAtlasTex);
    gl.deleteTexture(this.centerLabelTex);
    gl.deleteTexture(this.titleTex);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteBuffer(this.titleQuadVbo);
    gl.deleteBuffer(this.staticInstanceVbo);
    gl.deleteBuffer(this.dynamicInstanceVbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteVertexArray(this.titleVao);
    gl.deleteProgram(this.program);
    gl.deleteProgram(this.titleProgram);
  }
}
