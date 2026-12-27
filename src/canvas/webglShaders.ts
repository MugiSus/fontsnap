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
out float vCellPx;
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
      effCellPx = cellPx;
      glyphBoxPx = cellPx;
      glyphUv = vec2(0.0);
    } else {
      // Compute warped cell center and tightest isotropic inscribed square so glyphs stay 100% unwarped
      vec2 cellCenter = rawOrigin + vec2(cellPx * 0.5);
      float halfCell = cellPx * 0.5;
      vec2 warpedCenter = applyTriFisheye(cellCenter, radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, k3, uFisheye3Center, uFisheyeFalloff);
      vec2 wL = applyTriFisheye(cellCenter - vec2(halfCell, 0.0), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, k3, uFisheye3Center, uFisheyeFalloff);
      vec2 wR = applyTriFisheye(cellCenter + vec2(halfCell, 0.0), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, k3, uFisheye3Center, uFisheyeFalloff);
      vec2 wT = applyTriFisheye(cellCenter - vec2(0.0, halfCell), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, k3, uFisheye3Center, uFisheyeFalloff);
      vec2 wB = applyTriFisheye(cellCenter + vec2(0.0, halfCell), radiusPx, k1, uFisheyeCenter, k2, uFisheye2Center, k3, uFisheye3Center, uFisheyeFalloff);
      float spanX = length(wR - wL);
      float spanY = length(wB - wT);
      effCellPx = max(spanX, spanY);
      // Never shrink font samples below the unwarped 1x cell size even in compressed peripheral cells
      glyphBoxPx = max(max(cellPx, 4.0), min(spanX, spanY));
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
in float vCellPx;
in float vGlyphPx;

out vec4 outColor;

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

    if (ratio > 2.1) {
      // 8-tap dual-ring RGSS for strong minification (e.g. 512px -> 140..240px or deep zoom-out)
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
  if (uFisheyeStrength > 0.001 || uFisheye2Strength > 0.001 || uFisheye3Strength > 0.001) {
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
  if (!isSelected && fisheyeBorderMask > 0.004) {
    finalColor = mix(finalColor, borderColor, fisheyeBorderMask);
  }
  outColor = vec4(finalColor, 1.0);
}
`;
