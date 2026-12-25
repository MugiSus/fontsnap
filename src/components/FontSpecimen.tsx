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
          class={`specimen-history-item${props.selected ? ' is-selected' : ''}`}
        >
          <Show when={props.onRemove}>
            {(onRemove) => (
              <button
                type='button'
                class='specimen-history-remove'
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
            class='specimen-history-select'
            tabIndex={props.rowTabIndex}
            onFocus={() => props.onRowFocus?.()}
            onKeyDown={(e) => props.onRowKeyDown?.(e)}
            onClick={() => props.onClick?.(props.font)}
            title={`${props.font.family} — ${model().effectiveWeightLabel}`}
          >
            <div class='specimen-history-left'>
              <Show
                when={
                  model().metadata.showClusterSwatch &&
                  props.font.clusterCssColor
                }
              >
                <span
                  class='cluster-swatch cluster-swatch-sm'
                  style={{ background: props.font.clusterCssColor }}
                  aria-hidden='true'
                />
              </Show>
              <div class='specimen-history-main'>
                <span
                  class='specimen-history-family'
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
                    class='specimen-history-preview'
                    style={fontFaceStyle()}
                  >
                    {model().displayText}
                  </span>
                </Show>
              </div>
            </div>
            <Show when={model().metadata.showWeightStyle}>
              <span class='specimen-history-meta'>
                {model().effectiveWeightLabel}
              </span>
            </Show>
          </button>
          <div class='specimen-history-actions'>
            <a
              class='specimen-history-action-link'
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
              class='specimen-history-action-link'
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
          class={`specimen-cell-item${props.selected ? ' is-selected' : ''}`}
          onClick={() => props.onClick?.(props.font)}
        >
          <Show
            when={
              model().metadata.showClusterSwatch && props.font.clusterCssColor
            }
          >
            <span
              class='cluster-swatch cluster-swatch-cell'
              style={{ background: props.font.clusterCssColor }}
              aria-hidden='true'
            />
          </Show>
          <span
            class='specimen-cell-glyph'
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
        <div class='specimen-detail'>
          <div class='specimen-detail-header'>
            <Show
              when={
                model().metadata.showClusterSwatch && props.font.clusterCssColor
              }
            >
              <span
                class='cluster-swatch cluster-swatch-detail'
                style={{ background: props.font.clusterCssColor }}
                title={`Cluster ${props.font.clusterId}`}
              >
                {clusterAbbrev()}
              </span>
            </Show>
            <Show when={model().metadata.showLabel}>
              <div class='specimen-detail-title'>
                <span class='panel-label-text'>Specimen</span>
                <Show when={props.font.clusterLabel}>
                  {(label) => (
                    <span
                      class='specimen-cluster-hint'
                      style={{ color: props.font.clusterCssColor }}
                    >
                      {label()}
                    </span>
                  )}
                </Show>
              </div>
            </Show>
          </div>

          <div class='specimen-detail-stage'>
            <Show
              when={compareBaseModel() && compareBaseFontFaceStyle()}
              fallback={
                <div
                  class='specimen-detail-preview'
                  style={{
                    ...fontFaceStyle(),
                    'font-size': detailFontSize(),
                  }}
                >
                  {model().displayText}
                </div>
              }
            >
              <div class='specimen-compare-stack'>
                <div
                  class='specimen-detail-preview specimen-compare-base'
                  style={{
                    ...compareBaseFontFaceStyle(),
                    'font-size': detailFontSize(),
                  }}
                >
                  {compareText()}
                </div>
                <div
                  class='specimen-detail-preview specimen-compare-hover'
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

          <div class='specimen-detail-bottom'>
            <div class='specimen-detail-meta-stack'>
              <Show
                when={compareBaseModel()}
                fallback={
                  <>
                    <div class='specimen-detail-meta'>
                      <Show when={model().metadata.showFamily}>
                        <div class='specimen-detail-family'>
                          {props.font.family}
                        </div>
                      </Show>
                      <Show when={model().metadata.showWeightStyle}>
                        <div class='specimen-detail-weight'>
                          {model().effectiveWeightLabel}
                        </div>
                      </Show>
                    </div>
                    <div
                      class='specimen-detail-meta specimen-detail-meta-slot'
                      aria-hidden='true'
                    />
                  </>
                }
              >
                {(base) => (
                  <>
                    <div class='specimen-detail-meta is-compare-base'>
                      <Show when={model().metadata.showFamily}>
                        <div class='specimen-detail-family'>
                          {base().font.family}
                        </div>
                      </Show>
                      <Show when={model().metadata.showWeightStyle}>
                        <div class='specimen-detail-weight'>
                          {base().effectiveWeightLabel}
                        </div>
                      </Show>
                    </div>
                    <div class='specimen-detail-meta is-compare-hover'>
                      <Show when={model().metadata.showFamily}>
                        <div class='specimen-detail-family'>
                          {props.font.family}
                        </div>
                      </Show>
                      <Show when={model().metadata.showWeightStyle}>
                        <div class='specimen-detail-weight'>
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
                  <div class='specimen-detail-charset' style={fontFaceStyle()}>
                    <div>{SPECIMEN_CHARSET.upper}</div>
                    <div>{SPECIMEN_CHARSET.lower}</div>
                    <div>{SPECIMEN_CHARSET.digits}</div>
                  </div>
                }
              >
                {(baseStyle) => (
                  <div class='specimen-detail-charset specimen-detail-charset-compare'>
                    <div class='specimen-charset-row'>
                      <div
                        class='specimen-charset-line specimen-compare-base'
                        style={baseStyle()}
                      >
                        {SPECIMEN_CHARSET.upper}
                      </div>
                      <div
                        class='specimen-charset-line specimen-compare-hover'
                        style={fontFaceStyle()}
                      >
                        {SPECIMEN_CHARSET.upper}
                      </div>
                    </div>
                    <div class='specimen-charset-row'>
                      <div
                        class='specimen-charset-line specimen-compare-base'
                        style={baseStyle()}
                      >
                        {SPECIMEN_CHARSET.lower}
                      </div>
                      <div
                        class='specimen-charset-line specimen-compare-hover'
                        style={fontFaceStyle()}
                      >
                        {SPECIMEN_CHARSET.lower}
                      </div>
                    </div>
                    <div class='specimen-charset-row'>
                      <div
                        class='specimen-charset-line specimen-compare-base'
                        style={baseStyle()}
                      >
                        {SPECIMEN_CHARSET.digits}
                      </div>
                      <div
                        class='specimen-charset-line specimen-compare-hover'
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
