import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionsPanel } from '@/modules/executions/ExecutionsPanel';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { executions: {
    list: async () => Response.json({ tasks: [true, false].map((stopConfirmed) => ({
      taskId: stopConfirmed ? 'ready' : 'unsafe', state: 'succeeded', stopConfirmed,
      workerSessionId: 'worker', provider: 'codex', workspaceMode: 'inplace',
    })) }),
    callbacks: async () => Response.json({ callbacks: [] }),
    continueTask: vi.fn(async () => Response.json({})),
  } },
}));

it('continues only confirmed workers with nonempty instructions', async () => {
  render(<ExecutionsPanel projectPath="/repo" />);
  const button = await screen.findByRole('button', { name: 'execution.continue' });
  fireEvent.click(button);
  expect(api.executions.continueTask).not.toHaveBeenCalled();
  fireEvent.change(screen.getByPlaceholderText('execution.followUp'), { target: { value: '  check  ' } });
  fireEvent.click(button);
  await waitFor(() => expect(api.executions.continueTask).toHaveBeenCalledWith('ready', {
    prompt: 'check', requestId: expect.any(String),
  }));
});
