/**
 * Characterization tests for the session timeline's order-sensitive sequences.
 *
 * The timeline's correctness rests on cross-file call-order contracts (prune
 * before the content-level bail-out, the flush gate before any content frame
 * enters the store, offset-drift realignment before an older-page retry, the
 * streaming row's anchored timestamp). These tests drive the REAL store and
 * the REAL realtime handler together — with only the HTTP transport and the
 * websocket transport stubbed — so the sequences are pinned end-to-end before
 * the timeline store extraction reshuffles where the code lives. Every fix
 * here that looks pedantic guards a coupling point a past bug lived on.
 */

import assert from 'node:assert/strict';

import { afterEach, test, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import type { ServerEvent } from '@/shared/context/WebSocketContext';
import type { NormalizedMessage, PendingPermissionRequest } from '@/shared/types';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { useSessionProtection } from '@/shared/hooks/useSessionProtection';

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

type HistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
};

/**
 * Stubs the history endpoint with a scripted call sequence. Each scripted
 * entry also pins the exact `limit`/`offset` the timeline must request, so a
 * regression in offset bookkeeping (drift realignment, retry offsets) fails
 * loudly instead of silently fetching the wrong window.
 */
function stubHistoryFetch(script: Array<{ params: { limit: string; offset: string }; page: HistoryPage }>): void {
  const remaining = [...script];
  const fetchMock = vi.fn((url: string) => {
    assert.ok(remaining.length > 0, `unexpected history request: ${url}`);
    const expected = remaining.shift()!;
    const params = new URL(url, 'http://localhost').searchParams;
    assert.equal(params.get('limit'), expected.params.limit, `call ${script.length - remaining.length}: limit`);
    assert.equal(params.get('offset'), expected.params.offset, `call ${script.length - remaining.length}: offset`);
    const body = JSON.stringify({ success: true, data: expected.page });
    return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  });
  vi.stubGlobal('fetch', fetchMock);
}

type TimelineHarness = {
  sessionStore: ReturnType<typeof useSessionStore>;
  requestLatestMessages: ReturnType<typeof vi.fn>;
  onSessionIdle: ReturnType<typeof vi.fn>;
  onSessionProcessing: ReturnType<typeof vi.fn>;
  emit: (frame: ServerEvent) => void;
  cleanup: () => void;
  getPendingRequests: () => PendingPermissionRequest[];
};

