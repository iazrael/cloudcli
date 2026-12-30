import assert from 'node:assert/strict';
import test from 'node:test';

import { getSessionReplyPreview } from '@/modules/notifications/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

type Notified = { userId: string | number | null; provider: string; sessionId: string | null; toolName?: string; toolInput?: Record<string, unknown> | null; requestId: string; sessionName?: string | null };
type QuestionNotified = { userId: string | number | null; provider: string; sessionId: string | null; rowId: string; questions: Array<{ id: string; title: string }>; sessionName?: string | null };

const encode = (message: NormalizedMessage) => ({ message, payload: JSON.stringify(message) });

const makeWriter = (provider: 'claude' | 'codex' | 'zcode' | 'opencode' = 'zcode') => {
  const notified: Notified[] = [];
  const questionNotified: QuestionNotified[] = [];
  const sent: string[] = [];
  const writer = new ChatSessionWriter({
    connection: { readyState: 1, send: (payload: string) => { sent.push(payload); } } as never,
    userId: 7,
    provider,
    providerSessionId: 'native-1',
    onProviderSessionId: () => {},
    // Stands in for the run registry, which stamps the app session id.
    decorateOutboundEvent: (message: NormalizedMessage) => encode({ ...message, sessionId: 'app-1', seq: 1 }),
    sessionName: 'Fix the checkout',
    notifyPermissionRequest: (info) => { notified.push(info as Notified); },
    notifyAsyncQuestion: (info) => { questionNotified.push(info as QuestionNotified); },
  });
  return { writer, notified, questionNotified, sent };
};

