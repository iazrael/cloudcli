/**
 * Sequence tests for the framework-free SessionTimelineStore.
 *
 * Unlike the hook-level characterization suite, these drive the class
 * directly with an injected scripted page fetcher — no React, no global
 * fetch stub — so the timeline's internal ordering contracts (prune before
 * bail-out, drift realignment before the older-page retry, history-read
 * serialization, the anchored streaming timestamp, notify scoping) are
 * pinned at the module's own seam.
 */

import assert from 'node:assert/strict';

import { afterEach, test, vi } from 'vitest';

import type { NormalizedMessage, ServerEvent } from '@/shared/types';
import type { SessionHistoryPage, SessionPageFetcher } from '@/modules/chat/utils/sessionTimelineStore';
import { SessionTimelineStore } from '@/modules/chat/utils/sessionTimelineStore';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SESSION_ID = 'sess-a';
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

type ScriptedCall = { params: SessionMessagesRequestOptions; page: SessionHistoryPage };

/** Drives one server frame through the store's single entry point. */
function emit(store: SessionTimelineStore, frame: Record<string, unknown>): void {
  store.applyServerEvent(frame as ServerEvent, { provider: 'claude' });
}

/** Drives one Antigravity frame so its provider-native row identity is exercised. */
function emitAntigravity(store: SessionTimelineStore, frame: Record<string, unknown>): void {
  store.applyServerEvent(frame as ServerEvent, { provider: 'antigravity' });
}

/**
 * A scripted transport: each call must match the next entry's limit/offset
 * (pinning offset bookkeeping), and unexpected calls fail the test.
 */
function scriptedFetcher(script: ScriptedCall[]): SessionPageFetcher & { calls: SessionMessagesRequestOptions[] } {
  const remaining = [...script];
  const calls: SessionMessagesRequestOptions[] = [];
  const fetcher = vi.fn((sessionId: string, options: SessionMessagesRequestOptions) => {
    assert.equal(sessionId, SESSION_ID);
    assert.ok(remaining.length > 0, `unexpected history request: ${JSON.stringify(options)}`);
    const expected = remaining.shift()!;
    assert.deepEqual(options, expected.params);
    calls.push(options);
    return Promise.resolve(expected.page);
  });
  return Object.assign(fetcher as unknown as SessionPageFetcher, { calls });
}

/** Lets the 100ms stream throttle fire exactly once and apply the row. */
const tickThrottle = () => new Promise((resolve) => setTimeout(resolve, 130));

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Latest refresh: bail-out and prune ordering ─────────────────────────────

test('an identical latest refresh bails out and keeps every cached identity when nothing is prunable', async () => {
  const page = { messages: [msg(1), msg(2)], total: 2, hasMore: false };
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(1), msg(2)], total: 2, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emit(store, {
    kind: 'tool_use',
    id: 'rt-tool-live',
    sessionId: SESSION_ID,
    toolId: 'tool-live',
    toolName: 'Bash',
    toolInput: {},
  });

  const slot = store.getSessionSlot(SESSION_ID)!;
  const serverBefore = slot.serverMessages;
  const mergedBefore = slot.merged;

  const result = await store.refreshLatestFromServer(SESSION_ID);

  assert.equal(result.changed, false);
  assert.equal(slot.serverMessages, serverBefore, 'server array identity must survive the bail-out');
  assert.equal(slot.merged, mergedBefore, 'merged must not be recomputed');
  assert.equal(slot.liveOverlay?.rows.length ?? 0, 1, 'the live tool row must survive');
});

test('a delayed replay row is pruned by an otherwise identical refresh', async () => {
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(1), msg(2)], total: 2, hasMore: false } },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(1), msg(2)], total: 2, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  store.appendRealtime(SESSION_ID, msg(2));

  const result = await store.refreshLatestFromServer(SESSION_ID);

  assert.equal(result.changed, true, 'pruning a replay row counts as a change');
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);
  assert.equal(store.getMessages(SESSION_ID).filter((row) => row.id === 'm2').length, 1);
});

// ─── Older pages: drift realignment ──────────────────────────────────────────

test('a drifting offset during fetchMore realigns from the tail, then retries with the realigned offset', async () => {
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(3), msg(4)], total: 6, hasMore: true } },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 2 }, page: { messages: [msg(2)], total: 7, hasMore: true } },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(3), msg(4), msg(5)], total: 7, hasMore: true } },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 3 }, page: { messages: [msg(2)], total: 7, hasMore: true } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  const outcome = await store.fetchMore(SESSION_ID);

  assert.equal(outcome.prependedCount, 1);
  const slot = store.getSessionSlot(SESSION_ID)!;
  assert.deepEqual(
    slot.serverMessages.map((row) => row.id),
    ['m2', 'm3', 'm4', 'm5'],
  );
  assert.equal(slot.offset, 4);
  assert.equal(slot.total, 7);
});

test('an older-page read waits behind an in-flight latest refresh before calculating its offset', async () => {
  // Manual-resolution pages pin the per-slot history-read queue: the older
  // page's offset must be calculated only after the queued latest refresh
  // has applied, so it can never fetch against a stale tail-relative offset.
  const calls: number[] = [];
  const resolvers: Array<(page: SessionHistoryPage) => void> = [];
  const fetchPage: SessionPageFetcher = (_sessionId, options) => {
    calls.push(options.offset ?? 0);
    return new Promise((resolve) => {
      resolvers.push(resolve);
    });
  };
  const store = new SessionTimelineStore({ fetchPage });
  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

  // Prime the slot: [m3, m4] of a six-row transcript.
  const initial = store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  await flushMicrotasks();
  assert.equal(resolvers.length, 1);
  resolvers[0]({ messages: [msg(3), msg(4)], total: 6, hasMore: true });
  await initial;

  // Queue a latest refresh (its page is held), then an older-page read.
  const refresh = store.refreshLatestFromServer(SESSION_ID);
  const older = store.fetchMore(SESSION_ID);
  await flushMicrotasks();

  // Only the refresh's offset-0 request is in flight; the older page must
  // not have started against the stale offset.
  assert.equal(resolvers.length, 2, 'the older-page fetch must wait behind the in-flight latest refresh');
  assert.equal(calls[1], 0, 'the second request is the latest refresh at offset 0');

  // Release the latest page (now including the appended m5): the refresh
  // applies, and only then does the older page fire — at the realigned
  // offset of 3 cached rows, not the stale 2.
  resolvers[1]({ messages: [msg(3), msg(4), msg(5)], total: 7, hasMore: true });
  await flushMicrotasks();
  assert.equal(resolvers.length, 3);
  assert.equal(calls[2], 3, 'the retry must use the realigned offset');
  resolvers[2]({ messages: [msg(2)], total: 7, hasMore: true });
  const outcome = await older;
  await refresh;

  assert.deepEqual(
    store.getSessionSlot(SESSION_ID)!.serverMessages.map((row) => row.id),
    ['m2', 'm3', 'm4', 'm5'],
  );
  assert.equal(outcome.prependedCount, 1);
});

// ─── Streaming segments ──────────────────────────────────────────────────────

test('a streaming row anchors its timestamp at segment start and finalizes in place', async () => {
  const store = new SessionTimelineStore();

  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Hel' });
  await tickThrottle();
  let streaming = store.getMessages(SESSION_ID).find((row) => row.id === `__streaming_${SESSION_ID}`);
  assert.ok(streaming);
  const anchoredTimestamp = streaming!.timestamp;

  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'lo' });
  await tickThrottle();
  streaming = store.getMessages(SESSION_ID).find((row) => row.id === `__streaming_${SESSION_ID}`);
  assert.equal(streaming!.content, 'Hello');
  assert.equal(streaming!.timestamp, anchoredTimestamp, 'later deltas must not refresh the timestamp');

  const realtimeCountBefore = store.getSessionSlot(SESSION_ID)!.liveOverlay?.rows.length ?? 0;
  emit(store, { kind: 'stream_end', sessionId: SESSION_ID });

  const finalized = store.getMessages(SESSION_ID).find((row) => row.content === 'Hello');
  assert.ok(finalized);
  // A streamed segment with no engine row yet is held under a placeholder id;
  // the engine's own row takes its place when it arrives.
  assert.match(finalized!.id, /^__streamed_/);
  assert.equal(finalized!.timestamp, anchoredTimestamp);
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay?.rows.length ?? 0, realtimeCountBefore,
    'finalization replaces the streaming row in place');

  // A later segment starts fresh instead of concatenating onto the flushed text.
  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Next' });
  await tickThrottle();
  const nextSegment = store.getMessages(SESSION_ID).find((row) => row.id === `__streaming_${SESSION_ID}`);
  assert.ok(nextSegment);
  assert.equal(nextSegment!.content, 'Next');
});

test('a realtime row an engine names twice stays one row', async () => {
  const store = new SessionTimelineStore();

  // An engine that reports a reply while it is written sends the same row id
  // more than once. The id is derived from the engine's own record, so the
  // second frame is the first grown — not a second message. Codex shipped a
  // build that sent one frame per streamed fragment, and the transcript kept
  // every partial as its own bubble.
  emit(store, {
    kind: 'text', role: 'assistant', id: 'msg_1', sessionId: SESSION_ID,
    provider: 'claude', timestamp: new Date(BASE_TIME).toISOString(), content: 'par',
  });
  emit(store, {
    kind: 'text', role: 'assistant', id: 'msg_1', sessionId: SESSION_ID,
    provider: 'claude', timestamp: new Date(BASE_TIME + 5000).toISOString(), content: 'partial answer',
  });

  const rows = store.getSessionSlot(SESSION_ID)!.liveOverlay?.rows ?? [];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, 'partial answer');
  // Kept where it first landed, so a later frame cannot reorder it past the
  // tools that ran after it.
  assert.equal(rows[0].timestamp, new Date(BASE_TIME).toISOString());
});

test('rows minted per frame are never collapsed onto each other', async () => {
  const store = new SessionTimelineStore();

  // A `vol_` id promises nothing across frames, so two of them are two rows
  // even though neither is a stable identity.
  emit(store, {
    kind: 'error', id: 'vol_error_1', sessionId: SESSION_ID,
    provider: 'claude', timestamp: new Date(BASE_TIME).toISOString(), content: 'first',
  });
  emit(store, {
    kind: 'error', id: 'vol_error_2', sessionId: SESSION_ID,
    provider: 'claude', timestamp: new Date(BASE_TIME + 1000).toISOString(), content: 'second',
  });

  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay?.rows.length ?? 0, 2);
});

test('a persisted Antigravity row replaces its keyed stream even after a newer user turn exists', async () => {
  const streamedContent = 'A concrete implementation plan with enough text to identify the persisted row.';
  const providerRowKey = 'assistant-step:2';
  const initialUser = msg(1, { provider: 'antigravity', content: 'please propose a plan' });
  const persistedReply = msg(2, {
    id: 'msg_session_2',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey,
  });
  const newerUser = msg(3, { provider: 'antigravity', content: 'continue with the implementation' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply, newerUser], total: 3, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: streamedContent,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID).filter((row) => row.content === streamedContent).map((row) => row.id),
    ['msg_session_2'],
  );
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);
});

test('a keyed Antigravity stream survives an empty first refresh and is pruned when the second refresh lands it', async () => {
  const streamedContent = 'The transcript is deliberately one refresh behind this completed stream.';
  const providerRowKey = 'assistant-step:4';
  const initialUser = msg(1, { provider: 'antigravity', content: 'draft the migration steps' });
  const newerUser = msg(3, { provider: 'antigravity', content: 'go ahead' });
  const persistedReply = msg(2, {
    id: 'msg_session_4',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey,
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, newerUser], total: 2, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply, newerUser], total: 3, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: streamedContent,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);
  let matchingRows = store.getMessages(SESSION_ID).filter((row) => row.content === streamedContent);
  assert.equal(matchingRows.length, 1);
  assert.match(matchingRows[0].id, /^__streamed_/);
  assert.equal(matchingRows[0].providerRowKey, providerRowKey);

  await store.refreshLatestFromServer(SESSION_ID);
  matchingRows = store.getMessages(SESSION_ID).filter((row) => row.content === streamedContent);
  assert.deepEqual(matchingRows.map((row) => row.id), ['msg_session_4']);
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);
});

test('a complete keyed history row owns its realtime counterpart regardless of body differences', async () => {
  const providerRowKey = 'assistant-step:6';
  const initialUser = msg(1, { provider: 'antigravity', content: 'prepare the final answer' });
  const persistedReply = msg(2, {
    id: 'msg_session_6',
    provider: 'antigravity',
    content: 'Persisted partial answer.',
    providerRowKey,
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: 'Live complete answer with content that has not landed in history.',
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    ['Persisted partial answer.'],
  );
});

test('a keyed history prefix yields to the complete Antigravity stream', async () => {
  const providerRowKey = 'assistant-step:7';
  const completeReply = `${'A detailed implementation step with concrete safeguards. '.repeat(8)}Final verification.`;
  const persistedPrefix = completeReply.slice(0, Math.floor(completeReply.length * 0.3));
  const initialUser = msg(1, { provider: 'antigravity', content: 'write the complete plan' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, msg(2, {
          id: 'msg_session_7',
          provider: 'antigravity',
          content: persistedPrefix,
          providerRowKey,
          contentCompleteness: 'truncated',
        })],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: completeReply,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    [completeReply],
  );
});

// ─── Unkeyed ACP streams: the frames name no transcript step, so the live
// segment can carry no row key and its placeholder must reconcile by content.

test('an unkeyed ACP stream retires once history lands its persisted twin', async () => {
  const streamedContent = 'ACP frames name no transcript step, so the live segment carries no row key.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'review the streaming path' });
  const persistedReply = msg(2, {
    id: 'msg_session_8',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey: 'assistant-step:3',
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(0, 40) });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(40) });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID).filter((row) => row.content === streamedContent).map((row) => row.id),
    ['msg_session_8'],
  );
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);
});

