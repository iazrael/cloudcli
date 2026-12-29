import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, GitBranch, Loader2, RotateCcw, Square, X, XCircle } from 'lucide-react';

import { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';
import { api } from '@/shared/api';
import { formatAnyEffortLabel, LLMProviderLogo } from '@/shared/ui';
import type { ExecutionTaskState, ExecutionTaskView } from '@/shared/types';

type ExecutionTaskStripProps = {
  coordinatorSessionId?: string | null;
  onSelectSession?: (sessionId: string) => void;
};

const ACTIVE_STATES = new Set<ExecutionTaskState>(['queued', 'preparing', 'running', 'waiting_approval']);

function formatElapsed(isoStart: string | null, isoEnd?: string | null): string {
  if (!isoStart) return '0s';
  const startedMs = Date.parse(isoStart);
  if (!Number.isFinite(startedMs)) return '0s';
  // Finished tasks freeze at their recorded end instead of ticking with the clock.
  const endMs = isoEnd ? Date.parse(isoEnd) : Date.now();
  const seconds = Math.max(0, Math.floor((endMs - startedMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function stateBadge(state: ExecutionTaskState): { label: string; className: string } {
  switch (state) {
    case 'waiting_approval':
      return { label: 'waiting_approval', className: 'bg-amber-500/20 text-amber-600 dark:text-amber-300 border-amber-500/40' };
    case 'queued':
      return { label: 'queued', className: 'bg-muted text-muted-foreground border-border' };
    case 'preparing':
      return { label: 'preparing', className: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30' };
    case 'running':
      return { label: 'running', className: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30' };
    case 'succeeded':
      return { label: 'succeeded', className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30' };
    case 'failed':
      return { label: 'failed', className: 'bg-destructive/15 text-destructive border-destructive/30' };
    case 'cancelled':
      return { label: 'cancelled', className: 'bg-muted text-muted-foreground border-border' };
    case 'interrupted':
      return { label: 'interrupted', className: 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30' };
  }
}

function StateIcon({ state }: { state: ExecutionTaskState }) {
  if (state === 'waiting_approval' || state === 'interrupted') {
    return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />;
  }
  if (state === 'succeeded') {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />;
  }
  if (state === 'failed') {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />;
  }
  if (ACTIVE_STATES.has(state)) {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-500" />;
  }
  return <XCircle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
}

/**
 * Used by ChatComposer above the input box to surface active worker tasks and
 * `needs_review` callbacks owned by the currently open coordinator session.
 */
export function ExecutionTaskStrip({ coordinatorSessionId, onSelectSession }: ExecutionTaskStripProps) {
  const { t } = useTranslation('common');
  const { t: tChat } = useTranslation('chat');
  const { tasks, needsReviewCallbacks, refresh } = useExecutionTasks({
    coordinatorSessionId,
    enabled: Boolean(coordinatorSessionId),
  });
  // Triggers a lightweight 1s tick while any worker is active so elapsed time stays current.
  const [now, setTick] = useState(Date.now);

  const hasActive = tasks.some((task) => ACTIVE_STATES.has(task.state));
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasActive]);

  // Folds the task list and review callbacks into just the header row: on a
  // phone the expanded strip squeezes the transcript above the keyboard, so
  // the user hides it while composing. Session-scoped, defaults to expanded.
  const [collapsed, setCollapsed] = useState(false);

  // A new task revision becomes visible without an explicit reset.
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  // One-line failure notice for stop/retry/dismiss requests; keeps a rejected
  // call from looking like a silent no-op.
  const [actionError, setActionError] = useState<string | null>(null);
  const keyFor = (task: ExecutionTaskView) => `execution:${coordinatorSessionId}:${task.taskId}:${task.updatedAt}`;
  const visibleTasks = tasks.filter(task => {
    if (ACTIVE_STATES.has(task.state) || task.approval) return true;
    // A succeeded worker is done — it never earns a row here (the old
    // uncleaned-worktree exception kept finished rows stuck above the composer
    // with only an × to clear); merging and cleanup stay in the workspace
    // orchestration tab.
    if (task.state === 'succeeded') return false;
    if (!(task.worktreePath && !task.worktreeCleanedAt) &&
        !(['failed', 'interrupted'].includes(task.state) && now - Date.parse(task.updatedAt) < 86400000)) return false;
    const key = keyFor(task);
    if (hidden.has(key)) return false;
    try { return !localStorage.getItem(key); }
    catch (error) { console.warn('[Execution] Local settings unavailable', error); return true; }
  });
  if (visibleTasks.length === 0 && needsReviewCallbacks.length === 0 && !actionError) {
    return null;
  }

  const runStripAction = async (action: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await action();
      void refresh();
    } catch (error) {
      console.warn('[Execution] Strip action failed', error);
      setActionError(t('execution.actionFailed'));
    }
  };

  const handleCancel = (task: ExecutionTaskView) => runStripAction(() => api.executions.cancel(task.taskId, 'Cancelled from coordinator strip'));
  const handleRetryCallback = (callbackId: string) => runStripAction(() => api.executions.retryCallback(callbackId));
  const handleDismissCallback = (callbackId: string) => runStripAction(() => api.executions.dismissCallback(callbackId));

  return (
    <div
      className="settings-content-enter chat-content-width mx-auto mb-2 rounded-xl border border-sky-500/25 bg-sky-500/[0.04] px-3 py-2 text-xs"
      role="status"
      aria-live="polite"
    >
      {visibleTasks.length > 0 && (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-sky-500/15 pb-1.5">
            <button
              type="button"
              onClick={() => setCollapsed(value => !value)}
              aria-expanded={!collapsed}
              className="flex min-w-0 items-center gap-1 text-left font-medium text-foreground"
            >
              {collapsed
                ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
              <span className="truncate">{t('execution.tasks')} ({visibleTasks.length})</span>
            </button>
            <button
              type="button"
              onClick={() => void refresh()}
              className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t('execution.refresh')}
            </button>
          </div>
          {!collapsed && <div className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
            {visibleTasks.map((task) => {
              const badge = stateBadge(task.state);
              const isActive = ACTIVE_STATES.has(task.state);
              return (
                <div
                  key={task.taskId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/60 px-2 py-1.5"
                >
                  <button
                    type="button"
                    onClick={() => task.workerSessionId && onSelectSession?.(task.workerSessionId)}
                    disabled={!task.workerSessionId || !onSelectSession}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left hover:underline disabled:no-underline"
                  >
                    <StateIcon state={task.state} />
                    <span className="inline-flex shrink-0 items-center justify-center" title={task.provider}>
                      <LLMProviderLogo provider={task.provider} className="h-3.5 w-3.5 shrink-0" />
                    </span>
                    <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={task.model}>
                      {task.effort ? `${task.model} · ${formatAnyEffortLabel(tChat, task.effort)}` : task.model}
                    </span>
                    {task.worktreeBranch && (
                      <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[11px] text-muted-foreground">
                        <GitBranch className="h-3 w-3 shrink-0" />
                        <span className="truncate">{task.worktreeBranch}</span>
                      </span>
                    )}
                    <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}>
                      {t(`execution.${badge.label}`)}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {formatElapsed(task.startedAt ?? task.createdAt, isActive ? null : (task.endedAt ?? task.updatedAt))}
                    </span>
                    {!isActive && !task.approval && (
                      <button aria-label={t('execution.dismiss')} onClick={() => {
                        const key = keyFor(task);
                        setHidden(previous => new Set(previous).add(key));
                        try { localStorage.setItem(key, '1'); }
                        catch (error) { console.warn('[Execution] Cannot persist dismissal', error); }
                      }}><X className="h-3.5 w-3.5" /></button>
                    )}
                    {isActive && (
                      <button
                        type="button"
                        onClick={() => void handleCancel(task)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-destructive hover:bg-destructive/10"
                      >
                        <Square className="h-2.5 w-2.5 fill-current" />
                        <span>{t('execution.stop')}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>}
        </>
      )}

      {needsReviewCallbacks.length > 0 && (!collapsed || visibleTasks.length === 0) && (
        <div className={`${visibleTasks.length > 0 ? 'mt-2 border-t border-amber-500/20 pt-2' : ''} space-y-1.5`}>
          {needsReviewCallbacks.map((cb) => (
            <div
              key={cb.callbackId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-amber-800 dark:text-amber-200"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate text-[11px]">
                  {t('execution.review')}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleRetryCallback(cb.callbackId)}
                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-background/80 px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-background"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>{t('execution.retry')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDismissCallback(cb.callbackId)}
                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-background/60 hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                  <span>{t('execution.dismiss')}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {actionError && <p className="mt-1.5 text-[11px] text-destructive" role="alert">{actionError}</p>}
    </div>
  );
}
