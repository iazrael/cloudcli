import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project, RecentConversationListItem } from '@/shared/types';

/**
 * Projects keep pinned sessions at the top of each project's session list;
 * Conversations renders pinned sessions in a dedicated top section via
 * SessionPinsContext and keeps the paginated recent list in recency order.
 */

const recentConversationsResponse = vi.fn();
const setSessionPinnedResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: () => recentConversationsResponse(),
    setSessionPinned: (sessionId: string, isPinned: boolean) => setSessionPinnedResponse(sessionId, isPinned),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');
const { getAllSessions } = await import('@/modules/sidebar/utils/sidebarProjectFormatting');

const t = ((key: string) => key) as unknown as TFunction;

const conversation = (
  sessionId: string,
  lastActivity: string,
  isPinned = false,
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'repo',
  sessionTitle: sessionId,
  lastActivity,
  isPinned,
});

const NO_PROJECTS: Project[] = [];
const NO_SESSIONS: ReadonlySet<string> = new Set<string>();

const renderController = (onRefresh = vi.fn()) => {
  const callbacks = {
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    setSidebarVisible: vi.fn(),
  };
  return renderHook(() => useSidebarController({
    projects: NO_PROJECTS,
    selectedProject: null,
    selectedSession: null,
    activeSessions: NO_SESSIONS,
    backgroundSessionIds: NO_SESSIONS,
    isLoading: false,
    isMobile: false,
    t,
    onRefresh,
    ...callbacks,
    sidebarVisible: true,
  }));
};

const openConversationsTab = async (onRefresh = vi.fn()) => {
  const rendered = renderController(onRefresh);
  act(() => {
    rendered.result.current.setSearchMode('conversations');
  });
  await waitFor(() => {
    assert.equal(rendered.result.current.recentConversations.length, 3);
  });
  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  recentConversationsResponse.mockReset();
  setSessionPinnedResponse.mockReset();
  recentConversationsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        conversations: [
          conversation('newest', '2026-09-22T12:00:00.000Z'),
          conversation('middle', '2026-09-22T11:00:00.000Z'),
          conversation('oldest', '2026-09-22T10:00:00.000Z'),
        ],
        total: 3,
        hasMore: false,
      },
    }),
  });
  setSessionPinnedResponse.mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
});

test('a project lists pinned sessions first, each group newest first', () => {
  const project: Project = {
    projectId: 'project-1',
    displayName: 'repo',
    fullPath: '/repo',
    sessions: [
      { id: 'new', lastActivity: '2026-09-22T12:00:00.000Z' },
      { id: 'old-pinned', lastActivity: '2026-09-20T12:00:00.000Z', isPinned: true },
      { id: 'mid', lastActivity: '2026-09-21T12:00:00.000Z' },
      { id: 'mid-pinned', lastActivity: '2026-09-21T13:00:00.000Z', isPinned: true },
    ],
  };

  assert.deepEqual(getAllSessions(project).map((session) => session.id), ['mid-pinned', 'old-pinned', 'new', 'mid']);
});

test('pinning updates the session flag in place without triggering a full projects refresh', async () => {
  const onRefresh = vi.fn();
  const { result } = await openConversationsTab(onRefresh);

  await act(async () => {
    await result.current.setSessionPinned('oldest', true);
  });

  assert.deepEqual(setSessionPinnedResponse.mock.calls, [['oldest', true]]);
  assert.equal(result.current.recentConversations.find((c) => c.sessionId === 'oldest')?.isPinned, true);
  assert.equal(onRefresh.mock.calls.length, 0);
});

test('a failed pin request leaves the list untouched and does not call window.alert', async () => {
  const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const onRefresh = vi.fn();
  setSessionPinnedResponse.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
  const { result } = await openConversationsTab(onRefresh);

  await act(async () => {
    await result.current.setSessionPinned('oldest', true);
  });

  assert.equal(result.current.recentConversations.find((c) => c.sessionId === 'oldest')?.isPinned, false);
  assert.equal(alertSpy.mock.calls.length, 0);
  assert.equal(onRefresh.mock.calls.length, 0);
  alertSpy.mockRestore();
});
