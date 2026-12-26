import { useCallback, useMemo, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type { ProviderModelOption } from '@/shared/types';
import {
  partitionEffortOptions,
  resolveFallbackDepthEffort,
} from '@/shared/ui/composerModelPickerUtils';
import {
  buildEffortTrackGradient,
  formatEffortModeDescription,
  formatEffortModeTitle,
  formatEffortTierDescription,
  formatEffortTierLabel,
  getEffortTierAppearance,
} from '@/shared/ui/reasoningEffortMeta';
import { cn } from '@/shared/utils';

type EffortOption = NonNullable<ProviderModelOption['effort']>['values'][number];

type ReasoningEffortControlProps = {
  /** Active effort string (empty string or `'default'` represents model default). */
  value: string;
  /** Effort values declared by the active model; empty renders nothing. */
  options: readonly EffortOption[];
  /** Called with `'default'` or a concrete tier/mode value whenever the user picks one. */
  onChange: (nextEffort: string) => void;
  /** Optional model-declared default tier (e.g. `'high'`, `'max'`) shown as a subtle anchor on the track. */
  modelDefaultEffort?: string;
  /** Last remembered depth tier used when turning off an active execution mode; falls back to `modelDefaultEffort` / `'default'`. */
  fallbackDepthEffort?: string | null;
  /** Optional override for the section heading (defaults to localized "推理强度" / "Reasoning effort"). */
  label?: string;
  /** Optional helper control rendered right next to the label (such as a `HelpTip`). */
  labelAddon?: ReactNode;
  /** Visual density: `'sheet'` for chat/executions model picker, `'compact'` for settings and forms. */
  variant?: 'sheet' | 'compact';
  /** Whether to show the one-line description under the slider (defaults to `true` for `'sheet'`, `false` for `'compact'`). */
  showDescription?: boolean;
  disabled?: boolean;
  className?: string;
};

/**
 * Used by `ComposerModelMenu` (chat), `BotFormModal`, `BotAutomationTab`,
 * `BotConsolidationSettingsSection`, and `ScheduledJobForm` as the single unified reasoning
 * effort control with a semantic-temperature gradient slider and separate execution-mode toggles.
 */
export function ReasoningEffortControl({
  value,
  options,
  onChange,
  modelDefaultEffort,
  fallbackDepthEffort,
  label,
  labelAddon,
  variant = 'compact',
  showDescription,
  disabled = false,
  className,
}: ReasoningEffortControlProps) {
  const { t: tChat } = useTranslation('chat');
  const trackRef = useRef<HTMLDivElement | null>(null);
  const labelButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  // Remembers the last depth tier chosen in this control when no external fallbackDepthEffort is provided (e.g. standalone forms).
  const [internalLastDepth, setInternalLastDepth] = useState<string | null>(null);
  // Holds the live stop index while dragging the slider so visuals stay smooth and `onChange` commits once on pointerup.
  const [dragPreviewIndex, setDragPreviewIndex] = useState<number | null>(null);

  const normalizedValue = value.trim() || DEFAULT_EFFORT_VALUE;
  const partitioned = useMemo(
    () => partitionEffortOptions(options, normalizedValue),
    [normalizedValue, options],
  );

  const depthOptions = partitioned.depthOptions;
  const modeOptions = partitioned.modeOptions;
  const activeMode = partitioned.activeMode;
  const isOverriddenByMode = activeMode !== null;

  const fallbackDepthTarget = useMemo(
    () =>
      resolveFallbackDepthEffort({
        lastDepthEffort:
          fallbackDepthEffort !== undefined ? fallbackDepthEffort : internalLastDepth,
        depthOptions,
        modelDefaultEffort,
      }),
    [depthOptions, fallbackDepthEffort, internalLastDepth, modelDefaultEffort],
  );

  const committedDepthValue = isOverriddenByMode
    ? fallbackDepthTarget
    : depthOptions.some((item) => item.value === normalizedValue)
      ? normalizedValue
      : DEFAULT_EFFORT_VALUE;

  const committedIndex = Math.max(
    0,
    depthOptions.findIndex((item) => item.value === committedDepthValue),
  );
  const effectiveDragIndex =
    !disabled && dragPreviewIndex !== null && dragPreviewIndex >= 0 && dragPreviewIndex < depthOptions.length
      ? dragPreviewIndex
      : null;
  const isDragging = effectiveDragIndex !== null;
  const activeIndex = effectiveDragIndex ?? committedIndex;
  const activeDepthValue = depthOptions[activeIndex]?.value ?? committedDepthValue;
  const isVisualOverriddenByMode = isOverriddenByMode && !isDragging;
  const maxIndex = Math.max(1, depthOptions.length - 1);
  const activePercent = depthOptions.length > 1 ? (activeIndex / maxIndex) * 100 : 0;

  const defaultMarkerIndex = useMemo(() => {
    if (!modelDefaultEffort) {
      return -1;
    }
    return depthOptions.findIndex(
      (item, index) => index > 0 && item.value.toLowerCase() === modelDefaultEffort.toLowerCase(),
    );
  }, [depthOptions, modelDefaultEffort]);

  const depthValues = useMemo(
    () => depthOptions.map((item) => item.value),
    [depthOptions],
  );

  const trackGradient = useMemo(
    () => (isVisualOverriddenByMode ? undefined : buildEffortTrackGradient(depthValues, activeIndex)),
    [activeIndex, depthValues, isVisualOverriddenByMode],
  );

  const activeAppearance = getEffortTierAppearance(activeDepthValue);
  const resolvedShowDescription = showDescription ?? variant === 'sheet';
  const isSheet = variant === 'sheet';

  const headingText = label ?? tChat('composer.reasoning', { defaultValue: 'Reasoning effort' });

  const resolvedModelDefaultLabel = useMemo(() => {
    if (!modelDefaultEffort || defaultMarkerIndex <= 0) {
      return null;
    }
    return formatEffortTierLabel(tChat, modelDefaultEffort);
  }, [defaultMarkerIndex, modelDefaultEffort, tChat]);

  const headerStatusText = useMemo(() => {
    if (isVisualOverriddenByMode && activeMode) {
      const modeTitle = formatEffortModeTitle(tChat, activeMode);
      return tChat('composer.effortModeBadge', {
        defaultValue: `${modeTitle} mode`,
        mode: modeTitle,
      });
    }
    const tierLabel = formatEffortTierLabel(tChat, activeDepthValue);
    if (activeDepthValue === DEFAULT_EFFORT_VALUE && resolvedModelDefaultLabel) {
      return `${tierLabel} · ${resolvedModelDefaultLabel}`;
    }
    return tierLabel;
  }, [activeDepthValue, activeMode, isVisualOverriddenByMode, resolvedModelDefaultLabel, tChat]);

  const activeDescription = useMemo(() => {
    if (isVisualOverriddenByMode) {
      return tChat('composer.effortOverridden', {
        defaultValue: 'Managed by active mode; turn off to restore depth',
      });
    }
    const matched = depthOptions[activeIndex];
    return formatEffortTierDescription(tChat, activeDepthValue, {
      catalogDescription: matched?.description,
      modelDefaultEffort: defaultMarkerIndex > 0 ? modelDefaultEffort : undefined,
    });
  }, [activeDepthValue, activeIndex, defaultMarkerIndex, depthOptions, isVisualOverriddenByMode, modelDefaultEffort, tChat]);

  const selectDepthByIndex = useCallback(
    (nextIndex: number) => {
      if (disabled || depthOptions.length === 0) {
        return;
      }
      const clamped = Math.max(0, Math.min(depthOptions.length - 1, nextIndex));
      const nextOption = depthOptions[clamped];
      if (!nextOption) {
        return;
      }
      if (!isOverriddenByMode && nextOption.value === committedDepthValue) {
        return;
      }
      setInternalLastDepth(nextOption.value);
      onChange(nextOption.value);
    },
    [committedDepthValue, depthOptions, disabled, isOverriddenByMode, onChange],
  );

  const indexFromClientX = useCallback(
    (clientX: number): number => {
      const track = trackRef.current;
      if (!track || depthOptions.length <= 1 || !Number.isFinite(clientX)) {
        return activeIndex;
      }
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) {
        return activeIndex;
      }
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * (depthOptions.length - 1));
    },
    [activeIndex, depthOptions.length],
  );

  const canInteractWithTrack = !disabled && (depthOptions.length > 1 || isOverriddenByMode);

  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!canInteractWithTrack) {
        return;
      }
      if (event.button !== 0 && event.pointerType === 'mouse') {
        return;
      }
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const nextIndex = depthOptions.length <= 1 ? 0 : indexFromClientX(event.clientX);
      setDragPreviewIndex(nextIndex);
    },
    [canInteractWithTrack, depthOptions.length, indexFromClientX],
  );

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDragging || disabled) {
        return;
      }
      if (depthOptions.length <= 1) {
        return;
      }
      setDragPreviewIndex(indexFromClientX(event.clientX));
    },
    [depthOptions.length, disabled, indexFromClientX, isDragging],
  );

  const handleTrackPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDragging) {
        return;
      }
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const finalIndex =
        depthOptions.length <= 1
          ? 0
          : Number.isFinite(event.clientX)
            ? indexFromClientX(event.clientX)
            : activeIndex;
      setDragPreviewIndex(null);
      selectDepthByIndex(finalIndex);
    },
    [activeIndex, depthOptions.length, indexFromClientX, isDragging, selectDepthByIndex],
  );

  const handleTrackPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDragging) {
        return;
      }
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      setDragPreviewIndex(null);
    },
    [isDragging],
  );

  const handleRadioKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (disabled || depthOptions.length <= 1) {
        return;
      }
      let targetIndex: number | null = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        targetIndex = Math.min(depthOptions.length - 1, currentIndex + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        targetIndex = Math.max(0, currentIndex - 1);
      } else if (event.key === 'Home') {
        targetIndex = 0;
      } else if (event.key === 'End') {
        targetIndex = depthOptions.length - 1;
      }
      if (targetIndex === null) {
        return;
      }
      event.preventDefault();
      selectDepthByIndex(targetIndex);
      labelButtonsRef.current[targetIndex]?.focus();
    },
    [depthOptions.length, disabled, selectDepthByIndex],
  );

  const handleToggleMode = useCallback(
    (modeValue: string) => {
      if (disabled) {
        return;
      }
      if (activeMode === modeValue) {
        onChange(fallbackDepthTarget);
        return;
      }
      if (!isOverriddenByMode) {
        setInternalLastDepth(activeDepthValue);
      }
      onChange(modeValue);
    },
    [activeDepthValue, activeMode, disabled, fallbackDepthTarget, isOverriddenByMode, onChange],
  );

  if (depthOptions.length === 0 && modeOptions.length === 0) {
    return null;
  }

  return (
    <div className={cn(isSheet ? 'space-y-2' : 'space-y-1.5', className)}>
      {depthOptions.length > 0 && (
        <div>
          {/* Header: unified label + dynamic semantic tier badge */}
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  'truncate font-medium text-muted-foreground',
                  isSheet ? 'text-xs sm:text-[11px]' : 'text-xs',
                )}
              >
                {headingText}
              </span>
              {labelAddon}
            </div>
            <span
              data-effort-badge="true"
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-none transition-colors',
                isVisualOverriddenByMode
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : activeAppearance.badgeClass,
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  isVisualOverriddenByMode ? 'bg-primary' : activeAppearance.dotClass,
                )}
              />
              <span>{headerStatusText}</span>
            </span>
          </div>

          {/* Interactive gradient slider track */}
          <div
            className={cn(
              'select-none',
              isSheet ? 'mt-1.5' : 'mt-1',
              isVisualOverriddenByMode && 'opacity-55',
              disabled && 'pointer-events-none opacity-50',
            )}
          >
            <div
              data-effort-track-hit="true"
              onPointerDown={handleTrackPointerDown}
              onPointerMove={handleTrackPointerMove}
              onPointerUp={handleTrackPointerUp}
              onPointerCancel={handleTrackPointerCancel}
              className={cn(
                'relative flex items-center touch-pan-y',
                canInteractWithTrack ? 'cursor-pointer' : 'cursor-default',
                isSheet ? 'h-9 px-2.5' : 'h-7 px-2',
              )}
            >
              <div
                ref={trackRef}
                className={cn(
                  'relative w-full rounded-full bg-muted/95 ring-1 ring-inset ring-border/60 dark:bg-muted/70',
                  isSheet ? 'h-2.5' : 'h-2',
                )}
              >
                {/* Filled temperature-gradient bar */}
                {activeIndex > 0 && !isVisualOverriddenByMode && (
                  <div
                    data-effort-fill="true"
                    style={{
                      width: `${activePercent}%`,
                      backgroundImage: trackGradient,
                    }}
                    className={cn(
                      'absolute inset-y-0 left-0 rounded-full',
                      !isDragging && 'transition-[width] duration-150 ease-out',
                    )}
                  />
                )}

                {/* Discrete stop dots (and subtle model-default anchor ring) */}
                {depthOptions.map((option, index) => {
                  const pct = depthOptions.length > 1 ? (index / maxIndex) * 100 : 0;
                  const isActiveStop = index === activeIndex;
                  const isFilledStop = !isVisualOverriddenByMode && activeIndex > 0 && index < activeIndex;
                  const isDefaultAnchor =
                    !isVisualOverriddenByMode
                    && activeDepthValue === DEFAULT_EFFORT_VALUE
                    && index === defaultMarkerIndex;
                  const anchorAppearance = getEffortTierAppearance(option.value);

                  if (isActiveStop) {
                    return null;
                  }

                  const stopPositionStyle =
                    index === 0
                      ? { left: '5px' }
                      : index === maxIndex
                        ? { left: 'calc(100% - 5px)' }
                        : { left: `${pct}%` };

                  return (
                    <span
                      key={option.value}
                      aria-hidden="true"
                      data-effort-default-anchor={isDefaultAnchor ? option.value : undefined}
                      style={stopPositionStyle}
                      className={cn(
                        'pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors',
                        isDefaultAnchor
                          ? cn(
                              'h-2.5 w-2.5 border-2 bg-background',
                              anchorAppearance.defaultMarkerClass,
                            )
                          : cn(
                              'h-1.5 w-1.5',
                              isFilledStop
                                ? 'bg-white/85 shadow-[0_0_2px_rgba(0,0,0,0.2)]'
                                : 'bg-muted-foreground/30',
                            ),
                      )}
                    />
                  );
                })}

                {/* Thumb */}
                <span
                  aria-hidden="true"
                  data-effort-thumb="true"
                  style={{
                    left: `${activePercent}%`,
                    borderColor:
                      !isVisualOverriddenByMode && activeIndex > 0
                        ? activeAppearance.stopColor
                        : undefined,
                    boxShadow:
                      !isVisualOverriddenByMode && activeIndex > 0
                        ? `0 1px 4px ${activeAppearance.stopColor}45`
                        : undefined,
                  }}
                  className={cn(
                    'pointer-events-none absolute top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 bg-background shadow-sm',
                    isSheet ? 'h-5 w-5' : 'h-4 w-4',
                    isVisualOverriddenByMode
                      ? 'border-dashed border-muted-foreground/50'
                      : activeIndex === 0
                        ? 'border-muted-foreground/45'
                        : '',
                    isDragging ? 'scale-110' : 'transition-[left,transform,border-color] duration-150 ease-out',
                  )}
                >
                  <span
                    style={{
                      backgroundColor:
                        !isVisualOverriddenByMode && activeIndex > 0
                          ? activeAppearance.stopColor
                          : undefined,
                    }}
                    className={cn(
                      'rounded-full',
                      isSheet ? 'h-2 w-2' : 'h-1.5 w-1.5',
                      (isVisualOverriddenByMode || activeIndex === 0) && 'bg-muted-foreground/45',
                    )}
                  />
                </span>
              </div>
            </div>

            {/* Aligned clickable radio labels beneath the track */}
            <div
              role="radiogroup"
              aria-label={headingText}
              aria-disabled={disabled || undefined}
              className={cn(
                'relative',
                isSheet ? 'mx-2.5 h-6' : 'mx-2 h-5',
              )}
            >
              {depthOptions.map((option, index) => {
                const pct = depthOptions.length > 1 ? (index / maxIndex) * 100 : 0;
                const isFirst = index === 0;
                const isLast = index === depthOptions.length - 1;
                const isSelectedDepth = !isVisualOverriddenByMode && option.value === activeDepthValue;
                const isRememberedDepth = isVisualOverriddenByMode && option.value === activeDepthValue;
                const tierAppearance = getEffortTierAppearance(option.value);
                const tierLabel = formatEffortTierLabel(tChat, option.value);

                return (
                  <button
                    key={option.value}
                    ref={(node) => {
                      labelButtonsRef.current[index] = node;
                    }}
                    type="button"
                    role="radio"
                    disabled={disabled}
                    aria-checked={isSelectedDepth}
                    tabIndex={index === activeIndex ? 0 : -1}
                    onClick={() => selectDepthByIndex(index)}
                    onKeyDown={(event) => handleRadioKeyDown(event, index)}
                    style={
                      isFirst
                        ? { left: '0%' }
                        : isLast
                          ? { right: '0%' }
                          : { left: `${pct}%` }
                    }
                    className={cn(
                      'absolute top-0 whitespace-nowrap rounded px-1 py-0.5 text-[11px] leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed',
                      !isFirst && !isLast && '-translate-x-1/2',
                      isSelectedDepth
                        ? cn('font-semibold', tierAppearance.activeLabelClass)
                        : isRememberedDepth
                          ? 'font-medium text-muted-foreground underline decoration-dashed underline-offset-2'
                          : 'font-normal text-muted-foreground/80 hover:text-foreground',
                    )}
                  >
                    {tierLabel}
                  </button>
                );
              })}
            </div>
          </div>

          {resolvedShowDescription && activeDescription && (
            <p className="mt-1 truncate px-0.5 text-xs text-muted-foreground">
              {activeDescription}
            </p>
          )}
        </div>
      )}

      {/* Separate execution-mode toggles (never mixed into slider ticks) */}
      {modeOptions.length > 0 && (
        <div className={cn(isSheet ? 'pt-1' : 'pt-0.5')}>
          {isSheet ? (
            <div
              className={cn(
                'grid gap-2',
                modeOptions.length > 1 ? 'grid-cols-2' : 'grid-cols-1',
              )}
            >
              {modeOptions.map((modeOption) => {
                const modeId = modeOption.value;
                const isModeActive = activeMode === modeId;
                const modeTitle = formatEffortModeTitle(tChat, modeId);
                const modeSubtitle = formatEffortModeDescription(tChat, modeId, modeOption.description);
                return (
                  <button
                    key={modeId}
                    type="button"
                    role="switch"
                    disabled={disabled}
                    aria-checked={isModeActive}
                    onClick={() => handleToggleMode(modeId)}
                    className={cn(
                      'flex min-h-11 items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-10',
                      isModeActive
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border bg-muted/30 text-foreground/90 hover:bg-accent/60',
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-xs font-semibold">
                        <span
                          aria-hidden="true"
                          className={cn(
                            'h-2 w-2 shrink-0 rounded-full transition-colors',
                            isModeActive ? 'bg-primary' : 'bg-muted-foreground/40',
                          )}
                        />
                        <span className="truncate">{modeTitle}</span>
                      </span>
                      {modeSubtitle && (
                        <span className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground">
                          {modeSubtitle}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-[11px] text-muted-foreground">
                {tChat('composer.executionModesLabel', { defaultValue: 'Modes' })}
              </span>
              {modeOptions.map((modeOption) => {
                const modeId = modeOption.value;
                const isModeActive = activeMode === modeId;
                const modeTitle = formatEffortModeTitle(tChat, modeId);
                const modeSubtitle = formatEffortModeDescription(tChat, modeId, modeOption.description);
                return (
                  <button
                    key={modeId}
                    type="button"
                    role="switch"
                    disabled={disabled}
                    aria-checked={isModeActive}
                    title={modeSubtitle || undefined}
                    onClick={() => handleToggleMode(modeId)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
                      isModeActive
                        ? 'border-primary/50 bg-primary/12 text-primary'
                        : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        isModeActive ? 'bg-primary' : 'bg-muted-foreground/40',
                      )}
                    />
                    <span>{modeTitle}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
