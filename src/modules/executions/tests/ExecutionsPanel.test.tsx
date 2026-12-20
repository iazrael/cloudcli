import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionsPanel } from '@/modules/executions/ExecutionsPanel';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { executions: {
    capabilities: async () => Response.json({ providers: [
      { provider: 'codex', installed: true, supportsTaskExecution: true },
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
