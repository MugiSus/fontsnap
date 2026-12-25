import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import type {
  FontDataset,
  FontSelectionKey,
  FontVariant,
  WeightStep,
} from '../types/font.ts';
import { getSelectionKeyId, withFontWeight } from '../types/font.ts';
import {
  DEFAULT_SPECIMEN_TEXT,
  resolveDisplayText,
} from '../components/specimenModel.ts';
import { loadFontDataset } from '../services/datasetService.ts';
import { getSavedHistory, saveHistory } from '../services/db.ts';
import { fontLoader } from '../services/fontLoader.ts';
import {
  LIVE_GLYPH_TILE_PX,
  rasterizeGlyphBitmaps,
} from '../services/glyphRasterizer.ts';
import { mapWorkerClient } from '../services/mapWorkerClient.ts';
import {
  analyzePreviewScripts,
  fontSupportsScriptFilter,
} from '../services/scriptDetector.ts';

export interface ActiveWeightMap {
  weight: WeightStep;
  filterKey: string;
  gridCols: number;
  gridRows: number;
  fonts: FontVariant[];
  gridIndex: Int32Array;
}

export interface FocusRequest {
  fontId: string;
  weight: WeightStep;
  seq: number;
}

export interface HistoryItem {
  selection: FontSelectionKey;
  key: string;
  font: FontVariant;
}

export interface FontExplorerState {
  dataset: Accessor<FontDataset | null>;
  activeMapWeight: Accessor<WeightStep>;
  activeMap: Accessor<ActiveWeightMap | null>;
  previewText: Accessor<string>;
  selectedSelection: Accessor<FontSelectionKey | null>;
  selectedFont: Accessor<FontVariant | null>;
  historyItems: Accessor<HistoryItem[]>;
  focusRequest: Accessor<FocusRequest | null>;
  error: Accessor<string | null>;
  setPreviewText: (value: string) => void;
  setActiveMapWeight: (weight: WeightStep) => void;
  selectFromMap: (
    font: FontVariant,
    options?: { allowToggle?: boolean },
  ) => void;
  selectFromHistory: (selection: FontSelectionKey) => void;
  removeFromHistory: (selection: FontSelectionKey) => void;
  clearSelection: () => void;
  initialize: () => Promise<void>;
}

const MAX_HISTORY_ITEMS = 100;
const GLYPH_RECOMPUTE_DEBOUNCE_MS = 350;

/**
 * Single Source of Truth for Font ShuffleSnap application state.
 * - `activeMapWeight` switches the ShuffleSnap map to that weight's dedicated grid.
 * - When `previewText` contains non-ASCII scripts (e.g. Japanese, Korean, Cyrillic,
 *   Arabic, Greek, Latin-Extended), filters to compatible fonts and recomputes a
 *   fresh ShuffleSnap grid in the persistent Web Worker (cached per weight+script).
 * - `selectedSelection` and `historySelections` store `(fontId, weight)` pairs so
 *   switching map weights never mutates History items or the selected Specimen.
 */
