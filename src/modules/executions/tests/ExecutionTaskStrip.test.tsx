import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { ExecutionTaskStrip } from '@/modules/executions/ExecutionTaskStrip';
import { api } from '@/shared/api';

vi.mock('react-i18next', async () => {
  const { execution } = await import('@/modules/i18n/locales/zh-CN/common.json');
  return { useTranslation: () => ({ t: (key: string) => execution[key.split('.')[1] as keyof typeof execution] }) };
});

vi.mock('@/shared/api', () => ({
  api: {
    executions: {
      list: vi.fn(),
      callbacks: vi.fn(),
      cancel: vi.fn(),
      retryCallback: vi.fn(),
      dismissCallback: vi.fn(),
    },
  },
}));

describe('ExecutionTaskStrip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders active workers with waiting_approval badge and handles stop + needs_review retry/dismiss', async () => {
    vi.mocked(api.executions.list).mockResolvedValue({
      ok: true,
      json: async () => ({
        tasks: [
          {
            taskId: 't-1',
            requestId: 'r-1',
            callerType: 'session',
            coordinatorSessionId: 'coord-1',
            batchId: null,
            projectPath: '/repo',
            workspaceMode: 'worktree',
            cwd: '/repo-wt',
            worktreePath: '/repo-wt',
            worktreeBranch: 'exec/r-1',
            baseBranch: 'main',
            baseCommitSha: 'abc123',
            worktreeCreated: true,
            worktreeCleanedAt: null,
            provider: 'zcode',
            model: 'glm-test',
            effort: null,
            permissionMode: 'bypassPermissions',
            workerSessionId: 'worker-1',
            notifyMode: 'each',
            state: 'waiting_approval',
            stopConfirmed: false,
            currentRunId: 'run-1',
            lastHeadCommitSha: null,
            summary: null,
            error: null,
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            endedAt: null,
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
    } as Response);
    vi.mocked(api.executions.callbacks).mockResolvedValue({
      ok: true,
      json: async () => ({
        callbacks: [
          {
            callbackId: 'cb-1',
            taskId: 't-1',
            runId: 'run-1',
            batchId: null,
            coordinatorSessionId: 'coord-1',
            payload: {},
            status: 'needs_review',
            attempts: 1,
            lastError: 'restarted mid-send',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
    } as Response);
    vi.mocked(api.executions.cancel).mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    vi.mocked(api.executions.retryCallback).mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    vi.mocked(api.executions.dismissCallback).mockResolvedValue({ ok: true, json: async () => ({}) } as Response);

    const onSelectSession = vi.fn();
    render(<ExecutionTaskStrip coordinatorSessionId="coord-1" onSelectSession={onSelectSession} />);

    expect(await screen.findByText('待审批')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'ZCode' })).toBeTruthy();
    expect(screen.queryByText('zcode')).toBeNull();
    expect(screen.getByText('exec/r-1')).toBeTruthy();
    expect(screen.getByText('回投状态待核对（服务曾于投递中重启）')).toBeTruthy();

    fireEvent.click(screen.getByText('exec/r-1'));
    expect(onSelectSession).toHaveBeenCalledWith('worker-1');

    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(api.executions.cancel).toHaveBeenCalledWith('t-1', 'Cancelled from coordinator strip'));

    fireEvent.click(screen.getByRole('button', { name: '重投' }));
    await waitFor(() => expect(api.executions.retryCallback).toHaveBeenCalledWith('cb-1'));

    fireEvent.click(screen.getByRole('button', { name: '忽略' }));
    await waitFor(() => expect(api.executions.dismissCallback).toHaveBeenCalledWith('cb-1'));
  });
});

it('ignores a late list response after switching coordinators', async () => {
  let resolveOld!: (response: Response) => void;
  const response = (branch: string) => Response.json({
    tasks: [{ taskId: branch, provider: 'codex', state: 'running', worktreeBranch: branch }],
  });
  vi.mocked(api.executions.callbacks).mockResolvedValue(Response.json({ callbacks: [] }));
  vi.mocked(api.executions.list)
    .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
    .mockResolvedValueOnce(response('current'));
  const { rerender } = render(<ExecutionTaskStrip coordinatorSessionId="old" />);
  rerender(<ExecutionTaskStrip coordinatorSessionId="new" />);
  expect(await screen.findByText('current')).toBeTruthy();
  await act(async () => { resolveOld(response('stale')); });
  expect(screen.queryByText('stale')).toBeNull();
});

it('surfaces a failure notice when a strip action request rejects', async () => {
  vi.mocked(api.executions.list).mockResolvedValue(Response.json({
    tasks: [{ taskId: 'run-1', provider: 'codex', state: 'running', worktreeBranch: 'exec/run-1' }],
  }));
  vi.mocked(api.executions.callbacks).mockResolvedValue(Response.json({ callbacks: [] }));
  vi.mocked(api.executions.cancel).mockRejectedValueOnce(new Error('network down'));
  render(<ExecutionTaskStrip coordinatorSessionId="coord-1" />);
  fireEvent.click(await screen.findByRole('button', { name: '停止' }));
  expect(await screen.findByText('操作失败')).toBeTruthy();
});

it('dismisses one finished revision but shows the next run', async () => {
  const response = (updatedAt: string) => Response.json({ tasks: [{
    taskId: 'revision', state: 'failed', updatedAt, provider: 'codex',
    worktreePath: '/repo/.worktrees/exec', worktreeBranch: 'exec/revision',
  }] });
  vi.mocked(api.executions.list).mockResolvedValueOnce(response('first')).mockResolvedValueOnce(response(new Date().toISOString()));
  vi.mocked(api.executions.callbacks).mockImplementation(async () => Response.json({ callbacks: [] }));
  const first = render(<ExecutionTaskStrip coordinatorSessionId="revision" />);
  expect(await screen.findByText('exec/revision')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '忽略' }));
  expect(screen.queryByText('exec/revision')).toBeNull();
  first.unmount();
  render(<ExecutionTaskStrip coordinatorSessionId="revision" />);
  expect(await screen.findByText('exec/revision')).toBeTruthy();
});

it('never shows succeeded tasks, even with an uncleaned worktree', async () => {
  vi.mocked(api.executions.list).mockResolvedValue(Response.json({
    tasks: [
      {
        taskId: 'done-1', provider: 'codex', state: 'succeeded', worktreeBranch: 'exec/finished',
        worktreePath: '/repo/.worktrees/finished', worktreeCleanedAt: null,
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      },
      { taskId: 'live-1', provider: 'codex', state: 'running', worktreeBranch: 'exec/running' },
    ],
  }));
  vi.mocked(api.executions.callbacks).mockResolvedValue(Response.json({ callbacks: [] }));
  render(<ExecutionTaskStrip coordinatorSessionId="coord-1" />);

  expect(await screen.findByText('exec/running')).toBeTruthy();
  expect(screen.queryByText('exec/finished')).toBeNull();
  expect(screen.getByText(/编排任务 \(1\)/)).toBeTruthy();
});

it('collapses the task list into the header and expands it again', async () => {
  vi.mocked(api.executions.list).mockResolvedValue(Response.json({
    tasks: [{ taskId: 'c-1', provider: 'codex', state: 'running', worktreeBranch: 'exec/collapse' }],
  }));
  vi.mocked(api.executions.callbacks).mockResolvedValue(Response.json({ callbacks: [] }));
  render(<ExecutionTaskStrip coordinatorSessionId="coord-1" />);
  expect(await screen.findByText('exec/collapse')).toBeTruthy();

  const toggle = screen.getByRole('button', { name: /编排任务/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(toggle);
  expect(screen.queryByText('exec/collapse')).toBeNull();
  expect(screen.getByText(/编排任务/)).toBeTruthy();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(toggle);
  expect(screen.getByText('exec/collapse')).toBeTruthy();
});

it('freezes finished tasks at their end time and shows model · effort', async () => {
  const now = Date.now();
  vi.mocked(api.executions.list).mockResolvedValue(Response.json({
    tasks: [
      {
        taskId: 'f-1', provider: 'codex', state: 'failed', worktreeBranch: 'exec/done',
        worktreePath: '/repo/.worktrees/done', worktreeCleanedAt: null,
        startedAt: new Date(now - 600000).toISOString(), endedAt: new Date(now - 180000).toISOString(),
        updatedAt: new Date(now - 180000).toISOString(), model: 'glm-test', effort: 'medium',
      },
      {
        taskId: 'f-2', provider: 'zcode', state: 'running', worktreeBranch: 'exec/live',
        startedAt: new Date(now - 45000).toISOString(), endedAt: null,
        updatedAt: new Date(now).toISOString(), model: 'glm-test', effort: null,
      },
    ],
  }));
  vi.mocked(api.executions.callbacks).mockResolvedValue(Response.json({ callbacks: [] }));
  render(<ExecutionTaskStrip coordinatorSessionId="coord-1" />);
  expect(await screen.findByText('exec/done')).toBeTruthy();
  expect(screen.getByText('7m 0s')).toBeTruthy();
  expect(screen.getByText('glm-test · Med')).toBeTruthy();
  expect(screen.getByText('glm-test')).toBeTruthy();

  // The running row keeps the 1s ticker alive; the finished row must stay pinned to endedAt.
  await new Promise(resolve => setTimeout(resolve, 1100));
  expect(screen.getByText('7m 0s')).toBeTruthy();
});

it('keeps needs_review callbacks reachable after collapsed tasks disappear', async () => {
  vi.mocked(api.executions.list)
    .mockResolvedValueOnce(Response.json({
      tasks: [{ taskId: 'c-2', provider: 'codex', state: 'running', worktreeBranch: 'exec/vanish' }],
    }))
    .mockResolvedValue(Response.json({ tasks: [] }));
  vi.mocked(api.executions.callbacks).mockImplementation(async () => Response.json({
    callbacks: [{ callbackId: 'cb-9' }],
  }));
  render(<ExecutionTaskStrip coordinatorSessionId="coord-1" />);
  expect(await screen.findByText('exec/vanish')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /编排任务/ }));
  expect(screen.queryByText('回投状态待核对（服务曾于投递中重启）')).toBeNull();

  // The WS change event refetches; with no task row left, the collapsed strip
  // must reveal the callbacks again — the header is gone, so nothing could
  // otherwise re-expand it.
  await act(async () => {
    window.dispatchEvent(new CustomEvent('executionTasksChanged', { detail: { coordinatorSessionId: 'coord-1' } }));
  });
  expect(await screen.findByText('回投状态待核对（服务曾于投递中重启）')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /编排任务/ })).toBeNull();
});