test('an unkeyed ACP placeholder with no persisted twin survives a refresh', async () => {
  const orphanText = 'This streamed segment exists nowhere in the persisted transcript.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'say something' });
  const persistedReply = msg(2, {
    id: 'msg_session_9',
    provider: 'antigravity',
    content: 'A different persisted reply.',
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: orphanText });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  // Survival, not placement: the placeholder sorts by its own arrival clock.
  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content)
      .sort(),
    [orphanText, persistedReply.content].sort(),
  );
});

test('an unproven turn keeps its unkeyed placeholder beside an older identical persisted reply', async () => {
  const repeated = 'The model repeats this exact sentence in two turns of one session.';
  const olderReply = msg(2, {
    id: 'msg_session_10_old',
    provider: 'antigravity',
    content: repeated,
  });
  const initialUser = msg(1, { provider: 'antigravity', content: 'first question' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, olderReply], total: 2, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, olderReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_2',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 9000).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: 'second question',
  });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: repeated });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  // The live turn is not provable yet (its prompt has no persisted copy), so
  // the older turn's identical reply must not be treated as the placeholder's
  // twin: the placeholder stays, and the older row stays.
  assert.equal(store.getMessages(SESSION_ID).filter((row) => row.content === repeated).length, 2);
});

// ─── Unkeyed ACP segments the engine never closes: agy holds its turn open on
// a background command and sends nothing after the model's last words, so no
// `stream_end` ever finalizes the row. History's copy of that reply is then
// the only thing that can end the segment (incident 2026-12-05, f622fcf7).

const OPEN_STREAM_ID = `__streaming_${SESSION_ID}`;
const TAIL_PAGE = { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 };
const pageOf = (messages: NormalizedMessage[]) => ({ messages, total: messages.length, hasMore: false });

function openStreamRow(store: SessionTimelineStore): NormalizedMessage | undefined {
  return (store.getSessionSlot(SESSION_ID)?.liveOverlay?.rows ?? []).find((row) => row.id === OPEN_STREAM_ID);
}

function rowsHolding(store: SessionTimelineStore, content: string): NormalizedMessage[] {
  return store.getMessages(SESSION_ID).filter((row) => (row.content ?? '').trim() === content);
}

test('an open ACP segment retires when history lands its exact twin while the run is still in progress', async () => {
  const streamedContent = 'The push is running in the background; I will report when it lands.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'is the push done?' });
  const persistedReply = msg(2, {
    id: 'msg_session_280',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey: 'assistant-step:280',
  });
  const landed = pageOf([initialUser, persistedReply]);
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([initialUser]) },
      { params: TAIL_PAGE, page: landed },
      { params: TAIL_PAGE, page: landed },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(0, 30) });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(30) });
  await tickThrottle();
  // No `stream_end` and no `complete` follow: the engine is waiting on a
  // background command and sends nothing more.
  assert.deepEqual(rowsHolding(store, streamedContent).map((row) => row.id), [OPEN_STREAM_ID]);

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(rowsHolding(store, streamedContent).map((row) => row.id), ['msg_session_280']);
  assert.equal(openStreamRow(store), undefined, 'the refresh drops the row history owns');
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);

  // The buffer died with its row: what the engine streams next is a new
  // segment, not a tail glued onto the reply history already holds.
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'The push finished.' });
  await tickThrottle();

  assert.equal(openStreamRow(store)?.content, 'The push finished.');
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['m1', 'msg_session_280', OPEN_STREAM_ID],
  );
});

test('the page that sent the prompt retires its open ACP segment the same way', async () => {
  const streamedContent = 'Still pushing: 53% of the branch is uploaded at 30 KiB/s.';
  const earlierReply = msg(2, { id: 'msg_session_263', provider: 'antigravity', content: 'The deploy branch push is at 44%.' });
  const persistedPrompt = msg(3, { id: 'msg_session_264', provider: 'antigravity', content: '还没推送完吗' });
  const persistedReply = msg(4, { id: 'msg_session_280', provider: 'antigravity', content: streamedContent });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([earlierReply]) },
      { params: TAIL_PAGE, page: pageOf([earlierReply, persistedPrompt, persistedReply]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_1',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 9000).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: '还没推送完吗',
  });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent });
  await tickThrottle();

  await store.refreshLatestFromServer(SESSION_ID);

  // Under single-owner `full_turn`, the active turn never duplicates beside
  // persisted rows mid-run; once `complete` arrives and history refreshes, the
  // overlay hands off atomically to persisted history.
  assert.equal(rowsHolding(store, streamedContent).length, 1);
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.content),
    ['The deploy branch push is at 44%.', '还没推送完吗', streamedContent],
  );
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });
  // Handoff occurs cleanly once the next refresh confirms completion.
  assert.equal(rowsHolding(store, streamedContent).length, 1);
});

test('an open ACP segment a subscribe replay rebuilds after history landed stays out of the view', async () => {
  // A phone that slept through the reply: on resume the tail refresh lands
  // first, then the replay delivers the turn's frames and rebuilds the open
  // row. Under `full_turn`, the live overlay exclusively owns the turn so the
  // reply renders once without duplicating beside history.
  const streamedContent = 'Still pushing: 53% of the branch is uploaded at 30 KiB/s.';
  const earlierReply = msg(2, { id: 'msg_session_263', provider: 'antigravity', content: 'The deploy branch push is at 44%.' });
  const persistedPrompt = msg(3, { id: 'msg_session_264', provider: 'antigravity', content: '还没推送完吗' });
  const persistedReply = msg(4, { id: 'msg_session_280', provider: 'antigravity', content: streamedContent });
  const landed = pageOf([earlierReply, persistedPrompt, persistedReply]);
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([earlierReply]) },
      { params: TAIL_PAGE, page: landed },
      { params: TAIL_PAGE, page: landed },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_1',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 9000).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: '还没推送完吗',
  });
  await store.refreshLatestFromServer(SESSION_ID);
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent });
  await tickThrottle();

  assert.equal(rowsHolding(store, streamedContent).length, 1);
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.content),
    ['The deploy branch push is at 44%.', '还没推送完吗', streamedContent],
  );

  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });
  await store.refreshLatestFromServer(SESSION_ID);
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['msg_session_263', 'msg_session_264', 'msg_session_280'],
  );
  assert.equal(openStreamRow(store), undefined);
});

test('an unkeyed placeholder a replay finalizes after history landed stays out of the view', async () => {
  const streamedContent = 'The push is running in the background; I will report when it lands.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'is the push done?' });
  const persistedReply = msg(2, {
    id: 'msg_session_280',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey: 'assistant-step:280',
  });
  const landed = pageOf([initialUser, persistedReply]);
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([initialUser]) },
      { params: TAIL_PAGE, page: landed },
      { params: TAIL_PAGE, page: landed },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  await store.refreshLatestFromServer(SESSION_ID);
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });

  assert.deepEqual(rowsHolding(store, streamedContent).map((row) => row.id), ['msg_session_280']);
  assert.ok(
    (store.getSessionSlot(SESSION_ID)?.liveOverlay?.rows ?? []).some((row) => row.id.startsWith('__streamed_')),
    'the row itself waits for the next prune',
  );

  await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);
});

test('an open ACP segment that is only a prefix of the persisted reply waits for the stream', async () => {
  const firstHalf = 'The push is slow because the uplink is the bottleneck.';
  const streamedContent = `${firstHalf} About thirty megabytes remain.`;
  const initialUser = msg(1, { provider: 'antigravity', content: 'is the push done?' });
  const persistedReply = msg(2, { id: 'msg_session_280', provider: 'antigravity', content: streamedContent });
  const landed = pageOf([initialUser, persistedReply]);
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([initialUser]) },
      { params: TAIL_PAGE, page: landed },
      { params: TAIL_PAGE, page: landed },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: firstHalf });
  await tickThrottle();
  await store.refreshLatestFromServer(SESSION_ID);

  // The stream is still in flight. Closing the segment on a prefix would cut
  // what follows into a tail no persisted row matches, so the row stays whole.
  assert.equal(openStreamRow(store)?.content, firstHalf);

  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(firstHalf.length) });
  await tickThrottle();

  // The body is whole: history owns the segment from here, before any refresh.
  assert.deepEqual(rowsHolding(store, streamedContent).map((row) => row.id), ['msg_session_280']);

  await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(openStreamRow(store), undefined);
});

test('an open ACP segment equal to an earlier reply of the turn is not that reply', async () => {
  // Two steps open with the same sentence and a throttled push happens to stop
  // right at its end. The turn has moved on since that row, so it is not this
  // segment's persisted copy and the segment keeps streaming, unsplit.
  const repeated = 'Understood, running it now.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'run the deploy' });
  const earlierReply = msg(2, { id: 'msg_session_271', provider: 'antigravity', content: repeated });
  const laterToolCall = msg(4, {
    id: 'msg_session_275',
    kind: 'tool_use',
    role: undefined,
    toolId: 'call-275',
    toolName: 'run_command',
    toolInput: {},
  });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([initialUser, earlierReply, laterToolCall]) },
      { params: TAIL_PAGE, page: pageOf([initialUser, earlierReply, laterToolCall]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: repeated });
  await tickThrottle();
  await store.refreshLatestFromServer(SESSION_ID);

  assert.equal(openStreamRow(store)?.content, repeated, 'an earlier row never retires the open segment');

  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: ' This time over HTTPS.' });
  await tickThrottle();

  assert.equal(openStreamRow(store)?.content, `${repeated} This time over HTTPS.`);
});

test('an open ACP segment in an unproven turn is kept beside an identical persisted reply', async () => {
  const repeated = 'Understood, running it now.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'first question' });
  const olderReply = msg(2, { id: 'msg_session_271_old', provider: 'antigravity', content: repeated });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([initialUser, olderReply]) },
      { params: TAIL_PAGE, page: pageOf([initialUser, olderReply]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_2',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 9000).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: 'second question',
  });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: repeated });
  await tickThrottle();
  await store.refreshLatestFromServer(SESSION_ID);

  // The live turn is not provable yet (its prompt has no persisted copy), so
  // the older turn's identical reply may not retire the open row.
  assert.equal(rowsHolding(store, repeated).length, 2);
  assert.equal(openStreamRow(store)?.content, repeated);
});

test('a keyed open segment stays with the key rule', async () => {
  const streamedContent = 'The push is running in the background; I will report when it lands.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'is the push done?' });
  const persistedReply = msg(2, {
    id: 'msg_session_280',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey: 'assistant-step:280',
  });
  const landed = pageOf([initialUser, persistedReply]);
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([initialUser]) },
      { params: TAIL_PAGE, page: landed },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: streamedContent,
    providerRowKey: 'assistant-step:280',
  });
  await tickThrottle();
  await store.refreshLatestFromServer(SESSION_ID);

  // The key relates the two rows, so the view holds one copy; the row is left
  // for the key rule to finish, not dropped by the open-segment rule.
  assert.deepEqual(rowsHolding(store, streamedContent).map((row) => row.id), ['msg_session_280']);
  assert.ok(openStreamRow(store));
});

test('a truncated persisted row yields to the fuller unkeyed ACP stream', async () => {
  const completeReply = `${'A detailed implementation step with concrete safeguards. '.repeat(8)}Final verification.`;
  const persistedPrefix = completeReply.slice(0, Math.floor(completeReply.length * 0.3));
  const initialUser = msg(1, { provider: 'antigravity', content: 'write the complete plan' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, msg(2, {
          id: 'msg_session_11',
          provider: 'antigravity',
          content: persistedPrefix,
          contentCompleteness: 'truncated',
        })],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: completeReply });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    [completeReply],
  );
});

test('a persisted twin trimmed of trailing whitespace still retires its unkeyed segment', async () => {
  // The transcript reader trims every body it stores while the placeholder
  // holds the deltas as they arrived, so the comparison must not hinge on
  // edge whitespace.
  const streamedContent = 'A segment the engine streamed with a trailing newline.\n';
  const initialUser = msg(1, { provider: 'antigravity', content: 'review the streaming path' });
  const persistedReply = msg(2, {
    id: 'msg_session_12',
    provider: 'antigravity',
    content: streamedContent.trim(),
    providerRowKey: 'assistant-step:5',
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => (row.content ?? '').trim() === streamedContent.trim())
      .map((row) => row.id),
    ['msg_session_12'],
  );
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay, null);
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay?.streamingPlaceholderId ?? null, null,
    'retiring the placeholder must clear the adoption pointer');
});

test('an unkeyed ACP reply retires even when its prompt was paired before any history loaded', async () => {
  // The production shape: a new session is sent before its (empty) first page
  // has ever been loaded, so the optimistic prompt has no anchor. The first
  // page then lands mid-run, which records the prompt's pairing while the
  // turn is still streaming. That pairing is a guess then, but the run ending
  // makes it a fact — and the reply's unkeyed placeholder can only be retired
  // against its own turn once the turn can be named.
  const streamedContent = 'Rune slots replace the per-room picker, and gold evolutions fire from the pair.';
  const initialUser = msg(1, { id: 'msg_session_1', provider: 'antigravity', content: 'review the rune plan' });
  const persistedReply = msg(2, {
    id: 'msg_session_11',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey: 'assistant-step:11',
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_1',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: 'review the rune plan',
  });
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(0, 20) });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent.slice(20) });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID).filter((row) => row.content === streamedContent).map((row) => row.id),
    ['msg_session_11'],
  );
});

