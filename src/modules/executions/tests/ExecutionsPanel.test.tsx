import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionsPanel } from '@/modules/executions/ExecutionsPanel';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { providers: {
    models: vi.fn(async () => Response.json({ success: true, data: { models: { OPTIONS: [
      { value: 'standard', effort: { values: [{ value: 'low' }] } },
      { value: 'deep', effort: { values: [{ value: 'high' }] } },
    ] } } })),
  }, executions: {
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

it('dispatches the selected model and only an effort supported by that model', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  await screen.findByRole('option', { name: 'low' });
  const effort = screen.getByLabelText('execution.effort') as HTMLSelectElement;
  fireEvent.change(effort, { target: { value: 'low' } });
  fireEvent.change(screen.getByLabelText('execution.model'), { target: { value: 'deep' } });
  expect(effort.value).toBe('');
  expect(screen.queryByRole('option', { name: 'low' })).toBeNull();
  fireEvent.change(effort, { target: { value: 'high' } });
  fireEvent.change(screen.getByPlaceholderText('execution.prompt'), { target: { value: 'check' } });
  fireEvent.click(screen.getByText('execution.dispatch'));
  expect(api.executions.dispatch).toHaveBeenCalledWith(expect.objectContaining({
    provider: 'codex', model: 'deep', effort: 'high',
  }));
});

it('clears overrides on engine changes and omits defaults for a model without effort', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  await screen.findByRole('option', { name: 'low' });
  fireEvent.change(screen.getByLabelText('execution.model'), { target: { value: 'deep' } });
  fireEvent.change(screen.getByLabelText('execution.effort'), { target: { value: 'high' } });
  fireEvent.change(screen.getByLabelText('execution.engine'), { target: { value: 'claude' } });
  expect((screen.getByLabelText('execution.model') as HTMLSelectElement).value).toBe('');
  expect((screen.getByLabelText('execution.effort') as HTMLSelectElement).disabled).toBe(true);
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
  expect((screen.getByLabelText('execution.effort') as HTMLSelectElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('execution.model'), { target: { value: 'deep' } });
  fireEvent.change(screen.getByPlaceholderText('execution.prompt'), { target: { value: 'check' } });
  fireEvent.click(screen.getByText('execution.dispatch'));
  expect(api.executions.dispatch).toHaveBeenLastCalledWith({
    provider: 'codex', model: 'deep', requestId: expect.any(String), prompt: 'check',
    projectPath: '/repo', workspaceMode: 'worktree',
  });
});