test('any engine\'s approval card raises one push notification for the app session', () => {
  for (const provider of ['claude', 'zcode', 'opencode'] as const) {
    const { writer, notified } = makeWriter(provider);
    writer.send({ id: 'm1', kind: 'permission_request', requestId: 'per_1', toolName: 'Bash', input: { command: 'npm test' }, sessionId: 'native-1', provider, timestamp: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(notified, [{ userId: 7, provider, sessionId: 'app-1', toolName: 'Bash', toolInput: { command: 'npm test' }, requestId: 'per_1', sessionName: 'Fix the checkout' }]);
  }
});

test('a mid-turn question row raises one push notification for the app session', () => {
  for (const provider of ['codex', 'zcode'] as const) {
    const { writer, questionNotified } = makeWriter(provider);
    writer.send({
      id: 'item-1',
      kind: 'text',
      role: 'assistant',
      content: '先更新依赖还是先改配置？',
      asyncQuestions: [{ id: JSON.stringify(['request_user_input_async', 'item-1', 0]), title: '先更新依赖还是先改配置？', options: ['先更新依赖', '先改配置'] }],
      sessionId: 'native-1',
      provider,
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    assert.deepEqual(questionNotified, [{
      userId: 7,
      provider,
      sessionId: 'app-1',
      rowId: 'item-1',
      questions: [{ id: JSON.stringify(['request_user_input_async', 'item-1', 0]), title: '先更新依赖还是先改配置？', options: ['先更新依赖', '先改配置'] }],
      sessionName: 'Fix the checkout',
    }]);
  }
});

test('a row asking several questions pushes once for the row, questions intact', () => {
  const { writer, questionNotified } = makeWriter('codex');
  writer.send({
    id: 'item-2',
    kind: 'text',
    role: 'assistant',
    content: '问题一\n\n问题二',
    asyncQuestions: [
      { id: '["request_user_input_async","item-2",0]', title: '问题一', options: [] },
      { id: '["request_user_input_async","item-2",1]', title: '问题二', options: [] },
    ],
    sessionId: 'native-1',
    provider: 'codex',
    timestamp: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(questionNotified.length, 1);
  assert.equal(questionNotified[0].rowId, 'item-2');
  assert.equal(questionNotified[0].questions.length, 2);
});

test('rows without open questions raise no question push', () => {
  const { writer, questionNotified } = makeWriter('codex');
  writer.send({ id: 'm1', kind: 'text', role: 'assistant', content: 'plain reply', sessionId: 'native-1', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  // The answering user row carries the answers, never the questions.
  writer.send({
    id: 'm2',
    kind: 'text',
    role: 'user',
    content: '先更新依赖',
    answeredQuestions: [{ id: 'q1', question: '先更新依赖还是先改配置？', answer: '先更新依赖' }],
    sessionId: 'native-1',
    provider: 'codex',
    timestamp: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(questionNotified, []);
});

test('other frames raise nothing', () => {
  const { writer, notified } = makeWriter();
  writer.send({ id: 'm1', kind: 'text', role: 'assistant', content: 'hi', sessionId: 'native-1', provider: 'zcode', timestamp: '2026-01-01T00:00:00.000Z' });
  writer.send({ id: 'm2', kind: 'permission_resolved', requestId: 'per_1', sessionId: 'native-1', provider: 'zcode', timestamp: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(notified, []);
});

test('a card the registry drops is not notified', () => {
  const notified: unknown[] = [];
  const writer = new ChatSessionWriter({
    connection: null, userId: 7, provider: 'zcode', providerSessionId: null, onProviderSessionId: () => {},
    decorateOutboundEvent: () => null,
    notifyPermissionRequest: (info) => { notified.push(info); },
  });
  writer.send({ id: 'm1', kind: 'permission_request', requestId: 'per_1', toolName: 'Bash', input: {}, sessionId: 's', provider: 'zcode', timestamp: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(notified, []);
});

test('a run writer remembers the last assistant text as the notification reply preview', () => {
  const notified: unknown[] = [];
  const writer = new ChatSessionWriter({
    connection: null, userId: 7, provider: 'codex', providerSessionId: null, onProviderSessionId: () => {},
    appSessionId: 'app-preview-run',
    decorateOutboundEvent: (message: NormalizedMessage) => encode({ ...message, sessionId: 'app-preview-run', seq: 1 }),
    notifyPermissionRequest: (info) => { notified.push(info); },
  });

  writer.send({ id: 'm1', kind: 'text', role: 'user', content: 'user text must not become the preview', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  writer.send({ id: 'm2', kind: 'error', content: 'an error row is not a reply either', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z', isError: true });
  assert.equal(getSessionReplyPreview('app-preview-run'), null);

  writer.send({ id: 'm3', kind: 'text', role: 'assistant', content: '第一段回复', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  writer.send({ id: 'm3', kind: 'text', role: 'assistant', content: '第一段回复，随后补全成完整回复。', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  assert.equal(getSessionReplyPreview('app-preview-run'), '第一段回复，随后补全成完整回复。');
});

test('subagent text rows and compact summaries never become the reply preview', () => {
  const notified: unknown[] = [];
  const writer = new ChatSessionWriter({
    connection: null, userId: 7, provider: 'codex', providerSessionId: null, onProviderSessionId: () => {},
    appSessionId: 'app-preview-foreign',
    decorateOutboundEvent: (message: NormalizedMessage) => encode({ ...message, sessionId: 'app-preview-foreign', seq: 1 }),
    notifyPermissionRequest: (info) => { notified.push(info); },
  });

  // Codex/opencode/antigravity/claude subagent traffic reaches this writer as
  // text rows tied to their card; a background agent finishing last must not
  // make the stop push carry its answer.
  writer.send({ id: 'm1', kind: 'text', role: 'assistant', content: '子代理的回答', parentToolUseId: 'call_agent_1', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  // A compaction summary is an assistant-authored text row too, but it is a
  // summary of old context, not this run's reply.
  writer.send({ id: 'm2', kind: 'text', role: 'assistant', content: '历史上下文压缩摘要', isCompactSummary: true, sessionId: 'n', provider: 'claude', timestamp: '2026-01-01T00:00:00.000Z' });

  assert.equal(getSessionReplyPreview('app-preview-foreign'), null);

  // An automatic compaction around the reply reports itself as text rows too.
  const compaction = (phase: 'running' | 'done', content: string) => writer.send({
    id: `compact-${phase}`, kind: 'text', role: 'assistant', content, compact: { phase, trigger: 'auto' },
    sessionId: 'n', provider: 'claude', timestamp: '2026-01-01T00:00:00.000Z',
  });
  compaction('running', 'Compacting conversation…');
  writer.send({ id: 'm3', kind: 'text', role: 'assistant', content: 'Tests passed', sessionId: 'n', provider: 'claude', timestamp: '2026-01-01T00:00:00.000Z' });
  compaction('done', 'Compacted · auto · 180k tokens');
  assert.equal(getSessionReplyPreview('app-preview-foreign'), 'Tests passed');
});

test('a new run on the same session resets the reply preview instead of inheriting the previous turn', () => {
  const first = new ChatSessionWriter({
    connection: null, userId: 7, provider: 'codex', providerSessionId: null, onProviderSessionId: () => {},
    appSessionId: 'app-preview-reset',
    decorateOutboundEvent: (message: NormalizedMessage) => encode({ ...message, sessionId: 'app-preview-reset', seq: 1 }),
  });
  first.send({ id: 'm1', kind: 'text', role: 'assistant', content: '上一回合的回复', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  assert.equal(getSessionReplyPreview('app-preview-reset'), '上一回合的回复');

  // Constructing the next run's writer clears the stale snippet: a text-less
  // follow-up turn must not push the previous turn's reply again.
  new ChatSessionWriter({
    connection: null, userId: 7, provider: 'codex', providerSessionId: null, onProviderSessionId: () => {},
    appSessionId: 'app-preview-reset',
    decorateOutboundEvent: (message: NormalizedMessage) => encode({ ...message, sessionId: 'app-preview-reset', seq: 1 }),
  });
  assert.equal(getSessionReplyPreview('app-preview-reset'), null);
});

test('a writer without an app session id (session-channel writer) records no preview', () => {
  const { writer } = (() => {
    const writer = new ChatSessionWriter({
      connection: null, userId: 7, provider: 'codex', providerSessionId: null, onProviderSessionId: () => {},
      decorateOutboundEvent: (message: NormalizedMessage) => encode({ ...message, sessionId: 'app-preview-channel', seq: 1 }),
    });
    return { writer };
  })();
  writer.send({ id: 'm1', kind: 'text', role: 'assistant', content: 'leak candidate', sessionId: 'n', provider: 'codex', timestamp: '2026-01-01T00:00:00.000Z' });
  assert.equal(getSessionReplyPreview('app-preview-channel'), null);
});

test('ChatSessionWriter unwraps live standalone MCP tool_result frames uniformly across providers', () => {
  const emitted: NormalizedMessage[] = [];
  const writer = new ChatSessionWriter({
    connection: null,
    userId: 1,
    provider: 'zcode',
    providerSessionId: 'native-1',
    onProviderSessionId: () => undefined,
    decorateOutboundEvent: (msg) => {
      emitted.push(msg);
      return encode(msg);
    },
  });

  writer.send({
    id: 'call-1',
    sessionId: 'sess-1',
    timestamp: '2026-12-22T05:00:00.000Z',
    provider: 'zcode',
    kind: 'tool_use',
    toolName: 'mcp__cloudcli-bot__bot_profile_propose',
    toolId: 'call-1',
    toolInput: { soulPrompt: 'L0', summary: '摘要' },
  });

  writer.send({
    id: 'call-1_result',
    sessionId: 'sess-1',
    timestamp: '2026-12-22T05:00:01.000Z',
    provider: 'zcode',
    kind: 'tool_result',
    toolId: 'call-1',
    content: JSON.stringify({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'rejected by server', code: 'VALIDATION_ERROR' }) }],
    }),
    isError: false,
  });

  const resultFrame = emitted.find((m) => m.kind === 'tool_result');
  assert.ok(resultFrame);
  assert.equal(resultFrame.isError, true);
  assert.deepEqual(resultFrame.toolUseResult, { error: 'rejected by server', code: 'VALIDATION_ERROR' });
});

test('ChatSessionWriter reports compaction lifecycle frames via onCompactionLifecycle', () => {
  const lifecycleEvents: Array<{ phase: string; trigger?: string }> = [];
  const writer = new ChatSessionWriter({
    connection: null,
    userId: 1,
    provider: 'claude',
    providerSessionId: 'native-1',
    onProviderSessionId: () => undefined,
    decorateOutboundEvent: (msg) => encode({ ...msg, sessionId: 'app-compact', seq: 1 }),
    onCompactionLifecycle: (event) => {
      lifecycleEvents.push(event);
    },
  });

  writer.send({
    id: 'm-text',
    sessionId: 'native-1',
    timestamp: '2026-12-23T08:00:00.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'assistant',
    content: 'ordinary reply',
  });
  writer.send({
    id: 'm-compact-1',
    sessionId: 'native-1',
    timestamp: '2026-12-23T08:00:01.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'assistant',
    content: 'Compacting conversation…',
    compact: { phase: 'running', trigger: 'manual' },
  });
  writer.send({
    id: 'm-compact-1',
    sessionId: 'native-1',
    timestamp: '2026-12-23T08:00:02.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'assistant',
    content: 'Compacted · manual',
    compact: { phase: 'done', trigger: 'manual' },
  });
  writer.send({
    id: 'm-compact-2',
    sessionId: 'native-1',
    timestamp: '2026-12-23T08:00:03.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'assistant',
    content: 'Compaction failed',
    compact: { phase: 'failed', trigger: 'auto', error: 'quota' },
  });

  assert.deepEqual(lifecycleEvents, [
    { phase: 'running', trigger: 'manual' },
    { phase: 'done', trigger: 'manual' },
    { phase: 'failed', trigger: 'auto' },
  ]);
});
