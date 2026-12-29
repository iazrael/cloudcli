import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Cpu, Loader2, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useProviderAuthStatus } from '@/modules/provider-auth';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api, readApiPayload } from '@/shared/api';
import {
  BOT_COORDINATOR_PROVIDERS,
  DEFAULT_EFFORT_VALUE,
} from '@/shared/constants';
import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { PROVIDER_FALLBACK_CATALOG } from '@/shared/providerCatalogFallback';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { readSelectedProvider } from '@/shared/selectedProvider';
import type {
  BotBackgroundTaskKind,
  BotBackgroundTaskOverrideMode,
  BotBackgroundTaskOverrides,
  BotConsolidationSettingsView,
  BotCoordinatorProvider,
  LLMProvider,
} from '@/shared/types';
import { Button, HelpTip, LLMProviderLogo, ReasoningEffortControl, UnifiedModelPicker } from '@/shared/ui';
import { cn, findCatalogModelOption } from '@/shared/utils';

const COORDINATOR_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

const TASK_KINDS: readonly BotBackgroundTaskKind[] = [
  'consolidation',
  'dream',
  'agenda_check',
  'title_generation',
] as const;

type TaskOverrideDraft = {
  mode: BotBackgroundTaskOverrideMode;
  provider: BotCoordinatorProvider;
  model: string;
  effort: string;
};

type TaskOverrideDraftMap = Record<BotBackgroundTaskKind, TaskOverrideDraft>;

function resolveFallbackCoordinatorProvider(): BotCoordinatorProvider {
  const preferred = readSelectedProvider();
  return COORDINATOR_SET.has(preferred) ? (preferred as BotCoordinatorProvider) : 'codex';
}

function createEmptyOverrideDraft(fallbackProvider: BotCoordinatorProvider): TaskOverrideDraft {
  return {
    mode: 'follow_default',
    provider: fallbackProvider,
    model: '',
    effort: '',
  };
}

function buildOverrideDrafts(
  overrides: BotBackgroundTaskOverrides | undefined,
  fallbackProvider: BotCoordinatorProvider,
): TaskOverrideDraftMap {
  const result = {} as TaskOverrideDraftMap;
  for (const kind of TASK_KINDS) {
    const entry = overrides?.[kind];
    if (!entry) {
      result[kind] = createEmptyOverrideDraft(fallbackProvider);
      continue;
    }
    result[kind] = {
      mode: entry.mode,
      provider: entry.provider ?? fallbackProvider,
      model: entry.model ?? '',
      effort: entry.effort ?? '',
    };
  }
  return result;
}