export function createFontExplorerState(): FontExplorerState {
  const [dataset, setDataset] = createSignal<FontDataset | null>(null);
  const [activeMapWeight, setActiveMapWeightSignal] =
    createSignal<WeightStep>(400);
  const [previewText, setPreviewTextSignal] = createSignal('Aa');
  const [selectedSelection, setSelectedSelection] =
    createSignal<FontSelectionKey | null>(null);
  const [historySelections, setHistorySelections] = createSignal<
    FontSelectionKey[]
  >([]);
  const [focusRequest, setFocusRequest] = createSignal<FocusRequest | null>(
    null,
  );
  const [filteredMap, setFilteredMap] = createSignal<ActiveWeightMap | null>(
    null,
  );
  const [error, setError] = createSignal<string | null>(null);

  let focusSeq = 0;
  let recomputeSeq = 0;
  const scriptMapCache = new Map<string, ActiveWeightMap>();
  const glyphMapCache = new Map<string, ActiveWeightMap>();

  const fontById = createMemo(() => {
    const map = new Map<string, FontVariant>();
    const data = dataset();
    if (!data) return map;
    for (const font of data.fonts) {
      map.set(font.id, font);
    }
    return map;
  });

  const displayPreviewText = createMemo(() =>
    resolveDisplayText(previewText()),
  );
  const isCustomPreviewText = createMemo(
    () => displayPreviewText() !== DEFAULT_SPECIMEN_TEXT,
  );
  const scriptFilter = createMemo(() => analyzePreviewScripts(previewText()));

  // Precomputed full map for the active weight (used instantly when no script filter is active)
  const defaultWeightMap = createMemo<ActiveWeightMap | null>(() => {
    const data = dataset();
    if (!data) return null;
    const weight = activeMapWeight();
    const layout = data.weightMaps?.[String(weight)];
    if (!layout) {
      const gridIndex = new Int32Array(data.gridCols * data.gridRows).fill(-1);
      for (let i = 0; i < data.fonts.length; i++) {
        const f = data.fonts[i];
        gridIndex[f.gridY * data.gridCols + f.gridX] = i;
      }
      return {
        weight,
        filterKey: 'default',
        gridCols: data.gridCols,
        gridRows: data.gridRows,
        fonts: data.fonts,
        gridIndex,
      };
    }

    const { gridCols, gridRows, entries } = layout;
    const fonts: FontVariant[] = Array.from({ length: entries.length });
    const gridIndex = new Int32Array(gridCols * gridRows).fill(-1);

    for (let i = 0; i < entries.length; i++) {
      const [datasetIdx, col, row] = entries[i];
      const base = data.fonts[datasetIdx];
      fonts[i] = withFontWeight(base, weight, col, row);
      if (col >= 0 && col < gridCols && row >= 0 && row < gridRows) {
        gridIndex[row * gridCols + col] = i;
      }
    }

    return {
      weight,
      filterKey: 'default',
      gridCols,
      gridRows,
      fonts,
      gridIndex,
    };
  });

  // Recompute map for script-filtered and/or custom preview text (no font-count cap):
  // 1. Default ('Aa'): instant precomputed FontCLIP pangram layout
  // 2. Custom text: immediate script-filtered layout if needed, followed by debounced
  //    live glyph rasterization -> HOG + PCA + UMAP + AHC + ShuffleSnap in Web Worker
  createEffect(() => {
    const data = dataset();
    const filter = scriptFilter();
    const weight = activeMapWeight();
    const display = displayPreviewText();
    const isCustom = isCustomPreviewText();

    if (!data || (!isCustom && filter.isDefault)) {
      recomputeSeq += 1;
      setFilteredMap(null);
      return;
    }

    const glyphCacheKey = `${weight}:${display}`;
    const cachedGlyphMap = glyphMapCache.get(glyphCacheKey);
    if (cachedGlyphMap) {
      recomputeSeq += 1;
      setFilteredMap(cachedGlyphMap);
      return;
    }

    const matched: FontVariant[] = [];
    for (let i = 0; i < data.fonts.length; i++) {
      const f = data.fonts[i];
      if (
        f.availableWeights.includes(weight) &&
        fontSupportsScriptFilter(f, filter)
      ) {
        matched.push(f);
      }
    }

    if (matched.length === 0) {
      const emptyMap: ActiveWeightMap = {
        weight,
        filterKey: glyphCacheKey,
        gridCols: 0,
        gridRows: 0,
        fonts: [],
        gridIndex: new Int32Array(0),
      };
      glyphMapCache.set(glyphCacheKey, emptyMap);
      setFilteredMap(emptyMap);
      return;
    }

    const seq = ++recomputeSeq;
    const cols = Math.max(1, Math.ceil(Math.sqrt(matched.length)));
    const rows = Math.max(1, Math.ceil(matched.length / cols));

    // Phase 1: if script-filtered, immediately show fast precomputed-embedding layout
    if (!filter.isDefault) {
      const scriptCacheKey = `${weight}:${filter.key}`;
      const cachedScript = scriptMapCache.get(scriptCacheKey);
      if (cachedScript) {
        setFilteredMap(cachedScript);
      } else {
        const points = matched.map((f) => ({ x: f.embedX, y: f.embedY }));
        void mapWorkerClient
          .runShuffleSnap(points, cols, rows, 0)
          .then((res) => {
            if (seq !== recomputeSeq) return;
            const snappedFonts = matched.map((base, idx) =>
              withFontWeight(
                base,
                weight,
                res.cells[idx].col,
                res.cells[idx].row,
              ),
            );
            const nextMap: ActiveWeightMap = {
              weight,
              filterKey: scriptCacheKey,
              gridCols: res.cols,
              gridRows: res.rows,
              fonts: snappedFonts,
              gridIndex: res.gridIndex,
            };
            scriptMapCache.set(scriptCacheKey, nextMap);
            setFilteredMap(nextMap);
          })
          .catch(() => {
            // Keep previous map on unexpected worker error
          });
      }
    } else {
      // Custom Latin/ASCII text: keep default weight map visible while computing live glyph layout
      setFilteredMap(null);
    }

    // Phase 2: debounced live glyph-shape feature extraction + ShuffleSnap (zero font cap)
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (controller.signal.aborted || seq !== recomputeSeq) return;
      const weightedFonts = matched.map((base) => withFontWeight(base, weight));
      const loadEntries = weightedFonts.map((font) => ({ font, weight }));

      void (async () => {
        await fontLoader.ensureManyLoaded(
          loadEntries,
          display,
          controller.signal,
        );
        if (controller.signal.aborted || seq !== recomputeSeq) return;

        const packedBitmaps = await rasterizeGlyphBitmaps(
          weightedFonts,
          display,
          controller.signal,
        );
        if (
          !packedBitmaps ||
          controller.signal.aborted ||
          seq !== recomputeSeq
        ) {
          return;
        }

        const res = await mapWorkerClient.runGlyphShuffleSnap(
          packedBitmaps,
          weightedFonts.length,
          LIVE_GLYPH_TILE_PX,
          cols,
          rows,
          0,
        );
        if (controller.signal.aborted || seq !== recomputeSeq) return;

        const liveFonts: FontVariant[] = matched.map((base, idx) => ({
          ...withFontWeight(
            base,
            weight,
            res.cells[idx].col,
            res.cells[idx].row,
          ),
          embedX: Number(res.points[idx].x.toFixed(4)),
          embedY: Number(res.points[idx].y.toFixed(4)),
          clusterId: res.clusterIds[idx],
          clusterAngle: Number(res.clusterAngles[idx].toFixed(4)),
          clusterColor: res.clusterColors[idx],
          clusterCssColor: res.clusterCssColors[idx],
        }));

        const nextMap: ActiveWeightMap = {
          weight,
          filterKey: glyphCacheKey,
          gridCols: res.cols,
          gridRows: res.rows,
          fonts: liveFonts,
          gridIndex: res.gridIndex,
        };
        glyphMapCache.set(glyphCacheKey, nextMap);
        setFilteredMap(nextMap);
      })().catch(() => {
        // Keep current map on cancellation or worker error
      });
    }, GLYPH_RECOMPUTE_DEBOUNCE_MS);

    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });

  const activeMap = createMemo<ActiveWeightMap | null>(() => {
    const custom = filteredMap();
    if (custom && (isCustomPreviewText() || !scriptFilter().isDefault)) {
      return custom;
    }
    return defaultWeightMap();
  });

  const selectedFont = createMemo<FontVariant | null>(() => {
    const sel = selectedSelection();
    if (!sel) return null;
    const map = activeMap();
    if (map && map.weight === sel.weight) {
      const onMap = map.fonts.find((f) => f.id === sel.fontId);
      if (onMap) return onMap;
    }
    const base = fontById().get(sel.fontId);
    if (!base) return null;
    return withFontWeight(base, sel.weight);
  });

  const historyItems = createMemo<HistoryItem[]>(() => {
    const lookup = fontById();
    const resolved: HistoryItem[] = [];
    for (const selection of historySelections()) {
      const base = lookup.get(selection.fontId);
      if (!base) continue;
      resolved.push({
        selection,
        key: getSelectionKeyId(selection),
        font: withFontWeight(base, selection.weight),
      });
    }
    return resolved;
  });

  const setPreviewText = (value: string) => {
    setPreviewTextSignal(value);
    const current = selectedFont();
    if (current) {
      fontLoader.request(current, value, current.weight, true);
    }
  };

  const setActiveMapWeight = (weight: WeightStep) => {
    setActiveMapWeightSignal(weight);
  };

  const commitSelection = (
    selection: FontSelectionKey,
    options?: { focusMap?: boolean; switchMapWeight?: boolean },
  ) => {
    const base = fontById().get(selection.fontId);
    if (!base) return;

    setSelectedSelection(selection);
    fontLoader.request(base, previewText(), selection.weight, true);

    const targetKey = getSelectionKeyId(selection);
    setHistorySelections((prev) => {
      const next = [
        selection,
        ...prev.filter((item) => getSelectionKeyId(item) !== targetKey),
      ].slice(0, MAX_HISTORY_ITEMS);
      void saveHistory(next);
      return next;
    });

    if (options?.switchMapWeight) {
      setActiveMapWeightSignal(selection.weight);
    }
    if (options?.focusMap) {
      focusSeq += 1;
      setFocusRequest({
        fontId: selection.fontId,
        weight: selection.weight,
        seq: focusSeq,
      });
    }
  };

  const selectFromMap = (
    font: FontVariant,
    options?: { allowToggle?: boolean },
  ) => {
    const nextWeight = activeMapWeight();
    const current = selectedSelection();
    if (
      options?.allowToggle !== false &&
      current &&
      current.fontId === font.id &&
      current.weight === nextWeight
    ) {
      clearSelection();
      return;
    }
    commitSelection({ fontId: font.id, weight: nextWeight });
  };

  const selectFromHistory = (selection: FontSelectionKey) => {
    commitSelection(selection, { switchMapWeight: true, focusMap: true });
  };

  const removeFromHistory = (selection: FontSelectionKey) => {
    const targetKey = getSelectionKeyId(selection);
    setHistorySelections((prev) => {
      const next = prev.filter((item) => getSelectionKeyId(item) !== targetKey);
      void saveHistory(next);
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedSelection(null);
  };

  const initialize = async () => {
    try {
      const [loaded, savedHistory] = await Promise.all([
        loadFontDataset(),
        getSavedHistory(),
      ]);

      setDataset(loaded.dataset);

      const lookup = fontById();
      const validHistory = savedHistory.filter((entry) => {
        const fam = lookup.get(entry.fontId);
        return fam !== undefined && fam.availableWeights.includes(entry.weight);
      });

      if (validHistory.length > 0) {
        setHistorySelections(validHistory);
        setSelectedSelection(validHistory[0]);
        setActiveMapWeightSignal(validHistory[0].weight);
        const initialBase = lookup.get(validHistory[0].fontId);
        if (initialBase) {
          fontLoader.request(
            initialBase,
            previewText(),
            validHistory[0].weight,
            true,
          );
        }
      } else if (loaded.dataset.fonts.length > 0) {
        const initial =
          loaded.dataset.fonts.find(
            (f) =>
              f.family === 'Libre Baskerville' &&
              f.availableWeights.includes(400),
          ) ??
          loaded.dataset.fonts.find((f) => f.availableWeights.includes(400)) ??
          loaded.dataset.fonts[0];
        commitSelection({ fontId: initial.id, weight: 400 });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initialize');
    }
  };

  return {
    dataset,
    activeMapWeight,
    activeMap,
    previewText,
    selectedSelection,
    selectedFont,
    historyItems,
    focusRequest,
    error,
    setPreviewText,
    setActiveMapWeight,
    selectFromMap,
    selectFromHistory,
    removeFromHistory,
    clearSelection,
    initialize,
  };
}
