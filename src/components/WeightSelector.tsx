import { For } from 'solid-js';
import { ToggleGroup } from '@kobalte/core/toggle-group';
import type { WeightStep } from '../types/font.ts';
import { isWeightStep, WEIGHT_NAMES, WEIGHT_STEPS } from '../types/font.ts';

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

export interface WeightSelectorProps {
  value: WeightStep;
  onChange: (weight: WeightStep) => void;
  variant: 'toolbar' | 'compact';
}

export function WeightSelector(props: WeightSelectorProps) {
  return (
    <ToggleGroup
      value={String(props.value)}
      onChange={(val) => {
        if (!val) return;
        const num = Number(val);
        if (isWeightStep(num)) {
          props.onChange(num);
        }
      }}
      aria-label='Map weight selector'
      class={
        props.variant === 'toolbar' ? 'contents' : 'grid grid-cols-9 px-0.5'
      }
    >
      <For each={WEIGHT_STEPS}>
        {(weight) => {
          const label = WEIGHT_BUTTON_LABELS[weight] ?? String(weight / 100);
          return (
            <ToggleGroup.Item
              value={String(weight)}
              aria-label={`${WEIGHT_NAMES[weight] ?? weight} (${weight}) map`}
              title={`${WEIGHT_NAMES[weight] ?? weight} (${weight}) map`}
              style={{ 'font-weight': String(weight) }}
              class={
                props.variant === 'toolbar'
                  ? 'flex size-7 shrink-0 cursor-pointer items-center justify-center border-0 bg-white p-0 font-inter text-xs text-black tabular-nums hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black data-[pressed]:bg-black data-[pressed]:text-white md:size-8 md:text-sm'
                  : 'flex h-7 cursor-pointer items-center justify-center border-0 bg-white p-0 font-inter text-xs text-black tabular-nums hover:bg-[#efefef] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-black data-[pressed]:bg-black data-[pressed]:text-white'
              }
            >
              {label}
            </ToggleGroup.Item>
          );
        }}
      </For>
    </ToggleGroup>
  );
}
