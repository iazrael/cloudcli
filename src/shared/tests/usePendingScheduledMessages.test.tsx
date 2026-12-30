import assert from 'node:assert/strict';

import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { WorkspaceTaskSourcesProvider, useWorkspaceTaskSources } from '@/shared/context/WorkspaceTaskSourcesContext';
import type { ScheduledMessage, ServerEvent } from '@/shared/types';

// A stand-in socket: tests push frames through `emitFrame`.
const socket = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  const subscribe = (listener: (event: unknown) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return { listeners, subscribe };
});

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: socket.subscribe }),
}));

function emitFrame(event: ServerEvent) {
  act(() => {
    for (const listener of socket.listeners) listener(event);
  });
}

function okResponse(data: unknown): Response {
  return { ok: true, json: async () => ({ success: true, data }) } as unknown as Response;
}

const MESSAGE_A: ScheduledMessage = {
  id: 'msg-a',
  sessionId: 'session-a',
  content: 'remind me',
  options: {},
  scheduledFor: '2026-12-28T09:00:00.000Z',
  status: 'pending',
  failureReason: null,
  projectPath: '/workspace/a',
  provider: 'claude',
  sessionTitle: 'Thread A',
  createdAt: '2026-12-27T00:00:00.000Z',
};

beforeEach(() => {
  vi.spyOn(api.executions, 'settings').mockResolvedValue(okResponse({}));
  vi.spyOn(api.scheduledJobs, 'settings').mockResolvedValue(okResponse({}));
});
const usePendingScheduledMessages = () => useWorkspaceTaskSources().pendingMessages;

afterEach(() => {
  vi.restoreAllMocks();
});

test('loads every pending message of the user on mount', async () => {
  const list = vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse([MESSAGE_A]));

  const { result } = renderHook(() => usePendingScheduledMessages(), { wrapper: WorkspaceTaskSourcesProvider });

  await waitFor(() => assert.equal(result.current.messages.length, 1));
  assert.equal(result.current.loading, false);
  assert.equal(result.current.messages[0].content, 'remind me');
  // No arguments: the unscoped endpoint is the whole point of this view.
  assert.deepEqual(list.mock.calls[0], []);
});

test('a scheduled_messages_changed frame for any session refetches, because the view is global', async () => {
  const list = vi.spyOn(api.scheduledMessages, 'list')
    .mockImplementationOnce(async () => okResponse([MESSAGE_A]))
    .mockImplementation(async () => okResponse([]));

  const { result } = renderHook(() => usePendingScheduledMessages(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(result.current.messages.length, 1));

  // The frame names the session it touched; this view must react to all of them.
  emitFrame({ kind: 'scheduled_messages_changed', sessionId: 'session-elsewhere' } as ServerEvent);

  await waitFor(() => assert.equal(result.current.messages.length, 0));
  assert.equal(list.mock.calls.length, 2);
});

test('a reconnect refetches, covering changes announced while the socket was down', async () => {
  const list = vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse([MESSAGE_A]));

  renderHook(() => usePendingScheduledMessages(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(list.mock.calls.length, 1));

  emitFrame({ kind: 'websocket_reconnected' } as ServerEvent);

  await waitFor(() => assert.equal(list.mock.calls.length, 2));
});

test('unrelated frames do not refetch', async () => {
  const list = vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse([MESSAGE_A]));

  renderHook(() => usePendingScheduledMessages(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(list.mock.calls.length, 1));

  emitFrame({ kind: 'scheduled_jobs_changed', timestamp: '2026-12-27T00:00:00Z' });

  assert.equal(list.mock.calls.length, 1);
});

test('cancel refreshes the list', async () => {
  const list = vi.spyOn(api.scheduledMessages, 'list')
    .mockImplementationOnce(async () => okResponse([MESSAGE_A]))
    .mockImplementation(async () => okResponse([]));
  const cancel = vi.spyOn(api.scheduledMessages, 'cancel').mockImplementation(
    async () => okResponse({ cancelled: true }),
  );

  const { result } = renderHook(() => usePendingScheduledMessages(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(result.current.messages.length, 1));

  await act(async () => {
    await result.current.cancel('msg-a');
  });

  assert.equal(cancel.mock.calls.length, 1);
  // Once on mount, once after the cancel.
  assert.equal(list.mock.calls.length, 2);
});

test('a slow list from before cancellation cannot restore a cancelled message', async () => {
  let resolveList!: (response: Response) => void;
  const slowList = new Promise<Response>((resolve) => { resolveList = resolve; });
  vi.spyOn(api.scheduledMessages, 'list')
    .mockResolvedValueOnce(okResponse([MESSAGE_A]))
    .mockReturnValueOnce(slowList)
    .mockResolvedValue(okResponse([]));
  vi.spyOn(api.scheduledMessages, 'cancel').mockResolvedValue(okResponse({ cancelled: true }));
  const { result } = renderHook(() => usePendingScheduledMessages(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(result.current.messages.length, 1));
  const pending = result.current.refresh();
  await act(async () => { await result.current.cancel('msg-a'); });
  await act(async () => {
    resolveList(okResponse([MESSAGE_A]));
    await pending;
  });
  assert.equal(result.current.messages.length, 0);
});

test('all workspace readers share one global pending list and one set of switch requests', async () => {
  const execution = vi.spyOn(api.executions, 'settings').mockResolvedValue({ ok: true, json: async () => ({ enabled: true }) } as Response);
  const scheduled = vi.spyOn(api.scheduledJobs, 'settings').mockResolvedValue(okResponse({ settings: { enabled: true } }));
  const list = vi.spyOn(api.scheduledMessages, 'list')
    .mockResolvedValueOnce(okResponse([MESSAGE_A])).mockResolvedValue(okResponse([]));
  function Reader({ name }: { name: string }) {
    const { executionEnabled, scheduledEnabled, pendingMessages } = useWorkspaceTaskSources();
    return <output data-testid={name}>{String(executionEnabled)}:{String(scheduledEnabled)}:{pendingMessages.messages.length}</output>;
  }
  const owner = render(<><Reader name="header" /><Reader name="sidebar" /></>, { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(screen.getByTestId('header').textContent, 'true:true:1'));
  assert.equal(screen.getByTestId('sidebar').textContent, 'true:true:1');
  assert.equal(list.mock.calls.length, 1);
  assert.equal(execution.mock.calls.length, 1);
  assert.equal(scheduled.mock.calls.length, 1);
  assert.equal(socket.listeners.size, 1);

  emitFrame({ kind: 'scheduled_messages_changed', sessionId: 'elsewhere' } as ServerEvent);
  await waitFor(() => assert.equal(screen.getByTestId('sidebar').textContent, 'true:true:0'));
  assert.equal(screen.getByTestId('header').textContent, 'true:true:0');
  assert.equal(list.mock.calls.length, 2);
  assert.equal(execution.mock.calls.length, 1);
  assert.equal(scheduled.mock.calls.length, 1);

  owner.rerender(<><Reader name="header" /><Reader name="sidebar" /><Reader name="other-panel" /></>);
  assert.equal(screen.getByTestId('other-panel').textContent, 'true:true:0');
  assert.equal(list.mock.calls.length, 2);
  assert.equal(socket.listeners.size, 1);
  owner.unmount();
  assert.equal(socket.listeners.size, 0);

  // An authenticated workspace remount must not expose the prior mount's cache.
  const newOwner = render(<Reader name="new-account" />, { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(list.mock.calls.length, 3));
  assert.ok(!screen.getByTestId('new-account').textContent?.endsWith(':1'));
  newOwner.unmount();
});
