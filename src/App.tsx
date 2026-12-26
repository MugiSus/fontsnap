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
      class='block shrink-0'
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

function FisheyeIcon() {
  return (
    <svg
      class='block shrink-0'
      width='15'
      height='15'
      viewBox='0 0 16 16'
      fill='none'
      stroke='currentColor'
      stroke-width='1.5'
      aria-hidden='true'
    >
      <circle cx='8' cy='8' r='6.25' />
      <circle cx='8' cy='8' r='2.5' />
    </svg>
  );
}

export function App() {
  const explorer = createFontExplorerState();
  const [hoveredFont, setHoveredFont] = createSignal<FontVariant | null>(null);
  const [activeHistoryIdx, setActiveHistoryIdx] = createSignal(0);
  const [fisheyeEnabled, setFisheyeEnabled] = createSignal(false);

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
      weightGroupRef?.querySelectorAll<HTMLButtonElement>('[data-weight-btn]');
    buttons?.[nextIdx]?.focus();
  }

  function handleHistoryRowKeyDown(e: KeyboardEvent, index: number): void {
    const items = explorer.historyItems();
    const len = items.length;
    if (len === 0) return;

    const focusRow = (targetIdx: number) => {
      setActiveHistoryIdx(targetIdx);
      const buttons = historyListRef?.querySelectorAll<HTMLButtonElement>(
        '[data-history-select]',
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
    <div class='flex h-dvh w-screen flex-col bg-white text-black'>
      <header class='flex w-full flex-col items-stretch border-b border-black bg-white md:h-16 md:min-h-16 md:flex-row'>
        <textarea
          class='h-12 min-w-0 flex-1 resize-none overflow-x-auto overflow-y-hidden border-0 bg-white px-3.5 py-3 font-[inherit] text-[17px] leading-6 whitespace-nowrap text-black outline-none placeholder:text-[#888888] md:h-full md:px-5 md:py-[18px] md:text-[20px] md:leading-[27px]'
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
        <div class='flex w-full shrink-0 items-center justify-between gap-0 border-t border-[#e5e5e5] px-3 py-1.5 md:w-auto md:justify-start md:gap-2 md:border-t-0 md:px-4 md:py-0'>
          <div
            ref={(el) => {
              weightGroupRef = el;
            }}
            class='contents'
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
                    data-weight-btn=''
                    class={
                      isSelected()
                        ? 'flex size-7 shrink-0 items-center justify-center border-0 bg-black p-0 font-inter text-xs text-white tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black md:size-8 md:text-sm'
                        : 'flex size-7 shrink-0 items-center justify-center border-0 bg-white p-0 font-inter text-xs text-black tabular-nums hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black md:size-8 md:text-sm'
                    }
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
          <button
            type='button'
            aria-pressed={fisheyeEnabled()}
            aria-label='Toggle fisheye lens'
            title='Fisheye lens'
            class={
              fisheyeEnabled()
                ? 'flex size-7 shrink-0 cursor-pointer items-center justify-center border-0 bg-black p-0 font-inter text-xs font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black md:h-8 md:w-auto md:gap-1.5 md:px-2.5'
                : 'flex size-7 shrink-0 cursor-pointer items-center justify-center border-0 bg-white p-0 font-inter text-xs font-medium text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black md:h-8 md:w-auto md:gap-1.5 md:px-2.5'
            }
            onClick={() => setFisheyeEnabled((v) => !v)}
          >
            <FisheyeIcon />
            <span class='hidden md:inline'>Fisheye</span>
          </button>
        </div>
      </header>

      <main class='flex min-h-0 w-full flex-1 flex-col xl:flex-row'>
        <section
          class='relative min-h-0 min-w-0 flex-1 overflow-hidden bg-white xl:order-2 xl:h-full'
          aria-label='Font ShuffleSnap Map'
        >
          <Show
            when={explorer.activeMap()}
            fallback={
              <div class='flex size-full items-center justify-center text-[13px] text-[#666666]'>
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
                  <div class='flex size-full items-center justify-center text-[13px] text-[#666666]'>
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
                  fisheyeEnabled={fisheyeEnabled()}
                  onSelectFont={explorer.selectFromMap}
                  onHoverFont={setHoveredFont}
                  onClearSelection={explorer.clearSelection}
                />
              </Show>
            )}
          </Show>
        </section>

        <aside class='flex h-[clamp(210px,36dvh,320px)] w-full shrink-0 flex-row border-t border-black xl:order-1 xl:h-full xl:w-[calc((100dvh-64px)/2)] xl:max-w-[45vw] xl:flex-col xl:border-t-0 xl:border-r'>
          <section
            class='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-r border-black xl:border-r-0 xl:border-b'
            aria-label='Font Specimen'
          >
            <Show
              when={specimenDisplayFont()}
              fallback={
                <div class='flex size-full items-center justify-center text-[13px] text-[#666666]'>
                  Select a font
                </div>
              }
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

          <section
            class='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
            aria-label='Selection History'
          >
            <div class='flex shrink-0 items-center justify-between gap-2 border-b border-black py-1.5 pr-1.5 pl-3 xl:py-2 xl:pr-2 xl:pl-4'>
              <span class='text-xs font-semibold text-black'>History</span>
              <Show
                when={downloadAllUrl()}
                fallback={
                  <span class='pointer-events-none inline-flex cursor-default items-center gap-[5px] border-0 bg-transparent p-1 text-[10px] font-medium whitespace-nowrap text-black no-underline opacity-35 xl:p-1.5 xl:text-[11px]'>
                    Download All Fonts
                    <DownloadIcon />
                  </span>
                }
              >
                {(url) => (
                  <a
                    class='inline-flex cursor-pointer items-center gap-[5px] border-0 bg-transparent p-1 text-[10px] font-medium whitespace-nowrap text-black no-underline hover:bg-[#efefef] xl:p-1.5 xl:text-[11px]'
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
              class='min-h-0 flex-1 overflow-x-hidden overflow-y-auto'
              role='list'
              aria-label='Selected fonts history'
            >
              <Show
                when={explorer.historyItems().length > 0}
                fallback={
                  <div class='p-4 text-[13px] text-[#666666]'>
                    No fonts selected yet.
                  </div>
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
      </main>
    </div>
  );
}
