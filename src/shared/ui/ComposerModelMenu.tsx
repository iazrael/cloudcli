import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, TouchEvent as ReactTouchEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, X } from 'lucide-react';

import type { ProviderModelOption } from '@/shared/types';
import { DEFAULT_EFFORT_VALUE, DEPTH_TIER_DEFAULTS } from '@/shared/constants';
import { useComposerMenuAnchor } from '@/shared/hooks/useComposerMenuAnchor';
import { Badge } from '@/shared/ui/Badge';
import { ComposerMenuHeading, ComposerMenuSurface } from '@/shared/ui/ComposerMenuPrimitives';
import {
  KNOWN_DEPTH_EFFORTS,
  KNOWN_EXECUTION_MODES,
  formatCompactModelLabel,
  partitionEffortOptions,
  partitionFlatModelOptions,
  resolveFallbackDepthEffort,
  stripModelProviderPrefix,
} from '@/shared/ui/composerModelPickerUtils';
import { cn, findCatalogModelOption } from '@/shared/utils';

type EffortOption = NonNullable<ProviderModelOption['effort']>['values'][number];

type ComposerModelMenuProps = {
  /** Optional context key (such as `<provider>:<sessionId>`) isolating remembered depth across sessions and engines. */
  scopeKey?: string;
  compactMobile?: boolean;
  effort: string;
  /** Effort values the active provider/model actually accepts; empty hides the section. */
  effortOptions: EffortOption[];
  onSelectEffort: (effort: string) => void;
  model: string;
  /** Model catalog for the active provider; empty hides the section. */
  modelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
  /** The catalog load exhausted its retries; the menu offers a manual retry row. */
  modelsError: boolean;
  modelSaveFailed?: boolean;
  onReloadModels: () => void;
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const SWIPE_CLOSE_DISTANCE_PX = 80;
const SWIPE_MIN_FLICK_DISTANCE_PX = 24;
const SWIPE_CLOSE_VELOCITY_PX_PER_MS = 0.5;
const DESKTOP_POPOVER_WIDTH = 380;
/** Below this desktop popover height cap, the entire surface scrolls together so fixed effort controls never squeeze the model list to 0px. */
const DESKTOP_SPLIT_SCROLL_MIN_HEIGHT = 360;
const MAX_SCOPED_DEPTH_ENTRIES = 64;

function recordScopedDepth(
  current: Record<string, string>,
  scopeAndModelKey: string,
  depthValue: string,
): Record<string, string> {
  if (!depthValue || (KNOWN_EXECUTION_MODES as readonly string[]).includes(depthValue)) {
    return current;
  }
  if (current[scopeAndModelKey] === depthValue) {
    return current;
  }
  const existingKeys = Object.keys(current);
  if (!(scopeAndModelKey in current) && existingKeys.length >= MAX_SCOPED_DEPTH_ENTRIES) {
    const oldestKey = existingKeys[0];
    const next = { ...current };
    if (oldestKey !== undefined) {
      delete next[oldestKey];
    }
    next[scopeAndModelKey] = depthValue;
    return next;
  }
  return {
    ...current,
    [scopeAndModelKey]: depthValue,
  };
}

const DEPTH_DESC_DEFAULTS: Record<string, string> = {
  default: 'Use model default reasoning',
  none: 'Respond directly without extra reasoning',
  minimal: 'Minimal thinking for lowest latency',
  low: 'Fastest responses for simple edits',
  medium: 'Balanced speed and depth for daily coding',
  high: 'Deeper analysis for multi-file debugging',
  xhigh: 'Extended reasoning for complex architecture',
  max: 'Maximum thinking budget, highest latency',
};

const MODE_TITLE_DEFAULTS: Record<string, string> = {
  ultra: 'Ultra',
  ultracode: 'Ultracode',
  persistent: 'Persistent',
  thinking: 'Thinking',
};

const MODE_TRIGGER_SHORT_DEFAULTS: Record<string, string> = {
  ultra: 'Ultra',
  ultracode: 'Ultracode',
  persistent: 'Persist',
  thinking: 'Thinking',
};

const MODE_DESC_DEFAULTS: Record<string, string> = {
  ultra: 'Auto task delegation',
  ultracode: 'High effort with workflow orchestration',
  persistent: 'Long-running execution',
  thinking: 'Enable explicit thinking',
};

/**
 * Used by the chat module (ChatComposer) and the executions module (ExecutionsPanel)
 * as the responsive picker for the active provider's model, reasoning depth, and execution mode.
 */
function ComposerModelMenu({
  scopeKey = 'default',
  compactMobile = false,
  effort,
  effortOptions,
  onSelectEffort,
  model,
  modelOptions,
  onSelectModel,
  modelsLoading,
  modelsError,
  modelSaveFailed,
  onReloadModels,
}: ComposerModelMenuProps) {
  const { t } = useTranslation('chat');
  const depthMemoryKey = `${scopeKey}::${model}`;
  // Controls whether the responsive model picker sheet or popover is currently open.
  const [isOpen, setIsOpen] = useState(false);
  // Expands older tail models in ungrouped catalogs with more than four entries; resets on close.
  const [isMoreModelsOpen, setIsMoreModelsOpen] = useState(false);
  // Remembers the last active depth tier per (scopeKey, model) so turning off an execution mode never leaks depth across sessions or models.
  const [depthMemoryByScope, setDepthMemoryByScope] = useState<Record<string, string>>(() => (
    effort && !(KNOWN_EXECUTION_MODES as readonly string[]).includes(effort)
      ? { [depthMemoryKey]: effort }
      : {}
  ));
  // Tracks downward finger offset while swiping the mobile bottom sheet toward dismissal.
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const scrollListRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusOnOutsideCloseRef = useRef<(() => void) | null>(null);
  const touchGestureRef = useRef<{
    startY: number;
    startTime: number;
    canDismiss: boolean;
  } | null>(null);

  const close = useCallback(() => {
    setIsOpen(false);
    setIsMoreModelsOpen(false);
    setDragOffsetY(0);
    touchGestureRef.current = null;
  }, []);

  const handleAnchorClose = useCallback(() => {
    close();
    restoreFocusOnOutsideCloseRef.current?.();
  }, [close]);

  const { triggerRef, menuRef, anchor, isPhone, updateAnchor } = useComposerMenuAnchor(
    isOpen,
    handleAnchorClose,
    DESKTOP_POPOVER_WIDTH,
  );

  useEffect(() => {
    restoreFocusOnOutsideCloseRef.current = isPhone ? () => triggerRef.current?.focus() : null;
  }, [isPhone, triggerRef]);

  const closeAndRestoreFocus = useCallback(() => {
    close();
    triggerRef.current?.focus();
  }, [close, triggerRef]);

  // Mobile bottom sheet acts as a modal dialog: lock background scroll and trap Tab focus within the sheet.
  useEffect(() => {
    if (!isOpen || !isPhone) {
      return;
    }

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const frameId = requestAnimationFrame(() => {
      const sheet = menuRef.current;
      if (!sheet || sheet.contains(document.activeElement)) {
        return;
      }
      const preferred =
        sheet.querySelector<HTMLElement>('[data-model-item="true"][aria-checked="true"]')
        ?? sheet.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      preferred?.focus();
    });

    const handleTrapTab = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Tab' || !menuRef.current) {
        return;
      }
      const focusable = Array.from(menuRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) {
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleTrapTab, true);
    return () => {
      cancelAnimationFrame(frameId);
      document.removeEventListener('keydown', handleTrapTab, true);
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen, isPhone, menuRef]);

  const translateWithFallback = useCallback(
    (i18nKey: string, fallback: string, options?: Record<string, unknown>): string => {
      const translated = t(i18nKey, { defaultValue: fallback, ...options });
      return translated === i18nKey ? fallback : translated;
    },
    [t],
  );

  const defaultEffortLabel = t('composer.effortDefault', { defaultValue: DEPTH_TIER_DEFAULTS.default });

  const formatDepthPillLabel = useCallback(
    (tierValue: string): string => {
      if (tierValue === DEFAULT_EFFORT_VALUE) {
        return defaultEffortLabel;
      }
      const knownDefault = DEPTH_TIER_DEFAULTS[tierValue];
      return knownDefault
        ? translateWithFallback(`composer.effortTier.${tierValue}`, knownDefault)
        : tierValue;
    },
    [defaultEffortLabel, translateWithFallback],
  );

  const formatModeTitle = useCallback(
    (modeValue: string): string => {
      const fallback = MODE_TITLE_DEFAULTS[modeValue] ?? modeValue;
      return translateWithFallback(`composer.modeTitle.${modeValue}`, fallback);
    },
    [translateWithFallback],
  );

  const partitionedEfforts = useMemo(
    () => partitionEffortOptions(effortOptions, effort),
    [effortOptions, effort],
  );

  const fallbackModelLabel = useMemo(() => stripModelProviderPrefix(model), [model]);
  const selectedModelOption = useMemo(
    () => findCatalogModelOption(modelOptions, model),
    [model, modelOptions],
  );
  const modelLabel = selectedModelOption?.label || fallbackModelLabel;
  const compactModelLabel = useMemo(() => formatCompactModelLabel(modelLabel), [modelLabel]);

  const scopedLastDepthEffort = depthMemoryByScope[depthMemoryKey] ?? null;

  const fallbackDepthTarget = useMemo(
    () =>
      resolveFallbackDepthEffort({
        lastDepthEffort: scopedLastDepthEffort,
        depthOptions: partitionedEfforts.depthOptions,
        modelDefaultEffort: selectedModelOption?.effort?.default,
      }),
    [scopedLastDepthEffort, partitionedEfforts.depthOptions, selectedModelOption],
  );

  const isOverriddenByMode = partitionedEfforts.activeMode !== null;
  const activeDepthValue = isOverriddenByMode
    ? fallbackDepthTarget
    : partitionedEfforts.depthOptions.some((item) => item.value === effort)
      ? effort
      : DEFAULT_EFFORT_VALUE;

  const activeDepthDescription = useMemo(() => {
    if (isOverriddenByMode) {
      return translateWithFallback(
        'composer.effortOverridden',
        'Managed by active mode; turn off to restore depth',
      );
    }
    const matchedOption = partitionedEfforts.depthOptions.find(
      (item) => item.value === activeDepthValue,
    );
    if ((KNOWN_DEPTH_EFFORTS as readonly string[]).includes(activeDepthValue)) {
      return translateWithFallback(
        `composer.effortDesc.${activeDepthValue}`,
        matchedOption?.description ?? DEPTH_DESC_DEFAULTS[activeDepthValue] ?? '',
      );
    }
    return matchedOption?.description ?? '';
  }, [activeDepthValue, isOverriddenByMode, partitionedEfforts.depthOptions, translateWithFallback]);

  const groupedModelSections = useMemo(() => {
    const hasAnyGroup = modelOptions.some((opt) => Boolean(opt.group));
    if (!hasAnyGroup) {
      return null;
    }
    const groups: { title: string; options: ProviderModelOption[] }[] = [];
    const groupMap = new Map<string, ProviderModelOption[]>();
    for (const option of modelOptions) {
      const title = option.group || '';
      let list = groupMap.get(title);
      if (!list) {
        list = [];
        groupMap.set(title, list);
        groups.push({ title, options: list });
      }
      list.push(option);
    }
    return groups;
  }, [modelOptions]);

  const flatModelPartition = useMemo(
    () => partitionFlatModelOptions(modelOptions, selectedModelOption, isMoreModelsOpen),
    [modelOptions, selectedModelOption, isMoreModelsOpen],
  );

  const handleSelectDepth = useCallback(
    (nextDepth: string) => {
      setDepthMemoryByScope((prev) => recordScopedDepth(prev, depthMemoryKey, nextDepth));
      onSelectEffort(nextDepth);
    },
    [depthMemoryKey, onSelectEffort],
  );

  const handleToggleMode = useCallback(
    (modeValue: string) => {
      if (partitionedEfforts.activeMode === modeValue) {
        onSelectEffort(fallbackDepthTarget);
        return;
      }
      if (partitionedEfforts.activeMode === null) {
        setDepthMemoryByScope((prev) => recordScopedDepth(prev, depthMemoryKey, effort));
      }
      onSelectEffort(modeValue);
    },
    [depthMemoryKey, effort, fallbackDepthTarget, onSelectEffort, partitionedEfforts.activeMode],
  );

  const handleDepthKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') {
        return;
      }
      const total = partitionedEfforts.depthOptions.length;
      if (total <= 1) {
        return;
      }
      event.preventDefault();
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const nextIndex = (currentIndex + delta + total) % total;
      const nextOption = partitionedEfforts.depthOptions[nextIndex];
      if (!nextOption) {
        return;
      }
      handleSelectDepth(nextOption.value);
      const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
      radios?.[nextIndex]?.focus();
    },
    [handleSelectDepth, partitionedEfforts.depthOptions],
  );

  const handleModelListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-model-item="true"]:not([disabled])'),
    );
    if (items.length === 0) {
      return;
    }
    const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    const nextIndex = activeIndex < 0
      ? 0
      : (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[nextIndex]?.focus();
  }, []);

  const handleSheetTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    const targetElement = event.target instanceof Element ? event.target : null;
    const startedOnHandle = Boolean(targetElement?.closest('[data-sheet-drag-handle="true"]'));
    const listAtTop = !scrollListRef.current || scrollListRef.current.scrollTop <= 0;
    touchGestureRef.current = {
      startY: touch.clientY,
      startTime: Date.now(),
      canDismiss: startedOnHandle || listAtTop,
    };
  }, []);

  const handleSheetTouchMove = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const gesture = touchGestureRef.current;
    const touch = event.touches[0];
    if (!gesture || !gesture.canDismiss || !touch) {
      return;
    }
    const targetElement = event.target instanceof Element ? event.target : null;
    const onHandle = Boolean(targetElement?.closest('[data-sheet-drag-handle="true"]'));
    if (!onHandle && scrollListRef.current && scrollListRef.current.scrollTop > 0) {
      gesture.canDismiss = false;
      setDragOffsetY(0);
      return;
    }
    const deltaY = touch.clientY - gesture.startY;
    setDragOffsetY(deltaY > 0 ? deltaY : 0);
  }, []);

  const handleSheetTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const gesture = touchGestureRef.current;
      touchGestureRef.current = null;
      const touch = event.changedTouches[0];
      if (!gesture || !gesture.canDismiss || !touch) {
        setDragOffsetY(0);
        return;
      }
      const deltaY = touch.clientY - gesture.startY;
      const elapsedMs = Math.max(1, Date.now() - gesture.startTime);
      const velocity = deltaY / elapsedMs;
      if (
        deltaY > SWIPE_CLOSE_DISTANCE_PX
        || (deltaY > SWIPE_MIN_FLICK_DISTANCE_PX && velocity > SWIPE_CLOSE_VELOCITY_PX_PER_MS)
      ) {
        closeAndRestoreFocus();
        return;
      }
      setDragOffsetY(0);
    },
    [closeAndRestoreFocus],
  );

  const renderModelOption = useCallback(
    (option: ProviderModelOption) => {
      const isSelected = option === selectedModelOption;
      const displayName = option.label || stripModelProviderPrefix(option.value);
      const rowId = option.value;
      return (
        <button
          key={rowId}
          type="button"
          role="menuitemradio"
          data-model-item="true"
          aria-checked={isSelected}
          onClick={() => {
            onSelectModel(option.value);
          }}
          className={cn(
            'flex min-h-10 w-full items-start justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none sm:min-h-9 sm:py-1.5',
            isSelected ? 'bg-accent/50 text-foreground' : 'text-foreground/90',
          )}
        >
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5 leading-5">
              <span className="truncate font-medium">{displayName}</span>
              {option.isCustom && (
                <Badge className="h-4 shrink-0 rounded-full px-1.5 text-[10px]">Custom</Badge>
              )}
            </span>
            {option.description && (
              <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
                {option.description}
              </span>
            )}
          </span>
          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
            {isSelected ? <Check className="h-4 w-4 text-primary" /> : null}
          </span>
        </button>
      );
    },
    [onSelectModel, selectedModelOption],
  );

  const hasEffortSection = partitionedEfforts.depthOptions.length > 0 || partitionedEfforts.modeOptions.length > 0;
  const hasModelSection = modelOptions.length > 0 || modelsLoading || modelsError;
  if (!hasEffortSection && !hasModelSection) {
    return null;
  }

  const triggerTierBadge = (() => {
    if (!hasEffortSection || effort === DEFAULT_EFFORT_VALUE) {
      return null;
    }
    if (partitionedEfforts.activeMode) {
      return (
        MODE_TRIGGER_SHORT_DEFAULTS[partitionedEfforts.activeMode]
        ?? formatModeTitle(partitionedEfforts.activeMode)
      );
    }
    return formatDepthPillLabel(effort);
  })();

  const triggerPrimaryLabel = hasModelSection
    ? compactModelLabel
    : triggerTierBadge ?? defaultEffortLabel;

  const ariaLabel = t('composer.modelMenu', {
    defaultValue: 'Select model and reasoning effort',
  });
  const modelHeadingLabel = t('composer.model', { defaultValue: 'Model' });
  const closeAriaLabel = translateWithFallback('composer.closeModelMenu', 'Close model selector');
  const isUnifiedDesktopScroll =
    !isPhone && Boolean(anchor && anchor.maxHeight < DESKTOP_SPLIT_SCROLL_MIN_HEIGHT);

  const pickerContent = (
    <>
      {modelSaveFailed && (
        <p role="alert" className="shrink-0 px-2.5 py-2 text-sm text-destructive">
          {t('misc.modelChangeFailed')}
        </p>
      )}
      {hasModelSection && (
        <div
          ref={scrollListRef}
          onKeyDown={handleModelListKeyDown}
          className={cn(
            'px-2 py-1 sm:px-0 sm:py-0',
            isUnifiedDesktopScroll
              ? 'shrink-0'
              : 'min-h-0 flex-1 overflow-y-auto overscroll-contain',
          )}
        >
          {modelOptions.length === 0 && modelsLoading && (
            <>
              <ComposerMenuHeading>{modelHeadingLabel}</ComposerMenuHeading>
              <p className="px-2.5 py-2 text-sm text-muted-foreground">
                {t('composer.loadingModels', { defaultValue: 'Loading models…' })}
              </p>
            </>
          )}
          {modelOptions.length === 0 && !modelsLoading && modelsError && (
            <>
              <ComposerMenuHeading>{modelHeadingLabel}</ComposerMenuHeading>
              <button
                type="button"
                onClick={onReloadModels}
                className="flex min-h-10 w-full items-center rounded-lg px-2.5 py-2 text-left text-sm text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('composer.loadModelsFailed', {
                  defaultValue: 'Failed to load models — click to retry',
                })}
              </button>
            </>
          )}
          {groupedModelSections ? (
            groupedModelSections.map((section, idx) => (
              <div key={section.title || idx} className={idx > 0 ? 'mt-1.5' : undefined}>
                <ComposerMenuHeading>{section.title || modelHeadingLabel}</ComposerMenuHeading>
                <div className="space-y-0.5">{section.options.map(renderModelOption)}</div>
              </div>
            ))
          ) : (
            modelOptions.length > 0 && (
              <>
                <ComposerMenuHeading>{modelHeadingLabel}</ComposerMenuHeading>
                <div className="space-y-0.5">
                  {flatModelPartition.visibleOptions.map(renderModelOption)}
                </div>
                {flatModelPartition.canCollapse && (
                  <button
                    type="button"
                    aria-expanded={isMoreModelsOpen}
                    onClick={() => setIsMoreModelsOpen((current) => !current)}
                    className="mt-1 flex min-h-10 w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:py-1.5"
                  >
                    <span>
                      {isMoreModelsOpen
                        ? translateWithFallback('composer.hideMoreModels', 'Show fewer models')
                        : translateWithFallback(
                            'composer.showMoreModels',
                            `More models (${flatModelPartition.hiddenCount})`,
                            { count: flatModelPartition.hiddenCount },
                          )}
                    </span>
                    <ChevronDown
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 transition-transform',
                        isMoreModelsOpen && 'rotate-180',
                      )}
                    />
                  </button>
                )}
              </>
            )
          )}
        </div>
      )}

      {hasEffortSection && (
        <div
          className={cn(
            'shrink-0 px-3 pb-3 pt-2 sm:px-0 sm:pb-0',
            hasModelSection && 'mt-1.5 border-t border-border',
          )}
        >
          {partitionedEfforts.depthOptions.length > 0 && (
            <div>
              <p className="px-1 pb-1.5 text-xs font-medium text-muted-foreground sm:text-[11px]">
                {t('composer.reasoning', { defaultValue: 'Reasoning' })}
              </p>
              <div
                role="radiogroup"
                aria-label={t('composer.reasoning', { defaultValue: 'Reasoning' })}
                className={cn(
                  'flex items-center gap-1 overflow-x-auto rounded-lg bg-muted/70 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
                  isOverriddenByMode && 'opacity-65',
                )}
              >
                {partitionedEfforts.depthOptions.map((option, index) => {
                  const isSelectedDepth = !isOverriddenByMode && option.value === activeDepthValue;
                  const isRememberedDepth = isOverriddenByMode && option.value === activeDepthValue;
                  const depthId = option.value;
                  return (
                    <button
                      key={depthId}
                      type="button"
                      role="radio"
                      aria-checked={isSelectedDepth}
                      onClick={() => handleSelectDepth(option.value)}
                      onKeyDown={(event) => handleDepthKeyDown(event, index)}
                      className={cn(
                        'min-h-10 flex-1 shrink-0 rounded-md px-2 text-xs font-medium capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8',
                        isSelectedDepth
                          ? 'bg-primary text-primary-foreground font-semibold shadow-sm'
                          : isRememberedDepth
                            ? 'border border-dashed border-border bg-background/50 text-muted-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {formatDepthPillLabel(option.value)}
                    </button>
                  );
                })}
              </div>
              {activeDepthDescription && (
                <p className="mt-1.5 truncate px-1 text-xs text-muted-foreground">
                  {activeDepthDescription}
                </p>
              )}
            </div>
          )}

          {partitionedEfforts.modeOptions.length > 0 && (
            <div className="mt-2.5">
              <div
                className={cn(
                  'grid gap-2',
                  partitionedEfforts.modeOptions.length > 1 ? 'grid-cols-2' : 'grid-cols-1',
                )}
              >
                {partitionedEfforts.modeOptions.map((modeOption) => {
                  const modeId = modeOption.value;
                  const isModeActive = partitionedEfforts.activeMode === modeId;
                  const modeTitle = formatModeTitle(modeId);
                  const modeSubtitle = translateWithFallback(
                    `composer.modeDesc.${modeId}`,
                    MODE_DESC_DEFAULTS[modeId] ?? modeOption.description ?? '',
                  );
                  return (
                    <button
                      key={modeId}
                      type="button"
                      role="switch"
                      aria-checked={isModeActive}
                      onClick={() => handleToggleMode(modeId)}
                      className={cn(
                        'flex min-h-11 items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-10',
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
            </div>
          )}
        </div>
      )}
    </>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          if (isOpen) {
            close();
          } else {
            setIsOpen(true);
          }
        }}
        className={cn("flex h-8 min-w-0 max-w-40 items-center rounded-lg border border-border/60 bg-muted/40 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-w-56", compactMobile ? "gap-0.5 px-1 sm:gap-1 sm:px-2" : "gap-1 px-2")}
        aria-haspopup={isPhone ? 'dialog' : 'menu'}
        aria-expanded={isOpen}
        aria-label={compactMobile ? [ariaLabel, modelLabel, effort].filter(Boolean).join(' · ') : ariaLabel}
        title={[ariaLabel, modelLabel, effort].filter(Boolean).join(' · ')}
      >
        {isOverriddenByMode && (
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
        )}
        <span className="min-w-0 truncate">
          <span className={compactMobile ? 'hidden sm:inline' : undefined}>{triggerPrimaryLabel}</span>
          {compactMobile && <span className="sm:hidden">{triggerPrimaryLabel.replace(/^Claude\s+/i, '')}</span>}
        </span>
        {hasModelSection && triggerTierBadge && (
          <span
            className={cn(
              'shrink-0 capitalize',
              isOverriddenByMode ? 'text-primary' : 'text-muted-foreground',
            )}
          >
            <span className={compactMobile ? 'hidden sm:inline' : undefined}>{' · '}{triggerTierBadge}</span>
            {compactMobile && <span className="sm:hidden">{triggerTierBadge.slice(0, 1).toUpperCase()}</span>}
          </span>
        )}
      </button>

      {isOpen && (isPhone || anchor) && createPortal(
        isPhone ? (
          <div className="fixed inset-0 z-[100]">
            <div
              aria-hidden="true"
              data-sheet-backdrop="true"
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                closeAndRestoreFocus();
              }}
              onClick={closeAndRestoreFocus}
              className="fixed inset-0 animate-dialog-overlay-show bg-black/50 motion-reduce:animate-none"
            />
            <div
              ref={menuRef}
              role="dialog"
              aria-modal="true"
              aria-label={ariaLabel}
              style={dragOffsetY > 0 ? { transform: `translateY(${dragOffsetY}px)` } : undefined}
              onTouchStart={handleSheetTouchStart}
              onTouchMove={handleSheetTouchMove}
              onTouchEnd={handleSheetTouchEnd}
              onTouchCancel={() => {
                touchGestureRef.current = null;
                setDragOffsetY(0);
              }}
              className="fixed inset-x-0 bottom-0 z-[100] flex max-h-[82dvh] animate-bottom-sheet-content-show flex-col rounded-t-2xl border-t border-border bg-popover pb-safe-area-inset-bottom text-popover-foreground shadow-2xl motion-reduce:animate-none"
            >
              <div
                data-sheet-drag-handle="true"
                className="relative flex shrink-0 items-center justify-between px-3.5 pb-1 pt-2.5"
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute left-1/2 top-2 h-1 w-9 -translate-x-1/2 rounded-full bg-muted-foreground/30"
                />
                <span className="text-xs font-semibold text-muted-foreground">{ariaLabel}</span>
                <button
                  type="button"
                  onClick={closeAndRestoreFocus}
                  aria-label={closeAriaLabel}
                  className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {pickerContent}
            </div>
          </div>
        ) : anchor ? (
          <ComposerMenuSurface
            anchor={anchor}
            menuRef={menuRef}
            ariaLabel={ariaLabel}
            className="flex w-[380px] flex-col p-2.5 transition-opacity duration-150 motion-reduce:transition-none"
          >
            {pickerContent}
          </ComposerMenuSurface>
        ) : null,
        document.body,
      )}
    </>
  );
}

/** Memoized: the composer re-renders on every keystroke and none of this menu's props change while typing. */
export default memo(ComposerModelMenu);
