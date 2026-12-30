import { isRetiredProvider } from '@shared/protocol/chatEvents';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Clock,
  Cpu,
  Folder,
  History,
  Link2,
  Loader2,
  MessageSquarePlus,
  Pencil,
  Play,
  Power,
  Repeat,
  Trash2,
} from 'lucide-react';

import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import type { LLMProvider, ScheduledJob } from '@/shared/types';
import {
  formatAnyEffortLabel,
  getEffortTierAppearance,
  getPermissionModeAppearance,
  LLMProviderLogo,
  stripModelProviderPrefix,
} from '@/shared/ui';
import { cn, findCatalogModelOption } from '@/shared/utils';
import { describeSchedule } from '@/modules/scheduled-jobs/utils/schedulePresets';

type ScheduledJobListProps = {
  jobs: ScheduledJob[];
  /** The job whose "Run now" is in flight, so only that button spins. */
  runningJobId: string | null;
  /** The job whose history is expanded inline inside its card. */
  openHistoryJobId: string | null;
  /** Optional workspace display-name resolver used in cross-project views to label each job's workspace. */
  getProjectLabel?: (projectPath: string) => string;
  onToggleEnabled: (job: ScheduledJob) => void;
  onRunNow: (job: ScheduledJob) => void;
  onEdit: (job: ScheduledJob) => void;
  onDelete: (job: ScheduledJob) => void;
  onToggleHistory: (job: ScheduledJob) => void;
  /** Renders the inline run-history section below the active job's card body. */
  renderHistory?: (job: ScheduledJob) => ReactNode;
};

const STATUS_CLASS: Record<string, string> = {
  succeeded: 'text-emerald-600 dark:text-emerald-400',
  failed: 'text-red-600 dark:text-red-400',
  skipped: 'text-amber-600 dark:text-amber-400',
  missed: 'text-muted-foreground',
};