function mountTimeline(activeSessionId: string | null = SESSION_ID): TimelineHarness {
  const listeners = new Set<(event: ServerEvent) => void>();
  const subscribe = (listener: (event: ServerEvent) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const storeRoot = renderHook(() => useSessionStore());
  const sessionStore = storeRoot.result.current;
  sessionStore.setActiveSession(activeSessionId);

  const statusCheckSentAtRef = { current: new Map<string, number>() };
  const requestLatestMessages = vi.fn();
  const onSessionIdle = vi.fn();
  const onSessionProcessing = vi.fn();

  let pendingRequests: PendingPermissionRequest[] = [];
  let handlersRoot: any;
  const setPendingPermissionRequests = vi.fn((update: React.SetStateAction<PendingPermissionRequest[]>) => {
    pendingRequests = typeof update === 'function' ? update(pendingRequests) : update;
    handlersRoot?.rerender?.({ pendingRequests });
  });

  handlersRoot = renderHook(
    ({ pendingRequests: pr }: { pendingRequests: PendingPermissionRequest[] }) =>
      useChatRealtimeHandlers({
      sendMessage: () => {},
        isActive: true,
        subscribe,
        provider: 'claude',
        selectedSession: null,
        currentSessionId: activeSessionId,
        setTokenBudget: vi.fn(),
        pendingPermissionRequests: pr,
        setPendingPermissionRequests,
        statusCheckSentAtRef,
        onSessionProcessing,
        onSessionIdle,
        onWebSocketReconnect: vi.fn(),
        requestLatestMessages,
        sessionStore,
      }),
    { initialProps: { pendingRequests } },
  );

  const emit = (frame: ServerEvent) => {
    act(() => {
      for (const listener of listeners) {
        listener(frame);
      }
    });
  };

  const cleanup = () => {
    sessionStore.resetStreamingState();
    handlersRoot.unmount();
    storeRoot.unmount();
  };

  return {
    sessionStore,
    requestLatestMessages,
    onSessionIdle,
    onSessionProcessing,
    emit,
    cleanup,
    getPendingRequests: () => pendingRequests,
  };
}

/** Lets the 100ms stream throttle fire exactly once and apply the row. */
const tickThrottle = () => new Promise((resolve) => setTimeout(resolve, 130));

test('off-screen background work retains processing until its reply ends', () => {
  const timeline = mountTimeline();
  const sessionId = 'off-screen';
  timeline.emit(msg(1, { kind: 'status', sessionId, text: 'background_tasks', backgroundTasks: [], backgroundWorkPending: true }) as ServerEvent);
  timeline.emit(msg(2, { kind: 'complete', sessionId, success: true }) as ServerEvent);
  assert.equal(timeline.onSessionIdle.mock.calls.length, 0, 'primary complete must not trigger off-screen auto-send');
  assert.equal(timeline.onSessionProcessing.mock.calls.at(-1)?.[0], sessionId);
  timeline.emit(msg(3, { kind: 'status', sessionId, text: 'background_tasks', backgroundTasks: [], backgroundWorkPending: false }) as ServerEvent);
  assert.equal(timeline.onSessionIdle.mock.calls.length, 1);
  assert.equal(timeline.onSessionIdle.mock.calls[0][1]?.backgroundOnly, true, 'background idle must not clear a newer primary turn');
  timeline.cleanup();
});

test('real processing state clears a background reply but retains a new turn within the same millisecond', () => {
  const time = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
  const listeners = new Set<(event: ServerEvent) => void>();
  const subscribe = (listener: (event: ServerEvent) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const { result, unmount } = renderHook(() => {
    const sessionStore = useSessionStore();
    const protection = useSessionProtection();
    useChatRealtimeHandlers({
      sendMessage: () => {},
      isActive: true, subscribe, provider: 'claude', selectedSession: null,
      currentSessionId: SESSION_ID, setTokenBudget: vi.fn(), pendingPermissionRequests: [],
      setPendingPermissionRequests: vi.fn(), statusCheckSentAtRef: { current: new Map() },
      onSessionProcessing: protection.markSessionProcessing, onSessionIdle: protection.markSessionIdle,
      requestLatestMessages: vi.fn(), sessionStore,
    });
    return protection;
  });
  const emit = (pending: boolean) => act(() => {
    for (const listener of listeners) listener(msg(1, {
      kind: 'status', text: 'background_tasks', backgroundTasks: [], backgroundWorkPending: pending,
    }) as ServerEvent);
  });
  try {
    emit(true);
    emit(false);
    assert.equal(result.current.processingSessions.has(SESSION_ID), false, 'same-millisecond background completion must clear its own state');
    emit(true);
    act(() => result.current.markSessionProcessing(SESSION_ID));
    emit(false);
    assert.equal(result.current.processingSessions.has(SESSION_ID), true, 'a new primary turn must survive old background cleanup');
    act(() => result.current.markSessionIdle(SESSION_ID));
    for (const terminal of [{ success: false, aborted: true }, { success: false }]) {
      emit(true);
      act(() => {
        for (const listener of listeners) listener(msg(2, { kind: 'complete', ...terminal }) as ServerEvent);
      });
      emit(false);
      assert.equal(result.current.processingSessions.has(SESSION_ID), false, 'abort or failure must clear the background activity');
    }

  } finally {
    unmount();
    time.mockRestore();
  }
});

// ─── prune before the content-level bail-out ─────────────────────────────────

test('a content frame finalizes the buffered text segment before entering the store', async () => {
  const timeline = mountTimeline();

  // First segment streams, then the model switches to a tool call.
  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'Hello ' } as unknown as ServerEvent);
  await tickThrottle();
  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'there' } as unknown as ServerEvent);

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-1',
    sessionId: SESSION_ID,
    toolId: 'tool-1',
    toolName: 'Bash',
    input: {},
    timestamp: new Date(BASE_TIME + 50_000).toISOString(),
  } as unknown as ServerEvent);

  const rowsAfterTool = timeline.sessionStore.getMessages(SESSION_ID);
  const textRow = rowsAfterTool.find((row) => row.kind === 'text' && row.content === 'Hello there');
  const toolRow = rowsAfterTool.find((row) => row.kind === 'tool_use');
  assert.ok(textRow, 'the buffered text must finalize as its own row when a content frame arrives');
  assert.match(textRow!.id, /^__streamed_/, 'streamed text with no engine row yet is held under a placeholder id');
  assert.ok(toolRow, 'the tool frame must enter the store');
  assert.ok(
    rowsAfterTool.indexOf(textRow!) < rowsAfterTool.indexOf(toolRow!),
    'the finalized text must sort ahead of the tool call that followed it',
  );

  // A later segment must open a NEW streaming row instead of joining the
  // finalized one (the zcode engine emits no text-boundary events).
  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'World' } as unknown as ServerEvent);
  await tickThrottle();

  const rowsAfterSecondSegment = timeline.sessionStore.getMessages(SESSION_ID);
  const streamingRow = rowsAfterSecondSegment.find((row) => row.id === `__streaming_${SESSION_ID}`);
  assert.ok(streamingRow, 'the second segment must stream into its own row');
  assert.equal(streamingRow!.content, 'World');
  assert.equal(
    rowsAfterSecondSegment.filter((row) => row.content === 'Hello there').length,
    1,
    'the finalized first segment must stay untouched',
  );

  timeline.cleanup();
});

