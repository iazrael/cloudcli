import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const buildInfoState = vi.hoisted(() => ({ commit: '38de75b50', buildTime: '2026-12-27 21:07', describe: 'v2.41.0-38de75b50' }));
const wsListeners = vi.hoisted(() => new Set<(event: { kind: string }) => void>());

vi.mock('@/shared/constants', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, BUILD_INFO: buildInfoState };
});

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (event: { kind: string }) => void) => {
      wsListeners.add(listener);
      return () => {
        wsListeners.delete(listener);
      };
    },
  }),
}));

vi.mock('@/shared/api', () => ({
  api: {
    system: {
      updateStatus: vi.fn(),
    },
  },
}));

import { api } from '@/shared/api';
import { useSystemUpdate } from '@/shared/hooks/useSystemUpdate';
import type { SystemUpdateStatus } from '@/shared/types';
import { isDifferentBuildCommit } from '@/shared/utils';

function makeStatus(overrides: Partial<SystemUpdateStatus> = {}): SystemUpdateStatus {
  return {
    supported: true,
    reason: null,
    installStrategy: 'fixed-runtime',
    versionSource: null,
    canStart: false,
    blockReason: 'up-to-date',
    statusError: null,
    branch: 'main',
    upstream: null,
    headCommit: '38de75b501234567890abcdef1234567890abcde',
    builtCommit: '38de75b501234567890abcdef1234567890abcde',
    remoteCommit: null,
    ahead: 0,
    behind: 0,
    diverged: false,
    dirtyFiles: [],
    availableMode: null,
    commits: [],
    lastFetchedAt: null,
    fetchError: null,
    deployConfigured: true,
    repoVersion: '2.41.0',
    job: null,
    ...overrides,
  };
}

function jsonResponse(payload: SystemUpdateStatus) {
  return new Response(JSON.stringify(payload), { status: 200 });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api.system.updateStatus).mockReset();
  wsListeners.clear();
  buildInfoState.commit = '38de75b50';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isDifferentBuildCommit', () => {
  it('matches short client hashes (including -dirty) against full server commits', () => {
    expect(isDifferentBuildCommit('38de75b501234567890abcdef1234567890abcde', '38de75b50')).toBe(false);
    expect(isDifferentBuildCommit('38de75b501234567890abcdef1234567890abcde', '38de75b50-dirty')).toBe(false);
    expect(isDifferentBuildCommit('56d78425a9999999999abcdef1234567890abcde', '38de75b50')).toBe(true);
  });

  it('returns false when either commit is absent or non-hex', () => {
    expect(isDifferentBuildCommit(null, '38de75b50')).toBe(false);
    expect(isDifferentBuildCommit('38de75b501234567890abcdef1234567890abcde', 'unknown')).toBe(false);
    expect(isDifferentBuildCommit('38de75b501234567890abcdef1234567890abcde', '')).toBe(false);
  });
});

describe('useSystemUpdate background job tracking and reload detection', () => {
  it('keeps polling every 2s while a job runs and flips reloadAvailable once the new build settles', async () => {
    vi.mocked(api.system.updateStatus)
      .mockResolvedValueOnce(jsonResponse(makeStatus({
        job: {
          id: 'job-1',
          mode: 'deploy',
          installStrategy: 'fixed-runtime',
          state: 'running',
          step: 'stage-install',
          startedAt: '2026-12-27T13:30:00.000Z',
          finishedAt: null,
          fromCommit: '38de75b501234567890abcdef1234567890abcde',
          targetCommit: '56d78425a9999999999abcdef1234567890abcde',
          error: null,
          logTail: [],
        },
      })))
      .mockResolvedValueOnce(jsonResponse(makeStatus({
        builtCommit: '56d78425a9999999999abcdef1234567890abcde',
        headCommit: '56d78425a9999999999abcdef1234567890abcde',
        job: {
          id: 'job-1',
          mode: 'deploy',
          installStrategy: 'fixed-runtime',
          state: 'succeeded',
          step: null,
          startedAt: '2026-12-27T13:30:00.000Z',
          finishedAt: '2026-12-27T13:38:00.000Z',
          fromCommit: '38de75b501234567890abcdef1234567890abcde',
          targetCommit: '56d78425a9999999999abcdef1234567890abcde',
          error: null,
          logTail: [],
        },
      })));

    const { result } = renderHook(() => useSystemUpdate());
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.isUpdating).toBe(true);
    expect(result.current.reloadAvailable).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(api.system.updateStatus).toHaveBeenCalledTimes(2);
    expect(result.current.isUpdating).toBe(false);
    expect(result.current.reloadAvailable).toBe(true);
  });

  it('re-checks status on websocket reconnect and detects a newer running build', async () => {
    vi.mocked(api.system.updateStatus)
      .mockResolvedValueOnce(jsonResponse(makeStatus()))
      .mockResolvedValueOnce(jsonResponse(makeStatus({
        builtCommit: '56d78425a9999999999abcdef1234567890abcde',
        headCommit: '56d78425a9999999999abcdef1234567890abcde',
      })));

    const { result } = renderHook(() => useSystemUpdate());
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.reloadAvailable).toBe(false);

    await act(async () => {
      for (const listener of wsListeners) {
        listener({ kind: 'websocket_reconnected' });
      }
      await Promise.resolve();
    });

    expect(api.system.updateStatus).toHaveBeenCalledTimes(2);
    expect(result.current.reloadAvailable).toBe(true);
  });
});
