import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import { AUTH_ACCOUNT_CHANGED_EVENT } from '@/shared/constants';
import type { BotSummary, Project } from '@/shared/types';

const botsListMock = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    bots: {
      list: (...args: unknown[]) => botsListMock(...args),
    },
    recentConversations: () => Promise.resolve({
      ok: true,
      json: async () => ({ data: { conversations: [], total: 0, hasMore: false } }),
    }),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const SAMPLE_PROJECT: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: [],
};

const makeBot = (botId: string, name: string): BotSummary => ({
  botId,
  projectPath: '/repo',
  slug: botId,
  name,
  avatar: null,
  status: 'active',
  defaultProvider: 'claude',
  defaultModel: 'claude-sonnet-4',
  defaultEffort: 'high',
  permissionMode: 'default',
  soulPrompt: '',
  workingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
  scheduledJobCount: 0,
  enabledScheduledJobCount: 0,
  activeSessionCount: 0,
  latestSessionId: null,
});

const okBotsResponse = (bots: BotSummary[]) => ({
  ok: true,
  json: async () => ({ success: true, data: { bots } }),
});

const INITIAL_PROJECTS: Project[] = [SAMPLE_PROJECT];
const EMPTY_SESSIONS = new Set<string>();
const EMPTY_BG_SESSIONS = new Set<string>();

const renderController = () => {
  const onRefresh = vi.fn();
  const onProjectSelect = vi.fn();
  const onSessionSelect = vi.fn();
  const setSidebarVisible = vi.fn();
  return renderHook(() => useSidebarController({
    projects: INITIAL_PROJECTS,
    selectedProject: SAMPLE_PROJECT,
    selectedSession: null,
    activeSessions: EMPTY_SESSIONS,
    backgroundSessionIds: EMPTY_BG_SESSIONS,
    isLoading: false,
    isMobile: false,
    t,
    onRefresh,
    onProjectSelect,
    onSessionSelect,
    setSidebarVisible,
    sidebarVisible: true,
  }));
};

beforeEach(() => {
  localStorage.clear();
  botsListMock.mockReset();
  window.dispatchEvent(new Event(AUTH_ACCOUNT_CHANGED_EVENT));
});

test('Bots tab stays idle on Projects, preserves loaded list and filters across tab switches without re-loading, and revalidates in background', async () => {
  let resolveRevalidate!: (value: unknown) => void;
  const revalidatePromise = new Promise((resolve) => {
    resolveRevalidate = resolve;
  });

  botsListMock
    .mockResolvedValueOnce(okBotsResponse([makeBot('bot-1', 'Alpha')]))
    .mockResolvedValueOnce(okBotsResponse([makeBot('bot-1', 'Alpha'), makeBot('bot-archived', 'Archived')]))
    .mockReturnValueOnce(revalidatePromise);

  const { result } = renderController();

  // Cold start on Projects does not eagerly fetch Bots.
  assert.equal(botsListMock.mock.calls.length, 0);

  // Opening Bots fetches once and populates persistent state.
  act(() => {
    result.current.setSearchMode('bots');
  });
  await waitFor(() => {
    assert.deepEqual(result.current.botsListState.bots.map((b) => b.botId), ['bot-1']);
  });
  assert.equal(result.current.botsListState.loading, false);

  // User changes filters and expands a Bot inside the Bots tab.
  act(() => {
    result.current.botsListState.onIncludeArchivedChange(true);
    result.current.botsListState.onProjectFilterChange('/repo');
    result.current.botsListState.onExpandedBotIdsChange(() => new Set(['bot-1']));
  });
  await waitFor(() => {
    assert.deepEqual(result.current.botsListState.bots.map((b) => b.botId), ['bot-1', 'bot-archived']);
  });

  // Switch away to Projects and back to Bots: list and filters stay intact with no loading spinner.
  act(() => {
    result.current.setSearchMode('projects');
  });
  act(() => {
    result.current.setSearchMode('bots');
  });

  assert.equal(result.current.botsListState.loading, false);
  assert.equal(result.current.botsListState.includeArchived, true);
  assert.equal(result.current.botsListState.projectFilter, '/repo');
  assert.equal(result.current.botsListState.expandedBotIds.has('bot-1'), true);
  assert.deepEqual(result.current.botsListState.bots.map((b) => b.botId), ['bot-1', 'bot-archived']);

  // Background revalidation settles and updates the cached list cleanly.
  resolveRevalidate(okBotsResponse([makeBot('bot-1', 'Alpha'), makeBot('bot-2', 'Beta')]));
  await waitFor(() => {
    assert.deepEqual(result.current.botsListState.bots.map((b) => b.botId), ['bot-1', 'bot-2']);
  });
  assert.equal(botsListMock.mock.calls.length, 3);
});

test('clicking sidebar refresh while on the Bots tab refreshes the Bot list', async () => {
  botsListMock
    .mockResolvedValueOnce(okBotsResponse([makeBot('bot-1', 'Alpha')]))
    .mockResolvedValueOnce(okBotsResponse([makeBot('bot-1', 'Alpha'), makeBot('bot-3', 'Gamma')]));

  const { result } = renderController();
  act(() => {
    result.current.setSearchMode('bots');
  });
  await waitFor(() => {
    assert.deepEqual(result.current.botsListState.bots.map((b) => b.botId), ['bot-1']);
  });

  await act(async () => {
    await result.current.refreshProjects();
  });

  await waitFor(() => {
    assert.deepEqual(result.current.botsListState.bots.map((b) => b.botId), ['bot-1', 'bot-3']);
  });
  assert.equal(botsListMock.mock.calls.length, 2);
});
