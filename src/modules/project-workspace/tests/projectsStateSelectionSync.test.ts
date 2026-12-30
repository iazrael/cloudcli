import assert from 'node:assert/strict';

import { act, render, renderHook, waitFor } from '@testing-library/react';
import { createElement, startTransition, Suspense, useLayoutEffect } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ServerEvent, Project } from '@/shared/types';

/**
 * Regression guard for the stable workspace selection projection.
 *
 * `selectedProject` used to hold a full copy of one row of `projects`. `fetchProjects` used to
 * write only `projects`, so renaming the selected project — which reaches this
 * path through paletteOps.refreshProjects — left the workspace header and the
 * document title showing the old name until an unrelated websocket frame
 * happened to fire.
 */

const projectsResponse = vi.fn();
const sessionDetailsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => sessionDetailsResponse(),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const buildProject = (overrides: Partial<Project> = {}): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Original name',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
  ...overrides,
});

const respondWith = (projects: Project[]) => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => projects,
  });
};

type ServerEventListener = (event: ServerEvent) => void;

const listeners = new Set<ServerEventListener>();

const emit = (event: ServerEvent) => {
  for (const listener of listeners) {
    listener(event);
  }
};

const renderProjectsState = async (sessionId?: string) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(() =>
    useProjectsState({
      sessionId,
      navigate: vi.fn(),
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  sessionDetailsResponse.mockReset();
  sessionDetailsResponse.mockResolvedValue({ ok: false });
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('a refresh that renames the selected project updates the selected copy', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();

  // A single project auto-selects, which is how the workspace header gets its value.
  await waitFor(() => {
    assert.equal(result.current.selectedProject?.displayName, 'Original name');
  });

  respondWith([buildProject({ displayName: 'Renamed' })]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(result.current.selectedProject?.displayName, 'Renamed');
  assert.equal(result.current.projects[0].displayName, 'Renamed');
});

test('a refresh that changes nothing workspace-visible keeps the selected object identity', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.ok(result.current.selectedProject);
  });
  const selectedBefore = result.current.selectedProject;

  // Same metadata, new session rows — the sidebar changes, the workspace must not.
  respondWith([
    buildProject({
      sessions: [{ id: 'session-1', summary: 'a session' }],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(
    result.current.selectedProject,
    selectedBefore,
    'selectedProject must keep its identity so the main region does not re-render',
  );
});

test('a refresh that no longer lists the selected project leaves the selection alone', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.ok(result.current.selectedProject);
  });
  const selectedBefore = result.current.selectedProject;

  respondWith([buildProject({ projectId: 'project-2', displayName: 'Other' })]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(result.current.selectedProject, selectedBefore);
});

test('a superseded refresh does not revert the selection', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.selectedProject?.displayName, 'Original name');
  });

  // An older in-flight request resolves after a newer one. Applying it would put
  // the pre-rename name back in the workspace header.
  let releaseStaleResponse: (() => void) | null = null;
  const staleResponse = new Promise<void>((resolve) => {
    releaseStaleResponse = resolve;
  });
  projectsResponse.mockImplementationOnce(async () => {
    await staleResponse;
    return { ok: true, json: async () => [buildProject({ displayName: 'Stale name' })] };
  });

  const stale = result.current.refreshProjectsSilently();

  respondWith([buildProject({ displayName: 'Renamed' })]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });
  assert.equal(result.current.selectedProject?.displayName, 'Renamed');

  await act(async () => {
    releaseStaleResponse?.();
    await stale;
  });

  assert.equal(
    result.current.selectedProject?.displayName,
    'Renamed',
    'a superseded response must not overwrite a newer one',
  );
});

test('a websocket reconnect re-syncs the project list', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });

  // A session created while the socket was down is only in the server's copy:
  // the list is maintained by incremental deltas, so nothing else recovers it.
  respondWith([
    buildProject(),
    buildProject({ projectId: 'project-2', displayName: 'Created while offline' }),
  ]);

  await act(async () => {
    emit({ kind: 'websocket_reconnected', timestamp: Date.now() });
    await Promise.resolve();
  });

  await waitFor(() => {
    assert.equal(result.current.projects.length, 2);
  });
  assert.equal(result.current.projects[1].displayName, 'Created while offline');
});

