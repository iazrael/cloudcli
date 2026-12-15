import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, Project, ProjectSession, SideQuestion } from '@/shared/types';

/**
 * Clicking a quote scrolls to the reply it was taken from. The reply is looked
 * for on the page of history already loaded first, and the rest is fetched
 * only when it is not there — so what counts as "there" decides whether the
 * user lands on the reply they quoted or on one that merely resembles it.
 * These drive the whole jump, from the click to the row the virtualizer is
 * told to scroll to.
 *
 * Ported to this fork's architecture: the store is real and the network is a
 * stub (as in sessionBackgroundTasks.test.tsx), the jump's scroll is
 * index-addressed `scrollToRow`, and side questions arrive inside the history
 * page the way the server actually sends them.
 */

const { scrollToRow } = vi.hoisted(() => ({ scrollToRow: vi.fn() }));

vi.mock('@/modules/chat/hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: () => ({
    scrollRef: { current: null },
    virtualizerRef: { current: null },
    isUserScrolledUp: false,
    shiftOnPrepend: false,
    handleScroll: () => undefined,
    stickToBottom: () => undefined,
    scrollToRow,
  }),
}));

const SESSION = 'session-a';
const QUOTE = 'You can read the installation guide before running the setup script on the server.';

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const session = { id: SESSION } as ProjectSession;
const sendMessage = vi.fn();
const resetStreamingState = vi.fn();
const statusCheckSentAtRef = { current: new Map<string, number>() };

const at = (minute: number): string => `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;

const turn = (role: 'user' | 'assistant', content: string, minute: number): NormalizedMessage => ({
  id: `m-${minute}`,
  kind: 'text',
  role,
  provider: 'claude',
  sessionId: SESSION,
  content,
  timestamp: at(minute),
} as NormalizedMessage);

const sideQuestion = (answer: string, minute: number): SideQuestion => ({
  id: `side-${minute}`,
  sessionId: SESSION,
  question: 'a question asked on the side',
  answer,
  status: 'done',
  error: null,
  model: null,
  createdAt: at(minute),
  finishedAt: at(minute),
});

/**
 * A server that serves `loadedPage` for a bounded page request and
 * `wholeTranscript` for the unbounded one (no query string — that is how
 * `sessionMessagesUrl` tells the two apart). Whether the unbounded one was
 * asked for is what the "did the jump have to load the rest" assertions read.
 */
function stubHistoryFetch(loadedPage: NormalizedMessage[], wholeTranscript: NormalizedMessage[], sideQuestions?: SideQuestion[]) {
  const state = { wholeRequested: false };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.includes('/messages')) {
      // token-usage and any other call the hook makes on mount.
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const isWholeRequest = !url.includes('?');
    if (isWholeRequest) {
      state.wholeRequested = true;
    }
    const messages = isWholeRequest ? wholeTranscript : loadedPage;
    return new Response(JSON.stringify({
      success: true,
      data: {
        messages,
        total: wholeTranscript.length,
        hasMore: !isWholeRequest && loadedPage.length < wholeTranscript.length,
        ...(sideQuestions ? { sideQuestions } : {}),
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return state;
}

/**
 * Opens the session, clicks a quote sent at `quotedAtMinute`, and reports
 * which row the virtualizer was told to scroll to and whether the whole
 * transcript had to be fetched for it.
 */
async function jumpToQuoteSource(options: {
  loadedPage: NormalizedMessage[];
  wholeTranscript?: NormalizedMessage[];
  sideQuestions?: SideQuestion[];
  quotedAtMinute: number;
}) {
  const wholeTranscript = options.wholeTranscript ?? options.loadedPage;
  const fetchState = stubHistoryFetch(options.loadedPage, wholeTranscript, options.sideQuestions);

  const { result } = renderHook(() => {
    const sessionStore = useSessionStore();
    const state = useChatSessionState({
      isActive: true,
      selectedProject: project,
      selectedSession: session,
      ws: null,
      sendMessage,
      resetStreamingState,
      statusCheckSentAtRef,
      sessionStore,
      showThinking: false,
    });
    return state;
  });

  // The session's first page arrives.
  await waitFor(() => expect(result.current.isLoadingSessionMessages).toBe(false));

  act(() => {
    result.current.revealQuoteSource(QUOTE, at(options.quotedAtMinute));
  });
  // Long enough for the conditional fetch, the re-derive and the jump.
  await waitFor(() => expect(scrollToRow).toHaveBeenCalled());

  return {
    scrolledToRow: scrollToRow.mock.calls.at(-1)?.[0],
    fetchedWholeTranscript: fetchState.wholeRequested,
  };
}

beforeEach(() => {
  scrollToRow.mockClear();
  sideQuestionStore.replaceForSession(SESSION, []);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('a quote whose reply is on the loaded page scrolls to it without fetching the rest', async () => {
  const older = turn('assistant', 'An unrelated reply from long before.', 0);
  const source = turn('assistant', `Sure. ${QUOTE}`, 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [source, quoting],
    wholeTranscript: [older, source, quoting],
    quotedAtMinute: 5,
  });

  assert.equal(jump.scrolledToRow, 0);
  assert.equal(jump.fetchedWholeTranscript, false);
});

test('a reply that only shares part of a quote does not stand in for the real one further back', async () => {
  const source = turn('assistant', `Sure. ${QUOTE}`, 0);
  // Enough of the quote to pass for its source when nothing better is known.
  const lookalike = turn('assistant', 'You can read the installation guide', 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [lookalike, quoting],
    wholeTranscript: [source, lookalike, quoting],
    quotedAtMinute: 5,
  });

  assert.equal(jump.fetchedWholeTranscript, true, 'the older pages are looked through first');
  assert.equal(jump.scrolledToRow, 0);
});

test("a side question's answer that says the whole quote wins over a reply that shares part of it", async () => {
  const lookalike = turn('assistant', 'You can read the installation guide', 4);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 5);

  const jump = await jumpToQuoteSource({
    loadedPage: [turn('assistant', 'Where the session starts.', 0), lookalike, quoting],
    sideQuestions: [sideQuestion(QUOTE, 2)],
    quotedAtMinute: 5,
  });

  // The merged transcript reads: start, side question, side answer, lookalike,
  // quoting turn — the answer is the third row.
  assert.equal(jump.scrolledToRow, 2);
});

test("a quote from a side question older than the loaded page is found once the rest is loaded", async () => {
  // Asked before anything on the loaded page, so the transcript leaves it out
  // until the older pages are in — which this jump is what brings in.
  const recent = turn('assistant', 'A recent reply about something else.', 10);
  const quoting = turn('user', `> ${QUOTE}\n\nis that still true?`, 11);

  const jump = await jumpToQuoteSource({
    loadedPage: [recent, quoting],
    wholeTranscript: [turn('assistant', 'Where the session starts.', 0), recent, quoting],
    sideQuestions: [sideQuestion(QUOTE, 2)],
    quotedAtMinute: 11,
  });

  assert.equal(jump.fetchedWholeTranscript, true);
  assert.equal(jump.scrolledToRow, 2);
});
