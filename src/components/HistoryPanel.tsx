import { createMemo, createSignal, For, Show } from 'solid-js';
import type { HistoryItem } from '../state/appState.ts';
import type { FontSelectionKey } from '../types/font.ts';
import { FontSpecimen } from './FontSpecimen.tsx';
import { DownloadIcon } from './ui/icons.tsx';

export interface HistoryPanelProps {
  items: HistoryItem[];
  selectedKey: string | null;
  previewText: string;
  onSelect: (selection: FontSelectionKey) => void;
  onRemove: (selection: FontSelectionKey) => void;
}

export function HistoryPanel(props: HistoryPanelProps) {
  const [activeHistoryIdx, setActiveHistoryIdx] = createSignal(0);
  let historyListRef: HTMLDivElement | undefined = undefined;

  const clampedHistoryIdx = createMemo(() => {
    const len = props.items.length;
    if (len === 0) return 0;
    return Math.min(activeHistoryIdx(), len - 1);
  });

  const downloadAllUrl = createMemo(() => {
    const families = Array.from(
      new Set(props.items.map((item) => item.font.family)),
    );
    if (families.length === 0) return null;
    const encoded = families
      .map((fam) => encodeURIComponent(fam).replace(/%20/g, '+'))
      .join('|');
    return `https://fonts.google.com/download?family=${encoded}`;
  });

  function handleHistoryRowKeyDown(e: KeyboardEvent, index: number): void {
    const items = props.items;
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
      props.onRemove(target.selection);
      const nextLen = len - 1;
      if (nextLen > 0) {
        const nextIdx = Math.min(index, nextLen - 1);
        queueMicrotask(() => focusRow(nextIdx));
      }
    }
  }

  return (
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
              <DownloadIcon class='size-3.5' />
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
              <DownloadIcon class='size-3.5' />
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
          when={props.items.length > 0}
          fallback={
            <div class='p-4 text-[13px] text-[#666666]'>
              No fonts selected yet.
            </div>
          }
        >
          <For each={props.items}>
            {(item, index) => (
              <FontSpecimen
                font={item.font}
                previewText={props.previewText}
                selected={props.selectedKey === item.key}
                variant='history'
                metadata={{ showFamily: true, showWeightStyle: true }}
                rowTabIndex={index() === clampedHistoryIdx() ? 0 : -1}
                onRowFocus={() => setActiveHistoryIdx(index())}
                onRowKeyDown={(e) => handleHistoryRowKeyDown(e, index())}
                onClick={() => props.onSelect(item.selection)}
                onRemove={() => props.onRemove(item.selection)}
              />
            )}
          </For>
        </Show>
      </div>
    </section>
  );
}