test('a superseded first load never renders the sidebar as empty', async () => {
  // The mount fetch is held open so a refresh can supersede it, which is what
  // the websocket's reconnect re-sync does on a real page load.
  let releaseFirstLoad: (() => void) | null = null;
  const firstLoadInFlight = new Promise<void>((resolve) => {
    releaseFirstLoad = resolve;
  });
  projectsResponse.mockImplementationOnce(async () => {
    await firstLoadInFlight;
    return { ok: true, json: async () => [buildProject()] };
  });

  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  // Every render the sidebar would have seen. The bug is not a final state but a
  // frame: `isLoadingProjects` went false while `projects` was still empty, so
  // SidebarProjectsState rendered "No projects found" for as long as the newest
  // response took to land.
  const renderedStates: Array<{ isLoading: boolean; projectCount: number }> = [];
  const { result } = renderHook(() => {
    const state = useProjectsState({
      sessionId: undefined,
      navigate: vi.fn(),
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    });
    renderedStates.push({
      isLoading: state.isLoadingProjects,
      projectCount: state.projects.length,
    });
    return state;
  });

  let releaseRefresh: (() => void) | null = null;
  const refreshInFlight = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  projectsResponse.mockImplementationOnce(async () => {
    await refreshInFlight;
    return { ok: true, json: async () => [buildProject()] };
  });

  let refresh: Promise<void> | null = null;
  act(() => {
    refresh = result.current.refreshProjectsSilently();
  });

  // The superseded mount response resolves first and returns without writing
  // `projects`, then the newest one lands.
  await act(async () => {
    releaseFirstLoad?.();
    await firstLoadInFlight;
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    releaseRefresh?.();
    await refresh;
  });

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  assert.equal(result.current.isLoadingProjects, false);
  assert.ok(
    !renderedStates.some((state) => !state.isLoading && state.projectCount === 0),
    `the sidebar must never see a settled empty list while the load is still in flight: ${JSON.stringify(renderedStates)}`,
  );
});

