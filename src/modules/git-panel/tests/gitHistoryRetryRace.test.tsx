import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import { api } from '@/shared/api';
import type { Project } from '@/shared/types';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const sampleProject = {
  projectId: 'proj-1',
  name: 'demo',
  displayName: 'demo',
  fullPath: '/tmp/demo',
} as Project;

afterEach(() => {
  vi.restoreAllMocks();
});

test('useGitPanelController resets nextOffset when offset=0 refresh fails and clears loading on history unmount', async () => {
  vi.spyOn(api.git, 'status').mockResolvedValue(jsonRes({ branch: 'main', modified: [], added: [], deleted: [], untracked: [] }));
  vi.spyOn(api.git, 'branches').mockResolvedValue(jsonRes({ branches: ['main'] }));
  vi.spyOn(api.git, 'remoteStatus').mockResolvedValue(jsonRes({ hasRemote: false }));

  const offsetsSeen: number[] = [];
  let failOffsetZero = false;
  let holdSecondRequest = false;
  vi.spyOn(api.git, 'commits').mockImplementation(async (_id, params, init) => {
    const offset = params?.offset ?? 0;
    offsetsSeen.push(offset);
    if (holdSecondRequest) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }
    if (offset === 0 && failOffsetZero) {
      return jsonRes({ error: 'git log failed' }, 500);
    }
    return jsonRes({
      commits: [{ hash: `h-${offset}`, author: 'a', email: 'a@b', date: 'now', message: `m-${offset}`, stats: '' }],
      hasMore: offset === 0,
    });
  });

  const { result, rerender } = renderHook(
    ({ activeView }: { activeView: 'changes' | 'history' | 'compare' }) =>
      useGitPanelController({ selectedProject: sampleProject, activeView }),
    { initialProps: { activeView: 'history' as 'changes' | 'history' | 'compare' } },
  );

  // First load succeeds with hasMore=true -> nextOffset becomes 1.
  await waitFor(() => {
    expect(result.current.recentCommits).toHaveLength(1);
    expect(result.current.isLoadingCommits).toBe(false);
  });

  // Switch away and back with offset=0 failing -> Retry must request offset=0, NOT stale offset=1.
  failOffsetZero = true;
  rerender({ activeView: 'changes' });
  rerender({ activeView: 'history' });
  await waitFor(() => {
    expect(result.current.commitLoadFailed).toBe(true);
  });

  failOffsetZero = false;
  await act(async () => {
    result.current.loadMoreCommits?.();
  });
  await waitFor(() => {
    expect(result.current.commitLoadFailed).toBe(false);
  });
  expect(offsetsSeen).toEqual([0, 0, 0]);

  // Switch away mid-flight -> isLoadingCommits must not stay stuck true.
  holdSecondRequest = true;
  rerender({ activeView: 'changes' });
  rerender({ activeView: 'history' });
  await waitFor(() => {
    expect(result.current.isLoadingCommits).toBe(true);
  });
  rerender({ activeView: 'changes' });
  await waitFor(() => {
    expect(result.current.isLoadingCommits).toBe(false);
  });
});