test('a subagent step arriving mid-reply leaves the reply as one row', async () => {
  const timeline = mountTimeline();
  const replyId = 'msg_parent_text_0';
  const delta = (content: string) =>
    timeline.emit({ kind: 'stream_delta', id: replyId, sessionId: SESSION_ID, provider: 'opencode', content } as unknown as ServerEvent);
  const childStep = (frame: Record<string, unknown>) =>
    timeline.emit({ sessionId: SESSION_ID, provider: 'opencode', parentToolUseId: 'agent-call-1', ...frame } as unknown as ServerEvent);

  // The frame order a running subagent produced while the parent replied:
  // its tool calls, results and thinking land between the reply's deltas.
  delta('Code ');
  childStep({ kind: 'tool_use', id: 'child-call', toolId: 'child-call', toolName: 'Bash', toolInput: {} });
  delta('and docs ');
  await tickThrottle();
  childStep({ kind: 'tool_result', id: 'child-call_result', toolId: 'child-call', content: 'ok' });
  delta('are done');
  childStep({ kind: 'thinking', id: 'child-reasoning', content: 'checking' });
  delta('.');
  timeline.emit({ kind: 'text', id: replyId, sessionId: SESSION_ID, provider: 'opencode', role: 'assistant', content: 'Code and docs are done.' } as unknown as ServerEvent);
  timeline.emit({ kind: 'stream_end', id: `${replyId}_end`, sessionId: SESSION_ID, provider: 'opencode' } as unknown as ServerEvent);

  const replyRows = timeline.sessionStore.getMessages(SESSION_ID)
    .filter((row) => row.kind === 'text' && row.role === 'assistant' && !row.parentToolUseId);
  assert.deepEqual(
    replyRows.map((row) => ({ id: row.id, content: row.content })),
    [{ id: replyId, content: 'Code and docs are done.' }],
    'the reply must be one engine-named row, not fragments beside it',
  );
  assert.deepEqual(
    timeline.sessionStore.getMessages(SESSION_ID).filter((row) => row.parentToolUseId).map((row) => row.id),
    ['child-call', 'child-call_result', 'child-reasoning'],
    'the subagent steps stay in the timeline for their card',
  );

  timeline.cleanup();
});

test('a subagent text row does not take the place of the parent reply streamed before it', () => {
  const timeline = mountTimeline();
  const replyId = 'msg_parent_text_0';

  timeline.emit({ kind: 'stream_delta', id: replyId, sessionId: SESSION_ID, provider: 'opencode', content: 'Parent reply' } as unknown as ServerEvent);
  // The parent's own tool call ends the segment, leaving it under a placeholder.
  timeline.emit({ kind: 'tool_use', id: 'parent-call', sessionId: SESSION_ID, provider: 'opencode', toolId: 'parent-call', toolName: 'Agent', toolInput: {} } as unknown as ServerEvent);
  timeline.emit({ kind: 'text', id: 'child-text', sessionId: SESSION_ID, provider: 'opencode', role: 'assistant', parentToolUseId: 'parent-call', content: 'Child finding' } as unknown as ServerEvent);
  timeline.emit({ kind: 'text', id: replyId, sessionId: SESSION_ID, provider: 'opencode', role: 'assistant', content: 'Parent reply' } as unknown as ServerEvent);

  const textRows = timeline.sessionStore.getMessages(SESSION_ID)
    .filter((row) => row.kind === 'text')
    .map((row) => ({ id: row.id, content: row.content, parentToolUseId: row.parentToolUseId }));
  assert.deepEqual(textRows, [
    { id: replyId, content: 'Parent reply', parentToolUseId: undefined },
    { id: 'child-text', content: 'Child finding', parentToolUseId: 'parent-call' },
  ]);

  timeline.cleanup();
});

