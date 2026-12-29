import { isRetiredProvider } from '@shared/protocol/chatEvents';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder, History, Loader2, Pencil, Play, Power, Trash2 } from 'lucide-react';

import type { ScheduledJob } from '@/shared/types';
import { LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';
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
  succeeded: 'text-emerald-500',
  failed: 'text-red-500',
  skipped: 'text-amber-500',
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
  // Which row is waiting for a second click before it is deleted; the first
  // click only arms it so a mis-tap cannot remove a task outright.
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);

  const describeJobSchedule = (job: ScheduledJob) => {
    if (job.runAt) {
      return t('job.onceAt', { when: new Date(job.runAt).toLocaleString() });
    }
    const description = describeSchedule(job.cronExpression);
    return t(description.key, description.params);
  };

  return (
    <ul className="space-y-2">
      {jobs.map((job) => {
        const retired = isRetiredProvider(job.provider);
        const isDeleting = confirmingDeleteId === job.id;
        const isHistoryOpen = openHistoryJobId === job.id;
        // A one-off the claim disabled after its run: completed, not paused,
        // and not resumable — re-arming it means picking a new time.
        const isCompletedOnce = job.runAt !== null && !job.enabled && job.lastRunAt !== null;
        const isBoundReuse = job.sessionMode === 'reuse' && Boolean(job.sessionId);

        return (
          <li
            key={job.id}
            className="overflow-hidden rounded-lg border border-border bg-card"
          >
            {/*
              Mobile: content and actions stack (actions drop to a full-width
              bottom row so the title is never squeezed); sm+: side by side.
              Paused opacity stays on the card body so expanded run history remains readable.
            */}
            <div className={cn('p-3', !job.enabled && 'opacity-60')}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <LLMProviderLogo provider={job.provider} className="h-3.5 w-3.5 flex-shrink-0" />
                  <span className="text-sm font-semibold text-foreground">{job.name}</span>
                  {getProjectLabel && (
                    <span
                      className="inline-flex max-w-[180px] items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                      title={job.projectPath}
                    >
                      <Folder className="h-2.5 w-2.5 flex-shrink-0" />
                      <span className="truncate">{getProjectLabel(job.projectPath)}</span>
                    </span>
                  )}
                  <span className="max-w-full break-all rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {job.provider} · {isBoundReuse
                      ? t('form.boundModel')
                      : typeof job.options.model === 'string' && job.options.model
                        ? job.options.model
                        : t('form.autoModel')}
                    {!isBoundReuse && typeof job.options.effort === 'string' && job.options.effort && (
                      <> · {job.options.effort}</>
                    )}
                  </span>
                  {typeof job.options.permissionMode === 'string' && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {t('job.permissionMode', { mode: job.options.permissionMode })}
                    </span>
                  )}
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {job.sessionMode === 'new'
                      ? t('job.newSessionEachRun')
                      : job.sessionId
                        ? job.rotateAfterDays
                          ? t('job.boundSessionRotating', { count: job.rotateAfterDays })
                          : t('job.boundSession')
                        : job.rotateAfterDays
                          ? t('job.autoReuseSessionRotating', { count: job.rotateAfterDays })
                          : t('job.autoReuseSession')}
                  </span>
                  {retired ? <span className="text-xs text-muted-foreground">{t('chat:retired.task')}</span> : isCompletedOnce ? (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                      {t('job.completed')}
                    </span>
                  ) : !job.enabled && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">
                      {t('job.paused')}
                    </span>
                  )}
                </div>
                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground sm:truncate" title={job.prompt}>
                  {job.prompt}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                  <span className="whitespace-nowrap font-mono text-foreground/80">{describeJobSchedule(job)}</span>
                  {!job.runAt && (
                    <span className="whitespace-nowrap">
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
                      'cursor-pointer whitespace-nowrap text-left hover:underline',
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
              </div>

              <div className="flex flex-shrink-0 items-center gap-1 self-end sm:self-auto">
                {!retired && !isCompletedOnce && (
                  <button
                    type="button"
                    onClick={() => onToggleEnabled(job)}
                    title={job.enabled ? t('job.pause') : t('job.resume')}
                    aria-label={job.enabled ? t('job.pause') : t('job.resume')}
                    className="rounded p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:p-1.5"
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
                  className="rounded p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 sm:p-1.5"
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
                  className="rounded p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:p-1.5"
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
                    'rounded p-2 transition-colors hover:bg-muted hover:text-foreground sm:p-1.5',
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
                    'rounded p-2 transition-colors sm:p-1.5',
                    isDeleting
                      ? 'bg-red-50 text-red-500 hover:bg-red-100 dark:bg-red-900/20 dark:hover:bg-red-900/30'
                      : 'text-muted-foreground hover:bg-muted hover:text-red-500',
                  )}
                >
                  <Trash2 className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                </button>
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