/** Rendered by `BotMemorySettingsTab` to configure the global Bot background engine and per-task overrides. */
export function BotConsolidationSettingsSection() {
  const { t } = useTranslation('settings');
  const fallbackProvider = useMemo(() => resolveFallbackCoordinatorProvider(), []);

  // Persisted server view from `/api/bots/settings/consolidation` to show active status and reset availability.
  const [serverSettings, setServerSettings] = useState<BotConsolidationSettingsView | null>(null);
  // Tracks initial fetch spinner while loading saved background engine settings.
  const [isLoading, setIsLoading] = useState(true);
  // Draft toggle selecting fixed global default background engine (`custom`) vs per-Bot default (`bot_default`).
  const [useCustomEngine, setUseCustomEngine] = useState(false);
  // Draft default coordinator provider selected via `UnifiedModelPicker`.
  const [provider, setProvider] = useState<BotCoordinatorProvider>(fallbackProvider);
  // Draft default model identifier selected via `UnifiedModelPicker` (empty means provider default).
  const [model, setModel] = useState('');
  // Draft default reasoning effort tier (empty means model/auto default).
  const [effort, setEffort] = useState('');
  // Draft per-task override configurations for the 4 Bot background LLM behaviors.
  const [taskOverrides, setTaskOverrides] = useState<TaskOverrideDraftMap>(() =>
    buildOverrideDrafts(undefined, fallbackProvider),
  );
  // Controls whether the collapsible per-task overrides panel is expanded.
  const [overridesExpanded, setOverridesExpanded] = useState(false);
  // Identifies which target (`'default'` or a task kind) currently owns the shared `UnifiedModelPicker` dialog.
  const [pickerTarget, setPickerTarget] = useState<'default' | BotBackgroundTaskKind | null>(null);
  // Disables save and reset actions while a PUT or DELETE request is in flight.
  const [isSaving, setIsSaving] = useState(false);
  // Feedback banner shown after load, save, or reset operations.
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const anyCustomActive = useCustomEngine
    || TASK_KINDS.some((kind) => taskOverrides[kind].mode === 'custom');

  const { catalog: modelCatalog, loading: modelsLoading } = useProviderModelCatalog(
    BOT_COORDINATOR_PROVIDERS,
    anyCustomActive,
  );
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();

  useEffect(() => {
    if (anyCustomActive) {
      void refreshProviderAuthStatuses([...BOT_COORDINATOR_PROVIDERS]);
    }
  }, [anyCustomActive, refreshProviderAuthStatuses]);

  const applyServerView = useCallback((view: BotConsolidationSettingsView) => {
    setServerSettings(view);
    const isCustom = view.mode === 'custom' && view.provider !== null;
    setUseCustomEngine(isCustom);
    const baseProvider = isCustom && view.provider ? view.provider : fallbackProvider;
    if (isCustom && view.provider) {
      setProvider(view.provider);
      setModel(view.model ?? '');
      setEffort(view.effort ?? '');
    } else {
      setModel('');
      setEffort('');
    }
    setTaskOverrides(buildOverrideDrafts(view.overrides, baseProvider));
  }, [fallbackProvider]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.bots.getConsolidationSettings();
        const data = await readApiPayload<{ settings: BotConsolidationSettingsView }>(
          response,
          t('botConsolidation.loadError'),
        );
        if (!cancelled) {
          applyServerView(data.settings);
        }
      } catch (error) {
        if (!cancelled) {
          setNotice({
            kind: 'error',
            text: error instanceof Error ? error.message : t('botConsolidation.loadError'),
          });
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyServerView, t]);

  const resolveModelDisplay = useCallback(
    (targetProvider: BotCoordinatorProvider, targetModel: string) => {
      const entry = modelCatalog[targetProvider];
      const effectiveId = targetModel.trim()
        || entry?.DEFAULT
        || PROVIDER_FALLBACK_CATALOG[targetProvider]?.defaultModel
        || '';
      const option = findCatalogModelOption(entry?.OPTIONS ?? [], effectiveId);
      return {
        effectiveId,
        option,
        label: option?.label || effectiveId || t('botConsolidation.modelPlaceholder'),
      };
    },
    [modelCatalog, t],
  );

  const defaultModelDisplay = useMemo(
    () => resolveModelDisplay(provider, model),
    [model, provider, resolveModelDisplay],
  );

  const handleModelSelect = useCallback((nextProvider: LLMProvider, nextModel: string) => {
    if (!pickerTarget) {
      return;
    }
    if (pickerTarget === 'default') {
      const coordinatorProvider = COORDINATOR_SET.has(nextProvider)
        ? (nextProvider as BotCoordinatorProvider)
        : provider;
      setProvider(coordinatorProvider);
      setModel(nextModel);

      const nextOption = findCatalogModelOption(modelCatalog[coordinatorProvider]?.OPTIONS ?? [], nextModel);
      const nextEffortValues = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
      if (effort && !nextEffortValues.has(effort)) {
        setEffort('');
      }
    } else {
      setTaskOverrides((prev) => {
        const current = prev[pickerTarget];
        const coordinatorProvider = COORDINATOR_SET.has(nextProvider)
          ? (nextProvider as BotCoordinatorProvider)
          : current.provider;
        const nextOption = findCatalogModelOption(modelCatalog[coordinatorProvider]?.OPTIONS ?? [], nextModel);
        const nextEffortValues = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
        const nextEffort = current.effort && !nextEffortValues.has(current.effort) ? '' : current.effort;
        return {
          ...prev,
          [pickerTarget]: {
            ...current,
            provider: coordinatorProvider,
            model: nextModel,
            effort: nextEffort,
          },
        };
      });
    }
    setNotice(null);
  }, [effort, modelCatalog, pickerTarget, provider]);

  const handleSave = async () => {
    setIsSaving(true);
    setNotice(null);
    try {
      const overridesPayload = Object.fromEntries(
        TASK_KINDS.map((kind) => {
          const draft = taskOverrides[kind];
          if (draft.mode === 'custom') {
            return [
              kind,
              {
                mode: 'custom' as const,
                provider: draft.provider,
                model: draft.model.trim() || null,
                effort: draft.effort.trim() || null,
              },
            ];
          }
          return [
            kind,
            {
              mode: draft.mode,
              provider: null,
              model: null,
              effort: null,
            },
          ];
        }),
      );

      const payload = useCustomEngine
        ? {
            mode: 'custom' as const,
            provider,
            model: model.trim() || null,
            effort: effort.trim() || null,
            overrides: overridesPayload,
          }
        : {
            mode: 'bot_default' as const,
            provider: null,
            model: null,
            effort: null,
            overrides: overridesPayload,
          };

      const response = await api.bots.updateConsolidationSettings(payload);
      const data = await readApiPayload<{ settings: BotConsolidationSettingsView }>(
        response,
        t('botConsolidation.saveError'),
      );
      applyServerView(data.settings);
      setNotice({ kind: 'success', text: t('botConsolidation.saveSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botConsolidation.saveError'),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleReset = async () => {
    setIsSaving(true);
    setNotice(null);
    try {
      const response = await api.bots.resetConsolidationSettings();
      const data = await readApiPayload<{ settings: BotConsolidationSettingsView }>(
        response,
        t('botConsolidation.resetError'),
      );
      applyServerView(data.settings);
      setNotice({ kind: 'success', text: t('botConsolidation.resetSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botConsolidation.resetError'),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const activeOverrideCount = useMemo(
    () => TASK_KINDS.filter((kind) => taskOverrides[kind].mode !== 'follow_default').length,
    [taskOverrides],
  );

  const hasSavedCustomSettings = Boolean(
    serverSettings && (
      serverSettings.mode === 'custom'
      || TASK_KINDS.some((kind) => {
        const mode = serverSettings.overrides?.[kind]?.mode;
        return Boolean(mode && mode !== 'follow_default');
      })
    ),
  );

  const statusLabel = serverSettings?.mode === 'custom' && serverSettings.provider
    ? `${t('botConsolidation.statusCustom')} · ${getProviderDisplayName(serverSettings.provider)}`
    : t('botConsolidation.statusBotDefault');

  const activePickerProvider: BotCoordinatorProvider = pickerTarget && pickerTarget !== 'default'
    ? taskOverrides[pickerTarget].provider
    : provider;
  const activePickerModel = pickerTarget && pickerTarget !== 'default'
    ? taskOverrides[pickerTarget].model
    : model;

  return (
    <section
      className={cn(
        'rounded-xl border transition-colors duration-200',
        useCustomEngine
          ? 'border-primary/35 bg-primary/[0.02] dark:border-primary/30 dark:bg-primary/[0.05]'
          : 'border-border/75 bg-card',
      )}
    >
      {isLoading ? (
        <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t('botConsolidation.loading')}</span>
        </div>
      ) : (
        <div className="divide-y divide-border/60">
          {/* Header with icon badge, help tip, and switch */}
          <div className="flex items-center justify-between gap-3 p-4">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className={cn(
                  'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors',
                  useCustomEngine
                    ? 'border-primary/30 bg-primary/12 text-primary'
                    : 'border-border/60 bg-muted/60 text-muted-foreground',
                )}
              >
                <Cpu className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h3 className="truncate text-sm font-semibold text-foreground">
                    {t('botConsolidation.sectionTitle')}
                  </h3>
                  <HelpTip content={`${t('botConsolidation.sectionDescription')} ${t('botConsolidation.hotReloadNote')}`} />
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      serverSettings?.mode === 'custom' ? 'bg-primary' : 'bg-muted-foreground/50',
                    )}
                  />
                  <span className="truncate">{statusLabel}</span>
                </div>
              </div>
            </div>
            <SettingsToggle
              ariaLabel={t('botConsolidation.customModeLabel')}
              checked={useCustomEngine}
              disabled={isSaving}
              onChange={(checked) => {
                setUseCustomEngine(checked);
                setNotice(null);
              }}
            />
          </div>

          {useCustomEngine && (
            <div className="space-y-3 p-4">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  {t('botConsolidation.modelLabel')}
                </span>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => setPickerTarget('default')}
                  aria-label={t('botConsolidation.modelLabel')}
                  className="flex w-full items-center gap-2.5 rounded-xl border border-input bg-background px-2.5 py-2 text-left transition-colors hover:border-border hover:bg-accent/40 focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40">
                    <LLMProviderLogo provider={provider} className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-sm">
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                        {getProviderDisplayName(provider)}
                      </span>
                      <span className="truncate font-medium text-foreground">{defaultModelDisplay.label}</span>
                    </div>
                  </div>
                  <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                </button>
              </div>

              <ReasoningEffortControl
                key={`default:${provider}:${defaultModelDisplay.effectiveId}`}
                variant="compact"
                value={effort || DEFAULT_EFFORT_VALUE}
                options={defaultModelDisplay.option?.effort?.values ?? []}
                modelDefaultEffort={defaultModelDisplay.option?.effort?.default}
                onChange={(nextEffort) => {
                  setEffort(nextEffort === DEFAULT_EFFORT_VALUE ? '' : nextEffort);
                  setNotice(null);
                }}
                label={t('botConsolidation.effortLabel')}
                labelAddon={<HelpTip content={t('botConsolidation.effortAutoHint')} />}
                disabled={isSaving}
                className="pt-1"
              />
            </div>
          )}

          {/* Collapsible per-behavior override section */}
          <div>
            <button
              type="button"
              aria-expanded={overridesExpanded}
              onClick={() => setOverridesExpanded((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-muted/30"
            >
              <div className="flex min-w-0 items-center gap-2">
                {overridesExpanded
                  ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate text-xs font-medium text-foreground">
                  {t('botConsolidation.overridesTitle')}
                </span>
              </div>
              {activeOverrideCount > 0 ? (
                <span className="shrink-0 rounded-full bg-primary/12 px-2 py-0.5 text-[10px] font-medium text-primary">
                  {t('botConsolidation.overridesCustomizedBadge', { count: activeOverrideCount })}
                </span>
              ) : (
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {t('botConsolidation.overridesAllDefaultBadge')}
                </span>
              )}
            </button>

            {overridesExpanded && (
              <div className="space-y-3 border-t border-border/50 bg-muted/15 px-4 py-3.5">
                <p className="text-[11px] text-muted-foreground">
                  {t('botConsolidation.overridesDescription')}
                </p>
                <div className="space-y-2.5">
                  {TASK_KINDS.map((kind) => {
                    const draft = taskOverrides[kind];
                    const taskDisplay = resolveModelDisplay(draft.provider, draft.model);
                    return (
                      <div
                        key={kind}
                        className="space-y-2 rounded-lg border border-border/70 bg-background/80 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-foreground">
                              {t(`botConsolidation.tasks.${kind}.title`)}
                            </div>
                            <div className="text-[11px] text-muted-foreground">
                              {t(`botConsolidation.tasks.${kind}.desc`)}
                            </div>
                          </div>
                        </div>

                        <div className="grid grid-cols-3 gap-1 rounded-lg border border-border/75 bg-muted/40 p-1">
                          {(
                            [
                              { value: 'follow_default', label: t('botConsolidation.overrideModeFollowDefault') },
                              { value: 'bot_default', label: t('botConsolidation.overrideModeBotDefault') },
                              { value: 'custom', label: t('botConsolidation.overrideModeCustom') },
                            ] as const
                          ).map((option) => {
                            const selected = draft.mode === option.value;
                            return (
                              <button
                                key={option.value}
                                type="button"
                                disabled={isSaving}
                                aria-pressed={selected}
                                onClick={() => {
                                  setTaskOverrides((prev) => ({
                                    ...prev,
                                    [kind]: { ...prev[kind], mode: option.value },
                                  }));
                                  setNotice(null);
                                }}
                                className={cn(
                                  'min-w-0 truncate rounded-md px-1.5 py-1 text-center text-[11px] font-medium transition-colors disabled:opacity-60',
                                  selected
                                    ? 'bg-background text-primary shadow-xs ring-1 ring-border/70'
                                    : 'text-muted-foreground hover:text-foreground',
                                )}
                              >
                                {option.label}
                              </button>
                            );
                          })}
                        </div>

                        {draft.mode === 'custom' && (
                          <div className="space-y-2 pt-0.5">
                            <button
                              type="button"
                              disabled={isSaving}
                              onClick={() => setPickerTarget(kind)}
                              aria-label={t(`botConsolidation.tasks.${kind}.title`)}
                              className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-input bg-background px-2.5 py-1.5 text-left transition-colors hover:border-border hover:bg-accent/40 disabled:opacity-60"
                            >
                              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/40">
                                <LLMProviderLogo provider={draft.provider} className="h-3.5 w-3.5" />
                              </span>
                              <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-xs">
                                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                  {getProviderDisplayName(draft.provider)}
                                </span>
                                <span className="truncate font-medium text-foreground">{taskDisplay.label}</span>
                              </div>
                              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                            </button>

                            <ReasoningEffortControl
                              key={`${kind}:${draft.provider}:${taskDisplay.effectiveId}`}
                              variant="compact"
                              value={draft.effort || DEFAULT_EFFORT_VALUE}
                              options={taskDisplay.option?.effort?.values ?? []}
                              modelDefaultEffort={taskDisplay.option?.effort?.default}
                              onChange={(nextEffort) => {
                                setTaskOverrides((prev) => ({
                                  ...prev,
                                  [kind]: {
                                    ...prev[kind],
                                    effort: nextEffort === DEFAULT_EFFORT_VALUE ? '' : nextEffort,
                                  },
                                }));
                                setNotice(null);
                              }}
                              label={t('botConsolidation.effortLabel')}
                              disabled={isSaving}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Footer actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-4 py-2.5">
            <div className="min-w-0 flex-1">
              {notice && (
                <p
                  role={notice.kind === 'error' ? 'alert' : 'status'}
                  className={cn(
                    'truncate text-xs',
                    notice.kind === 'error'
                      ? 'text-destructive'
                      : 'text-emerald-700 dark:text-emerald-300',
                  )}
                >
                  {notice.text}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              {hasSavedCustomSettings && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isSaving}
                  onClick={() => void handleReset()}
                  className="h-8 gap-1.5 text-xs"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t('botConsolidation.resetButton')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                disabled={isSaving}
                onClick={() => void handleSave()}
                className="h-8 gap-1.5 text-xs"
              >
                {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {t('botConsolidation.saveButton')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <UnifiedModelPicker
        wrapperClassName="z-[10000]"
        open={pickerTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPickerTarget(null);
          }
        }}
        provider={activePickerProvider}
        model={activePickerModel}
        providerModelCatalog={modelCatalog}
        allowedProviders={BOT_COORDINATOR_PROVIDERS}
        providerAuthStatus={providerAuthStatus}
        loading={modelsLoading}
        onSelect={handleModelSelect}
        dialogTitle={
          pickerTarget && pickerTarget !== 'default'
            ? t(`botConsolidation.tasks.${pickerTarget}.title`)
            : t('botConsolidation.modelLabel')
        }
      />
    </section>
  );
}
