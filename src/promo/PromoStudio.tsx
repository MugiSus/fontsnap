import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import { loadFontDataset } from '../services/datasetService.ts';
import { fontLoader } from '../services/fontLoader.ts';
import { resolveDisplayText } from '../components/specimenModel.ts';
import type { FontVariant } from '../types/font.ts';
import { withFontWeight } from '../types/font.ts';
import type { PromoLensMode } from './promoRenderer.ts';
import { PromoWebGLRenderer } from './promoRenderer.ts';
import { exportFramesToMp4, isWebCodecsSupported } from './frameExporter.ts';
import type { CruiseWaypoint, PromoConfig } from './promoTimeline.ts';
import {
  buildCruiseWaypoints,
  DEFAULT_PROMO_CONFIG,
  evaluatePromoTimeline,
} from './promoTimeline.ts';

interface AspectPreset {
  id: '16:9' | '1:1' | '9:16';
  label: string;
  hdWidth: number;
  hdHeight: number;
}

const ASPECT_PRESETS: readonly AspectPreset[] = [
  { id: '16:9', label: '16:9', hdWidth: 1920, hdHeight: 1080 },
  { id: '1:1', label: '1:1', hdWidth: 1080, hdHeight: 1080 },
  { id: '9:16', label: '9:16', hdWidth: 1080, hdHeight: 1920 },
];

type ResolutionTier = '1080p' | '2160p';
type RecordMode = 'frame' | 'realtime';

const BITRATE_PRESETS = [
  { label: '8M', bps: 8_000_000 },
  { label: '14M', bps: 14_000_000 },
  { label: '24M', bps: 24_000_000 },
  { label: '40M', bps: 40_000_000 },
  { label: '80M', bps: 80_000_000 },
] as const;

