import { createEffect, createMemo, Match, Show, Switch } from 'solid-js';
import type { FontVariant, SpecimenMetadataOptions } from '../types/font.ts';
import { fontLoader } from '../services/fontLoader.ts';
import { createSpecimenModel, SPECIMEN_CHARSET } from './specimenModel.ts';
import type { SpecimenVariant } from './specimenModel.ts';

export type { SpecimenVariant };

export interface FontSpecimenProps {
  font: FontVariant;
  previewText: string;
  weight?: number;
  size?: number;
  selected?: boolean;
  variant?: SpecimenVariant;
  metadata?: SpecimenMetadataOptions;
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

  const detailFontSize = createMemo(() => {
    if (props.size) return `${props.size}px`;
    const len = model().displayText.length;
    if (len <= 2) return 'clamp(64px, 13vh, 132px)';
    if (len <= 6) return 'clamp(36px, 7.5vh, 72px)';
    if (len <= 14) return 'clamp(24px, 4.5vh, 44px)';
    return 'clamp(18px, 3.2vh, 30px)';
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
              />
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
            <div
              class='specimen-detail-preview'
              style={{
                ...fontFaceStyle(),
                'font-size': detailFontSize(),
              }}
            >
              {model().displayText}
            </div>
          </div>

          <div class='specimen-detail-bottom'>
            <div class='specimen-detail-meta'>
              <Show when={model().metadata.showFamily}>
                <div class='specimen-detail-family'>{props.font.family}</div>
              </Show>
              <Show when={model().metadata.showWeightStyle}>
                <div class='specimen-detail-weight'>
                  {model().effectiveWeightLabel}
                </div>
              </Show>
            </div>

            <Show when={model().metadata.showCharset}>
              <div class='specimen-detail-charset' style={fontFaceStyle()}>
                <div>{SPECIMEN_CHARSET.upper}</div>
                <div>{SPECIMEN_CHARSET.lower}</div>
                <div>{SPECIMEN_CHARSET.digits}</div>
              </div>
            </Show>
          </div>
        </div>
      </Match>
    </Switch>
  );
}
