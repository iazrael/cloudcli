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
          installed: provider !== 'opencode',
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
    // last known installed flags rather than optimistic `installed: true` for every provider.
    const second = renderHook(() => useProviderAuthStatus());
    expect(authStatusMock.mock.calls.map(([provider]) => provider).sort()).toEqual(
      ['antigravity', 'claude', 'codex', 'opencode', 'zcode'],
    );
    expect(second.result.current.providerAuthStatus).not.toHaveProperty('cursor');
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
      await result.current.checkProviderAuthStatus('zcode');
    });
    expect(result.current.providerAuthStatus.zcode.installed).toBe(false);

    authStatusMock.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      await result.current.checkProviderAuthStatus('zcode');
    });
    expect(result.current.providerAuthStatus.zcode.installed).toBe(false);
    unmount();

    const remounted = renderHook(() => useProviderAuthStatus());
    expect(remounted.result.current.providerAuthStatus.zcode.installed).toBe(false);
  });
  it('does not re-display a cached plan on remount before a fresh auth status', async () => {
    authStatusMock.mockResolvedValueOnce(new Response(JSON.stringify({
      success: true,
      data: {
        installed: true,
        authenticated: true,
        email: 'fixture@example.test',
        antigravityAccount: {state: 'verified', tier: 'Google AI Pro', observedAt: Date.now()},
      },
    }), {status: 200}));

    const first = renderHook(() => useProviderAuthStatus());
    await act(async () => {
      await first.result.current.checkProviderAuthStatus('antigravity');
    });
    expect(first.result.current.providerAuthStatus.antigravity.antigravityAccount?.tier).toBe('Google AI Pro');
    first.unmount();

    const remounted = renderHook(() => useProviderAuthStatus());
    expect(remounted.result.current.providerAuthStatus.antigravity.antigravityAccount).toEqual({state: 'unknown'});
    expect(remounted.result.current.providerAuthStatus.antigravity.email).toBeNull();
  });

  it('ignores a slow old Antigravity status after a newer status has returned', async () => {
    let resolveOld!: (response: Response) => void;
    authStatusMock.mockImplementationOnce(() => new Promise<Response>(resolve => {resolveOld = resolve;}));
    authStatusMock.mockResolvedValueOnce(new Response(JSON.stringify({
      success: true,
      data: {installed: true, authenticated: false, antigravityAccount: {state: 'auth_required'}},
    }), {status: 200}));
    const {result} = renderHook(() => useProviderAuthStatus());
    let old!: Promise<unknown>;
    act(() => {old = result.current.checkProviderAuthStatus('antigravity');});
    await act(async () => {await result.current.checkProviderAuthStatus('antigravity');});
    await act(async () => {
      resolveOld(new Response(JSON.stringify({
        success: true,
        data: {installed: true, authenticated: true, antigravityAccount: {state: 'verified', tier: 'Old Plan'}},
      }), {status: 200}));
      await old;
    });
    expect(result.current.providerAuthStatus.antigravity.antigravityAccount).toEqual({state: 'auth_required'});
  });

});
