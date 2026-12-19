import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionSettingsTab } from '@/modules/settings/tabs/ExecutionSettingsTab';
import { api } from '@/shared/api';

const initial = { enabled: true, allowWorktreePostCreate: false, globalConcurrencyLimit: 6, taskTimeoutSec: 1800 };
vi.mock('@/shared/api', () => ({
  api: { executions: {
    settings: async () => Response.json(initial),
    capabilities: async () => Response.json({ providers: [] }),
    saveSettings: vi.fn(async patch => Response.json({ ...initial, ...patch })),
  } },
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

it('keeps invalid drafts local and broadcasts only successful saves', async () => {
  const changed = vi.fn();
  window.addEventListener('executionSettingsChanged', changed);
  try {
    render(<ExecutionSettingsTab />);
    const input = await screen.findByRole('spinbutton');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(api.executions.saveSettings).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.blur(input);
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(api.executions.saveSettings).toHaveBeenCalledWith({ globalConcurrencyLimit: 10 });
    fireEvent.click(screen.getByRole('switch', { name: 'execution.enable' }));
    expect(await screen.findByText('execution.manage')).toBeTruthy();
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener('executionSettingsChanged', changed);
  }
});
