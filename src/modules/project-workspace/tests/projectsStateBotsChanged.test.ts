import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { Project, ServerEvent } from '@/shared/types';

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    user: { savePreferences: () => Promise.resolve(new Response('{}')) },
  },
}));

const sampleProject: Project = {
  projectId: 'proj-bot-ws',
  path: '/repo/bot-ws',
  fullPath: '/repo/bot-ws',
  displayName: 'bot-ws',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

test('forwards bots_changed websocket frames to window BOTS_CHANGED_EVENT with botId and reason', async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [sampleProject] });

  const subscriber: { listener: ((event: ServerEvent) => void) | null } = { listener: null };
  const receivedDetails: Array<{ botId?: string; reason?: string }> = [];
  const onBotsChanged = (event: Event) => {
    receivedDetails.push((event as CustomEvent<{ botId?: string; reason?: string }>).detail);
  };
  window.addEventListener(BOTS_CHANGED_EVENT, onBotsChanged);

  try {
    const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
    const { result } = renderHook(() =>
      useProjectsState({
        sessionId: undefined,
        navigate: vi.fn(),
        subscribe: (listener) => {
          subscriber.listener = listener;
          return () => {
            subscriber.listener = null;
          };
        },
        isMobile: false,
        isSessionProcessing: () => false,
      }),
    );

    await waitFor(() => {
      assert.equal(result.current.projects.length, 1);
    });
    assert.ok(subscriber.listener);

    subscriber.listener({
      kind: 'bots_changed',
      botId: 'bot-afei',
      reason: 'workspace_file:.bot/MEMORY.md',
      timestamp: '2026-12-22T10:00:00.000Z',
    });

    assert.deepEqual(receivedDetails, [{
      botId: 'bot-afei',
      reason: 'workspace_file:.bot/MEMORY.md',
    }]);
  } finally {
    window.removeEventListener(BOTS_CHANGED_EVENT, onBotsChanged);
  }
});

test('unbinds botId from project sessions and selectedSession when bots_changed reports deletion', async () => {
  const projectWithBotSession: Project = {
    ...sampleProject,
    sessions: [
      {
        id: 'sess-bound-1',
        summary: 'Bot history',
        __provider: 'claude',
        botId: 'bot-archived-1',
      },
    ],
    sessionMeta: { hasMore: false, total: 1 },
  };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [projectWithBotSession] });

  const subscriber: { listener: ((event: ServerEvent) => void) | null } = { listener: null };
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const { result } = renderHook(() =>
    useProjectsState({
      sessionId: 'sess-bound-1',
      navigate: vi.fn(),
      subscribe: (listener) => {
        subscriber.listener = listener;
        return () => {
          subscriber.listener = null;
        };
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );

  await waitFor(() => {
    assert.equal(result.current.selectedSession?.botId, 'bot-archived-1');
  });
  assert.ok(subscriber.listener);

  subscriber.listener({
    kind: 'bots_changed',
    botId: 'bot-archived-1',
    reason: 'deleted',
    timestamp: '2026-12-22T12:55:00.000Z',
  });

  await waitFor(() => {
    assert.equal(result.current.selectedSession?.botId, null);
    assert.equal(result.current.projects[0]?.sessions?.[0]?.botId, null);
  });
});