test('a proven turn stays proven after the next prompt is sent', async () => {
  // The completion refresh can land before the transcript indexes the reply.
  // The prompt pairing was still proven at that moment (the run had ended),
  // and that is a fact about the transcript, not about the current run — so a
  // later refresh, arriving after the next prompt has cleared the flag, must
  // still retire the finished turn's placeholder.
  const streamedContent = 'The first turn reply arrives in the transcript a moment late.';
  const initialUser = msg(1, { id: 'msg_session_1', provider: 'antigravity', content: 'first question' });
  const persistedReply = msg(2, {
    id: 'msg_session_11',
    provider: 'antigravity',
    content: streamedContent,
    providerRowKey: 'assistant-step:11',
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    // Completion refresh: the transcript has the prompt but not yet the reply.
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    // Later refresh (the next prompt has cleared `runEnded`): the reply is in.
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_1',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: 'first question',
  });
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: streamedContent });
  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });
  await store.refreshLatestFromServer(SESSION_ID);

  store.appendRealtime(SESSION_ID, {
    id: 'local_prompt_2',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 5000).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: 'second question',
  });
  await store.refreshLatestFromServer(SESSION_ID);

  // Under single-owner turn boundaries, turn 1 + turn 2 remain in one
  // contiguous overlay until turn 2 settles, so turn 1's reply renders once
  // without duplicating beside the persisted copy.
  assert.equal(
    store.getMessages(SESSION_ID).filter((row) => row.content === streamedContent).length,
    1,
  );
  assert.equal(
    store.getMessages(SESSION_ID).filter((row) => row.content === 'second question').length,
    1,
  );
});

test('a near-identical keyed Antigravity history row yields to richer markdown-formatted stream text', async () => {
  const providerRowKey = 'assistant-step:7b';
  const shared = '游戏世界与界面分工协作是现代 Web 游戏的常见架构。'.repeat(18);
  const persistedReply = `${shared}原版客户端在同一绘制表面中逐层绘制。`;
  const streamedReply = `## 结论\n\n${shared}\n\n**原版客户端**在同一绘制表面中逐层绘制。\n\n- Canvas 负责动态世界\n- DOM 负责复杂交互`;
  const initialUser = msg(1, { provider: 'antigravity', content: '解释 Canvas 和 DOM 的分工' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, msg(2, {
          id: 'msg_session_7b',
          provider: 'antigravity',
          content: persistedReply,
          providerRowKey,
          contentCompleteness: 'truncated',
        })],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: streamedReply,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    [streamedReply],
  );
});

test('a unique provider row key treats changed wording as the same persisted row', async () => {
  const providerRowKey = 'assistant-step:7c';
  const shared = '这一段用于保证回答足够长，同时验证不能因为大部分文字相同就吞掉修改过的事实。'.repeat(5);
  const persistedReply = `该方案支持离线模式。${shared}`;
  const streamedReply = `该方案不支持离线模式。${shared}`;
  const initialUser = msg(1, { provider: 'antigravity', content: '确认离线模式是否可用' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, msg(2, {
          id: 'msg_session_7c',
          provider: 'antigravity',
          content: persistedReply,
          providerRowKey,
        })],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: streamedReply,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    [persistedReply],
  );
});

test('a partial Antigravity stream suffix yields to the complete persisted history row', async () => {
  const providerRowKey = 'assistant-step:7d';
  const prefix = '在系统设计中，界面的对话消息有两条流向：第一条路是 REST 历史记录；第二条路是 WebSocket 实时流。'.repeat(4);
  const suffix = '去重机制如果失效，就会在时间线上留下两个分身并被折叠显示。'.repeat(5);
  const completePersistedReply = `${prefix}${suffix}`;
  const partialStreamedSuffix = suffix;
  const initialUser = msg(1, { provider: 'antigravity', content: '解释去重机制' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, msg(2, {
          id: 'msg_session_7d',
          provider: 'antigravity',
          content: completePersistedReply,
          providerRowKey,
        })],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: partialStreamedSuffix,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    [completePersistedReply],
  );
});

test('a keyed Antigravity stream suffix with pangu spacing and missing markdown newlines yields to complete formatted history', async () => {
  const providerRowKey = 'assistant-step:7e';
  const prefix = '从你的截图来看，每一个显示 x2 的工具调用，点开后里面其实都是同一个操作的两个分身：后端历史记录与 WebSocket 实时流。'.repeat(3);
  const formattedSuffix = [
    '### 为什么会出现两个分身？（根本原因）',
    '',
    '在 CloudCLI 的设计中，界面的对话消息有**两条流向**：',
    '- **第一条路（REST 历史记录）**：当你打开页面、切换会话时，前端拉取最新的历史记录。',
    '- **第二条路（WebSocket 实时流）**：正在运行的 Codex 任务，会把实时事件一条条推送给前端。',
    '',
    '#### 1. 两边的“身份证（ID）”天然对不上',
    'Codex SDK 实时推过来的事件使用的是 SDK 内部临时生成的 ID，而写入日志历史文件的则是底层的 ID。',
    '',
    '#### 2. “指纹比对”因为 diff 数据缺失导致不一致',
    '比对算法发现两者的参数内容完全不同，判定它们是两次不同的工具调用。',
    '',
    '2. 在后端实时流处理时补齐对应的 tool_result 完成帧。',
  ].join('\n');

  const rawStreamSuffix = [
    '的对话消息有**两条流向**：',
    '- **第一条路（REST历史记录）**：当你打开页面、切换会话时，前端拉取最新的历史记录。- **第二条路（WebSocket 实时流）**：正在运行的 Codex任务，会把实时事件一条条推送给前端。',
    '#### 1.两边的“身份证（ID）”天然对不上Codex SDK实时推过来的事件使用的是SDK内部临时生成的 ID，而写入日志历史文件的则是底层的 ID。',
    '#### 2. “指纹比对”因为diff数据缺失导致不一致比对算法发现两者的参数内容完全不同，判定它们是两次不同的工具调用。',
    '2.在后端实时流处理时补齐对应的 tool_result完成帧。',
  ].join('\n');

  const completePersistedReply = `${prefix}\n\n${formattedSuffix}`;
  const initialUser = msg(1, { provider: 'antigravity', content: '分析原因' });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, msg(2, {
          id: 'msg_session_7e',
          provider: 'antigravity',
          content: completePersistedReply,
          providerRowKey,
        })],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: rawStreamSuffix,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.role === 'assistant')
      .map((row) => row.content),
    [completePersistedReply],
  );
});

test('different provider row keys preserve identical Antigravity text as distinct rows', async () => {
  const repeatedContent = 'This answer is intentionally repeated in two distinct provider steps.';
  const initialUser = msg(1, { provider: 'antigravity', content: 'answer twice' });
  const persistedReply = msg(2, {
    id: 'msg_session_8',
    provider: 'antigravity',
    content: repeatedContent,
    providerRowKey: 'assistant-step:8',
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser, persistedReply], total: 2, hasMore: false },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: repeatedContent,
    providerRowKey: 'assistant-step:9',
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.equal(
    store.getMessages(SESSION_ID).filter((row) => row.content === repeatedContent).length,
    2,
  );
});

test('a duplicated persisted provider row key does not discard any candidate by content', async () => {
  const repeatedContent = 'A provider key collision must stay visible instead of deleting user-visible text.';
  const providerRowKey = 'assistant-step:9';
  const initialUser = msg(1, { provider: 'antigravity', content: 'show the plan' });
  const firstPersistedReply = msg(2, {
    id: 'msg_session_9_a',
    provider: 'antigravity',
    content: repeatedContent,
    providerRowKey,
  });
  const secondPersistedReply = msg(4, {
    id: 'msg_session_9_b',
    provider: 'antigravity',
    content: repeatedContent,
    providerRowKey,
  });
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: { messages: [initialUser], total: 1, hasMore: false },
    },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [initialUser, firstPersistedReply, secondPersistedReply],
        total: 3,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: repeatedContent,
    providerRowKey,
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  await store.refreshLatestFromServer(SESSION_ID);

  assert.equal(
    store.getMessages(SESSION_ID).filter((row) => row.content === repeatedContent).length,
    3,
  );
  assert.equal(store.getSessionSlot(SESSION_ID)!.liveOverlay?.rows.length ?? 0, 1);
});

test('a new provider row key splits Antigravity deltas even when no stream_end arrives', () => {
  const store = new SessionTimelineStore();

  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: 'First provider step.',
    providerRowKey: 'assistant-step:10',
  });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: 'Second provider step.',
    providerRowKey: 'assistant-step:11',
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.kind === 'text' && row.role === 'assistant')
      .map((row) => ({ content: row.content, providerRowKey: row.providerRowKey })),
    [
      { content: 'First provider step.', providerRowKey: 'assistant-step:10' },
      { content: 'Second provider step.', providerRowKey: 'assistant-step:11' },
    ],
  );
});

test('crossing between unkeyed stdout and keyed Antigravity text closes each stream segment', () => {
  const store = new SessionTimelineStore();

  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: 'Unkeyed notice before the answer.',
  });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: 'Persistable provider answer.',
    providerRowKey: 'assistant-step:12',
  });
  emitAntigravity(store, {
    kind: 'stream_delta',
    sessionId: SESSION_ID,
    content: 'Unkeyed notice after the answer.',
  });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID });

  assert.deepEqual(
    store.getMessages(SESSION_ID)
      .filter((row) => row.kind === 'text' && row.role === 'assistant')
      .map((row) => ({ content: row.content, providerRowKey: row.providerRowKey })),
    [
      { content: 'Unkeyed notice before the answer.', providerRowKey: undefined },
      { content: 'Persistable provider answer.', providerRowKey: 'assistant-step:12' },
      { content: 'Unkeyed notice after the answer.', providerRowKey: undefined },
    ],
  );
});

// ─── Merged view: the three realtime-echo absorptions ────────────────────────

test('optimistic user, thinking, and same-turn assistant echoes are absorbed into the merged view', async () => {
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [
          msg(1, { content: 'what is the answer?' }),
          msg(2, { kind: 'thinking', role: undefined, content: 'pondering the question carefully' }),
          msg(4, { content: 'here is a thorough answer spanning plenty of words to be matchable' }),
        ],
        total: 3,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  const at = (n: number) => new Date(BASE_TIME + n * 1000).toISOString();
  // Sent before this page existed, which is the only order reality produces:
  // a prompt is not on disk until it has been sent. The store records the
  // transcript's last row at that moment — here, nothing at all.
  store.appendRealtime(SESSION_ID,
    msg(1, {
      id: 'local_user_echo',
      content: 'what is the answer?',
      timestamp: at(1),
    }));

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  store.appendRealtime(SESSION_ID, {
    id: 'rt_thinking_echo',
    sessionId: SESSION_ID,
    kind: 'thinking',
    content: 'pondering the question carefully',
    timestamp: at(2),
    provider: 'claude',
  } as NormalizedMessage);
  // The live reply arrives under the engine's own id — the same id the
  // persisted row carries — so recognising it as the same row is a lookup,
  // not a comparison of what it says.
  store.appendRealtime(SESSION_ID, {
    id: 'm4',
    sessionId: SESSION_ID,
    kind: 'text',
    role: 'assistant',
    content: 'here is a thorough answer spanning plenty of words to be matchable',
    timestamp: at(4),
    provider: 'claude',
  } as NormalizedMessage);

  // Single-owner `full_turn` renders the prompt once (seamlessly handed off to
  // `m1`) and each assistant step once without duplicating beside persisted rows.
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.content),
    ['what is the answer?', 'pondering the question carefully', 'here is a thorough answer spanning plenty of words to be matchable'],
  );
  assert.equal(store.getMessages(SESSION_ID)[0].id, 'm1');
});

test('a live provider echo merges into its optimistic user row before history refreshes', async () => {
  const prompt = 'archive the architecture docs, then discuss resource management';
  const providerEcho = msg(2, {
    id: 'claude-user-uuid',
    content: prompt,
    role: 'user',
    timestamp: '2026-09-20T00:40:13.139Z',
    transcriptAnchorId: 'claude-user-uuid',
  });
  const store = new SessionTimelineStore({
    fetchPage: async () => ({ messages: [providerEcho], total: 1, hasMore: false }),
  });

  store.appendRealtime(SESSION_ID, msg(1, {
    id: 'local_prompt',
    content: prompt,
    timestamp: '2026-09-20T00:39:58.000Z',
  }));
  emit(store, providerEcho);

  // The echo takes the stand-in's place, so the prompt carries the engine's
  // own identity — and its edit/fork anchor — before any refresh.
  let userRows = store.getMessages(SESSION_ID).filter((row) => row.role === 'user');
  assert.deepEqual(
    userRows.map((row) => ({ id: row.id, transcriptAnchorId: row.transcriptAnchorId })),
    [{ id: 'claude-user-uuid', transcriptAnchorId: 'claude-user-uuid' }],
  );

  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });
  userRows = store.getMessages(SESSION_ID).filter((row) => row.role === 'user');
  assert.deepEqual(userRows.map((row) => row.id), ['claude-user-uuid']);
});

