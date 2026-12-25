import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ChevronDown, Folder, Loader2 } from 'lucide-react';

import { api, readApiErrorMessage } from '@/shared/api';
import type {
  LLMProvider,
  ProjectSession,
  ScheduledJob,
  ScheduledJobFormInput,
} from '@/shared/types';
import { PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import { useProviderCapabilitiesMap } from '@/shared/hooks/useProviderCapabilities';
import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { ExpandableTextarea } from '@/modules/scheduled-jobs/ExpandableTextarea';
import { LLMProviderLogo, UnifiedModelPicker } from '@/shared/ui';
import { partitionEffortOptions } from '@/shared/ui/composerModelPickerUtils';
import { findCatalogModelOption, readLocalDateTimeInputValue, toLocalDateTimeInputValue } from '@/shared/utils';
import { DEFAULT_EFFORT_VALUE, SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS } from '@/shared/constants';
import { useProviderAuthStatus } from '@/modules/provider-auth';
import {
  buildCronExpression,
  presetForPattern,
  readLocalTimezone,
  readSchedulePattern,
  type ScheduleChoiceId,
} from '@/modules/scheduled-jobs/utils/schedulePresets';

type ScheduledJobFormProps = {
  /** DB project id used to paginate additional sessions inside the reuse target picker. */
  projectId?: string;
  projectPath: string;
  /** Existing conversations in this workspace that a `reuse` job can bind to. */
  sessions?: ProjectSession[];
  /** Whether more workspace sessions exist on the server beyond the initial `sessions` slice. */
  hasMoreSessions?: boolean;
  /** The job being edited, or null when creating a new one. */
  editingJob: ScheduledJob | null;
  /** Matches the parent panel's container width when embedded inside the Tasks Hub modal. */
  embedded?: boolean;
  /** Optional workspace display name shown in the header when editing from the cross-project hub. */
  projectLabel?: string;
  saving: boolean;
  error: string | null;
  onSave: (input: ScheduledJobFormInput) => void;
  onCancel: () => void;
};

const PRESET_OPTIONS: ScheduleChoiceId[] = ['once', 'daily', 'weekdays', 'weekly', 'hourly', 'custom'];
const TARGET_SESSIONS_PAGE_SIZE = 20;

/**
 * Rendered by the Scheduled tab to create or edit a job's name, prompt,
 * conversation mode (`new` vs `reuse` with optional target session and
 * rotation), model/effort, permission mode, and schedule.
 */
export function ScheduledJobForm({
  projectId,
  projectPath,
  sessions = [],
  hasMoreSessions = false,
  editingJob,
  embedded = false,
  projectLabel,
  saving,
  error,
  onSave,
  onCancel,
}: ScheduledJobFormProps) {
  const { t } = useTranslation(['scheduled', 'common']);
  const promptFieldId = useId();
  const formViewRef = useRef<HTMLDivElement | null>(null);
  useTopEscapeLayer(formViewRef, true, onCancel);
  const { capabilities } = useProviderCapabilitiesMap();
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();

  const providers = useMemo(() => (
    PROVIDER_FALLBACK_ORDER.filter((provider) => !capabilities || capabilities[provider])
  ), [capabilities]);

  const initialPattern = useMemo(
    () => readSchedulePattern(editingJob?.cronExpression ?? '0 9 * * *'),
    [editingJob],
  );

  const [name, setName] = useState(editingJob?.name ?? '');
  const [prompt, setPrompt] = useState(editingJob?.prompt ?? '');
  const [provider, setProvider] = useState<LLMProvider>(
    editingJob?.provider ?? (providers[0] ?? 'claude'),
  );
  // Whether each occurrence opens a fresh conversation or reuses a bound one.
  const [sessionMode, setSessionMode] = useState<'reuse' | 'new'>(editingJob?.sessionMode ?? 'new');
  // Bound target session id in `reuse` mode; empty string auto-creates and binds on first run.
  const [sessionId, setSessionId] = useState<string>(
    editingJob?.sessionMode === 'reuse' ? (editingJob.sessionId ?? '') : '',
  );
  // Additional session pages loaded on demand beyond the sidebar's initial 20-session slice.
  const [extraSessions, setExtraSessions] = useState<ProjectSession[]>([]);
  // Server-reported pagination flag once at least one page has been fetched from the form; null defers to prop.
  const [hasMoreOverride, setHasMoreOverride] = useState<boolean | null>(null);
  // True while the target-session picker is fetching the next page from `/api/projects/:id/sessions`.
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false);
  // Inline error shown under the target-session picker if loading another page fails.
  const [loadMoreSessionsError, setLoadMoreSessionsError] = useState<string | null>(null);
  // Filter text narrowing the loaded target sessions without requiring the user to scroll the sidebar.
  const [sessionSearch, setSessionSearch] = useState('');

  const isReuseMode = sessionMode === 'reuse';
  const trimmedSessionId = sessionId.trim();
  const isBoundReuse = isReuseMode && Boolean(trimmedSessionId);
  const availableSessions = useMemo(() => {
    const seen = new Set<string>();
    const merged: ProjectSession[] = [];
    for (const candidate of [...sessions, ...extraSessions]) {
      if (candidate.isArchived || seen.has(candidate.id)) {
        continue;
      }
      seen.add(candidate.id);
      merged.push(candidate);
    }
    return merged;
  }, [extraSessions, sessions]);
  const filteredSessions = useMemo(() => {
    const queryText = sessionSearch.trim().toLowerCase();
    if (!queryText) {
      return availableSessions;
    }
    return availableSessions.filter((candidate) => {
      if (candidate.id === trimmedSessionId) {
        return true;
      }
      const label = (candidate.summary?.trim() || candidate.title?.trim() || candidate.id).toLowerCase();
      return label.includes(queryText) || candidate.id.toLowerCase().includes(queryText);
    });
  }, [availableSessions, sessionSearch, trimmedSessionId]);
  const canLoadMoreSessions = Boolean(projectId) && (hasMoreOverride ?? hasMoreSessions);
  const handleLoadMoreSessions = useCallback(async () => {
    if (!projectId || loadingMoreSessions) {
      return;
    }
    setLoadingMoreSessions(true);
    setLoadMoreSessionsError(null);
    try {
      const response = await api.projectSessions(projectId, {
        limit: TARGET_SESSIONS_PAGE_SIZE,
        offset: availableSessions.length,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setLoadMoreSessionsError(readApiErrorMessage(body) ?? t('form.loadMoreSessionsError'));
        return;
      }
      const page = (await response.json()) as {
        sessions?: ProjectSession[];
        sessionMeta?: { hasMore?: boolean };
      };
      const incoming = Array.isArray(page.sessions) ? page.sessions : [];
      if (incoming.length > 0) {
        setExtraSessions((current) => [...current, ...incoming]);
      }
      setHasMoreOverride(Boolean(page.sessionMeta?.hasMore));
    } catch (caught) {
      setLoadMoreSessionsError(caught instanceof Error ? caught.message : t('form.loadMoreSessionsError'));
    } finally {
      setLoadingMoreSessions(false);
    }
  }, [availableSessions.length, loadingMoreSessions, projectId, t]);
  const boundSession = useMemo(
    () => (trimmedSessionId ? availableSessions.find((candidate) => candidate.id === trimmedSessionId) ?? null : null),
    [availableSessions, trimmedSessionId],
  );
  const effectiveProvider: LLMProvider = isBoundReuse
    ? (boundSession?.provider ?? boundSession?.__provider ?? provider)
    : provider;
  const { catalog, loading } = useProviderModelCatalog(providers, !isBoundReuse);
  useEffect(() => {
    if (!isBoundReuse) {
      void refreshProviderAuthStatuses();
    }
  }, [isBoundReuse, refreshProviderAuthStatuses]);
  // Keep automatic selection distinct from a pinned catalog default.
  const [model, setModel] = useState(typeof editingJob?.options.model === 'string' ? editingJob.options.model : '');
  // Preserve the saved depth until the user changes it or picks an incompatible model.
  const [effort, setEffort] = useState(typeof editingJob?.options.effort === 'string' ? editingJob.options.effort : '');
  // The picker opens above the inline job editor.
  const [pickerOpen, setPickerOpen] = useState(false);
  const selected = model ? findCatalogModelOption(catalog[provider]?.OPTIONS ?? [], model) : null;
  const { depthOptions, modeOptions } = partitionEffortOptions(selected?.effort?.values ?? [], effort);
  const choices = [...depthOptions, ...modeOptions];
  const { t: tChat } = useTranslation('chat');
  const [permissionMode, setPermissionMode] = useState(() => {
    const stored = editingJob?.options.permissionMode;
    return typeof stored === 'string' && stored ? stored : 'bypassPermissions';
  });
  const [preset, setPreset] = useState<ScheduleChoiceId>(
    editingJob?.runAt ? 'once' : presetForPattern(initialPattern),
  );
  // Hourly has no time input, so its minute is carried in the time field —
  // otherwise editing an existing "at :30" job would quietly reset it to :00.
  const [time, setTime] = useState(() => {
    if (initialPattern.kind === 'hourly') {
      return `00:${String(initialPattern.minute).padStart(2, '0')}`;
    }
    return 'time' in initialPattern ? initialPattern.time : '09:00';
  });
  // The one-off instant, in the browser's zone. Seeded an hour out, because a
  // picker that opens on "now" is never what scheduling means.
  const [onceValue, setOnceValue] = useState(() => (
    editingJob?.runAt
      ? toLocalDateTimeInputValue(new Date(editingJob.runAt))
      : toLocalDateTimeInputValue(new Date(Date.now() + 3_600_000))
  ));
  const [customCron, setCustomCron] = useState(
    initialPattern.kind === 'custom' ? editingJob?.cronExpression ?? '' : '',
  );
  // How old the bound session may get before runs move to a fresh one; 0 is
  // "never". Only shown and sent for a job that reuses a session.
  const [rotateAfterDays, setRotateAfterDays] = useState(editingJob?.rotateAfterDays ?? 0);
  // Validation is only surfaced after a save attempt, so the form does not
  // complain while the user is still typing the first field.
  const [validationError, setValidationError] = useState<string | null>(null);

  const timezone = editingJob?.timezone ?? readLocalTimezone();
  const capability = capabilities?.[effectiveProvider];
  const permissionModes = capability?.permissionModes ?? ['default'];
  const supportsNativeScheduling = capability?.supportsNativeScheduling ?? false;
  // When rebinding across engines (e.g. Claude `auto` -> Codex), fall back to the target
  // engine's default mode whenever the current mode is unsupported so UI and payload match.
  const effectivePermissionMode = capability && !permissionModes.includes(permissionMode)
    ? (permissionModes.includes('default') ? 'default' : (permissionModes[0] ?? 'default'))
    : permissionMode;
  // A period set elsewhere (an agent over MCP) stays selectable instead of
  // silently snapping to a preset on save.
  const rotateOptions = SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS.includes(rotateAfterDays)
    ? SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS
    : [...SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS, rotateAfterDays].sort((a, b) => a - b);
  const rotation = isReuseMode ? { rotateAfterDays: rotateAfterDays || null } : {};
  const sessionBinding = isReuseMode ? { sessionId: trimmedSessionId || null } : {};

  const submit = () => {
    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    if (!trimmedName || !trimmedPrompt) {
      setValidationError(t('form.required'));
      return;
    }

    const options: ScheduledJob['options'] = {
      ...editingJob?.options,
      permissionMode: effectivePermissionMode,
    };
    if (isBoundReuse) {
      // Bound reuse jobs follow the target conversation's own model and effort;
      // strip any stale model/effort carried over from an earlier configuration.
      delete options.model;
      delete options.effort;
    } else {
      if (model) options.model = model;
      else delete options.model;
      if (effort) options.effort = effort;
      else delete options.effort;
    }

    if (preset === 'once') {
      const runAt = readLocalDateTimeInputValue(onceValue);
      if (!runAt) {
        setValidationError(t('form.invalidOnce'));
        return;
      }
      setValidationError(null);
      onSave({
        name: trimmedName,
        prompt: trimmedPrompt,
        provider: effectiveProvider,
        sessionMode,
        ...sessionBinding,
        options,
        runAt: runAt.toISOString(),
        timezone,
        ...rotation,
      });
      return;
    }

    const cronExpression = buildCronExpression(preset, { time, customExpression: customCron });
    if (cronExpression.split(/\s+/).length !== 5) {
      setValidationError(t('form.invalidCron'));
      return;
    }

    setValidationError(null);
    onSave({
      name: trimmedName,
      prompt: trimmedPrompt,
      provider: effectiveProvider,
      sessionMode,
      ...sessionBinding,
      options,
      cronExpression,
      timezone,
      ...rotation,
    });
  };

  return (
    <div
      ref={formViewRef}
      data-escape-layer="true"
      className="flex h-full flex-col overflow-hidden"
    >
      <div className="flex flex-shrink-0 items-center gap-2 border-b border-border px-4 py-2.5">
        <div className={embedded ? 'flex min-w-0 flex-1 items-center gap-2' : 'mx-auto flex w-full min-w-0 max-w-3xl items-center gap-2'}>
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex flex-shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{t('common:navigation.back')}</span>
          </button>
          <span className="h-4 w-px flex-shrink-0 bg-border" aria-hidden="true" />
          <h4 className="truncate text-sm font-semibold text-foreground">
            {editingJob ? t('form.editTitle') : t('form.createTitle')}
          </h4>
          {projectLabel && (
            <span
              className="inline-flex max-w-[180px] flex-shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
              title={projectPath}
            >
              <Folder className="h-2.5 w-2.5 flex-shrink-0" />
              <span className="truncate">{projectLabel}</span>
            </span>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
        <div className={embedded ? 'space-y-4' : 'mx-auto max-w-3xl space-y-4'}>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-xs font-medium text-muted-foreground">{t('form.name')}</span>
          <input
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('form.namePlaceholder')}
            className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
          />
        </label>

        <div className="min-w-0 space-y-1">
          <span className="text-xs font-medium text-muted-foreground">{t('form.model')}</span>
          <button
            type="button"
            disabled={isBoundReuse}
            onClick={() => setPickerOpen(true)}
            className="flex w-full items-center gap-2 rounded-lg border border-input bg-background px-3 py-2 text-left text-sm hover:bg-accent/40 disabled:cursor-not-allowed disabled:opacity-70"
          >
            <LLMProviderLogo provider={effectiveProvider} className="h-4 w-4 shrink-0" />
            <span className="font-medium">{getProviderDisplayName(effectiveProvider)}</span>
            <span className="truncate">· {isBoundReuse ? t('form.boundModel') : selected?.label || model || t('form.autoModel')}</span>
            {!isBoundReuse && <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-muted-foreground" />}
          </button>
          {!isBoundReuse && model && (
            <button
              type="button"
              className="text-xs text-muted-foreground hover:underline"
              onClick={() => { setModel(''); setEffort(''); }}
            >
              {t('form.resetModel')}
            </button>
          )}
        </div>
      </div>

      {!isBoundReuse && choices.length > 0 && (
        <div className="space-y-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t('form.effort')}</span>
          <div className="flex flex-wrap gap-1.5">
            {choices.map(({ value }) => (
              <button
                type="button"
                key={value}
                aria-pressed={(effort || DEFAULT_EFFORT_VALUE) === value}
                onClick={() => setEffort(value === DEFAULT_EFFORT_VALUE ? '' : value)}
                className="rounded-full border border-border/70 bg-background px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:text-primary"
              >
                {tChat([`composer.effortTier.${value}`, `composer.effortMode.${value}`], { defaultValue: value })}
              </button>
            ))}
          </div>
        </div>
      )}
      <UnifiedModelPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        provider={provider}
        model={model}
        providerModelCatalog={catalog}
        allowedProviders={providers}
        providerAuthStatus={providerAuthStatus}
        loading={loading}
        dialogTitle={t('form.model')}
        onSelect={(nextProvider, nextModel) => {
          const next = findCatalogModelOption(catalog[nextProvider]?.OPTIONS ?? [], nextModel);
          setProvider(nextProvider);
          setModel(nextModel);
          if (!next?.effort?.values.some(({ value }) => value === effort)) setEffort('');
        }}
      />

      <div>
        <label htmlFor={promptFieldId} className="block text-xs font-medium text-muted-foreground">
          {t('form.prompt')}
        </label>
        <ExpandableTextarea
          id={promptFieldId}
          fullscreenTitle={t('form.prompt')}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder={t('form.promptPlaceholder')}
          className="mt-1"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-xs font-medium text-muted-foreground">{t('form.permissionMode')}</span>
          <select
            value={effectivePermissionMode}
            onChange={(event) => setPermissionMode(event.target.value)}
            className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
          >
            {permissionModes.map((mode) => (
              <option key={mode} value={mode}>{mode}</option>
            ))}
          </select>
          <span className="mt-1 block text-[11px] leading-snug text-muted-foreground/70">
            {t('form.permissionHintUnattended')}
          </span>
        </label>

        <div>
          <span className="text-xs font-medium text-muted-foreground">{t('form.schedule')}</span>
          <div className="mt-1 flex gap-2">
            <select
              value={preset}
              onChange={(event) => setPreset(event.target.value as ScheduleChoiceId)}
              className="w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
            >
              {PRESET_OPTIONS.map((option) => (
                <option key={option} value={option}>{t(`form.preset.${option}`)}</option>
              ))}
            </select>
            {preset !== 'custom' && preset !== 'hourly' && preset !== 'once' && (
              <input
                type="time"
                value={time}
                onChange={(event) => setTime(event.target.value)}
                className="w-32 shrink-0 rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
              />
            )}
          </div>
          {preset === 'once' && (
            <>
              <input
                type="datetime-local"
                value={onceValue}
                onChange={(event) => setOnceValue(event.target.value)}
                className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
              />
              <span className="mt-1 block text-[11px] leading-snug text-muted-foreground/70">
                {t('form.onceHint')}
              </span>
            </>
          )}
          {preset === 'custom' && (
            <>
              <input
                type="text"
                value={customCron}
                onChange={(event) => setCustomCron(event.target.value)}
                placeholder={t('form.cronPlaceholder')}
                className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 font-mono text-sm text-foreground"
              />
              <span className="mt-1 block text-[11px] leading-snug text-muted-foreground/70">
                {t('form.cronHint')}
              </span>
            </>
          )}
          <span className="mt-1 block text-[11px] leading-snug text-muted-foreground/70">
            {t('form.timezone', { timezone })}
          </span>
        </div>
      </div>

      <div className="space-y-2">
        <span className="text-xs font-medium text-muted-foreground">{t('form.sessionMode')}</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('form.sessionMode')}>
          {(['new', 'reuse'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={sessionMode === mode}
              onClick={() => setSessionMode(mode)}
              className="rounded-full border border-border/70 bg-background px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:text-primary"
            >
              {mode === 'new' ? t('form.sessionModeNew') : t('form.sessionModeReuse')}
            </button>
          ))}
        </div>

        {isReuseMode ? (
          <div className="space-y-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="block">
                  <span className="text-xs font-medium text-muted-foreground">{t('form.targetSession')}</span>
                  {(availableSessions.length > 5 || canLoadMoreSessions) && (
                    <input
                      type="search"
                      value={sessionSearch}
                      onChange={(event) => setSessionSearch(event.target.value)}
                      placeholder={t('form.targetSessionSearchPlaceholder')}
                      className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1 text-xs text-foreground"
                    />
                  )}
                  <select
                    aria-label={t('form.targetSession')}
                    value={sessionId}
                    onChange={(event) => setSessionId(event.target.value)}
                    className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
                  >
                    <option value="">{t('form.targetSessionAuto')}</option>
                    {editingJob?.sessionId && !availableSessions.some((candidate) => candidate.id === editingJob.sessionId) && (
                      <option value={editingJob.sessionId}>
                        {t('form.targetSessionBoundFallback', { id: editingJob.sessionId.slice(0, 8) })}
                      </option>
                    )}
                    {filteredSessions.map((candidate) => {
                      const sessionProvider = candidate.provider ?? candidate.__provider;
                      const baseLabel = candidate.summary?.trim() || candidate.title?.trim() || candidate.id.slice(0, 8);
                      const label = sessionProvider
                        ? `${baseLabel} (${getProviderDisplayName(sessionProvider)})`
                        : baseLabel;
                      return (
                        <option key={candidate.id} value={candidate.id}>
                          {label}
                        </option>
                      );
                    })}
                  </select>
                </label>
                {canLoadMoreSessions && (
                  <button
                    type="button"
                    disabled={loadingMoreSessions}
                    onClick={() => void handleLoadMoreSessions()}
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-50"
                  >
                    {loadingMoreSessions && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>{loadingMoreSessions ? t('form.loadingMoreSessions') : t('form.loadMoreSessions')}</span>
                  </button>
                )}
                {loadMoreSessionsError && (
                  <p className="text-[11px] text-red-500">{loadMoreSessionsError}</p>
                )}
              </div>

              <label className="block">
                <span className="text-xs font-medium text-muted-foreground">{t('form.rotateSession')}</span>
                <select
                  value={rotateAfterDays}
                  onChange={(event) => setRotateAfterDays(Number(event.target.value))}
                  className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground"
                >
                  {rotateOptions.map((days) => (
                    <option key={days} value={days}>
                      {days === 0 ? t('form.rotateNever') : t('form.rotateEvery', { count: days })}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="text-[11px] leading-snug text-muted-foreground/70">
              {rotateAfterDays
                ? t('form.sessionRotateHint', { count: rotateAfterDays })
                : isBoundReuse
                  ? t('form.sessionReuseHint')
                  : t('form.sessionReuseAutoHint')}
            </p>
          </div>
        ) : (
          <p className="text-[11px] leading-snug text-muted-foreground/70">{t('form.sessionNewHint', { projectPath })}</p>
        )}
      </div>

      {supportsNativeScheduling && (
        <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-snug text-amber-700 dark:text-amber-400">
          {t('form.nativeSchedulingHint')}
        </p>
      )}
        </div>
      </div>

      <div className="flex-shrink-0 border-t border-border bg-background/95 px-4 py-3 backdrop-blur-sm">
        <div className={embedded ? 'space-y-2' : 'mx-auto max-w-3xl space-y-2'}>
          {(validationError || error) && (
            <p className="text-sm text-red-500">{validationError ?? error}</p>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {t('form.cancel')}
            </button>
            <button
              type="button"
              onClick={submit}
              disabled={saving}
              className="flex items-center gap-1.5 rounded-md bg-foreground px-4 py-1.5 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {editingJob ? t('form.save') : t('form.create')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
