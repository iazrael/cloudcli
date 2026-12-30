import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Clock, Loader2, Plus, RefreshCw, X } from 'lucide-react';

import type { Project, ProjectSession, ScheduledJob, ScheduledJobFormInput, ScheduledMessage } from '@/shared/types';
import { formatWorkspaceProjectLabel } from '@/shared/utils';
import { useWorkspaceTaskSources } from '@/shared/context/WorkspaceTaskSourcesContext';
import { useScheduledJobs } from '@/modules/scheduled-jobs/hooks/useScheduledJobs';
import { ScheduledJobForm } from '@/modules/scheduled-jobs/ScheduledJobForm';
import { ScheduledJobList } from '@/modules/scheduled-jobs/ScheduledJobList';
import { ScheduledJobRuns } from '@/modules/scheduled-jobs/ScheduledJobRuns';
import { ScheduledMessagesSection } from '@/modules/scheduled-jobs/ScheduledMessagesSection';

type ScheduledJobsPanelProps = {
  /** DB project id used to paginate additional sessions inside the reuse target picker. */
  projectId?: string;
  /** Workspace path in single-project mode; omitted when `allProjects` is true. */
  projectPath?: string;
  /** Lists and manages jobs across all workspaces (used by the sidebar's global Tasks Hub). */
  allProjects?: boolean;
  /** Registered projects used to resolve workspace display names and edit-form session lists in global mode. */
  projects?: Project[];
  /** Whether to show the "+ New task" button. Defaults to true for single-project workspace tabs. */
  allowCreate?: boolean;
  /** Hides the built-in heading block when embedded inside a tabbed dialog that provides its own header. */
  embedded?: boolean;
  /** Shown when global scheduled tasks are turned off in settings while viewing existing jobs. */
  paused?: boolean;
  /** Existing conversations in this workspace that a `reuse` job can bind to. */
  sessions?: ProjectSession[];
  /** Whether more workspace sessions exist on the server beyond `sessions`. */
  hasMoreSessions?: boolean;
  /** Opens a run's session in the current workspace's chat pane. */
  onNavigateToSession?: (sessionId: string) => void;
  /** Opens a run's session with its owning job metadata so cross-project callers can switch workspaces. */
  onNavigateToJobSession?: (sessionId: string, job: ScheduledJob) => void;
  /** Opens the conversation a delayed message will fire in, switching workspaces when needed. */
  onNavigateToMessageSession?: (message: ScheduledMessage) => void;
};

/**
 * Whether an edit actually moves the schedule. Compared at the picker's minute
 * precision, because a one-off's instant round-trips through a datetime-local
 * input, and a name-only edit must neither re-arm a spent one-off (its instant
 * is in the past) nor fail on it.
 */
function scheduleChanged(editingJob: ScheduledJob, input: { cronExpression?: string; runAt?: string }): boolean {
  if (input.runAt) {
    return !editingJob.runAt
      || Math.floor(new Date(input.runAt).getTime() / 60_000)
        !== Math.floor(new Date(editingJob.runAt).getTime() / 60_000);
  }
  return editingJob.runAt !== null || input.cronExpression !== editingJob.cronExpression;
}

/**
 * Used by the project-workspace module (single-project Scheduled tab) and the
 * sidebar module (cross-project Tasks Hub) to manage scheduled tasks and inspect
 * their run history.
 */
