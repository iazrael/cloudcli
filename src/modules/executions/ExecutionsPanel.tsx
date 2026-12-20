import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitBranch, GitMerge, Play, RefreshCw, Square, Trash2 } from 'lucide-react';

import { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';
import { api } from '@/shared/api';
import type { ExecutionTaskView, ExecutionProviderCapability, ProviderModelOption } from '@/shared/types';

type ExecutionsPanelProps = {
  managementOnly?: boolean;
  projectPath?: string | null;
  onSelectSession?: (sessionId: string) => void;
};

/** Used by WorkspaceMain to display and control orchestration tasks for the selected project. */
export function ExecutionsPanel({ projectPath, onSelectSession, managementOnly = false }: ExecutionsPanelProps) {
  const { t } = useTranslation('common');
  const { tasks, needsReviewCallbacks, isLoading, refresh } = useExecutionTasks({
    projectPath,
    enabled: managementOnly || Boolean(projectPath),
    allProjects: managementOnly,
  });
  // The selected engine determines the model catalog for this draft.
  const [provider, setProvider] = useState('');
  // Only installed engines supporting worker turns may receive a task.
  const [engines, setEngines] = useState<ExecutionProviderCapability[]>([]);
  // Empty selections delegate the model and effort defaults to the Worker runtime.
  const [model, setModel] = useState('');
  // An explicit effort applies only to the current model.
  const [effort, setEffort] = useState('');
  // Execution capabilities list model IDs only. The provider catalog supplies per-model effort levels.
  const [catalog, setCatalog] = useState<ProviderModelOption[] | null>(null);
  const engine = engines.find(item => item.provider === provider);
  const defaultModel = engine?.defaultModel || engine?.models[0];
  const levels = catalog?.find(item => item.value === (model || defaultModel))?.effort?.values ?? [];
  // Branch deletion requires an explicit choice per task.
  const [deletions, setDeletions] = useState<Record<string, boolean>>({});
  // Stores the last action feedback or error message surfaced to the operator.
  const [feedback, setFeedback] = useState<string | null>(null);
  useEffect(() => {
    if (managementOnly) return;
    let current = true;
    void api.executions.capabilities().then(async response => {
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.json() as { providers: ExecutionProviderCapability[] };
      if (!current) return;
      const available = data.providers.filter(item => item.installed && item.supportsTaskExecution);
      setEngines(available);
      setProvider(available[0]?.provider ?? '');
      setModel('');
      setEffort('');
    }).catch(error => {
      console.warn('[Execution] Could not load engines', error);
      if (current) setFeedback('execution.loadError');
    });
    return () => { current = false; };
  }, [managementOnly]);
  useEffect(() => {
    if (!provider || managementOnly) return;
    let current = true;
    void api.providers.models(provider).then(async response => {
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json();
      if (!body.success || !Array.isArray(body.data?.models?.OPTIONS)) throw new Error('Invalid model catalog');
      if (current) setCatalog(body.data.models.OPTIONS);
    }).catch(error => {
      if (!current) return;
      console.warn('[Execution] Could not load reasoning levels', error);
      setCatalog([]);
      setFeedback('execution.catalogError');
    });
    return () => { current = false; };
  }, [provider, managementOnly]);

  // Stores the prompt text typed in the manual dispatch form.
  const [prompt, setPrompt] = useState('');
  // Approval ids whose approve/reject request is in flight; the matching decision buttons stay disabled until it settles.
  const [busyApprovals, setBusyApprovals] = useState<string[]>([]);
  // Tracks which taskId is currently executing a merge/cleanup/cancel action.
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const handleDispatch = async () => {
    if (!projectPath || !prompt.trim()) return;
    setFeedback(null);
    try {
      const response = await api.executions.dispatch({
        requestId: `ui-${Date.now()}`,
        provider,
        ...(model && { model }),
        ...(effort && { effort }),
        prompt: prompt.trim(),
        projectPath,
        workspaceMode: 'worktree',
      });
      if (!response.ok) {
        const err = await response.json() as { error?: string };
        setFeedback(err.error ?? t('execution.dispatchFailed'));
        return;
      }
      setPrompt('');
      setFeedback(t('execution.submitted'));
      void refresh();
    } catch (error) {
      console.warn('[Execution] Dispatch failed', error);
      setFeedback(t('execution.dispatchFailed'));
    }
  };

  const runTaskAction = async (task: ExecutionTaskView, action: 'cancel' | 'merge' | 'cleanup' | 'force' | 'confirm' | 'approve' | 'reject') => {
    const deleteBranch = Boolean(deletions[task.taskId]);
    if (action === 'confirm' && !window.confirm(t('execution.stopCheck'))) return;
    if (action === 'force' && !window.confirm(t('execution.forceCheck'))) return;
    if (['merge', 'cleanup', 'force'].includes(action) && deleteBranch &&
        !window.confirm(t('execution.deleteCheck', { branch: task.worktreeBranch }))) return;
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

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      <div className="border-b border-border px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="min-w-0 truncate text-sm font-semibold">{t('execution.heading')}</h2>
          <button
            type="button"
            onClick={() => void refresh()}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>{t('execution.refresh')}</span>
          </button>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t('execution.description')}
        </p>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {managementOnly ? <p className="text-xs">{t('execution.paused')}</p> : (
        <section className="rounded-xl border border-border bg-card p-3">
          <div className="mb-2 text-xs font-medium text-foreground">{t('execution.manual')}</div>
          <div className="mb-2 grid grid-cols-2 gap-2 text-xs text-muted-foreground sm:grid-cols-[1fr_2fr_1fr]">
            <label className="flex min-w-0 flex-col gap-1">
              {t('execution.engine')}
              <select
                aria-label={t('execution.engine')}
                value={provider}
                onChange={event => {
                  setProvider(event.target.value);
                  setModel('');
                  setEffort('');
                  setCatalog(null);
                  setFeedback(null);
                }}
                className="min-w-0 rounded-lg border border-border bg-background px-2 py-2 text-foreground"
              >
                {engines.map(({ provider: name }) => (
                  <option key={name} value={name}>{t(`execution.${name === 'antigravity' ? 'agy' : name}`, name)}</option>
                ))}
              </select>
            </label>
            <label className="col-span-2 row-start-2 flex min-w-0 flex-col gap-1 sm:col-span-1 sm:row-auto">
              {t('execution.model')}
              <select
                aria-label={t('execution.model')}
                value={model}
                disabled={!engine?.models.length}
                onChange={event => {
                  setModel(event.target.value);
                  setEffort('');
                }}
                className="min-w-0 rounded-lg border border-border bg-background px-2 py-2 text-foreground"
              >
                <option value="">{t('execution.defaultOption')}{defaultModel && ` · ${defaultModel}`}</option>
                {engine?.models.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1">
              {t('execution.effort')}
              <select
                aria-label={t('execution.effort')}
                value={effort}
                disabled={!levels.length}
                onChange={event => setEffort(event.target.value)}
                className="min-w-0 rounded-lg border border-border bg-background px-2 py-2 text-foreground disabled:opacity-60"
              >
                <option value="">{t('execution.defaultOption')}</option>
                {levels.map(({ value }) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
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
              disabled={!provider || !projectPath || !prompt.trim()}
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{t('execution.dispatch')}</span>
            </button>
          </div>
        </section>)}
          {feedback && (
            <p className="mt-2 text-xs text-muted-foreground">{feedback === 'execution.loadError' || feedback === 'execution.catalogError' ? t(feedback) : feedback}</p>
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
              const canMutate = !task.approval && isTerminal && task.stopConfirmed && task.worktreePath && task.workspaceMode === 'worktree' && !task.worktreeCleanedAt;
              return (
                <div key={task.taskId} className="rounded-xl border border-border bg-card p-3 text-xs">
                  <p className="mb-2 truncate text-sm font-medium" title={task.promptPreview}>{task.promptPreview}</p>
                  {managementOnly && <p className="mb-2 break-all">{task.projectPath}</p>}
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
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase">{task.provider} · {task.model}</span>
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
