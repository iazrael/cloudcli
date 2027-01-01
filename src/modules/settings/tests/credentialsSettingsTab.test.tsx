import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { initI18n } from '@/modules/i18n';
import CredentialsSettingsTab from '@/modules/settings/tabs/api-settings/CredentialsSettingsTab';
import type * as ApiModule from '@/shared/api';

await initI18n();

const listApiKeys = vi.fn();
const toggleApiKey = vi.fn();
const listCredentials = vi.fn();
const toggleCredential = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      settings: {
        ...actual.api.settings,
        apiKeys: (...args: unknown[]) => listApiKeys(...args),
        toggleApiKey: (...args: unknown[]) => toggleApiKey(...args),
        credentials: (...args: unknown[]) => listCredentials(...args),
        toggleCredential: (...args: unknown[]) => toggleCredential(...args),
      },
    },
  };
});

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

const apiKeysFixture = (overrides?: Partial<{ active1: number; active2: number }>) => ({
  apiKeys: [
    {
      id: 1,
      key_name: 'videostudio',
      api_key: 'ck_e83a380...',
      created_at: '2027-01-01T00:00:00.000Z',
      last_used: '2027-01-01T00:00:00.000Z',
      is_active: overrides?.active1 ?? 1,
    },
    {
      id: 2,
      key_name: 'ci-runner',
      api_key: 'ck_91ff001...',
      created_at: '2027-01-01T00:00:00.000Z',
      last_used: null,
      is_active: overrides?.active2 ?? 0,
    },
  ],
});

const githubCredentialsFixture = (overrides?: Partial<{ active1: number }>) => ({
  credentials: [
    {
      id: 1,
      credential_name: 'personal-repos',
      description: 'Read private repos',
      created_at: '2027-01-01T00:00:00.000Z',
      is_active: overrides?.active1 ?? 1,
    },
  ],
});

beforeEach(() => {
  listApiKeys.mockReset();
  toggleApiKey.mockReset();
  listCredentials.mockReset();
  toggleCredential.mockReset();
  listApiKeys.mockResolvedValue(jsonResponse(apiKeysFixture()));
  listCredentials.mockResolvedValue(jsonResponse(githubCredentialsFixture()));
});

describe('CredentialsSettingsTab', () => {
  it('renders API keys and GitHub credentials with accessible switches and dims inactive rows', async () => {
    render(<CredentialsSettingsTab />);

    const activeKeySwitch = await screen.findByRole('switch', { name: 'videostudio' });
    const inactiveKeySwitch = screen.getByRole('switch', { name: 'ci-runner' });
    const githubSwitch = screen.getByRole('switch', { name: 'personal-repos' });

    expect(activeKeySwitch.getAttribute('aria-checked')).toBe('true');
    expect(inactiveKeySwitch.getAttribute('aria-checked')).toBe('false');
    expect(githubSwitch.getAttribute('aria-checked')).toBe('true');

    const activeTitle = screen.getByText('videostudio');
    const inactiveTitle = screen.getByText('ci-runner');
    expect(activeTitle.className).not.toContain('text-muted-foreground');
    expect(inactiveTitle.className).toContain('text-muted-foreground');
    expect(inactiveTitle.closest('div.rounded-lg')?.className).toContain('bg-muted/30');

    const activeKeyRow = activeTitle.closest('div.rounded-lg') as HTMLElement;
    const inactiveKeyRow = inactiveTitle.closest('div.rounded-lg') as HTMLElement;
    const activeGithubRow = screen.getByText('personal-repos').closest('div.rounded-lg') as HTMLElement;
    expect(within(activeKeyRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(activeGithubRow).queryByRole('button', { name: 'Delete' })).toBeNull();

    const inactiveDeleteButton = within(inactiveKeyRow).getByRole('button', { name: 'Delete' });
    expect(inactiveDeleteButton.compareDocumentPosition(inactiveKeySwitch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('disables only the toggling API key switch while its request is in flight', async () => {
    let resolveToggle: (value: unknown) => void = () => {};
    toggleApiKey.mockReturnValue(new Promise((resolve) => {
      resolveToggle = resolve;
    }));
    render(<CredentialsSettingsTab />);

    const apiKeySwitch = await screen.findByRole('switch', { name: 'videostudio' });
    const otherApiKeySwitch = screen.getByRole('switch', { name: 'ci-runner' });
    const sameIdGithubSwitch = screen.getByRole('switch', { name: 'personal-repos' });

    fireEvent.click(apiKeySwitch);

    await waitFor(() => expect(apiKeySwitch.hasAttribute('disabled')).toBe(true));
    expect(otherApiKeySwitch.hasAttribute('disabled')).toBe(false);
    expect(sameIdGithubSwitch.hasAttribute('disabled')).toBe(false);

    fireEvent.click(apiKeySwitch);
    expect(toggleApiKey).toHaveBeenCalledTimes(1);
    expect(toggleApiKey).toHaveBeenCalledWith(1, false);

    listApiKeys.mockResolvedValue(jsonResponse(apiKeysFixture({ active1: 0 })));
    resolveToggle(jsonResponse({ success: true }));

    await waitFor(() => {
      const refreshed = screen.getByRole('switch', { name: 'videostudio' });
      expect(refreshed).toBe(apiKeySwitch);
      expect(refreshed.hasAttribute('disabled')).toBe(false);
      expect(refreshed.getAttribute('aria-checked')).toBe('false');
      expect(within(refreshed.closest('div.rounded-lg') as HTMLElement).getByRole('button', { name: 'Delete' })).toBeTruthy();
    });
  });

  it('keeps the list mounted without flashing loading text while refreshing after toggle', async () => {
    let resolveRefresh: (value: unknown) => void = () => {};
    toggleApiKey.mockResolvedValue(jsonResponse({ success: true }));
    render(<CredentialsSettingsTab />);

    const apiKeySwitch = await screen.findByRole('switch', { name: 'videostudio' });
    listApiKeys.mockReturnValue(new Promise((resolve) => {
      resolveRefresh = resolve;
    }));

    fireEvent.click(apiKeySwitch);

    await waitFor(() => expect(listApiKeys).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Loading...')).toBeNull();
    expect(screen.getByRole('switch', { name: 'videostudio' })).toBe(apiKeySwitch);
    expect(apiKeySwitch.hasAttribute('disabled')).toBe(true);

    resolveRefresh(jsonResponse(apiKeysFixture({ active1: 0 })));
    await waitFor(() => {
      expect(apiKeySwitch.hasAttribute('disabled')).toBe(false);
      expect(apiKeySwitch.getAttribute('aria-checked')).toBe('false');
    });
  });

  it('toggles GitHub credentials independently and re-enables on error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    toggleCredential.mockResolvedValue(jsonResponse({ error: 'toggle failed' }, 500));
    render(<CredentialsSettingsTab />);

    const githubSwitch = await screen.findByRole('switch', { name: 'personal-repos' });
    fireEvent.click(githubSwitch);

    await waitFor(() => expect(toggleCredential).toHaveBeenCalledWith(1, false));
    await waitFor(() => expect(githubSwitch.hasAttribute('disabled')).toBe(false));
    expect(githubSwitch.getAttribute('aria-checked')).toBe('true');
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
