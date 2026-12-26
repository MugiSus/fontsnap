import type { FontVariant } from '../types/font.ts';
import {
  buildCanvasFontShorthand,
  computeCellGlyphSize,
  drawCenteredCanvasText,
  getClusterAbbrev,
  resolveDisplayText,
} from '../components/specimenModel.ts';
import {
  MAP_FISHEYE_CUTOFF_R,
  MAP_FISHEYE_K_SCALE,
  MAP_FISHEYE_MAX_K,
} from './fisheyeMath.ts';

const BASE_TILE_PX = 128;
const HIRES_TILE_PX = 256;
const ATLAS_TILES_PER_SIDE = 8; // 8x8 = 64 tiles per layer
const TILES_PER_LAYER = ATLAS_TILES_PER_SIDE * ATLAS_TILES_PER_SIDE;
const BASE_LAYER_PX = BASE_TILE_PX * ATLAS_TILES_PER_SIDE; // 1024
const HIRES_LAYER_PX = HIRES_TILE_PX * ATLAS_TILES_PER_SIDE; // 2048
const HIRES_LAYERS = 4; // 4 * 64 = 256 high-res 256px slots (16 MB VRAM)
const HIRES_THRESHOLD_PHYS_PX = 136;
const RASTER_BUDGET_MS = 10.0;

const STATIC_INSTANCE_FLOATS = 8;
const STATIC_INSTANCE_STRIDE = STATIC_INSTANCE_FLOATS * 4;

const GLSL_FISHEYE_K_SCALE = MAP_FISHEYE_K_SCALE.toFixed(4);
const GLSL_FISHEYE_MAX_K = MAP_FISHEYE_MAX_K.toFixed(4);
const GLSL_FISHEYE_CUTOFF_R = MAP_FISHEYE_CUTOFF_R.toFixed(4);
const GLSL_FISHEYE_CUTOFF_R_SQ = (
  MAP_FISHEYE_CUTOFF_R * MAP_FISHEYE_CUTOFF_R
).toFixed(4);

// Cluster badge atlas: 16x8 = 128 slots of 64x64 R8 tiles (512 KB VRAM)
const BADGE_TILE_PX = 64;
const BADGE_COLS = 16;
const BADGE_ROWS = 8;
const BADGE_MAX_SLOTS = BADGE_COLS * BADGE_ROWS;
const BADGE_ATLAS_W = BADGE_TILE_PX * BADGE_COLS; // 1024
const BADGE_ATLAS_H = BADGE_TILE_PX * BADGE_ROWS; // 512

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Subdivided unit quad vertices (TRIANGLES): [0, 1]^2
layout(location = 0) in vec2 aQuadPos;
// Per-instance static: (gridX, gridY)
layout(location = 1) in vec2 aGridPos;
// Per-instance static: (fontIndex, borderFlags, clusterId)
// borderFlags: bit 0 = drawLeft (no left neighbor), bit 1 = drawTop (no top neighbor)
layout(location = 2) in vec3 aFontMeta;
// Per-instance static: AHC JzCzhz cluster color (sRGB [0..1])
layout(location = 3) in vec3 aClusterColor;
// Per-instance dynamic: (hiResSlot, isFallback)
layout(location = 4) in vec2 aDynamicMeta;

uniform vec2 uResolution;
uniform float uDpr;
uniform vec2 uCam;
uniform float uZoom;
uniform float uCellSize;
uniform float uShadowPass;
uniform float uFisheyeStrength;
uniform float uFisheyeRadiusPx;
uniform float uFisheyeFalloff;
uniform vec2 uFisheyeCenter;
uniform float uFisheye2Strength;
uniform vec2 uFisheye2Center;

out vec2 vUv;
out vec2 vGlyphUv;
out float vFontIndex;
out float vBorderFlags;
out float vClusterId;
out vec3 vClusterColor;
out float vHiResSlot;
out float vIsFallback;
out float vCellPx;
out float vGlyphPx;

float evalFisheyeWeight(float r, float k, float falloff) {
  if (k <= 0.0005 || r >= ${GLSL_FISHEYE_CUTOFF_R}) return 0.0;
  float r2 = r * r;
  float t = 1.0 - r2 / ${GLSL_FISHEYE_CUTOFF_R_SQ};
  return (k / pow(1.0 + r2, falloff)) * t * t;
}

