import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ExecutionSettingsTab } from '@/modules/settings/tabs/ExecutionSettingsTab';
import { api } from '@/shared/api';

const initial = { enabled: true, allowWorktreePostCreate: false, globalConcurrencyLimit: 6, taskTimeoutSec: 1800 };
vi.mock('@/shared/api', () => ({
  api: { executions: {
    settings: vi.fn(async () => Response.json(initial)),
    capabilities: vi.fn(async () => Response.json({ providers: [] })),
    saveSettings: vi.fn(async patch => Response.json({ ...initial, ...patch })),
  } },
}));
vi.mock('react-i18next', () => {
  // No bundle is loaded: a key with interpolation values comes back as the key plus its values.
  const t = (key: string, options?: Record<string, unknown>) => (options ? `${key} ${Object.values(options).join(' ')}` : key);
  return { useTranslation: () => ({ t }) };
});

/** The timeout options as [value, label] pairs, in menu order. */
const timeoutOptions = () => {
  const select = screen.getByRole('combobox', { name: 'execution.timeout' }) as HTMLSelectElement;
  return Array.from(select.options, option => [option.value, option.textContent]);
};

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
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('execution.manage')).toBeNull();
  } finally {
    window.removeEventListener('executionSettingsChanged', changed);
  }
});

it('labels timeout options in minutes below two hours, in hours from two hours, and marks the default', async () => {
  render(<ExecutionSettingsTab />);
  await screen.findByRole('combobox', { name: 'execution.timeout' });
  expect(timeoutOptions()).toEqual([
    ['900', 'execution.timeoutMinutes 15'],
    ['1800', 'execution.timeoutDefault execution.timeoutMinutes 30'],
    ['3600', 'execution.timeoutMinutes 60'],
    ['7200', 'execution.timeoutHours 2'],
    ['14400', 'execution.timeoutHours 4'],
  ]);
});

it('keeps a timeout saved elsewhere selectable instead of snapping to a preset', async () => {
  vi.mocked(api.executions.settings).mockResolvedValueOnce(Response.json({ ...initial, taskTimeoutSec: 5400 }));
  render(<ExecutionSettingsTab />);
  const select = await screen.findByRole('combobox', { name: 'execution.timeout' }) as HTMLSelectElement;
  expect(select.value).toBe('5400');
  expect(timeoutOptions()).toContainEqual(['5400', 'execution.timeoutMinutes 90']);
});

it('saves the timeout the user picks', async () => {
  render(<ExecutionSettingsTab />);
  fireEvent.change(await screen.findByRole('combobox', { name: 'execution.timeout' }), { target: { value: '7200' } });
  await waitFor(() => expect(api.executions.saveSettings).toHaveBeenCalledWith({ taskTimeoutSec: 7200 }));
});

it('offers no permission selector: the worker tier follows the coordinator', async () => {
  render(<ExecutionSettingsTab />);
  await screen.findByRole('combobox', { name: 'execution.timeout' });
  expect(screen.getAllByRole('combobox').map(element => element.getAttribute('aria-label'))).toEqual(['execution.timeout']);
  expect(screen.queryAllByRole('radio')).toHaveLength(0);
  expect(screen.getByText('execution.permission')).toBeTruthy();
});

it('reports an unreadable settings error without changing the saved timeout', async () => {
  vi.mocked(api.executions.saveSettings).mockResolvedValueOnce(new Response('{', { status: 500 }));
  render(<ExecutionSettingsTab />);
  const select = await screen.findByRole('combobox', { name: 'execution.timeout' }) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: '7200' } });
  expect(await screen.findByText('execution.saveError')).toBeTruthy();
  expect(select.value).toBe(String(initial.taskTimeoutSec));
});

it('shows only installed providers with graphical capacity progressbars and clamps to the global limit', async () => {
  vi.mocked(api.executions.capabilities).mockResolvedValueOnce(Response.json({
    providers: [
      { provider: 'claude', installed: true, supportsTaskExecution: true, supportsCoordinator: true, maxConcurrency: null, active: 2, queued: 0 },
      { provider: 'codex', installed: true, supportsTaskExecution: true, supportsCoordinator: true, maxConcurrency: 4, active: 4, queued: 2 },
      { provider: 'opencode', installed: false, supportsTaskExecution: true, supportsCoordinator: true, maxConcurrency: null, active: 0, queued: 0 },
    ],
  }));
  render(<ExecutionSettingsTab />);

  const bars = await screen.findAllByRole('progressbar');
  expect(bars).toHaveLength(2);
  expect(bars[0].getAttribute('aria-valuenow')).toBe('2');
  expect(bars[0].getAttribute('aria-valuemax')).toBe('6');
  expect(bars[1].getAttribute('aria-valuenow')).toBe('4');
  expect(bars[1].getAttribute('aria-valuemax')).toBe('4');

  expect(screen.getByText('Claude')).toBeTruthy();
  expect(screen.getByText('Codex')).toBeTruthy();
  expect(screen.queryByText('OpenCode')).toBeNull();
  expect(screen.queryByText('execution.roles')).toBeNull();
  expect(screen.getByText('2/6')).toBeTruthy();
  expect(screen.getByText('4/4')).toBeTruthy();
});

it('clamps provider bar max to global limit when global limit is lower and falls back to continuous bar above 12 slots', async () => {
  vi.mocked(api.executions.settings).mockResolvedValueOnce(Response.json({ ...initial, globalConcurrencyLimit: 2 }));
  vi.mocked(api.executions.capabilities).mockResolvedValueOnce(Response.json({
    providers: [
      { provider: 'codex', installed: true, supportsTaskExecution: true, supportsCoordinator: true, maxConcurrency: 4, active: 1, queued: 0 },
    ],
  }));
  const { unmount } = render(<ExecutionSettingsTab />);
  const clampedBar = await screen.findByRole('progressbar');
  expect(clampedBar.getAttribute('aria-valuemax')).toBe('2');
  expect(screen.getByText('1/2')).toBeTruthy();
  unmount();

  vi.mocked(api.executions.settings).mockResolvedValueOnce(Response.json({ ...initial, globalConcurrencyLimit: 16 }));
  vi.mocked(api.executions.capabilities).mockResolvedValueOnce(Response.json({
    providers: [
      { provider: 'claude', installed: true, supportsTaskExecution: true, supportsCoordinator: true, maxConcurrency: null, active: 4, queued: 0 },
    ],
  }));
  render(<ExecutionSettingsTab />);
  const continuousBar = await screen.findByRole('progressbar');
  expect(continuousBar.getAttribute('aria-valuemax')).toBe('16');
  expect(screen.getByText('4/16')).toBeTruthy();
});