test('a voice prompt keeps its attachments when an incomplete live echo adopts it', async () => {
  const images = [{ path: '/api/assets/images/voice.png', name: 'voice.png' }];
  const files = [{ path: '/api/assets/files/notes.txt', name: 'notes.txt' }];
  const voicePrompt = msg(1, { id: 'local_voice_run-1', provider: 'codex', images, files });
  const echo = msg(2, {
    id: 'codex-user-1',
    provider: 'codex',
    role: 'user',
    content: voicePrompt.content,
    transcriptAnchorId: 'codex-user-1',
    images: [],
  });
  const savedPrompt = { ...echo, images, files };
  const store = new SessionTimelineStore({
    fetchPage: async () => ({ messages: [savedPrompt], total: 1, hasMore: false }),
  });
  emit(store, voicePrompt);
  assert.deepEqual(store.getMessages(SESSION_ID), [voicePrompt]);

  emit(store, echo);
  const [livePrompt] = store.getMessages(SESSION_ID);
  assert.equal(livePrompt.transcriptAnchorId, echo.transcriptAnchorId);
  assert.deepEqual(livePrompt.images, images);
  assert.deepEqual(livePrompt.files, files);

  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });
  const userRows = store.getMessages(SESSION_ID).filter((row) => row.role === 'user');
  assert.deepEqual(userRows.map((row) => [row.id, row.images, row.files]), [[echo.id, images, files]]);
});

test('a live assistant reply cannot overtake the optimistic user row when clocks disagree', async () => {
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [msg(2, { content: 'answer from an earlier turn' })],
        total: 1,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  // The browser clock is ahead of the server clock, but append order still
  // captures causality: the question was sent before its reply arrived.
  store.appendRealtime(SESSION_ID, msg(3, {
    id: 'local_current_question',
    content: 'current question',
    timestamp: '2026-01-01T00:00:08.900Z',
  }));
  store.appendRealtime(SESSION_ID, msg(4, {
    id: 'live_assistant_reply',
    content: 'reply to current question',
    timestamp: '2026-01-01T00:00:08.388Z',
  }));

  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['m2', 'local_current_question', 'live_assistant_reply'],
  );
});

// ─── Resume seq ──────────────────────────────────────────────────────────────

test('the resume seq keeps the maximum observed value per session', () => {
  const store = new SessionTimelineStore();
  emit(store, { kind: 'status', sessionId: SESSION_ID, seq: 3 });
  emit(store, { kind: 'status', sessionId: SESSION_ID, seq: 7 });
  emit(store, { kind: 'status', sessionId: SESSION_ID, seq: 5 });
  emit(store, { kind: 'status', sessionId: 'sess-other', seq: 99 });
  assert.equal(store.getResumeSeq(SESSION_ID), 7);
  assert.equal(store.getResumeSeq('sess-other'), 99);
  assert.equal(store.getResumeSeq('sess-unknown'), 0);
});

// ─── Notify scoping (the React seam) ─────────────────────────────────────────

test('notify fires only for the active session', async () => {
  const notified: string[] = [];
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(1)], total: 1, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage, notify: (sid) => notified.push(sid) });
  store.setActiveSession(SESSION_ID);

  store.appendRealtime('sess-background', msg(1, { sessionId: 'sess-background' }));
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  // Background writes never notify; active-session writes do.
  assert.deepEqual(notified.filter((sid) => sid === 'sess-background'), []);
  assert.ok(notified.includes(SESSION_ID));
});

// ─── Tool identity: the two paths mint different ids for one call ────────────

const liveWriteCard = (toolId: string): NormalizedMessage => ({
  id: `rt-${toolId}`,
  sessionId: SESSION_ID,
  timestamp: new Date(BASE_TIME + 60_000).toISOString(),
  provider: 'zcode',
  kind: 'tool_use',
  toolName: 'Write',
  toolInput: { file_path: '/a.ts', content: 'hello' },
  toolId,
});

const persistedWriteCard = (toolId: string): NormalizedMessage => ({
  id: `m-${toolId}`,
  sessionId: SESSION_ID,
  timestamp: new Date(BASE_TIME + 61_000).toISOString(),
  provider: 'zcode',
  kind: 'tool_use',
  toolName: 'Write',
  toolInput: { file_path: '/a.ts', content: 'hello' },
  toolId,
});

test('a live card whose call is not persisted yet survives the refresh', async () => {
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [msg(1)], total: 1, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });
  emit(store, liveWriteCard('live_zcode_1'));

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  const merged = store.getMessages(SESSION_ID);
  assert.equal(merged.filter((message) => message.kind === 'tool_use').length, 1);
  assert.ok(merged.some((message) => message.id === 'rt-live_zcode_1'));
});

test('tool cards without a provable user turn remain visible rather than cross-turn claiming', async () => {
  const fetchPage = scriptedFetcher([
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [persistedWriteCard('msg_1_part_2'), persistedWriteCard('msg_3_part_4')],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });
  emit(store, liveWriteCard('live_zcode_1'));
  emit(store, liveWriteCard('live_zcode_2'));

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  const toolCards = store.getMessages(SESSION_ID).filter((message) => message.kind === 'tool_use');
  assert.equal(toolCards.length, 4, 'unanchored calls stay visible');
  assert.deepEqual(
    toolCards.map((message) => message.toolId).sort(),
    ['live_zcode_1', 'live_zcode_2', 'msg_1_part_2', 'msg_3_part_4'],
  );
});

test('a repeated local user prompt cannot prove a stale server turn for tool reconciliation', async () => {
  const staleServerUser = msg(1, { id: 'server-old-user', content: '继续', role: 'user' });
  const staleServerTool = persistedWriteCard('server-old-tool');
  const fetchPage = scriptedFetcher([{
    params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
    page: { messages: [staleServerUser, staleServerTool], total: 2, hasMore: false },
  }]);
  const store = new SessionTimelineStore({ fetchPage });
  const currentLocalUser = msg(2, { id: 'local-current-user', content: '继续', role: 'user' });

  store.appendRealtime(SESSION_ID, currentLocalUser);
  store.appendRealtime(SESSION_ID, liveWriteCard('live-current-tool'));
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  const toolCards = store.getMessages(SESSION_ID).filter((message) => message.kind === 'tool_use');
  assert.deepEqual(
    toolCards.map((message) => message.toolId).sort(),
    ['live-current-tool', 'server-old-tool'],
  );
});

test('an Edit for the same path in a later user turn cannot claim an earlier persisted Edit', async () => {
  const firstUser = msg(1, { id: 'server-user-one', content: 'first edit' });
  const secondUser = msg(3, { id: 'server-user-two', content: 'second edit' });
  const firstEdit = persistedWriteCard('server-edit-one');
  const secondEdit = persistedWriteCard('server-edit-two');
  firstEdit.toolInput = { file_path: '/a.ts', content: 'first change' };
  secondEdit.toolInput = { file_path: '/a.ts', content: 'second change' };
  const fetchPage = scriptedFetcher([{
    params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
    page: { messages: [firstUser, firstEdit, secondUser, secondEdit], total: 4, hasMore: false },
  }]);
  const store = new SessionTimelineStore({ fetchPage });
  emit(store, firstUser);
  emit(store, firstEdit);
  emit(store, secondUser);
  emit(store, liveWriteCard('live-second-edit'));

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  assert.ok(store.getMessages(SESSION_ID).some((message) => message.id === 'rt-live-second-edit'));
});

// ─── Cross-source ordering: causal anchor over wall clock ────────────────────

/**
 * The reported Codex symptom: the live reply renders *above* the user message
 * that caused it.
 *
 * The two sources carry timestamps from two machines — the streaming row is
 * stamped by the browser, the persisted user turn by the engine. While the
 * optimistic `local_` row is still present both rows sit in `realtimeMessages`
 * and array order keeps them straight; once the history refresh retires the
 * optimistic row, the pair is split across sources and a browser clock running
 * slightly behind the engine's flips them.
 *
 * Ordering must come from the causal anchor (this stream belongs to that user
 * turn), never from comparing two machines' clocks.
 */
test('a live stream stays below its user turn when the browser clock lags the engine', async () => {
  const ENGINE_USER_TIME = new Date(BASE_TIME + 60_000).toISOString();
  const BROWSER_SKEW_MS = 2_000;

  const persistedUserTurn: NormalizedMessage = {
    id: 'engine-user-1',
    sessionId: SESSION_ID,
    timestamp: ENGINE_USER_TIME,
    provider: 'codex',
    kind: 'text',
    role: 'user',
    content: 'explain the merge',
  };

  const fetchPage = scriptedFetcher([
    { params: { limit: 50, offset: 0 }, page: { messages: [persistedUserTurn], total: 1, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  // The browser stamps the optimistic user row and the stream that follows it
  // with a clock running behind the engine's.
  vi.setSystemTime(new Date(BASE_TIME + 60_000 - BROWSER_SKEW_MS));

  store.appendRealtime(SESSION_ID, {
    id: 'local_1',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 60_000 - BROWSER_SKEW_MS).toISOString(),
    provider: 'codex',
    kind: 'text',
    role: 'user',
    content: 'explain the merge',
  });

  store.applyServerEvent(
    { kind: 'stream_delta', sessionId: SESSION_ID, content: 'The merge interleaves' } as unknown as ServerEvent,
    { provider: 'codex' },
  );
  await tickThrottle();

  // The history refresh lands the engine's copy of the user turn, retiring the
  // optimistic row and splitting the pair across the two sources.
  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });

  const rows = store.getMessages(SESSION_ID);
  const userIndex = rows.findIndex((row) => row.role === 'user');
  const streamIndex = rows.findIndex((row) => row.id === `__streaming_${SESSION_ID}`);

  assert.ok(userIndex >= 0, 'the user turn must survive the refresh');
  assert.ok(streamIndex >= 0, 'the live stream must survive the refresh');
  assert.ok(
    userIndex < streamIndex,
    `the live stream must stay below its user turn (user@${userIndex}, stream@${streamIndex})`,
  );
});

/**
 * The same split, minus the causal anchor: a second tab (or a tab that
 * reconnected mid-run) never created an optimistic row, so nothing records
 * which turn the live stream belongs to. Placement falls back to the clocks,
 * and this tab's clock also lags the engine's.
 */
test('a live stream stays below its user turn even without an optimistic row to anchor it', async () => {
  const ENGINE_USER_TIME = new Date(BASE_TIME + 60_000).toISOString();

  const persistedUserTurn: NormalizedMessage = {
    id: 'engine-user-1',
    sessionId: SESSION_ID,
    timestamp: ENGINE_USER_TIME,
    provider: 'codex',
    kind: 'text',
    role: 'user',
    content: 'explain the merge',
  };

  const fetchPage = scriptedFetcher([
    { params: { limit: 50, offset: 0 }, page: { messages: [persistedUserTurn], total: 1, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });

  vi.setSystemTime(new Date(BASE_TIME + 60_000 - 2_000));
  store.applyServerEvent(
    { kind: 'stream_delta', sessionId: SESSION_ID, content: 'The merge interleaves' } as unknown as ServerEvent,
    { provider: 'codex' },
  );
  await tickThrottle();

  const rows = store.getMessages(SESSION_ID);
  const userIndex = rows.findIndex((row) => row.role === 'user');
  const streamIndex = rows.findIndex((row) => row.id === `__streaming_${SESSION_ID}`);

  assert.ok(userIndex >= 0 && streamIndex >= 0);
  assert.ok(
    userIndex < streamIndex,
    `the live stream must stay below its user turn (user@${userIndex}, stream@${streamIndex})`,
  );
});

/**
 * With a provider row key present, reconciliation is decided by identity.
 *
 * This is what the key is for: two bodies that differ only because one was
 * still streaming used to be judged by a text-similarity rule, and two bodies
 * that genuinely differ could be collapsed by it. A key says outright whether
 * these are one row, and a *different* key says outright that they are two.
 */
test('two Codex replies with different provider row keys both survive the refresh', async () => {
  const first: NormalizedMessage = {
    id: 'hist-1',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 1000).toISOString(),
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    providerRowKey: 'msg_first',
    content: 'Checking the merge helper to see how the two sources interleave today.',
  };

  const fetchPage = scriptedFetcher([
    { params: { limit: 50, offset: 0 }, page: { messages: [first], total: 1, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  // A second reply that begins with the same long prefix — the shape the
  // text-similarity rule would have collapsed into the first one.
  store.appendRealtime(SESSION_ID, {
    id: 'live-2',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 2000).toISOString(),
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    providerRowKey: 'msg_second',
    content: 'Checking the merge helper to see how the two sources interleave today, and the anchors now decide it.',
  });

  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });

  const keys = store.getMessages(SESSION_ID)
    .filter((row) => row.kind === 'text' && row.role === 'assistant')
    .map((row) => row.providerRowKey);

  assert.deepEqual(keys, ['msg_first', 'msg_second'], 'distinct keys are distinct rows');
});

/**
 * Re-sending a prompt the transcript already contains must not make the new
 * message disappear into the old turn.
 */
test('a repeated prompt is not retired by the identical prompt already on screen', async () => {
  const earlier: NormalizedMessage = {
    id: 'srv-old', sessionId: SESSION_ID, timestamp: new Date(BASE_TIME).toISOString(),
    provider: 'antigravity', kind: 'text', role: 'user', content: 'continue',
  };
  const reply: NormalizedMessage = { ...earlier, id: 'srv-reply', role: 'assistant', content: 'done' };

  const fetchPage = scriptedFetcher([
    { params: { limit: 50, offset: 0 }, page: { messages: [earlier, reply], total: 2, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });
  await store.fetchFromServer(SESSION_ID, { limit: 50, offset: 0 });

  store.appendRealtime(SESSION_ID, {
    id: 'local_repeat', sessionId: SESSION_ID, timestamp: new Date(BASE_TIME + 60_000).toISOString(),
    provider: 'antigravity', kind: 'text', role: 'user', content: 'continue',
  });

  const userRows = store.getMessages(SESSION_ID).filter((row) => row.role === 'user');
  assert.equal(userRows.length, 2, 'the newly sent prompt must still be visible');
});

test('a wholesale session reload keeps a genuinely pending repeated prompt', async () => {
  const earlier = msg(1, { id: 'srv-old', content: 'continue' });
  const reply = msg(2, { id: 'srv-reply', content: 'done' });
  const page = { messages: [earlier, reply], total: 2, hasMore: false };
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { ...page, messages: [earlier, reply] } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  store.appendRealtime(SESSION_ID, msg(3, { id: 'local_repeat', content: 'continue' }));
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  assert.deepEqual(
    store.getMessages(SESSION_ID).filter((row) => row.role === 'user').map((row) => row.id),
    ['srv-old', 'local_repeat'],
  );
});

/**
 * The send-time row count has to survive the pages that arrive after it.
 *
 * `replacesAfterRowCount` records how much transcript was on screen when a
 * prompt was sent, and retiring the optimistic echo trusts it as an index into
 * `serverMessages`. Loading an older page prepends rows, so every index shifts;
 * left unadjusted, the stamp points into the middle of history and an
 * identical earlier prompt retires the message the user just sent.
 */
test('an older page prepended after sending does not strand the optimistic prompt', async () => {
  const newest: NormalizedMessage = {
    id: 'srv-new', sessionId: SESSION_ID, timestamp: new Date(BASE_TIME + 10_000).toISOString(),
    provider: 'claude', kind: 'text', role: 'assistant', content: 'newest reply',
  };
  const older: NormalizedMessage = {
    id: 'srv-older', sessionId: SESSION_ID, timestamp: new Date(BASE_TIME).toISOString(),
    provider: 'claude', kind: 'text', role: 'user', content: 'continue',
  };

  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: [newest], total: 2, hasMore: true } },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 1 }, page: { messages: [older], total: 2, hasMore: false } },
  ]);
  const store = new SessionTimelineStore({ fetchPage });
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  // Sent when one row was on screen.
  store.appendRealtime(SESSION_ID, {
    id: 'local_repeat', sessionId: SESSION_ID, timestamp: new Date(BASE_TIME + 20_000).toISOString(),
    provider: 'claude', kind: 'text', role: 'user', content: 'continue',
  });
  assert.equal(
    store.getSessionSlot(SESSION_ID)?.liveOverlay?.baseServerRowId,
    'srv-new',
    'the prompt anchors on the row the transcript ended with when it was sent',
  );

  await store.fetchMore(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });

  // The anchor is an id, so prepending an older page above it changes
  // nothing. The row-count stamp this replaced had to be rewritten on every
  // such page, and a wholesale refresh left it pointing past the prompt's own
  // copy — after which the prompt could never retire at all.
  assert.equal(
    store.getSessionSlot(SESSION_ID)?.liveOverlay?.baseServerRowId,
    'srv-new',
  );

  const userRows = store.getMessages(SESSION_ID).filter((row) => row.role === 'user');
  assert.equal(userRows.length, 2, 'the sent prompt must not be retired by the older identical one');
});

