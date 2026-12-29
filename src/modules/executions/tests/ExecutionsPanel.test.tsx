import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionsPanel, ExecutionTaskPanel } from '@/modules/executions/ExecutionsPanel';
import { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';
import { api } from '@/shared/api';

function CrossProjectExecutionHarness({ paused = false }: { paused?: boolean }) {
  const feed = useExecutionTasks({ allProjects: true });
  return <ExecutionTaskPanel feed={feed} managementMode showHeader paused={paused} />;
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { projects: async () => Response.json({ data: [
    { projectId: 'p1', displayName: 'Repo A', fullPath: '/a', path: '/a' },
  ] }), executions: {
    settings: async () => Response.json({ enabled: false }),
    list: async () => Response.json({ tasks: [true, false].map((stopConfirmed) => ({
      taskId: stopConfirmed ? 'ready' : 'unsafe', state: 'succeeded', stopConfirmed,
      workerSessionId: 'worker', provider: 'codex', workspaceMode: 'inplace',
    })) }),
    callbacks: async () => Response.json({ callbacks: [] }),
    merge: vi.fn(),
    deleteRecord: vi.fn(async () => Response.json({ removed: true })),
    cleanupRecords: vi.fn(async () => Response.json({ removed: 1 })),
    approve: vi.fn(async () => Response.json({})),
    continueTask: vi.fn(async () => Response.json({})),
    retryCallback: vi.fn(async () => Response.json({})),
    dismissCallback: vi.fn(async () => Response.json({})),
  } },
}));

it('renders the provider logo and effort short label in the model chip when dispatched with effort', async () => {
  vi.spyOn(api.executions, 'list').mockResolvedValueOnce(Response.json({ tasks: [
    { taskId: 'eff', state: 'running', provider: 'zcode', model: 'GLM-5.3-Flash', effort: 'medium', promptPreview: 'with effort' },
    { taskId: 'plain', state: 'running', provider: 'zcode', model: 'GLM-5.3-Flash', promptPreview: 'no effort' },
  ] }));
  render(<ExecutionsPanel projectPath="/repo" />);
  expect(await screen.findByText('GLM-5.3-Flash · Med')).toBeTruthy();
  // Dispatched without effort: the chip stays model only, paired with the provider icon.
  expect(screen.getByText('GLM-5.3-Flash')).toBeTruthy();
  expect(screen.getAllByRole('img', { name: 'ZCode' })).toHaveLength(2);
  expect(screen.queryByText(/zcode\s*·/i)).toBeNull();
});

it('drops the stop-confirmation copy and flags unverified finished tasks with a warning color', async () => {
  // Default fixture: 'ready' (stopConfirmed) and 'unsafe' (unconfirmed), both succeeded.
  render(<ExecutionsPanel projectPath="/repo" />);
  const labels = await screen.findAllByText('execution.succeeded');
  expect(labels.some(el => el.className.includes('text-amber-500'))).toBe(true);
  expect(labels.some(el => !el.className.includes('text-amber-500'))).toBe(true);
  // The stop-confirmation texts are gone for every task.
  expect(screen.queryByText('execution.unconfirmed')).toBeNull();
  expect(screen.queryByText('execution.confirmed')).toBeNull();
});

it('renders records only, without the manual dispatch form, and continues confirmed workers', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  const button = await screen.findByRole('button', { name: 'execution.continue' });
  // The manual dispatch form is gone: no prompt textarea and no dispatch button.
  expect(screen.queryByPlaceholderText('execution.prompt')).toBeNull();
  expect(screen.queryByText('execution.dispatch')).toBeNull();
  fireEvent.click(button);
  expect(api.executions.continueTask).not.toHaveBeenCalled();
  fireEvent.change(screen.getByPlaceholderText('execution.followUp'), { target: { value: '  check  ' } });
  fireEvent.click(button);
  await waitFor(() => expect(api.executions.continueTask).toHaveBeenCalledWith('ready', {
    prompt: 'check', requestId: expect.any(String),
  }));
});