// ─── streaming row: anchored timestamp, in-place finalize ────────────────────

test('every sequenced frame advances the per-session resume seq, sessionless frames count toward the viewed session', () => {
  const timeline = mountTimeline();

  timeline.emit({ kind: 'status', sessionId: SESSION_ID, text: 'working', seq: 3 } as unknown as ServerEvent);
  timeline.emit({ kind: 'status', sessionId: SESSION_ID, text: 'working', seq: 7 } as unknown as ServerEvent);
  timeline.emit({ kind: 'status', sessionId: SESSION_ID, text: 'working', seq: 5 } as unknown as ServerEvent);
  assert.equal(timeline.sessionStore.getResumeSeq(SESSION_ID), 7, 'the resume seq must be the max observed');

  // A frame without its own sessionId attributes to the viewed session.
  timeline.emit({ kind: 'status', text: 'working', seq: 9 } as unknown as ServerEvent);
  assert.equal(timeline.sessionStore.getResumeSeq(SESSION_ID), 9);

  // Unsequenced frames never touch it.
  timeline.emit({ kind: 'status', sessionId: SESSION_ID, text: 'working' } as unknown as ServerEvent);
  assert.equal(timeline.sessionStore.getResumeSeq(SESSION_ID), 9);

  timeline.cleanup();
});

// ─── complete: flush first, tail refresh only for the viewed session ─────────

test('complete flushes the stream and requests the persisted tail only for the viewed session', async () => {
  stubHistoryFetch([
    { params: { limit: '20', offset: '0' }, page: { messages: [msg(1)], total: 1, hasMore: false } },
  ]);
  const timeline = mountTimeline();

  await act(async () => {
    await timeline.sessionStore.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'partial' } as unknown as ServerEvent);
  await tickThrottle();
  timeline.emit({ kind: 'complete', sessionId: SESSION_ID, success: true } as unknown as ServerEvent);

  // complete must flush the buffered text into a finalized row before the
  // run's idle handling, and trigger the persisted-tail sync for the viewed
  // session.
  assert.ok(
    timeline.sessionStore.getMessages(SESSION_ID).some((row) => row.kind === 'text' && row.content === 'partial'),
    'complete must finalize the buffered stream text',
  );
  // Buffer drained, proven behaviorally: a later segment starts fresh.
  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'Next' } as unknown as ServerEvent);
  await tickThrottle();
  const nextSegment = timeline.sessionStore.getMessages(SESSION_ID).find((row) => row.id === `__streaming_${SESSION_ID}`);
  assert.ok(nextSegment);
  assert.equal(nextSegment!.content, 'Next');
  assert.equal(timeline.requestLatestMessages.mock.calls.length, 1);
  assert.deepEqual(timeline.requestLatestMessages.mock.calls[0], [SESSION_ID, true]);

  // A background session completing must not trigger a tail refresh.
  timeline.emit({ kind: 'complete', sessionId: 'sess-background', success: true } as unknown as ServerEvent);
  assert.equal(timeline.requestLatestMessages.mock.calls.length, 1);
  assert.equal(timeline.onSessionIdle.mock.calls.filter(([sid]) => sid === 'sess-background').length, 1,
    'the background session still reports idle');

  timeline.cleanup();
});

// ─── suspension return: a pruned streaming row must not revive ───────────────

