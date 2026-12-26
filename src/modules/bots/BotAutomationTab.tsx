import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BellOff,
  CalendarClock,
  ChevronDown,
  Loader2,
  MoonStar,
  Sparkles,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useProviderAuthStatus } from '@/modules/provider-auth';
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
import type {
  BotAutomationSettingsView,
  BotCoordinatorProvider,
  BotDreamModelMode,
  BotSummary,
  LLMProvider,
} from '@/shared/types';
import { Button, LLMProviderLogo, UnifiedModelPicker } from '@/shared/ui';
import { partitionEffortOptions } from '@/shared/ui/composerModelPickerUtils';
import { cn, findCatalogModelOption } from '@/shared/utils';

type BotAutomationTabProps = {
  bot: BotSummary;
  isReadOnly: boolean;
};

const COORDINATOR_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

/**
 * Rendered by `BotFormModal` for the "Automation & Memory" tab to configure per-Bot
 * scheduled dreaming (toggle, window, optional dedicated model), autonomous agenda checks
 * (toggle, quiet hours, daily limit), and inspect bound scheduled jobs.
 */
export function BotAutomationTab({ bot, isReadOnly }: BotAutomationTabProps) {
  const { t } = useTranslation('bots');
  const { t: tChat } = useTranslation('chat');

  // Persisted per-Bot automation view fetched from `GET /api/bots/:botId/automation`.
  const [serverView, setServerView] = useState<BotAutomationSettingsView | null>(null);
  // Tracks initial loading spinner for the automation tab.
  const [loading, setLoading] = useState(true);
  // Incrementing counter used to manually retry loading when the initial fetch fails.
  const [loadNonce, setLoadNonce] = useState(0);
  // Draft toggle for per-Bot scheduled memory dreaming.
  const [dreamEnabled, setDreamEnabled] = useState(false);
  // Draft start HH:MM for this Bot's dreaming window.
  const [dreamWindowStart, setDreamWindowStart] = useState('04:00');
  // Draft end HH:MM for this Bot's dreaming window.
  const [dreamWindowEnd, setDreamWindowEnd] = useState('06:00');
  // Draft model selection strategy for this Bot's dreaming runs.
  const [dreamModelMode, setDreamModelMode] = useState<BotDreamModelMode>('follow_consolidation');
  // Draft custom dreaming engine provider when `dreamModelMode === 'custom'`.
  const [dreamProvider, setDreamProvider] = useState<BotCoordinatorProvider>(bot.defaultProvider);
  // Draft custom dreaming model id when `dreamModelMode === 'custom'`.
  const [dreamModel, setDreamModel] = useState('');
  // Draft custom dreaming reasoning effort when `dreamModelMode === 'custom'`.
  const [dreamEffort, setDreamEffort] = useState('');
  // Controls visibility of `UnifiedModelPicker` for selecting a custom dreaming model.
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  // Draft toggle for autonomous workbench agenda checks.
  const [agendaEnabled, setAgendaEnabled] = useState(false);
  // Draft quiet-hours start HH:MM (suppresses autonomous check notifications).
  const [quietStart, setQuietStart] = useState('22:00');
  // Draft quiet-hours end HH:MM.
  const [quietEnd, setQuietEnd] = useState('08:00');
  // Draft daily check cap (`1–48`) stored as string for clean numeric input editing.
  const [maxDailyChecksDraft, setMaxDailyChecksDraft] = useState('12');

  // Disables save button while `PUT /api/bots/:botId/automation` is in flight.
  const [saving, setSaving] = useState(false);
  // Status/error notice shown beneath the save action.
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const isCustomDreamModel = dreamModelMode === 'custom';
  const { catalog: modelCatalog, loading: modelsLoading } = useProviderModelCatalog(
    BOT_COORDINATOR_PROVIDERS,
    isCustomDreamModel,
  );
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();

  useEffect(() => {
    if (isCustomDreamModel) {
      void refreshProviderAuthStatuses([...BOT_COORDINATOR_PROVIDERS]);
    }
  }, [isCustomDreamModel, refreshProviderAuthStatuses]);

  const applyView = useCallback((view: BotAutomationSettingsView) => {
    setServerView(view);
    setDreamEnabled(view.dreamEnabled);
    setDreamWindowStart(view.dreamWindowStart);
    setDreamWindowEnd(view.dreamWindowEnd);
    setDreamModelMode(view.dreamModelMode);
    setDreamProvider(view.dreamProvider ?? bot.defaultProvider);
    setDreamModel(view.dreamModel ?? '');
    setDreamEffort(view.dreamEffort ?? '');
    setAgendaEnabled(view.agendaEnabled);
    setQuietStart(view.quietStart);
    setQuietEnd(view.quietEnd);
    setMaxDailyChecksDraft(String(view.maxDailyChecks));
  }, [bot.defaultProvider]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.bots.getAutomationSettings(bot.botId);
        const data = await readApiPayload<{ settings: BotAutomationSettingsView }>(
          response,
          t('automation.loadError'),
        );
        if (!cancelled) {
          applyView(data.settings);
          setNotice(null);
        }
      } catch (error) {
        if (!cancelled) {
          setServerView(null);
          setNotice({
            kind: 'error',
            text: error instanceof Error ? error.message : t('automation.loadError'),
          });
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyView, bot.botId, loadNonce, t]);

  const providerCatalogEntry = modelCatalog[dreamProvider];
  const effectiveModelId = dreamModel.trim()
    || providerCatalogEntry?.DEFAULT
    || PROVIDER_FALLBACK_CATALOG[dreamProvider]?.defaultModel
    || '';

  const activeModelOption = useMemo(
    () => findCatalogModelOption(providerCatalogEntry?.OPTIONS ?? [], effectiveModelId),
    [effectiveModelId, providerCatalogEntry?.OPTIONS],
  );

  const displayModelLabel = activeModelOption?.label
    || effectiveModelId
    || t('automation.modelPlaceholder');

  const effortPartition = useMemo(
    () => partitionEffortOptions(activeModelOption?.effort?.values ?? [], dreamEffort || DEFAULT_EFFORT_VALUE),
    [activeModelOption?.effort?.values, dreamEffort],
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
    const resolved = COORDINATOR_SET.has(nextProvider)
      ? (nextProvider as BotCoordinatorProvider)
      : dreamProvider;
    setDreamProvider(resolved);
    setDreamModel(nextModel);

    const nextOption = findCatalogModelOption(modelCatalog[resolved]?.OPTIONS ?? [], nextModel);
    const nextEffortValues = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
    if (dreamEffort && !nextEffortValues.has(dreamEffort)) {
      setDreamEffort('');
    }
    setNotice(null);
  }, [dreamEffort, dreamProvider, modelCatalog]);

  const handleSave = async () => {
    if (isReadOnly || saving) {
      return;
    }
    if (!dreamWindowStart || !dreamWindowEnd || dreamWindowStart === dreamWindowEnd) {
      setNotice({ kind: 'error', text: t('automation.invalidDreamWindow') });
      return;
    }
    if (!quietStart || !quietEnd || quietStart === quietEnd) {
      setNotice({ kind: 'error', text: t('automation.invalidQuietWindow') });
      return;
    }
    const maxDailyChecks = Number(maxDailyChecksDraft);
    if (!Number.isInteger(maxDailyChecks) || maxDailyChecks < 1 || maxDailyChecks > 48) {
      setNotice({ kind: 'error', text: t('automation.invalidMaxDailyChecks') });
      return;
    }

    setSaving(true);
    setNotice(null);
    try {
      const response = await api.bots.updateAutomationSettings(bot.botId, {
        agendaEnabled,
        quietStart,
        quietEnd,
        maxDailyChecks,
        dreamEnabled,
        dreamWindowStart,
        dreamWindowEnd,
        dreamModelMode,
        dreamProvider: isCustomDreamModel ? dreamProvider : null,
        dreamModel: isCustomDreamModel ? (dreamModel.trim() || null) : null,
        dreamEffort: isCustomDreamModel ? (dreamEffort.trim() || null) : null,
      });
      const data = await readApiPayload<{ settings: BotAutomationSettingsView }>(
        response,
        t('automation.saveError'),
      );
      applyView(data.settings);
      setNotice({ kind: 'success', text: t('automation.saveSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('automation.saveError'),
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 px-5 py-8 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t('automation.loading')}</span>
      </div>
    );
  }

  if (!serverView) {
    return (
      <div className="space-y-3 px-5 py-6 text-xs">
        <p role="alert" className="text-destructive">
          {notice?.text || t('automation.loadError')}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setLoading(true);
            setNotice(null);
            setLoadNonce((prev) => prev + 1);
          }}
        >
          {t('automation.retryButton')}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-5 px-5 py-4 text-xs">
      {isReadOnly && (
        <div className="flex items-start gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span>{t('automation.archivedReadOnlyNotice')}</span>
        </div>
      )}

      {serverView.schedulerEnabled === false && (
        <div className="flex items-start gap-1.5 rounded-md border border-amber-300/60 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span>{t('automation.schedulerDisabledWarning')}</span>
        </div>
      )}

      {/* 1. Per-Bot Dreaming section */}
      <section className="space-y-3 rounded-xl border border-border/80 bg-card/70 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <MoonStar className="h-4 w-4 text-indigo-500 dark:text-indigo-400" />
              <span>{t('automation.dreamSectionTitle')}</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t('automation.dreamSectionDescription')}
            </p>
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap">
            <input
              type="checkbox"
              role="switch"
              aria-label={t('automation.dreamEnableLabel')}
              checked={dreamEnabled}
              disabled={isReadOnly || saving}
              onChange={(event) => {
                setDreamEnabled(event.target.checked);
                setNotice(null);
              }}
              className="h-4 w-4 accent-primary"
            />
            <span className="text-xs font-medium text-foreground">
              {dreamEnabled ? t('automation.enabledLabel') : t('automation.disabledLabel')}
            </span>
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="bot-auto-dream-start" className="block font-medium text-foreground">
              {t('automation.dreamWindowStartLabel')}
            </label>
            <input
              id="bot-auto-dream-start"
              type="time"
              value={dreamWindowStart}
              disabled={isReadOnly || saving}
              onChange={(event) => {
                setDreamWindowStart(event.target.value);
                setNotice(null);
              }}
              className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="bot-auto-dream-end" className="block font-medium text-foreground">
              {t('automation.dreamWindowEndLabel')}
            </label>
            <input
              id="bot-auto-dream-end"
              type="time"
              value={dreamWindowEnd}
              disabled={isReadOnly || saving}
              onChange={(event) => {
                setDreamWindowEnd(event.target.value);
                setNotice(null);
              }}
              className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
            />
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">{t('automation.dreamWindowHint')}</p>

        {/* Per-Bot Dream Model selector */}
        <div className="space-y-2 border-t border-border/60 pt-3">
          <span className="block font-medium text-foreground">
            {t('automation.dreamModelModeLabel')}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { value: 'follow_consolidation', label: t('automation.dreamModelFollowGlobal') },
                { value: 'bot_default', label: t('automation.dreamModelFollowBot') },
                { value: 'custom', label: t('automation.dreamModelCustom') },
              ] as const
            ).map((option) => {
              const selected = dreamModelMode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  disabled={isReadOnly || saving}
                  aria-pressed={selected}
                  onClick={() => {
                    setDreamModelMode(option.value);
                    setNotice(null);
                  }}
                  className={cn(
                    'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-60',
                    selected
                      ? 'border-primary/50 bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground',
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          {isCustomDreamModel && (
            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                disabled={isReadOnly || saving}
                onClick={() => setModelPickerOpen(true)}
                aria-label={t('automation.dreamCustomModelPickerLabel')}
                className="flex w-full items-center gap-2.5 rounded-lg border border-input bg-background px-3 py-2 text-left transition-colors hover:border-border hover:bg-accent/40 disabled:opacity-60"
              >
                <LLMProviderLogo provider={dreamProvider} className="h-4 w-4 flex-shrink-0" />
                <div className="min-w-0 flex-1 truncate text-sm">
                  <span className="font-medium text-foreground">{getProviderDisplayName(dreamProvider)}</span>
                  <span className="mx-1.5 text-muted-foreground">·</span>
                  <span className="text-foreground">{displayModelLabel}</span>
                </div>
                <ChevronDown className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
              </button>

              {effortChoices.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground">
                    {t('automation.dreamEffortLabel')}
                  </span>
                  {effortChoices.map((option) => {
                    const activeValue = dreamEffort || DEFAULT_EFFORT_VALUE;
                    const isSelected = activeValue === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        disabled={isReadOnly || saving}
                        aria-pressed={isSelected}
                        onClick={() => {
                          setDreamEffort(option.value === DEFAULT_EFFORT_VALUE ? '' : option.value);
                          setNotice(null);
                        }}
                        className={cn(
                          'rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-60',
                          isSelected
                            ? 'border-primary/40 bg-primary/10 text-primary'
                            : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {formatEffortLabel(option.value)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 2. Autonomous Workbench Checks section */}
      <section className="space-y-3 rounded-xl border border-border/80 bg-card/70 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <Sparkles className="h-4 w-4 text-primary" />
              <span>{t('automation.agendaSectionTitle')}</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t('automation.agendaSectionDescription')}
            </p>
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap">
            <input
              type="checkbox"
              role="switch"
              aria-label={t('automation.agendaEnableLabel')}
              checked={agendaEnabled}
              disabled={isReadOnly || saving || (!agendaEnabled && serverView?.schedulerEnabled === false)}
              onChange={(event) => {
                setAgendaEnabled(event.target.checked);
                setNotice(null);
              }}
              className="h-4 w-4 accent-primary"
            />
            <span className="text-xs font-medium text-foreground">
              {agendaEnabled ? t('automation.enabledLabel') : t('automation.disabledLabel')}
            </span>
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor="bot-auto-quiet-start" className="flex items-center gap-1 font-medium text-foreground">
              <BellOff className="h-3 w-3 text-muted-foreground" />
              <span>{t('automation.quietStartLabel')}</span>
            </label>
            <input
              id="bot-auto-quiet-start"
              type="time"
              value={quietStart}
              disabled={isReadOnly || saving}
              onChange={(event) => {
                setQuietStart(event.target.value);
                setNotice(null);
              }}
              className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="bot-auto-quiet-end" className="block font-medium text-foreground">
              {t('automation.quietEndLabel')}
            </label>
            <input
              id="bot-auto-quiet-end"
              type="time"
              value={quietEnd}
              disabled={isReadOnly || saving}
              onChange={(event) => {
                setQuietEnd(event.target.value);
                setNotice(null);
              }}
              className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="bot-auto-max-checks" className="block font-medium text-foreground">
              {t('automation.maxDailyChecksLabel')}
            </label>
            <input
              id="bot-auto-max-checks"
              type="number"
              min={1}
              max={48}
              value={maxDailyChecksDraft}
              disabled={isReadOnly || saving}
              onChange={(event) => {
                setMaxDailyChecksDraft(event.target.value);
                setNotice(null);
              }}
              className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>{t('automation.quietHint')}</span>
          {serverView && (
            <span className="rounded-full bg-muted px-2 py-0.5 tabular-nums text-foreground">
              {t('automation.dailyUsageBadge', {
                used: serverView.dailyRuns,
                limit: serverView.maxDailyChecks,
              })}
            </span>
          )}
        </div>
      </section>

      {/* 3. Bound Scheduled Jobs read-only overview */}
      <section className="space-y-2 rounded-xl border border-border/70 bg-muted/15 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <CalendarClock className="h-3.5 w-3.5 text-muted-foreground" />
            <span>{t('automation.boundJobsTitle')}</span>
          </div>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {serverView?.boundJobs.length ?? 0}
          </span>
        </div>
        {serverView && serverView.boundJobs.length > 0 ? (
          <ul className="space-y-1.5">
            {serverView.boundJobs.map((job) => (
              <li
                key={job.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 text-[11px]"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{job.name}</span>
                  <span className="ml-2 font-mono text-[10px] text-muted-foreground">
                    {job.cronExpression}
                  </span>
                </div>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10px] font-medium',
                    job.enabled
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-muted text-muted-foreground',
                  )}
                >
                  {job.enabled ? t('automation.enabledLabel') : t('automation.disabledLabel')}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[11px] text-muted-foreground">{t('automation.noBoundJobs')}</p>
        )}
      </section>

      {notice && (
        <p
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={cn(
            'text-xs',
            notice.kind === 'error'
              ? 'text-destructive'
              : 'text-emerald-700 dark:text-emerald-300',
          )}
        >
          {notice.text}
        </p>
      )}

      {!isReadOnly && (
        <div className="flex justify-end border-t border-border pt-3">
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={() => void handleSave()}
            className="gap-1.5"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('automation.saveButton')}
          </Button>
        </div>
      )}

      <UnifiedModelPicker
        wrapperClassName="z-[10000]"
        open={modelPickerOpen}
        onOpenChange={setModelPickerOpen}
        provider={dreamProvider}
        model={effectiveModelId}
        providerModelCatalog={modelCatalog}
        allowedProviders={BOT_COORDINATOR_PROVIDERS}
        providerAuthStatus={providerAuthStatus}
        loading={modelsLoading}
        onSelect={handleModelSelect}
        dialogTitle={t('automation.dreamCustomModelPickerLabel')}
      />
    </div>
  );
}
