import { createEffect, createMemo, Match, Show, Switch } from 'solid-js';
import type { FontVariant, SpecimenMetadataOptions } from '../types/font.ts';
import { fontLoader } from '../services/fontLoader.ts';
import {
  createSpecimenModel,
  getClusterAbbrev,
  SPECIMEN_CHARSET,
} from './specimenModel.ts';
import type { SpecimenVariant } from './specimenModel.ts';

export type { SpecimenVariant };

export interface FontSpecimenProps {
  font: FontVariant;
  /** Optional base (selected) font rendered underneath in translucent blue when comparing against a hovered font */
  compareBaseFont?: FontVariant | null;
  previewText: string;
  weight?: number;
  size?: number;
  selected?: boolean;
  variant?: SpecimenVariant;
  metadata?: SpecimenMetadataOptions;
  /** Roving tabindex for the primary row button in History list */
  rowTabIndex?: number;
  onRowFocus?: () => void;
  onRowKeyDown?: (e: KeyboardEvent) => void;
  onClick?: (font: FontVariant) => void;
  onRemove?: (font: FontVariant) => void;
}

/**
 * Shared FontSpecimen component reused across:
 * - Selected font detail view (`variant="detail"`)
 * - Selection history list (`variant="history"`)
 * - DOM grid cells (`variant="cell"`)
 *
 * Shares `specimenModel.ts` with the high-performance WebGL2 renderer.
 */
