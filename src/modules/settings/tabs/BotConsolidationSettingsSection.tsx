import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Cpu, Loader2, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useProviderAuthStatus } from '@/modules/provider-auth';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api, readApiPayload } from '@/shared/api';
import {
  BOT_COORDINATOR_PROVIDERS,
  DEFAULT_EFFORT_VALUE,
  DEPTH_TIER_DEFAULTS,
  EFFORT_MODE_TITLES,
} from '@/shared/constants';
import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { PROVIDER_FALLBACK_CATALOG } from '@/shared/providerCatalogFallback';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { readSelectedProvider } from '@/shared/selectedProvider';
import type {
  BotConsolidationSettingsView,
  BotCoordinatorProvider,
  LLMProvider,
} from '@/shared/types';
import { Button, HelpTip, LLMProviderLogo, UnifiedModelPicker } from '@/shared/ui';
import { partitionEffortOptions } from '@/shared/ui/composerModelPickerUtils';
import { cn, findCatalogModelOption } from '@/shared/utils';

const COORDINATOR_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

function resolveFallbackCoordinatorProvider(): BotCoordinatorProvider {
  const preferred = readSelectedProvider();
  return COORDINATOR_SET.has(preferred) ? (preferred as BotCoordinatorProvider) : 'codex';
}

