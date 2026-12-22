import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { storeAuthToken } from '@/shared/authToken';
import { clearBotsListCache, useBotsList } from '@/shared/hooks/useBotsList';
import type { BotSummary } from '@/shared/types';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createSignedInJwt(userId: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const payload = btoa(JSON.stringify({ userId, iat: nowSec, exp: nowSec + 3600 }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${payload}.signature`;
}

const SAMPLE_BOT: BotSummary = {
  botId: 'bot-user-a',
  projectPath: '/workspaces/demo',
  slug: 'demo-bot',
  name: 'Demo Bot',
  avatar: null,
  status: 'active',
  defaultProvider: 'claude',
  defaultModel: 'claude-sonnet-4',
  defaultEffort: 'medium',
  permissionMode: 'acceptEdits',
  soulPrompt: '',
  workingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
  scheduledJobCount: 0,
  enabledScheduledJobCount: 0,
  activeSessionCount: 0,
  latestSessionId: null,
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('auth-token');
  clearBotsListCache();
});

describe('useBotsList', () => {
  test('P2-1: invalidates cached Bots on cross-tab logout after signing in from an anonymous session', async () => {
    localStorage.removeItem('auth-token');
    clearBotsListCache();

    // Start signed out (anonymous scope), then sign in via storeAuthToken (dispatches AUTH_TOKEN_REFRESHED_EVENT).
    const token = createSignedInJwt('user-alpha');
    expect(storeAuthToken(token)).toBe(true);

    const listSpy = vi.spyOn(api.bots, 'list')
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { bots: [] } }));

    const { result } = renderHook(() => useBotsList({ includeArchived: false }));
    await waitFor(() => expect(result.current.bots).toHaveLength(1));
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Another tab logs out -> removes auth-token and fires StorageEvent.
    act(() => {
      localStorage.removeItem('auth-token');
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth-token', oldValue: token, newValue: null }));
    });

    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.bots).toEqual([]));
  });

  test('P2-2: switching includeArchived while a manual reload is in flight settles loading=false and surfaces error on failure', async () => {
    let resolveManualRetry!: (res: Response) => void;
    const manualRetryDeferred = new Promise<Response>((resolve) => {
      resolveManualRetry = resolve;
    });

    const listSpy = vi.spyOn(api.bots, 'list')
      // 1. Cold start for includeArchived=false fails.
      .mockResolvedValueOnce(jsonResponse({ success: false, error: 'HTTP 500' }, 500))
      // 2. Manual retry hangs while user toggles filter.
      .mockImplementationOnce(() => manualRetryDeferred)
      // 3. New filter includeArchived=true also fails.
      .mockResolvedValueOnce(jsonResponse({ success: false, error: 'HTTP 500' }, 500));

    const { result, rerender } = renderHook(
      ({ includeArchived }) => useBotsList({ includeArchived }),
      { initialProps: { includeArchived: false } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('HTTP 500');

    // Trigger manual retry (in flight), then switch filter before it resolves.
    let retryPromise!: Promise<void>;
    act(() => {
      retryPromise = result.current.reload();
    });
    expect(result.current.loading).toBe(true);

    rerender({ includeArchived: true });

    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.bots).toEqual([]);
    expect(result.current.error).toBe('HTTP 500');

    // Cleanly settle the superseded retry request.
    resolveManualRetry(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }));
    await act(async () => {
      await retryPromise;
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.bots).toEqual([]);
    expect(result.current.error).toBe('HTTP 500');
  });
});