export function FontSpecimen(props: FontSpecimenProps) {
  const variant = () => props.variant ?? 'detail';

  const model = createMemo(() =>
    createSpecimenModel(
      props.font,
      props.previewText,
      Boolean(props.selected),
      props.metadata,
      props.weight,
    ),
  );

  createEffect(() => {
    const m = model();
    const currentVariant = variant();
    const sample =
      currentVariant === 'detail'
        ? `${m.displayText}${SPECIMEN_CHARSET.upper}${SPECIMEN_CHARSET.lower}${SPECIMEN_CHARSET.digits}`
        : currentVariant === 'history'
          ? `${m.font.family}${m.displayText}`
          : m.displayText;
    fontLoader.request(m.font, sample, m.effectiveWeight);
  });

  const fontFaceStyle = createMemo(() => ({
    'font-family': model().cssFontFamily,
    'font-weight': String(model().effectiveWeight),
    'font-style': model().font.style,
  }));

  const compareBaseModel = createMemo(() => {
    const base = props.compareBaseFont;
    if (!base) return null;
    return createSpecimenModel(base, props.previewText, false, props.metadata);
  });

  const compareBaseFontFaceStyle = createMemo(() => {
    const base = compareBaseModel();
    if (!base) return null;
    return {
      'font-family': base.cssFontFamily,
      'font-weight': String(base.effectiveWeight),
      'font-style': base.font.style,
    };
  });

  const clusterAbbrev = createMemo(() =>
    getClusterAbbrev(props.font.clusterLabel),
  );

  // When comparing two different fonts with empty previewText, compare the shared
  // 4-letter word "Type" (cap, descenders y/p, bowl, and counter) on the same baseline.
  const compareText = createMemo(() => {
    const trimmed = props.previewText.trim();
    return trimmed.length > 0 ? trimmed : 'Type';
  });

  const detailFontSize = createMemo(() => {
    if (props.size) return `${props.size}px`;
    const activeText = props.compareBaseFont
      ? compareText()
      : model().displayText;
    const len = activeText.length;
    if (len <= 2) return 'clamp(44px, 52cqh, 120px)';
    if (len <= 5) return 'clamp(38px, 46cqh, 96px)';
    if (len <= 10) return 'clamp(28px, 34cqh, 60px)';
    if (len <= 18) return 'clamp(20px, 24cqh, 36px)';
    return 'clamp(15px, 18cqh, 24px)';
  });

  const hasCustomPreview = createMemo(
    () => props.previewText.trim().length > 0,
  );

  const encodedFamily = createMemo(() =>
    encodeURIComponent(props.font.family).replace(/%20/g, '+'),
  );

  const fontDownloadUrl = createMemo(
    () => `https://fonts.google.com/download?family=${encodedFamily()}`,
  );

  const fontSpecimenUrl = createMemo(
    () => `https://fonts.google.com/specimen/${encodedFamily()}`,
  );

  return (
    <Switch>
      <Match when={variant() === 'history'}>
        <div
          class={
            props.selected
              ? 'flex w-full items-center gap-1.5 border-b border-black bg-black px-3 text-white xl:gap-2 xl:px-4'
              : 'flex w-full items-center gap-1.5 border-b border-black bg-white px-3 text-black hover:bg-[#f2f2f2] xl:gap-2 xl:px-4'
          }
        >
          <Show when={props.onRemove}>
            {(onRemove) => (
              <button
                type='button'
                class='-ml-1 flex size-[22px] shrink-0 items-center justify-center border-0 bg-transparent p-0 text-inherit hover:bg-[#808080]/18 xl:-ml-1.5 xl:size-6'
                tabIndex={-1}
                aria-label={`Remove ${props.font.family} (${model().effectiveWeightLabel}) from history`}
                title='Remove from history'
                onClick={() => onRemove()(props.font)}
              >
                <svg
                  width='11'
                  height='11'
                  viewBox='0 0 12 12'
                  fill='none'
                  stroke='currentColor'
                  stroke-width='1.6'
                  stroke-linecap='square'
                  aria-hidden='true'
                >
                  <path d='M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5' />
                </svg>
              </button>
            )}
          </Show>
          <button
            type='button'
            data-history-select=''
            class='flex min-w-0 flex-1 items-center justify-between gap-2 border-0 bg-transparent py-[9px] text-left text-inherit focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current max-[520px]:flex-col max-[520px]:items-start max-[520px]:gap-0.5 xl:py-3'
            tabIndex={props.rowTabIndex}
            onFocus={() => props.onRowFocus?.()}
            onKeyDown={(e) => props.onRowKeyDown?.(e)}
            onClick={() => props.onClick?.(props.font)}
            title={`${props.font.family} — ${model().effectiveWeightLabel}`}
          >
            <div class='flex min-w-0 items-center gap-2.5'>
              <Show
                when={
                  model().metadata.showClusterSwatch &&
                  props.font.clusterCssColor
                }
              >
                <span
                  class='inline-block size-3.5 shrink-0'
                  style={{ background: props.font.clusterCssColor }}
                  aria-hidden='true'
                />
              </Show>
              <div class='flex min-w-0 flex-col gap-0.5'>
                <span
                  class='truncate text-[15px] leading-[1.2] xl:text-[19px]'
                  style={{
                    ...fontFaceStyle(),
                    ...(props.size ? { 'font-size': `${props.size}px` } : {}),
                  }}
                >
                  {model().metadata.showFamily
                    ? props.font.family
                    : model().displayText}
                </span>
                <Show when={model().metadata.showFamily && hasCustomPreview()}>
                  <span
                    class='truncate text-[11px] leading-[1.2] opacity-78 xl:text-[13px]'
                    style={fontFaceStyle()}
                  >
                    {model().displayText}
                  </span>
                </Show>
              </div>
            </div>
            <Show when={model().metadata.showWeightStyle}>
              <span class='shrink-0 text-[10px] opacity-75 xl:text-xs'>
                {model().effectiveWeightLabel}
              </span>
            </Show>
          </button>
          <div class='-mr-1 flex shrink-0 items-center gap-0.5 xl:-mr-1.5'>
            <a
              class='flex size-[22px] shrink-0 cursor-pointer items-center justify-center p-0 text-inherit no-underline hover:bg-[#808080]/18 xl:size-6'
              href={fontSpecimenUrl()}
              target='_blank'
              rel='noopener noreferrer'
              tabIndex={-1}
              aria-label={`Visit ${props.font.family} on Google Fonts`}
              title={`Visit ${props.font.family} on Google Fonts`}
            >
              <svg
                width='13'
                height='13'
                viewBox='0 0 16 16'
                fill='none'
                stroke='currentColor'
                stroke-width='1.5'
                stroke-linecap='square'
                stroke-linejoin='miter'
                aria-hidden='true'
              >
                <circle cx='8' cy='8' r='6' />
                <ellipse cx='8' cy='8' rx='2.75' ry='6' />
                <path d='M2 8h12' />
              </svg>
            </a>
            <a
              class='flex size-[22px] shrink-0 cursor-pointer items-center justify-center p-0 text-inherit no-underline hover:bg-[#808080]/18 xl:size-6'
              href={fontDownloadUrl()}
              target='_blank'
              rel='noopener noreferrer'
              tabIndex={-1}
              aria-label={`Download ${props.font.family} from Google Fonts`}
              title={`Download ${props.font.family}`}
            >
              <svg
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
            </a>
          </div>
        </div>
      </Match>

      <Match when={variant() === 'cell'}>
        <button
          type='button'
          class={
            props.selected
              ? 'relative flex size-full items-center justify-center border border-[#b0b0b0] bg-black text-white'
              : 'relative flex size-full items-center justify-center border border-[#b0b0b0] bg-white text-black'
          }
          onClick={() => props.onClick?.(props.font)}
        >
          <Show
            when={
              model().metadata.showClusterSwatch && props.font.clusterCssColor
            }
          >
            <span
              class='absolute top-0 left-0 inline-block size-5 shrink-0'
              style={{ background: props.font.clusterCssColor }}
              aria-hidden='true'
            />
          </Show>
          <span
            class='leading-none'
            style={{
              ...fontFaceStyle(),
              ...(props.size ? { 'font-size': `${props.size}px` } : {}),
            }}
          >
            {model().displayText}
          </span>
        </button>
      </Match>

      <Match when={variant() === 'detail'}>
        <div class='flex size-full flex-col'>
          <div class='flex shrink-0 items-center gap-2 px-3 pt-3 xl:px-4 xl:pt-4'>
            <Show
              when={
                model().metadata.showClusterSwatch && props.font.clusterCssColor
              }
            >
              <span
                class='inline-flex size-6 shrink-0 items-center justify-center pr-[0.06em] font-badge text-sm leading-none font-bold tracking-[-0.06em] text-white select-none xl:size-8 xl:text-lg'
                style={{ background: props.font.clusterCssColor }}
                title={`Cluster ${props.font.clusterId}`}
              >
                {clusterAbbrev()}
              </span>
            </Show>
            <Show when={model().metadata.showLabel}>
              <div class='flex min-w-0 items-baseline gap-1.5'>
                <span class='text-xs font-semibold text-black'>Specimen</span>
                <Show when={props.font.clusterLabel}>
                  {(label) => (
                    <span
                      class='truncate text-xs font-semibold'
                      style={{ color: props.font.clusterCssColor }}
                    >
                      {label()}
                    </span>
                  )}
                </Show>
              </div>
            </Show>
          </div>

          <div class='[container-type:size] flex min-h-0 flex-1 items-center justify-center overflow-hidden px-3 xl:px-4'>
            <Show
              when={compareBaseModel() && compareBaseFontFaceStyle()}
              fallback={
                <div
                  class='overflow-visible px-[0.12em] py-[0.08em] text-center leading-[1.25] whitespace-nowrap text-black'
                  style={{
                    ...fontFaceStyle(),
                    'font-size': detailFontSize(),
                  }}
                >
                  {model().displayText}
                </div>
              }
            >
              <div class='relative grid items-baseline justify-items-start'>
                <div
                  class='col-start-1 row-start-1 overflow-visible px-[0.12em] py-[0.08em] text-left leading-[1.25] whitespace-nowrap text-[rgba(0,96,255,0.45)]'
                  style={{
                    ...compareBaseFontFaceStyle(),
                    'font-size': detailFontSize(),
                  }}
                >
                  {compareText()}
                </div>
                <div
                  class='col-start-1 row-start-1 h-0 overflow-visible px-[0.12em] py-0 text-left leading-[1.25] whitespace-nowrap text-[rgba(235,35,45,0.52)] mix-blend-multiply'
                  style={{
                    ...fontFaceStyle(),
                    'font-size': detailFontSize(),
                  }}
                >
                  {compareText()}
                </div>
              </div>
            </Show>
          </div>

          <div class='flex shrink-0 flex-col gap-[5px] border-t border-black pt-2 pb-2.5 xl:gap-2 xl:pt-3 xl:pb-3.5'>
            <div class='flex flex-col gap-0.5 px-3 xl:px-4'>
              <Show
                when={compareBaseModel()}
                fallback={
                  <>
                    <div class='flex h-5 items-baseline justify-between gap-2.5 xl:h-6'>
                      <Show when={model().metadata.showFamily}>
                        <div class='h-5 truncate text-[15px] leading-5 font-semibold text-black xl:h-6 xl:text-[19px] xl:leading-6'>
                          {props.font.family}
                        </div>
                      </Show>
                      <Show when={model().metadata.showWeightStyle}>
                        <div class='shrink-0 text-[11px] leading-5 text-[#333333] xl:text-[13px] xl:leading-6'>
                          {model().effectiveWeightLabel}
                        </div>
                      </Show>
                    </div>
                    <div
                      class='flex h-5 items-baseline justify-between gap-2.5 xl:h-6'
                      aria-hidden='true'
                    />
                  </>
                }
              >
                {(base) => (
                  <>
                    <div class='flex h-5 items-baseline justify-between gap-2.5 xl:h-6'>
                      <Show when={model().metadata.showFamily}>
                        <div class='h-5 truncate text-[15px] leading-5 font-semibold text-[#0055e5] xl:h-6 xl:text-[19px] xl:leading-6'>
                          {base().font.family}
                        </div>
                      </Show>
                      <Show when={model().metadata.showWeightStyle}>
                        <div class='shrink-0 text-[11px] leading-5 text-[#0055e5] xl:text-[13px] xl:leading-6'>
                          {base().effectiveWeightLabel}
                        </div>
                      </Show>
                    </div>
                    <div class='flex h-5 items-baseline justify-between gap-2.5 xl:h-6'>
                      <Show when={model().metadata.showFamily}>
                        <div class='h-5 truncate text-[15px] leading-5 font-semibold text-[#d91e2a] xl:h-6 xl:text-[19px] xl:leading-6'>
                          {props.font.family}
                        </div>
                      </Show>
                      <Show when={model().metadata.showWeightStyle}>
                        <div class='shrink-0 text-[11px] leading-5 text-[#d91e2a] xl:text-[13px] xl:leading-6'>
                          {model().effectiveWeightLabel}
                        </div>
                      </Show>
                    </div>
                  </>
                )}
              </Show>
            </div>

            <Show when={model().metadata.showCharset}>
              <Show
                when={compareBaseFontFaceStyle()}
                fallback={
                  <div
                    class='min-w-0 overflow-x-clip pl-3 text-[11px] leading-[1.3] tracking-[0.02em] text-[#111111] max-[520px]:hidden xl:pl-4 xl:text-[clamp(13px,1.35vh,16px)] xl:leading-[1.38]'
                    style={fontFaceStyle()}
                  >
                    <div class='h-[1.38em] overflow-visible leading-[1.38em] whitespace-nowrap'>
                      {SPECIMEN_CHARSET.upper}
                    </div>
                    <div class='h-[1.38em] overflow-visible leading-[1.38em] whitespace-nowrap'>
                      {SPECIMEN_CHARSET.lower}
                    </div>
                    <div class='h-[1.38em] overflow-visible leading-[1.38em] whitespace-nowrap'>
                      {SPECIMEN_CHARSET.digits}
                    </div>
                  </div>
                }
              >
                {(baseStyle) => (
                  <div class='min-w-0 overflow-x-clip pl-3 text-[11px] leading-[1.3] tracking-[0.02em] text-[#111111] max-[520px]:hidden xl:pl-4 xl:text-[clamp(13px,1.35vh,16px)] xl:leading-[1.38]'>
                    <div class='grid h-[1.38em] items-baseline overflow-visible leading-[1.38em]'>
                      <div
                        class='col-start-1 row-start-1 min-w-0 overflow-visible whitespace-nowrap text-[rgba(0,96,255,0.5)]'
                        style={baseStyle()}
                      >
                        {SPECIMEN_CHARSET.upper}
                      </div>
                      <div
                        class='col-start-1 row-start-1 h-0 min-w-0 overflow-visible whitespace-nowrap text-[rgba(235,35,45,0.55)] mix-blend-multiply'
                        style={fontFaceStyle()}
                      >
                        {SPECIMEN_CHARSET.upper}
                      </div>
                    </div>
                    <div class='grid h-[1.38em] items-baseline overflow-visible leading-[1.38em]'>
                      <div
                        class='col-start-1 row-start-1 min-w-0 overflow-visible whitespace-nowrap text-[rgba(0,96,255,0.5)]'
                        style={baseStyle()}
                      >
                        {SPECIMEN_CHARSET.lower}
                      </div>
                      <div
                        class='col-start-1 row-start-1 h-0 min-w-0 overflow-visible whitespace-nowrap text-[rgba(235,35,45,0.55)] mix-blend-multiply'
                        style={fontFaceStyle()}
                      >
                        {SPECIMEN_CHARSET.lower}
                      </div>
                    </div>
                    <div class='grid h-[1.38em] items-baseline overflow-visible leading-[1.38em]'>
                      <div
                        class='col-start-1 row-start-1 min-w-0 overflow-visible whitespace-nowrap text-[rgba(0,96,255,0.5)]'
                        style={baseStyle()}
                      >
                        {SPECIMEN_CHARSET.digits}
                      </div>
                      <div
                        class='col-start-1 row-start-1 h-0 min-w-0 overflow-visible whitespace-nowrap text-[rgba(235,35,45,0.55)] mix-blend-multiply'
                        style={fontFaceStyle()}
                      >
                        {SPECIMEN_CHARSET.digits}
                      </div>
                    </div>
                  </div>
                )}
              </Show>
            </Show>
          </div>
        </div>
      </Match>
    </Switch>
  );
}
