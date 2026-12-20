import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionHub } from '@/modules/executions/ExecutionHub';
import { ExecutionsPanel } from '@/modules/executions/ExecutionsPanel';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { projects: async () => Response.json({ data: [
    { projectId: 'p1', displayName: 'Repo A', fullPath: '/a', path: '/a' },
  ] }), providers: {
    models: vi.fn(async () => Response.json({ success: true, data: { models: { OPTIONS: [
      { value: 'standard', effort: { values: [{ value: 'low' }] } },
      { value: 'deep', effort: { values: [{ value: 'high' }] } },
    ] } } })),
  }, executions: {
    settings: async () => Response.json({ enabled: false }),
    dispatch: vi.fn(async () => Response.json({})),
    capabilities: async () => Response.json({ providers: [
      { provider: 'codex', installed: true, supportsTaskExecution: true, models: ['standard', 'deep'], defaultModel: 'standard' },
      { provider: 'claude', installed: true, supportsTaskExecution: true, models: ['plain'], defaultModel: 'plain' },
      { provider: 'cursor', installed: true, supportsTaskExecution: false },
    ] }),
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
  } },
}));

it('continues only confirmed workers with nonempty instructions', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  const button = await screen.findByRole('button', { name: 'execution.continue' });
  expect(await screen.findByRole('option', { name: 'execution.codex' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'execution.cursor' })).toBeNull();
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

function chooseDeepModel() {
  const trigger = screen.getByRole('button', { name: 'composer.modelMenu' });
  if (trigger.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(trigger);
  }
  fireEvent.click(screen.getByText('deep'));
}

it('shows disabled history and filters approvals across projects without offering dispatch', async ({ onTestFinished }) => {
  // jsdom does not implement the native top layer.
  const original = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  onTestFinished(() => { HTMLDialogElement.prototype.showModal = original; });
  const snapshot = () => Promise.resolve(Response.json({ tasks: [
    { taskId: 'a', projectPath: '/a', state: 'succeeded', provider: 'codex', promptPreview: 'merge me',
      approval: { id: 'request', action: 'merge', details: 'review' } },
    { taskId: 'b', projectPath: '/b', state: 'running', provider: 'claude', promptPreview: 'other task' },
  ] }));
  vi.spyOn(api.executions, 'list').mockImplementationOnce(snapshot).mockImplementationOnce(snapshot);
  render(<ExecutionHub />);
  fireEvent.click(await screen.findByTitle('execution.heading'));
  expect(screen.getByText('execution.paused')).toBeTruthy();
  expect(screen.queryByText('execution.dispatch')).toBeNull();
  expect(screen.getByText('other task')).toBeTruthy();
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
  const confirmMock = vi.fn(() => true);
  vi.stubGlobal('confirm', confirmMock);
  const snapshot = () => Promise.resolve(Response.json({ tasks: [
    { taskId: 'dead', state: 'succeeded', stopConfirmed: true, worktreeCleanedAt: '2026-12-20T00:00:00Z', projectPath: '/a', provider: 'codex', promptPreview: 'old work' },
    { taskId: 'live', state: 'succeeded', stopConfirmed: true, worktreePath: '/repo/.worktrees/x', workspaceMode: 'worktree', projectPath: '/b', provider: 'codex', promptPreview: 'not yet merged' },
  ] }));
  vi.spyOn(api.executions, 'list').mockImplementation(snapshot);
  render(<ExecutionHub />);
  fireEvent.click(await screen.findByTitle('execution.heading'));
  expect(await screen.findByText('old work')).toBeTruthy();

  // Only the record without a live worktree offers removal (getByRole is
  // unique: the live-worktree card must not render a second button).
  expect(screen.getByText('not yet merged')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'execution.removeRecord' }).length).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'execution.removeRecord' }));
  await waitFor(() => expect(api.executions.deleteRecord).toHaveBeenCalledWith('dead'));
  expect(confirmMock).toHaveBeenCalled();

  // Bulk sweep confirms, calls the endpoint, and reports the removed count.
  fireEvent.click(screen.getByRole('button', { name: 'execution.cleanupRecords' }));
  await waitFor(() => expect(api.executions.cleanupRecords).toHaveBeenCalled());
  expect(await screen.findByText('execution.recordsCleared')).toBeTruthy();
});

