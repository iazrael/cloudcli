import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import type { Project } from '@/shared/types';

const git = vi.hoisted(() => ({
  status: vi.fn(), branches: vi.fn(), remoteStatus: vi.fn(),
  fetch: vi.fn(), pull: vi.fn(), push: vi.fn(), stage: vi.fn(), unstage: vi.fn(),
  discard: vi.fn(), deleteUntracked: vi.fn(),
}));
vi.mock('@/shared/api', () => ({ api: { git } }));
vi.mock('@/shared/hooks/useSelectedProvider', () => ({ useSelectedProvider: () => 'codex' }));

const project = { projectId: 'repo' } as Project;
const ok = (payload: object) => ({ json: async () => payload });
beforeEach(() => {
  for (const fn of Object.values(git)) fn.mockReset().mockResolvedValue(ok({ success: true }));
  git.status.mockResolvedValue(ok({ branch: 'main' }));
});
afterEach(cleanup);

async function openGitPanel() {
  const { result } = renderHook(() => useGitPanelController({ selectedProject: project, activeView: 'changes' }));
  await waitFor(() => expect(result.current.currentBranch).toBe('main'));
  vi.clearAllMocks();
  return result;
}

test('fetch alone refreshes branch refs; pull/push only refresh local and remote status', async () => {
  const panel = await openGitPanel();
  for (const [operation, handler] of [
    ['fetch', 'handleFetch'], ['pull', 'handlePull'], ['push', 'handlePush'],
  ] as const) {
    vi.clearAllMocks();
    await act(() => panel.current[handler]());
    expect(git[operation]).toHaveBeenCalledExactlyOnceWith('repo');
    expect(git.status).toHaveBeenCalledTimes(1);
    expect(git.remoteStatus).toHaveBeenCalledTimes(1);
    expect(git.branches).toHaveBeenCalledTimes(operation === 'fetch' ? 1 : 0);
  }
});

test('index and working-tree actions keep distinct paths, error channels and empty selection handling', async () => {
  const panel = await openGitPanel();
  for (const [operation, handler] of [['stage', 'stageFiles'], ['unstage', 'unstageFiles']] as const) {
    await act(async () => expect(await panel.current[handler]([])).toBe(false));
    expect(git[operation]).not.toHaveBeenCalled();
    await act(async () => expect(await panel.current[handler](['a', 'dir/b'])).toBe(true));
    expect(git[operation]).toHaveBeenCalledExactlyOnceWith('repo', ['a', 'dir/b']);
    git[operation].mockResolvedValueOnce(ok({ success: false, error: 'index locked' }));
    await act(async () => expect(await panel.current[handler](['a'])).toBe(false));
    expect(panel.current.operationError).toBe('index locked');
    act(() => panel.current.clearOperationError());
  }
  for (const [operation, handler] of [['discard', 'discardChanges'], ['deleteUntracked', 'deleteUntrackedFile']] as const) {
    await act(() => panel.current[handler]('dir/b'));
    expect(git[operation]).toHaveBeenCalledExactlyOnceWith('repo', 'dir/b');
    expect(panel.current.operationError).toBeNull();
  }
});
