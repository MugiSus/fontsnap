import { For, Show } from 'solid-js';
import { Popover } from '@kobalte/core/popover';
import { TextField } from '@kobalte/core/text-field';
import { ToggleGroup } from '@kobalte/core/toggle-group';
import type { WeightStep } from '../types/font.ts';
import type { DockSide } from '../types/layout.ts';
import { isDockSide } from '../types/layout.ts';
import {
  CloseIcon,
  DockSideIcon,
  ExitFullscreenIcon,
  FisheyeIcon,
  FullscreenIcon,
  MoreVerticalIcon,
  ShuffleSnapIcon,
  TopBarIcon,
} from './ui/icons.tsx';
import {
  Switch,
  SwitchControl,
  SwitchLabel,
  SwitchThumb,
} from './ui/switch.tsx';
import { WeightSelector } from './WeightSelector.tsx';

export interface ViewOptionsMenuProps {
  floating: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dockSide: DockSide;
  dockOptions: readonly { side: DockSide; label: string }[];
  onDockSideChange: (side: DockSide) => void;
  toolbarHidden: boolean;
  onToggleToolbar: () => void;
  previewText: string;
  onPreviewTextChange: (text: string) => void;
  activeMapWeight: WeightStep;
  onActiveMapWeightChange: (weight: WeightStep) => void;
  shuffleSnapEnabled: boolean;
  onShuffleSnapChange: (enabled: boolean) => void;
  fisheyeEnabled: boolean;
  onFisheyeChange: (enabled: boolean) => void;
  fullscreenSupported: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
}

export function ViewOptionsMenu(props: ViewOptionsMenuProps) {
  let previewInputRef: HTMLInputElement | undefined = undefined;

  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement='bottom-end'
      gutter={8}
    >
      <Popover.Trigger
        aria-label='View options'
        title='View options'
        class={
          props.floating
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
              value={props.dockSide}
              onChange={(val) => {
                if (isDockSide(val)) props.onDockSideChange(val);
              }}
              aria-label='Dock side'
              class='flex items-center gap-0.5'
            >
              <For each={props.dockOptions}>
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

          <Show when={props.toolbarHidden}>
            <div class='border-t border-[#e5e5e5] py-2'>
              <TextField
                value={props.previewText}
                onChange={props.onPreviewTextChange}
                class='flex flex-col gap-1.5 px-1.5'
              >
                <TextField.Label class='font-inter text-xs font-medium text-black'>
                  Preview text
                </TextField.Label>
                <div class='relative flex items-center'>
                  <TextField.Input
                    ref={(el) => {
                      previewInputRef = el;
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
                  <Show when={props.previewText.length > 0}>
                    <button
                      type='button'
                      aria-label='Clear preview text'
                      title='Clear preview text'
                      class='absolute right-0 flex size-6 cursor-pointer items-center justify-center border-0 bg-white p-0 text-[#666666] hover:bg-[#efefef] hover:text-black focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black'
                      onClick={() => {
                        props.onPreviewTextChange('');
                        previewInputRef?.focus();
                      }}
                    >
                      <CloseIcon />
                    </button>
                  </Show>
                </div>
              </TextField>
            </div>
            <div class='border-t border-[#e5e5e5] py-2'>
              <div class='px-1.5 pb-1.5 font-inter text-xs font-medium text-black'>
                Weight
              </div>
              <WeightSelector
                value={props.activeMapWeight}
                onChange={props.onActiveMapWeightChange}
                variant='compact'
              />
            </div>
          </Show>

          <div class='flex flex-col gap-0.5 border-t border-[#e5e5e5] py-1.5'>
            <Switch
              checked={props.shuffleSnapEnabled}
              onChange={props.onShuffleSnapChange}
              class='flex w-full items-center pr-1.5 hover:bg-[#efefef]'
            >
              <SwitchLabel class='flex flex-1 items-center gap-1.5 py-1.5 pr-2 pl-1.5'>
                <ShuffleSnapIcon />
                <span>ShuffleSnap</span>
              </SwitchLabel>
              <SwitchControl>
                <SwitchThumb />
              </SwitchControl>
            </Switch>
            <Switch
              checked={props.fisheyeEnabled}
              onChange={props.onFisheyeChange}
              class='flex w-full items-center pr-1.5 hover:bg-[#efefef]'
            >
              <SwitchLabel class='flex flex-1 items-center gap-1.5 py-1.5 pr-2 pl-1.5'>
                <FisheyeIcon />
                <span>Fisheye</span>
              </SwitchLabel>
              <SwitchControl>
                <SwitchThumb />
              </SwitchControl>
            </Switch>
          </div>

          <div class='flex flex-col gap-0.5 border-t border-[#e5e5e5] pt-1.5'>
            <Switch
              checked={!props.toolbarHidden}
              onChange={(checked) => {
                if (checked === props.toolbarHidden) {
                  props.onToggleToolbar();
                }
              }}
              class='flex w-full items-center pr-1.5 hover:bg-[#efefef]'
            >
              <SwitchLabel class='flex flex-1 items-center gap-1.5 py-1.5 pr-2 pl-1.5'>
                <TopBarIcon />
                <span>Toolbar</span>
              </SwitchLabel>
              <SwitchControl>
                <SwitchThumb />
              </SwitchControl>
            </Switch>
            <Show when={props.fullscreenSupported}>
              <button
                type='button'
                class='flex w-full cursor-pointer items-center gap-1.5 border-0 bg-white px-1.5 py-1.5 font-inter text-xs font-medium text-black hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black'
                onClick={() => {
                  props.onOpenChange(false);
                  props.onToggleFullscreen();
                }}
              >
                <Show when={props.isFullscreen} fallback={<FullscreenIcon />}>
                  <ExitFullscreenIcon />
                </Show>
                <span>
                  {props.isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                </span>
              </button>
            </Show>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  );
}