test('a paged-away user turn still dedupes the reply against its persisted copy', async () => {
  // The production shape of the "two identical replies after leaving the PWA
  // mid-stream" bug: a long agent turn pushed the current user row past the
  // 20-row tail page, so the return refresh lands a server view whose only
  // user rows belong to OLDER turns, while the raw local user echo survives
  // (the server row it could reconcile with was never fetched).
  //
  // The replay the server sends on reconnect is every frame the run emitted,
  // which includes each segment's `stream_end` and the engine's own row for
  // it. Those rows carry the ids the transcript also carries, so recognising
  // them is a lookup — the reply is not matched by comparing its text to the
  // persisted copy, which is what used to fail here.
  const now = Date.now();
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
  const transcriptPage = {
    messages: [
      msg(1, { content: 'earlier question', timestamp: at(60) }),
      msg(2, { content: 'older answer', timestamp: at(59) }),
      msg(4, { content: 'Segment one.', timestamp: at(30) }),
      msg(6, { content: 'Segment two.', timestamp: at(20) }),
    ],
    total: 4,
    hasMore: false,
  };
  stubHistoryFetch([
    { params: { limit: '20', offset: '0' }, page: transcriptPage },
    { params: { limit: '20', offset: '0' }, page: transcriptPage },
  ]);
  const timeline = mountTimeline();

  // The question's local echo (its server row is beyond the tail page) and the
  // first segment streaming in.
  timeline.emit({
    kind: 'text',
    id: 'local_question',
    sessionId: SESSION_ID,
    role: 'user',
    content: 'analyze codegraph',
    timestamp: at(45),
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'Segment one.' } as unknown as ServerEvent);
  await tickThrottle();
  assert.ok(
    timeline.sessionStore.getMessages(SESSION_ID).some((row) => row.id === `__streaming_${SESSION_ID}`),
    'precondition: the segment is on screen as the streaming row',
  );

  // The user leaves; on return the reconnect refresh lands the tail page
  // without the current turn's user row.
  await act(async () => {
    await timeline.sessionStore.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

  // The replay: the first segment closes and the engine names its row, then
  // the second segment arrives the same way.
  timeline.emit({ kind: 'stream_end', sessionId: SESSION_ID } as unknown as ServerEvent);
  timeline.emit({
    kind: 'text',
    id: 'm4',
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'Segment one.',
    timestamp: at(30),
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'stream_delta', sessionId: SESSION_ID, content: 'Segment two.' } as unknown as ServerEvent);
  await tickThrottle();
  timeline.emit({ kind: 'stream_end', sessionId: SESSION_ID } as unknown as ServerEvent);
  timeline.emit({
    kind: 'text',
    id: 'm6',
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'Segment two.',
    timestamp: at(20),
  } as unknown as ServerEvent);

  const renderedTexts = () => timeline.sessionStore.getMessages(SESSION_ID)
    .filter((row) => row.kind === 'text' && row.role === 'assistant')
    .map((row) => row.content ?? '');
  assert.equal(
    renderedTexts().filter((content) => content.includes('Segment one.')).length,
    1,
    `'Segment one.' must render once, got: ${JSON.stringify(renderedTexts())}`,
  );

  // The complete-driven tail refresh must converge to one row per segment.
  await act(async () => {
    await timeline.sessionStore.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });
  // One row per segment, and no concatenated third copy of the whole reply.
  assert.deepEqual(
    renderedTexts().filter((content) => content.includes('Segment')),
    ['Segment one.', 'Segment two.'],
  );

  timeline.cleanup();
});

// ─── complete: settle unmatched tool cards ───────────────────────────────────

test('complete settles a tool card whose result frame never arrived', () => {
  const timeline = mountTimeline();

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-lost',
    sessionId: SESSION_ID,
    toolId: 'tool-lost',
    toolName: 'Skill',
    input: { skill: 'frontend-module-standards' },
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'complete', sessionId: SESSION_ID, success: true } as unknown as ServerEvent);

  const rows = timeline.sessionStore.getMessages(SESSION_ID);
  const synthetic = rows.find((row) => row.id === '__finalized_tool-lost');
  assert.ok(synthetic, 'the unpaired card must get a synthetic result row');
  assert.equal(synthetic!.kind, 'tool_result');
  assert.equal(synthetic!.toolId, 'tool-lost');
  assert.equal(synthetic!.toolResult?.isError, false);

  // The card itself must now render as completed: the synthetic row attaches
  // to the tool_use row exactly like a real result would.
  const attached = normalizedToChatMessages(rows).find((row) => row.id === 'rt-tool-lost');
  assert.equal(attached!.toolResult?.isError, false, 'the card must no longer derive "running"');

  timeline.cleanup();
});

