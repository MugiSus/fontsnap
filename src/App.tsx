import { createMemo, createSignal, onMount, Show } from 'solid-js';
import { DockPanel } from './components/DockPanel.tsx';
import { FontMapCanvas } from './components/FontMapCanvas.tsx';
import { TopBar } from './components/TopBar.tsx';
import { ViewOptionsMenu } from './components/ViewOptionsMenu.tsx';
import { createFontExplorerState } from './state/appState.ts';
import { createLayoutState } from './state/layoutState.ts';
import type { FontVariant } from './types/font.ts';
import { getSelectionKeyId } from './types/font.ts';

export function App() {
  const explorer = createFontExplorerState();
  const layout = createLayoutState();
  const [hoveredFont, setHoveredFont] = createSignal<FontVariant | null>(null);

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

  const visibleDockSide = createMemo(() => {
    const side = layout.effectiveDock();
    return side === 'hidden' ? null : side;
  });

  onMount(() => {
    void explorer.initialize();
  });

  const renderMenu = (floating: boolean) => (
    <ViewOptionsMenu
      floating={floating}
      open={layout.menuOpen()}
      onOpenChange={layout.setMenuOpen}
      dockSide={layout.effectiveDock()}
      dockOptions={layout.visibleDockOptions()}
      onDockSideChange={layout.setDockSide}
      toolbarHidden={layout.toolbarHidden()}
      onToggleToolbar={layout.toggleToolbar}
      previewText={explorer.previewText()}
      onPreviewTextChange={explorer.setPreviewText}
      activeMapWeight={explorer.activeMapWeight()}
      onActiveMapWeightChange={explorer.setActiveMapWeight}
      shuffleSnapEnabled={layout.shuffleSnapEnabled()}
      onShuffleSnapChange={layout.setShuffleSnapEnabled}
      fisheyeEnabled={layout.fisheyeEnabled()}
      onFisheyeChange={layout.setFisheyeEnabled}
      fullscreenSupported={layout.fullscreenSupported}
      isFullscreen={layout.isFullscreen()}
      onToggleFullscreen={layout.toggleFullscreen}
    />
  );

  return (
    <div class='relative flex h-dvh w-screen flex-col bg-white text-black'>
      <Show when={layout.toolbarHidden()}>{renderMenu(true)}</Show>
      <Show when={!layout.toolbarHidden()}>
        <TopBar
          previewText={explorer.previewText()}
          onPreviewTextChange={explorer.setPreviewText}
          activeMapWeight={explorer.activeMapWeight()}
          onActiveMapWeightChange={explorer.setActiveMapWeight}
          menu={renderMenu(false)}
        />
      </Show>

      <main
        class={
          layout.effectiveDock() === 'left' ||
          layout.effectiveDock() === 'right'
            ? 'flex min-h-0 w-full flex-1 flex-row'
            : 'flex min-h-0 w-full flex-1 flex-col'
        }
      >
        <section
          class={
            layout.effectiveDock() === 'left'
              ? 'relative order-2 h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-white'
              : layout.effectiveDock() === 'right'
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
                  shuffleSnapEnabled={layout.shuffleSnapEnabled()}
                  fisheyeEnabled={layout.fisheyeEnabled()}
                  onSelectFont={explorer.selectFromMap}
                  onHoverFont={setHoveredFont}
                  onClearSelection={explorer.clearSelection}
                />
              </Show>
            )}
          </Show>
        </section>

        <Show when={visibleDockSide()}>
          {(side) => (
            <DockPanel
              dockSide={side()}
              specimenFont={specimenDisplayFont()}
              compareBaseFont={specimenCompareBaseFont()}
              previewText={explorer.previewText()}
              historyItems={explorer.historyItems()}
              selectedKey={selectedKey()}
              onSelectHistory={explorer.selectFromHistory}
              onRemoveHistory={explorer.removeFromHistory}
            />
          )}
        </Show>
      </main>
    </div>
  );
}