it('dispatches the selected model and only an effort supported by that model', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  fireEvent.click(await screen.findByLabelText('composer.modelMenu'));
  fireEvent.click(await screen.findByText('Low'));
  chooseDeepModel();
  fireEvent.click(screen.getByLabelText('composer.modelMenu'));
  expect(screen.queryByText('Low')).toBeNull();
  expect(screen.getByText('composer.effortDefault').closest('button')?.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByText('High'));
  fireEvent.change(screen.getByPlaceholderText('execution.prompt'), { target: { value: 'check' } });
  fireEvent.click(screen.getByText('execution.dispatch'));
  expect(api.executions.dispatch).toHaveBeenCalledWith(expect.objectContaining({
    provider: 'codex', model: 'deep', effort: 'high',
  }));
});

it('clears overrides on engine changes and omits defaults for a model without effort', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  await screen.findByLabelText('composer.modelMenu');
  chooseDeepModel();
  fireEvent.click(screen.getByLabelText('composer.modelMenu'));
  fireEvent.click(await screen.findByText('High'));
  fireEvent.change(screen.getByLabelText('execution.engine'), { target: { value: 'claude' } });
  expect(screen.getByText('plain')).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText('execution.prompt'), { target: { value: 'test' } });
  fireEvent.click(screen.getByText('execution.dispatch'));
  expect(api.executions.dispatch).toHaveBeenLastCalledWith({
    provider: 'claude', requestId: expect.any(String), prompt: 'test', projectPath: '/repo', workspaceMode: 'worktree',
  });
});

it('keeps model selection available when the reasoning catalog fails', async () => {
  vi.mocked(api.providers.models).mockResolvedValueOnce(new Response(null, { status: 503 }));
  render(<ExecutionsPanel projectPath="/repo" />);
  await screen.findByText('execution.catalogError');
  chooseDeepModel();
  fireEvent.change(screen.getByPlaceholderText('execution.prompt'), { target: { value: 'check' } });
  fireEvent.click(screen.getByText('execution.dispatch'));
  expect(api.executions.dispatch).toHaveBeenLastCalledWith({
    provider: 'codex', model: 'deep', requestId: expect.any(String), prompt: 'check',
    projectPath: '/repo', workspaceMode: 'worktree',
  });
});

it('keeps a retry entry when orchestration is off and the list fails', async () => {
  vi.spyOn(api.executions, 'list').mockResolvedValueOnce(new Response(null, { status: 503 }));
  render(<ExecutionHub collapsed />);
  expect(await screen.findByTitle('execution.heading')).toBeTruthy();
});

it('flips the desktop model picker downward and selects a non-default model when scrolled near the top', async () => {
  const previousWidth = window.innerWidth;
  const previousHeight = window.innerHeight;
  try {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1200 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 768 });
    render(<ExecutionsPanel projectPath="/repo" />);
    const trigger = await screen.findByRole('button', { name: 'composer.modelMenu' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 900,
      y: 143,
      top: 143,
      bottom: 175,
      left: 900,
      right: 1040,
      width: 140,
      height: 32,
      toJSON: () => ({}),
    });

    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    expect(menu.style.top).toBe('183px');
    expect(menu.style.bottom).toBe('');

    fireEvent.click(screen.getByText('deep'));
    fireEvent.change(screen.getByPlaceholderText('execution.prompt'), { target: { value: 'scroll-check' } });
    fireEvent.click(screen.getByText('execution.dispatch'));
    expect(api.executions.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'codex',
      model: 'deep',
      prompt: 'scroll-check',
    }));
  } finally {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: previousWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: previousHeight });
  }
});