test('a genuine result frame arriving after the settle wins over the synthetic row', () => {
  const timeline = mountTimeline();

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-late',
    sessionId: SESSION_ID,
    toolId: 'tool-late',
    toolName: 'Bash',
    input: { command: 'ls' },
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'complete', sessionId: SESSION_ID, success: true } as unknown as ServerEvent);
  timeline.emit({
    kind: 'tool_result',
    id: 'rt-result-late',
    sessionId: SESSION_ID,
    toolId: 'tool-late',
    content: 'real output',
    toolResult: { content: 'real output', isError: false },
  } as unknown as ServerEvent);

  const rows = timeline.sessionStore.getMessages(SESSION_ID);
  const attached = normalizedToChatMessages(rows).find((row) => row.id === 'rt-tool-late');
  assert.equal(attached!.toolResult?.content, 'real output', 'the real result must win last-write-wins');

  timeline.cleanup();
});

test('complete is idempotent for cards that already have their result', () => {
  const timeline = mountTimeline();

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-paired',
    sessionId: SESSION_ID,
    toolId: 'tool-paired',
    toolName: 'Bash',
    input: { command: 'ls' },
  } as unknown as ServerEvent);
  timeline.emit({
    kind: 'tool_result',
    id: 'rt-result-paired',
    sessionId: SESSION_ID,
    toolId: 'tool-paired',
    content: 'out',
    toolResult: { content: 'out', isError: false },
  } as unknown as ServerEvent);

  const before = timeline.sessionStore.getMessages(SESSION_ID).length;
  timeline.emit({ kind: 'complete', sessionId: SESSION_ID, success: true } as unknown as ServerEvent);
  const after = timeline.sessionStore.getMessages(SESSION_ID).length;

  assert.equal(after, before, 'a paired card must not gain a synthetic row');

  timeline.cleanup();
});

test('an aborted complete still settles unmatched tool cards', () => {
  const timeline = mountTimeline();

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-aborted',
    sessionId: SESSION_ID,
    toolId: 'tool-aborted',
    toolName: 'Bash',
    input: { command: 'sleep 999' },
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'complete', sessionId: SESSION_ID, success: false, aborted: true } as unknown as ServerEvent);

  const synthetic = timeline.sessionStore.getMessages(SESSION_ID).find((row) => row.id === '__finalized_tool-aborted');
  assert.ok(synthetic, 'an aborted run must still settle its in-flight cards');
  assert.equal(timeline.requestLatestMessages.mock.calls.length, 1, 'an aborted run must still refresh persisted history for handoff');
  assert.deepEqual(timeline.requestLatestMessages.mock.calls[0], [SESSION_ID, true]);

  timeline.cleanup();
});

// ─── tool identity: live id ≠ persisted id ───────────────────────────────────

test('a refresh whose persisted card carries a different toolId replaces the shadow card', async () => {
  // zcode-style split: the live card holds the engine payload's toolCallId,
  // the persisted transcript keys the same call by its part id. Before the
  // identity matcher this refresh produced two Write cards, one of them
  // "running" forever.
  stubHistoryFetch([
    {
      params: { limit: '20', offset: '0' },
      page: {
        messages: [
          msg(1),
          msg(2, {
            kind: 'tool_use',
            role: 'assistant',
            toolId: 'msg_1_part_2',
            toolName: 'Write',
            toolInput: { file_path: '/a.ts', content: 'hello' },
          }),
          msg(3, {
            kind: 'tool_result',
            role: 'assistant',
            content: 'real output',
            toolId: 'msg_1_part_2',
            toolResult: { content: 'real output', isError: false },
          }),
        ],
        total: 3,
        hasMore: false,
      },
    },
  ]);
  const timeline = mountTimeline();

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-shadow',
    sessionId: SESSION_ID,
    toolId: 'live_zcode_1',
    toolName: 'Write',
    toolInput: { file_path: '/a.ts', content: 'hello' },
  } as unknown as ServerEvent);

  await act(async () => {
    await timeline.sessionStore.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

  const rows = timeline.sessionStore.getMessages(SESSION_ID);
  const toolCards = rows.filter((row) => row.kind === 'tool_use');
  // No optimistic user row sits above the live card, so it belongs to the
  // newest persisted turn — and that turn already carries this call under the
  // transcript's own id. One call, one card.
  assert.equal(toolCards.length, 1, 'the same logical call must render exactly one card');
  assert.equal(toolCards[0]?.toolId, 'msg_1_part_2', 'the persisted card is the survivor');
  assert.ok(!rows.some((row) => row.id === 'rt-tool-shadow'));
  assert.ok(!rows.some((row) => row.id.startsWith('__finalized_')), 'no synthetic may linger');
  const attached = normalizedToChatMessages(rows).find((row) => row.toolId === 'msg_1_part_2');
  assert.equal(attached!.toolResult?.content, 'real output', 'the real result attaches to the survivor');

  timeline.cleanup();
});

