import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  resetProviderAuthStatusCache,
  useProviderAuthStatus,
} from '@/modules/provider-auth/hooks/useProviderAuthStatus';

const authStatusMock = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      authStatus: (provider: string) => authStatusMock(provider),
    },
  },
}));

describe('useProviderAuthStatus cache', () => {
  afterEach(() => {
    authStatusMock.mockReset();
    resetProviderAuthStatusCache();
  });

  it('reuses cached installed status on remount instead of flashing all providers', async () => {
    authStatusMock.mockImplementation(async (provider: string) => new Response(
      JSON.stringify({
        success: true,
        data: {
          installed: provider !== 'cursor' && provider !== 'opencode',
          authenticated: provider === 'claude',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));

    const first = renderHook(() => useProviderAuthStatus());
    await act(async () => {
      await first.result.current.refreshProviderAuthStatuses();
    });
    first.unmount();

    // A newly mounted dialog (e.g. reopening Settings) should start with the
    // last known installed flags rather than optimistic `installed: true` for all 6.
    const second = renderHook(() => useProviderAuthStatus());
    expect(second.result.current.providerAuthStatus.cursor.installed).toBe(false);
    expect(second.result.current.providerAuthStatus.opencode.installed).toBe(false);
    expect(second.result.current.providerAuthStatus.claude.installed).toBe(true);
    expect(second.result.current.providerAuthStatus.claude.authenticated).toBe(true);
  });

  it('preserves cached installed status when a subsequent refresh fails', async () => {
    authStatusMock.mockResolvedValueOnce(new Response(
      JSON.stringify({ success: true, data: { installed: false, authenticated: false } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));

    const { result, unmount } = renderHook(() => useProviderAuthStatus());
    await act(async () => {
      await result.current.checkProviderAuthStatus('cursor');
    });
    expect(result.current.providerAuthStatus.cursor.installed).toBe(false);

    authStatusMock.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      await result.current.checkProviderAuthStatus('cursor');
    });
    expect(result.current.providerAuthStatus.cursor.installed).toBe(false);
    unmount();

    const remounted = renderHook(() => useProviderAuthStatus());
    expect(remounted.result.current.providerAuthStatus.cursor.installed).toBe(false);
  });
});
