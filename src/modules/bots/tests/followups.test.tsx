import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { initI18n, switchLanguage } from '@/modules/i18n';
import { BotFollowups } from '@/modules/bots/BotFollowups';

test('shows pending question, routes reply by version and displays rejected update', async () => {
  await initI18n();
  await switchLanguage('zh-CN');
  const spy = vi
    .spyOn(api.bots, 'followups')
    .mockImplementation(async (_, input) =>
      input.action === 'list'
        ? Response.json({
            data: {
              enabled: true,
              scheduler: true,
              items: [
                { id: 'x', version: 3, state: 'waiting', goal: '确认设备', kind: 'question', zone: 'UTC' },
              ],
              events: [],
            },
          })
        : Response.json({ error: { message: '事项已更新' } }, { status: 400 }),
    );
  try {
    render(<BotFollowups botId="a" goals={[]} />);
    await screen.findByText('确认设备');
    fireEvent.change(screen.getByLabelText('回复并结束'), { target: { value: '是' } });
    fireEvent.click(screen.getByRole('button', { name: '回复并结束' }));
    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith('a', { action: 'answer', id: 'x', version: 3, answer: '是' }),
    );
    await screen.findByText('事项已更新');
  } finally {
    spy.mockRestore();
  }
});