test('complete retains an unanchored tool card after refresh', async () => {
  stubHistoryFetch([
    {
      params: { limit: '20', offset: '0' },
      page: {
        messages: [
          msg(2, {
            kind: 'tool_use',
            role: 'assistant',
            toolId: 'msg_1_part_2',
            toolName: 'Write',
            toolInput: { file_path: '/a.ts', content: 'hello' },
          }),
          msg(3, {
            kind: 'tool_result',
            role: 'assistant',
            toolId: 'msg_1_part_2',
            toolResult: { content: 'real output', isError: false },
          }),
        ],
        total: 2,
        hasMore: false,
      },
    },
  ]);
  const timeline = mountTimeline();

  timeline.emit({
    kind: 'tool_use',
    id: 'rt-tool-shadow',
    sessionId: SESSION_ID,
    toolId: 'live_zcode_1',
    toolName: 'Write',
    toolInput: { file_path: '/a.ts', content: 'hello' },
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'complete', sessionId: SESSION_ID, success: true } as unknown as ServerEvent);
  assert.ok(
    timeline.sessionStore.getMessages(SESSION_ID).some((row) => row.id === '__finalized_live_zcode_1'),
    'the synthetic settles the card before the transcript catches up',
  );

  await act(async () => {
    await timeline.sessionStore.fetchFromServer(SESSION_ID, { limit: 20, offset: 0 });
  });

  const rows = timeline.sessionStore.getMessages(SESSION_ID);
  assert.equal(rows.filter((row) => row.kind === 'tool_use').length, 2);
  assert.ok(rows.some((row) => row.id.startsWith('__finalized_')));

  timeline.cleanup();
});

test('control frames surface as side effects without touching the timeline', () => {
  const timeline = mountTimeline();

  timeline.emit({ kind: 'status', sessionId: SESSION_ID, text: 'Reading files', canInterrupt: true } as unknown as ServerEvent);
  timeline.emit({
    kind: 'permission_request',
    sessionId: SESSION_ID,
    requestId: 'req-1',
    toolName: 'Bash',
    input: { command: 'ls' },
  } as unknown as ServerEvent);
  timeline.emit({ kind: 'permission_resolved', sessionId: SESSION_ID, requestId: 'req-1' } as unknown as ServerEvent);
  timeline.emit({ kind: 'permission_cancelled', sessionId: SESSION_ID, requestId: 'req-1' } as unknown as ServerEvent);
  timeline.emit({ kind: 'protocol_error', sessionId: SESSION_ID, code: -32000, error: 'rejected' } as unknown as ServerEvent);

  // Only the protocol error enters the timeline (as an error row); status and
  // permission frames are pure side effects.
  const rows = timeline.sessionStore.getMessages(SESSION_ID);
  assert.deepEqual(rows.map((row) => row.kind), ['error']);
  assert.deepEqual(
    timeline.onSessionProcessing.mock.calls.map((call) => call[0]),
    [SESSION_ID, SESSION_ID],
    'status and the permission request both mark the session processing',
  );
  assert.deepEqual(timeline.onSessionIdle.mock.calls.map((call) => call[0]), [SESSION_ID]);

  // The subscribe ack merges the authoritative watermark and, when the replay
  // cursor predates the buffer, owes the app a REST refresh.
  timeline.emit({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: false,
    stale: true,
    lastSeq: 9,
    pendingPermissions: [],
  } as unknown as ServerEvent);
  assert.equal(timeline.sessionStore.getResumeSeq(SESSION_ID), 9, 'the ack watermark merges');
  assert.equal(timeline.requestLatestMessages.mock.calls.at(-1)?.[0], SESSION_ID, 'stale owes a refresh');

  timeline.cleanup();
});

