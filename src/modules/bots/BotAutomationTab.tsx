import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BellOff, CalendarClock, ChevronDown, Clock, Loader2, MoonStar, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { BotSettingsSwitch } from '@/modules/bots/BotSettingsPrimitives';
import { useProviderAuthStatus } from '@/modules/provider-auth';
import { api, readApiPayload } from '@/shared/api';
import { BOT_COORDINATOR_PROVIDERS, DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import type {
  BotAgendaModelMode,
  BotAutomationSettingsView,
  BotCoordinatorProvider,
  BotDreamModelMode,
  BotResolvedBackgroundEngine,
  BotSummary,
  LLMProvider,
} from '@/shared/types';
import { Button, HelpTip, LLMProviderLogo, ReasoningEffortControl, UnifiedModelPicker } from '@/shared/ui';
import { cn, coordinatorModelDisplay, selectCoordinatorModel } from '@/shared/utils';

type BotAutomationTabProps = {
  bot: BotSummary;
  isReadOnly: boolean;
};

/**
 * Rendered by `BotFormModal` for the "Automation & Memory" tab to configure per-Bot
 * scheduled dreaming (toggle, window, optional dedicated model), autonomous agenda checks
 * (toggle, quiet hours, daily limit), and inspect bound scheduled jobs.
 */
export function BotAutomationTab({ bot, isReadOnly }: BotAutomationTabProps) {
  const { t } = useTranslation('bots');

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
  // Draft model selection strategy for this Bot's autonomous workbench checks.
  const [agendaModelMode, setAgendaModelMode] = useState<BotAgendaModelMode>('follow_global');
  // Draft custom agenda check engine provider when `agendaModelMode === 'custom'`.
  const [agendaProvider, setAgendaProvider] = useState<BotCoordinatorProvider>(bot.defaultProvider);
  // Draft custom agenda check model id when `agendaModelMode === 'custom'`.
  const [agendaModel, setAgendaModel] = useState('');
  // Draft custom agenda check reasoning effort when `agendaModelMode === 'custom'`.
  const [agendaEffort, setAgendaEffort] = useState('');
  // Identifies whether `UnifiedModelPicker` is selecting a dreaming or agenda-check custom model.
  const [pickerTarget, setPickerTarget] = useState<'dream' | 'agenda' | null>(null);

  // Draft toggle for autonomous workbench agenda checks.
  const [agendaEnabled, setAgendaEnabled] = useState(false);
  // Draft toggle allowing read-only checks to dispatch main Bot sessions under default permissions.
  const [actionEnabled, setActionEnabled] = useState(true);
  // Draft daily cap (`1–24`) on auto-dispatched main Bot sessions stored as string for numeric editing.
  const [maxDailyActionsDraft, setMaxDailyActionsDraft] = useState('6');
  // Draft master toggle for workbench agenda notifications (Web/Desktop + IM).
  const [notifyEnabled, setNotifyEnabled] = useState(true);
  // Draft toggle for forwarding agenda notifications to verified Slack / WeChat DMs.
  const [notifyIm, setNotifyIm] = useState(true);
  // Draft interval in hours (`1–72`) between waiting-user check/reminder cycles.
  const [waitingRemindIntervalHoursDraft, setWaitingRemindIntervalHoursDraft] = useState('8');
  // Draft maximum number of waiting-user reminders (`0–5`) before switching to silent checks.
  const [waitingMaxRemindersDraft, setWaitingMaxRemindersDraft] = useState('2');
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
  const isCustomAgendaModel = agendaModelMode === 'custom';
  const needsModelCatalog = isCustomDreamModel || isCustomAgendaModel;
  const { catalog: modelCatalog, loading: modelsLoading } = useProviderModelCatalog(
    BOT_COORDINATOR_PROVIDERS,
    needsModelCatalog,
  );
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();

  useEffect(() => {
    if (needsModelCatalog) {
      void refreshProviderAuthStatuses([...BOT_COORDINATOR_PROVIDERS]);
    }
  }, [needsModelCatalog, refreshProviderAuthStatuses]);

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
    setActionEnabled(view.actionEnabled);
    setMaxDailyActionsDraft(String(view.maxDailyActions));
    setNotifyEnabled(view.notifyEnabled);
    setNotifyIm(view.notifyIm);
    setWaitingRemindIntervalHoursDraft(String(view.waitingRemindIntervalHours));
    setWaitingMaxRemindersDraft(String(view.waitingMaxReminders));
    setQuietStart(view.quietStart);
    setQuietEnd(view.quietEnd);
    setMaxDailyChecksDraft(String(view.maxDailyChecks));
    setAgendaModelMode(view.agendaModelMode);
    setAgendaProvider(view.agendaProvider ?? bot.defaultProvider);
    setAgendaModel(view.agendaModel ?? '');
    setAgendaEffort(view.agendaEffort ?? '');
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

  const resolveModelDisplay = useCallback(
    (provider: BotCoordinatorProvider, model: string) =>
      coordinatorModelDisplay(modelCatalog, provider, model, () => t('automation.modelPlaceholder')),
    [modelCatalog, t],
  );

  const dreamModelDisplay = useMemo(
    () => resolveModelDisplay(dreamProvider, dreamModel),
    [dreamModel, dreamProvider, resolveModelDisplay],
  );

  const agendaModelDisplay = useMemo(
    () => resolveModelDisplay(agendaProvider, agendaModel),
    [agendaModel, agendaProvider, resolveModelDisplay],
  );

  const formatResolvedEngine = useCallback(
    (resolved: BotResolvedBackgroundEngine | undefined) => {
      if (!resolved) {
        return null;
      }
      const parts = [getProviderDisplayName(resolved.provider)];
      if (resolved.model) {
        parts.push(resolved.model);
      }
      if (resolved.effort) {
        parts.push(resolved.effort);
      }
      return parts.join(' · ');
    },
    [],
  );

  const handleModelSelect = useCallback((nextProvider: LLMProvider, nextModel: string) => {
    const agenda = pickerTarget === 'agenda';
    const previousEffort = agenda ? agendaEffort : dreamEffort;
    const next = selectCoordinatorModel(modelCatalog, nextProvider, nextModel,
      agenda ? agendaProvider : dreamProvider, previousEffort);
    (agenda ? setAgendaProvider : setDreamProvider)(next.provider);
    (agenda ? setAgendaModel : setDreamModel)(next.model);
    if (next.effort !== previousEffort) (agenda ? setAgendaEffort : setDreamEffort)(next.effort);
    setNotice(null);
  }, [agendaEffort, agendaProvider, dreamEffort, dreamProvider, modelCatalog, pickerTarget]);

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
    const parseStrictInt = (raw: string) => (raw.trim() === '' ? Number.NaN : Number(raw));
    const maxDailyChecks = parseStrictInt(maxDailyChecksDraft);
    if (!Number.isInteger(maxDailyChecks) || maxDailyChecks < 1 || maxDailyChecks > 48) {
      setNotice({ kind: 'error', text: t('automation.invalidMaxDailyChecks') });
      return;
    }
    const maxDailyActions = parseStrictInt(maxDailyActionsDraft);
    if (!Number.isInteger(maxDailyActions) || maxDailyActions < 1 || maxDailyActions > 24) {
      setNotice({ kind: 'error', text: t('automation.invalidMaxDailyActions') });
      return;
    }
    const waitingRemindIntervalHours = parseStrictInt(waitingRemindIntervalHoursDraft);
    if (!Number.isInteger(waitingRemindIntervalHours) || waitingRemindIntervalHours < 1 || waitingRemindIntervalHours > 72) {
      setNotice({ kind: 'error', text: t('automation.invalidWaitingRemindInterval') });
      return;
    }
    const waitingMaxReminders = parseStrictInt(waitingMaxRemindersDraft);
    if (!Number.isInteger(waitingMaxReminders) || waitingMaxReminders < 0 || waitingMaxReminders > 5) {
      setNotice({ kind: 'error', text: t('automation.invalidWaitingMaxReminders') });
      return;
    }

    setSaving(true);
    setNotice(null);
    try {
      const response = await api.bots.updateAutomationSettings(bot.botId, {
        agendaEnabled,
        actionEnabled,
        maxDailyActions,
        notifyEnabled,
        notifyIm,
        waitingRemindIntervalHours,
        waitingMaxReminders,
        quietStart,
        quietEnd,
        maxDailyChecks,
        agendaModelMode,
        agendaProvider: isCustomAgendaModel ? agendaProvider : null,
        agendaModel: isCustomAgendaModel ? (agendaModel.trim() || null) : null,
        agendaEffort: isCustomAgendaModel ? (agendaEffort.trim() || null) : null,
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
      <div className="flex flex-1 items-center justify-center gap-2 px-5 py-12 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t('automation.loading')}</span>
      </div>
    );
  }

  if (!serverView) {
    return (
      <div className="flex flex-1 flex-col items-start gap-3 px-5 py-6 text-xs">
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

  function renderTimeInput(id: string, label: string, value: string, onChange: (value: string) => void) {
    return (
      <div
        className={cn(
          'flex h-8 items-center rounded-lg border border-border bg-background px-2 transition-colors focus-within:border-primary',
          (isReadOnly || saving) && 'opacity-60',
        )}
      >
        <input
          id={id}
          aria-label={label}
          type="time"
          value={value}
          disabled={isReadOnly || saving}
          onChange={(event) => {
            onChange(event.target.value);
            setNotice(null);
          }}
          className="w-[74px] appearance-none border-0 bg-transparent p-0 text-center text-xs font-medium tabular-nums leading-none text-foreground outline-none [&::-webkit-date-and-time-value]:m-0 [&::-webkit-date-and-time-value]:text-center"
        />
      </div>
    );
  }

  // Both schedules present the same engine controls, but their persisted follow
  // modes, help text and restrictions are intentionally different.
  function renderSchedule(kind: 'dream' | 'agenda') {
    if (!serverView) return null;
    const isDream = kind === 'dream';
    const [Icon, TimeIcon] = isDream ? [MoonStar, Clock] : [Sparkles, BellOff];
    const enabled = isDream ? dreamEnabled : agendaEnabled;
    const timeId = isDream ? 'dream' : 'quiet';
    const [start, end] = isDream ? [dreamWindowStart, dreamWindowEnd] : [quietStart, quietEnd];
    const [onStart, onEnd] = isDream ? [setDreamWindowStart, setDreamWindowEnd] : [setQuietStart, setQuietEnd];
    const modelMode = isDream ? dreamModelMode : agendaModelMode;
    const savedMode = isDream ? serverView.dreamModelMode : serverView.agendaModelMode;
    const resolved = formatResolvedEngine(isDream ? serverView.resolvedDreamEngine : serverView.resolvedAgendaEngine);
    const isCustom = modelMode === 'custom';
    const provider = isDream ? dreamProvider : agendaProvider;
    const display = isDream ? dreamModelDisplay : agendaModelDisplay;
    const effort = isDream ? dreamEffort : agendaEffort;
    return (
      <section
        className={cn(
          'min-w-0 rounded-xl border p-3.5 transition-colors duration-200 sm:p-4',
          enabled
            ? (isDream ? 'border-indigo-500/35 bg-indigo-500/[0.03] dark:border-indigo-400/30 dark:bg-indigo-500/[0.06]' : 'border-primary/35 bg-primary/[0.03] dark:border-primary/30 dark:bg-primary/[0.06]')
            : 'border-border/65 bg-muted/15',
        )}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors',
                enabled
                  ? (isDream ? 'border-indigo-500/30 bg-indigo-500/12 text-indigo-600 dark:text-indigo-400' : 'border-primary/30 bg-primary/12 text-primary')
                  : 'border-border/60 bg-background/70 text-muted-foreground',
              )}
            >
              <Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-foreground">
                  {isDream ? t('automation.dreamSectionTitle') : t('automation.agendaSectionTitle')}
                </span>
                <HelpTip content={isDream ? t('automation.dreamSectionDescription') : t('automation.agendaSectionDescription')} />
              </div>
              <p className="truncate text-[11px] text-muted-foreground">
                {isDream ? t('automation.dreamShortDesc') : t('automation.agendaShortDesc')}
              </p>
            </div>
          </div>
          <BotSettingsSwitch
            ariaLabel={isDream ? t('automation.dreamEnableLabel') : t('automation.agendaEnableLabel')}
            checked={enabled}
            disabled={isReadOnly || saving || (!isDream && !enabled && serverView.schedulerEnabled === false)}
            onChange={(next) => {
              (isDream ? setDreamEnabled : setAgendaEnabled)(next);
              setNotice(null);
            }}
          />
        </div>

        {enabled && (
          <div className="mt-3.5 space-y-3 border-t border-border/55 pt-3.5">
            {/* Compact single-row time window */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <TimeIcon className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{isDream ? t('automation.dreamWindowLabel') : t('automation.quietWindowLabel')}</span>
                <HelpTip content={isDream ? t('automation.dreamWindowHint') : t('automation.quietHint')} />
              </div>
              <div className="flex items-center gap-1.5">
                {renderTimeInput(`bot-auto-${timeId}-start`, isDream ? t('automation.dreamWindowStartLabel') : t('automation.quietStartLabel'), start, onStart)}
                <span aria-hidden="true" className="text-xs text-muted-foreground">–</span>
                {renderTimeInput(`bot-auto-${timeId}-end`, isDream ? t('automation.dreamWindowEndLabel') : t('automation.quietEndLabel'), end, onEnd)}
              </div>
            </div>

            {!isDream && (
              <>
                <div className="flex items-center justify-between gap-3 border-t border-border/50 pt-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <label
                      htmlFor="bot-auto-max-checks"
                      className="truncate text-xs font-medium text-foreground"
                    >
                      {t('automation.maxDailyChecksLabel')}
                    </label>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                      {t('automation.dailyUsageBadge', {
                        used: serverView.dailyRuns,
                        limit: serverView.maxDailyChecks,
                      })}
                    </span>
                  </div>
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
                    className="box-border h-8 w-16 shrink-0 rounded-lg border border-border bg-background px-2 text-center text-xs font-medium tabular-nums text-foreground outline-none [appearance:textfield] focus:border-primary disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  />
                </div>

                {/* Auto-dispatch main Bot action session */}
                <div className="space-y-2.5 border-t border-border/50 pt-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                      <span className="truncate">{t('automation.actionEnableLabel')}</span>
                      <HelpTip content={t('automation.actionEnableHint')} />
                    </div>
                    <BotSettingsSwitch
                      ariaLabel={t('automation.actionEnableLabel')}
                      checked={actionEnabled}
                      disabled={isReadOnly || saving}
                      onChange={(next) => {
                        setActionEnabled(next);
                        setNotice(null);
                      }}
                    />
                  </div>
                  {actionEnabled && (
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <label
                          htmlFor="bot-auto-max-actions"
                          className="truncate text-xs text-muted-foreground"
                        >
                          {t('automation.maxDailyActionsLabel')}
                        </label>
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                          {t('automation.dailyActionUsageBadge', {
                            used: serverView.dailyActionRuns,
                            limit: serverView.maxDailyActions,
                          })}
                        </span>
                      </div>
                      <input
                        id="bot-auto-max-actions"
                        type="number"
                        min={1}
                        max={24}
                        value={maxDailyActionsDraft}
                        disabled={isReadOnly || saving}
                        onChange={(event) => {
                          setMaxDailyActionsDraft(event.target.value);
                          setNotice(null);
                        }}
                        className="box-border h-8 w-16 shrink-0 rounded-lg border border-border bg-background px-2 text-center text-xs font-medium tabular-nums text-foreground outline-none [appearance:textfield] focus:border-primary disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                      />
                    </div>
                  )}
                </div>

                {/* Agenda notification & waiting reminder cadence */}
                <div className="space-y-2.5 border-t border-border/50 pt-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                      <span className="truncate">{t('automation.notifyEnableLabel')}</span>
                      <HelpTip content={t('automation.notifyEnableHint')} />
                    </div>
                    <BotSettingsSwitch
                      ariaLabel={t('automation.notifyEnableLabel')}
                      checked={notifyEnabled}
                      disabled={isReadOnly || saving}
                      onChange={(next) => {
                        setNotifyEnabled(next);
                        setNotice(null);
                      }}
                    />
                  </div>
                  {notifyEnabled && (
                    <>
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="truncate">{t('automation.notifyImLabel')}</span>
                          <HelpTip content={t('automation.notifyImHint')} />
                        </div>
                        <BotSettingsSwitch
                          ariaLabel={t('automation.notifyImLabel')}
                          checked={notifyIm}
                          disabled={isReadOnly || saving}
                          onChange={(next) => {
                            setNotifyIm(next);
                            setNotice(null);
                          }}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <label
                          htmlFor="bot-auto-waiting-interval"
                          className="truncate text-xs text-muted-foreground"
                        >
                          {t('automation.waitingRemindIntervalLabel')}
                        </label>
                        <input
                          id="bot-auto-waiting-interval"
                          type="number"
                          min={1}
                          max={72}
                          value={waitingRemindIntervalHoursDraft}
                          disabled={isReadOnly || saving}
                          onChange={(event) => {
                            setWaitingRemindIntervalHoursDraft(event.target.value);
                            setNotice(null);
                          }}
                          className="box-border h-8 w-16 shrink-0 rounded-lg border border-border bg-background px-2 text-center text-xs font-medium tabular-nums text-foreground outline-none [appearance:textfield] focus:border-primary disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                          <label
                            htmlFor="bot-auto-waiting-max-reminders"
                            className="truncate"
                          >
                            {t('automation.waitingMaxRemindersLabel')}
                          </label>
                          <HelpTip content={t('automation.waitingMaxRemindersHint')} />
                        </div>
                        <input
                          id="bot-auto-waiting-max-reminders"
                          type="number"
                          min={0}
                          max={5}
                          value={waitingMaxRemindersDraft}
                          disabled={isReadOnly || saving}
                          onChange={(event) => {
                            setWaitingMaxRemindersDraft(event.target.value);
                            setNotice(null);
                          }}
                          className="box-border h-8 w-16 shrink-0 rounded-lg border border-border bg-background px-2 text-center text-xs font-medium tabular-nums text-foreground outline-none [appearance:textfield] focus:border-primary disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                        />
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
            <div className="space-y-2 border-t border-border/50 pt-3">
              <span className="block text-[11px] font-medium text-muted-foreground">
                {isDream ? t('automation.dreamModelModeLabel') : t('automation.agendaModelModeLabel')}
              </span>
              <div className="grid grid-cols-3 gap-1 rounded-lg border border-border/75 bg-muted/40 p-1">
                {(
                  [
                    { value: 'global', label: t('automation.dreamModelFollowGlobal') },
                    { value: 'bot_default', label: t('automation.dreamModelFollowBot') },
                    { value: 'custom', label: t('automation.dreamModelCustom') },
                  ] as const
                ).map((option) => {
                  const selected = option.value === 'global' ? modelMode === (isDream ? 'follow_consolidation' : 'follow_global') : modelMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      disabled={isReadOnly || saving}
                      aria-pressed={selected}
                      title={option.label}
                      onClick={() => {
                        if (isDream) setDreamModelMode(option.value === 'global' ? 'follow_consolidation' : option.value);
                        else setAgendaModelMode(option.value === 'global' ? 'follow_global' : option.value);
                        setNotice(null);
                      }}
                      className={cn(
                        'min-w-0 truncate rounded-md px-1.5 py-1.5 text-center text-[11px] font-medium transition-colors disabled:opacity-60 sm:px-2 sm:text-xs',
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

              {!isCustom && modelMode === savedMode && resolved && (
                <p className="truncate text-[11px] text-muted-foreground">
                  {t('automation.effectiveModelHint', {
                    engine: resolved,
                  })}
                </p>
              )}

              {isCustom && (
                <div className="space-y-2 pt-1">
                  <button
                    type="button"
                    disabled={isReadOnly || saving}
                    onClick={() => setPickerTarget(kind)}
                    aria-label={isDream ? t('automation.dreamCustomModelPickerLabel') : t('automation.agendaCustomModelPickerLabel')}
                    className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-input bg-background px-2.5 py-1.5 text-left transition-colors hover:border-border hover:bg-accent/40 disabled:opacity-60"
                  >
                    <span
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/40"
                      title={getProviderDisplayName(provider)}
                    >
                      <LLMProviderLogo provider={provider} className="h-3.5 w-3.5" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                      {display.label}
                    </span>
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                  </button>

                  <ReasoningEffortControl
                    key={`${kind}:${provider}:${display.effectiveId}`}
                    variant="compact"
                    value={effort || DEFAULT_EFFORT_VALUE}
                    options={display.option?.effort?.values ?? []}
                    modelDefaultEffort={display.option?.effort?.default}
                    onChange={(nextEffort) => {
                      (isDream ? setDreamEffort : setAgendaEffort)(nextEffort === DEFAULT_EFFORT_VALUE ? '' : nextEffort);
                      setNotice(null);
                    }}
                    label={t('automation.dreamEffortLabel')}
                    disabled={isReadOnly || saving}
                    className="pt-1"
                  />
                  {isDream && (
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {t('automation.dreamCustomEffortHint')}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-w-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-4 py-4 text-xs sm:px-5">
        {isReadOnly && (
          <div className="flex items-start gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('automation.archivedReadOnlyNotice')}</span>
          </div>
        )}

        {serverView.schedulerEnabled === false && (
          <div className="flex items-start gap-1.5 rounded-md border border-amber-300/60 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('automation.schedulerDisabledWarning')}</span>
          </div>
        )}

        {renderSchedule('dream')}
        {renderSchedule('agenda')}

        {/* 3. Bound Scheduled Jobs read-only overview */}
        <section className="min-w-0 space-y-2 rounded-xl border border-border/65 bg-muted/15 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
              <CalendarClock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{t('automation.boundJobsTitle')}</span>
            </div>
            <span className="shrink-0 rounded-full bg-background/80 px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground ring-1 ring-border/60">
              {serverView.boundJobs.length}
            </span>
          </div>
          {serverView.boundJobs.length > 0 ? (
            <ul className="space-y-1.5">
              {serverView.boundJobs.map((job) => (
                <li
                  key={job.id}
                  className="flex min-w-0 items-center justify-between gap-2.5 rounded-lg border border-border/60 bg-background/80 px-3 py-2 text-[11px]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="truncate font-medium text-foreground" title={job.name}>
                      {job.name}
                    </div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">
                      {job.cronExpression}
                    </div>
                  </div>
                  <span
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium',
                      job.enabled
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'bg-muted text-muted-foreground',
                    )}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        job.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/50',
                      )}
                    />
                    {job.enabled ? t('automation.enabledLabel') : t('automation.disabledLabel')}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[11px] text-muted-foreground">{t('automation.noBoundJobs')}</p>
          )}
        </section>
      </div>

      {/* Fixed footer aligned with General tab */}
      {(!isReadOnly || notice) && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-4 py-3 sm:px-5">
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
                title={notice.text}
              >
                {notice.text}
              </p>
            )}
          </div>
          {!isReadOnly && (
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void handleSave()}
              className="shrink-0 gap-1.5"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t('automation.saveButton')}
            </Button>
          )}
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
        provider={pickerTarget === 'agenda' ? agendaProvider : dreamProvider}
        model={pickerTarget === 'agenda' ? agendaModelDisplay.effectiveId : dreamModelDisplay.effectiveId}
        providerModelCatalog={modelCatalog}
        allowedProviders={BOT_COORDINATOR_PROVIDERS}
        providerAuthStatus={providerAuthStatus}
        loading={modelsLoading}
        onSelect={handleModelSelect}
        dialogTitle={
          pickerTarget === 'agenda'
            ? t('automation.agendaCustomModelPickerLabel')
            : t('automation.dreamCustomModelPickerLabel')
        }
      />
    </div>
  );
}
