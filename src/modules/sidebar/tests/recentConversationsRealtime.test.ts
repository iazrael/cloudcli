import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project, RecentConversationListItem, ServerEvent, SessionUpsertedEvent } from '@/shared/types';

const recentConversationsResponse = vi.fn();
const archivedProjectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: () => recentConversationsResponse(),
    archivedProjects: () => archivedProjectsResponse(),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const conversation = (
  sessionId: string,
  sessionTitle: string,
  lastActivity: string,
  extra: Partial<RecentConversationListItem> = {},
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'repo',
  sessionTitle,
  lastActivity,
  botId: null,
  imChannelType: null,
  scheduledJobId: null,
  ...extra,
});

const createEventBus = () => {
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    subscribe: (listener: (event: ServerEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (event: ServerEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
    listenerCount: () => listeners.size,
  };
};

const buildUpsertEvent = (
  overrides: Omit<Partial<SessionUpsertedEvent>, 'session'> & {
    sessionId: string;
    session?: Partial<SessionUpsertedEvent['session']>;
  },
): SessionUpsertedEvent => {
  const { session: sessionOverrides, ...rest } = overrides;
  return {
    kind: 'session_upserted',
    providerSessionId: null,
    provider: 'claude',
    project: {
      projectId: 'project-1',
      path: '/repo',
      fullPath: '/repo',
      displayName: 'repo',
      isStarred: false,
    },
    timestamp: '2026-09-22T12:00:00.000Z',
    ...rest,
    session: {
      id: overrides.sessionId,
      summary: 'New session',
      messageCount: 1,
      lastActivity: '2026-09-22T12:00:00.000Z',
      isPinned: false,
      botId: null,
      imChannelType: null,
      scheduledJobId: null,
      ...sessionOverrides,
    },
  };
};

const openConversationsTab = async (
  bus: ReturnType<typeof createEventBus>,
  projects: Project[] = [],
) => {
  const rendered = renderHook(
    ({ initialProjects }: { initialProjects: Project[] }) => useSidebarController({
      projects: initialProjects,
      selectedProject: null,
      selectedSession: null,
      activeSessions: new Set<string>(),
      backgroundSessionIds: new Set<string>(),
      isLoading: false,
      isMobile: false,
      t,
      onRefresh: vi.fn(),
      onProjectSelect: vi.fn(),
      onSessionSelect: vi.fn(),
      setSidebarVisible: vi.fn(),
      sidebarVisible: true,
      subscribe: bus.subscribe,
    }),
    { initialProps: { initialProjects: projects } },
  );

  act(() => {
    rendered.result.current.setSearchMode('conversations');
  });

  await waitFor(() => {
    assert.equal(rendered.result.current.recentConversations.length, 2);
  });

  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  archivedProjectsResponse.mockReset();
  archivedProjectsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { projects: [] } }),
  });
  recentConversationsResponse.mockReset();
  recentConversationsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        conversations: [
          conversation('session-2', 'Second chat', '2026-09-22T10:00:00.000Z'),
          conversation('session-1', 'First chat', '2026-09-22T09:00:00.000Z'),
        ],
        total: 2,
        hasMore: false,
      },
    }),
  });
});

test('inserts a brand-new session at the top with origin badges and zero extra HTTP requests', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);
  assert.equal(recentConversationsResponse.mock.calls.length, 1);

  act(() => {
    bus.emit(buildUpsertEvent({
      sessionId: 'session-3',
      provider: 'codex',
      session: {
        summary: 'Fresh IM Bot chat',
        lastActivity: '2026-09-22T11:00:00.000Z',
        botId: 'bot-1',
        imChannelType: 'weixin',
        scheduledJobId: 'job-9',
      },
      project: {
        projectId: 'project-2',
        path: '/other',
        fullPath: '/other',
        displayName: 'other-repo',
        isStarred: false,
      },
    }));
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['session-3', 'session-2', 'session-1'],
  );
  assert.equal(result.current.recentConversationsTotal, 3);
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Fresh IM Bot chat');
  assert.equal(result.current.recentConversations[0].projectDisplayName, 'other-repo');
  assert.equal(result.current.recentConversations[0].botId, 'bot-1');
  assert.equal(result.current.recentConversations[0].imChannelType, 'weixin');
  assert.equal(result.current.recentConversations[0].scheduledJobId, 'job-9');
  // No additional HTTP fetch was triggered.
  assert.equal(recentConversationsResponse.mock.calls.length, 1);
});

test('moves an existing session to the top on activity and deduplicates providerSessionId alias', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);

  act(() => {
    bus.emit(buildUpsertEvent({
      sessionId: 'canonical-1',
      providerSessionId: 'session-1',
      session: {
        summary: 'First chat updated',
        lastActivity: '2026-09-22T12:30:00.000Z',
      },
    }));
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['canonical-1', 'session-2'],
  );
  assert.equal(result.current.recentConversations[0].sessionTitle, 'First chat updated');
  assert.equal(result.current.recentConversationsTotal, 2);
});

