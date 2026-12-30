import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type * as ApiModule from '@/shared/api';
import type { PinnedConversationListItem, RecentConversationListItem, ServerEvent, SessionRowActions } from '@/shared/types';

const pinnedSessionsResponse = vi.fn();
const setSessionPinnedResponse = vi.fn();
const listeners = new Set<(event: ServerEvent) => void>();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      pinnedSessions: () => pinnedSessionsResponse(),
      setSessionPinned: (sessionId: string, isPinned: boolean) => setSessionPinnedResponse(sessionId, isPinned),
      providers: {
        ...actual.api.providers,
        capabilities: () => Promise.resolve({ ok: true, json: async () => ({ data: {} }) }),
      },
    },
  };
});

const subscribe = (listener: (event: ServerEvent) => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const { SessionPinsProvider, useSessionPins } = await import('@/modules/sidebar/context/SessionPinsContext');
const { default: SidebarPinnedSessions } = await import('@/modules/sidebar/SidebarPinnedSessions');
const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string, options?: string | { defaultValue?: string }) => {
  if (typeof options === 'string') return options;
  return options?.defaultValue ?? key;
}) as unknown as TFunction;

const makePinned = (
  sessionId: string,
  title: string,
  lastActivity = '2026-09-22T12:00:00.000Z',
): PinnedConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'proj-1',
  projectDisplayName: 'cloudcli',
  sessionTitle: title,
  lastActivity,
  isPinned: true,
  forkedFromSessionId: null,
  forkAncestors: [],
});

const makeRecent = (
  sessionId: string,
  title: string,
  isPinned = false,
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'proj-1',
  projectDisplayName: 'cloudcli',
  sessionTitle: title,
  lastActivity: '2026-09-22T11:00:00.000Z',
  isPinned,
});

const EMPTY_ACTIONS: SessionRowActions = {
  activeSessions: new Set(),
  backgroundSessionIds: new Set(),
  attentionSessionIds: new Set(),
  activeRename: null,
  onRenameDraftChange: vi.fn(),
  onStartEditingSession: vi.fn(),
  onCancelEditingSession: vi.fn(),
  onSaveEditingSession: vi.fn(),
  onDeleteSession: vi.fn(),
  onArchiveSession: vi.fn(),
  onSetSessionPinned: vi.fn(),
};

const emitWsEvent = (event: ServerEvent) => {
  for (const listener of listeners) {
    listener(event);
  }
};

beforeEach(() => {
  listeners.clear();
  pinnedSessionsResponse.mockReset();
  setSessionPinnedResponse.mockReset();
});

test('renders dedicated pinned section and excludes pinned sessions from recent list', async () => {
  pinnedSessionsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        conversations: [makePinned('ses-pinned', 'Pinned chat')],
      },
    }),
  });

  function Harness() {
    const { pinnedSessionIds } = useSessionPins();
    return (
      <>
        <SidebarPinnedSessions
          showSessions
          selectedSession={null}
          currentTime={new Date('2026-09-22T12:05:00.000Z')}
          sessionActions={EMPTY_ACTIONS}
          onConversationSelect={vi.fn()}
          t={t}
        />
        <SidebarRecentConversations
          excludePinned
          pinnedSessionIds={pinnedSessionIds}
          conversations={[
            makeRecent('ses-pinned', 'Pinned chat', true),
            makeRecent('ses-recent', 'Recent chat', false),
          ]}
          total={2}
          hasMore={false}
          isLoading={false}
          isLoadingMore={false}
          hasError={false}
          selectedSession={null}
          currentTime={new Date('2026-09-22T12:05:00.000Z')}
          sessionActions={EMPTY_ACTIONS}
          onConversationSelect={vi.fn()}
          onLoadMore={vi.fn()}
          onRetry={vi.fn()}
          t={t}
        />
      </>
    );
  }

  render(
    <SessionPinsProvider subscribe={subscribe}>
      <Harness />
    </SessionPinsProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getAllByTestId('pinned-conversation-row').length, 1);
  });

  const pinnedRows = screen.getAllByTestId('pinned-conversation-row');
  assert.ok(pinnedRows[0]?.textContent?.includes('Pinned chat'));
  assert.ok(pinnedRows[0]?.textContent?.includes('cloudcli'));

  const recentRows = screen.getAllByTestId('recent-conversation-row');
  assert.equal(recentRows.length, 1);
  assert.ok(recentRows[0]?.textContent?.includes('Recent chat'));
});