test('returning to a tool-heavy tail does not resurrect retired user echoes', async () => {
  const turn1 = [
    msg(1, { id: 'server-u1', content: 'u1' }),
    msg(2, { id: 'server-a1', content: 'a1' }),
  ];
  const turn2 = [
    ...turn1,
    msg(3, { id: 'server-u2', content: 'u2' }),
    msg(4, { id: 'server-a2', content: 'a2' }),
  ];
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: turn1, total: 2, hasMore: false } },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: { messages: turn2, total: 4, hasMore: false } },
    {
      params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 },
      page: {
        messages: [msg(6, { id: 'tail-tool', kind: 'tool_use', role: undefined, content: '' })],
        total: 6,
        hasMore: true,
      },
    },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  store.appendRealtime(SESSION_ID, msg(1, { id: 'local_u1', content: 'u1' }));
  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });
  store.appendRealtime(SESSION_ID, msg(3, { id: 'local_u2', content: 'u2' }));
  await store.refreshLatestFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE });
  store.appendRealtime(SESSION_ID, msg(5, { id: 'local_u3', content: 'u3' }));

  assert.deepEqual(
    store.getMessages(SESSION_ID).filter((row) => row.role === 'user').map((row) => row.id),
    ['server-u1', 'server-u2', 'local_u3'],
    'precondition: two persisted turns precede the current pending prompt',
  );

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  assert.deepEqual(
    store.getMessages(SESSION_ID).filter((row) => row.role === 'user').map((row) => row.id),
    ['local_u3'],
    'only the current prompt survives when older server rows fall outside the returned tail page',
  );
});

/**
 * A user row can reach the live stream without ever having been an optimistic
 * prompt: a second tab (or phone) sent it, or the engine echoed it back on a
 * resume. It arrives under the engine's own id, the same id the transcript
 * will hold, so the refresh recognises it without looking at what it says.
 */
test('a user row that never was an optimistic prompt is pruned once the transcript holds it', async () => {
  const store = new SessionTimelineStore({
    fetchPage: async () => ({
      messages: [
        msg(1, { id: 'srv_user', content: 'ship it' }),
        msg(2, { id: 'srv_reply', content: 'done' }),
      ],
      total: 2,
      hasMore: false,
    }),
  });

  store.appendRealtime(SESSION_ID, msg(1, { id: 'srv_user', content: 'ship it' }));
  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });

  const prompts = store.getMessages(SESSION_ID).filter(
    (row) => row.kind === 'text' && row.role === 'user' && row.content === 'ship it',
  );
  assert.equal(prompts.length, 1, 'the prompt must not render as both a live copy and a persisted one');
});

/** Two genuinely distinct sends of the same text must both survive: they are
 * two engine rows with two ids, and nothing collapses rows by content. */
test('repeated identical prompts each keep exactly one row', async () => {
  const store = new SessionTimelineStore({
    fetchPage: async () => ({
      messages: [
        msg(1, { id: 'srv_a', content: 'again' }),
        msg(3, { id: 'srv_b', content: 'again' }),
      ],
      total: 2,
      hasMore: false,
    }),
  });

  store.appendRealtime(SESSION_ID, msg(1, { id: 'srv_a', content: 'again' }));
  store.appendRealtime(SESSION_ID, msg(3, { id: 'srv_b', content: 'again' }));
  await store.refreshLatestFromServer(SESSION_ID, { limit: 50 });

  const prompts = store.getMessages(SESSION_ID).filter(
    (row) => row.kind === 'text' && row.role === 'user' && row.content === 'again',
  );
  assert.equal(prompts.length, 2, 'two real sends must not collapse into one');
});

/**
 * The reported failure, end to end.
 *
 * The user sends a prompt, then switches away and back (or the search jump
 * or load-all path runs), which reloads the whole window. That page already
 * contains the engine's copy of the prompt, because the engine persisted it
 * the moment it arrived. The send-time stamp used to be rewritten to the end
 * of that page on every wholesale load, which put the prompt's own copy
 * *before* the first row it was allowed to pair with — so it never paired,
 * and the prompt stayed on screen beside its persisted copy until the page
 * was reloaded. A second refresh could not fix it either: the stamp was
 * rewritten to the new end each time.
 */
test('a full reload that already holds the prompt still retires it', async () => {
  const page = {
    messages: [
      msg(1, { id: 'srv-old-user', content: 'earlier question' }),
      msg(2, { id: 'srv-old-reply', content: 'earlier answer', role: 'assistant' }),
    ],
    total: 2,
    hasMore: false,
  };
  const pageWithPrompt = {
    messages: [
      ...page.messages,
      msg(3, { id: 'srv-prompt', content: 'fix it' }),
      msg(4, { id: 'srv-reply', content: 'fixing', role: 'assistant' }),
    ],
    total: 4,
    hasMore: false,
  };
  const fetchPage = scriptedFetcher([
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: pageWithPrompt },
    { params: { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, page: pageWithPrompt },
  ]);
  const store = new SessionTimelineStore({ fetchPage });

  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  store.appendRealtime(SESSION_ID, msg(5, { id: 'local_fix', content: 'fix it' }));

  // Switching to another tab and back reloads the whole window, and by then
  // the engine has written the prompt.
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });

  const prompts = store.getMessages(SESSION_ID).filter(
    (row) => row.kind === 'text' && row.role === 'user' && row.content === 'fix it',
  );
  assert.deepEqual(
    prompts.map((row) => row.id),
    ['srv-prompt'],
    'the prompt must render once, as its persisted copy',
  );

  // And it stays retired across further reloads.
  await store.fetchFromServer(SESSION_ID, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 });
  assert.equal(
    store.getMessages(SESSION_ID).filter(
      (row) => row.kind === 'text' && row.role === 'user' && row.content === 'fix it',
    ).length,
    1,
  );
});

test('updates backgroundTasks when chat_subscribed or status frame carries backgroundTasks', () => {
  const store = new SessionTimelineStore();
  assert.deepEqual(store.getBackgroundTasks(SESSION_ID), []);

  emit(store, {
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: false,
    lastSeq: 0,
    stale: false,
    pendingPermissions: [],
    backgroundTasks: [
      { id: 'task-1', toolName: 'Bash', command: 'npm test', startedAt: 12345 },
    ],
  });
  assert.equal(store.getBackgroundTasks(SESSION_ID).length, 1);
  assert.equal(store.getBackgroundTasks(SESSION_ID)[0]?.command, 'npm test');

  emit(store, {
    kind: 'status',
    sessionId: SESSION_ID,
    text: 'background_tasks',
    backgroundTasks: [],
  });
  assert.deepEqual(store.getBackgroundTasks(SESSION_ID), []);
});

test('gateway frames that are not about the timeline add no rows to the viewed session', () => {
  const store = new SessionTimelineStore({});
  store.setActiveSession('session-1');
  store.appendRealtime('session-1', {
    id: 'u1', kind: 'text', role: 'user', content: 'hi', sessionId: 'session-1',
    timestamp: '2026-10-24T00:00:00.000Z', provider: 'claude',
  } as NormalizedMessage);

  for (const frame of [
    { kind: 'session_removed', sessionIds: ['other'], timestamp: '2026-10-24T00:00:01.000Z' },
    { kind: 'queued_message_dispatched', sessionId: 'session-1' },
  ]) {
    store.applyServerEvent(frame as ServerEvent, { provider: 'claude', fallbackSessionId: 'session-1' });
  }

  assert.deepEqual(store.getMessages('session-1').map((message) => message.id), ['u1']);
});

// ─── Gateway frames that are not timeline rows ───────────────────────────────

test('appendRealtime drops a frame whose id is missing instead of poisoning the slot', () => {
  const store = new SessionTimelineStore();

  store.appendRealtime(SESSION_ID, { ...msg(1), id: undefined as unknown as string });
  store.appendRealtime(SESSION_ID, msg(2));

  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['m2'],
    'the id-less frame is ignored and the following append still works',
  );
});

test('an id-less frame does not wedge the replay of the frames behind it', () => {
  // The harm an id-less row does is not its own throw: the ledger buffers
  // out-of-order frames, so a row that cannot be applied parks the
  // contiguous cursor and every later frame of that session fails with it.
  const store = new SessionTimelineStore();
  store.setActiveSession(SESSION_ID);
  store.applyServerEvent({
    kind: 'chat_subscribed', sessionId: SESSION_ID, streamEpoch: 'gateway-a',
    lastSeq: 3, replayFromSeq: 1, stale: false, isProcessing: true, pendingPermissions: [],
    timestamp: '2026-10-20T00:00:00Z',
  } as never);

  const sequenced = (seq: number, extra: Record<string, unknown> = {}) => ({
    id: `event-${seq}`, sessionId: SESSION_ID, timestamp: '2026-10-20T00:00:00Z',
    provider: 'claude', kind: 'text', role: 'assistant', content: `row ${seq}`,
    seq, streamEpoch: 'gateway-a', ...extra,
  });

  // The row the engine could not name: the transport identity is valid, the
  // row identity is not.
  store.applyServerEvent(sequenced(2, { id: undefined }) as never);
  store.applyServerEvent(sequenced(3, { kind: 'complete', success: true }) as never);
  store.applyServerEvent(sequenced(1) as never);

  assert.equal(store.getResumeSeq(SESSION_ID), 3, 'the backlog drained past the id-less row');
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['event-1'],
    'the id-less row is the only one dropped',
  );
});

// ─── Turn-Boundary Single-Owner Refactoring Regression Suite ─────────────────