test('metadataOnly updates title and pin state in place without reordering or inserting unknown rows', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);

  act(() => {
    bus.emit(buildUpsertEvent({
      sessionId: 'session-1',
      metadataOnly: true,
      session: {
        summary: 'Renamed quietly',
        lastActivity: '2026-09-22T23:59:59.000Z',
        isPinned: true,
      },
    }));
    bus.emit(buildUpsertEvent({
      sessionId: 'unknown-session',
      metadataOnly: true,
      session: {
        summary: 'Should not insert',
        lastActivity: '2026-09-22T23:59:59.000Z',
      },
    }));
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['session-2', 'session-1'],
  );
  assert.equal(result.current.recentConversations[1].sessionTitle, 'Renamed quietly');
  assert.equal(result.current.recentConversations[1].isPinned, true);
  assert.equal(result.current.recentConversations[1].lastActivity, '2026-09-22T09:00:00.000Z');
  assert.equal(result.current.recentConversationsTotal, 2);
});

test('removes sessions on session_removed and updates total', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);

  act(() => {
    bus.emit({
      kind: 'session_removed',
      sessionIds: ['session-2'],
      timestamp: '2026-09-22T12:00:00.000Z',
    });
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['session-1'],
  );
  assert.equal(result.current.recentConversationsTotal, 1);
});

test('resyncs silently on websocket_reconnected without flashing loading state', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);

  let resolveReconnectFetch!: (value: unknown) => void;
  recentConversationsResponse.mockImplementationOnce(
    () => new Promise((resolve) => {
      resolveReconnectFetch = resolve;
    }),
  );

  act(() => {
    bus.emit({ kind: 'websocket_reconnected' } as ServerEvent);
  });

  assert.equal(recentConversationsResponse.mock.calls.length, 2);
  assert.equal(result.current.isRecentConversationsLoading, false);

  await act(async () => {
    resolveReconnectFetch({
      ok: true,
      json: async () => ({
        data: {
          conversations: [
            conversation('session-9', 'Recovered after reconnect', '2026-09-22T13:00:00.000Z'),
            conversation('session-2', 'Second chat', '2026-09-22T10:00:00.000Z'),
            conversation('session-1', 'First chat', '2026-09-22T09:00:00.000Z'),
          ],
          total: 3,
          hasMore: false,
        },
      }),
    });
  });

  await waitFor(() => {
    assert.equal(result.current.recentConversationsTotal, 3);
  });
  assert.equal(result.current.recentConversations[0].sessionId, 'session-9');
});

test('unsubscribes when leaving the conversations tab', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);
  assert.equal(bus.listenerCount(), 1);

  act(() => {
    result.current.setSearchMode('projects');
  });

  assert.equal(bus.listenerCount(), 0);
});

test('composes multiple batched WS deltas in the same tick without losing updates or drifting total', async () => {
  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);

  act(() => {
    bus.emit(buildUpsertEvent({
      sessionId: 'session-3',
      session: {
        summary: 'Third chat',
        lastActivity: '2026-09-22T11:00:00.000Z',
      },
    }));
    bus.emit(buildUpsertEvent({
      sessionId: 'session-4',
      session: {
        summary: 'Fourth chat',
        lastActivity: '2026-09-22T12:00:00.000Z',
      },
    }));
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['session-4', 'session-3', 'session-2', 'session-1'],
  );
  assert.equal(result.current.recentConversationsTotal, 4);

  act(() => {
    bus.emit(buildUpsertEvent({
      sessionId: 'session-5',
      session: {
        summary: 'Fifth chat',
        lastActivity: '2026-09-22T13:00:00.000Z',
      },
    }));
    bus.emit({
      kind: 'session_removed',
      sessionIds: ['session-2'],
      timestamp: '2026-09-22T13:00:01.000Z',
    });
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['session-5', 'session-4', 'session-3', 'session-1'],
  );
  assert.equal(result.current.recentConversationsTotal, 4);
});

test('ignores session_upserted events belonging to archived projects', async () => {
  archivedProjectsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        projects: [
          {
            projectId: 'project-archived',
            displayName: 'archived-repo',
            path: '/archived-repo',
            fullPath: '/archived-repo',
            archivedAt: '2026-09-20T00:00:00.000Z',
          },
        ],
      },
    }),
  });

  const bus = createEventBus();
  const { result } = await openConversationsTab(bus);
  await waitFor(() => {
    assert.equal(result.current.archivedProjects.length, 1);
  });

  act(() => {
    bus.emit(buildUpsertEvent({
      sessionId: 'session-archived-1',
      project: {
        projectId: 'project-archived',
        path: '/archived-repo',
        fullPath: '/archived-repo',
        displayName: 'archived-repo',
        isStarred: false,
      },
      session: {
        summary: 'Should stay hidden',
        lastActivity: '2026-09-22T14:00:00.000Z',
      },
    }));
  });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionId),
    ['session-2', 'session-1'],
  );
  assert.equal(result.current.recentConversationsTotal, 2);
});
