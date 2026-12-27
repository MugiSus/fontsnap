import IconClose from '~icons/carbon/close';
import IconDownload from '~icons/carbon/download';
import IconMaximize from '~icons/carbon/maximize';
import IconMinimize from '~icons/carbon/minimize';
import IconOverflowMenuVertical from '~icons/carbon/overflow-menu-vertical';
import IconUpToTop from '~icons/carbon/up-to-top';
import IconWikis from '~icons/carbon/wikis';
import type { DockSide } from '../../types/layout.ts';

export interface IconProps {
  class?: string;
}

const iconClass = (extra?: string) =>
  `block shrink-0 ${extra ?? 'size-4'}`.trim();

export function MoreVerticalIcon(props: IconProps) {
  return (
    <IconOverflowMenuVertical
      class={iconClass(props.class)}
      aria-hidden='true'
    />
  );
}

export function CloseIcon(props: IconProps) {
  return <IconClose class={iconClass(props.class)} aria-hidden='true' />;
}

export function DownloadIcon(props: IconProps) {
  return <IconDownload class={iconClass(props.class)} aria-hidden='true' />;
}

export function GlobeIcon(props: IconProps) {
  return <IconWikis class={iconClass(props.class)} aria-hidden='true' />;
}

export function FullscreenIcon(props: IconProps) {
  return <IconMaximize class={iconClass(props.class)} aria-hidden='true' />;
}

export function ExitFullscreenIcon(props: IconProps) {
  return <IconMinimize class={iconClass(props.class)} aria-hidden='true' />;
}

export function HideTopBarIcon(props: IconProps) {
  return <IconUpToTop class={iconClass(props.class)} aria-hidden='true' />;
}

// App-specific 32x32 (2px stroke) glyphs aligned with the IBM Carbon grid and
// zero-radius UI chrome.

export function ShowTopBarIcon(props: IconProps) {
  return (
    <svg
      class={iconClass(props.class)}
      viewBox='0 0 32 32'
      fill='currentColor'
      aria-hidden='true'
    >
      <path d='M16 25.4L6 15.4L7.4 14l8.6 8.6l8.6-8.6L26 15.4zM4 8h24v2H4z' />
    </svg>
  );
}

const DOCK_ICON_PATHS: Record<DockSide, string> = {
  left: 'M2 4h28v24H2Zm10 2v20h16V6Z',
  bottom: 'M2 4h28v24H2Zm2 2v12h24V6Z',
  right: 'M2 4h28v24H2Zm2 2v20h16V6Z',
  hidden: 'M2 4h28v24H2Zm2 2v20h24V6Z',
};

export function DockSideIcon(props: IconProps & { side: DockSide }) {
  return (
    <svg
      class={iconClass(props.class)}
      viewBox='0 0 32 32'
      fill='currentColor'
      aria-hidden='true'
    >
      <path d={DOCK_ICON_PATHS[props.side]} />
    </svg>
  );
}

export function FisheyeIcon(props: IconProps) {
  return (
    <svg
      class={iconClass(props.class)}
      viewBox='0 0 32 32'
      fill='none'
      stroke='currentColor'
      stroke-width='2'
      aria-hidden='true'
    >
      <rect x='3' y='3' width='26' height='26' />
      <path d='M11 3 Q6 16 11 29M21 3 Q26 16 21 29M3 11 Q16 6 29 11M3 21 Q16 26 29 21' />
    </svg>
  );
}
