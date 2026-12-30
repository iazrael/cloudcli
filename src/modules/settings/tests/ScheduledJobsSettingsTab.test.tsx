import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import ScheduledJobsSettingsTab from '@/modules/settings/tabs/scheduled-settings/ScheduledJobsSettingsTab';
import { api } from '@/shared/api';
import type * as ApiModule from '@/shared/api';
import type { ActiveLLMProvider, ProviderAuthStatus, ProviderAuthStatusMap } from '@/shared/types';

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      scheduledJobs: {
        settings: vi.fn(),
        saveSettings: vi.fn(),
        status: vi.fn(),
        syncMcp: vi.fn(),
      },
    },
  };
});

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const makeAuth = (installed: boolean): ProviderAuthStatus => ({
  installed,
  authenticated: installed,
  email: null,
  method: null,
  error: null,
  loginCommand: null,
  loading: false,
});

const createAuthMap = (installedMap: Record<ActiveLLMProvider, boolean>): ProviderAuthStatusMap => ({
  claude: makeAuth(installedMap.claude),
  codex: makeAuth(installedMap.codex),
  opencode: makeAuth(installedMap.opencode),
  zcode: makeAuth(installedMap.zcode),
  antigravity: makeAuth(installedMap.antigravity),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.scheduledJobs.settings).mockImplementation(async () => (
    Response.json({ data: { settings: { enabled: true } } })
  ));
  vi.mocked(api.scheduledJobs.status).mockImplementation(async () => (
    Response.json({
      data: {
        enabled: true,
        available: true,
        mcpServerName: 'cloudcli-scheduled-tasks',
        providers: [
          { provider: 'claude', created: true },
          { provider: 'codex', created: true },
          { provider: 'opencode', created: true },
          { provider: 'zcode', created: false, error: 'Config file is read-only' },
          { provider: 'antigravity', created: true },
        ],
        message: 'ok',
      },
    })
  ));
  vi.mocked(api.scheduledJobs.saveSettings).mockImplementation(async (patch) => (
    Response.json({ data: { settings: { enabled: Boolean((patch as { enabled?: boolean }).enabled) } } })
  ));
  vi.mocked(api.scheduledJobs.syncMcp).mockImplementation(async () => (
    Response.json({ data: { ok: true } })
  ));
});

it('shows only installed engines with canonical names and inline failure details', async () => {
  const providerAuthStatus = createAuthMap({
    claude: true,
    codex: true,
    opencode: false,
    zcode: true,
    antigravity: false,
  });

  render(<ScheduledJobsSettingsTab providerAuthStatus={providerAuthStatus} />);

  expect(await screen.findByText('Claude')).toBeTruthy();
  expect(screen.getByText('Codex')).toBeTruthy();
  expect(screen.getByText('ZCode')).toBeTruthy();
  expect(screen.getByText('Config file is read-only')).toBeTruthy();
  expect(screen.queryByText('OpenCode')).toBeNull();
  expect(screen.queryByText('Antigravity')).toBeNull();
  expect(screen.getByText('cloudcli-scheduled-tasks')).toBeTruthy();
});

it('hides the MCP section when scheduled tasks are disabled', async () => {
  vi.mocked(api.scheduledJobs.settings).mockResolvedValue(
    Response.json({ data: { settings: { enabled: false } } }),
  );
  vi.mocked(api.scheduledJobs.status).mockResolvedValue(
    Response.json({
      data: {
        enabled: false,
        available: false,
        mcpServerName: 'cloudcli-scheduled-tasks',
        providers: null,
        message: 'disabled',
      },
    }),
  );

  render(<ScheduledJobsSettingsTab />);

  const toggle = await screen.findByRole('switch', { name: 'scheduledJobsSettings.enableAriaLabel' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByText('scheduledJobsSettings.mcpSectionTitle')).toBeNull();
  expect(screen.queryByText('cloudcli-scheduled-tasks')).toBeNull();
});

it('re-syncs MCP, refreshes providers, and surfaces sync errors cleanly', async () => {
  const onRefreshProviders = vi.fn(async () => {});
  const providerAuthStatus = createAuthMap({
    claude: true,
    codex: false,
    opencode: false,
    zcode: false,
    antigravity: false,
  });

  render(
    <ScheduledJobsSettingsTab
      providerAuthStatus={providerAuthStatus}
      onRefreshProviders={onRefreshProviders}
    />,
  );

  const syncButton = await screen.findByRole('button', { name: 'scheduledJobsSettings.syncMcp' });
  fireEvent.click(syncButton);

  await waitFor(() => expect(api.scheduledJobs.syncMcp).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(onRefreshProviders).toHaveBeenCalledTimes(1));
  expect(await screen.findByText('scheduledJobsSettings.synced')).toBeTruthy();

  vi.mocked(api.scheduledJobs.syncMcp).mockRejectedValueOnce(new Error('Network down'));
  fireEvent.click(screen.getByRole('button'));
  expect((await screen.findByRole('alert')).textContent).toContain('Network down');
});