/** Rendered by `BotMemorySettingsTab` to configure the global Bot background consolidation engine. */
export function BotConsolidationSettingsSection() {
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');

  // Persisted server view from `/api/bots/settings/consolidation` to show active mode and reset state.
  const [serverSettings, setServerSettings] = useState<BotConsolidationSettingsView | null>(null);
  // Tracks initial fetch spinner while loading saved consolidation engine settings.
  const [isLoading, setIsLoading] = useState(true);
  // Draft toggle selecting fixed global consolidation engine (`custom`) vs per-Bot default (`bot_default`).
  const [useCustomEngine, setUseCustomEngine] = useState(false);
  // Draft coordinator provider selected via `UnifiedModelPicker`.
  const [provider, setProvider] = useState<BotCoordinatorProvider>(resolveFallbackCoordinatorProvider);
  // Draft model identifier selected via `UnifiedModelPicker` (empty means provider default).
  const [model, setModel] = useState('');
  // Draft reasoning effort tier (empty means model/auto default).
  const [effort, setEffort] = useState('');
  // Controls visibility of the shared `UnifiedModelPicker` dialog.
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // Disables save and reset actions while a PUT or DELETE request is in flight.
  const [isSaving, setIsSaving] = useState(false);
  // Feedback banner shown after load, save, or reset operations.
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const { catalog: modelCatalog, loading: modelsLoading } = useProviderModelCatalog(
    BOT_COORDINATOR_PROVIDERS,
    useCustomEngine,
  );
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();

  useEffect(() => {
    if (useCustomEngine) {
      void refreshProviderAuthStatuses([...BOT_COORDINATOR_PROVIDERS]);
    }
  }, [refreshProviderAuthStatuses, useCustomEngine]);

  const applyServerView = useCallback((view: BotConsolidationSettingsView) => {
    setServerSettings(view);
    const isCustom = view.mode === 'custom' && view.provider !== null;
    setUseCustomEngine(isCustom);
    if (isCustom && view.provider) {
      setProvider(view.provider);
      setModel(view.model ?? '');
      setEffort(view.effort ?? '');
    } else {
      setModel('');
      setEffort('');
    }
  }, []);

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

  const providerCatalogEntry = modelCatalog[provider];
  const effectiveModelId = model.trim()
    || providerCatalogEntry?.DEFAULT
    || PROVIDER_FALLBACK_CATALOG[provider]?.defaultModel
    || '';

  const activeModelOption = useMemo(
    () => findCatalogModelOption(providerCatalogEntry?.OPTIONS ?? [], effectiveModelId),
    [effectiveModelId, providerCatalogEntry?.OPTIONS],
  );

  const displayModelLabel = activeModelOption?.label
    || effectiveModelId
    || t('botConsolidation.modelPlaceholder');

  const effortPartition = useMemo(
    () => partitionEffortOptions(activeModelOption?.effort?.values ?? [], effort || DEFAULT_EFFORT_VALUE),
    [activeModelOption?.effort?.values, effort],
  );

  const effortChoices = useMemo(
    () => [...effortPartition.depthOptions, ...effortPartition.modeOptions],
    [effortPartition.depthOptions, effortPartition.modeOptions],
  );

  const formatEffortLabel = useCallback((value: string): string => {
    if (value === DEFAULT_EFFORT_VALUE) {
      return tChat('composer.effortDefault', { defaultValue: DEPTH_TIER_DEFAULTS.default });
    }
    const depthDefault = DEPTH_TIER_DEFAULTS[value];
    if (depthDefault) {
      return tChat(`composer.effortTier.${value}`, { defaultValue: depthDefault });
    }
    const modeDefault = EFFORT_MODE_TITLES[value];
    if (modeDefault) {
      return tChat(`composer.effortMode.${value}`, { defaultValue: modeDefault });
    }
    return value;
  }, [tChat]);

  const handleModelSelect = useCallback((nextProvider: LLMProvider, nextModel: string) => {
    const coordinatorProvider = COORDINATOR_SET.has(nextProvider)
      ? (nextProvider as BotCoordinatorProvider)
      : provider;
    setProvider(coordinatorProvider);
    setModel(nextModel);

    // Clear effort when the newly selected model does not support the previous value.
    const nextOption = findCatalogModelOption(modelCatalog[coordinatorProvider]?.OPTIONS ?? [], nextModel);
    const nextEffortValues = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
    if (effort && !nextEffortValues.has(effort)) {
      setEffort('');
    }
    setNotice(null);
  }, [effort, modelCatalog, provider]);

  const handleSave = async () => {
    setIsSaving(true);
    setNotice(null);
    try {
      const payload = useCustomEngine
        ? {
            mode: 'custom' as const,
            provider,
            model: model.trim() || null,
            effort: effort.trim() || null,
          }
        : {
            mode: 'bot_default' as const,
            provider: null,
            model: null,
            effort: null,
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

  const statusLabel = serverSettings?.mode === 'custom' && serverSettings.provider
    ? `${t('botConsolidation.statusCustom')} · ${getProviderDisplayName(serverSettings.provider)}`
    : t('botConsolidation.statusBotDefault');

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
                  onClick={() => setModelPickerOpen(true)}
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
                      <span className="truncate font-medium text-foreground">{displayModelLabel}</span>
                    </div>
                  </div>
                  <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                </button>
              </div>

              {effortChoices.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('botConsolidation.effortLabel')}
                    </span>
                    <HelpTip content={t('botConsolidation.effortAutoHint')} />
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {effortChoices.map((option) => {
                      const activeValue = effort || DEFAULT_EFFORT_VALUE;
                      const isSelected = activeValue === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          disabled={isSaving}
                          aria-pressed={isSelected}
                          onClick={() => {
                            setEffort(option.value === DEFAULT_EFFORT_VALUE ? '' : option.value);
                            setNotice(null);
                          }}
                          className={cn(
                            'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-60',
                            isSelected
                              ? 'border-primary/45 bg-primary/12 text-primary'
                              : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {formatEffortLabel(option.value)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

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
              {serverSettings?.mode === 'custom' && (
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
        open={modelPickerOpen}
        onOpenChange={setModelPickerOpen}
        provider={provider}
        model={model}
        providerModelCatalog={modelCatalog}
        allowedProviders={BOT_COORDINATOR_PROVIDERS}
        providerAuthStatus={providerAuthStatus}
        loading={modelsLoading}
        onSelect={handleModelSelect}
        dialogTitle={t('botConsolidation.modelLabel')}
      />
    </section>
  );
}