export default function ScheduledJobsPanel({
  projectId,
  projectPath,
  allProjects = false,
  projects = [],
  allowCreate = true,
  embedded = false,
  paused = false,
  sessions = [],
  hasMoreSessions,
  onNavigateToSession,
  onNavigateToJobSession,
  onNavigateToMessageSession,
}: ScheduledJobsPanelProps) {
  const { t } = useTranslation('scheduled');
  const { jobs, loading, error, refresh, createJob, updateJob, removeJob, runNow } = useScheduledJobs(
    allProjects ? { allProjects: true } : { projectPath },
  );
  const { pendingMessages: { messages: pendingMessages, cancel: cancelPendingMessage, refresh: refreshPendingMessages } } = useWorkspaceTaskSources();
  // Opening a panel still explicitly reads fresh pending messages in case a
  // change was missed while the socket was unavailable. The owner stays shared.
  useEffect(() => { void refreshPendingMessages(); }, [refreshPendingMessages]);

  // Single-project view keeps only this workspace's waiting messages; the
  // tasks hub (allProjects) shows every conversation's.
  const visiblePendingMessages = useMemo(
    () => (allProjects ? pendingMessages : pendingMessages.filter((message) => message.projectPath === projectPath)),
    [allProjects, pendingMessages, projectPath],
  );

  // Project filter applied in cross-project management mode; empty string means all projects.
  const [projectFilter, setProjectFilter] = useState('');
  // Which form is open: none, creating, or editing one job.
  const [editingJob, setEditingJob] = useState<ScheduledJob | null>(null);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // A failed row action (pause, delete, run) is reported here instead of
  // disappearing into the console, since it leaves the list unchanged.
  const [actionError, setActionError] = useState<string | null>(null);
  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [openHistoryJobId, setOpenHistoryJobId] = useState<string | null>(null);
  // Bumped after "Run now" so the open history refetches and shows the run.
  const [historyToken, setHistoryToken] = useState(0);
  // Preserves the list scroll offset across subview transitions so returning
  // from editing lands back on the card the user tapped.
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const listScrollTopRef = useRef(0);

  const projectNames = useMemo(() => {
    const names: Record<string, string> = {};
    for (const project of projects) {
      if (project.fullPath) names[project.fullPath] = project.displayName;
      if (project.path) names[project.path] = project.displayName;
    }
    return names;
  }, [projects]);

  const temporaryLabel = t('panel.temporaryProject');
  const getProjectLabel = useCallback(
    (path: string) => formatWorkspaceProjectLabel(path, projectNames, temporaryLabel),
    [projectNames, temporaryLabel],
  );

  const projectFilterOptions = useMemo(
    () => (allProjects ? [...new Set(jobs.map((job) => job.projectPath))] : []),
    [allProjects, jobs],
  );

  const filteredJobs = useMemo(
    () => (allProjects && projectFilter
      ? jobs.filter((job) => job.projectPath === projectFilter)
      : jobs),
    [allProjects, jobs, projectFilter],
  );

  const editingProject = useMemo(() => {
    if (!allProjects || !editingJob) {
      return null;
    }
    return projects.find(
      (project) => project.fullPath === editingJob.projectPath || project.path === editingJob.projectPath,
    ) ?? null;
  }, [allProjects, editingJob, projects]);

  const editingProjectId = allProjects ? editingProject?.projectId : projectId;
  const editingSessions = allProjects ? (editingProject?.sessions ?? []) : sessions;
  const editingHasMoreSessions = allProjects ? Boolean(editingProject?.sessionMeta?.hasMore) : hasMoreSessions;

  const openForm = useCallback((job: ScheduledJob | null) => {
    listScrollTopRef.current = listScrollRef.current?.scrollTop ?? 0;
    setEditingJob(job);
    setFormError(null);
    setIsFormOpen(true);
  }, []);

  const closeForm = useCallback(() => {
    setIsFormOpen(false);
    setEditingJob(null);
    setFormError(null);
  }, []);

  const handleSave = useCallback(async (input: ScheduledJobFormInput) => {
    setSaving(true);
    setFormError(null);
    // Exactly one schedule form goes out — a one-off sends runAt, a recurring
    // job sends the expression, and either one replaces the other server-side —
    // and only when the edit really moved it.
    const schedule = !editingJob || scheduleChanged(editingJob, input)
      ? (input.runAt ? { runAt: input.runAt } : { cronExpression: input.cronExpression })
      : {};
    try {
      if (editingJob) {
        const sessionModeChanged = input.sessionMode !== editingJob.sessionMode;
        const nextSessionId = input.sessionMode === 'reuse' ? (input.sessionId ?? null) : null;
        const sessionIdChanged = input.sessionMode === 'reuse' && nextSessionId !== (editingJob.sessionId ?? null);
        const isBoundReuse = input.sessionMode === 'reuse' && Boolean(nextSessionId);
        const providerChanged = !isBoundReuse && input.provider !== editingJob.provider;
        await updateJob(editingJob.id, {
          name: input.name,
          prompt: input.prompt,
          options: input.options,
          ...(providerChanged ? { provider: input.provider } : {}),
          ...schedule,
          timezone: input.timezone,
          ...(sessionModeChanged ? { sessionMode: input.sessionMode } : {}),
          ...(input.sessionMode === 'reuse' && (sessionModeChanged || sessionIdChanged)
            ? { sessionId: nextSessionId }
            : {}),
          ...(input.rotateAfterDays !== undefined ? { rotateAfterDays: input.rotateAfterDays } : {}),
        });
      } else {
        await createJob({
          name: input.name,
          prompt: input.prompt,
          sessionMode: input.sessionMode,
          ...(input.sessionMode === 'reuse' && input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.rotateAfterDays ? { rotateAfterDays: input.rotateAfterDays } : {}),
          provider: input.provider,
          projectPath,
          options: input.options,
          ...schedule,
          timezone: input.timezone,
        });
      }
      closeForm();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }, [closeForm, createJob, editingJob, projectPath, updateJob]);

  const handleToggleEnabled = useCallback(async (job: ScheduledJob) => {
    setActionError(null);
    try {
      await updateJob(job.id, { enabled: !job.enabled });
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [updateJob]);

  const handleRunNow = useCallback(async (job: ScheduledJob) => {
    setActionError(null);
    setRunningJobId(job.id);
    try {
      await runNow(job.id);
      setOpenHistoryJobId(job.id);
      setHistoryToken((token) => token + 1);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunningJobId(null);
    }
  }, [runNow]);

  const handleDelete = useCallback(async (job: ScheduledJob) => {
    setActionError(null);
    try {
      await removeJob(job.id);
      if (openHistoryJobId === job.id) {
        setOpenHistoryJobId(null);
      }
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [openHistoryJobId, removeJob]);

  const handleCancelPendingMessage = useCallback(async (message: ScheduledMessage) => {
    setActionError(null);
    try {
      await cancelPendingMessage(message.id);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [cancelPendingMessage]);

  const isFormView = isFormOpen && Boolean(editingJob || allowCreate);
  const formProjectPath = editingJob?.projectPath ?? projectPath ?? '';

  useLayoutEffect(() => {
    if (!isFormView && listScrollRef.current) {
      listScrollRef.current.scrollTop = listScrollTopRef.current;
    }
  }, [isFormView]);

  if (isFormView) {
    return (
      <ScheduledJobForm
        key={editingJob?.id ?? 'new'}
        projectId={editingProjectId}
        projectPath={formProjectPath}
        sessions={editingSessions}
        hasMoreSessions={editingHasMoreSessions}
        editingJob={editingJob}
        embedded={embedded}
        projectLabel={allProjects && editingJob ? getProjectLabel(editingJob.projectPath) : undefined}
        saving={saving}
        error={formError}
        onSave={(input) => void handleSave(input)}
        onCancel={closeForm}
      />
    );
  }

  return (
    <div ref={listScrollRef} className="h-full overflow-y-auto overscroll-contain p-4">
      <div className={embedded ? 'space-y-4' : 'mx-auto max-w-3xl space-y-4'}>
        {!embedded && (
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Clock className="h-4 w-4 text-muted-foreground" />
                {t('panel.title')}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">{t('panel.description')}</p>
            </div>
            {allowCreate && (
              <button
                type="button"
                onClick={() => openForm(null)}
                className="flex flex-shrink-0 items-center gap-1.5 rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('panel.newJob')}
              </button>
            )}
          </div>
        )}

        {paused && (
          <p className="text-xs text-muted-foreground">{t('panel.paused')}</p>
        )}

        {allProjects && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <select
              aria-label={t('panel.allProjects')}
              value={projectFilter}
              onChange={(event) => setProjectFilter(event.target.value)}
              className="min-w-0 flex-1 truncate rounded-lg border border-border bg-background p-2 sm:max-w-xs"
            >
              <option value="">{t('panel.allProjects')}</option>
              {projectFilter && !projectFilterOptions.includes(projectFilter) && (
                <option value={projectFilter}>{getProjectLabel(projectFilter)}</option>
              )}
              {projectFilterOptions.map((path) => (
                <option key={path} value={path}>{getProjectLabel(path)}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void refresh()}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('runs.refresh')}</span>
            </button>
          </div>
        )}

        {(actionError || error) && (
          <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-500">
            {actionError ?? error}
          </p>
        )}

        {visiblePendingMessages.length > 0 && (
          <ScheduledMessagesSection
            messages={visiblePendingMessages}
            getProjectLabel={allProjects ? getProjectLabel : undefined}
            onOpenSession={onNavigateToMessageSession}
            onCancel={(message) => void handleCancelPendingMessage(message)}
          />
        )}

        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('panel.loading')}
          </div>
        ) : filteredJobs.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
            {allProjects
              ? (projectFilter ? t('panel.noMatches') : t('panel.emptyAll'))
              : t('panel.empty')}
          </div>
        ) : (
          <ScheduledJobList
            jobs={filteredJobs}
            runningJobId={runningJobId}
            openHistoryJobId={openHistoryJobId}
            getProjectLabel={allProjects ? getProjectLabel : undefined}
            onToggleEnabled={(job) => void handleToggleEnabled(job)}
            onRunNow={(job) => void handleRunNow(job)}
            onEdit={openForm}
            onDelete={(job) => void handleDelete(job)}
            onToggleHistory={(job) => {
              setOpenHistoryJobId((current) => (current === job.id ? null : job.id));
              setHistoryToken((token) => token + 1);
            }}
            renderHistory={(job) => (
              <section aria-label={t('runs.title')}>
                <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
                  <h4 className="text-xs font-medium text-muted-foreground">
                    {t('runs.title')}
                  </h4>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setHistoryToken((token) => token + 1)}
                      className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      aria-label={t('runs.refresh')}
                      title={t('runs.refresh')}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setOpenHistoryJobId(null)}
                      className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      aria-label={t('runs.close')}
                      title={t('runs.close')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="max-h-60 overflow-y-auto overscroll-contain">
                  <ScheduledJobRuns
                    jobId={job.id}
                    refreshToken={historyToken}
                    onOpenSession={onNavigateToJobSession
                      ? (sessionId) => onNavigateToJobSession(sessionId, job)
                      : onNavigateToSession}
                  />
                </div>
              </section>
            )}
          />
        )}
      </div>
    </div>
  );
}