test('incident #1: concatenated unkeyed ACP streamed steps hand off cleanly to two persisted replies', async () => {
  const step473Text = '正在确认 https://www.imatlas.com/ 最终 HTTPS 访问状态。';
  const step475Text = '已将 www.imatlas.com 与 imatlas.com 全部绑定到 Cloudflare Pages 项目 imatlas。';
  const prevRow = msg(1, { id: 'msg_prev', provider: 'antigravity', content: 'earlier' });
  const persistedUser = msg(2, { id: 'msg_470', provider: 'antigravity', role: 'user', content: '帮我绑定域名' });
  const persisted473 = msg(3, {
    id: 'msg_473',
    provider: 'antigravity',
    role: 'assistant',
    content: step473Text,
    providerRowKey: 'assistant-step:473',
  });
  const persisted475 = msg(4, {
    id: 'msg_475',
    provider: 'antigravity',
    role: 'assistant',
    content: step475Text,
    providerRowKey: 'assistant-step:475',
  });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([prevRow]) },
      // Mid-run refresh: only step 473 is on disk so far.
      { params: TAIL_PAGE, page: pageOf([prevRow, persistedUser, persisted473]) },
      // Post-complete refresh: both steps 473 and 475 are persisted.
      { params: TAIL_PAGE, page: pageOf([prevRow, persistedUser, persisted473, persisted475]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, {
    id: 'local_prompt_470',
    sessionId: SESSION_ID,
    timestamp: new Date(BASE_TIME + 5000).toISOString(),
    provider: 'antigravity',
    kind: 'text',
    role: 'user',
    content: '帮我绑定域名',
  });
  // Simulate the unclosed boundary: two steps merged into a single streamed segment.
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: `\n\n${step473Text}` });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: `\n\n${step475Text}` });
  await tickThrottle();

  // Mid-run refresh must never duplicate step 473 beside the live overlay.
  await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(
    store.getMessages(SESSION_ID).filter((row) => row.kind === 'stream_delta' || row.role === 'assistant').length,
    1,
    'mid-run refresh must stay single-owner',
  );

  emitAntigravity(store, { kind: 'stream_end', sessionId: SESSION_ID });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  const settle = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(settle.needsSettleRetry, false);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null, 'overlay clears atomically after handoff');
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['msg_prev', 'msg_470', 'msg_473', 'msg_475'],
    'final timeline matches persisted history byte-for-byte with zero duplicates',
  );
});

test('incident #2: multi-turn ACP tool_result rows with divergent toolIds never linger as orphans', async () => {
  const user1 = msg(1, { id: 'srv_u1', provider: 'antigravity', role: 'user', content: 'turn 1' });
  const tool1 = msg(2, {
    id: 'srv_tool_1',
    provider: 'antigravity',
    kind: 'tool_use',
    role: undefined,
    toolId: 'tool_persisted_1',
    toolName: 'run_command',
    toolInput: { CommandLine: 'echo 1' },
    toolResult: { content: '1', isError: false },
  });
  const reply1 = msg(3, { id: 'srv_a1', provider: 'antigravity', role: 'assistant', content: 'done 1' });
  const user2 = msg(4, { id: 'srv_u2', provider: 'antigravity', role: 'user', content: 'turn 2' });
  const tool2 = msg(5, {
    id: 'srv_tool_2',
    provider: 'antigravity',
    kind: 'tool_use',
    role: undefined,
    toolId: 'tool_persisted_2',
    toolName: 'run_command',
    toolInput: { CommandLine: 'echo 2' },
    toolResult: { content: '2', isError: false },
  });
  const reply2 = msg(6, { id: 'srv_a2', provider: 'antigravity', role: 'assistant', content: 'done 2' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([user1, tool1, reply1]) },
      { params: TAIL_PAGE, page: pageOf([user1, tool1, reply1, user2, tool2, reply2]) },
    ]),
  });

  // Turn 1
  store.beginOptimisticTurn(SESSION_ID, msg(1, { id: 'local_u1', provider: 'antigravity', role: 'user', content: 'turn 1' }));
  emitAntigravity(store, { kind: 'tool_use', sessionId: SESSION_ID, id: 'acp_call_1', toolId: 'call_1', toolName: 'run_command', toolInput: { CommandLine: 'echo 1' } });
  emitAntigravity(store, { kind: 'tool_result', sessionId: SESSION_ID, id: 'acp_call_1_result', toolId: 'call_1', content: '1', isError: false });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'done 1' });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID, success: true });
  await store.refreshLatestFromServer(SESSION_ID);

  // Turn 2
  store.beginOptimisticTurn(SESSION_ID, msg(4, { id: 'local_u2', provider: 'antigravity', role: 'user', content: 'turn 2' }));
  emitAntigravity(store, { kind: 'tool_use', sessionId: SESSION_ID, id: 'acp_call_2', toolId: 'call_2', toolName: 'run_command', toolInput: { CommandLine: 'echo 2' } });
  emitAntigravity(store, { kind: 'tool_result', sessionId: SESSION_ID, id: 'acp_call_2_result', toolId: 'call_2', content: '2', isError: false });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'done 2' });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID, success: true });
  await store.refreshLatestFromServer(SESSION_ID);

  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.equal(
    store.getMessages(SESSION_ID).filter((row) => row.kind === 'tool_result').length,
    0,
    'zero orphan ACP tool_result rows may survive turn handoff',
  );
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['srv_u1', 'srv_tool_1', 'srv_a1', 'srv_u2', 'srv_tool_2', 'srv_a2'],
  );
});

test('multi-step turn does not hand off early when only earlier steps are persisted', async () => {
  const prev = msg(1, { id: 'srv_prev', provider: 'antigravity', role: 'assistant', content: 'prev' });
  const persistedUser = msg(2, { id: 'srv_u1', provider: 'antigravity', role: 'user', content: 'check status' });
  const step1Text = msg(3, { id: 'srv_step1', provider: 'antigravity', role: 'assistant', content: 'Checking now...' });
  const step1Tool = msg(4, {
    id: 'srv_tool1',
    provider: 'antigravity',
    kind: 'tool_use',
    role: undefined,
    toolId: 'tool_1',
    toolName: 'run_command',
    toolInput: { CommandLine: 'curl -I https://example.com' },
    toolResult: { content: '200 OK', isError: false },
  });
  const finalReply = msg(5, { id: 'srv_final', provider: 'antigravity', role: 'assistant', content: 'All checks passed with HTTP 200.' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([prev]) },
      // First post-complete refresh: only user + step 1 + tool are persisted; final reply not indexed yet.
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser, step1Text, step1Tool]) },
      // Second refresh: final reply is persisted.
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser, step1Text, step1Tool, finalReply]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(2, { id: 'local_u1', provider: 'antigravity', role: 'user', content: 'check status' }));
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Checking now...' });
  emitAntigravity(store, { kind: 'tool_use', sessionId: SESSION_ID, id: 'live_tool1', toolId: 'call_1', toolName: 'run_command', toolInput: {} });
  emitAntigravity(store, { kind: 'tool_result', sessionId: SESSION_ID, id: 'live_tool1_res', toolId: 'call_1', content: '200 OK' });
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'All checks passed with HTTP 200.' });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  const firstRefresh = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(firstRefresh.needsSettleRetry, true, 'must hold overlay and request retry while final reply lags');
  assert.ok(store.getSessionSlot(SESSION_ID)?.liveOverlay, 'overlay must stay alive to avoid flashing away the concluding reply');
  assert.ok(
    store.getMessages(SESSION_ID).some((row) => (row.content ?? '').includes('All checks passed with HTTP 200.')),
    'final reply remains visible during disk lag',
  );

  const secondRefresh = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(secondRefresh.needsSettleRetry, false);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['srv_prev', 'srv_u1', 'srv_step1', 'srv_tool1', 'srv_final'],
  );
});

test('chat.steer mid-turn user prompt waits for both user segments before settling', async () => {
  const prev = msg(1, { id: 'srv_prev', role: 'assistant', content: 'prev' });
  const u1 = msg(2, { id: 'srv_u1', role: 'user', content: 'first prompt' });
  const a1 = msg(3, { id: 'srv_a1', role: 'assistant', content: 'working on first' });
  const u2 = msg(4, { id: 'steer-uuid-1', role: 'user', content: 'actually also check tests' });
  const a2 = msg(5, { id: 'srv_a2', role: 'assistant', content: 'checked tests too' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([prev]) },
      // Only the initial prompt and first reply are persisted so far.
      { params: TAIL_PAGE, page: pageOf([prev, u1, a1]) },
      // Steered user row and final reply are persisted.
      { params: TAIL_PAGE, page: pageOf([prev, u1, a1, u2, a2]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(2, { id: 'local_u1', role: 'user', content: 'first prompt' }));
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'srv_a1', role: 'assistant', content: 'working on first' });
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'steer-uuid-1', role: 'user', content: 'actually also check tests' });
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'srv_a2', role: 'assistant', content: 'checked tests too' });

  // Steer must append as a distinct second user row, never overwriting local_u1.
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['srv_prev', 'local_u1', 'srv_a1', 'steer-uuid-1', 'srv_a2'],
  );

  emit(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  const first = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(first.needsSettleRetry, true, 'must not settle before the steered prompt lands on disk');
  assert.ok(store.getMessages(SESSION_ID).some((row) => row.id === 'srv_a2'));

  const second = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(second.needsSettleRetry, false);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['srv_prev', 'srv_u1', 'srv_a1', 'steer-uuid-1', 'srv_a2'],
  );
});

test('a long turn pushing baseServerRowId past the latest page still renders and settles cleanly', async () => {
  const oldAnchor = msg(1, { id: 'srv_old_anchor', role: 'assistant', content: 'before turn' });
  const persistedUser = msg(2, { id: 'srv_u_long', role: 'user', content: 'big task' });
  const persistedReply = msg(3, { id: 'srv_a_long', role: 'assistant', content: 'big result' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: { messages: [oldAnchor], total: 10, hasMore: true } },
      // Latest page now holds only rows from the long turn; `srv_old_anchor` scrolled out.
      { params: TAIL_PAGE, page: { messages: [persistedUser, persistedReply], total: 12, hasMore: true } },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(2, { id: 'local_long', role: 'user', content: 'big task' }));
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'srv_a_long', role: 'assistant', content: 'big result' });
  emit(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['srv_u_long', 'srv_a_long']);
});

test('mid-run observer tab with activeRunBaseRowId and complete replay claims full_turn ownership', async () => {
  const prev = msg(1, { id: 'srv_prev', provider: 'antigravity', role: 'assistant', content: 'old' });
  const curUser = msg(2, { id: 'srv_u2', provider: 'antigravity', role: 'user', content: 'new question' });
  const partialReply = msg(3, { id: 'srv_a2_partial', provider: 'antigravity', role: 'assistant', content: 'halfway' });
  const finalReply = msg(4, { id: 'srv_a2_final', provider: 'antigravity', role: 'assistant', content: 'halfway and finished' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      // Initial fetch returns partial persisted rows of the running turn.
      { params: TAIL_PAGE, page: pageOf([prev, curUser, partialReply]) },
      // Post-complete refresh returns the finished turn.
      { params: TAIL_PAGE, page: pageOf([prev, curUser, finalReply]) },
    ]),
  });

  store.applyServerEvent({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: true,
    lastSeq: 2,
    streamEpoch: 'epoch-1',
    replayFromSeq: 1,
    replayAfterSeq: 0,
    activeRunId: 'run-1',
    activeRunBaseRowId: 'srv_prev',
    replayCompleteForCurrentRun: true,
    stale: false,
    pendingPermissions: [],
    timestamp: new Date(BASE_TIME).toISOString(),
  } as never);
  store.applyServerEvent({
    kind: 'stream_delta',
    id: 'vol_1',
    sessionId: SESSION_ID,
    provider: 'antigravity',
    content: 'halfway',
    seq: 1,
    streamEpoch: 'epoch-1',
  } as never);
  store.applyServerEvent({
    kind: 'stream_delta',
    id: 'vol_2',
    sessionId: SESSION_ID,
    provider: 'antigravity',
    content: ' and finished',
    seq: 2,
    streamEpoch: 'epoch-1',
  } as never);
  await tickThrottle();

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.ownership, 'full_turn');
  // Partial persisted reply is hidden behind the full_turn overlay while the
  // turn's opening persisted user prompt stays visible in the prefix.
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.content),
    ['old', 'new question', 'halfway and finished'],
  );

  store.applyServerEvent({
    kind: 'complete',
    id: 'vol_3',
    sessionId: SESSION_ID,
    provider: 'antigravity',
    success: true,
    seq: 3,
    streamEpoch: 'epoch-1',
  } as never);
  await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['srv_prev', 'srv_u2', 'srv_a2_final']);
});

test('codex echoed user prompt is handed off seamlessly without mid-run duplication', async () => {
  const prev = msg(1, { id: 'srv_prev', provider: 'codex', role: 'assistant', content: 'prev' });
  const persistedUser = msg(2, { id: 'codex_u1', provider: 'codex', role: 'user', content: 'run tests' });
  const partialReply = msg(3, { id: 'codex_a1', provider: 'codex', role: 'assistant', content: 'running...' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([prev]) },
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser, partialReply]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(2, { id: 'local_codex_u1', provider: 'codex', role: 'user', content: 'run tests' }));
  // Codex echoes the user prompt under its real engine id.
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'codex_u1', provider: 'codex', role: 'user', content: 'run tests' });
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'codex_a1', provider: 'codex', role: 'assistant', content: 'running...' });

  await store.refreshLatestFromServer(SESSION_ID);
  const users = store.getMessages(SESSION_ID).filter((row) => row.role === 'user');
  assert.deepEqual(users.map((row) => row.id), ['codex_u1'], 'engine-echoed user prompt must never duplicate');
});