vec2 applyDualFisheye(
  vec2 pos,
  float radiusPx,
  float k1,
  vec2 c1,
  float k2,
  vec2 c2,
  float falloff
) {
  float kCap = max(k1, k2);
  if (kCap <= 0.0005 || radiusPx <= 1.0) return pos;
  vec2 d1 = pos - c1;
  vec2 d2 = pos - c2;
  float r1 = length(d1) / radiusPx;
  float r2 = length(d2) / radiusPx;
  float w1 = evalFisheyeWeight(r1, k1, falloff);
  float w2 = evalFisheyeWeight(r2, k2, falloff);
  float wSum = w1 + w2;
  if (wSum <= 0.00001) return pos;
  float scale = max(w1, w2) / wSum;
  return pos + scale * (d1 * w1 + d2 * w2);
}

void main() {
  float cellPx = uCellSize * uZoom;
  bool isShadow = uShadowPass > 0.5;
  float shadowOffset = isShadow
    ? (cellPx >= 16.0 ? 4.0 : max(1.0, floor(cellPx * 0.25)))
    : 0.0;
  vec2 cellOrigin = (aGridPos * uCellSize - uCam) * uZoom;
  vec2 rawOrigin = cellOrigin + vec2(shadowOffset);

  float k1 = clamp(uFisheyeStrength * ${GLSL_FISHEYE_K_SCALE}, 0.0, ${GLSL_FISHEYE_MAX_K});
  float k2 = clamp(uFisheye2Strength * ${GLSL_FISHEYE_K_SCALE}, 0.0, ${GLSL_FISHEYE_MAX_K});
  bool hasFisheye = k1 > 0.001 || k2 > 0.001;
  float cullMargin = hasFisheye ? max(uResolution.x, uResolution.y) * 0.35 : 0.0;

  // Frustum culling in vertex shader
  if (
    cellOrigin.x + cellPx + shadowOffset < -cullMargin ||
    cellOrigin.y + cellPx + shadowOffset < -cullMargin ||
    cellOrigin.x > uResolution.x + cullMargin ||
    cellOrigin.y > uResolution.y + cullMargin
  ) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vec2(0.0);
    vGlyphUv = vec2(0.0);
    vFontIndex = -1.0;
    vBorderFlags = 0.0;
    vClusterId = -1.0;
    vClusterColor = vec3(0.0);
    vHiResSlot = -1.0;
    vIsFallback = 0.0;
    vCellPx = 0.0;
    vGlyphPx = 0.0;
    return;
  }

  bool isFrontTopRight = isShadow && aQuadPos.x > 1.5;
  bool isFrontBottomLeft = isShadow && aQuadPos.y > 1.5;

  vec2 screenPos;
  vec2 glyphUv;
  float effCellPx;
  float glyphBoxPx;
  if (hasFisheye) {
    float radiusPx = max(uFisheyeRadiusPx, 1.0);
    vec2 flatPos = isFrontTopRight
      ? cellOrigin + vec2(cellPx, 0.0)
      : (isFrontBottomLeft
        ? cellOrigin + vec2(0.0, cellPx)
        : rawOrigin + aQuadPos * cellPx);
    screenPos = applyDualFisheye(
      flatPos,
      radiusPx,
      k1,
      uFisheyeCenter,
      k2,
      uFisheye2Center,
      uFisheyeFalloff
    );

    if (isShadow) {
      effCellPx = cellPx;
      glyphBoxPx = cellPx;
      glyphUv = vec2(0.0);
    } else {
      // Compute warped cell center and tightest isotropic inscribed square so glyphs stay 100% unwarped
      vec2 cellCenter = rawOrigin + vec2(cellPx * 0.5);
      float halfCell = cellPx * 0.5;
      vec2 warpedCenter = applyDualFisheye(cellCenter, radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, uFisheyeFalloff);
      vec2 wL = applyDualFisheye(cellCenter - vec2(halfCell, 0.0), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, uFisheyeFalloff);
      vec2 wR = applyDualFisheye(cellCenter + vec2(halfCell, 0.0), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, uFisheyeFalloff);
      vec2 wT = applyDualFisheye(cellCenter - vec2(0.0, halfCell), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, uFisheyeFalloff);
      vec2 wB = applyDualFisheye(cellCenter + vec2(0.0, halfCell), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, uFisheyeFalloff);
      float spanX = length(wR - wL);
      float spanY = length(wB - wT);
      effCellPx = max(spanX, spanY);
      glyphBoxPx = max(4.0, min(spanX, spanY));
      glyphUv = (screenPos - warpedCenter) / glyphBoxPx + vec2(0.5);
    }
  } else {
    // Snap cell boundaries to physical device pixels to eliminate seams
    vec2 p0 = floor(rawOrigin * uDpr + 0.5) / uDpr;
    vec2 p1 = floor((rawOrigin + vec2(cellPx)) * uDpr + 0.5) / uDpr;
    if (isFrontTopRight) {
      vec2 f0 = floor(cellOrigin * uDpr + 0.5) / uDpr;
      vec2 f1 = floor((cellOrigin + vec2(cellPx)) * uDpr + 0.5) / uDpr;
      screenPos = vec2(f1.x, f0.y);
    } else if (isFrontBottomLeft) {
      vec2 f0 = floor(cellOrigin * uDpr + 0.5) / uDpr;
      vec2 f1 = floor((cellOrigin + vec2(cellPx)) * uDpr + 0.5) / uDpr;
      screenPos = vec2(f0.x, f1.y);
    } else {
      screenPos = mix(p0, p1, aQuadPos);
    }
    effCellPx = p1.x - p0.x;
    glyphBoxPx = effCellPx;
    glyphUv = aQuadPos;
  }

  vec2 ndc = (screenPos / uResolution) * 2.0 - 1.0;
  ndc.y = -ndc.y;

  gl_Position = vec4(ndc, 0.0, 1.0);
  vUv = aQuadPos;
  vGlyphUv = glyphUv;
  vFontIndex = aFontMeta.x;
  vBorderFlags = aFontMeta.y;
  vClusterId = aFontMeta.z;
  vClusterColor = aClusterColor;
  vHiResSlot = aDynamicMeta.x;
  vIsFallback = aDynamicMeta.y;
  vCellPx = effCellPx;
  vGlyphPx = glyphBoxPx;
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uBaseAtlas;
uniform sampler2DArray uHiResAtlas;
uniform sampler2D uBadgeAtlas;
uniform float uDpr;
uniform float uSelectedIndex;
uniform float uSelectedClusterId;
uniform float uHoveredIndex;
uniform float uKeyboardFocus;
uniform float uShadowPass;
uniform float uAtlasTilesPerSide;
uniform float uTilesPerLayer;
uniform float uBaseTilePx;
uniform float uHiResTilePx;
uniform float uFisheyeStrength;
uniform float uFisheye2Strength;