function pickRecorderMimeType(): { mimeType: string; ext: string } {
  const candidates = [
    // High Profile H.264 (Level 5.2 / 4.2) so Chromium honors high bitrates at 1080p60 / 4K60
    { mimeType: 'video/mp4;codecs=avc1.640034', ext: 'mp4' },
    { mimeType: 'video/mp4;codecs=avc1.64002A', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: '', ext: 'webm' };
  }
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

declare global {
  interface Window {
    __promoCapture?: {
      isReady: () => boolean;
      getStats: () => {
        ready: boolean;
        totalFonts: number;
        loadedFonts: number;
        durationSec: number;
      };
      renderAt: (
        timeSec: number,
        widthPx: number,
        heightPx: number,
        overrides?: Partial<PromoConfig> & {
          lensMode?: PromoLensMode;
          previewText?: string;
        },
      ) => void;
    };
  }
}

export function PromoStudio() {
  const isCaptureMode = new URLSearchParams(window.location.search).has(
    'capture',
  );
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [totalFonts, setTotalFonts] = createSignal(0);
  const [loadedFontsCount, setLoadedFontsCount] = createSignal(0);

  const [aspectId, setAspectId] = createSignal<AspectPreset['id']>('16:9');
  const [resolutionTier, setResolutionTier] =
    createSignal<ResolutionTier>('1080p');
  const [bitrateBps, setBitrateBps] = createSignal<number>(14_000_000);
  const [recordMode, setRecordMode] = createSignal<RecordMode>(
    isWebCodecsSupported() ? 'frame' : 'realtime',
  );
  const [durationSec, setDurationSec] = createSignal(
    DEFAULT_PROMO_CONFIG.durationSec,
  );
  const [fisheyeStrength, setFisheyeStrength] = createSignal(
    DEFAULT_PROMO_CONFIG.fisheyeStrength,
  );
  const [fisheyeRadius, setFisheyeRadius] = createSignal(
    DEFAULT_PROMO_CONFIG.fisheyeRadius,
  );
  const [fisheyeSoftness, setFisheyeSoftness] = createSignal(
    DEFAULT_PROMO_CONFIG.fisheyeSoftness,
  );
  const [cruiseZoom, setCruiseZoom] = createSignal(
    DEFAULT_PROMO_CONFIG.cruiseZoom,
  );
  const [clusterColorIntensity, setClusterColorIntensity] = createSignal(
    DEFAULT_PROMO_CONFIG.clusterColorIntensity,
  );
  const [previewText, setPreviewText] = createSignal('');
  const [lensMode, setLensMode] = createSignal<PromoLensMode>('fisheye');
  const [titleStartWord, setTitleStartWord] = createSignal<'UMAP' | 't-SNE'>(
    'UMAP',
  );
  const [showFontNames, setShowFontNames] = createSignal(true);

  const [playing, setPlaying] = createSignal(true);
  const [looping, setLooping] = createSignal(true);
  const [currentTime, setCurrentTime] = createSignal(0);
  const [actLabel, setActLabel] = createSignal('1. Embedding Scatter');

  const [cursorLensMode, setCursorLensMode] = createSignal(false);
  const [recording, setRecording] = createSignal(false);
  const [recordStatus, setRecordStatus] = createSignal<string | null>(null);
  const [exportProgress, setExportProgress] = createSignal<number | null>(null);

  let canvasRef: HTMLCanvasElement | undefined = undefined;
  let renderer: PromoWebGLRenderer | null = null;
  let fonts: FontVariant[] = [];
  let fontIndexById = new Map<string, number>();
  let gridCols = 43;
  let gridRows = 43;
  let waypoints: CruiseWaypoint[] = [];
  let rafId = 0;
  let lastFrameMs = 0;
  let activeRecorder: MediaRecorder | null = null;
  let exportAbortController: AbortController | null = null;
  let preloadAbort = false;

  // Interactive pointer state for Cursor Lens mode (normalized canvas 0..1)
  let pointerActive = false;
  let pointerNormX = 0.5;
  let pointerNormY = 0.5;
  let smoothPointerWorldX = 21.5;
  let smoothPointerWorldY = 21.5;

  const activePreset = createMemo(() => {
    const base =
      ASPECT_PRESETS.find((p) => p.id === aspectId()) ?? ASPECT_PRESETS[0];
    const scale = resolutionTier() === '2160p' ? 2 : 1;
    return {
      ...base,
      width: base.hdWidth * scale,
      height: base.hdHeight * scale,
    };
  });

  const promoConfig = createMemo<PromoConfig>(() => ({
    durationSec: durationSec(),
    fisheyeStrength: fisheyeStrength(),
    fisheyeRadius: fisheyeRadius(),
    fisheyeSoftness: fisheyeSoftness(),
    cruiseZoom: cruiseZoom(),
    clusterColorIntensity: clusterColorIntensity(),
  }));

  function requestFontsForText(text: string): void {
    if (fonts.length === 0) return;

    // Sort fonts by minimum distance to any cruise waypoint so the closeup fonts load first!
    const indexed = fonts.map((font, idx) => {
      let minDist = Infinity;
      for (let w = 0; w < waypoints.length; w++) {
        const dx = font.gridX + 0.5 - waypoints[w].x;
        const dy = font.gridY + 0.5 - waypoints[w].y;
        const d = dx * dx + dy * dy;
        if (d < minDist) minDist = d;
      }
      return { font, idx, minDist };
    });
    indexed.sort((a, b) => a.minDist - b.minDist);

    const entries = indexed.map(({ font }) => ({
      font,
      weight: font.weight,
      sampleText: resolveDisplayText(text, font),
    }));

    // Request in waves so the browser doesn't choke on 1800 stylesheets simultaneously
    const BATCH_SIZE = 120;
    let offset = 0;
    const kickNextBatch = () => {
      if (preloadAbort || offset >= entries.length) return;
      const slice = entries.slice(offset, offset + BATCH_SIZE);
      offset += BATCH_SIZE;
      fontLoader.requestMany(slice);
      if (offset < entries.length) {
        setTimeout(kickNextBatch, 260);
      }
    };
    kickNextBatch();
  }

  function renderAtTime(timeSec: number): void {
    if (!renderer || fonts.length === 0) return;
    const preset = activePreset();
    const cfg = promoConfig();
    const frame = evaluatePromoTimeline(
      timeSec,
      cfg,
      gridCols,
      gridRows,
      waypoints,
    );
    setActLabel(frame.actLabel);

    let camCenterX = frame.camCenterX;
    let camCenterY = frame.camCenterY;
    let zoomFactor = frame.zoomFactor;
    let morph = frame.morph;
    let clusterAlpha = frame.clusterAlpha;
    let lensStrength = frame.lensStrength;
    let lensWorldX = frame.lensWorldX;
    let lensWorldY = frame.lensWorldY;
    let introFade = frame.introFade;

    if (cursorLensMode() && !recording()) {
      morph = 1.0;
      clusterAlpha = cfg.clusterColorIntensity;
      introFade = 1.0;
      camCenterX = gridCols * 0.5;
      camCenterY = gridRows * 0.5;
      zoomFactor = 1.0;

      const padFactor = 0.88;
      const fitCellPx = Math.min(
        (preset.width * padFactor) / gridCols,
        (preset.height * padFactor) / gridRows,
      );
      const targetWorldX =
        camCenterX + ((pointerNormX - 0.5) * preset.width) / fitCellPx;
      const targetWorldY =
        camCenterY + ((pointerNormY - 0.5) * preset.height) / fitCellPx;
      smoothPointerWorldX += (targetWorldX - smoothPointerWorldX) * 0.22;
      smoothPointerWorldY += (targetWorldY - smoothPointerWorldY) * 0.22;

      lensWorldX = smoothPointerWorldX;
      lensWorldY = smoothPointerWorldY;
      lensStrength = pointerActive ? cfg.fisheyeStrength : 0.0;
    }

    renderer.render({
      widthPx: preset.width,
      heightPx: preset.height,
      camCenterX,
      camCenterY,
      zoomFactor,
      morph,
      clusterAlpha,
      lensStrength,
      lensRadius: frame.lensRadius,
      lensFalloff: fisheyeSoftness(),
      lensWorldX,
      lensWorldY,
      lensMode: lensMode(),
      introFade,
      titleRoll: cursorLensMode() && !recording() ? 1.0 : frame.titleRoll,
      titleStartWord: titleStartWord(),
      showTitle: !(cursorLensMode() && !recording()),
      showFontNames: showFontNames(),
      previewText: previewText(),
    });
  }

  function tick(nowMs: number): void {
    const dt =
      lastFrameMs > 0 ? Math.min(0.05, (nowMs - lastFrameMs) / 1000) : 0;
    lastFrameMs = nowMs;

    if (exportAbortController) {
      rafId = requestAnimationFrame(tick);
      return;
    }

    const dur = durationSec();
    let nextTime = currentTime();

    if (playing() && !cursorLensMode()) {
      nextTime += dt;
      if (nextTime >= dur) {
        if (recording()) {
          nextTime = dur;
          setCurrentTime(dur);
          renderAtTime(dur);
          stopRecording();
          rafId = requestAnimationFrame(tick);
          return;
        } else if (looping()) {
          nextTime = 0;
        } else {
          nextTime = dur;
          setPlaying(false);
        }
      }
      setCurrentTime(nextTime);
    }

    renderAtTime(nextTime);
    rafId = requestAnimationFrame(tick);
  }

  function triggerDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function startFrameByFrameExport(): Promise<void> {
    if (!canvasRef || !renderer || recording()) return;

    setCursorLensMode(false);
    setPlaying(false);
    setRecording(true);
    setExportProgress(0);
    setRecordStatus('Preparing glyphs...');

    const preset = activePreset();
    const cfg = promoConfig();
    const activeLensMode = lensMode();
    const text = previewText();
    const fps = 60;

    renderer.flushAllBaseTiles(text);

    const controller = new AbortController();
    exportAbortController = controller;

    try {
      const blob = await exportFramesToMp4({
        canvas: canvasRef,
        width: preset.width,
        height: preset.height,
        fps,
        durationSec: cfg.durationSec,
        bitrateBps: bitrateBps(),
        signal: controller.signal,
        renderFrame: (timeSec) => {
          setCurrentTime(timeSec);
          const frame = evaluatePromoTimeline(
            timeSec,
            cfg,
            gridCols,
            gridRows,
            waypoints,
          );
          setActLabel(frame.actLabel);
          renderer?.render({
            widthPx: preset.width,
            heightPx: preset.height,
            camCenterX: frame.camCenterX,
            camCenterY: frame.camCenterY,
            zoomFactor: frame.zoomFactor,
            morph: frame.morph,
            clusterAlpha: frame.clusterAlpha,
            lensStrength: frame.lensStrength,
            lensRadius: frame.lensRadius,
            lensFalloff: cfg.fisheyeSoftness,
            lensWorldX: frame.lensWorldX,
            lensWorldY: frame.lensWorldY,
            lensMode: activeLensMode,
            introFade: frame.introFade,
            titleRoll: frame.titleRoll,
            titleStartWord: titleStartWord(),
            showTitle: true,
            showFontNames: showFontNames(),
            previewText: text,
            synchronousRaster: true,
          });
        },
        onProgress: (frame, total) => {
          const pct = Math.round((frame / total) * 100);
          setExportProgress(pct);
          setRecordStatus(`Rendering ${frame} / ${total} (${pct}%)`);
        },
      });

      const sizeMB = (blob.size / (1024 * 1024)).toFixed(1);
      const filename = `fontsnap-promo-${aspectId().replace(':', 'x')}-${resolutionTier()}-${Math.round(cfg.durationSec)}s.mp4`;
      triggerDownload(blob, filename);
      setRecordStatus(`Saved ${filename} (${sizeMB} MB)`);
      setTimeout(() => setRecordStatus(null), 5000);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setRecordStatus('Export cancelled');
        setTimeout(() => setRecordStatus(null), 2500);
      } else {
        setRecordStatus(
          err instanceof Error ? err.message : 'Frame-by-frame export failed',
        );
      }
    } finally {
      exportAbortController = null;
      setExportProgress(null);
      setRecording(false);
    }
  }

  function startRecording(): void {
    if (!canvasRef || !renderer || recording()) return;
    if (recordMode() === 'frame' && isWebCodecsSupported()) {
      void startFrameByFrameExport();
      return;
    }

    if (typeof MediaRecorder === 'undefined') {
      setRecordStatus('MediaRecorder is not supported in this browser.');
      return;
    }

    setCursorLensMode(false);
    setRecordStatus('Preparing glyphs...');
    renderer.flushAllBaseTiles(previewText());

    const { mimeType, ext } = pickRecorderMimeType();
    const stream = canvasRef.captureStream(60);
    const chunks: BlobPart[] = [];

    const videoBitsPerSecond = bitrateBps();

    let recorder: MediaRecorder;
    try {
      recorder = mimeType
        ? new MediaRecorder(stream, {
            mimeType,
            videoBitsPerSecond,
          })
        : new MediaRecorder(stream, { videoBitsPerSecond });
    } catch (err) {
      setRecordStatus(
        err instanceof Error ? err.message : 'Failed to start MediaRecorder',
      );
      return;
    }

    activeRecorder = recorder;
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        chunks.push(e.data);
      }
    };
    recorder.onstop = () => {
      const blob = new Blob(chunks, {
        type: mimeType || 'video/webm',
      });
      const sizeMB = (blob.size / (1024 * 1024)).toFixed(1);
      const filename = `fontsnap-promo-${aspectId().replace(':', 'x')}-${resolutionTier()}-${Math.round(durationSec())}s.${ext}`;
      triggerDownload(blob, filename);
      setRecording(false);
      setRecordStatus(`Saved ${filename} (${sizeMB} MB)`);
      setTimeout(() => setRecordStatus(null), 5000);
      activeRecorder = null;
    };

    setCurrentTime(0);
    lastFrameMs = performance.now();
    renderAtTime(0);
    setRecording(true);
    setPlaying(true);
    setRecordStatus('Recording...');
    recorder.start(250);
  }

  function stopRecording(): void {
    if (exportAbortController) {
      exportAbortController.abort();
      return;
    }
    if (activeRecorder && activeRecorder.state !== 'inactive') {
      activeRecorder.stop();
    } else {
      setRecording(false);
    }
  }

  function handleCanvasPointerMove(e: PointerEvent): void {
    if (!canvasRef) return;
    const rect = canvasRef.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    pointerActive = true;
    pointerNormX = (e.clientX - rect.left) / rect.width;
    pointerNormY = (e.clientY - rect.top) / rect.height;
  }

  function handleCanvasPointerLeave(): void {
    pointerActive = false;
  }

  // Re-trigger font subset requests when custom preview text changes
  createEffect(() => {
    const text = previewText();
    if (fonts.length > 0 && renderer) {
      renderer.invalidateAll();
      requestFontsForText(text);
    }
  });

  onMount(async () => {
    const unsubFont = fontLoader.subscribe((fontId) => {
      const idx = fontIndexById.get(fontId);
      if (idx !== undefined && renderer) {
        renderer.invalidateFont(idx);
        setLoadedFontsCount((c) => Math.min(fonts.length, c + 1));
      }
    });

    onCleanup(() => {
      preloadAbort = true;
      unsubFont();
      cancelAnimationFrame(rafId);
      exportAbortController?.abort();
      if (activeRecorder && activeRecorder.state !== 'inactive') {
        activeRecorder.stop();
      }
      renderer?.dispose();
      renderer = null;
    });

    try {
      const { dataset } = await loadFontDataset();
      const map400 = dataset.weightMaps['400'];
      if (map400 && map400.entries.length > 0) {
        gridCols = map400.gridCols;
        gridRows = map400.gridRows;
        fonts = map400.entries.map(([fontIdx, gx, gy, ex, ey]) =>
          withFontWeight(dataset.fonts[fontIdx], 400, gx, gy, ex, ey),
        );
      } else {
        gridCols = dataset.gridCols;
        gridRows = dataset.gridRows;
        fonts = dataset.fonts;
      }

      fontIndexById = new Map();
      for (let i = 0; i < fonts.length; i++) {
        fontIndexById.set(fonts[i].id, i);
      }

      setTotalFonts(fonts.length);
      waypoints = buildCruiseWaypoints(fonts, gridCols, gridRows);
      smoothPointerWorldX = gridCols * 0.5;
      smoothPointerWorldY = gridRows * 0.5;

      if (canvasRef) {
        renderer = new PromoWebGLRenderer(canvasRef);
        renderer.setFonts(fonts, gridCols, gridRows);
        void Promise.all([
          document.fonts.load(
            "400 96px 'Inter Variable'",
            'UMAPt-SNE×GoogleFonts',
          ),
          document.fonts.load("700 96px 'Inter Variable'", 'ShuffleSnap'),
          document.fonts.ready,
        ]).then(() => {
          renderer?.refreshTitleOverlay();
          renderer?.invalidateAll();
        });
      }

      window.__promoCapture = {
        isReady: () => !loading() && renderer !== null && fonts.length > 0,
        getStats: () => ({
          ready: !loading() && renderer !== null && fonts.length > 0,
          totalFonts: fonts.length,
          loadedFonts: loadedFontsCount(),
          durationSec: durationSec(),
        }),
        renderAt: (timeSec, widthPx, heightPx, overrides) => {
          if (!renderer || fonts.length === 0) return;
          const cfg: PromoConfig = {
            ...promoConfig(),
            ...overrides,
          };
          const frame = evaluatePromoTimeline(
            timeSec,
            cfg,
            gridCols,
            gridRows,
            waypoints,
          );
          renderer.render({
            widthPx,
            heightPx,
            camCenterX: frame.camCenterX,
            camCenterY: frame.camCenterY,
            zoomFactor: frame.zoomFactor,
            morph: frame.morph,
            clusterAlpha: frame.clusterAlpha,
            lensStrength: frame.lensStrength,
            lensRadius: frame.lensRadius,
            lensFalloff: cfg.fisheyeSoftness,
            lensWorldX: frame.lensWorldX,
            lensWorldY: frame.lensWorldY,
            lensMode: overrides?.lensMode ?? lensMode(),
            introFade: frame.introFade,
            titleRoll: frame.titleRoll,
            titleStartWord: titleStartWord(),
            showTitle: true,
            showFontNames: showFontNames(),
            previewText: overrides?.previewText ?? previewText(),
            synchronousRaster: true,
          });
        },
      };

      setLoading(false);
      requestFontsForText(previewText());

      if (isCaptureMode) {
        // Render frame 0 deterministically without running a real-time rAF loop
        window.__promoCapture.renderAt(
          0,
          window.innerWidth || 1920,
          window.innerHeight || 1080,
        );
      } else {
        lastFrameMs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  });

  const progressPct = createMemo(() => {
    const dur = durationSec();
    return dur > 0 ? (currentTime() / dur) * 100 : 0;
  });

  if (isCaptureMode) {
    return (
      <div class='fixed inset-0 m-0 overflow-hidden bg-[#111115] p-0'>
        <canvas
          ref={(el) => {
            canvasRef = el;
          }}
          class='block size-full'
        />
      </div>
    );
  }

  return (
    <div class='flex h-dvh w-screen flex-col overflow-hidden bg-[#0a0a0d] font-inter text-[#e6e6eb] select-none'>
      {/* Top Studio Header */}
      <header class='flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[#222229] bg-[#111116] px-4 py-2.5'>
        <div class='flex items-center gap-3'>
          <a
            href='/'
            class='rounded border border-[#2b2b34] bg-[#18181f] px-2.5 py-1 text-xs font-medium text-[#b4b4c0] no-underline transition hover:border-[#444452] hover:text-white'
          >
            ← FontSnap
          </a>
          <div class='flex items-baseline gap-2'>
            <h1 class='text-sm font-semibold tracking-tight text-white'>
              Promo Video Studio
            </h1>
            <span class='text-xs text-[#7e7e8f] tabular-nums'>
              {activePreset().width}×{activePreset().height} · 60fps
            </span>
          </div>
        </div>

        <div class='flex flex-wrap items-center gap-2.5'>
          {/* Font preload indicator */}
          <div
            class='flex items-center gap-1.5 rounded border border-[#25252e] bg-[#16161c] px-2.5 py-1 text-[11px] text-[#9e9eb0] tabular-nums'
            title='Google Fonts subsets loaded for crisp glyphs'
          >
            <span
              class={
                loadedFontsCount() >= Math.min(250, totalFonts())
                  ? 'size-1.5 rounded-full bg-emerald-400'
                  : 'size-1.5 animate-pulse rounded-full bg-amber-400'
              }
            />
            Fonts {loadedFontsCount()} / {totalFonts()}
          </div>

          {/* Resolution switcher */}
          <div class='flex overflow-hidden rounded border border-[#2b2b34] bg-[#16161c]'>
            <For
              each={
                [
                  { id: '1080p', label: '1080p' },
                  { id: '2160p', label: '2160p' },
                ] as const
              }
            >
              {(tier) => (
                <button
                  type='button'
                  disabled={recording()}
                  class={
                    resolutionTier() === tier.id
                      ? 'cursor-pointer border-0 bg-white px-2.5 py-1 text-xs font-semibold text-black disabled:opacity-50'
                      : 'cursor-pointer border-0 bg-transparent px-2.5 py-1 text-xs font-medium text-[#a0a0b0] hover:text-white disabled:opacity-50'
                  }
                  onClick={() => setResolutionTier(tier.id)}
                >
                  {tier.label}
                </button>
              )}
            </For>
          </div>

          {/* Bitrate switcher */}
          <div
            class='flex overflow-hidden rounded border border-[#2b2b34] bg-[#16161c]'
            title='Recording video bitrate (Mbps)'
          >
            <For each={BITRATE_PRESETS}>
              {(preset) => (
                <button
                  type='button'
                  disabled={recording()}
                  class={
                    bitrateBps() === preset.bps
                      ? 'cursor-pointer border-0 bg-white px-2 py-1 text-xs font-semibold text-black disabled:opacity-50'
                      : 'cursor-pointer border-0 bg-transparent px-2 py-1 text-xs font-medium text-[#a0a0b0] hover:text-white disabled:opacity-50'
                  }
                  onClick={() => setBitrateBps(preset.bps)}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>

          {/* Aspect ratio switcher */}
          <div class='flex overflow-hidden rounded border border-[#2b2b34] bg-[#16161c]'>
            <For each={ASPECT_PRESETS}>
              {(preset) => (
                <button
                  type='button'
                  disabled={recording()}
                  class={
                    aspectId() === preset.id
                      ? 'cursor-pointer border-0 bg-white px-2.5 py-1 text-xs font-semibold text-black disabled:opacity-50'
                      : 'cursor-pointer border-0 bg-transparent px-2.5 py-1 text-xs font-medium text-[#a0a0b0] hover:text-white disabled:opacity-50'
                  }
                  onClick={() => setAspectId(preset.id)}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>

          {/* Lens Style switcher */}
          <div class='flex overflow-hidden rounded border border-[#2b2b34] bg-[#16161c]'>
            <For
              each={
                [
                  { id: 'dock', label: 'Dock (直線)' },
                  { id: 'fisheye', label: 'Fisheye (曲線)' },
                  { id: 'flat', label: 'Flat' },
                ] as const
              }
            >
              {(mode) => (
                <button
                  type='button'
                  disabled={recording()}
                  class={
                    lensMode() === mode.id
                      ? 'cursor-pointer border-0 bg-white px-2.5 py-1 text-xs font-semibold text-black disabled:opacity-50'
                      : 'cursor-pointer border-0 bg-transparent px-2.5 py-1 text-xs font-medium text-[#a0a0b0] hover:text-white disabled:opacity-50'
                  }
                  onClick={() => setLensMode(mode.id)}
                >
                  {mode.label}
                </button>
              )}
            </For>
          </div>

          {/* Interactive Cursor Lens test toggle */}
          <button
            type='button'
            disabled={recording()}
            class={
              cursorLensMode()
                ? 'cursor-pointer rounded border border-sky-400/70 bg-sky-500/20 px-2.5 py-1 text-xs font-medium text-sky-200 disabled:opacity-50'
                : 'cursor-pointer rounded border border-[#2b2b34] bg-[#18181f] px-2.5 py-1 text-xs font-medium text-[#b4b4c0] hover:border-[#444452] hover:text-white disabled:opacity-50'
            }
            onClick={() => setCursorLensMode((v) => !v)}
            title='Move your pointer over the grid to test interactive Dock / Fisheye magnification'
          >
            {cursorLensMode() ? 'Cursor Lens: ON' : 'Cursor Lens'}
          </button>

          {/* Record Mode switcher */}
          <Show when={isWebCodecsSupported()}>
            <div
              class='flex overflow-hidden rounded border border-[#2b2b34] bg-[#16161c]'
              title='1-Frame renders each frame deterministically (zero stutters, exact 60fps MP4)'
            >
              <For
                each={
                  [
                    { id: 'frame', label: '1-Frame' },
                    { id: 'realtime', label: 'Realtime' },
                  ] as const
                }
              >
                {(mode) => (
                  <button
                    type='button'
                    disabled={recording()}
                    class={
                      recordMode() === mode.id
                        ? 'cursor-pointer border-0 bg-white px-2 py-1 text-xs font-semibold text-black disabled:opacity-50'
                        : 'cursor-pointer border-0 bg-transparent px-2 py-1 text-xs font-medium text-[#a0a0b0] hover:text-white disabled:opacity-50'
                    }
                    onClick={() => setRecordMode(mode.id)}
                  >
                    {mode.label}
                  </button>
                )}
              </For>
            </div>
          </Show>

          {/* Record / Export button */}
          <button
            type='button'
            disabled={loading()}
            class={
              recording()
                ? 'flex cursor-pointer items-center gap-1.5 rounded border border-red-500 bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-500'
                : 'flex cursor-pointer items-center gap-1.5 rounded border border-white/20 bg-white px-3 py-1 text-xs font-semibold text-black hover:bg-[#e8e8ee] disabled:opacity-40'
            }
            onClick={() => (recording() ? stopRecording() : startRecording())}
          >
            <span
              class={
                recording()
                  ? 'size-2 animate-pulse rounded-full bg-white'
                  : 'size-2 rounded-full bg-red-600'
              }
            />
            {recording()
              ? exportProgress() !== null
                ? `Cancel (${exportProgress()}%)`
                : 'Stop & Save'
              : recordMode() === 'frame'
                ? 'Export MP4'
                : 'Record Video'}
          </button>
        </div>
      </header>

      {/* Main Preview Stage */}
      <main class='relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4'>
        <Show when={loading()}>
          <div class='absolute inset-0 z-10 flex items-center justify-center bg-[#0a0a0d]/90 text-sm text-[#9e9eb0]'>
            Loading FontSnap dataset...
          </div>
        </Show>
        <Show when={error()}>
          {(err) => (
            <div class='absolute inset-0 z-10 flex items-center justify-center bg-[#0a0a0d] text-sm text-red-400'>
              Error: {err()}
            </div>
          )}
        </Show>

        <div
          class='relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-md border border-[#24242d] bg-[#111115] shadow-2xl'
          style={{
            'aspect-ratio': `${activePreset().width} / ${activePreset().height}`,
            height: aspectId() === '9:16' ? '100%' : 'auto',
            width: aspectId() === '9:16' ? 'auto' : 'min(100%, 1200px)',
            'max-height': '100%',
            'max-width': '100%',
          }}
        >
          <canvas
            ref={(el) => {
              canvasRef = el;
            }}
            class='block size-full'
            onPointerMove={handleCanvasPointerMove}
            onPointerLeave={handleCanvasPointerLeave}
          />
          <Show when={recordStatus()}>
            {(msg) => (
              <div class='pointer-events-none absolute top-3 right-3 rounded bg-black/75 px-2.5 py-1 text-xs font-medium text-white backdrop-blur'>
                {msg()}
              </div>
            )}
          </Show>
        </div>
      </main>

      {/* Bottom Timeline & Controls */}
      <footer class='flex shrink-0 flex-col gap-2.5 border-t border-[#222229] bg-[#111116] px-4 py-3'>
        {/* Transport + Scrubber */}
        <div class='flex items-center gap-3'>
          <div class='flex items-center gap-1.5'>
            <button
              type='button'
              disabled={recording() || cursorLensMode()}
              class='flex h-7 w-16 cursor-pointer items-center justify-center rounded border border-[#2f2f39] bg-[#1c1c24] text-xs font-semibold text-white hover:bg-[#262630] disabled:opacity-40'
              onClick={() => setPlaying((p) => !p)}
            >
              {playing() ? 'Pause' : 'Play'}
            </button>
            <button
              type='button'
              disabled={recording() || cursorLensMode()}
              class='flex h-7 cursor-pointer items-center justify-center rounded border border-[#2f2f39] bg-[#18181f] px-2.5 text-xs text-[#c2c2ce] hover:bg-[#24242e] hover:text-white disabled:opacity-40'
              onClick={() => {
                setCurrentTime(0);
                setPlaying(true);
              }}
            >
              Restart
            </button>
            <button
              type='button'
              disabled={recording()}
              class={
                looping()
                  ? 'flex h-7 cursor-pointer items-center justify-center rounded border border-white/30 bg-white/10 px-2 text-xs text-white disabled:opacity-40'
                  : 'flex h-7 cursor-pointer items-center justify-center rounded border border-[#2f2f39] bg-[#18181f] px-2 text-xs text-[#8a8a9a] disabled:opacity-40'
              }
              onClick={() => setLooping((v) => !v)}
            >
              Loop
            </button>
          </div>

          {/* Scrubber with Act Markers */}
          <div class='relative flex flex-1 flex-col gap-1'>
            <div class='flex items-center justify-between text-[11px] text-[#9a9aad]'>
              <span class='font-medium text-[#d8d8e4]'>
                {cursorLensMode() ? 'Interactive Cursor Lens Mode' : actLabel()}
              </span>
              <span class='tabular-nums'>
                {currentTime().toFixed(2)}s / {durationSec().toFixed(1)}s
              </span>
            </div>
            <div class='relative flex h-5 items-center'>
              {/* Act background bands */}
              <div class='pointer-events-none absolute inset-x-0 flex h-2 overflow-hidden rounded-full bg-[#1f1f27]'>
                <div
                  class='h-full bg-[#383846]'
                  style={{ width: '11%' }}
                  title='Scatter'
                />
                <div
                  class='h-full bg-[#52526a]'
                  style={{ width: '14%' }}
                  title='Morph'
                />
                <div
                  class='h-full bg-[#3d5a80]'
                  style={{ width: '59%' }}
                  title='Dock Cruise'
                />
                <div
                  class='h-full bg-[#454558]'
                  style={{ width: '16%' }}
                  title='Zoom Out'
                />
              </div>
              <div
                class='pointer-events-none absolute left-0 h-2 rounded-l-full bg-white/85'
                style={{ width: `${progressPct()}%` }}
              />
              <input
                type='range'
                min={0}
                max={durationSec()}
                step={0.01}
                disabled={recording() || cursorLensMode()}
                value={currentTime()}
                class='relative z-10 h-5 w-full cursor-pointer opacity-0 disabled:cursor-default'
                onInput={(e) => {
                  const v = parseFloat(e.currentTarget.value);
                  setCurrentTime(v);
                  renderAtTime(v);
                }}
              />
            </div>
          </div>
        </div>

        {/* Fine-tuning sliders */}
        <div class='flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-[#1c1c24] pt-2 text-[11px] text-[#9e9eb0]'>
          <label class='flex items-center gap-2'>
            <span>Duration</span>
            <input
              type='range'
              min={12}
              max={30}
              step={1}
              disabled={recording()}
              value={durationSec()}
              class='w-20 accent-white'
              onInput={(e) => setDurationSec(Number(e.currentTarget.value))}
            />
            <span class='w-7 text-right text-white tabular-nums'>
              {durationSec()}s
            </span>
          </label>

          <label class='flex items-center gap-2'>
            <span>Fisheye</span>
            <input
              type='range'
              min={0}
              max={1.3}
              step={0.05}
              value={fisheyeStrength()}
              class='w-24 accent-white'
              onInput={(e) =>
                setFisheyeStrength(parseFloat(e.currentTarget.value))
              }
            />
            <span class='w-8 text-right text-white tabular-nums'>
              {fisheyeStrength().toFixed(2)}
            </span>
          </label>

          <label class='flex items-center gap-2'>
            <span>Lens Size</span>
            <input
              type='range'
              min={0.12}
              max={0.45}
              step={0.01}
              value={fisheyeRadius()}
              class='w-24 accent-white'
              onInput={(e) =>
                setFisheyeRadius(parseFloat(e.currentTarget.value))
              }
            />
            <span class='w-8 text-right text-white tabular-nums'>
              {Math.round(fisheyeRadius() * 100)}%
            </span>
          </label>

          <label
            class='flex items-center gap-2'
            title='Smaller = gentler, smoother fisheye curve; larger = sharper lens edge'
          >
            <span>Falloff</span>
            <input
              type='range'
              min={0.5}
              max={1.6}
              step={0.05}
              value={fisheyeSoftness()}
              class='w-20 accent-white'
              onInput={(e) =>
                setFisheyeSoftness(parseFloat(e.currentTarget.value))
              }
            />
            <span class='w-8 text-right text-white tabular-nums'>
              {fisheyeSoftness().toFixed(2)}
            </span>
          </label>

          <label class='flex items-center gap-2'>
            <span>Zoom</span>
            <input
              type='range'
              min={1.2}
              max={4.0}
              step={0.05}
              value={cruiseZoom()}
              class='w-24 accent-white'
              onInput={(e) => setCruiseZoom(parseFloat(e.currentTarget.value))}
            />
            <span class='w-8 text-right text-white tabular-nums'>
              {cruiseZoom().toFixed(1)}×
            </span>
          </label>

          <label class='flex items-center gap-2'>
            <span>Cluster Color</span>
            <input
              type='range'
              min={0}
              max={1}
              step={0.05}
              value={clusterColorIntensity()}
              class='w-20 accent-white'
              onInput={(e) =>
                setClusterColorIntensity(parseFloat(e.currentTarget.value))
              }
            />
            <span class='w-8 text-right text-white tabular-nums'>
              {Math.round(clusterColorIntensity() * 100)}%
            </span>
          </label>

          <label class='flex items-center gap-2'>
            <span>Glyph</span>
            <input
              type='text'
              value={previewText()}
              placeholder='Auto (app default)'
              class='w-32 rounded border border-[#2b2b34] bg-[#18181f] px-2 py-0.5 text-xs text-white outline-none placeholder:text-[#666677] focus:border-white/50'
              onInput={(e) => setPreviewText(e.currentTarget.value)}
            />
          </label>

          <div class='flex items-center gap-1.5'>
            <span>Intro</span>
            <div class='flex overflow-hidden rounded border border-[#2b2b34] bg-[#16161c]'>
              <For each={['UMAP', 't-SNE'] as const}>
                {(word) => (
                  <button
                    type='button'
                    disabled={recording()}
                    class={
                      titleStartWord() === word
                        ? 'cursor-pointer border-0 bg-white px-2 py-0.5 text-[11px] font-semibold text-black disabled:opacity-50'
                        : 'cursor-pointer border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-[#a0a0b0] hover:text-white disabled:opacity-50'
                    }
                    onClick={() => setTitleStartWord(word)}
                  >
                    {word}
                  </button>
                )}
              </For>
            </div>
          </div>

          <button
            type='button'
            disabled={recording()}
            class={
              showFontNames()
                ? 'cursor-pointer rounded border border-white/30 bg-white/15 px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-50'
                : 'cursor-pointer rounded border border-[#2b2b34] bg-[#16161c] px-2 py-0.5 text-[11px] font-medium text-[#8a8a9a] hover:text-white disabled:opacity-50'
            }
            onClick={() => setShowFontNames((v) => !v)}
          >
            Names: {showFontNames() ? 'ON' : 'OFF'}
          </button>
        </div>
      </footer>
    </div>
  );
}