test('aborted/failed turn preserves unpersisted error card in ephemeralNotices upon handoff', async () => {
  const persistedUser = msg(1, { id: 'srv_u1', role: 'user', content: 'do work' });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([persistedUser]) },
    ]),
  });

  store.beginOptimisticTurn(SESSION_ID, msg(1, { id: 'local_u1', role: 'user', content: 'do work' }));
  emit(store, { kind: 'error', sessionId: SESSION_ID, id: 'err_runtime_1', content: 'Process crashed unexpectedly' });
  emit(store, { kind: 'complete', sessionId: SESSION_ID, success: false, aborted: false });

  await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(
    store.getSessionSlot(SESSION_ID)?.ephemeralNotices.map((row) => row.id),
    ['err_runtime_1'],
  );
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['srv_u1', 'err_runtime_1'],
  );
});

test('local notices (e.g. /memory, /clear) land in ephemeralNotices without creating liveOverlay', async () => {
  const persistedUser = msg(1, { id: 'srv_u1', role: 'user', content: 'hi' });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([persistedUser]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.appendEphemeralNotice(SESSION_ID, msg(2, {
    id: 'local_notice_memory',
    role: 'assistant',
    content: 'Memory path: /repo/CLAUDE.md',
  }));

  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.equal(store.getSessionSlot(SESSION_ID)?.ephemeralNotices.length, 1);
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['srv_u1', 'local_notice_memory']);
});

test('spontaneous background report settles when background work finishes even if server tail id is unchanged', async () => {
  // Simulates ZCode resuming an older subagent card: history updates the older
  // card in place (`subagentTools`) without appending a new tail row id.
  const olderCard = msg(1, {
    id: 'srv_agent_card',
    kind: 'tool_use',
    role: undefined,
    toolId: 'agent_1',
    toolName: 'Agent',
    toolInput: { prompt: 'watch build' },
  });
  const updatedCard = {
    ...olderCard,
    subagentTools: [{ kind: 'text', timestamp: new Date(BASE_TIME + 5000).toISOString(), content: 'build green' }],
  } as NormalizedMessage;

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([olderCard]) },
      { params: TAIL_PAGE, page: pageOf([updatedCard]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  emit(store, {
    kind: 'status',
    sessionId: SESSION_ID,
    text: 'background_tasks',
    backgroundTasks: [{ id: 'agent_1', toolName: 'Agent', startedAt: BASE_TIME }],
    backgroundWorkPending: true,
  });
  emit(store, {
    kind: 'text',
    sessionId: SESSION_ID,
    id: 'sub_step_1',
    role: 'assistant',
    parentToolUseId: 'agent_1',
    content: 'build green',
  });
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.isBackgroundReport, true);

  emit(store, {
    kind: 'status',
    sessionId: SESSION_ID,
    text: 'background_tasks',
    backgroundTasks: [],
    backgroundWorkPending: false,
  });
  assert.equal(store.needsSettle(SESSION_ID), true);

  await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['srv_agent_card']);
});

test('mid-run server refresh hidden behind full_turn overlay keeps merged array identity stable', async () => {
  const prev = msg(1, { id: 'srv_prev', role: 'assistant', content: 'prev' });
  const persistedUser = msg(2, { id: 'srv_u1', role: 'user', content: 'ask' });
  const step1 = msg(3, { id: 'srv_step1', role: 'assistant', content: 'part 1' });
  const step2 = msg(4, { id: 'srv_step2', role: 'assistant', content: 'part 2' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([prev]) },
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser, step1]) },
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser, step1, step2]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(2, { id: 'local_u1', role: 'user', content: 'ask' }));
  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'live streaming...' });
  await tickThrottle();

  // First refresh hands off the opening user prompt to `srv_u1`.
  await store.refreshLatestFromServer(SESSION_ID);
  const mergedAfterUserHandoff = store.getMessages(SESSION_ID);

  // Second refresh only adds `srv_step2` behind the `full_turn` overlay: the
  // rendered slice is byte- and identity-equal, so `merged` reference stays put.
  const second = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(second.changed, false);
  assert.equal(store.getMessages(SESSION_ID), mergedAfterUserHandoff);
});

test('settle retries converge once retries are exhausted when persisted assistant reply has rewritten text', async () => {
  const persistedUser = msg(1, { id: 'srv_u1', provider: 'antigravity', role: 'user', content: 'summarize' });
  // Persisted assistant text was formatted differently by the engine so tail-match never matches.
  const persistedReply = msg(2, {
    id: 'srv_a1',
    provider: 'antigravity',
    role: 'assistant',
    content: 'Rewritten canonical summary stored on disk.',
  });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([persistedUser, persistedReply]) },
      { params: TAIL_PAGE, page: pageOf([persistedUser, persistedReply]) },
      { params: TAIL_PAGE, page: pageOf([persistedUser, persistedReply]) },
      { params: TAIL_PAGE, page: pageOf([persistedUser, persistedReply]) },
    ]),
  });

  store.beginOptimisticTurn(SESSION_ID, msg(1, { id: 'local_u1', provider: 'antigravity', role: 'user', content: 'summarize' }));
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Raw streaming draft ending with marker XYZ.' });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await store.refreshLatestFromServer(SESSION_ID);
    assert.equal(res.needsSettleRetry, true, `attempt ${attempt} requests retry`);
    assert.ok(store.getSessionSlot(SESSION_ID)?.liveOverlay);
  }

  // Fourth refresh (after 3 retries exhausted) converges to persisted history so no ghost survives forever.
  const final = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(final.needsSettleRetry, false);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['srv_u1', 'srv_a1']);
});

test('P0-2: sending on an existing unhydrated session does not hide prior history when fetchFromServer lands', async () => {
  let resolveFetch!: (page: SessionHistoryPage) => void;
  const store = new SessionTimelineStore({
    fetchPage: () => new Promise<SessionHistoryPage>((resolve) => {
      resolveFetch = resolve;
    }),
  });

  // Opening an existing session begins fetchFromServer (`status: loading`, `fetchedAt: 0`).
  const loadPromise = store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  await Promise.resolve();
  assert.equal(store.getServerTailId(SESSION_ID), undefined, 'unhydrated session must not claim null baseRowId');

  store.beginOptimisticTurn(SESSION_ID, msg(9, { id: 'local_new_q', role: 'user', content: 'new question' }));
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.ownership, 'tail_append');
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.baseServerRowId, undefined);

  resolveFetch(pageOf([
    msg(1, { id: 'old_u1', role: 'user', content: 'old q1' }),
    msg(2, { id: 'old_a1', role: 'assistant', content: 'old a1' }),
    msg(3, { id: 'old_u2', role: 'user', content: 'old q2' }),
    msg(4, { id: 'old_a2', role: 'assistant', content: 'old a2' }),
  ]));
  await loadPromise;

  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => row.id),
    ['old_u1', 'old_a1', 'old_u2', 'old_a2', 'local_new_q'],
    'all prior history must stay visible and local_new_q must not be hijacked by old_u1',
  );

  // Confirmed brand-new empty session safely reports `null` as turnBaseRowId.
  const newSessionId = 'brand-new-empty';
  store.markEmptySession(newSessionId);
  assert.equal(store.getServerTailId(newSessionId), null);
});

test('P0-3: initial chat_subscribed keeps full_turn ownership and racing idle ack cannot settle a newer turn', () => {
  const store = new SessionTimelineStore();
  store.markEmptySession(SESSION_ID);

  // Subscribe sent before the user hits send.
  const cursor = store.getSubscriptionCursor(SESSION_ID);
  assert.equal(cursor.lastSeq, 0);

  // Advance clock slightly so the new turn clearly starts after subscribe was sent.
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 50);
  try {
    store.beginOptimisticTurn(SESSION_ID, msg(1, { id: 'local_first', role: 'user', content: 'hello' }));
    assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.ownership, 'full_turn');

    // Initial subscribe ack arrives establishing streamEpoch — must neither
    // downgrade `full_turn` nor flip the newer turn to `settling`.
    store.applyServerEvent({
      kind: 'chat_subscribed',
      sessionId: SESSION_ID,
      isProcessing: false,
      lastSeq: 0,
      streamEpoch: 'ep-initial',
      replayFromSeq: 1,
      stale: false,
      pendingPermissions: [],
      timestamp: new Date(BASE_TIME).toISOString(),
    } as never);

    assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.ownership, 'full_turn');
    assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.phase, 'running');
  } finally {
    nowSpy.mockRestore();
  }
});

test('P1-2: fetchFromServer exposes pending settle retry when switching back to a lagging background session', async () => {
  const prev = msg(1, { id: 'srv_prev', role: 'assistant', content: 'prev' });
  const persistedUser = msg(2, { id: 'srv_u1', role: 'user', content: 'background turn' });
  const persistedReply = msg(3, { id: 'srv_a1', role: 'assistant', content: 'finished in background' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: pageOf([prev]) },
      // Switch back via fetchFromServer: reply not flushed to disk yet.
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser]) },
      // Follow-up retry refresh lands the reply.
      { params: TAIL_PAGE, page: pageOf([prev, persistedUser, persistedReply]) },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(2, { id: 'local_bg', role: 'user', content: 'background turn' }));
  emit(store, { kind: 'text', sessionId: SESSION_ID, id: 'srv_a1', role: 'assistant', content: 'finished in background' });
  emit(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  assert.deepEqual(store.getPendingSettleRetry(SESSION_ID), { needsRetry: true, attempts: 1 });

  const retryResult = await store.refreshLatestFromServer(SESSION_ID);
  assert.equal(retryResult.needsSettleRetry, false);
  assert.deepEqual(store.getPendingSettleRetry(SESSION_ID), { needsRetry: false, attempts: 0 });
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null);
});

test('P1-3: a >1-page turn whose opening user prompt scrolled off the newest page still settles cleanly', async () => {
  const prev = msg(1, { id: 'srv_prev', provider: 'antigravity', role: 'assistant', content: 'earlier' });
  // Newest page after a 150-step turn contains only later tool calls and the final reply (no user row in page).
  const lateTool = msg(200, {
    id: 'srv_tool_200',
    provider: 'antigravity',
    kind: 'tool_use',
    role: undefined,
    toolId: 'tool_200',
    toolName: 'run_command',
    toolInput: { CommandLine: 'npm test' },
    toolResult: { content: 'ok', isError: false },
  });
  const finalReply = msg(201, {
    id: 'srv_final_201',
    provider: 'antigravity',
    role: 'assistant',
    content: 'All 150 steps completed successfully.',
  });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: { messages: [prev], total: 10, hasMore: true } },
      { params: TAIL_PAGE, page: { messages: [lateTool, finalReply], total: 160, hasMore: true } },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  store.beginOptimisticTurn(SESSION_ID, msg(11, { id: 'local_huge', provider: 'antigravity', role: 'user', content: 'huge refactor' }));
  emitAntigravity(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'All 150 steps completed successfully.' });
  emitAntigravity(store, { kind: 'complete', sessionId: SESSION_ID, success: true });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay, null, 'must not wedge when opening prompt scrolled off the newest page');
  assert.deepEqual(store.getMessages(SESSION_ID).map((row) => row.id), ['srv_tool_200', 'srv_final_201']);
});

test('a refreshed tab whose replay beats its history fetch does not redraw a turn longer than one page', async () => {
  // The running turn's persisted rows fill the newest page, so the row the
  // turn started after is on an older page. Live tool ids differ from the
  // persisted ones (Antigravity ACP), so nothing dedupes them in `tail_append`.
  const persistedTool = msg(10, {
    id: 'srv_tool_10', provider: 'antigravity', kind: 'tool_use', role: undefined, content: undefined,
    toolId: 'step_10', toolName: 'run_command', toolInput: { CommandLine: 'ls' },
  });
  const persistedReply = msg(12, { id: 'srv_reply_12', provider: 'antigravity', role: 'assistant', content: 'first report of the turn' });

  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: { messages: [persistedTool, persistedReply], total: 40, hasMore: true } },
    ]),
  });

  const frame = (seq: number, body: Record<string, unknown>) => store.applyServerEvent({
    sessionId: SESSION_ID, provider: 'antigravity', seq, streamEpoch: 'epoch-1', ...body,
  } as never);
  store.applyServerEvent({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: true,
    lastSeq: 4,
    streamEpoch: 'epoch-1',
    replayFromSeq: 1,
    replayAfterSeq: 0,
    activeRunId: 'run-1',
    activeRunBaseRowId: 'srv_before_turn',
    replayCompleteForCurrentRun: true,
    stale: false,
    pendingPermissions: [],
    timestamp: new Date(BASE_TIME).toISOString(),
  } as never);
  frame(1, { kind: 'tool_use', id: 'live_tool', toolId: 'acp_call_1', toolName: 'run_command', toolInput: { CommandLine: 'ls' } });
  frame(2, { kind: 'tool_result', id: 'live_tool_result', toolId: 'acp_call_1', content: 'ok' });
  frame(3, { kind: 'stream_delta', id: 'vol_1', content: 'first report of the turn' });
  frame(4, { kind: 'stream_end', id: 'vol_2' });

  // History lands only now, after the whole replay.
  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);

  const rows = store.getMessages(SESSION_ID);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['tool_use', 'tool_result', 'text'],
    'the turn must be drawn once, from the replay, ending on its reply',
  );
  assert.equal(rows.filter((row) => row.kind === 'tool_use').length, 1, 'the persisted copy of the call must stay hidden behind the overlay');
});

