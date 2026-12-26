import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { NormalizedMessage, ServerEvent } from '@/shared/types';
import type { SessionHistoryPage } from '@/modules/chat/utils/sessionTimelineStore';
import { SessionTimelineStore } from '@/modules/chat/utils/sessionTimelineStore';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';

const SESSION_ID = 'sess-prompt-handoff';
const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

function msg(n: number, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: `m${n}`,
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + n * 1000).toISOString(),
    provider: 'claude',
    kind: 'text',
    role: n % 2 === 1 ? 'user' : 'assistant',
    content: `message ${n}`,
    ...overrides,
  };
}

function pageOf(messages: NormalizedMessage[], total = messages.length, hasMore = false): SessionHistoryPage {
  return { messages, total, hasMore };
}

function emit(store: SessionTimelineStore, frame: Record<string, unknown>): void {
  store.applyServerEvent(frame as ServerEvent, { provider: 'claude' });
}

function scriptedPages(pages: SessionHistoryPage[]) {
  const queue = [...pages];
  const fetchPage = async () => {
    const next = queue.shift();
    assert.ok(next, 'unexpected history request');
    return next;
  };
  return fetchPage;
}

test('a latest refresh with no overlap replaces the stale suffix with the latest page', async () => {
  const cached = [
    msg(1, { id: 'cached-user', timestamp: new Date(BASE_TIME + 10_000).toISOString() }),
    msg(2, { id: 'cached-reply', timestamp: new Date(BASE_TIME + 20_000).toISOString() }),
  ];
  const latest = [
    msg(3, { id: 'latest-user', timestamp: new Date(BASE_TIME + 15_000).toISOString() }),
    msg(4, { id: 'latest-reply', timestamp: new Date(BASE_TIME + 30_000).toISOString() }),
  ];
  const store = new SessionTimelineStore({
    fetchPage: scriptedPages([
      pageOf(cached, 2, true),
      pageOf(latest, 5, true),
    ]),
  });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  const result = await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });

  assert.equal(result.applied, true);
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['latest-user', 'latest-reply']);
});

test('an injected user row after the anchor does not hide the optimistic prompt during handoff', async () => {
  const anchor = msg(1, { id: 'anchor', role: 'assistant', content: 'previous reply' });
  const injected = msg(2, {
    id: 'task-notification',
    role: 'user',
    content: '<task-notification><status>completed</status></task-notification>',
  });
  const persistedPrompt = msg(3, { id: 'srv-prompt', role: 'user', content: 'hello there' });
  const reply = msg(4, { id: 'srv-reply', role: 'assistant', content: 'sure' });
  const store = new SessionTimelineStore({
    fetchPage: scriptedPages([
      pageOf([anchor], 1, true),
      pageOf([anchor, injected, persistedPrompt], 3, true),
      pageOf([anchor, injected, persistedPrompt, reply], 4, true),
    ]),
  });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  store.beginOptimisticTurn(SESSION_ID, msg(5, {
    id: 'local_prompt',
    role: 'user',
    content: 'hello there',
  }));
  emit(store, {
    kind: 'text',
    id: reply.id,
    sessionId: SESSION_ID,
    provider: 'claude',
    role: 'assistant',
    content: reply.content,
  });
  emit(store, { kind: 'complete', success: true, sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });

  const afterHandoff = store.getMessages(SESSION_ID);
  assert.equal(
    afterHandoff.filter((row) => row.content === 'hello there').length,
    1,
    'the optimistic prompt must stay visible while its persisted copy is not settled yet',
  );
  assert.ok(afterHandoff.some((row) => row.id === 'local_prompt'));

  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });
  const settled = store.getMessages(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.equal(settled.filter((row) => row.content === 'hello there').length, 1);
  assert.ok(settled.some((row) => row.id === 'srv-prompt'));
});

test('settlement keeps the optimistic prompt until its own persisted user row exists', async () => {
  const anchor = msg(1, { id: 'anchor', role: 'assistant', content: 'previous reply' });
  const injected = msg(2, {
    id: 'task-notification',
    role: 'user',
    content: '<task-notification><status>completed</status></task-notification>',
  });
  const persistedPrompt = msg(3, { id: 'srv-prompt', role: 'user', content: 'hello there' });
  const reply = msg(4, { id: 'srv-reply', role: 'assistant', content: 'sure' });
  const store = new SessionTimelineStore({
    fetchPage: scriptedPages([
      pageOf([anchor], 1, true),
      pageOf([anchor, injected, reply], 3, true),
      pageOf([anchor, injected, persistedPrompt, reply], 4, true),
    ]),
  });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  store.beginOptimisticTurn(SESSION_ID, msg(5, {
    id: 'local_prompt',
    role: 'user',
    content: 'hello there',
  }));
  emit(store, {
    kind: 'text',
    id: reply.id,
    sessionId: SESSION_ID,
    provider: 'claude',
    role: 'assistant',
    content: reply.content,
  });
  emit(store, { kind: 'complete', success: true, sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });

  assert.ok(store.getSessionSlot(SESSION_ID)?.liveOverlay, 'the overlay must wait for the prompt copy');
  assert.ok(
    store.getMessages(SESSION_ID).some((row) => row.id === 'local_prompt'),
    'the optimistic prompt must not disappear behind an injected user row',
  );

  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });
  const settled = store.getMessages(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.ok(settled.some((row) => row.id === 'srv-prompt'));
  assert.equal(settled.filter((row) => row.content === 'hello there').length, 1);
});