it('allows an approval to unblock a pending task action', async () => {
  vi.mocked(api.executions.continueTask).mockReturnValueOnce(new Promise<Response>(() => {}));
  render(<ExecutionsPanel projectPath="/repo" />);
  fireEvent.change(await screen.findByPlaceholderText('execution.followUp'), { target: { value: 'check' } });
  fireEvent.click(screen.getByRole('button', { name: 'execution.continue' }));
  vi.spyOn(api.executions, 'list').mockResolvedValueOnce(Response.json({ tasks: [{
    taskId: 'ready', state: 'succeeded', provider: 'codex',
    approval: { id: 'request', action: 'merge', details: 'review' },
  }] }));
  fireEvent.click(screen.getByText('execution.refresh'));
  fireEvent.click(await screen.findByText('execution.reject'));
  expect(api.executions.approve).toHaveBeenCalledWith('ready', 'request', false);
});

it.each(['{', '{}'])('rejects an invalid merge response %s', async body => {
  vi.spyOn(api.executions, 'list').mockResolvedValueOnce(Response.json({ tasks: [{
    taskId: 'ready', state: 'succeeded', provider: 'codex', stopConfirmed: true,
    workspaceMode: 'worktree', worktreePath: '/repo/tree',
  }] }));
  vi.mocked(api.executions.merge).mockResolvedValueOnce(new Response(body));
  render(<ExecutionsPanel projectPath="/repo" />);
  fireEvent.click(await screen.findByText('execution.merge'));
  expect(await screen.findByText('execution.actionFailed')).toBeTruthy();
  expect(screen.queryByText('execution.done')).toBeNull();
});

it('shows disabled history and filters approvals across projects without offering dispatch', async () => {
  const snapshot = () => Promise.resolve(Response.json({ tasks: [
    { taskId: 'a', projectPath: '/a', state: 'succeeded', provider: 'codex', promptPreview: 'merge me',
      approval: { id: 'request', action: 'merge', details: 'review' } },
    { taskId: 'b', projectPath: '/b', state: 'running', provider: 'claude', promptPreview: 'other task' },
  ] }));
  vi.spyOn(api.executions, 'list').mockImplementationOnce(snapshot);
  render(<CrossProjectExecutionHarness paused />);
  expect(await screen.findByText('other task')).toBeTruthy();
  expect(screen.getByText('execution.paused')).toBeTruthy();
  expect(screen.queryByText('execution.dispatch')).toBeNull();
  fireEvent.change(screen.getByLabelText('execution.allStates'), { target: { value: 'waiting_approval' } });
  expect(screen.queryByText('other task')).toBeNull();
  expect(screen.getByText('merge me')).toBeTruthy();
  // Labels use the sidebar's project display names: /a is registered, /b
  // falls back to its basename.
  expect(await screen.findByRole('option', { name: 'Repo A' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'b' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('execution.allProjects'), { target: { value: '/b' } });
  expect(screen.getByText('execution.noMatches')).toBeTruthy();
  vi.spyOn(api.executions, 'list').mockResolvedValueOnce(Response.json({ tasks: [] }));
  fireEvent.click(screen.getByText('execution.refresh'));
  await waitFor(() => expect(screen.queryByRole('option', { name: 'Repo A' })).toBeNull());
  expect((screen.getByLabelText('execution.allProjects') as HTMLSelectElement).value).toBe('/b');
});

it('offers record removal only for finished, stop-confirmed tasks and wires the bulk sweep', async ({ onTestFinished }) => {
  // jsdom does not implement the native top layer.
  const original = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  onTestFinished(() => { HTMLDialogElement.prototype.showModal = original; });
  const snapshot = () => Promise.resolve(Response.json({ tasks: [
    { taskId: 'dead', state: 'succeeded', stopConfirmed: true, worktreeCleanedAt: '2026-12-20T00:00:00Z', projectPath: '/a', provider: 'codex', promptPreview: 'old work' },
    { taskId: 'live', state: 'succeeded', stopConfirmed: true, worktreePath: '/repo/.worktrees/x', workspaceMode: 'worktree', projectPath: '/b', provider: 'codex', promptPreview: 'not yet merged' },
  ] }));
  vi.spyOn(api.executions, 'list').mockImplementation(snapshot);
  render(<CrossProjectExecutionHarness />);
  expect(await screen.findByText('old work')).toBeTruthy();

  // Only the record without a live worktree offers removal (getByRole is
  // unique: the live-worktree card must not render a second button).
  expect(screen.getByText('not yet merged')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'execution.removeRecord' }).length).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'execution.removeRecord' }));
  // The in-app confirm dialog gates the request until confirmed.
  fireEvent.click(await screen.findByRole('button', { name: 'buttons.confirm' }));
  await waitFor(() => expect(api.executions.deleteRecord).toHaveBeenCalledWith('dead'));

  // Bulk sweep confirms, calls the endpoint, and reports the removed count.
  fireEvent.click(screen.getByRole('button', { name: 'execution.cleanupRecords' }));
  fireEvent.click(await screen.findByRole('button', { name: 'buttons.confirm' }));
  await waitFor(() => expect(api.executions.cleanupRecords).toHaveBeenCalled());
  expect(await screen.findByText('execution.recordsCleared')).toBeTruthy();
});

