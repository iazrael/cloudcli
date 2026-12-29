import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

vi.mock('@/shared/api', () => ({
  authenticatedFetch: vi.fn(async () => ({
    json: async () => ({ success: true, data: { models: { DEFAULT: 'test-model', OPTIONS: [] } } }),
  })),
}));

vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilitiesMap: () => ({ capabilities: {} }),
}));

beforeEach(() => localStorage.clear());
afterEach(resetUserPreferences);

test.each([
  { account: 'claude', browser: 'codex', expected: 'codex' },
  { account: 'cursor', browser: 'codex', expected: 'cursor' },
  { account: 'opencode', browser: 'cursor', expected: 'opencode' },
])('new chat opens as $expected with account $account and browser $browser', async ({ account, browser, expected }) => {
  writeUserPreference('selectedProvider', account);
  localStorage.setItem('selected-provider', browser);
  const { result } = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));
  await waitFor(() => expect(result.current.providerModelsLoading).toBe(false));
  expect(result.current.provider).toBe(expected);
});

test('an active selection replaces the last chat provider across remounts', async () => {
  localStorage.setItem('selected-provider', 'codex');
  const { result, unmount } = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));
  await waitFor(() => expect(result.current.providerModelsLoading).toBe(false));
  act(() => result.current.setProvider('opencode'));
  unmount();

  const nextChat = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));
  await waitFor(() => expect(nextChat.result.current.providerModelsLoading).toBe(false));
  expect(nextChat.result.current.provider).toBe('opencode');
});
