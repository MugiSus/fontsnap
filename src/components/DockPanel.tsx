import { Show } from 'solid-js';
import type { HistoryItem } from '../state/appState.ts';
import type { FontSelectionKey, FontVariant } from '../types/font.ts';
import type { DockSide } from '../types/layout.ts';
import { FontSpecimen } from './FontSpecimen.tsx';
import { HistoryPanel } from './HistoryPanel.tsx';

export interface DockPanelProps {
  dockSide: Exclude<DockSide, 'hidden'>;
  specimenFont: FontVariant | null;
  compareBaseFont: FontVariant | null;
  previewText: string;
  historyItems: HistoryItem[];
  selectedKey: string | null;
  onSelectHistory: (selection: FontSelectionKey) => void;
  onRemoveHistory: (selection: FontSelectionKey) => void;
}

export function DockPanel(props: DockPanelProps) {
  return (
    <aside
      class={
        props.dockSide === 'left'
          ? 'order-1 flex h-full w-[clamp(260px,calc((100dvh-64px)/2),45vw)] shrink-0 flex-col border-r border-black'
          : props.dockSide === 'right'
            ? 'order-2 flex h-full w-[clamp(260px,calc((100dvh-64px)/2),45vw)] shrink-0 flex-col border-l border-black'
            : 'order-2 flex h-[clamp(240px,38dvh,460px)] w-full shrink-0 flex-row border-t border-black'
      }
    >
      <section
        class={
          props.dockSide === 'bottom'
            ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-r border-black'
            : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-b border-black'
        }
        aria-label='Font Specimen'
      >
        <Show
          when={props.specimenFont}
          fallback={
            <div class='flex size-full items-center justify-center text-[13px] text-[#666666]'>
              Select a font
            </div>
          }
        >
          {(font) => (
            <FontSpecimen
              font={font()}
              compareBaseFont={props.compareBaseFont}
              previewText={props.previewText}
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

      <HistoryPanel
        items={props.historyItems}
        selectedKey={props.selectedKey}
        previewText={props.previewText}
        onSelect={props.onSelectHistory}
        onRemove={props.onRemoveHistory}
      />
    </aside>
  );
}