test('a long turn keeps its own rows when subagent steps and task events overflow the live overlay', async () => {
  // A turn running workflows streams far more nested rows (agent steps, task
  // progress) than rows of its own. Shedding by age alone pushed the prompt
  // and every early call out of the overlay, the only source that draws a
  // running `full_turn` turn, and the persisted page could not bring them back.
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      {
        params: TAIL_PAGE,
        page: { messages: [msg(900, { id: 'srv_mid_turn', role: 'assistant', content: 'persisted mid-turn' })], total: 400, hasMore: true },
      },
    ]),
  });
  const streamedIds: string[] = [];
  const frame = (body: Record<string, unknown>) => {
    streamedIds.push(String(body.id));
    emit(store, { sessionId: SESSION_ID, ...body });
  };

  store.markEmptySession(SESSION_ID);
  store.beginOptimisticTurn(SESSION_ID, msg(1, { id: 'local_prompt', role: 'user', content: 'run the long job' }));
  frame({ kind: 'tool_use', id: 'probe_use', toolId: 'toolu_probe', toolName: 'Bash', toolInput: { command: 'ls' } });
  frame({ kind: 'tool_result', id: 'probe_result', toolId: 'toolu_probe', content: 'README.md' });
  frame({ kind: 'tool_use', id: 'bg_use', toolId: 'toolu_bg', toolName: 'Bash', toolInput: { command: 'npm test', run_in_background: true } });
  frame({ kind: 'task_status', id: 'bg_started', taskId: 'task_bg', toolUseId: 'toolu_bg', event: 'started', taskType: 'local_bash' });
  frame({ kind: 'tool_use', id: 'wf_use', toolId: 'toolu_wf', toolName: 'Workflow', toolInput: { script: '' } });
  frame({ kind: 'task_status', id: 'wf_started', taskId: 'task_wf', toolUseId: 'toolu_wf', event: 'started', workflowName: 'review' });
  for (let step = 0; step < 1000; step += 1) {
    frame({ kind: 'task_status', id: `wf_progress_${step}`, taskId: 'task_wf', toolUseId: 'toolu_wf', event: 'progress', summary: `step ${step}` });
    frame({ kind: 'tool_use', id: `agent_use_${step}`, toolId: `toolu_agent_${step}`, toolName: 'Read', toolInput: {}, parentToolUseId: 'toolu_wf' });
    frame({ kind: 'tool_result', id: `agent_result_${step}`, toolId: `toolu_agent_${step}`, content: 'x', parentToolUseId: 'toolu_wf' });
  }
  frame({ kind: 'text', id: 'late_text', role: 'assistant', content: 'done' });
  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);

  const ids = store.getMessages(SESSION_ID).map((row) => row.id);
  const turnRows = ['local_prompt', 'probe_use', 'probe_result', 'bg_use', 'wf_use', 'late_text'];
  assert.deepEqual(ids.filter((id) => turnRows.includes(id)), turnRows, 'every row of the turn itself must stay, in order');
  assert.ok(!ids.includes('srv_mid_turn'), 'the persisted copy stays hidden behind the overlay');
  assert.ok(ids.length < 1000, `nested rows must stay bounded, got ${ids.length}`);
  assert.ok(!ids.includes('agent_use_0') && ids.includes('agent_use_999'), 'agent steps are shed oldest first');
  assert.ok(!ids.includes('wf_progress_0') && ids.includes('wf_progress_999'), 'a superseded progress event is shed');
  for (const id of ['bg_started', 'wf_started']) {
    assert.ok(ids.includes(id), `${id} is its task's only event of its kind, which its card reads`);
  }
  for (const id of streamedIds.slice(-500)) {
    assert.ok(ids.includes(id), `${id} is among the newest 500 streamed rows and must survive`);
  }
  assert.ok(ids.includes('agent_result_833'), 'row 500 from the end of the streamed turn must stay; only 499 follow it');
});

test('replayed local_exec prompt with activeRunBaseRowId null stays at the start across paginated history (replay first)', async () => {
  const persistedTool = msg(106, {
    id: 'srv_tool_106',
    provider: 'zcode',
    kind: 'tool_use',
    toolId: 'call_106',
    toolName: 'Bash',
    toolInput: { command: 'node --test' },
  });
  let resolvePage!: (page: SessionHistoryPage) => void;
  const pagePromise = new Promise<SessionHistoryPage>((resolve) => { resolvePage = resolve; });
  const store = new SessionTimelineStore({
    fetchPage: async () => pagePromise,
  });

  // Matches the real app: fetch starts first (`status: 'loading'`), then ack + replay arrive.
  const fetchPromise = store.fetchFromServer(SESSION_ID, TAIL_PAGE);

  const frame = (seq: number, body: Record<string, unknown>) => store.applyServerEvent({
    sessionId: SESSION_ID,
    provider: 'zcode',
    seq,
    streamEpoch: 'epoch-1',
    ...body,
  } as never);

  store.applyServerEvent({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: true,
    lastSeq: 2,
    streamEpoch: 'epoch-1',
    replayFromSeq: 1,
    replayAfterSeq: 0,
    activeRunId: 'run-exec-1',
    activeRunBaseRowId: null,
    replayCompleteForCurrentRun: true,
    stale: false,
    pendingPermissions: [],
    timestamp: new Date(BASE_TIME).toISOString(),
  } as never);
  frame(1, {
    id: 'local_exec_run-exec-1',
    kind: 'text',
    role: 'user',
    content: 'initial task prompt',
    timestamp: new Date(BASE_TIME).toISOString(),
  });
  frame(2, {
    id: 'call_106',
    kind: 'tool_use',
    toolId: 'call_106',
    toolName: 'Bash',
    toolInput: { command: 'node --test' },
    timestamp: new Date(BASE_TIME + 1000).toISOString(),
  });

  resolvePage({ messages: [persistedTool], total: 107, hasMore: true });
  await fetchPromise;

  const rows = store.getMessages(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.ownership, 'full_turn');
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.baseServerRowId, null);
  assert.deepEqual(rows.map((row) => row.id), ['local_exec_run-exec-1', 'call_106']);
});

test('replayed local_exec prompt with activeRunBaseRowId null stays at the start across paginated history (fetch first)', async () => {
  const persistedTool = msg(106, {
    id: 'srv_tool_106',
    provider: 'zcode',
    kind: 'tool_use',
    toolId: 'call_106',
    toolName: 'Bash',
    toolInput: { command: 'node --test' },
  });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: { messages: [persistedTool], total: 107, hasMore: true } },
    ]),
  });

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);

  store.applyServerEvent({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: true,
    lastSeq: 2,
    streamEpoch: 'epoch-1',
    replayFromSeq: 1,
    replayAfterSeq: 0,
    activeRunId: 'run-exec-2',
    activeRunBaseRowId: null,
    replayCompleteForCurrentRun: true,
    stale: false,
    pendingPermissions: [],
    timestamp: new Date(BASE_TIME).toISOString(),
  } as never);
  store.applyServerEvent({
    id: 'local_exec_run-exec-2',
    sessionId: SESSION_ID,
    provider: 'zcode',
    kind: 'text',
    role: 'user',
    content: 'initial task prompt',
    seq: 1,
    streamEpoch: 'epoch-1',
    timestamp: new Date(BASE_TIME).toISOString(),
  } as never);
  store.applyServerEvent({
    id: 'call_106',
    sessionId: SESSION_ID,
    provider: 'zcode',
    kind: 'tool_use',
    toolId: 'call_106',
    toolName: 'Bash',
    toolInput: { command: 'node --test' },
    seq: 2,
    streamEpoch: 'epoch-1',
    timestamp: new Date(BASE_TIME + 1000).toISOString(),
  } as never);

  const rows = store.getMessages(SESSION_ID);
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.ownership, 'full_turn');
  assert.equal(store.getSessionSlot(SESSION_ID)?.liveOverlay?.baseServerRowId, null);
  assert.deepEqual(rows.map((row) => row.id), ['local_exec_run-exec-2', 'call_106']);
});

test('stale reconnect downgraded to tail_append does not splice an empty-session opening prompt after a paged tail', async () => {
  const persistedTool = msg(106, {
    id: 'srv_tool_106',
    provider: 'zcode',
    kind: 'tool_use',
    toolId: 'call_106',
    toolName: 'Bash',
    toolInput: { command: 'node --test' },
  });
  const laterText = msg(108, {
    id: 'live_after_106',
    provider: 'zcode',
    role: 'assistant',
    content: 'next step',
  });
  const store = new SessionTimelineStore({
    fetchPage: scriptedFetcher([
      { params: TAIL_PAGE, page: { messages: [persistedTool], total: 107, hasMore: true } },
    ]),
  });

  store.markEmptySession(SESSION_ID);
  store.beginOptimisticTurn(SESSION_ID, msg(1, {
    id: 'local_exec_run-exec-3',
    provider: 'zcode',
    role: 'user',
    content: 'initial task prompt',
  }));
  store.appendRealtime(SESSION_ID, msg(2, {
    id: 'call_106',
    provider: 'zcode',
    kind: 'tool_use',
    toolId: 'call_106',
    toolName: 'Bash',
    toolInput: { command: 'node --test' },
  }));
  // Stale reconnect downgrades the overlay to `tail_append`.
  store.applyServerEvent({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: true,
    lastSeq: 10,
    streamEpoch: 'epoch-2',
    replayFromSeq: 5,
    stale: true,
    pendingPermissions: [],
    timestamp: new Date(BASE_TIME + 2000).toISOString(),
  } as never);
  store.appendRealtime(SESSION_ID, laterText);

  await store.fetchFromServer(SESSION_ID, TAIL_PAGE);

  const rows = store.getMessages(SESSION_ID);
  assert.equal(rows.some((row) => row.id === 'local_exec_run-exec-3'), false);
  assert.deepEqual(rows.map((row) => row.id), ['srv_tool_106', 'live_after_106']);
});

test('replacesStreamedText swaps buffered and shown stream_delta rows for the finished assistant text', async () => {
  const store = new SessionTimelineStore();
  store.setActiveSession(SESSION_ID);

  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Let me check ' });
  await tickThrottle();
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => `${row.kind}:${row.content}`),
    ['stream_delta:Let me check '],
  );

  emit(store, {
    kind: 'text',
    id: 'srv-1',
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'Let me check the file.',
    replacesStreamedText: true,
  });
  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Not flushed yet' });
  emit(store, {
    kind: 'text',
    id: 'srv-2',
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'Final text.',
    replacesStreamedText: true,
  });
  await tickThrottle();

  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => `${row.kind}:${row.content}`),
    ['text:Let me check the file.', 'text:Final text.'],
  );
});

test('startsStreamedText discards prior partial text when a message starts over', async () => {
  const store = new SessionTimelineStore();
  store.setActiveSession(SESSION_ID);

  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'The answer i' });
  await tickThrottle();
  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'It is ', startsStreamedText: true });
  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'four.' });
  await tickThrottle();

  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => `${row.kind}:${row.content}`),
    ['stream_delta:It is four.'],
  );
});

test('tail_append retires a partial open stream_delta whose persisted reply starts with it', async () => {
  const store = new SessionTimelineStore({
    fetchPage: async () => ({
      messages: [
        msg(1, { id: 'u1', role: 'user', content: 'Look at it' }),
        msg(2, { id: 'a1', role: 'assistant', content: 'Let me check the file.' }),
      ],
      total: 2,
      hasMore: false,
    }),
  });
  store.setActiveSession(SESSION_ID);

  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Let me check ', startsStreamedText: true });
  await tickThrottle();
  assert.ok(store.getMessages(SESSION_ID).some((row) => row.kind === 'stream_delta'));

  await store.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => `${row.kind}:${row.content}`),
    ['text:Look at it', 'text:Let me check the file.'],
  );
});

test('tail_append does not retire a post-tool startsStreamedText stream matching a pre-tool prefix', async () => {
  let serverMessages = [
    msg(1, { id: 'u1', role: 'user', content: 'Check both files' }),
    msg(2, { id: 'a1', role: 'assistant', content: 'Let me check the first file.' }),
    msg(3, { id: 't1', kind: 'tool_use', role: 'assistant', toolId: 'tool-1', toolName: 'Read', content: '' }),
    msg(4, { id: 'tr1', kind: 'tool_result', role: 'assistant', toolId: 'tool-1', content: 'file-1 contents' }),
  ];

  const store = new SessionTimelineStore({
    fetchPage: async () => ({
      messages: serverMessages,
      total: serverMessages.length,
      hasMore: false,
    }),
  });
  store.setActiveSession(SESSION_ID);

  // Step 2 begins streaming with the same opening prefix as pre-tool step 1.
  emit(store, { kind: 'stream_delta', sessionId: SESSION_ID, content: 'Let me check ', startsStreamedText: true });
  await tickThrottle();

  await store.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => `${row.kind}:${row.content}`),
    [
      'text:Check both files',
      'text:Let me check the first file.',
      'tool_use:',
      'tool_result:file-1 contents',
      'stream_delta:Let me check ',
    ],
  );

  // Once step 2's assistant reply persists after the tool result, the open stream retires.
  serverMessages = [
    ...serverMessages,
    msg(5, { id: 'a2', role: 'assistant', content: 'Let me check the second file.' }),
  ];
  await store.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  assert.deepEqual(
    store.getMessages(SESSION_ID).map((row) => `${row.kind}:${row.content}`),
    [
      'text:Check both files',
      'text:Let me check the first file.',
      'tool_use:',
      'tool_result:file-1 contents',
      'text:Let me check the second file.',
    ],
  );
});