test('syncs pin changes via WebSocket events and reconnect without polling', async () => {
  pinnedSessionsResponse
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: { conversations: [makePinned('ses-1', 'Initial title')] },
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          conversations: [
            makePinned('ses-2', 'Remote pinned', '2026-09-22T12:10:00.000Z'),
            makePinned('ses-1', 'Renamed title', '2026-09-22T12:00:00.000Z'),
          ],
        },
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: { conversations: [makePinned('ses-after-reconnect', 'Recovered')] },
      }),
    });

  render(
    <SessionPinsProvider subscribe={subscribe}>
      <SidebarPinnedSessions
        showSessions
        selectedSession={null}
        currentTime={new Date('2026-09-22T12:15:00.000Z')}
        sessionActions={EMPTY_ACTIONS}
        onConversationSelect={vi.fn()}
        t={t}
      />
    </SessionPinsProvider>,
  );

  await waitFor(() => {
    assert.equal(screen.getAllByTestId('pinned-conversation-row').length, 1);
  });

  // In-place rename of an existing pinned session uses no extra network request.
  act(() => {
    emitWsEvent({
      kind: 'session_upserted',
      sessionId: 'ses-1',
      providerSessionId: null,
      provider: 'claude',
      metadataOnly: true,
      project: { projectId: 'proj-1', path: '/repo', fullPath: '/repo', displayName: 'cloudcli', isStarred: false },
      timestamp: '2026-09-22T12:05:00.000Z',
      session: {
        id: 'ses-1',
        summary: 'Renamed title',
        messageCount: 2,
        lastActivity: '2026-09-22T12:00:00.000Z',
        isPinned: true,
      },
    });
  });
  assert.ok(screen.getByTestId('pinned-conversation-row').textContent?.includes('Renamed title'));
  assert.equal(pinnedSessionsResponse.mock.calls.length, 1);

  // Remote device pins another session -> triggers one refresh to hydrate full metadata.
  act(() => {
    emitWsEvent({
      kind: 'session_upserted',
      sessionId: 'ses-2',
      providerSessionId: null,
      provider: 'claude',
      metadataOnly: true,
      project: { projectId: 'proj-1', path: '/repo', fullPath: '/repo', displayName: 'cloudcli', isStarred: false },
      timestamp: '2026-09-22T12:10:00.000Z',
      session: {
        id: 'ses-2',
        summary: 'Remote pinned',
        messageCount: 1,
        lastActivity: '2026-09-22T12:10:00.000Z',
        isPinned: true,
      },
    });
  });
  await waitFor(() => {
    assert.equal(screen.getAllByTestId('pinned-conversation-row').length, 2);
  });
  assert.equal(pinnedSessionsResponse.mock.calls.length, 2);

  // Remote unpin removes row locally without refetching.
  act(() => {
    emitWsEvent({
      kind: 'session_upserted',
      sessionId: 'ses-1',
      providerSessionId: null,
      provider: 'claude',
      metadataOnly: true,
      project: { projectId: 'proj-1', path: '/repo', fullPath: '/repo', displayName: 'cloudcli', isStarred: false },
      timestamp: '2026-09-22T12:11:00.000Z',
      session: {
        id: 'ses-1',
        summary: 'Renamed title',
        messageCount: 2,
        lastActivity: '2026-09-22T12:00:00.000Z',
        isPinned: false,
      },
    });
  });
  assert.equal(screen.getAllByTestId('pinned-conversation-row').length, 1);
  assert.equal(pinnedSessionsResponse.mock.calls.length, 2);

  // Session removal drops row locally.
  act(() => {
    emitWsEvent({
      kind: 'session_removed',
      sessionIds: ['ses-2'],
      timestamp: '2026-09-22T12:12:00.000Z',
    });
  });
  assert.equal(screen.queryByTestId('pinned-conversation-row'), null);

  // WebSocket reconnect fetches pinned sessions once to catch missed updates.
  act(() => {
    emitWsEvent({ kind: 'websocket_reconnected' } as ServerEvent);
  });
  await waitFor(() => {
    assert.ok(screen.getByTestId('pinned-conversation-row').textContent?.includes('Recovered'));
  });
  assert.equal(pinnedSessionsResponse.mock.calls.length, 3);
});

test('shows recoverable error banner in Projects view (showSessions=false) and clears on retry', async () => {
  pinnedSessionsResponse
    .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { conversations: [] } }) });

  render(
    <SessionPinsProvider subscribe={subscribe}>
      <SidebarPinnedSessions
        showSessions={false}
        selectedSession={null}
        currentTime={new Date('2026-09-22T12:15:00.000Z')}
        sessionActions={EMPTY_ACTIONS}
        onConversationSelect={vi.fn()}
        t={t}
      />
    </SessionPinsProvider>,
  );

  await waitFor(() => {
    assert.ok(screen.getByTestId('pinned-sessions-error'));
  });

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

  await waitFor(() => {
    assert.equal(screen.queryByTestId('pinned-sessions-error'), null);
  });
});

