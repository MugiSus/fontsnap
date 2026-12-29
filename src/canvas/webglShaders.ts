import {
  MAP_FISHEYE_CUTOFF_R,
  MAP_FISHEYE_K_SCALE,
  MAP_FISHEYE_MAX_K,
} from './fisheyeMath.ts';

const GLSL_FISHEYE_K_SCALE = MAP_FISHEYE_K_SCALE.toFixed(4);
const GLSL_FISHEYE_MAX_K = MAP_FISHEYE_MAX_K.toFixed(4);
const GLSL_FISHEYE_CUTOFF_R = MAP_FISHEYE_CUTOFF_R.toFixed(4);
const GLSL_FISHEYE_CUTOFF_R_SQ = (
  MAP_FISHEYE_CUTOFF_R * MAP_FISHEYE_CUTOFF_R
).toFixed(4);

export const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Subdivided unit quad vertices (TRIANGLES): [0, 1]^2
layout(location = 0) in vec2 aQuadPos;
// Per-instance static: (gridX, gridY)
layout(location = 1) in vec2 aGridPos;
// Per-instance static: (fontIndex, borderFlags, clusterId)
// borderFlags: bit 0 = outerLeft, bit 1 = outerTop, bit 2 = outerRight, bit 3 = outerBottom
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
uniform float uPassWarped;
uniform float uFisheyeStrength;
uniform float uFisheyeRadiusPx;
uniform float uFisheyeFalloff;
uniform vec2 uFisheyeCenter;
uniform float uFisheye2Strength;
uniform vec2 uFisheye2Center;
uniform float uFisheye3Strength;
uniform vec2 uFisheye3Center;

out vec2 vUv;
out vec2 vGlyphUv;
out float vFontIndex;
out float vBorderFlags;
out float vClusterId;
out vec3 vClusterColor;
out float vHiResSlot;
out float vIsFallback;
out vec2 vCellSpan;
out float vGlyphPx;

float evalFisheyeWeight(float r, float k, float falloff) {
  if (k <= 0.0005 || r >= ${GLSL_FISHEYE_CUTOFF_R}) return 0.0;
  float r2 = r * r;
  float t = 1.0 - r2 / ${GLSL_FISHEYE_CUTOFF_R_SQ};
  return (k / pow(1.0 + r2, falloff)) * t * t;
}

vec2 applyTriFisheye(
  vec2 pos,
  float radiusPx,
  float k1,
  vec2 c1,
  float k2,
  vec2 c2,
  float k3,
  vec2 c3,
  float falloff
) {
  float kCap = max(max(k1, k2), k3);
  if (kCap <= 0.0005 || radiusPx <= 1.0) return pos;
  vec2 d1 = pos - c1;
  vec2 d2 = pos - c2;
  vec2 d3 = pos - c3;
  float w1 = k1 > 0.0005 ? evalFisheyeWeight(length(d1) / radiusPx, k1, falloff) : 0.0;
  float w2 = k2 > 0.0005 ? evalFisheyeWeight(length(d2) / radiusPx, k2, falloff) : 0.0;
  float w3 = k3 > 0.0005 ? evalFisheyeWeight(length(d3) / radiusPx, k3, falloff) : 0.0;
  float wSum = w1 + w2 + w3;
  if (wSum <= 0.00001) return pos;
  float scale = max(max(w1, w2), w3) / wSum;
  return pos + scale * (d1 * w1 + d2 * w2 + d3 * w3);
}

