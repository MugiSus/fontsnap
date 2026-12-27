import {
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import { Popover } from '@kobalte/core/popover';
import { Switch } from '@kobalte/core/switch';
import { TextField } from '@kobalte/core/text-field';
import { ToggleGroup } from '@kobalte/core/toggle-group';
import { FontSpecimen } from './components/FontSpecimen.tsx';
import { FontMapCanvas } from './components/FontMapCanvas.tsx';
import { createFontExplorerState } from './state/appState.ts';
import type { FontVariant } from './types/font.ts';
import {
  getSelectionKeyId,
  isWeightStep,
  WEIGHT_NAMES,
  WEIGHT_STEPS,
} from './types/font.ts';

type DockSide = 'left' | 'bottom' | 'right' | 'hidden';

const DOCK_STORAGE_KEY = 'fontsnap:dock-side';

function isDockSide(value: unknown): value is DockSide {
  return (
    value === 'left' ||
    value === 'bottom' ||
    value === 'right' ||
    value === 'hidden'
  );
}

function getInitialDockSide(): DockSide {
  if (typeof window === 'undefined') return 'left';
  try {
    const saved = window.localStorage.getItem(DOCK_STORAGE_KEY);
    if (isDockSide(saved)) return saved;
  } catch {
    // Ignore storage errors
  }
  return window.innerWidth >= 1280 ? 'left' : 'bottom';
}

const DOCK_OPTIONS: readonly { side: DockSide; label: string }[] = [
  { side: 'left', label: 'Dock to left' },
  { side: 'bottom', label: 'Dock to bottom' },
  { side: 'right', label: 'Dock to right' },
  { side: 'hidden', label: 'Hide panel' },
];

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

function MoreVerticalIcon() {
  return (
    <svg
      class='block shrink-0'
      width='15'
      height='15'
      viewBox='0 0 16 16'
      fill='currentColor'
      aria-hidden='true'
    >
      <circle cx='8' cy='3.25' r='1.35' />
      <circle cx='8' cy='8' r='1.35' />
      <circle cx='8' cy='12.75' r='1.35' />
    </svg>
  );
}

function DockSideIcon(props: { side: DockSide }) {
  return (
    <svg
      class='block shrink-0'
      width='15'
      height='15'
      viewBox='0 0 16 16'
      fill='none'
      aria-hidden='true'
    >
      <rect
        x='1.75'
        y='2.25'
        width='12.5'
        height='11.5'
        stroke='currentColor'
        stroke-width='1.4'
      />
      <Show when={props.side === 'left'}>
        <rect
          x='2.25'
          y='2.75'
          width='4.25'
          height='10.5'
          fill='currentColor'
        />
      </Show>
      <Show when={props.side === 'right'}>
        <rect x='9.5' y='2.75' width='4.25' height='10.5' fill='currentColor' />
      </Show>
      <Show when={props.side === 'bottom'}>
        <rect x='2.25' y='9' width='11.5' height='4.25' fill='currentColor' />
      </Show>
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg
      class='block shrink-0'
      width='12'
      height='12'
      viewBox='0 0 16 16'
      fill='none'
      stroke='currentColor'
      stroke-width='1.6'
      stroke-linecap='square'
      aria-hidden='true'
    >
      <path d='M4 4l8 8M12 4l-8 8' />
    </svg>
  );
}

function ChevronUpIcon() {
  return (
    <svg
      class='block shrink-0'
      width='15'
      height='15'
      viewBox='0 0 16 16'
      fill='none'
      stroke='currentColor'
      stroke-width='1.5'
      stroke-linecap='square'
      stroke-linejoin='miter'
      aria-hidden='true'
    >
      <path d='M3.75 10 8 5.75 12.25 10' />
    </svg>
  );
}

function ChevronDownIcon() {
  return (
    <svg
      class='block shrink-0'
      width='15'
      height='15'
      viewBox='0 0 16 16'
      fill='none'
      stroke='currentColor'
      stroke-width='1.5'
      stroke-linecap='square'
      stroke-linejoin='miter'
      aria-hidden='true'
    >
      <path d='M3.75 6 8 10.25 12.25 6' />
    </svg>
  );
}

function FullscreenIcon(props: { active: boolean }) {
  return (
    <svg
      class='block shrink-0'
      width='15'
      height='15'
      viewBox='0 0 16 16'
      fill='none'
      stroke='currentColor'
      stroke-width='1.5'
      stroke-linecap='square'
      stroke-linejoin='miter'
      aria-hidden='true'
    >
      <Show
        when={props.active}
        fallback={
          <>
            <path d='M2.5 6V2.5H6' />
            <path d='M10 2.5h3.5V6' />
            <path d='M13.5 10v3.5H10' />
            <path d='M6 13.5H2.5V10' />
          </>
        }
      >
        <path d='M6 2.5V6H2.5' />
        <path d='M13.5 6H10V2.5' />
        <path d='M10 13.5V10h3.5' />
        <path d='M2.5 10H6v3.5' />
      </Show>
    </svg>
  );
}

export function App() {
  const explorer = createFontExplorerState();
  const [hoveredFont, setHoveredFont] = createSignal<FontVariant | null>(null);
  const [activeHistoryIdx, setActiveHistoryIdx] = createSignal(0);
  const [fisheyeEnabled, setFisheyeEnabled] = createSignal(true);
  const [dockSide, setDockSideSignal] =
    createSignal<DockSide>(getInitialDockSide());
  const [canSideDock, setCanSideDock] = createSignal(
    typeof window !== 'undefined' ? window.innerWidth >= 640 : true,
  );
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [toolbarHidden, setToolbarHidden] = createSignal(false);
  const [isFullscreen, setIsFullscreen] = createSignal(
    typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  const fullscreenSupported =
    typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);

  let weightGroupRef: HTMLDivElement | undefined = undefined;
  let historyListRef: HTMLDivElement | undefined = undefined;
  let popoverPreviewInputRef: HTMLInputElement | undefined = undefined;

  const setDockSide = (side: DockSide) => {
    setDockSideSignal(side);
    try {
      window.localStorage.setItem(DOCK_STORAGE_KEY, side);
    } catch {
      // Ignore storage errors
    }
  };

  const toggleFullscreen = () => {
    if (!fullscreenSupported) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen().catch(() => {});
    }
  };

  const effectiveDock = createMemo<DockSide>(() => {
    const side = dockSide();
    if (!canSideDock() && (side === 'left' || side === 'right')) {
      return 'bottom';
    }
    return side;
  });

  const visibleDockOptions = createMemo(() =>
    canSideDock()
      ? DOCK_OPTIONS
      : DOCK_OPTIONS.filter(
          (opt) => opt.side === 'bottom' || opt.side === 'hidden',
        ),
  );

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
    const mq = window.matchMedia('(min-width: 640px)');
    const syncSideDock = () => setCanSideDock(mq.matches);
    syncSideDock();
    mq.addEventListener('change', syncSideDock);

    const syncFullscreen = () =>
      setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', syncFullscreen);

    onCleanup(() => {
      mq.removeEventListener('change', syncSideDock);
      document.removeEventListener('fullscreenchange', syncFullscreen);
    });
  });

  const renderViewOptionsMenu = (floating: boolean) => (
    <Popover
      open={menuOpen()}
      onOpenChange={setMenuOpen}
      placement='bottom-end'
      gutter={8}
    >
      <Popover.Trigger
        aria-label='View options'
        title='View options'
        class={
          floating
            ? 'fixed top-3 right-3 z-40 flex size-7 shrink-0 cursor-pointer items-center justify-center border border-black bg-white p-0 text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black data-[expanded]:bg-black data-[expanded]:text-white md:top-4 md:right-4 md:size-8'
            : 'flex size-7 shrink-0 cursor-pointer items-center justify-center border-0 bg-white p-0 text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black data-[expanded]:bg-black data-[expanded]:text-white md:size-8'
        }
      >
        <MoreVerticalIcon />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          class='z-50 w-64 max-w-[calc(100vw-24px)] border border-black bg-white p-2 text-black outline-none'
          onEscapeKeyDown={(e) => {
            if (e.isComposing) e.preventDefault();
          }}
        >
          <div class='flex items-center justify-between gap-2 px-1.5 pb-2'>
            <span class='font-inter text-xs font-medium text-black'>
              Dock side
            </span>
            <ToggleGroup
              value={effectiveDock()}
              onChange={(val) => {
                if (isDockSide(val)) setDockSide(val);
              }}
              aria-label='Dock side'
              class='flex items-center gap-0.5'
            >
              <For each={visibleDockOptions()}>
                {(opt) => (
                  <ToggleGroup.Item
                    value={opt.side}
                    aria-label={opt.label}
                    title={opt.label}
                    class='flex size-7 cursor-pointer items-center justify-center border-0 bg-white p-0 text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black data-[pressed]:bg-black data-[pressed]:text-white'
                  >
                    <DockSideIcon side={opt.side} />
                  </ToggleGroup.Item>
                )}
              </For>
            </ToggleGroup>
          </div>

          <Show when={toolbarHidden()}>
            <div class='border-t border-[#e5e5e5] py-2'>
              <TextField
                value={explorer.previewText()}
                onChange={explorer.setPreviewText}
                class='flex flex-col gap-1.5 px-1.5'
              >
                <TextField.Label class='font-inter text-xs font-medium text-black'>
                  Preview text
                </TextField.Label>
                <div class='relative flex items-center'>
                  <TextField.Input
                    ref={(el) => {
                      popoverPreviewInputRef = el;
                    }}
                    type='text'
                    placeholder='Type preview text...'
                    class='h-7 w-full border-0 bg-white pr-7 pl-0 font-[inherit] text-xs text-black outline-none placeholder:text-[#888888] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black'
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && e.isComposing) {
                        e.stopPropagation();
                      }
                    }}
                  />
                  <Show when={explorer.previewText().length > 0}>
                    <button
                      type='button'
                      aria-label='Clear preview text'
                      title='Clear preview text'
                      class='absolute right-0 flex size-6 cursor-pointer items-center justify-center border-0 bg-white p-0 text-[#666666] hover:bg-[#efefef] hover:text-black focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black'
                      onClick={() => {
                        explorer.setPreviewText('');
                        popoverPreviewInputRef?.focus();
                      }}
                    >
                      <ClearIcon />
                    </button>
                  </Show>
                </div>
              </TextField>
            </div>
            <div class='border-t border-[#e5e5e5] py-2'>
              <div class='px-1.5 pb-1.5 font-inter text-xs font-medium text-black'>
                Weight
              </div>
              <ToggleGroup
                value={String(explorer.activeMapWeight())}
                onChange={(val) => {
                  if (!val) return;
                  const num = Number(val);
                  if (isWeightStep(num)) {
                    explorer.setActiveMapWeight(num);
                  }
                }}
                aria-label='Map weight selector'
                class='grid grid-cols-9 px-0.5'
              >
                <For each={WEIGHT_STEPS}>
                  {(weight) => {
                    const label =
                      WEIGHT_BUTTON_LABELS[weight] ?? String(weight / 100);
                    return (
                      <ToggleGroup.Item
                        value={String(weight)}
                        aria-label={`${WEIGHT_NAMES[weight] ?? weight} (${weight}) map`}
                        title={`${WEIGHT_NAMES[weight] ?? weight} (${weight}) map`}
                        style={{ 'font-weight': String(weight) }}
                        class='flex h-7 cursor-pointer items-center justify-center border-0 bg-white p-0 font-inter text-xs text-black tabular-nums hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black data-[pressed]:bg-black data-[pressed]:text-white'
                      >
                        {label}
                      </ToggleGroup.Item>
                    );
                  }}
                </For>
              </ToggleGroup>
            </div>
          </Show>

          <div class='border-t border-[#e5e5e5] py-1.5'>
            <Switch
              checked={fisheyeEnabled()}
              onChange={setFisheyeEnabled}
              class='flex w-full cursor-pointer items-center pr-1.5 hover:bg-[#efefef]'
            >
              <Switch.Label class='flex flex-1 cursor-pointer items-center gap-1.5 py-1.5 pr-2 pl-1.5 font-inter text-xs font-medium text-black select-none'>
                <FisheyeIcon />
                <span>Fisheye</span>
              </Switch.Label>
              <Switch.Input class='sr-only' />
              <Switch.Control class='inline-flex h-[14px] w-[26px] shrink-0 cursor-pointer items-center bg-[#d4d4d4] p-[2px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black data-[checked]:bg-black'>
                <Switch.Thumb class='block size-[10px] bg-white transition-transform duration-150 data-[checked]:translate-x-[12px]' />
              </Switch.Control>
            </Switch>
          </div>

          <div class='flex flex-col gap-0.5 border-t border-[#e5e5e5] pt-1.5'>
            <button
              type='button'
              class='flex w-full cursor-pointer items-center gap-1.5 border-0 bg-white px-1.5 py-1.5 font-inter text-xs font-medium text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black'
              onClick={() => {
                setMenuOpen(false);
                setToolbarHidden((v) => !v);
              }}
            >
              <Show when={toolbarHidden()} fallback={<ChevronUpIcon />}>
                <ChevronDownIcon />
              </Show>
              <span>{toolbarHidden() ? 'Show top bar' : 'Hide top bar'}</span>
            </button>
            <Show when={fullscreenSupported}>
              <button
                type='button'
                class='flex w-full cursor-pointer items-center gap-1.5 border-0 bg-white px-1.5 py-1.5 font-inter text-xs font-medium text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black'
                onClick={() => {
                  setMenuOpen(false);
                  toggleFullscreen();
                }}
              >
                <FullscreenIcon active={isFullscreen()} />
                <span>{isFullscreen() ? 'Exit fullscreen' : 'Fullscreen'}</span>
              </button>
            </Show>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  );

  return (
    <div class='relative flex h-dvh w-screen flex-col bg-white text-black'>
      <Show when={toolbarHidden()}>{renderViewOptionsMenu(true)}</Show>
      <Show when={!toolbarHidden()}>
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
                  const isSelected = () =>
                    explorer.activeMapWeight() === weight;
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
            {renderViewOptionsMenu(false)}
          </div>
        </header>
      </Show>

      <main
        class={
          effectiveDock() === 'left' || effectiveDock() === 'right'
            ? 'flex min-h-0 w-full flex-1 flex-row'
            : 'flex min-h-0 w-full flex-1 flex-col'
        }
      >
        <section
          class={
            effectiveDock() === 'left'
              ? 'relative order-2 h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-white'
              : effectiveDock() === 'right'
                ? 'relative order-1 h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-white'
                : 'relative order-1 min-h-0 min-w-0 flex-1 overflow-hidden bg-white'
          }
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

        <Show when={effectiveDock() !== 'hidden'}>
          <aside
            class={
              effectiveDock() === 'left'
                ? 'order-1 flex h-full w-[clamp(260px,calc((100dvh-64px)/2),45vw)] shrink-0 flex-col border-r border-black'
                : effectiveDock() === 'right'
                  ? 'order-2 flex h-full w-[clamp(260px,calc((100dvh-64px)/2),45vw)] shrink-0 flex-col border-l border-black'
                  : 'order-2 flex h-[clamp(240px,38dvh,460px)] w-full shrink-0 flex-row border-t border-black'
            }
          >
            <section
              class={
                effectiveDock() === 'bottom'
                  ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-r border-black'
                  : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-b border-black'
              }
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
                        onRowKeyDown={(e) =>
                          handleHistoryRowKeyDown(e, index())
                        }
                        onClick={() =>
                          explorer.selectFromHistory(item.selection)
                        }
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
        </Show>
      </main>
    </div>
  );
}