test('serializes concurrent pin mutations so rapid double clicks execute in order', async () => {
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  pinnedSessionsResponse.mockResolvedValue({ ok: true, json: async () => ({ data: { conversations: [] } }) });
  setSessionPinnedResponse
    .mockImplementationOnce(async () => {
      order.push('start-1');
      await firstPending;
      order.push('end-1');
      return { ok: true, json: async () => ({ data: {} }) };
    })
    .mockImplementationOnce(async () => {
      order.push('start-2');
      order.push('end-2');
      return { ok: true, json: async () => ({ data: {} }) };
    });

  const handleRef: { current: ReturnType<typeof useSessionPins> | null } = { current: null };
  function Probe() {
    const pins = useSessionPins();
    return (
      <button
        type="button"
        onClick={() => {
          handleRef.current = pins;
        }}
      >
        capture
      </button>
    );
  }

  render(
    <SessionPinsProvider subscribe={subscribe}>
      <Probe />
    </SessionPinsProvider>,
  );

  await waitFor(() => {
    assert.equal(pinnedSessionsResponse.mock.calls.length, 1);
  });

  fireEvent.click(screen.getByRole('button', { name: 'capture' }));

  let p1!: Promise<boolean>;
  let p2!: Promise<boolean>;
  act(() => {
    p1 = handleRef.current!.setSessionPinned('ses-1', true);
    p2 = handleRef.current!.setSessionPinned('ses-1', false);
  });

  await waitFor(() => {
    assert.deepEqual(order, ['start-1']);
  });

  releaseFirst();
  await act(async () => {
    await Promise.all([p1, p2]);
  });

  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('keeps load-more available when every row on page 1 is pinned and more pages exist', () => {
  const onLoadMore = vi.fn();
  render(
    <SidebarRecentConversations
      excludePinned
      pinnedSessionIds={new Set(['ses-1'])}
      conversations={[makeRecent('ses-1', 'Pinned on page 1', true)]}
      total={5}
      hasMore
      isLoading={false}
      isLoadingMore={false}
      hasError={false}
      selectedSession={null}
      currentTime={new Date('2026-09-22T12:05:00.000Z')}
      sessionActions={EMPTY_ACTIONS}
      onConversationSelect={vi.fn()}
      onLoadMore={onLoadMore}
      onRetry={vi.fn()}
      t={t}
    />,
  );

  assert.equal(screen.queryByText('No conversations yet'), null);
  const loadMoreButton = screen.getByRole('button', { name: 'Load older conversations' });
  fireEvent.click(loadMoreButton);
  assert.equal(onLoadMore.mock.calls.length, 1);
});

test('a concurrent WS refresh does not swallow a failed pin write error', async () => {
  let failWrite!: () => void;
  const pendingWrite = new Promise<{ ok: boolean; status: number }>((resolve) => {
    failWrite = () => resolve({ ok: false, status: 500 });
  });

  pinnedSessionsResponse.mockResolvedValue({ ok: true, json: async () => ({ data: { conversations: [] } }) });
  setSessionPinnedResponse.mockImplementationOnce(() => pendingWrite);

  const handleRef: { current: ReturnType<typeof useSessionPins> | null } = { current: null };
  function Probe() {
    const pins = useSessionPins();
    return (
      <>
        <SidebarPinnedSessions
          showSessions={false}
          selectedSession={null}
          currentTime={new Date('2026-09-22T12:05:00.000Z')}
          sessionActions={EMPTY_ACTIONS}
          onConversationSelect={vi.fn()}
          t={t}
        />
        <button
          type="button"
          onClick={() => {
            handleRef.current = pins;
          }}
        >
          capture
        </button>
      </>
    );
  }

  render(
    <SessionPinsProvider subscribe={subscribe}>
      <Probe />
    </SessionPinsProvider>,
  );

  await waitFor(() => {
    assert.equal(pinnedSessionsResponse.mock.calls.length, 1);
  });

  fireEvent.click(screen.getByRole('button', { name: 'capture' }));
  let writePromise!: Promise<boolean>;
  act(() => {
    writePromise = handleRef.current!.setSessionPinned('ses-1', true);
  });

  // Trigger a concurrent read via WS reconnect while the write is still in flight.
  act(() => {
    emitWsEvent({ kind: 'websocket_reconnected' } as ServerEvent);
  });
  await waitFor(() => {
    assert.equal(pinnedSessionsResponse.mock.calls.length, 2);
  });

  failWrite();
  const ok = await act(async () => writePromise);
  assert.equal(ok, false);
  await waitFor(() => {
    assert.ok(screen.getByTestId('pinned-sessions-error'));
  });
});