void computeWarpedGlyphFrame(
  vec2 flatCenter,
  float baseSizePx,
  float radiusPx,
  float k1,
  vec2 c1,
  float k2,
  vec2 c2,
  float k3,
  vec2 c3,
  float falloff,
  out vec2 outCenter,
  out vec2 outSpan,
  out float outGlyphBoxPx
) {
  float halfSpan = baseSizePx * 0.5;
  vec2 wL = applyTriFisheye(flatCenter - vec2(halfSpan, 0.0), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wR = applyTriFisheye(flatCenter + vec2(halfSpan, 0.0), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wT = applyTriFisheye(flatCenter - vec2(0.0, halfSpan), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wB = applyTriFisheye(flatCenter + vec2(0.0, halfSpan), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wTL = applyTriFisheye(flatCenter + vec2(-halfSpan, -halfSpan), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wTR = applyTriFisheye(flatCenter + vec2( halfSpan, -halfSpan), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wBL = applyTriFisheye(flatCenter + vec2(-halfSpan,  halfSpan), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 wBR = applyTriFisheye(flatCenter + vec2( halfSpan,  halfSpan), radiusPx, k1, c1, k2, c2, k3, c3, falloff);
  vec2 dX = wR - wL;
  vec2 dY = wB - wT;
  outSpan = vec2(length(dX), length(dY));
  outCenter = 0.125 * (wL + wR + wT + wB + wTL + wTR + wBL + wBR);
  float areaSpan = sqrt(abs(dX.x * dY.y - dX.y * dY.x));
  // Never shrink font samples below the unwarped 1x cell size even in compressed peripheral cells
  outGlyphBoxPx = max(max(baseSizePx, 4.0), areaSpan);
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
  float k3 = clamp(uFisheye3Strength * ${GLSL_FISHEYE_K_SCALE}, 0.0, ${GLSL_FISHEYE_MAX_K});
  bool hasFisheye = k1 > 0.001 || k2 > 0.001 || k3 > 0.001;
  bool isWarped = uPassWarped > 0.5 && hasFisheye;

  bool isFrontTopRight = isShadow && aQuadPos.x > 1.5;
  bool isFrontBottomLeft = isShadow && aQuadPos.y > 1.5;

  vec2 screenPos;
  vec2 glyphUv;
  vec2 cellSpan;
  float glyphBoxPx;
  if (isWarped) {
    float radiusPx = max(uFisheyeRadiusPx, 1.0);
    // Compute grid+quad before scaling so adjacent cells share bit-exact seam vertices.
    vec2 flatPos = isFrontTopRight
      ? ((aGridPos + vec2(1.0, 0.0)) * uCellSize - uCam) * uZoom
      : (isFrontBottomLeft
        ? ((aGridPos + vec2(0.0, 1.0)) * uCellSize - uCam) * uZoom
        : ((aGridPos + aQuadPos) * uCellSize - uCam) * uZoom + vec2(shadowOffset));
    screenPos = applyTriFisheye(
      flatPos,
      radiusPx,
      k1,
      uFisheyeCenter,
      k2,
      uFisheye2Center,
      k3,
      uFisheye3Center,
      uFisheyeFalloff
    );

    if (isShadow) {
      cellSpan = vec2(cellPx);
      glyphBoxPx = cellPx;
      glyphUv = vec2(0.0);
    } else {
      // Compute warped glyph frame and never shrink font samples below the unwarped 1x cell size
      vec2 cellCenter = ((aGridPos + vec2(0.5)) * uCellSize - uCam) * uZoom;
      vec2 glyphCenter;
      computeWarpedGlyphFrame(
        cellCenter,
        cellPx,
        radiusPx,
        k1,
        uFisheyeCenter,
        k2,
        uFisheye2Center,
        k3,
        uFisheye3Center,
        uFisheyeFalloff,
        glyphCenter,
        cellSpan,
        glyphBoxPx
      );
      glyphUv = (screenPos - glyphCenter) / glyphBoxPx + vec2(0.5);
    }
  } else if (hasFisheye) {
    // Flat cell outside the finite-support fisheye cutoff: skip applyTriFisheye completely
    // while keeping bit-exact seam positions where it meets the warped cutoff boundary.
    screenPos = isFrontTopRight
      ? ((aGridPos + vec2(1.0, 0.0)) * uCellSize - uCam) * uZoom
      : (isFrontBottomLeft
        ? ((aGridPos + vec2(0.0, 1.0)) * uCellSize - uCam) * uZoom
        : ((aGridPos + aQuadPos) * uCellSize - uCam) * uZoom + vec2(shadowOffset));
    cellSpan = vec2(cellPx);
    glyphBoxPx = max(cellPx, 4.0);
    glyphUv = aQuadPos;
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
    cellSpan = p1 - p0;
    glyphBoxPx = min(cellSpan.x, cellSpan.y);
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
  vCellSpan = cellSpan;
  vGlyphPx = glyphBoxPx;
}
`;

export const FRAGMENT_SHADER_SRC = `#version 300 es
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
uniform float uPassWarped;
uniform float uBaseTilesPerSide;
uniform float uBaseTilesPerLayer;
uniform float uHiResTilesPerSide;
uniform float uHiResTilesPerLayer;
uniform float uBaseTilePx;
uniform float uHiResTilePx;
uniform float uFisheyeStrength;
uniform float uFisheye2Strength;
uniform float uFisheye3Strength;

in vec2 vUv;
in vec2 vGlyphUv;
in float vFontIndex;
in float vBorderFlags;
in float vClusterId;
in vec3 vClusterColor;
in float vHiResSlot;
in float vIsFallback;
in vec2 vCellSpan;
in float vGlyphPx;

out vec4 outColor;

// Approximate linear-light blend (gamma 2.0) to prevent dark-roping on diagonal AA edges.
vec3 mixGamma(vec3 a, vec3 b, float t) {
  return sqrt(mix(a * a, b * b, t));
}

// Tile-clamped 4-tap RGSS sampling for 64x64 cluster badge tiles.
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

vec4 catmullRomWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(
    -0.5 * t + t2 - 0.5 * t3,
     1.0 - 2.5 * t2 + 1.5 * t3,
     0.5 * t + 2.0 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3
  );
}

// 4x4 Catmull-Rom bicubic magnification strictly clamped within the tile bounds.
// Eliminates bilinear diamond/staircase artifacts along diagonal strokes & curves.
float sampleBicubicClamped(
  sampler2DArray atlas,
  vec2 uv,
  int tileOriginX,
  int tileOriginY,
  int iLayer,
  int iTilePx
) {
  vec2 pos = uv * float(iTilePx) - 0.5;
  vec2 base = floor(pos);
  vec2 f = pos - base;
  vec4 wx = catmullRomWeights(f.x);
  vec4 wy = catmullRomWeights(f.y);

  int bx = int(base.x);
  int by = int(base.y);
  int maxLocal = iTilePx - 1;

  int xs0 = tileOriginX + clamp(bx - 1, 0, maxLocal);
  int xs1 = tileOriginX + clamp(bx,     0, maxLocal);
  int xs2 = tileOriginX + clamp(bx + 1, 0, maxLocal);
  int xs3 = tileOriginX + clamp(bx + 2, 0, maxLocal);

  float sum = 0.0;
  for (int dy = -1; dy <= 2; dy++) {
    int sy = tileOriginY + clamp(by + dy, 0, maxLocal);
    float row =
      texelFetch(atlas, ivec3(xs0, sy, iLayer), 0).r * wx.x +
      texelFetch(atlas, ivec3(xs1, sy, iLayer), 0).r * wx.y +
      texelFetch(atlas, ivec3(xs2, sy, iLayer), 0).r * wx.z +
      texelFetch(atlas, ivec3(xs3, sy, iLayer), 0).r * wx.w;
    float w = dy == -1 ? wy.x : (dy == 0 ? wy.y : (dy == 1 ? wy.z : wy.w));
    sum += row * w;
  }
  return clamp(sum, 0.0, 1.0);
}

float sampleFromAtlas(
  sampler2DArray atlas,
  vec2 uv,
  float slotIdx,
  float tilePx,
  float tilesPerSide,
  float tilesPerLayer,
  float physCellPx
) {
  float layer = floor(slotIdx / tilesPerLayer);
  float local = slotIdx - layer * tilesPerLayer;
  float tileY = floor(local / tilesPerSide);
  float tileX = local - tileY * tilesPerSide;

  // Magnification path: Catmull-Rom bicubic filter for crisp curves on deep zoom
  if (physCellPx > tilePx * 1.02) {
    int iTilePx = int(tilePx + 0.5);
    return sampleBicubicClamped(
      atlas,
      uv,
      int(tileX + 0.5) * iTilePx,
      int(tileY + 0.5) * iTilePx,
      int(layer + 0.5),
      iTilePx
    );
  }

  float pad = 0.5 / tilePx;
  vec2 tileScale = vec2(1.0 / tilesPerSide);
  vec2 tileMin = (vec2(tileX, tileY) + vec2(pad)) * tileScale;
  vec2 tileMax = (vec2(tileX + 1.0, tileY + 1.0) - vec2(pad)) * tileScale;
  vec2 baseUv = clamp((vec2(tileX, tileY) + uv) * tileScale, tileMin, tileMax);

  // Minification path: tile-clamped adaptive RGSS supersampling
  if (physCellPx < tilePx * 0.85) {
    float ratio = clamp(tilePx / max(physCellPx, 1.0), 1.0, 6.0);
    float pxToUv = tileScale.x / tilePx;

    if (tilePx > 256.0 && ratio > 2.1) {
      // 8-tap dual-ring RGSS for HiRes 512px -> 140..240px downsampling
      float rIn = 0.24 * ratio * pxToUv;
      float rOut = 0.48 * ratio * pxToUv;
      float s = 0.0;
      s += texture(atlas, vec3(clamp(baseUv + vec2( rIn * 0.38,  rIn * 0.92), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2(-rIn * 0.92,  rIn * 0.38), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2(-rIn * 0.38, -rIn * 0.92), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2( rIn * 0.92, -rIn * 0.38), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2( rOut * 0.92,  rOut * 0.38), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2(-rOut * 0.38,  rOut * 0.92), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2(-rOut * 0.92, -rOut * 0.38), tileMin, tileMax), layer)).r;
      s += texture(atlas, vec3(clamp(baseUv + vec2( rOut * 0.38, -rOut * 0.92), tileMin, tileMax), layer)).r;
      return s * 0.125;
    }

    float stepUv = 0.35 * ratio * pxToUv;
    float a0 = texture(atlas, vec3(clamp(baseUv + vec2( stepUv * 0.4,  stepUv), tileMin, tileMax), layer)).r;
    float a1 = texture(atlas, vec3(clamp(baseUv + vec2(-stepUv,  stepUv * 0.4), tileMin, tileMax), layer)).r;
    float a2 = texture(atlas, vec3(clamp(baseUv + vec2(-stepUv * 0.4, -stepUv), tileMin, tileMax), layer)).r;
    float a3 = texture(atlas, vec3(clamp(baseUv + vec2( stepUv, -stepUv * 0.4), tileMin, tileMax), layer)).r;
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

  float dprSafe = max(uDpr, 1.0);
  float phys1 = max(1.0, floor(1.0 * dprSafe + 0.5));
  int flags = int(vBorderFlags + 0.5);
  bool outerLeft = (flags & 1) != 0;
  bool outerTop = (flags & 2) != 0;
  bool outerRight = (flags & 4) != 0;
  bool outerBottom = (flags & 8) != 0;

  bool hasFisheye =
    uFisheyeStrength > 0.001 ||
    uFisheye2Strength > 0.001 ||
    uFisheye3Strength > 0.001;

  // True Euclidean screen-space pixel scale per UV axis for warped cells.
  // Flat cells are axis-aligned, so they skip dFdx/dFdy/inversesqrt completely.
  float pxPerU;
  float pxPerV;
  if (uPassWarped > 0.5) {
    vec2 dUvDx = dFdx(vUv);
    vec2 dUvDy = dFdy(vUv);
    pxPerU = inversesqrt(max(dUvDx.x * dUvDx.x + dUvDy.x * dUvDy.x, 1e-12));
    pxPerV = inversesqrt(max(dUvDx.y * dUvDx.y + dUvDy.y * dUvDy.y, 1e-12));
  } else {
    pxPerU = max(vCellSpan.x * dprSafe, 1.0);
    pxPerV = max(vCellSpan.y * dprSafe, 1.0);
  }

  // Perpendicular distance in physical pixels to each of the 4 cell edges.
  float distLeftPx = abs(vUv.x) * pxPerU;
  float distRightPx = abs(1.0 - vUv.x) * pxPerU;
  float distTopPx = abs(vUv.y) * pxPerV;
  float distBottomPx = abs(1.0 - vUv.y) * pxPerV;

  float borderMask = 0.0;
  if (hasFisheye) {
    // Symmetric centered border on interior seams (both neighbors draw half-width so
    // borders are 100% continuous across polygon seams with 256-level AA on BOTH sides
    // and constant integrated ink at every angle and subpixel phase).
    // Outer perimeter edges draw full-width inset, with analytical softening on exposed
    // top/left silhouettes against white so edges stay smooth even without MSAA.
    float halfCenterLimit = (phys1 + 1.0) * 0.5;
    float outerInsetLimit = phys1 + 0.5;
    float covL = outerLeft
      ? clamp(distLeftPx + 0.5, 0.0, 1.0) * clamp(outerInsetLimit - distLeftPx, 0.0, 1.0)
      : clamp(halfCenterLimit - distLeftPx, 0.0, 1.0);
    float covR = clamp((outerRight ? outerInsetLimit : halfCenterLimit) - distRightPx, 0.0, 1.0);
    float covT = outerTop
      ? clamp(distTopPx + 0.5, 0.0, 1.0) * clamp(outerInsetLimit - distTopPx, 0.0, 1.0)
      : clamp(halfCenterLimit - distTopPx, 0.0, 1.0);
    float covB = clamp((outerBottom ? outerInsetLimit : halfCenterLimit) - distBottomPx, 0.0, 1.0);
    float covH = clamp(covL + covR, 0.0, 1.0);
    float covV = clamp(covT + covB, 0.0, 1.0);
    borderMask = 1.0 - (1.0 - covH) * (1.0 - covV);
  } else {
    // Pixel-snapped flat mode: exact razor-sharp integer physical pixel borders
    vec2 cellPhys = vCellSpan * dprSafe;
    vec2 localPhys = vUv * cellPhys;
    bool onBorder =
      localPhys.x >= cellPhys.x - phys1 ||
      localPhys.y >= cellPhys.y - phys1 ||
      (outerLeft && localPhys.x < phys1) ||
      (outerTop && localPhys.y < phys1);
    borderMask = onBorder ? 1.0 : 0.0;
  }

  // Bold solid AHC cluster color square at top-left corner with white Libertinus Sans 2-letter badge.
  // Stays a modest 25% across normal zoom (44px..128px, capped at 32px), and only rises to 50% on deep zoom-out (< 44px).
  float minSpan = min(vCellSpan.x, vCellSpan.y);
  float swatchRatio = mix(0.50, 0.25, smoothstep(12.0, 44.0, minSpan));
  float swatchSize = (minSpan >= 4.0)
    ? clamp(minSpan * swatchRatio, 2.0, 32.0)
    : 0.0;
  vec3 cellBg = bg;
  if (swatchSize > 0.0) {
    vec2 cellPhysSpan = max(vCellSpan * dprSafe, vec2(1.0));
    float insetLeftPhys = hasFisheye
      ? (outerLeft ? phys1 : phys1 * 0.5)
      : (outerLeft ? phys1 : 0.0);
    float insetTopPhys = hasFisheye
      ? (outerTop ? phys1 : phys1 * 0.5)
      : (outerTop ? phys1 : 0.0);
    float swatchPhys = hasFisheye
      ? (swatchSize * dprSafe)
      : max(1.0, floor(swatchSize * dprSafe + 0.5));
    float swatchU0 = insetLeftPhys / cellPhysSpan.x;
    float swatchV0 = insetTopPhys / cellPhysSpan.y;
    float swatchU1 = min(1.0, (insetLeftPhys + swatchPhys) / cellPhysSpan.x);
    float swatchV1 = min(1.0, (insetTopPhys + swatchPhys) / cellPhysSpan.y);

    // Analytically anti-alias the swatch's right & bottom edges in physical pixels.
    // Top & left extend smoothly under the border so zero bg halo ever leaks between border & swatch.
    float covSwatchR = clamp((swatchU1 - vUv.x) * pxPerU + 0.5, 0.0, 1.0);
    float covSwatchB = clamp((swatchV1 - vUv.y) * pxPerV + 0.5, 0.0, 1.0);
    float swatchMask = covSwatchR * covSwatchB;

    if (swatchMask > 0.004) {
      vec3 swatchColor = mix(bg, vClusterColor, swatchOpacity);
      if (swatchSize >= 16.0 && vClusterId >= 0.0 && vClusterId < 128.0) {
        vec2 badgeUv = vec2(
          (vUv.x - swatchU0) / max(swatchU1 - swatchU0, 1e-5),
          (vUv.y - swatchV0) / max(swatchV1 - swatchV0, 1e-5)
        );
        float cid = floor(vClusterId + 0.5);
        float badgeAlpha = sampleBadge(badgeUv, cid, swatchPhys);
        // Keep white badge text crisp even on dimmed (0.1) swatches
        swatchColor = mix(swatchColor, vec3(1.0), badgeAlpha);
      }
      cellBg = mixGamma(bg, swatchColor, swatchMask);
    }
  }

  float physCellPx = vGlyphPx * dprSafe;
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
        uHiResTilesPerSide,
        uHiResTilesPerLayer,
        physCellPx
      );
    } else {
      alpha = sampleFromAtlas(
        uBaseAtlas,
        vGlyphUv,
        vFontIndex,
        uBaseTilePx,
        uBaseTilesPerSide,
        uBaseTilesPerLayer,
        physCellPx
      );
    }
  }

  vec3 finalColor = mix(cellBg, fg, alpha * glyphOpacity);

  // Blend anti-aliased grid border on top of all cells (including selected cell so
  // both sides of every curved seam match borderColor with zero polygon-edge aliasing).
  if (borderMask > 0.004) {
    finalColor = mixGamma(finalColor, borderColor, borderMask);
  }

  // Crisp anti-aliased 2px keyboard focus ring on top of cell borders (WCAG 2.4.7)
  if (isHovered && uKeyboardFocus > 0.5) {
    float ringPhys = max(2.0, floor(2.0 * dprSafe + 0.5));
    float minEdgeDist = min(min(distLeftPx, distRightPx), min(distTopPx, distBottomPx));
    float focusMask = clamp((ringPhys + 0.5) - minEdgeDist, 0.0, 1.0);
    if (focusMask > 0.004) {
      finalColor = mixGamma(finalColor, vec3(0.0), focusMask);
    }
  }

  outColor = vec4(finalColor, 1.0);
}
`;
