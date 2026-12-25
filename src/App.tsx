import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { FontSpecimen } from './components/FontSpecimen.tsx';
import { FontMapCanvas } from './components/FontMapCanvas.tsx';
import { createFontExplorerState } from './state/appState.ts';
import type { FontVariant } from './types/font.ts';
import { getSelectionKeyId, WEIGHT_NAMES, WEIGHT_STEPS } from './types/font.ts';

const WEIGHT_BUTTON_LABELS: Record<number, string> = {
  100: '1',
  200: '2',
  300: '3',
  400: 'R',
  500: '5',
  600: '6',
  700: 'B',
  800: '8',
  900: '9',
};

function DownloadIcon() {
  return (
    <svg
      class='download-icon'
      width='13'
      height='13'
      viewBox='0 0 16 16'
      fill='none'
      stroke='currentColor'
      stroke-width='1.6'
      stroke-linecap='square'
      stroke-linejoin='miter'
      aria-hidden='true'
    >
      <path d='M8 2v8.5' />
      <path d='M4.25 7.25 8 11l3.75-3.75' />
      <path d='M2.5 13.5h11' />
    </svg>
  );
}

export function App() {
  const explorer = createFontExplorerState();
  const [hoveredFont, setHoveredFont] = createSignal<FontVariant | null>(null);
  const [activeHistoryIdx, setActiveHistoryIdx] = createSignal(0);

  let weightGroupRef: HTMLDivElement | undefined = undefined;
  let historyListRef: HTMLDivElement | undefined = undefined;

  const clampedHistoryIdx = createMemo(() => {
    const len = explorer.historyItems().length;
    if (len === 0) return 0;
    return Math.min(activeHistoryIdx(), len - 1);
  });

  function handleWeightKeyDown(e: KeyboardEvent, index: number): void {
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (index + 1) % WEIGHT_STEPS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (index - 1 + WEIGHT_STEPS.length) % WEIGHT_STEPS.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = WEIGHT_STEPS.length - 1;
    }
    if (nextIdx < 0) return;

    e.preventDefault();
    const nextWeight = WEIGHT_STEPS[nextIdx];
    explorer.setActiveMapWeight(nextWeight);
    const buttons =
      weightGroupRef?.querySelectorAll<HTMLButtonElement>('.weight-btn');
    buttons?.[nextIdx]?.focus();
  }

  function handleHistoryRowKeyDown(e: KeyboardEvent, index: number): void {
    const items = explorer.historyItems();
    const len = items.length;
    if (len === 0) return;

    const focusRow = (targetIdx: number) => {
      setActiveHistoryIdx(targetIdx);
      const buttons = historyListRef?.querySelectorAll<HTMLButtonElement>(
        '.specimen-history-select',
      );
      const btn = buttons?.[targetIdx];
      btn?.focus();
      btn?.scrollIntoView({ block: 'nearest' });
    };

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusRow(Math.min(len - 1, index + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusRow(Math.max(0, index - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusRow(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusRow(len - 1);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      const target = items[index];
      if (!target) return;
      explorer.removeFromHistory(target.selection);
      const nextLen = len - 1;
      if (nextLen > 0) {
        const nextIdx = Math.min(index, nextLen - 1);
        queueMicrotask(() => focusRow(nextIdx));
      }
    }
  }

  const specimenDisplayFont = createMemo(
    () => hoveredFont() ?? explorer.selectedFont(),
  );

  const specimenCompareBaseFont = createMemo(() => {
    const hovered = hoveredFont();
    const selected = explorer.selectedFont();
    if (!hovered || !selected) return null;
    if (hovered.id === selected.id && hovered.weight === selected.weight) {
      return null;
    }
    return selected;
  });

  const downloadAllUrl = createMemo(() => {
    const families = Array.from(
      new Set(explorer.historyItems().map((item) => item.font.family)),
    );
    if (families.length === 0) return null;
    const encoded = families
      .map((fam) => encodeURIComponent(fam).replace(/%20/g, '+'))
      .join('|');
    return `https://fonts.google.com/download?family=${encoded}`;
  });

  const selectedKey = createMemo(() => {
    const sel = explorer.selectedSelection();
    return sel ? getSelectionKeyId(sel) : null;
  });

  const activeSelectedClusterId = createMemo(() => {
    const cid = explorer.selectedFont()?.clusterId;
    const map = explorer.activeMap();
    if (cid === undefined || !map) return -1;
    return map.fonts.some((f) => f.clusterId === cid) ? cid : -1;
  });

  onMount(() => {
    void explorer.initialize();
  });

  return (
    <div class='app-shell'>
      <header class='top-input-bar'>
        <textarea
          class='preview-textarea'
          rows={1}
          value={explorer.previewText()}
          placeholder='Type preview text...'
          aria-label='Preview text'
          onInput={(e) => {
            e.currentTarget.scrollTop = 0;
            explorer.setPreviewText(e.currentTarget.value);
          }}
          onScroll={(e) => {
            if (e.currentTarget.scrollTop !== 0) {
              e.currentTarget.scrollTop = 0;
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
        <div
          ref={(el) => {
            weightGroupRef = el;
          }}
          class='weight-selector'
          role='radiogroup'
          aria-label='Map weight selector'
        >
          <For each={WEIGHT_STEPS}>
            {(weight, index) => {
              const label =
                WEIGHT_BUTTON_LABELS[weight] ?? String(weight / 100);
              const isSelected = () => explorer.activeMapWeight() === weight;
              return (
                <button
                  type='button'
                  role='radio'
                  class={`weight-btn${isSelected() ? ' is-selected' : ''}`}
                  style={{ 'font-weight': String(weight) }}
                  tabIndex={isSelected() ? 0 : -1}
                  aria-checked={isSelected()}
                  title={`${WEIGHT_NAMES[weight] ?? weight} (${weight}) map`}
                  onKeyDown={(e) => handleWeightKeyDown(e, index())}
                  onClick={() => explorer.setActiveMapWeight(weight)}
                >
                  {label}
                </button>
              );
            }}
          </For>
        </div>
      </header>

      <main class='workspace'>
        <aside class='left-column'>
          <section class='specimen-pane' aria-label='Font Specimen'>
            <Show
              when={specimenDisplayFont()}
              fallback={<div class='loading-state'>Select a font</div>}
            >
              {(font) => (
                <FontSpecimen
                  font={font()}
                  compareBaseFont={specimenCompareBaseFont()}
                  previewText={explorer.previewText()}
                  selected={true}
                  variant='detail'
                  metadata={{
                    showLabel: true,
                    showFamily: true,
                    showWeightStyle: true,
                    showCharset: true,
                  }}
                />
              )}
            </Show>
          </section>

          <section class='history-pane' aria-label='Selection History'>
            <div class='history-header'>
              <span class='panel-label-text'>History</span>
              <Show
                when={downloadAllUrl()}
                fallback={
                  <span class='history-download-link is-disabled'>
                    Download All Fonts
                    <DownloadIcon />
                  </span>
                }
              >
                {(url) => (
                  <a
                    class='history-download-link'
                    href={url()}
                    target='_blank'
                    rel='noopener noreferrer'
                    title='Download all fonts in selection history from Google Fonts'
                  >
                    Download All Fonts
                    <DownloadIcon />
                  </a>
                )}
              </Show>
            </div>
            <div
              ref={(el) => {
                historyListRef = el;
              }}
              class='history-list'
              role='list'
              aria-label='Selected fonts history'
            >
              <Show
                when={explorer.historyItems().length > 0}
                fallback={
                  <div class='history-empty'>No fonts selected yet.</div>
                }
              >
                <For each={explorer.historyItems()}>
                  {(item, index) => (
                    <FontSpecimen
                      font={item.font}
                      previewText={explorer.previewText()}
                      selected={selectedKey() === item.key}
                      variant='history'
                      metadata={{ showFamily: true, showWeightStyle: true }}
                      rowTabIndex={index() === clampedHistoryIdx() ? 0 : -1}
                      onRowFocus={() => setActiveHistoryIdx(index())}
                      onRowKeyDown={(e) => handleHistoryRowKeyDown(e, index())}
                      onClick={() => explorer.selectFromHistory(item.selection)}
                      onRemove={() =>
                        explorer.removeFromHistory(item.selection)
                      }
                    />
                  )}
                </For>
              </Show>
            </div>
          </section>
        </aside>

        <section class='map-pane' aria-label='Font ShuffleSnap Map'>
          <Show
            when={explorer.activeMap()}
            fallback={
              <div class='loading-state'>
                {explorer.error()
                  ? `Error: ${explorer.error()}`
                  : 'Loading fonts...'}
              </div>
            }
          >
            {(map) => (
              <Show
                when={map().fonts.length > 0}
                fallback={
                  <div class='loading-state'>
                    No fonts available for this script and weight
                  </div>
                }
              >
                <FontMapCanvas
                  fonts={map().fonts}
                  gridIndex={map().gridIndex}
                  gridCols={map().gridCols}
                  gridRows={map().gridRows}
                  mapWeight={map().weight}
                  previewText={explorer.previewText()}
                  selectedSelection={explorer.selectedSelection()}
                  selectedClusterId={activeSelectedClusterId()}
                  focusRequest={explorer.focusRequest()}
                  onSelectFont={explorer.selectFromMap}
                  onHoverFont={setHoveredFont}
                  onClearSelection={explorer.clearSelection}
                />
              </Show>
            )}
          </Show>
        </section>
      </main>
    </div>
  );
}