/** Rendered by ScheduledJobsPanel to list scheduled jobs and their row actions. */
export function ScheduledJobList({
  jobs,
  runningJobId,
  openHistoryJobId,
  getProjectLabel,
  onToggleEnabled,
  onRunNow,
  onEdit,
  onDelete,
  onToggleHistory,
  renderHistory,
}: ScheduledJobListProps) {
  const { t } = useTranslation('scheduled');
  const { t: tChat } = useTranslation('chat');
  // Which row is waiting for a second click before it is deleted; the first
  // click only arms it so a mis-tap cannot remove a task outright.
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);

  const activeProviders = useMemo(() => {
    const unique = new Set<LLMProvider>();
    for (const job of jobs) {
      if (!isRetiredProvider(job.provider)) {
        unique.add(job.provider);
      }
    }
    return Array.from(unique);
  }, [jobs]);

  const { catalog } = useProviderModelCatalog(activeProviders, activeProviders.length > 0);

  const describeJobSchedule = (job: ScheduledJob) => {
    if (job.runAt) {
      return t('job.onceAt', { when: new Date(job.runAt).toLocaleString() });
    }
    const description = describeSchedule(job.cronExpression);
    return t(description.key, description.params);
  };

  return (
    <ul className="space-y-2.5">
      {jobs.map((job) => {
        const retired = isRetiredProvider(job.provider);
        const isDeleting = confirmingDeleteId === job.id;
        const isHistoryOpen = openHistoryJobId === job.id;
        // A one-off the claim disabled after its run: completed, not paused,
        // and not resumable — re-arming it means picking a new time.
        const isCompletedOnce = job.runAt !== null && !job.enabled && job.lastRunAt !== null;
        const isBoundReuse = job.sessionMode === 'reuse' && Boolean(job.sessionId);

        const rawModel = typeof job.options.model === 'string' ? job.options.model.trim() : '';
        const catalogModel = rawModel
          ? findCatalogModelOption(catalog[job.provider]?.OPTIONS ?? [], rawModel)
          : null;
        const modelLabel = rawModel
          ? (catalogModel?.label ?? stripModelProviderPrefix(rawModel))
          : t('form.autoModel');

        const rawEffort = !isBoundReuse && typeof job.options.effort === 'string'
          ? job.options.effort.trim()
          : '';
        const effortLabel = rawEffort ? formatAnyEffortLabel(tChat, rawEffort) : '';
        const effortAppearance = rawEffort ? getEffortTierAppearance(rawEffort) : null;

        const rawPermissionMode = typeof job.options.permissionMode === 'string'
          ? job.options.permissionMode.trim()
          : '';
        const permissionAppearance = rawPermissionMode
          ? getPermissionModeAppearance(rawPermissionMode)
          : null;
        const PermissionIcon = permissionAppearance?.icon ?? null;
        const permissionLabel = rawPermissionMode && permissionAppearance
          ? tChat(`codex.modes.${rawPermissionMode}`, {
            defaultValue: permissionAppearance.fallbackLabel || rawPermissionMode,
          })
          : '';

        const SessionIcon = job.sessionMode === 'new'
          ? MessageSquarePlus
          : job.sessionId
            ? Link2
            : Repeat;
        const sessionLabel = job.sessionMode === 'new'
          ? t('job.newSessionEachRun')
          : job.sessionId
            ? job.rotateAfterDays
              ? t('job.boundSessionRotating', { count: job.rotateAfterDays })
              : t('job.boundSession')
            : job.rotateAfterDays
              ? t('job.autoReuseSessionRotating', { count: job.rotateAfterDays })
              : t('job.autoReuseSession');

        const providerName = getProviderDisplayName(job.provider);

        return (
          <li
            key={job.id}
            className="overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-border/80"
          >
            {/*
              Mobile: content and actions stack (actions drop to a full-width
              bottom row so the title is never squeezed); sm+: side by side.
              Paused opacity stays on the card body so expanded run history remains readable.
            */}
            <div className={cn('px-3.5 py-3', !job.enabled && 'opacity-60')}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex shrink-0 items-center" title={providerName}>
                      <LLMProviderLogo provider={job.provider} className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                      {job.name}
                    </span>
                    {getProjectLabel && (
                      <span
                        className="inline-flex max-w-[160px] items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        title={job.projectPath}
                      >
                        <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span className="truncate">{getProjectLabel(job.projectPath)}</span>
                      </span>
                    )}
                    {retired ? (
                      <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {t('chat:retired.task')}
                      </span>
                    ) : isCompletedOnce ? (
                      <span className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                        {t('job.completed')}
                      </span>
                    ) : !job.enabled && (
                      <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                        {t('job.paused')}
                      </span>
                    )}
                  </div>

                  <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground sm:line-clamp-1" title={job.prompt}>
                    {job.prompt}
                  </p>
                </div>

                <div className="flex flex-shrink-0 items-center gap-0.5 self-end sm:-mt-0.5 sm:self-auto">
                  {!retired && !isCompletedOnce && (
                    <button
                      type="button"
                      onClick={() => onToggleEnabled(job)}
                      title={job.enabled ? t('job.pause') : t('job.resume')}
                      aria-label={job.enabled ? t('job.pause') : t('job.resume')}
                      className="rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:p-1.5"
                    >
                      <Power className={cn('h-4 w-4 sm:h-3.5 sm:w-3.5', job.enabled && 'text-emerald-500')} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onRunNow(job)}
                    disabled={retired || runningJobId === job.id}
                    title={t('job.runNow')}
                    aria-label={t('job.runNow')}
                    className="rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 sm:p-1.5"
                  >
                    {runningJobId === job.id ? (
                      <Loader2 className="h-4 w-4 animate-spin sm:h-3.5 sm:w-3.5" />
                    ) : (
                      <Play className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={retired}
                    onClick={() => onEdit(job)}
                    title={t('job.edit')}
                    aria-label={t('job.edit')}
                    className="rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 sm:p-1.5"
                  >
                    <Pencil className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onToggleHistory(job)}
                    title={t('job.history')}
                    aria-label={t('job.history')}
                    aria-expanded={isHistoryOpen}
                    className={cn(
                      'rounded-md p-2 transition-colors hover:bg-muted hover:text-foreground sm:p-1.5',
                      isHistoryOpen ? 'bg-accent text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <History className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!isDeleting) {
                        setConfirmingDeleteId(job.id);
                        return;
                      }
                      setConfirmingDeleteId(null);
                      onDelete(job);
                    }}
                    title={isDeleting ? t('job.confirmDelete') : t('job.delete')}
                    aria-label={isDeleting ? t('job.confirmDelete') : t('job.delete')}
                    className={cn(
                      'rounded-md p-2 transition-colors sm:p-1.5',
                      isDeleting
                        ? 'bg-red-50 text-red-500 hover:bg-red-100 dark:bg-red-900/20 dark:hover:bg-red-900/30'
                        : 'text-muted-foreground hover:bg-muted hover:text-red-500',
                    )}
                  >
                    <Trash2 className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                  </button>
                </div>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-foreground/85 tabular-nums">
                    <Clock className="h-3 w-3 shrink-0 text-muted-foreground/80" aria-hidden="true" />
                    {describeJobSchedule(job)}
                  </span>
                  {!job.runAt && (
                    <span className="whitespace-nowrap tabular-nums">
                      {job.enabled
                        ? t('job.nextRun', { when: new Date(job.nextRunAt).toLocaleString() })
                        : t('job.paused')}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => onToggleHistory(job)}
                    aria-expanded={isHistoryOpen}
                    className={cn(
                      'cursor-pointer whitespace-nowrap text-left tabular-nums hover:underline',
                      job.lastStatus ? STATUS_CLASS[job.lastStatus] : undefined,
                    )}
                  >
                    {job.lastRunAt
                      ? t('job.lastRun', {
                        when: new Date(job.lastRunAt).toLocaleString(),
                        status: job.lastStatus ? t(`status.${job.lastStatus}`) : '',
                      })
                      : t('job.neverRan')}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {(!isBoundReuse || retired) && (
                    <span
                      className="inline-flex max-w-[220px] items-center gap-1.5 text-foreground/80"
                      title={rawModel || modelLabel}
                    >
                      <Cpu className="h-3 w-3 shrink-0 text-muted-foreground/80" aria-hidden="true" />
                      <span className="truncate">
                        {retired ? `${providerName} · ${modelLabel}` : modelLabel}
                      </span>
                      {effortLabel && effortAppearance && (
                        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                          <span className={cn('h-1.5 w-1.5 rounded-full', effortAppearance.dotClass)} aria-hidden="true" />
                          <span>{effortLabel}</span>
                        </span>
                      )}
                    </span>
                  )}

                  {PermissionIcon && permissionAppearance && permissionLabel && (
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 whitespace-nowrap font-medium',
                        permissionAppearance.item,
                      )}
                    >
                      <PermissionIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{permissionLabel}</span>
                    </span>
                  )}

                  <span className="inline-flex items-center gap-1 whitespace-nowrap">
                    <SessionIcon className="h-3 w-3 shrink-0 text-muted-foreground/80" aria-hidden="true" />
                    <span>{sessionLabel}</span>
                  </span>
                </div>
              </div>
            </div>
            {isHistoryOpen && renderHistory && (
              <div className="border-t border-border bg-muted/20">
                {renderHistory(job)}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
