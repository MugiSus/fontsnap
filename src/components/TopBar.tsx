import type { JSX } from 'solid-js';
import type { WeightStep } from '../types/font.ts';
import { WeightSelector } from './WeightSelector.tsx';

export interface TopBarProps {
  previewText: string;
  onPreviewTextChange: (text: string) => void;
  activeMapWeight: WeightStep;
  onActiveMapWeightChange: (weight: WeightStep) => void;
  menu: JSX.Element;
}

export function TopBar(props: TopBarProps) {
  return (
    <header class='flex w-full flex-col items-stretch border-b border-black bg-white md:h-16 md:min-h-16 md:flex-row'>
      <textarea
        class='h-12 min-w-0 flex-1 resize-none overflow-x-auto overflow-y-hidden border-0 bg-white px-3.5 py-3 font-[inherit] text-[17px] leading-6 whitespace-nowrap text-black outline-none placeholder:text-[#888888] md:h-full md:px-5 md:py-[18px] md:text-[20px] md:leading-[27px]'
        rows={1}
        value={props.previewText}
        placeholder='Type preview text...'
        aria-label='Preview text'
        onInput={(e) => {
          e.currentTarget.scrollTop = 0;
          props.onPreviewTextChange(e.currentTarget.value);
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
        <WeightSelector
          value={props.activeMapWeight}
          onChange={props.onActiveMapWeightChange}
          variant='toolbar'
        />
        {props.menu}
      </div>
    </header>
  );
}
