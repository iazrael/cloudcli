import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitBranch, GitMerge, Play, RefreshCw, Square, Trash2 } from 'lucide-react';

import { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';
import { api } from '@/shared/api';
import type { ExecutionTaskView } from '@/shared/types';

type ExecutionsPanelProps = {
  projectPath?: string | null;
  onSelectSession?: (sessionId: string) => void;
};

/** Used by WorkspaceMain to display and control orchestration tasks for the selected project. */
export function ExecutionsPanel({ projectPath, onSelectSession }: ExecutionsPanelProps) {
  const { t } = useTranslation('common');
  const { tasks, needsReviewCallbacks, isLoading, refresh } = useExecutionTasks({
    projectPath,
    enabled: Boolean(projectPath),
  });
  // Controls the inline dispatch form draft for quick manual worker creation.
  const [provider, setProvider] = useState<'zcode' | 'codex' | 'claude' | 'antigravity' | 'opencode'>('zcode');
  // Stores the prompt text typed in the manual dispatch form.
  const [prompt, setPrompt] = useState('');
  // Stores the last action feedback or error message surfaced to the operator.
  const [feedback, setFeedback] = useState<string | null>(null);
  // Tracks which taskId is currently executing a merge/cleanup/cancel action.
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const handleDispatch = async () => {
    if (!projectPath || !prompt.trim()) return;
    setFeedback(null);
    const response = await api.executions.dispatch({
      requestId: `ui-${Date.now()}`,
      provider,
      prompt: prompt.trim(),
      projectPath,
      workspaceMode: 'worktree',
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({})) as { error?: string };
      setFeedback(err.error ?? t('execution.dispatchFailed'));
      return;
    }
    setPrompt('');
    setFeedback(t('execution.submitted'));
    void refresh();
  };

  const runTaskAction = async (task: ExecutionTaskView, action: 'cancel' | 'merge' | 'cleanup') => {
    setBusyTaskId(task.taskId);
    setFeedback(null);
    try {
      const response = action === 'cancel'
        ? await api.executions.cancel(task.taskId, 'Cancelled from executions panel')
        : action === 'merge'
          ? await api.executions.merge(task.taskId, { removeAfterMerge: true, deleteBranch: false })
          : await api.executions.cleanup(task.taskId, { deleteBranch: false });
      const payload = await response.json().catch(() => ({})) as { error?: string; outcome?: string };
      if (!response.ok) {
        setFeedback(payload.error ?? t('execution.actionFailed'));
      } else {
        setFeedback(action === 'merge' && payload.outcome === 'merged_cleanup_failed' ? t('execution.cleanupFailed') : t('execution.done'));
      }
      void refresh();
    } finally {
      setBusyTaskId(null);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold">{t('execution.heading')}</h2>
          <p className="text-xs text-muted-foreground">
            {t('execution.description')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>{t('execution.refresh')}</span>
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <section className="rounded-xl border border-border bg-card p-3">
          <div className="mb-2 text-xs font-medium text-foreground">{t('execution.manual')}</div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <select
              value={provider}
              onChange={(event) => setProvider(event.target.value as typeof provider)}
              className="rounded-lg border border-border bg-background px-2.5 py-2 text-xs"
            >
              <option value="zcode">{t('execution.zcode')}</option>
              <option value="opencode">{t('execution.opencode')}</option>
              <option value="codex">{t('execution.codex')}</option>
              <option value="claude">{t('execution.claude')}</option>
              <option value="antigravity">{t('execution.agy')}</option>
            </select>
            <input
              type="text"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t('execution.prompt')}
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-xs"
            />
            <button
              type="button"
              onClick={() => void handleDispatch()}
              disabled={!projectPath || !prompt.trim()}
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{t('execution.dispatch')}</span>
            </button>
          </div>
          {feedback && (
            <p className="mt-2 text-xs text-muted-foreground">{feedback}</p>
          )}
        </section>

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
                      onClick={() => void api.executions.retryCallback(cb.callbackId).then(refresh)}
                      className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
                    >
                      {t('execution.retry')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void api.executions.dismissCallback(cb.callbackId).then(refresh)}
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
          {tasks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
              {t('execution.empty')}
            </div>
          ) : (
            tasks.map((task) => {
              const isBusy = busyTaskId === task.taskId;
              const isTerminal = ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.state);
              const canMutate = isTerminal && task.stopConfirmed && task.workspaceMode === 'worktree' && !task.worktreeCleanedAt;
              return (
                <div key={task.taskId} className="rounded-xl border border-border bg-card p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase">{task.provider}</span>
                      <span className="font-medium">{t(`execution.${task.state}`)}</span>
                      <span className="text-muted-foreground">
                        {task.stopConfirmed ? t('execution.confirmed') : t('execution.unconfirmed')}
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
                          onClick={() => onSelectSession(task.workerSessionId!)}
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
                      {canMutate && (
                        <>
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
                    </div>
                  </div>
                  {isTerminal && task.stopConfirmed && task.workerSessionId && !task.worktreeCleanedAt && (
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
                  {task.summary && (
                    <div className="mt-2 space-y-1 rounded-lg bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
                      <div>
                        HEAD: {task.summary.headCommitSha?.slice(0, 8) ?? '-'}
                        {' · '}{t('execution.commits')} {task.summary.commitsAhead == null ? '—' : `+${task.summary.commitsAhead}`}
                        {' · '}{t('execution.changes')} {task.summary.uncommittedFilesCount ?? '—'}
                      </div>
                      {task.summary.diffStat && (
                        <pre className="max-h-24 overflow-auto whitespace-pre-wrap">{task.summary.diffStat}</pre>
                      )}
                    </div>
                  )}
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
  );
}