/**
 * A cached turn, a new local prompt and its live reply, then one latest page
 * per entry of `pages`, none of which contains the cached anchor row.
 */
async function runTurnWithLostAnchor(pages: SessionHistoryPage[]) {
  const cached = [msg(1, { id: 'cached-user' }), msg(2, { id: 'cached-reply', content: 'previous reply' })];
  const store = new SessionTimelineStore({ fetchPage: scriptedPages([pageOf(cached, 2, true), ...pages]) });
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  store.beginOptimisticTurn(SESSION_ID, msg(3, { id: 'local_prompt', content: 'new question' }));
  emit(store, {
    kind: 'text', id: 'srv-reply', sessionId: SESSION_ID, provider: 'claude', role: 'assistant', content: 'new answer',
  });
  emit(store, { kind: 'complete', success: true, sessionId: SESSION_ID });
  const refresh = async () => {
    await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });
    return store.getMessages(SESSION_ID).map((row) => row.content);
  };
  return { store, refresh };
}

const persistedReply = msg(4, { id: 'srv-reply', content: 'new answer' });

test.each([
  { name: 'by its age', rewrittenAt: 2, total: 200, bridge: [] },
  // Newer than the cached tail, so the refresh first looks for the rows between them.
  { name: 'by the row count', rewrittenAt: 3, total: 3, bridge: [pageOf([], 3)] },
])('a rewritten anchor, recognized $name, does not retire a prompt that is not persisted yet', async ({ rewrittenAt, total, bridge }) => {
  const rewritten = msg(rewrittenAt, { id: 'rewritten-reply', role: 'assistant', content: 'rewritten reply' });
  const persistedPrompt = msg(3, { id: 'srv-prompt', content: 'new question' });
  const { store, refresh } = await runTurnWithLostAnchor([
    pageOf([rewritten, persistedReply], total, true),
    ...bridge,
    pageOf([rewritten, persistedPrompt, persistedReply], total + 1, true),
  ]);

  assert.deepEqual(await refresh(), ['rewritten reply', 'new question', 'new answer']);
  assert.ok(store.getSessionSlot(SESSION_ID)?.liveOverlay, 'the overlay waits for the prompt copy');

  assert.deepEqual(await refresh(), ['rewritten reply', 'new question', 'new answer']);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
});

test('a turn longer than the page still settles when its prompt was paged out with the anchor', async () => {
  const { store, refresh } = await runTurnWithLostAnchor([
    pageOf([msg(5, { id: 'late-step', role: 'assistant', content: 'a late step' }), msg(6, { id: 'srv-reply', content: 'new answer' })], 160, true),
    pageOf([], 160),
  ]);

  assert.deepEqual(await refresh(), ['a late step', 'new answer']);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
});

test('server-published voice user message survives an early history refresh before transcript persistence and settles without duplicating', async () => {
  const prior = [msg(1, { id: 'u1', content: 'earlier' }), msg(2, { id: 'a1', role: 'assistant', content: 'done' })];
  const persistedVoice = msg(3, { id: 'srv-voice-u2', content: 'run the voice task' });
  const persistedReply = msg(4, { id: 'srv-voice-a2', role: 'assistant', content: 'voice task done' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedPages([
      pageOf(prior, 2),
      // Acceptance-triggered immediate refresh arrives before provider persists the spoken prompt.
      pageOf(prior, 2),
      // Post-complete refresh returns the persisted voice prompt and reply.
      pageOf([...prior, persistedVoice, persistedReply], 4),
    ]),
  });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  // Server broadcasts the accepted voice prompt over the chat channel.
  emit(store, {
    kind: 'text',
    id: 'local_voice_run-1',
    sessionId: SESSION_ID,
    provider: 'claude',
    role: 'user',
    content: 'run the voice task',
    timestamp: new Date(3000).toISOString(),
  });

  // Immediate history refresh returns old history; spoken message must remain visible during the active run.
  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.content),
    ['earlier', 'done', 'run the voice task'],
  );

  // Assistant replies and turn completes; settling reconciles without duplicating the voice prompt.
  emit(store, {
    kind: 'text',
    id: persistedReply.id,
    sessionId: SESSION_ID,
    provider: 'claude',
    role: 'assistant',
    content: persistedReply.content,
  });
  emit(store, { kind: 'complete', success: true, sessionId: SESSION_ID });
  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });

  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.content),
    ['earlier', 'done', 'run the voice task', 'voice task done'],
  );
});
