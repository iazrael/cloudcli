import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';

import { initI18n } from '@/modules/i18n';
import { useCredentialsSettings } from '@/modules/settings/hooks/useCredentialsSettings';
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
  it('renders API keys and GitHub credentials with accessible switches and exposes delete only for inactive rows', async () => {
    render(<CredentialsSettingsTab />);

    const activeKeySwitch = await screen.findByRole('switch', { name: 'videostudio' });
    const inactiveKeySwitch = screen.getByRole('switch', { name: 'ci-runner' });
    const githubSwitch = screen.getByRole('switch', { name: 'personal-repos' });

    expect(activeKeySwitch.getAttribute('aria-checked')).toBe('true');
    expect(inactiveKeySwitch.getAttribute('aria-checked')).toBe('false');
    expect(githubSwitch.getAttribute('aria-checked')).toBe('true');

    const activeKeyRow = screen.getByText('videostudio').closest('div.rounded-lg') as HTMLElement;
    const inactiveKeyRow = screen.getByText('ci-runner').closest('div.rounded-lg') as HTMLElement;
    const activeGithubRow = screen.getByText('personal-repos').closest('div.rounded-lg') as HTMLElement;
    expect(within(activeKeyRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(activeGithubRow).queryByRole('button', { name: 'Delete' })).toBeNull();

    const inactiveDeleteButton = within(inactiveKeyRow).getByRole('button', { name: 'Delete' });
    expect(inactiveDeleteButton.hasAttribute('disabled')).toBe(false);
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
    expect(toggleApiKey).toHaveBeenCalledWith('1', false);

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

    await waitFor(() => expect(toggleCredential).toHaveBeenCalledWith('1', false));
    await waitFor(() => expect(githubSwitch.hasAttribute('disabled')).toBe(false));
    expect(githubSwitch.getAttribute('aria-checked')).toBe('true');
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('guards same-tick double toggles synchronously so only one request is dispatched', async () => {
    let resolveToggle: (value: unknown) => void = () => {};
    toggleApiKey.mockReturnValue(new Promise((resolve) => {
      resolveToggle = resolve;
    }));

    const { result } = renderHook(() => useCredentialsSettings({
      confirmDeleteApiKeyText: 'Delete API key?',
      confirmDeleteGithubCredentialText: 'Delete GitHub credential?',
    }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.apiKeys[0].id).toBe('1');
    expect(result.current.apiKeys[0].is_active).toBe(true);

    let firstPromise: Promise<void> = Promise.resolve();
    let secondPromise: Promise<void> = Promise.resolve();
    act(() => {
      firstPromise = result.current.toggleApiKey('1', true);
      secondPromise = result.current.toggleApiKey('1', true);
    });

    expect(toggleApiKey).toHaveBeenCalledTimes(1);

    resolveToggle(jsonResponse({ success: true }));
    await act(async () => {
      await Promise.all([firstPromise, secondPromise]);
    });
  });

  it('disables the Delete button while an inactive credential toggle request is in flight', async () => {
    let resolveKeyToggle: (value: unknown) => void = () => {};
    let resolveGithubToggle: (value: unknown) => void = () => {};
    listCredentials.mockResolvedValue(jsonResponse(githubCredentialsFixture({ active1: 0 })));
    toggleApiKey.mockReturnValue(new Promise((resolve) => {
      resolveKeyToggle = resolve;
    }));
    toggleCredential.mockReturnValue(new Promise((resolve) => {
      resolveGithubToggle = resolve;
    }));

    render(<CredentialsSettingsTab />);

    const inactiveKeySwitch = await screen.findByRole('switch', { name: 'ci-runner' });
    const inactiveKeyRow = screen.getByText('ci-runner').closest('div.rounded-lg') as HTMLElement;
    const inactiveKeyDelete = within(inactiveKeyRow).getByRole('button', { name: 'Delete' });

    const inactiveGithubSwitch = screen.getByRole('switch', { name: 'personal-repos' });
    const inactiveGithubRow = screen.getByText('personal-repos').closest('div.rounded-lg') as HTMLElement;
    const inactiveGithubDelete = within(inactiveGithubRow).getByRole('button', { name: 'Delete' });

    fireEvent.click(inactiveKeySwitch);
    await waitFor(() => expect(inactiveKeyDelete.hasAttribute('disabled')).toBe(true));
    expect(inactiveGithubDelete.hasAttribute('disabled')).toBe(false);

    fireEvent.click(inactiveGithubSwitch);
    await waitFor(() => expect(inactiveGithubDelete.hasAttribute('disabled')).toBe(true));

    listApiKeys.mockResolvedValue(jsonResponse(apiKeysFixture({ active2: 1 })));
    listCredentials.mockResolvedValue(jsonResponse(githubCredentialsFixture({ active1: 1 })));
    resolveKeyToggle(jsonResponse({ success: true }));
    resolveGithubToggle(jsonResponse({ success: true }));

    await waitFor(() => {
      expect(inactiveKeySwitch.getAttribute('aria-checked')).toBe('true');
      expect(inactiveGithubSwitch.getAttribute('aria-checked')).toBe('true');
    });
  });

  it('ignores out-of-order refresh responses so stale data cannot overwrite newer state', async () => {
    let resolveSlowRefresh: (value: unknown) => void = () => {};
    let resolveFastRefresh: (value: unknown) => void = () => {};
    toggleApiKey.mockResolvedValue(jsonResponse({ success: true }));

    render(<CredentialsSettingsTab />);
    const key1Switch = await screen.findByRole('switch', { name: 'videostudio' });
    const key2Switch = screen.getByRole('switch', { name: 'ci-runner' });

    // Next two refresh calls return controllable promises so the second can settle first.
    listApiKeys
      .mockReturnValueOnce(new Promise((resolve) => {
        resolveSlowRefresh = resolve;
      }))
      .mockReturnValueOnce(new Promise((resolve) => {
        resolveFastRefresh = resolve;
      }));

    // Toggle key 1 (triggers slow refresh #1), then toggle key 2 (triggers fast refresh #2).
    fireEvent.click(key1Switch);
    await waitFor(() => expect(listApiKeys).toHaveBeenCalledTimes(2));

    fireEvent.click(key2Switch);
    await waitFor(() => expect(listApiKeys).toHaveBeenCalledTimes(3));

    // Newer refresh #2 resolves first with both switches toggled.
    resolveFastRefresh(jsonResponse(apiKeysFixture({ active1: 0, active2: 1 })));
    await waitFor(() => {
      expect(key1Switch.getAttribute('aria-checked')).toBe('false');
      expect(key2Switch.getAttribute('aria-checked')).toBe('true');
    });

    // Older refresh #1 resolves late with stale state (key2 still inactive); must be ignored.
    resolveSlowRefresh(jsonResponse(apiKeysFixture({ active1: 0, active2: 0 })));
    await waitFor(() => expect(key1Switch.hasAttribute('disabled')).toBe(false));
    expect(key1Switch.getAttribute('aria-checked')).toBe('false');
    expect(key2Switch.getAttribute('aria-checked')).toBe('true');
  });
});
