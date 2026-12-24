import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { initI18n, switchLanguage } from '@/modules/i18n';
import { BotFollowups } from '@/modules/bots/BotFollowups';

test('shows pending question, routes reply by version and displays rejected update', async () => {
  await initI18n();
  await switchLanguage('zh-CN');
  const spy = vi.spyOn(api.bots, 'followups').mockImplementation(async (_, input) =>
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
    render(<BotFollowups botId="a" />);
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

test('one click queues planning without asking the user to specify a rule or date', async () => {
  await initI18n();
  await switchLanguage('zh-CN');
  let enabled = false;
  const spy = vi.spyOn(api.bots, 'followups').mockImplementation(async (_, input) => {
    if (input.action === 'enable') enabled = true;
    return Response.json({
      data: {
        enabled,
        scheduler: true,
        items: [],
        events: [],
        now: 100,
        plan: enabled ? { due: 100, failures: 0 } : null,
      },
    });
  });
  try {
    render(<BotFollowups botId="auto" />);
    fireEvent.click(await screen.findByRole('button', { name: '开启' }));
    await screen.findByText(/正在整理/);
    expect(spy).toHaveBeenCalledWith('auto', {
      action: 'enable',
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(screen.queryByText(/添加跟进/)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
  } finally {
    spy.mockRestore();
  }
});