it('explains a zero-removal sweep blocked by the eligibility gate', async ({ onTestFinished }) => {
  // jsdom does not implement the native top layer.
  const original = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  onTestFinished(() => { HTMLDialogElement.prototype.showModal = original; });
  vi.spyOn(api.executions, 'cleanupRecords').mockResolvedValueOnce(Response.json({ removed: 0, failed: 0, skipped: 2 }));
  render(<ExecutionsPanel projectPath="/repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'execution.cleanupRecords' }));
  fireEvent.click(await screen.findByRole('button', { name: 'buttons.confirm' }));
  expect(await screen.findByText('execution.recordsBlocked')).toBeTruthy();
});

it('surfaces callback retry failures through the shared feedback line', async () => {
  // The pending-callback section renders in the cross-project hub; keep the
  // task list empty so only the callback row is on screen.
  vi.spyOn(api.executions, 'list').mockResolvedValue(Response.json({ tasks: [] }));
  vi.spyOn(api.executions, 'callbacks').mockResolvedValueOnce(Response.json({ callbacks: [
    { callbackId: 'cb-1', status: 'needs_review' },
  ] }));
  vi.mocked(api.executions.retryCallback).mockRejectedValueOnce(new Error('network down'));
  render(<CrossProjectExecutionHarness />);
  fireEvent.click(await screen.findByText('execution.retry'));
  expect(await screen.findByText('execution.actionFailed')).toBeTruthy();
});

it('collapses non-empty git diff lists by default and toggles on click while keeping empty summaries static', async () => {
  vi.spyOn(api.executions, 'list').mockResolvedValueOnce(Response.json({ tasks: [
    {
      taskId: 'with-diff',
      state: 'succeeded',
      stopConfirmed: true,
      provider: 'codex',
      summary: {
        headCommitSha: 'cf52886b1234',
        commitsAhead: 2,
        uncommittedFilesCount: 0,
        diffStat: 'server/a.ts | 10 +++++\nserver/b.ts | 2 +-',
        responseExcerpt: '',
      },
    },
    {
      taskId: 'empty-diff',
      state: 'succeeded',
      stopConfirmed: true,
      provider: 'codex',
      summary: {
        headCommitSha: 'dccc95e91234',
        commitsAhead: 0,
        uncommittedFilesCount: 0,
        diffStat: '   ',
        responseExcerpt: '',
      },
    },
  ] }));
  render(<ExecutionsPanel projectPath="/repo" />);

  const toggle = await screen.findByRole('button', { name: /HEAD: cf52886b/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText(/server\/a\.ts/)).toBeNull();

  // Empty/whitespace diff list renders as a static summary without a toggle button.
  expect(screen.getByText(/HEAD: dccc95e9/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /HEAD: dccc95e9/ })).toBeNull();

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText(/server\/a\.ts/)).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText(/server\/a\.ts/)).toBeNull();
});
