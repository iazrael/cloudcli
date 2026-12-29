import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, GitBranch, GitMerge, X, RefreshCw, Square, Trash2 } from 'lucide-react';

import { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';
import { api } from '@/shared/api';
import { formatAnyEffortLabel, LLMProviderLogo, useConfirmDialog } from '@/shared/ui';
import { formatWorkspaceProjectLabel } from '@/shared/utils';
import type { ExecutionTaskView, Project } from '@/shared/types';

type ExecutionsPanelProps = {
  projectPath?: string | null;
  onSelectSession?: (sessionId: string, task?: ExecutionTaskView) => void;
};

/** Used by WorkspaceMain to display and control orchestration tasks for the selected project. */
export function ExecutionsPanel(props: ExecutionsPanelProps) {
  const feed = useExecutionTasks({ projectPath: props.projectPath, enabled: Boolean(props.projectPath) });
  return <ExecutionTaskPanel {...props} feed={feed} />;
}

type TaskPanelProps = ExecutionsPanelProps & {
  feed: ReturnType<typeof useExecutionTasks>;
  /** Enables cross-project filters and workspace labels without requiring a built-in dialog header. */
  managementMode?: boolean;
  /** Renders the panel's own top header bar; defaults to true when `onClose` is provided. */
  showHeader?: boolean;
  /** Optional registered projects from a parent (e.g. Sidebar) so cross-project labels avoid an extra projects fetch. */
  projects?: Project[];
  paused?: boolean;
  onClose?: () => void;
};

/** Used by ExecutionsPanel (single project) and the sidebar's global Tasks Hub (cross-project management). */
export function ExecutionTaskPanel({
  onSelectSession,
  feed,
  managementMode,
  showHeader,
  projects,
  paused,
  onClose,
}: TaskPanelProps) {
  const { t } = useTranslation('common');
  const { t: tChat } = useTranslation('chat');
  const managementOnly = managementMode ?? Boolean(onClose);
  const renderHeader = showHeader ?? Boolean(onClose);
  const { tasks, needsReviewCallbacks, isLoading, refresh } = feed;
  // In-app replacement for window.confirm: every destructive action in this
  // panel awaits `confirm(...)` and renders the returned `dialog` element.
  const { confirm, dialog } = useConfirmDialog();
  // Global filters apply to the same snapshot as the sidebar badge.
  const [filters, setFilters] = useState({ projectPath: '', provider: '', state: '' });
  // Fallback project display-name map fetched when a caller omits `projects`.
  const [fetchedProjectNames, setFetchedProjectNames] = useState<Record<string, string>>({});
  const providedProjectNames = useMemo(() => {
    if (!projects) return null;
    const names: Record<string, string> = {};
    for (const project of projects) {
      if (project.fullPath) names[project.fullPath] = project.displayName;
      if (project.path) names[project.path] = project.displayName;
    }
    return names;
  }, [projects]);
  const projectNames = providedProjectNames ?? fetchedProjectNames;
  const visibleTasks = tasks.filter(task =>
    (!filters.projectPath || filters.projectPath === task.projectPath)
    && (!filters.provider || filters.provider === task.provider)
    && (!filters.state || filters.state === (task.approval ? 'waiting_approval' : task.state)));
  useEffect(() => {
    if (!managementOnly || projects) return;
    let current = true;
    void api.projects().then(async (response) => {
      if (!response.ok) return;
      const body = await response.json() as { data?: Project[] };
      if (!current || !Array.isArray(body.data)) return;
      const names: Record<string, string> = {};
      for (const project of body.data) {
        const key = project.fullPath || project.path;
        if (key) names[key] = project.displayName;
      }
      setFetchedProjectNames(names);
    }).catch((error) => {
      console.warn('[Execution] Could not load project display names', error);
    });
    return () => { current = false; };
  }, [managementOnly, projects]);
  // Branch deletion requires an explicit choice per task.
  const [deletions, setDeletions] = useState<Record<string, boolean>>({});
  // Stores the last action feedback or error message surfaced to the operator.
  const [feedback, setFeedback] = useState<string | null>(null);
  // Approval ids whose approve/reject request is in flight; the matching decision buttons stay disabled until it settles.
  const [busyApprovals, setBusyApprovals] = useState<string[]>([]);
  // Tracks which taskId is currently executing a merge/cleanup/cancel action.
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  // True while the bulk finished-record sweep is in flight; disables the button until it settles.
  const [busyRecordSweep, setBusyRecordSweep] = useState(false);
  // Tracks which task cards have their git diff stat list expanded; collapsed by default.
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});

  // The pending-callback retry/dismiss buttons are fire-and-forget; a failed
  // request reaches the operator through the same feedback line as task actions.
  const runCallbackAction = async (callbackId: string, action: (id: string) => Promise<Response>) => {
    try {
      await action(callbackId);
      void refresh();
    } catch (error) {
      console.warn('[Execution] Callback action failed', error);
      setFeedback(t('execution.actionFailed'));
    }
  };

  const runTaskAction = async (task: ExecutionTaskView, action: 'cancel' | 'merge' | 'cleanup' | 'force' | 'confirm' | 'approve' | 'reject' | 'removeRecord') => {
    const deleteBranch = Boolean(deletions[task.taskId]);
    if (action === 'confirm' && !(await confirm({ title: t('execution.stopCheck'), danger: true }))) return;
    if (action === 'removeRecord' && !(await confirm({ title: t('execution.removeRecordCheck'), danger: true }))) return;
    if (action === 'force' && !(await confirm({ title: t('execution.forceCheck'), danger: true }))) return;
    if (['merge', 'cleanup', 'force'].includes(action) && deleteBranch &&
        !(await confirm({ title: t('execution.deleteCheck', { branch: task.worktreeBranch }), danger: true }))) return;
    const approvalId = action === 'approve' || action === 'reject' ? task.approval?.id : undefined;
    if (approvalId) setBusyApprovals(ids => [...ids, approvalId]);
    else setBusyTaskId(task.taskId);
    setFeedback(null);
    try {
      let response: Response;
      switch (action) {
        case 'approve':
        case 'reject':
          if (!task.approval) return;
          response = await api.executions.approve(task.taskId, task.approval.id, action === 'approve');
          break;
        case 'confirm':
          response = await api.executions.confirmStopped(task.taskId);
          break;
        case 'removeRecord':
          response = await api.executions.deleteRecord(task.taskId);
          break;
        case 'cancel':
          response = await api.executions.cancel(task.taskId, 'Cancelled from executions panel');
          break;
        case 'merge':
          response = await api.executions.merge(task.taskId, { removeAfterMerge: true, deleteBranch });
          break;
        default:
          response = await api.executions.cleanup(task.taskId, { deleteBranch, confirmDelete: deleteBranch, force: action === 'force' });
      }
      const payload = await response.json() as { error?: string; outcome?: string };
      if (response.ok && action === 'merge' && payload.outcome !== 'merged' && payload.outcome !== 'merged_cleanup_failed') {
        throw new Error('Missing or unknown merge outcome');
      }
      if (!response.ok) {
        setFeedback(payload.error ?? t('execution.actionFailed'));
      } else {
        setFeedback(action === 'merge' && payload.outcome === 'merged_cleanup_failed' ? t('execution.cleanupFailed') : t('execution.done'));
      }
      void refresh();
    } catch (error) {
      console.warn('[Execution] Task action failed', error);
      setFeedback(t('execution.actionFailed'));
    } finally {
      if (approvalId) setBusyApprovals(ids => ids.filter(id => id !== approvalId));
      else setBusyTaskId(null);
    }
  };

  const handleCleanupRecords = async () => {
    if (!(await confirm({ title: t('execution.cleanupRecordsCheck'), danger: true }))) return;
    setBusyRecordSweep(true);
    setFeedback(null);
    try {
      const response = await api.executions.cleanupRecords();
      const payload = await response.json() as { removed?: number; failed?: number; skipped?: number; error?: string };
      if (!response.ok) {
        setFeedback(payload.error ?? t('execution.actionFailed'));
        return;
      }
      const removed = payload.removed ?? 0;
      const failed = payload.failed ?? 0;
      const skipped = payload.skipped ?? 0;
      if (failed > 0) {
        setFeedback(t('execution.recordsClearedPartial', { count: removed, failed }));
      } else if (removed === 0 && skipped > 0) {
        setFeedback(t('execution.recordsBlocked', { count: skipped }));
      } else if (skipped > 0) {
        setFeedback(t('execution.recordsClearedSkipped', { count: removed, skipped }));
      } else {
        setFeedback(t('execution.recordsCleared', { count: removed }));
      }
      void refresh();
    } catch (error) {
      console.warn('[Execution] Record cleanup failed', error);
      setFeedback(t('execution.actionFailed'));
    } finally {
      setBusyRecordSweep(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      {dialog}
      {renderHeader && (
        <div className="border-b border-border px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            {onClose && (
              <button type="button" className="rounded-lg p-2 hover:bg-accent" onClick={onClose} aria-label={t('buttons.close')}>
                <X className="h-4 w-4" />
              </button>
            )}
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t('execution.heading')}</h2>
            <button
              type="button"
              onClick={() => void refresh()}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>{t('execution.refresh')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Mirror the ScheduledJobsPanel workspace-tab layout: the block scroll container
          stretches full width and the inner div carries the PC-only centered cap.
          Putting `mx-auto max-w-3xl` on the flex item itself disables stretch
          (cross-axis auto margins) and shrink-wraps the column on mobile. */}
      <div className="flex-1 overflow-y-auto overscroll-contain p-4">
        <div className={`space-y-4 ${managementOnly ? '' : 'mx-auto max-w-3xl'}`}>
          {managementOnly && (
            <>
              {paused && <p className="text-xs text-muted-foreground">{t('execution.paused')}</p>}
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
                {([
                  ['projectPath', 'allProjects', [...new Set(tasks.map(task => task.projectPath))]],
                  ['provider', 'allEngines', [...new Set(tasks.map(task => task.provider))]],
                  ['state', 'allStates', ['waiting_approval', 'running', 'queued', 'preparing', 'succeeded', 'failed', 'cancelled', 'interrupted']],
                ] as const).map(([key, label, options]) => (
                  <select key={key} aria-label={t(`execution.${label}`)} value={filters[key]}
                    className="min-w-0 truncate rounded-lg border border-border bg-background p-2 first:col-span-2 sm:first:col-span-1"
                    onChange={event => setFilters({ ...filters, [key]: event.target.value })}>
                    <option value="">{t(`execution.${label}`)}</option>
                    {filters[key] && !(options as readonly string[]).includes(filters[key]) && (
                      <option value={filters[key]}>
                        {key === 'projectPath' ? formatWorkspaceProjectLabel(filters[key], projectNames, t('execution.temporaryProject')) : filters[key]}
                      </option>
                    )}
                    {options.map(value => <option key={value} value={value}>
                      {key === 'state' ? t(`execution.${value}`)
                        : key === 'projectPath' ? formatWorkspaceProjectLabel(value, projectNames, t('execution.temporaryProject'))
                          : value}
                    </option>)}
                  </select>
                ))}
              </div>
              {tasks.length >= 50 && <p className="text-xs text-muted-foreground">{t('execution.recent')}</p>}
            </>
          )}
          {feed.loadFailed && <p role="alert" className="text-sm text-destructive">{t('execution.loadError')}</p>}
          {feedback && (
            <p className="mt-2 text-xs text-muted-foreground">{feedback}</p>
          )}

          {needsReviewCallbacks.length > 0 && (
            <section className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
              <div className="mb-2 text-xs font-medium text-amber-800 dark:text-amber-200">
                {t('execution.pending')} ({needsReviewCallbacks.length})
              </div>
              <div className="space-y-2">
                {needsReviewCallbacks.map((cb) => (
                  <div key={cb.callbackId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/70 px-3 py-2 text-xs">
                    <span className="font-mono text-[11px]">{cb.callbackId}</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void runCallbackAction(cb.callbackId, api.executions.retryCallback)}
                        className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
                      >
                        {t('execution.retry')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void runCallbackAction(cb.callbackId, api.executions.dismissCallback)}
                        className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                      >
                        {t('execution.dismiss')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              {!managementOnly && <h3 className="text-sm font-medium">{t('execution.history')}</h3>}
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                {!renderHeader && (
                  <button
                    type="button"
                    onClick={() => void refresh()}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-2 py-1 text-xs hover:bg-accent"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                    <span>{t('execution.refresh')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={busyRecordSweep}
                  onClick={() => void handleCleanupRecords()}
                  className="rounded-lg border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
                >
                  {t('execution.cleanupRecords')}
                </button>
              </div>
            </div>
            {visibleTasks.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
                {t(managementOnly ? 'execution.noMatches' : 'execution.empty')}
              </div>
            ) : (
              visibleTasks.map((task) => {
                const isBusy = busyTaskId === task.taskId;
                const isTerminal = ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.state);
                const canMutate = !task.approval && isTerminal && task.stopConfirmed && task.worktreePath && task.workspaceMode === 'worktree' && !task.worktreeCleanedAt;
                // Server-enforced gate mirrored here: with no live worktree left, the only remaining action is removing the record.
                const canRemoveRecord = !task.approval && isTerminal && task.stopConfirmed && !canMutate;
                return (
                  <div key={task.taskId} className="rounded-xl border border-border bg-card p-3 text-xs">
                    <p className="mb-2 truncate text-sm font-medium" title={task.promptPreview}>{task.promptPreview}</p>
                    {managementOnly && (
                      <p className="mb-2 break-all text-muted-foreground" title={task.projectPath}>
                        {formatWorkspaceProjectLabel(task.projectPath, projectNames, t('execution.temporaryProject'))}
                      </p>
                    )}
                    {task.approval && (
                      <div className="mb-2 rounded-lg bg-amber-500/10 p-3">
                        <strong>{t('execution.waiting_approval')} · {task.approval.action}</strong>
                        <pre className="my-2 whitespace-pre-wrap break-all">{task.approval.details}</pre>
                        <button disabled={busyApprovals.includes(task.approval.id)} className="mr-2 rounded border px-2 py-1" onClick={() => void runTaskAction(task, 'approve')}>{t('execution.approve')}</button>
                        <button disabled={busyApprovals.includes(task.approval.id)} className="rounded border px-2 py-1" onClick={() => void runTaskAction(task, 'reject')}>{t('execution.reject')}</button>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="inline-flex items-center gap-1.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase"
                          title={`${task.provider} · ${task.model}`}
                        >
                          <LLMProviderLogo provider={task.provider} className="h-3.5 w-3.5 shrink-0" />
                          <span>{task.model}{task.effort ? ` · ${formatAnyEffortLabel(tChat, task.effort)}` : ''}</span>
                        </span>
                        {/* stopConfirmed is an internal safety gate, not copy: only signal it visually when a
                            finished task was never verified (server restarted mid-run, orphan process risk). */}
                        <span className={`font-medium ${isTerminal && !task.stopConfirmed ? 'text-amber-500' : ''}`}>
                          {t(`execution.${task.state}`)}
                        </span>
                        {task.worktreeBranch && (
                          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                            <GitBranch className="h-3 w-3" />
                            {task.worktreeBranch}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {task.workerSessionId && onSelectSession && (
                          <button
                            type="button"
                            onClick={() => onSelectSession(task.workerSessionId!, task)}
                            className="rounded border border-border px-2 py-1 hover:bg-accent"
                          >
                            {t('execution.view')}
                          </button>
                        )}
                        {!isTerminal && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void runTaskAction(task, 'cancel')}
                            className="inline-flex items-center gap-1 rounded border border-destructive/30 px-2 py-1 text-destructive hover:bg-destructive/10 disabled:opacity-50"
                          >
                            <Square className="h-3 w-3 fill-current" />
                            <span>{t('execution.stop')}</span>
                          </button>
                        )}
                        {!task.approval && task.state === 'interrupted' && !task.stopConfirmed && (
                          <button disabled={isBusy} className="rounded border px-2 py-1" onClick={() => void runTaskAction(task, 'confirm')}>{t('execution.verify')}</button>
                        )}
                        {canMutate && (
                          <>
                            <label className="flex w-full items-center gap-1 sm:w-auto">
                              <input type="checkbox" checked={Boolean(deletions[task.taskId])}
                                onChange={event => setDeletions({ ...deletions, [task.taskId]: event.target.checked })} />
                              {t('execution.deleteBranch')}
                            </label>
                            <button className="rounded border px-2 py-1 text-destructive" disabled={isBusy}
                              onClick={() => void runTaskAction(task, 'force')}>{t('execution.force')}</button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void runTaskAction(task, 'merge')}
                              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 hover:bg-accent disabled:opacity-50"
                            >
                              <GitMerge className="h-3 w-3" />
                              <span>{t('execution.merge')}</span>
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void runTaskAction(task, 'cleanup')}
                              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
                            >
                              <Trash2 className="h-3 w-3" />
                              <span>{t('execution.cleanup')}</span>
                            </button>
                          </>
                        )}
                        {canRemoveRecord && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void runTaskAction(task, 'removeRecord')}
                            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>{t('execution.removeRecord')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                    {!task.approval && !managementOnly && isTerminal && task.stopConfirmed && task.workerSessionId && !task.worktreeCleanedAt && (
                      <form
                        className="mt-2 flex gap-2"
                        onSubmit={async (event) => {
                          event.preventDefault();
                          const form = event.currentTarget;
                          const instruction = String(new FormData(form).get('prompt') ?? '').trim();
                          if (!instruction || busyTaskId) return;
                          setBusyTaskId(task.taskId);
                          setFeedback(null);
                          try {
                            const response = await api.executions.continueTask(task.taskId, {
                              requestId: `ui-${Date.now()}`,
                              prompt: instruction,
                            });
                            if (!response.ok) {
                              const body = await response.json() as { error?: string };
                              setFeedback(body.error ?? t('execution.actionFailed'));
                              return;
                            }
                            form.reset();
                            setFeedback(t('execution.submitted'));
                            void refresh();
                          } catch (error) {
                            console.warn('[ExecutionsPanel] Could not continue task', error);
                            setFeedback(t('execution.actionFailed'));
                          } finally {
                            setBusyTaskId(null);
                          }
                        }}
                      >
                        <input
                          name="prompt"
                          disabled={isBusy}
                          placeholder={t('execution.followUp')}
                          aria-label={t('execution.followUp')}
                          className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1"
                        />
                        <button type="submit" disabled={Boolean(busyTaskId)} className="rounded border border-border px-2 py-1 hover:bg-accent">
                          {t('execution.continue')}
                        </button>
                      </form>
                    )}
                    {task.summary && (() => {
                      const diffStat = task.summary.diffStat?.trim();
                      const isExpanded = Boolean(expandedDiffs[task.taskId]);
                      const summaryLine = (
                        <>
                          HEAD: {task.summary.headCommitSha?.slice(0, 8) ?? '-'}
                          {' · '}{t('execution.commits')} {task.summary.commitsAhead == null ? '—' : `+${task.summary.commitsAhead}`}
                          {' · '}{t('execution.changes')} {task.summary.uncommittedFilesCount ?? '—'}
                        </>
                      );
                      if (!diffStat) {
                        return (
                          <div className="mt-2 rounded-lg bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
                            {summaryLine}
                          </div>
                        );
                      }
                      return (
                        <div className="mt-2 rounded-lg border border-border/50 bg-muted/40 font-mono text-[11px] text-muted-foreground">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => setExpandedDiffs((previous) => ({ ...previous, [task.taskId]: !previous[task.taskId] }))}
                            className="flex w-full items-center gap-1.5 rounded-lg p-2 text-left transition-colors hover:text-foreground"
                          >
                            <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${isExpanded ? 'rotate-90' : ''}`} />
                            <span className="min-w-0 truncate">{summaryLine}</span>
                          </button>
                          {isExpanded && (
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap border-t border-border/50 px-2 py-1.5">
                              {task.summary.diffStat}
                            </pre>
                          )}
                        </div>
                      );
                    })()}
                    {task.error && (
                      <p className="mt-2 text-[11px] text-destructive">{task.error}</p>
                    )}
                  </div>
                );
              })
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