in vec2 vUv;
in vec2 vGlyphUv;
in float vFontIndex;
in float vBorderFlags;
in float vClusterId;
in vec3 vClusterColor;
in float vHiResSlot;
in float vIsFallback;
in float vCellPx;
in float vGlyphPx;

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

  // Minification filter: 4-tap RGSS supersampling scaled to physical pixel ratio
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

void main() {
  if (uShadowPass > 0.5) {
    outColor = vec4(vec3(0.6902), 1.0);
    return;
  }

  bool isSelected = abs(vFontIndex - uSelectedIndex) < 0.5;
  bool isHovered = !isSelected && abs(vFontIndex - uHoveredIndex) < 0.5;
  bool isFallback = vIsFallback > 0.5;
  bool hasActiveCluster = uSelectedClusterId >= 0.0;
  bool isDimmed =
    !isSelected &&
    hasActiveCluster &&
    abs(vClusterId - uSelectedClusterId) >= 0.5;
  float clusterSwatchOpacity = isDimmed ? 0.1 : 1.0;
  float clusterGlyphOpacity = isDimmed ? 0.75 : 1.0;
  float fallbackOpacity = isFallback ? (isSelected ? 0.5 : 0.16) : 1.0;
  float swatchOpacity = min(clusterSwatchOpacity, fallbackOpacity);
  float glyphOpacity = min(clusterGlyphOpacity, fallbackOpacity);

  vec3 bg = isSelected ? vec3(0.0) : (isHovered ? vec3(0.949) : vec3(1.0));
  vec3 fg = isSelected ? vec3(1.0) : vec3(0.0);
  vec3 borderColor = vec3(0.6902);

  // Crisp 1px borders: right & bottom on every cell, plus left/top wherever there is no adjacent cell
  float dprSafe = max(uDpr, 1.0);
  vec2 localPx = vUv * vCellPx;
  vec2 localPhys = localPx * dprSafe;
  float cellPhys = vCellPx * dprSafe;
  float phys1 = max(1.0, floor(1.0 * dprSafe + 0.5));
  int flags = int(vBorderFlags + 0.5);
  bool drawLeft = (flags & 1) != 0;
  bool drawTop = (flags & 2) != 0;

  float fisheyeBorderMask = 0.0;
  bool onBorder = false;
  if (uFisheyeStrength > 0.001 || uFisheye2Strength > 0.001) {
    vec2 fw = max(fwidth(vUv), vec2(1e-5));
    float minEdgePx = min((1.0 - vUv.x) / fw.x, (1.0 - vUv.y) / fw.y);
    if (drawLeft) minEdgePx = min(minEdgePx, vUv.x / fw.x);
    if (drawTop) minEdgePx = min(minEdgePx, vUv.y / fw.y);
    fisheyeBorderMask = 1.0 - smoothstep(phys1 - 0.5, phys1 + 0.5, minEdgePx);
  } else {
    onBorder =
      localPhys.x >= cellPhys - phys1 ||
      localPhys.y >= cellPhys - phys1 ||
      (drawLeft && localPhys.x < phys1) ||
      (drawTop && localPhys.y < phys1);
  }

  // Crisp 2px keyboard focus ring on top of cell borders (WCAG 2.4.7)
  if (isHovered && uKeyboardFocus > 0.5) {
    float ring = 2.0;
    bool onFocusRing =
      localPx.x < ring ||
      localPx.y < ring ||
      localPx.x >= vCellPx - ring ||
      localPx.y >= vCellPx - ring;
    if (onFocusRing) {
      outColor = vec4(vec3(0.0), 1.0);
      return;
    }
  }

  if (!isSelected && onBorder) {
    outColor = vec4(borderColor, 1.0);
    return;
  }

  // Bold solid AHC cluster color square at top-left corner with white Libertinus Sans 2-letter badge.
  // Stays a modest 25% across normal zoom (44px..128px, capped at 32px), and only rises to 50% on deep zoom-out (< 44px).
  float borderCss = phys1 / dprSafe;
  float swatchLeft = (!isSelected && drawLeft) ? borderCss : 0.0;
  float swatchTop = (!isSelected && drawTop) ? borderCss : 0.0;
  float swatchRatio = mix(0.50, 0.25, smoothstep(12.0, 44.0, vCellPx));
  float swatchSize = (vCellPx >= 4.0)
    ? clamp(vCellPx * swatchRatio, 2.0, 32.0)
    : 0.0;
  vec3 cellBg = bg;
  if (
    swatchSize > 0.0 &&
    localPx.x >= swatchLeft &&
    localPx.x < swatchLeft + swatchSize &&
    localPx.y >= swatchTop &&
    localPx.y < swatchTop + swatchSize
  ) {
    vec3 swatchColor = mix(bg, vClusterColor, swatchOpacity);
    if (swatchSize >= 16.0 && vClusterId >= 0.0 && vClusterId < 128.0) {
      vec2 badgeUv = (localPx - vec2(swatchLeft, swatchTop)) / swatchSize;
      float cid = floor(vClusterId + 0.5);
      float bRow = floor(cid / 16.0);
      float bCol = cid - bRow * 16.0;
      vec2 atlasUv = vec2((bCol + badgeUv.x) / 16.0, (bRow + badgeUv.y) / 8.0);
      float badgeAlpha = texture(uBadgeAtlas, atlasUv).r;
      // Keep white badge text crisp even on dimmed (0.1) swatches
      swatchColor = mix(swatchColor, vec3(1.0), badgeAlpha);
    }
    cellBg = swatchColor;
  }

  float physCellPx = vGlyphPx * max(uDpr, 1.0);
  float alpha = 0.0;

  if (
    vGlyphUv.x >= 0.0 &&
    vGlyphUv.x <= 1.0 &&
    vGlyphUv.y >= 0.0 &&
    vGlyphUv.y <= 1.0
  ) {
    if (vHiResSlot >= 0.0 && physCellPx >= uBaseTilePx) {
      alpha = sampleFromAtlas(
        uHiResAtlas,
        vGlyphUv,
        vHiResSlot,
        uHiResTilePx,
        physCellPx
      );
    } else {
      alpha = sampleFromAtlas(
        uBaseAtlas,
        vGlyphUv,
        vFontIndex,
        uBaseTilePx,
        physCellPx
      );
    }
  }

  vec3 finalColor = mix(cellBg, fg, alpha * glyphOpacity);
  if (!isSelected && fisheyeBorderMask > 0.004) {
    finalColor = mix(finalColor, borderColor, fisheyeBorderMask);
  }
  outColor = vec4(finalColor, 1.0);
}
`;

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
  fisheyeStrength?: number;
  fisheyeRadiusPx?: number;
  fisheyeFalloff?: number;
  fisheyeCenterX?: number;
  fisheyeCenterY?: number;
  fisheye2Strength?: number;
  fisheye2CenterX?: number;
  fisheye2CenterY?: number;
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
 * and per-cell AHC cluster color indicators in the top-left corner.
 */
export class WebGLFontMapRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly quadVbo: WebGLBuffer;
  private readonly staticInstanceVbo: WebGLBuffer;
  private readonly hiResSlotVbo: WebGLBuffer;

  private baseAtlasTex: WebGLTexture | null = null;
  private baseAtlasLayers = 0;

  private readonly hiResEnabled: boolean;
  private hiResAtlasTex: WebGLTexture | null = null;
  private readonly hiResTotalSlots: number;
  private readonly badgeAtlasTex: WebGLTexture;
  private readonly badgeCtx: CanvasRenderingContext2D;
  private readonly badgeAlphaBuf = new Uint8Array(
    BADGE_TILE_PX * BADGE_TILE_PX,
  );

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
  private readonly uShadowPass: WebGLUniformLocation | null;
  private readonly uAtlasTilesPerSide: WebGLUniformLocation | null;
  private readonly uTilesPerLayer: WebGLUniformLocation | null;
  private readonly uBaseTilePx: WebGLUniformLocation | null;
  private readonly uHiResTilePx: WebGLUniformLocation | null;
  private readonly uFisheyeStrength: WebGLUniformLocation | null;
  private readonly uFisheyeRadiusPx: WebGLUniformLocation | null;
  private readonly uFisheyeFalloff: WebGLUniformLocation | null;
  private readonly uFisheyeCenter: WebGLUniformLocation | null;
  private readonly uFisheye2Strength: WebGLUniformLocation | null;
  private readonly uFisheye2Center: WebGLUniformLocation | null;
  private readonly quadVertexCount: number;
  private readonly shadowVertexCount: number;

  // Reusable single offscreen rasterizers
  private readonly baseCtx: CanvasRenderingContext2D;
  private readonly baseAlphaBuf = new Uint8Array(BASE_TILE_PX * BASE_TILE_PX);
  private readonly hiResCtx: CanvasRenderingContext2D | null;
  private readonly hiResAlphaBuf: Uint8Array | null;

  // Per-font state
  private fontCount = 0;
  private currentPreviewText = '';
  private baseDirty = new Uint8Array(0);

  // Hi-res LRU upgrade state
  private frameCounter = 0;
  private hiResSlotOfFont = new Int32Array(0);
  private hiResDirty = new Uint8Array(0);
  private hiResSlotFloatBuf = new Float32Array(0);
  private fontOfHiResSlot = new Int32Array(0);
  private hiResSlotLastUsed = new Uint32Array(0);
  private freeHiResSlots: number[] = [];

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.program = createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);

    const vao = gl.createVertexArray();
    const quadVbo = gl.createBuffer();
    const staticInstanceVbo = gl.createBuffer();
    const hiResSlotVbo = gl.createBuffer();
    if (!vao || !quadVbo || !staticInstanceVbo || !hiResSlotVbo) {
      throw new Error('Failed to allocate WebGL2 buffers');
    }
    this.vao = vao;
    this.quadVbo = quadVbo;
    this.staticInstanceVbo = staticInstanceVbo;
    this.hiResSlotVbo = hiResSlotVbo;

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
    this.uShadowPass = gl.getUniformLocation(this.program, 'uShadowPass');
    this.uAtlasTilesPerSide = gl.getUniformLocation(
      this.program,
      'uAtlasTilesPerSide',
    );
    this.uTilesPerLayer = gl.getUniformLocation(this.program, 'uTilesPerLayer');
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

    gl.bindVertexArray(this.vao);

    const subdiv = 6;
    const verts: number[] = [];
    for (let y = 0; y < subdiv; y++) {
      const v0 = y / subdiv;
      const v1 = (y + 1) / subdiv;
      for (let x = 0; x < subdiv; x++) {
        const u0 = x / subdiv;
        const u1 = (x + 1) / subdiv;
        verts.push(u0, v0, u1, v0, u0, v1);
        verts.push(u1, v0, u1, v1, u0, v1);
      }
    }
    this.quadVertexCount = verts.length / 2;
    // Append 2 triangles for extruded prism shadow corners in Pass 1:
    // (2, 0) maps to front top-right corner; (0, 2) maps to front bottom-left corner.
    verts.push(2, 0, 1, 0, 0, 0);
    verts.push(0, 2, 0, 0, 0, 1);
    this.shadowVertexCount = verts.length / 2;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Static per-instance stride = 8 floats (32 bytes): [gridX, gridY, fontIndex, borderFlags, clusterId, r, g, b]
    gl.bindBuffer(gl.ARRAY_BUFFER, this.staticInstanceVbo);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, STATIC_INSTANCE_STRIDE, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STATIC_INSTANCE_STRIDE, 8);
    gl.vertexAttribDivisor(2, 1);

    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, STATIC_INSTANCE_STRIDE, 20);
    gl.vertexAttribDivisor(3, 1);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.hiResSlotVbo);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(4, 1);

    gl.bindVertexArray(null);

    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = BASE_TILE_PX;
    baseCanvas.height = BASE_TILE_PX;
    const baseCtx = baseCanvas.getContext('2d', { willReadFrequently: true });
    if (!baseCtx) throw new Error('Failed to create base offscreen 2D context');
    this.baseCtx = baseCtx;

    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = BADGE_TILE_PX;
    badgeCanvas.height = BADGE_TILE_PX;
    const badgeCtx = badgeCanvas.getContext('2d', { willReadFrequently: true });
    if (!badgeCtx) {
      throw new Error('Failed to create badge offscreen 2D context');
    }
    this.badgeCtx = badgeCtx;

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
      this.hiResCtx = null;
      this.hiResAlphaBuf = null;
    }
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

    const instanceData = new Float32Array(count * STATIC_INSTANCE_FLOATS);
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

      const borderFlags = (hasLeftNeighbor ? 0 : 1) | (hasTopNeighbor ? 0 : 2);
      const color = f.clusterColor ?? [0, 0, 0];

      const off = i * STATIC_INSTANCE_FLOATS;
      instanceData[off] = col;
      instanceData[off + 1] = row;
      instanceData[off + 2] = i;
      instanceData[off + 3] = borderFlags;
      instanceData[off + 4] = f.clusterId;
      instanceData[off + 5] = color[0];
      instanceData[off + 6] = color[1];
      instanceData[off + 7] = color[2];
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, this.staticInstanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, instanceData, gl.STATIC_DRAW);

    const neededLayers = Math.max(1, Math.ceil(count / TILES_PER_LAYER));
    if (!this.baseAtlasTex || neededLayers !== this.baseAtlasLayers) {
      if (this.baseAtlasTex) gl.deleteTexture(this.baseAtlasTex);
      this.baseAtlasTex = createAtlasTexture(gl, BASE_LAYER_PX, neededLayers);
      this.baseAtlasLayers = neededLayers;
    }

    this.baseDirty = new Uint8Array(count).fill(1);
    this.hiResSlotOfFont = new Int32Array(count).fill(-1);
    this.hiResDirty = new Uint8Array(count).fill(1);
    this.hiResSlotFloatBuf = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      this.hiResSlotFloatBuf[i * 2] = -1;
      this.hiResSlotFloatBuf[i * 2 + 1] = 0;
    }
    this.fontOfHiResSlot = new Int32Array(this.hiResTotalSlots).fill(-1);
    this.hiResSlotLastUsed = new Uint32Array(this.hiResTotalSlots);
    this.freeHiResSlots = Array.from(
      { length: this.hiResTotalSlots },
      (_, i) => this.hiResTotalSlots - 1 - i,
    );

    gl.bindBuffer(gl.ARRAY_BUFFER, this.hiResSlotVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.hiResSlotFloatBuf, gl.DYNAMIC_DRAW);

    this.uploadClusterBadges(fonts);
  }

  refreshClusterBadges(fonts: readonly FontVariant[]): void {
    this.uploadClusterBadges(fonts);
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
        ctx.letterSpacing = '-0.06em';
        drawCenteredCanvasText(
          ctx,
          abbrev,
          BADGE_TILE_PX / 2,
          BADGE_TILE_PX / 2,
        );
        ctx.letterSpacing = '0px';
      }

      const rgba = ctx.getImageData(0, 0, BADGE_TILE_PX, BADGE_TILE_PX).data;
      for (let p = 0; p < buf.length; p++) {
        buf[p] = rgba[p * 4 + 3];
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

  setPreviewText(previewText: string): void {
    const trimmed = previewText.trim();
    if (trimmed !== this.currentPreviewText) {
      this.currentPreviewText = trimmed;
      this.baseDirty.fill(1);
      this.hiResDirty.fill(1);
      // Clear stale fallback flags until the new text is measured
      let mutated = false;
      for (let i = 0; i < this.fontCount; i++) {
        if (this.hiResSlotFloatBuf[i * 2 + 1] !== 0) {
          this.hiResSlotFloatBuf[i * 2 + 1] = 0;
          mutated = true;
        }
      }
      if (mutated) {
        this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.hiResSlotVbo);
        this.gl.bufferSubData(this.gl.ARRAY_BUFFER, 0, this.hiResSlotFloatBuf);
      }
    }
  }

  invalidateFontIndex(fontIndex: number): void {
    if (fontIndex >= 0 && fontIndex < this.baseDirty.length) {
      this.baseDirty[fontIndex] = 1;
      this.hiResDirty[fontIndex] = 1;
    }
  }

  invalidateAll(): void {
    this.baseDirty.fill(1);
    this.hiResDirty.fill(1);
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
        this.hiResSlotFloatBuf[evictedFont * 2] = -1;
        this.hiResDirty[evictedFont] = 1;
      }
    }

    this.hiResSlotOfFont[fontIndex] = slot;
    this.hiResSlotFloatBuf[fontIndex * 2] = slot;
    this.fontOfHiResSlot[slot] = fontIndex;
    this.hiResSlotLastUsed[slot] = currentFrame;
    return slot;
  }

  uploadVisibleDirtyGlyphs(
    fonts: readonly FontVariant[],
    visibleIndices: readonly number[],
    physCellPx: number,
    isFontReady: (font: FontVariant, displayText: string) => boolean,
    isFontFallback: (font: FontVariant, displayText: string) => boolean,
  ): boolean {
    if (!this.baseAtlasTex || visibleIndices.length === 0) return false;

    const gl = this.gl;
    const rawPreview = this.currentPreviewText;
    const wantHiRes =
      this.hiResEnabled &&
      this.hiResCtx !== null &&
      this.hiResAlphaBuf !== null &&
      physCellPx >= HIRES_THRESHOLD_PHYS_PX;

    const currentFrame = ++this.frameCounter;
    if (wantHiRes) {
      for (let i = 0; i < visibleIndices.length; i++) {
        const slot = this.hiResSlotOfFont[visibleIndices[i]];
        if (slot >= 0) this.hiResSlotLastUsed[slot] = currentFrame;
      }
    }

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    const start = performance.now();
    let uploaded = 0;
    let hasMore = false;
    let hiResSlotsMutated = false;

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.baseAtlasTex);

    for (let i = 0; i < visibleIndices.length; i++) {
      const idx = visibleIndices[i];
      if (this.baseDirty[idx] === 0) continue;

      if (uploaded >= 4 && performance.now() - start >= RASTER_BUDGET_MS) {
        hasMore = true;
        break;
      }

      const font = fonts[idx];
      if (!font) continue;
      const cellText = resolveDisplayText(rawPreview, font);
      const baseFontSize = computeCellGlyphSize(BASE_TILE_PX, cellText);
      const ready = isFontReady(font, cellText);
      const fallbackVal = ready && isFontFallback(font, cellText) ? 1 : 0;
      if (this.hiResSlotFloatBuf[idx * 2 + 1] !== fallbackVal) {
        this.hiResSlotFloatBuf[idx * 2 + 1] = fallbackVal;
        hiResSlotsMutated = true;
      }
      this.rasterizeAndUploadTile(
        this.baseCtx,
        this.baseAlphaBuf,
        BASE_TILE_PX,
        font,
        font.weight,
        idx,
        cellText,
        baseFontSize,
        ready,
      );
      this.baseDirty[idx] = 0;
      uploaded++;
    }

    if (
      !hasMore &&
      wantHiRes &&
      this.hiResAtlasTex &&
      this.hiResCtx &&
      this.hiResAlphaBuf
    ) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hiResAtlasTex);

      for (let i = 0; i < visibleIndices.length; i++) {
        const idx = visibleIndices[i];
        const hasSlot = this.hiResSlotOfFont[idx] >= 0;
        if (hasSlot && this.hiResDirty[idx] === 0) continue;

        if (uploaded >= 2 && performance.now() - start >= RASTER_BUDGET_MS) {
          hasMore = true;
          break;
        }

        const font = fonts[idx];
        if (!font) continue;
        const prevSlot = this.hiResSlotOfFont[idx];
        const slot = this.acquireHiResSlot(idx, currentFrame);
        if (slot < 0) break;
        if (slot !== prevSlot) hiResSlotsMutated = true;

        const cellText = resolveDisplayText(rawPreview, font);
        const hiFontSize = computeCellGlyphSize(HIRES_TILE_PX, cellText);
        this.rasterizeAndUploadTile(
          this.hiResCtx,
          this.hiResAlphaBuf,
          HIRES_TILE_PX,
          font,
          font.weight,
          slot,
          cellText,
          hiFontSize,
          isFontReady(font, cellText),
        );
        this.hiResDirty[idx] = 0;
        uploaded++;
      }
    }

    if (hiResSlotsMutated) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.hiResSlotVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.hiResSlotFloatBuf);
    }

    return hasMore;
  }

  private rasterizeAndUploadTile(
    ctx: CanvasRenderingContext2D,
    alphaBuf: Uint8Array,
    tilePx: number,
    font: FontVariant,
    effectiveWeight: number,
    slotIndex: number,
    displayText: string,
    fontSize: number,
    ready: boolean,
  ): void {
    ctx.clearRect(0, 0, tilePx, tilePx);
    ctx.globalAlpha = ready ? 1.0 : 0.16;
    ctx.fillStyle = '#000000';

    // Scale down fontSize if extreme ascenders/descenders or wide swashes would clip tile bounds
    let fittedFontSize = fontSize;
    ctx.font = buildCanvasFontShorthand(font, fittedFontSize, effectiveWeight);
    const probe = ctx.measureText(displayText);
    const inkH = probe.actualBoundingBoxAscent + probe.actualBoundingBoxDescent;
    const inkW = probe.actualBoundingBoxLeft + probe.actualBoundingBoxRight;
    const maxInkH = tilePx * 0.84;
    const maxInkW = tilePx * 0.86;
    if (
      (Number.isFinite(inkH) && inkH > maxInkH) ||
      (displayText.length <= 2 && Number.isFinite(inkW) && inkW > maxInkW)
    ) {
      const scaleH = inkH > maxInkH ? maxInkH / inkH : 1;
      const scaleW =
        displayText.length <= 2 && inkW > maxInkW ? maxInkW / inkW : 1;
      fittedFontSize = Math.max(
        8,
        Math.floor(fittedFontSize * Math.min(scaleH, scaleW)),
      );
      ctx.font = buildCanvasFontShorthand(
        font,
        fittedFontSize,
        effectiveWeight,
      );
    }

    const cx = tilePx / 2;
    const cy = tilePx / 2;
    drawCenteredCanvasText(
      ctx,
      displayText,
      cx,
      cy,
      displayText.length > 2 ? tilePx - Math.round(tilePx * 0.12) : undefined,
    );
    ctx.globalAlpha = 1.0;

    const rgba = ctx.getImageData(0, 0, tilePx, tilePx).data;
    for (let p = 0; p < alphaBuf.length; p++) {
      alphaBuf[p] = rgba[p * 4 + 3];
    }

    const layer = Math.floor(slotIndex / TILES_PER_LAYER);
    const local = slotIndex - layer * TILES_PER_LAYER;
    const tileY = Math.floor(local / ATLAS_TILES_PER_SIDE);
    const tileX = local - tileY * ATLAS_TILES_PER_SIDE;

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
    gl.uniform1f(this.uHoveredIndex, state.hoveredIndex);
    gl.uniform1f(this.uKeyboardFocus, state.keyboardFocus ? 1.0 : 0.0);
    gl.uniform1f(this.uAtlasTilesPerSide, ATLAS_TILES_PER_SIDE);
    gl.uniform1f(this.uTilesPerLayer, TILES_PER_LAYER);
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

    // Pass 1: extruded prism bottom-right hard shadow in border color (#B0B0B0)
    gl.uniform1f(this.uShadowPass, 1.0);
    gl.drawArraysInstanced(
      gl.TRIANGLES,
      0,
      this.shadowVertexCount,
      this.fontCount,
    );

    // Pass 2: zero-gap cells on top (naturally occludes all interior shadow overlaps)
    gl.uniform1f(this.uShadowPass, 0.0);
    gl.drawArraysInstanced(
      gl.TRIANGLES,
      0,
      this.quadVertexCount,
      this.fontCount,
    );

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    if (this.baseAtlasTex) gl.deleteTexture(this.baseAtlasTex);
    if (this.hiResAtlasTex) gl.deleteTexture(this.hiResAtlasTex);
    gl.deleteTexture(this.badgeAtlasTex);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteBuffer(this.staticInstanceVbo);
    gl.deleteBuffer(this.hiResSlotVbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