test('a websocket reconnect refresh updates the selected session title and worktree metadata', async () => {
  respondWith([
    buildProject({
      sessions: [{ id: 'session-1', summary: 'Untitled Session', __provider: 'antigravity' }],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });

  act(() => {
    result.current.handleSessionSelect(result.current.projects[0].sessions![0]);
  });
  assert.equal(result.current.selectedSession?.summary, 'Untitled Session');

  respondWith([
    buildProject({
      sessions: [
        {
          id: 'session-1',
          summary: '优化录音按钮长按动画',
          __provider: 'antigravity',
          worktreePath: '/repo/.worktrees/voice',
          worktreeBranch: 'feat/voice',
        },
      ],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);

  await act(async () => {
    emit({ kind: 'websocket_reconnected', timestamp: Date.now() });
    await Promise.resolve();
  });

  await waitFor(() => {
    assert.equal(result.current.selectedSession?.summary, '优化录音按钮长按动画');
  });
  assert.equal(result.current.selectedSession?.worktreeBranch, 'feat/voice');
});

test('a refresh that only changes sidebar activity fields keeps selectedSession identity', async () => {
  respondWith([
    buildProject({
      sessions: [
        {
          id: 'session-1',
          summary: '稳定标题',
          __provider: 'antigravity',
          __projectId: 'project-1',
          lastActivity: '2026-12-27T09:00:00.000Z',
          messageCount: 2,
        },
      ],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });

  act(() => {
    result.current.handleSessionSelect(result.current.projects[0].sessions![0]);
  });
  const selectedBefore = result.current.selectedSession;

  respondWith([
    buildProject({
      sessions: [
        {
          id: 'session-1',
          summary: '稳定标题',
          __provider: 'antigravity',
          __projectId: 'project-1',
          lastActivity: '2026-12-27T09:05:00.000Z',
          messageCount: 6,
        },
      ],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(result.current.selectedSession, selectedBefore);
});

test('session_upserted syncs worktree metadata onto selectedSession even when summary is unchanged', async () => {
  respondWith([
    buildProject({
      sessions: [{ id: 'session-1', summary: '现有标题', __provider: 'codex', __projectId: 'project-1' }],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });

  act(() => {
    result.current.handleSessionSelect(result.current.projects[0].sessions![0]);
  });

  act(() => {
    emit({
      kind: 'session_upserted',
      sessionId: 'session-1',
      providerSessionId: null,
      provider: 'codex',
      session: {
        id: 'session-1',
        summary: '现有标题',
        messageCount: 3,
        lastActivity: '2026-12-27T09:10:00.000Z',
        worktreePath: '/repo/.worktrees/fix',
        worktreeBranch: 'fix/sync',
      },
      project: {
        projectId: 'project-1',
        path: '/repo',
        fullPath: '/repo',
        displayName: 'Original name',
        isStarred: false,
      },
      timestamp: '2026-12-27T09:10:00.000Z',
    });
  });

  assert.equal(result.current.selectedSession?.worktreeBranch, 'fix/sync');
  assert.equal(result.current.selectedSession?.worktreePath, '/repo/.worktrees/fix');
});

test('an off-page session keeps only lookup selection metadata until its authoritative page arrives', async () => {
  const project = buildProject({
    sessions: [{ id: 'recent', summary: 'Recent', __provider: 'codex' }],
    sessionMeta: { total: 2, hasMore: true },
  });
  respondWith([project]);
  sessionDetailsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: { sessionId: 'older', provider: 'codex', summary: 'Off-page title', project: {
        projectId: project.projectId, path: project.path, fullPath: project.fullPath, displayName: project.displayName,
      } },
    }),
  });
  const { result } = await renderProjectsState('older');
  await waitFor(() => assert.equal(result.current.selectedSession?.summary, 'Off-page title'));
  assert.deepEqual(result.current.projects[0].sessions?.map((row) => row.id), ['recent']);
  assert.equal(result.current.selectedProject?.projectId, project.projectId);
  assert.equal(result.current.selectedProject?.sessions, undefined);

  respondWith([buildProject({
    sessions: [project.sessions![0], { id: 'older', summary: 'Current title', __provider: 'codex' }],
    sessionMeta: { total: 2, hasMore: false },
  })]);
  await act(async () => result.current.refreshProjectsSilently());
  await waitFor(() => assert.equal(result.current.selectedSession?.summary, 'Current title'));
  assert.deepEqual(result.current.projects[0].sessions?.map((row) => row.id), ['recent', 'older']);
  assert.equal(sessionDetailsResponse.mock.calls.length, 1);
});

test('a suspended selection render cannot change the identity seen by an external removal event', async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const a = { id: 'a', summary: 'Visible A', __provider: 'codex' as const };
  const b = { id: 'b', summary: 'Pending B', __provider: 'codex' as const };
  respondWith([buildProject({ sessions: [a, b], sessionMeta: { total: 2, hasMore: false } })]);
  const navigate = vi.fn();
  const subscribe = (listener: ServerEventListener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const never = new Promise<void>(() => {});
  let committed: ReturnType<typeof useProjectsState> | null = null;
  const attemptedPending = vi.fn();
  function Probe() {
    const state = useProjectsState({ navigate: navigate as never, subscribe, isMobile: false, isSessionProcessing: () => false });
    useLayoutEffect(() => { committed = state; }, [state]);
    if (state.selectedSession?.id === 'b') {
      attemptedPending();
      throw never;
    }
    return createElement('span', null, state.selectedSession?.id || 'draft');
  }
  const screen = render(createElement(Suspense, { fallback: 'Loading' }, createElement(Probe)));
  await waitFor(() => assert.equal(committed?.projects.length, 1));
  await act(async () => committed!.handleSessionSelect(a));
  assert.equal(screen.container.textContent, 'a');

  await act(async () => startTransition(() => committed!.handleSessionSelect(b)));
  await waitFor(() => assert.ok(attemptedPending.mock.calls.length > 0));
  assert.equal(screen.container.textContent, 'a', 'A is still the committed visible selection');
  navigate.mockClear();

  // An external delete should compare against the committed selection A,
  // not B from the interrupted/suspended render.
  act(() => emit({ kind: 'session_removed', sessionIds: ['a'], timestamp: new Date().toISOString() }));
  assert.ok(navigate.mock.calls.some(([path]) => path === '/'), 'removing the visible selection still leaves it');
  screen.unmount();
});