test('a replayed or live permission_request followed by permission_resolved clears the pending card', () => {
  const timeline = mountTimeline();

  // 1. Reconnect after a mid-run refresh or tab unlock: chat_subscribed sets baseline
  timeline.emit({
    kind: 'chat_subscribed',
    sessionId: SESSION_ID,
    isProcessing: true,
    pendingPermissions: [],
  } as unknown as ServerEvent);
  assert.deepEqual(timeline.getPendingRequests(), []);

  // 2. Replay delivers the previously asked question
  timeline.emit({
    kind: 'permission_request',
    sessionId: SESSION_ID,
    requestId: 'req-answered',
    toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Q1' }] },
  } as unknown as ServerEvent);
  assert.equal(timeline.getPendingRequests().length, 1);
  assert.equal(timeline.getPendingRequests()[0].requestId, 'req-answered');

  // 3. Replay delivers its resolution (or another tab answered it live)
  timeline.emit({
    kind: 'permission_resolved',
    sessionId: SESSION_ID,
    requestId: 'req-answered',
  } as unknown as ServerEvent);

  // Must be cleared — not left pending as a ghost card
  assert.deepEqual(timeline.getPendingRequests(), []);

  // Must not leave ghost messages in the timeline store
  const rows = timeline.sessionStore.getMessages(SESSION_ID);
  assert.equal(rows.filter((r) => r.kind === 'permission_resolved').length, 0);

  timeline.cleanup();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('history recovery automatically retries a transient failure and releases buffered text and permission effects', async () => {
  vi.useFakeTimers();
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    attempts += 1;
    return new Response(attempts === 1 ? 'offline' : JSON.stringify({ messages: [], total: 0, hasMore: false }), {
      status: attempts === 1 ? 503 : 200, headers: { 'Content-Type': 'application/json' },
    });
  }));
  const harness = mountTimeline();
  try {
    await act(async () => {
      harness.emit({ kind: 'chat_subscribed', sessionId: SESSION_ID, streamEpoch: 'gateway-a', lastSeq: 5,
        replayFromSeq: 6, stale: true, isProcessing: true, pendingPermissions: [], timestamp: '2026-10-20T00:00:00Z' });
      await vi.advanceTimersByTimeAsync(0);
    });
    assert.equal(attempts, 1);
    assert.equal(harness.sessionStore.getMessages(SESSION_ID).filter(row => row.kind === 'error').length, 1);
    harness.emit(msg(6, { kind: 'permission_request', streamEpoch: 'gateway-a', seq: 6, requestId: 'after-gap', toolName: 'Bash',
      context: { subagent: { toolUseId: 'agent-call' } } }) as ServerEvent);
    harness.emit(msg(7, { role: 'assistant', streamEpoch: 'gateway-a', seq: 7, content: 'resumed reply' }) as ServerEvent);
    assert.equal(harness.getPendingRequests().length, 0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(attempts, 2);
    assert.deepEqual(harness.getPendingRequests().map(request => request.requestId), ['after-gap']);
    assert.deepEqual(harness.sessionStore.getMessages(SESSION_ID).map(row => row.content), ['resumed reply']);
    assert.equal(harness.sessionStore.getResumeSeq(SESSION_ID), 7);
  } finally {
    harness.cleanup();
    vi.useRealTimers();
  }
});

test('persistent history failures back off without parallel requests and unmount cancels retry', async () => {
  vi.useFakeTimers();
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    attempts += 1;
    return new Response('offline', { status: 503 });
  }));
  const harness = mountTimeline();
  let cleaned = false;
  try {
    await act(async () => {
      harness.emit({ kind: 'chat_subscribed', sessionId: SESSION_ID, streamEpoch: 'gateway-a', lastSeq: 5,
        replayFromSeq: 6, stale: true, isProcessing: true, pendingPermissions: [], timestamp: '2026-10-20T00:00:00Z' });
      await vi.advanceTimersByTimeAsync(0);
    });
    assert.equal(attempts, 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(attempts, 2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    assert.equal(attempts, 2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(attempts, 3);
    assert.equal(harness.sessionStore.getResumeSeq(SESSION_ID), 0);
    assert.equal(harness.sessionStore.getMessages(SESSION_ID).filter(row => row.kind === 'error').length, 1);
    harness.cleanup(); cleaned = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    assert.equal(attempts, 3);
  } finally {
    if (!cleaned) harness.cleanup();
    vi.useRealTimers();
  }
});
