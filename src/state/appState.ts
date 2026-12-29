import { batch, createMemo, createSignal } from 'solid-js';
import type { Accessor } from 'solid-js';
import type {
  FontDataset,
  FontSelectionKey,
  FontVariant,
  WeightStep,
} from '../types/font.ts';
import { getSelectionKeyId, withFontWeight } from '../types/font.ts';
import { resolveDisplayText } from '../components/specimenModel.ts';
import { loadFontDataset } from '../services/datasetService.ts';
import { getSavedHistory, saveHistory } from '../services/db.ts';
import { fontLoader } from '../services/fontLoader.ts';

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
  mode?: 'center' | 'ensureVisible';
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

/**
 * Single Source of Truth for Font ShuffleSnap application state.
 * - `activeMapWeight` switches the ShuffleSnap map to that weight's dedicated
 *   precomputed FontCLIP pangram grid, keeping spatial positions fixed across
 *   preview text edits so users build spatial memory.
 * - `selectedSelection` and `historySelections` store `(fontId, weight)` pairs.
 *   Switching map weights automatically re-selects the same family at the new
 *   weight when available (leaving `historySelections` intact), and preserves
 *   the current selection when the family does not exist in the new weight.
 */
export function createFontExplorerState(): FontExplorerState {
  const [dataset, setDataset] = createSignal<FontDataset | null>(null);
  const [activeMapWeight, setActiveMapWeightSignal] =
    createSignal<WeightStep>(400);
  const [previewText, setPreviewTextSignal] = createSignal('');
  const [selectedSelection, setSelectedSelection] =
    createSignal<FontSelectionKey | null>(null);
  const [historySelections, setHistorySelections] = createSignal<
    FontSelectionKey[]
  >([]);
  const [focusRequest, setFocusRequest] = createSignal<FocusRequest | null>(
    null,
  );
  const [error, setError] = createSignal<string | null>(null);

  let focusSeq = 0;

  const fontById = createMemo(() => {
    const map = new Map<string, FontVariant>();
    const data = dataset();
    if (!data) return map;
    for (const font of data.fonts) {
      map.set(font.id, font);
    }
    return map;
  });

  // Precomputed full map for the active weight (spatial layout stays constant across preview text)
  const activeMap = createMemo<ActiveWeightMap | null>(() => {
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
      const [datasetIdx, col, row, embedX, embedY] = entries[i];
      const base = data.fonts[datasetIdx];
      fonts[i] = withFontWeight(
        base,
        weight,
        col,
        row,
        embedX ?? base.embedX,
        embedY ?? base.embedY,
      );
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
      fontLoader.request(
        current,
        resolveDisplayText(value, current),
        current.weight,
        true,
      );
    }
  };

  const setActiveMapWeight = (weight: WeightStep) => {
    if (weight === activeMapWeight()) return;
    const current = selectedSelection();
    const data = dataset();
    const base = current ? fontById().get(current.fontId) : undefined;
    const hasSameFontInWeight = (() => {
      if (!current || !data || !base) return false;
      const layout = data.weightMaps?.[String(weight)];
      if (layout) {
        return layout.entries.some(
          ([datasetIdx]) => data.fonts[datasetIdx]?.id === current.fontId,
        );
      }
      return base.availableWeights.includes(weight);
    })();

    batch(() => {
      setActiveMapWeightSignal(weight);
      if (current && base && hasSameFontInWeight) {
        if (current.weight !== weight) {
          setSelectedSelection({ fontId: current.fontId, weight });
          fontLoader.request(
            base,
            resolveDisplayText(previewText(), base),
            weight,
            true,
          );
        }
        focusSeq += 1;
        setFocusRequest({
          fontId: current.fontId,
          weight,
          seq: focusSeq,
          mode: 'ensureVisible',
        });
      }
    });
  };

  const commitSelection = (
    selection: FontSelectionKey,
    options?: { focusMap?: boolean; switchMapWeight?: boolean },
  ) => {
    const base = fontById().get(selection.fontId);
    if (!base) return;

    setSelectedSelection(selection);
    fontLoader.request(
      base,
      resolveDisplayText(previewText(), base),
      selection.weight,
      true,
    );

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
        mode: 'center',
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
            resolveDisplayText(previewText(), initialBase),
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
