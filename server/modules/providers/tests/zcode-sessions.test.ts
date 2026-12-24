import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { ZCodeSessionSynchronizer } from '@/modules/providers/list/zcode/zcode-session-synchronizer.provider.js';
import { ZCodeLiveEventNormalizer } from '@/modules/providers/list/zcode/zcode-live-event-normalizer.js';
import { ZCodeSessionsProvider } from '@/modules/providers/list/zcode/zcode-sessions.provider.js';
import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { enforceNormalizedMessageContract } from '@/shared/normalized-message-contract.js';
import { AppError } from '@/shared/utils.js';

import { createWorkspaceFixture } from './workspace-fixture.js';
import { withZCodeStorage } from './zcode-storage-fixture.js';

/**
 * Creates a fixture ZCode database with one user prompt and one assistant
 * message carrying reasoning/text/tool/step-finish parts (Phase 0.3 schema).
 */
const createFixtureDatabase = async (storageDir: string, sessionId: string): Promise<void> => {
  const dbDir = path.join(storageDir, 'cli', 'db');
  await mkdir(dbDir, { recursive: true });

  const db = new Database(path.join(dbDir, 'db.sqlite'));
  try {
    db.exec(`
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL,
        sequence INTEGER
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL,
        sequence INTEGER
      );
    `);

    const insertMessage = db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const insertPart = db.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );

    insertMessage.run('msg_user', sessionId, 1000, 1000, JSON.stringify({ role: 'user' }), 0);
    insertPart.run('part_user_text', 'msg_user', sessionId, 1000, 1000, JSON.stringify({ type: 'text', text: 'List the files' }), 0);

    // User prompt whose text lives on the message row, without a part.
    insertMessage.run('msg_user2', sessionId, 1500, 1500, JSON.stringify({ role: 'user', text: 'Second question' }), 1);

    insertMessage.run(
      'msg_asst',
      sessionId,
      2000,
      2000,
      JSON.stringify({
        role: 'assistant',
        modelID: 'GLM-5.3',
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
      }),
      1
    );
    insertPart.run('part_reasoning', 'msg_asst', sessionId, 2000, 2000, JSON.stringify({ type: 'reasoning', text: 'Let me check the directory' }), 0);
    insertPart.run('part_text', 'msg_asst', sessionId, 2100, 2100, JSON.stringify({ type: 'text', text: 'Here are the files' }), 1);
    insertPart.run(
      'part_tool',
      'msg_asst',
      sessionId,
      2200,
      2200,
      JSON.stringify({
        type: 'tool',
        callID: 'call_1',
        tool: 'Bash',
        state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt\nb.txt' },
      }),
      2
    );
    insertPart.run('part_finish', 'msg_asst', sessionId, 2300, 2300, JSON.stringify({ type: 'step-finish' }), 3);
  } finally {
    db.close();
  }
};

test('normalizeMessage maps model_streaming text deltas to stream_delta', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    { type: 'model_streaming', sessionId: 'sess_1', payload: { kind: 'text_delta', delta: '现在我来' } },
    'sess_1'
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'stream_delta');
  assert.equal(messages[0].role, 'assistant');
  assert.equal(messages[0].content, '现在我来');
});

test('live event normalizer isolates state by session and clears it on reset', () => {
  const normalizer = new ZCodeLiveEventNormalizer();
  const first = normalizer.normalize(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'first' } },
    'sess_a',
  );
  const otherSession = normalizer.normalize(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'other' } },
    'sess_b',
  );

  normalizer.resetSession('sess_a');
  const afterReset = normalizer.normalize(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'second' } },
    'sess_a',
  );

  assert.notEqual(first[0]?.id, otherSession[0]?.id);
  assert.notEqual(first[0]?.id, afterReset[0]?.id);
});

test('normalizeMessage maps reasoning deltas to thinking', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'Let me start' } },
    'sess_1'
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'thinking');
  assert.equal(messages[0].content, 'Let me start');
});

test('consecutive reasoning deltas of one thinking segment share one stable id', () => {
  const provider = new ZCodeSessionsProvider();
  const first = provider.normalizeMessage(
    { type: 'model_streaming', id: 'zmsg_7', payload: { kind: 'reasoning_delta', delta: 'Let me start' } },
    'sess_1'
  );
  // Degraded path: the engine numbered each delta separately and sent no
  // assistantMessageId, so the segment keeps the opening event's id and
  // cannot match a history read — the contract names that violation.
  const second = provider.normalizeMessage(
    { type: 'model_streaming', id: 'zmsg_8', payload: { kind: 'reasoning_delta', delta: ' and check' } },
    'sess_1'
  );

  assert.equal(second.length, 1);
  assert.equal(second[0].kind, 'thinking');
  assert.equal(second[0].id, first[0].id);
  assert.equal(first[0].id, 'zmsg_7_reasoning');
});

test('reasoning deltas take the assistant message id as their row identity', () => {
  const provider = new ZCodeSessionsProvider();
  const first = provider.normalizeMessage(
    {
      type: 'model_streaming',
      // The engine mints a fresh envelope id per event; only the payload's
      // assistantMessageId names the message both paths persist under.
      id: 'd1f2f0d4-0f6a-4a1e-9d2a-6c9f2a1b7c33',
      payload: { kind: 'reasoning_delta', delta: 'Let me start', assistantMessageId: 'msg_muaj6bc0_a3536698' },
    },
    'sess_1'
  );
  const second = provider.normalizeMessage(
    {
      type: 'model_streaming',
      id: '7c3a9e21-4b8d-4e5f-9a2b-1d6e8f0a3c5b',
      payload: { kind: 'reasoning_delta', delta: ' and check', assistantMessageId: 'msg_muaj6bc0_a3536698' },
    },
    'sess_1'
  );

  assert.equal(first[0].id, 'msg_muaj6bc0_a3536698_reasoning');
  assert.equal(second[0].id, first[0].id);
  const checked = enforceNormalizedMessageContract(first[0]);
  assert.ok(checked.ok, 'rejected by the contract');
  assert.deepEqual(checked.contractViolations, []);
});

test('separate reasoning blocks of one message fold into the same row id', () => {
  const provider = new ZCodeSessionsProvider();
  const firstBlock = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'first thought', assistantMessageId: 'msg_a' } },
    'sess_1'
  );
  provider.normalizeMessage({ type: 'model_streaming', payload: { kind: 'reasoning_end', delta: '' } }, 'sess_1');
  const boundary = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_start', delta: '', assistantMessageId: 'msg_a' } },
    'sess_1'
  );
  const secondBlock = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'second thought', assistantMessageId: 'msg_a' } },
    'sess_1'
  );

  assert.equal(firstBlock[0].id, 'msg_a_reasoning');
  assert.equal(secondBlock[0].id, 'msg_a_reasoning');
  // The continued block opens with a newline so the folded row keeps the two
  // blocks' shapes, the way the history read joins the persisted parts.
  assert.equal(boundary.length, 1);
  assert.equal(boundary[0].id, 'msg_a_reasoning');
  assert.equal(boundary[0].content, '\n');
});

test('reasoning of another assistant message gets its own row id', () => {
  const provider = new ZCodeSessionsProvider();
  const first = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'first reply thinks', assistantMessageId: 'msg_a' } },
    'sess_1'
  );
  const second = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'second reply thinks', assistantMessageId: 'msg_b' } },
    'sess_1'
  );

  assert.equal(first[0].id, 'msg_a_reasoning');
  assert.equal(second[0].id, 'msg_b_reasoning');
});

test('reasoning boundary markers emit nothing but open and close the block', () => {
  const provider = new ZCodeSessionsProvider();
  assert.deepEqual(
    provider.normalizeMessage({ type: 'model_streaming', payload: { kind: 'reasoning_start', delta: '' } }, 'sess_1'),
    []
  );
  const insideBlock = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'thinking' } },
    'sess_1'
  );
  assert.deepEqual(
    provider.normalizeMessage({ type: 'model_streaming', payload: { kind: 'reasoning_end', delta: '' } }, 'sess_1'),
    []
  );
  const nextBlock = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'more thinking' } },
    'sess_1'
  );

  assert.equal(insideBlock.length, 1);
  assert.equal(nextBlock.length, 1);
  assert.notEqual(nextBlock[0].id, insideBlock[0].id);
});

test('tool_input deltas merge into the announced call and emit parsed snapshots', () => {
  const provider = new ZCodeSessionsProvider();
  const announced = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_call', toolCallId: 'call_1', toolName: 'Bash', input: {} } },
    'sess_1'
  );
  assert.equal(announced.length, 1);
  assert.equal(announced[0].kind, 'tool_use');
  assert.equal(announced[0].toolId, 'call_1');

  // Mid-fragment JSON does not parse — nothing is emitted yet.
  const partial = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', delta: '{"command":"npm ' } },
    'sess_1'
  );
  assert.deepEqual(partial, []);

  const completed = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', delta: 'test"}' } },
    'sess_1'
  );
  assert.equal(completed.length, 1);
  assert.equal(completed[0].kind, 'tool_use');
  assert.equal(completed[0].toolId, 'call_1');
  assert.equal(completed[0].toolName, 'Bash');
  assert.deepEqual(completed[0].toolInput, { command: 'npm test' });
});

test('tool_input_end emits the final snapshot and engine-provided input wins', () => {
  const provider = new ZCodeSessionsProvider();
  provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_call', toolCallId: 'call_2', toolName: 'Read', input: {} } },
    'sess_1'
  );

  // A fragment whose buffer never parses still produces nothing mid-stream...
  const midStream = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', delta: '{"file_path":"a' } },
    'sess_1'
  );
  assert.deepEqual(midStream, []);

  // ...but the engine's own accumulated input closes the stream with a snapshot.
  const final = provider.normalizeMessage(
    {
      type: 'model_streaming',
      payload: { kind: 'tool_input_end', input: { file_path: '/tmp/a.txt' } },
    },
    'sess_1'
  );
  assert.equal(final.length, 1);
  assert.equal(final[0].toolId, 'call_2');
  assert.deepEqual(final[0].toolInput, { file_path: '/tmp/a.txt' });

  // The stream is closed: later fragments are ignored.
  const afterEnd = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', delta: '{"x":1}' } },
    'sess_1'
  );
  assert.deepEqual(afterEnd, []);
});

test('tool input fragments without an announced call are ignored', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', delta: '{"command":"ls"}' } },
    'sess_1'
  );
  assert.deepEqual(messages, []);
});

test('parallel calls keep per-call streams so interleaved snapshots stay attributed', () => {
  const provider = new ZCodeSessionsProvider();
  provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_call', toolCallId: 'call_a', toolName: 'Bash', input: {} } },
    'sess_1'
  );
  provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_call', toolCallId: 'call_b', toolName: 'Bash', input: {} } },
    'sess_1'
  );

  // The second announce must not evict the first call's stream.
  assert.deepEqual(provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_start', toolCallId: 'call_a' } },
    'sess_1'
  ), []);
  assert.deepEqual(provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', toolCallId: 'call_a', delta: '{"command":"g' } },
    'sess_1'
  ), []);

  // call_b opens while call_a's buffer is mid-fragment...
  assert.deepEqual(provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_start', toolCallId: 'call_b' } },
    'sess_1'
  ), []);
  assert.deepEqual(provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', toolCallId: 'call_b', delta: '{"command":"l' } },
    'sess_1'
  ), []);

  // ...and call_b finishing must not consume call_a's fragments.
  const bDone = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_end', toolCallId: 'call_b', input: { command: 'ls' } } },
    'sess_1'
  );
  assert.equal(bDone.length, 1);
  assert.equal(bDone[0].toolId, 'call_b');
  assert.deepEqual(bDone[0].toolInput, { command: 'ls' });

  const aDone = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', toolCallId: 'call_a', delta: 'it -1"}' } },
    'sess_1'
  );
  assert.equal(aDone.length, 1);
  assert.equal(aDone[0].toolId, 'call_a');
  assert.deepEqual(aDone[0].toolInput, { command: 'git -1' });
});

test('tool_input_start opens an unannounced stream under its own toolCallId', () => {
  const provider = new ZCodeSessionsProvider();
  assert.deepEqual(provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_start', toolCallId: 'call_c', toolName: 'Bash' } },
    'sess_1'
  ), []);
  assert.deepEqual(provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', toolCallId: 'call_c', delta: '{"command":"pw' } },
    'sess_1'
  ), []);
  const done = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'tool_input_delta', toolCallId: 'call_c', delta: 'd"}' } },
    'sess_1'
  );
  assert.equal(done.length, 1);
  assert.equal(done[0].toolId, 'call_c');
  assert.equal(done[0].toolName, 'Bash');
  assert.deepEqual(done[0].toolInput, { command: 'pwd' });
});

test('the real engine sequence ends with a scheduled re-announce that must not blank the card', () => {
  // Probe-verified 0.16.5 order: the parameter stream and tool_call snapshot
  // precede `tool.updated kind=scheduled`, which carries no input at all.
  const provider = new ZCodeSessionsProvider();
  const stream = (payload: Record<string, unknown>) =>
    provider.normalizeMessage({ type: 'model_streaming', payload }, 'sess_1');

  assert.deepEqual(stream({ kind: 'tool_input_start', toolCallId: 'call_1', toolName: 'Bash' }), []);
  assert.deepEqual(stream({ kind: 'tool_input_delta', toolCallId: 'call_1', delta: '{"command":"echo hi",' }), []);
  const midSnapshot = stream({ kind: 'tool_input_delta', toolCallId: 'call_1', delta: '"description":"greet"}' });
  assert.equal(midSnapshot.length, 1);
  assert.deepEqual(midSnapshot[0].toolInput, { command: 'echo hi', description: 'greet' });

  // end re-emits the (unchanged) final snapshot and closes the stream.
  const endSnapshot = stream({ kind: 'tool_input_end', toolCallId: 'call_1' });
  assert.equal(endSnapshot.length, 1);
  assert.deepEqual(endSnapshot[0].toolInput, { command: 'echo hi', description: 'greet' });

  const callSnapshot = stream({ kind: 'tool_call', toolCallId: 'call_1', toolName: 'Bash', input: { command: 'echo hi', description: 'greet' } });
  assert.equal(callSnapshot.length, 1);
  assert.deepEqual(callSnapshot[0].toolInput, { command: 'echo hi', description: 'greet' });

  // The scheduled re-announce (no input, only inputByteLength/inputRef) must
  // not emit a frame: previously it upserted `{}` over the populated card and
  // left every tool blank until the next history reload.
  const scheduled = provider.normalizeMessage(
    {
      type: 'tool_call_scheduled',
      payload: { kind: 'scheduled', toolCallId: 'call_1', toolName: 'Bash', inputByteLength: 42, inputOmitted: true },
    },
    'sess_1'
  );
  assert.deepEqual(scheduled, []);

  // Execution bookkeeping keeps working around the silent announce.
  assert.deepEqual(provider.normalizeMessage(
    { type: 'tool_call_scheduled', payload: { kind: 'started', toolCallId: 'call_1', toolName: 'Bash' } },
    'sess_1'
  ), []);
  const result = provider.normalizeMessage(
    { type: 'tool_call_scheduled', payload: { kind: 'result', toolCallId: 'call_1', result: { success: true, content: 'a.txt\nb.txt' } } },
    'sess_1'
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].kind, 'tool_result');
});

test('text segment boundaries surface as stream_end so clients finalize each segment', () => {
  const provider = new ZCodeSessionsProvider();
  for (const kind of ['text_start', 'text_end']) {
    const messages = provider.normalizeMessage(
      { type: 'model_streaming', payload: { kind, delta: '' } },
      'sess_1'
    );
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, 'stream_end');
  }
});

test('a text delta closes the reasoning block so the next segment gets a new id', () => {
  const provider = new ZCodeSessionsProvider();
  const first = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'first thought' } },
    'sess_1'
  );
  provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'text_delta', delta: 'answer part' } },
    'sess_1'
  );
  const second = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'second thought' } },
    'sess_1'
  );

  assert.equal(second.length, 1);
  assert.notEqual(second[0].id, first[0].id);
});

test('reasoning blocks are tracked per session', () => {
  const provider = new ZCodeSessionsProvider();
  const sessionA = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'session a thinks' } },
    'sess_a'
  );
  const sessionB = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'session b thinks' } },
    'sess_b'
  );

  assert.notEqual(sessionA[0].id, sessionB[0].id);
  const sessionAAgain = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: ' still thinking' } },
    'sess_a'
  );
  assert.equal(sessionAAgain[0].id, sessionA[0].id);
});

test('turn completion clears the open reasoning block', () => {
  const provider = new ZCodeSessionsProvider();
  const first = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'run one thought' } },
    'sess_1'
  );
  provider.normalizeMessage(
    { type: 'turn_complete', payload: { usage: {} } },
    'sess_1'
  );
  const second = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'reasoning_delta', delta: 'run two thought' } },
    'sess_1'
  );

  assert.equal(second.length, 1);
  assert.notEqual(second[0].id, first[0].id);
});

test('normalizeMessage maps text boundaries to control stream_end frames', () => {
  const provider = new ZCodeSessionsProvider();
  // The control frame is never rendered as a message; it tells the client to
  // finalize the segment it has been streaming.
  const messages = provider.normalizeMessage(
    { type: 'model_streaming', payload: { kind: 'text_start', delta: '' } },
    'sess_1'
  );
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'stream_end');
});

test('normalizeMessage maps tool_call_scheduled to tool_use', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    {
      type: 'tool_call_scheduled',
      payload: { toolCallId: 'call_9', toolName: 'Read', input: { path: 'a.txt' } },
    },
    'sess_1'
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'tool_use');
  assert.equal(messages[0].toolName, 'Read');
  assert.equal(messages[0].toolId, 'call_9');
  assert.deepEqual(messages[0].toolInput, { path: 'a.txt' });
});

test('normalizeMessage maps turn_complete usage onto a numeric token count', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    {
      type: 'turn_complete',
      payload: {
        usage: { inputTokens: 565902, outputTokens: 9160, totalTokens: 575062, reasoningTokens: 0 },
        resultType: 'success',
      },
    },
    'sess_1'
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'complete');
  assert.equal(messages[0].tokens, 565902 + 9160);
});

test('normalizeMessage unwraps session/event notification payloads', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    {
      method: 'session/event',
      params: {
        sessionId: 'sess_wrap',
        event: { type: 'model_streaming', payload: { kind: 'text_delta', delta: 'hi' } },
      },
    },
    'sess_wrap'
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'stream_delta');
  assert.equal(messages[0].sessionId, 'sess_wrap');
});

test('normalizeMessage maps engine 0.16.5 dotted event names onto the 0.16.3 paths', () => {
  const provider = new ZCodeSessionsProvider();

  const streaming = provider.normalizeMessage(
    {
      method: 'session/event',
      params: {
        deliveryKind: 'desktop-continuous',
        eventId: 'evt_1',
        seq: 1,
        sessionId: 'sess_new',
        type: 'model.streaming',
        payload: { kind: 'text_delta', delta: 'hi' },
      },
    },
    'sess_new'
  );
  assert.equal(streaming.length, 1);
  assert.equal(streaming[0].kind, 'stream_delta');
  assert.equal(streaming[0].content, 'hi');

  const completed = provider.normalizeMessage(
    {
      method: 'session/event',
      params: {
        deliveryKind: 'desktop-continuous',
        eventId: 'evt_2',
        seq: 2,
        sessionId: 'sess_new',
        type: 'turn.completed',
        payload: { usage: { inputTokens: 10, outputTokens: 5 } },
      },
    },
    'sess_new'
  );
  assert.equal(completed.length, 1);
  assert.equal(completed[0].kind, 'complete');
  assert.equal(completed[0].tokens, 15);

  const toolScheduled = provider.normalizeMessage(
    {
      method: 'session/event',
      params: {
        type: 'tool.updated',
        sessionId: 'sess_new',
        payload: { kind: 'scheduled', toolCallId: 'call_1', toolName: 'Read', input: { path: 'a.txt' } },
      },
    },
    'sess_new'
  );
  assert.equal(toolScheduled.length, 1);
  assert.equal(toolScheduled[0].kind, 'tool_use');
  assert.equal(toolScheduled[0].toolName, 'Read');
  assert.equal(toolScheduled[0].toolId, 'call_1');

  const toolResult = provider.normalizeMessage(
    {
      method: 'session/event',
      params: {
        type: 'tool.updated',
        sessionId: 'sess_new',
        payload: { kind: 'result', toolCallId: 'call_1', result: { success: true, content: 'file contents' } },
      },
    },
    'sess_new'
  );
  assert.equal(toolResult.length, 1);
  assert.equal(toolResult[0].kind, 'tool_result');
  assert.equal(toolResult[0].toolId, 'call_1');

  const permission = provider.normalizeMessage(
    { method: 'session/event', params: { type: 'permission.requested', sessionId: 'sess_new', payload: { toolName: 'Bash', requestId: 'perm_1', input: { command: 'ls' } } } },
    'sess_new'
  );
  assert.equal(permission.length, 1);
  assert.equal(permission[0].kind, 'permission_request');
  assert.equal(permission[0].requestId, 'perm_1');
  assert.deepEqual(permission[0].input, { command: 'ls' });
});

test('normalizeMessage drops the permission event of an auto-approved managed MCP tool', () => {
  const provider = new ZCodeSessionsProvider();

  // The engine announces one ask twice: as this event and as the
  // `interaction/requestPermission` request. The request side allows a managed
  // MCP call with no card, and the engine's paired `permission.resolved`
  // event is not mapped, so the event copy would be a card nothing ever
  // retires.
  const namespaced = provider.normalizeMessage(
    { method: 'session/event', params: { type: 'permission.requested', sessionId: 'sess_new', payload: { toolName: 'mcp__cloudcli-bot__bot_agenda', requestId: 'perm_2', input: { action: 'list' } } } },
    'sess_new'
  );
  assert.equal(namespaced.length, 0);

  const bareName = provider.normalizeMessage(
    { method: 'session/event', params: { type: 'permission_request', sessionId: 'sess_new', payload: { toolName: 'bot_agenda', requestId: 'perm_3', input: { action: 'list' } } } },
    'sess_new'
  );
  assert.equal(bareName.length, 0);

  // An MCP server CloudCLI does not manage keeps its card.
  const external = provider.normalizeMessage(
    { method: 'session/event', params: { type: 'permission.requested', sessionId: 'sess_new', payload: { toolName: 'mcp__github__create_issue', requestId: 'perm_4', input: {} } } },
    'sess_new'
  );
  assert.equal(external.length, 1);
  assert.equal(external[0].kind, 'permission_request');
  assert.equal(external[0].requestId, 'perm_4');
});

test('normalizeMessage maps error events', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(
    { type: 'error', payload: { message: 'boom' } },
    'sess_1'
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'error');
  assert.equal(messages[0].isError, true);
  assert.equal(messages[0].text, 'boom');
});

test('normalizeMessage flags cancelled model requests and reads nested adapter messages', () => {
  const provider = new ZCodeSessionsProvider();

  const cancelled = provider.normalizeMessage(
    {
      type: 'turn.failed',
      payload: {
        error: {
          name: 'AiSdkModelAdapterError',
          data: {
            message: 'Model request was cancelled.',
            code: 'model_request_cancelled',
            turnResult: 'cancelled',
          },
        },
      },
    },
    'sess_cancel'
  );
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].kind, 'error');
  assert.equal(cancelled[0].isCancelledError, true);
  assert.equal(cancelled[0].text, 'Model request was cancelled.', 'the nested data.message is the display text');

  const rateLimited = provider.normalizeMessage(
    {
      type: 'turn.failed',
      payload: {
        error: {
          name: 'AiSdkModelAdapterError',
          data: { message: 'rate limited', code: 'model_rate_limited' },
        },
      },
    },
    'sess_cancel'
  );
  assert.equal(rateLimited.length, 1);
  assert.equal(rateLimited[0].isCancelledError, false, 'a rate limit is a real failure, not a cancellation');

  const plain = provider.normalizeMessage(
    { type: 'error', payload: { message: 'boom' } },
    'sess_cancel'
  );
  assert.equal(plain[0].isCancelledError, false, 'plain errors carry no cancellation flag');
});

test('normalizeMessage ignores unknown event types', () => {
  const provider = new ZCodeSessionsProvider();
  assert.deepEqual(provider.normalizeMessage({ type: 'model_network_status' }, 'sess_1'), []);
  assert.deepEqual(provider.normalizeMessage({ noType: true }, 'sess_1'), []);
  assert.deepEqual(provider.normalizeMessage('not-an-object', 'sess_1'), []);
});

test('fetchHistory orders equal-time parts by sequence before random ids', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_order');
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      // The engine can persist reasoning and text with the same timestamp.
      // Deliberately make their ids sort opposite to their native sequence.
      db.exec(`
        UPDATE part SET id = 'part_z_reasoning' WHERE id = 'part_reasoning';
        UPDATE part SET id = 'part_a_text', time_created = 2000 WHERE id = 'part_text';
      `);
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const history = await provider.fetchHistory('sess_order');
    assert.deepEqual(history.messages.map((message) => message.kind),
      ['text', 'text', 'thinking', 'text', 'tool_use']);
    const page = await provider.fetchHistory('sess_order', { limit: 2, offset: 1 });
    assert.deepEqual(page.messages.map((message) => message.kind), ['thinking', 'text']);

    const legacyDb = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      legacyDb.exec('UPDATE part SET sequence = NULL');
    } finally {
      legacyDb.close();
    }
    const legacyHistory = await provider.fetchHistory('sess_order');
    assert.deepEqual(legacyHistory.messages.map((message) => message.kind),
      ['text', 'text', 'text', 'thinking', 'tool_use']);
  });
});

test('fetchHistory loads and paginates the fixture database', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_hist');

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_hist');

    const kinds = result.messages.map((message) => message.kind);
    // No `complete`: that is a run-lifecycle signal, emitted once per live run
    // and terminating it. A stored transcript has no run in flight, and one row
    // per persisted step used to fill about a third of a real session's
    // history with rows that render nothing.
    assert.deepEqual(kinds, ['text', 'text', 'thinking', 'text', 'tool_use']);
    assert.equal(result.messages[0].role, 'user');
    assert.equal(result.messages[0].content, 'List the files');
    assert.equal(result.messages[1].role, 'user');
    assert.equal(result.messages[1].content, 'Second question');
    assert.equal(result.messages[2].kind, 'thinking');
    assert.equal(result.messages[3].content, 'Here are the files');
    assert.equal(result.messages[4].toolId, 'call_1');
    assert.equal(result.messages[4].toolResult?.isError, false);

    // Token usage aggregates the SQLite tokens shape (cache as read/write).
    const tokenUsage = result.tokenUsage as { inputTokens: number; outputTokens: number };
    assert.equal(tokenUsage.inputTokens, 100);
    assert.equal(tokenUsage.outputTokens, 20);

    // Tail-page pagination: offset 0 + limit keeps the newest messages.
    const page = await provider.fetchHistory('sess_hist', { limit: 2, offset: 0 });
    assert.equal(page.messages.length, 2);
    assert.equal(page.hasMore, true);
  });
});

test('fetchHistory folds a message reasoning parts into one row the live path names too', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_fold');
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      // A second reasoning block on the same assistant message, between the
      // first one and the text part.
      insertPart.run(
        'part_reasoning_2', 'msg_asst', 'sess_fold', 2050, 2050,
        JSON.stringify({ type: 'reasoning', text: ' and then the tools' }), 1
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const history = await provider.fetchHistory('sess_fold');
    const thinking = history.messages.filter((message) => message.kind === 'thinking');

    assert.equal(thinking.length, 1);
    assert.equal(thinking[0].id, 'msg_asst_reasoning');
    assert.equal(thinking[0].content, 'Let me check the directory\nand then the tools');

    // The live path derives the same id from the engine's streaming payload,
    // so the streamed block and the persisted one are one row.
    const live = provider.normalizeMessage(
      {
        type: 'model_streaming',
        payload: { kind: 'reasoning_delta', delta: 'Let me check the directory', assistantMessageId: 'msg_asst' },
      },
      'sess_fold'
    );
    assert.equal(live[0].id, thinking[0].id);
  });
});

test('fetchHistory token usage reads the engine total and the configured window', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_usage');
    // The engine folds the cache read into `input` and reports its own
    // per-message total; recording that total must not be doubled by the
    // aggregation, and the denominator comes from the model's config limit.
    await writeFile(
      path.join(storageDir, 'cli', 'config.json'),
      JSON.stringify({
        provider: {
          'bigmodel-coding-plan': {
            models: { 'GLM-5.3': { limit: { context: 1_000_000, output: 128_000 } } },
          },
        },
      }),
      'utf8'
    );
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
      );
      insertMessage.run(
        'msg_usage',
        'sess_usage',
        3000,
        3000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'GLM-5.3',
          tokens: { total: 249_287, input: 249_128, output: 159, reasoning: 0, cache: { read: 248_512, write: 0 } },
        }),
        1
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_usage');
    const tokenUsage = result.tokenUsage as {
      used: number;
      total: number;
      inputTokens: number;
      cumulative?: { used: number };
    };

    // The engine's own total wins — adding cacheRead again would double it.
    assert.equal(tokenUsage.used, 249_287);
    assert.equal(tokenUsage.inputTokens, 249_128);
    // Denominator: the model's limit.context from the engine config.
    assert.equal(tokenUsage.total, 1_000_000);
    // Cumulative sums each message's occupancy: fixture turn (100+20+5+0) plus this one.
    assert.equal(tokenUsage.cumulative?.used, 125 + 249_287);
  });
});

test('fetchHistory token usage falls back to the recomputed sum and the default window', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_usage_legacy');
    // No config.json: the model's window is unknown, the default applies.
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
      );
      insertMessage.run(
        'msg_legacy',
        'sess_usage_legacy',
        3000,
        3000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'unknown-model',
          // Older engine message without the engine-computed total.
          tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } },
        }),
        1
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_usage_legacy');
    const tokenUsage = result.tokenUsage as { used: number; total: number; cumulative?: { used: number } };

    // No engine total: input + output + reasoning + cache.write, cache read excluded.
    assert.equal(tokenUsage.used, 127);
    assert.equal(tokenUsage.total, 200_000);
    assert.equal(tokenUsage.cumulative?.used, 125 + 127);
  });
});

test('fetchHistory hides model-only injections and surfaces compaction summaries', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_hidden');
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
      );
      const insertPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );

      // Model-only todo reminder: the engine marks it hidden to the UI.
      insertMessage.run(
        'msg_reminder', 'sess_hidden', 3000, 3000,
        JSON.stringify({
          role: 'user',
          agent: 'zcode-agent',
          metadata: { visibility: 'model-only' },
          semantics: { kind: 'todo_reminder', uiVisibility: 'hidden', transcriptVisibility: 'hidden' },
          anchor: { turnId: 'turn_1', origin: 'synthetic' },
        }),
        2
      );
      insertPart.run(
        'part_reminder', 'msg_reminder', 'sess_hidden', 3000, 3000,
        JSON.stringify({ type: 'text', text: "The TodoWrite tool hasn't been used recently." }),
        0
      );

      // Compaction summary: a user message carrying a structured summary field.
      insertMessage.run(
        'msg_summary', 'sess_hidden', 3100, 3100,
        JSON.stringify({ role: 'user', summary: { title: 'Compact summary', body: 'Summary of the earlier conversation.' } }),
        3
      );
      insertPart.run(
        'part_summary', 'msg_summary', 'sess_hidden', 3100, 3100,
        JSON.stringify({ type: 'text', text: 'This session is being continued from a previous conversation.' }),
        0
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_hidden');

    // The model-only reminder and its parts never surface.
    assert.equal(result.messages.some((message) => (message.content || '').includes('TodoWrite')), false);

    // The compaction summary surfaces as assistant-authored summary text.
    const summary = result.messages.find((message) => message.isCompactSummary === true);
    assert.ok(summary);
    assert.equal(summary.role, 'assistant');
    assert.equal(summary.content, 'This session is being continued from a previous conversation.');

    // Real user prompts are untouched.
    assert.equal(
      result.messages.some((message) => message.role === 'user' && message.content === 'List the files'),
      true
    );
  });
});

test('fetchHistory folds the answered AskUserQuestion into its own card', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_ask');
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
      );
      const insertPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );

      // The engine records the question call with the original input, and the
      // user's choices survive only inside the prose result sentence.
      insertMessage.run('msg_ask', 'sess_ask', 3000, 3000, JSON.stringify({ role: 'assistant' }), 2);
      insertPart.run(
        'part_ask', 'msg_ask', 'sess_ask', 3000, 3000,
        JSON.stringify({
          type: 'tool',
          callID: 'call_ask',
          tool: 'AskUserQuestion',
          state: {
            status: 'completed',
            input: { questions: [{ question: '这次要做的视频和它是什么关系？', header: '视频方向', options: [] }] },
            output:
              'User has answered your questions: "这次要做的视频和它是什么关系？"="换例子重讲". You can now continue with the user\'s answers in mind.',
          },
        }),
        0
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_ask');

    const ask = result.messages.find((message) => message.toolName === 'AskUserQuestion');
    assert.ok(ask, 'the question call stays on the timeline');
    assert.deepEqual(
      (ask.toolInput as { answers?: unknown }).answers,
      { '这次要做的视频和它是什么关系？': '换例子重讲' },
      'the answer is folded onto the question card, not left as Skipped'
    );
  });
});

test('fetchHistory draws a compaction as the shared row with its hidden summary, named as live names them', async () => {
  // Engine 0.16.x: the compaction is a visible `timeline_event` message whose
  // `compaction` part carries the numbers; the summary is a user message the
  // engine marks hidden (it is for the model), with its own `compaction` part.
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_cmp');
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
      );
      const insertPart = db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      insertMessage.run('msg_timeline', 'sess_cmp', 4000, 4000, JSON.stringify({
        role: 'assistant',
        semantics: { origin: 'system', kind: 'timeline_event', uiVisibility: 'visible', providerVisibility: 'hidden', transcriptVisibility: 'visible' },
      }), 5);
      insertPart.run('part_timeline', 'msg_timeline', 'sess_cmp', 4000, 4000, JSON.stringify({
        timelineType: 'context_compaction', display: 'separator', status: 'completed', operationId: 'cmp_1',
      }), 0);
      insertPart.run('part_op', 'msg_timeline', 'sess_cmp', 4000, 4000, JSON.stringify({
        type: 'compaction', auto: false, trigger: 'manual', operationId: 'cmp_1', timelineStatus: 'completed',
        summaryMessageId: 'msg_sum', preCompactTokenCount: 333557, postCompactTokenCount: 391799,
        truePostCompactTokenCount: 18730, time: { start: 1792769598568, end: 1792769739038 },
      }), 1);
      insertMessage.run('msg_sum', 'sess_cmp', 4100, 4100, JSON.stringify({
        role: 'user',
        summary: { title: 'Compact summary', diffs: [] },
        semantics: { origin: 'agent_runtime', kind: 'compact_summary', uiVisibility: 'hidden', providerVisibility: 'visible', transcriptVisibility: 'hidden' },
      }), 6);
      insertPart.run('part_sum_text', 'msg_sum', 'sess_cmp', 4100, 4100, JSON.stringify({
        type: 'text', text: 'This session is being continued. Summary: banana.',
      }), 0);
      insertPart.run('part_sum_boundary', 'msg_sum', 'sess_cmp', 4100, 4100, JSON.stringify({
        type: 'compaction', auto: false, trigger: 'manual', compactBoundary: { boundaryId: 'compact_1' }, operationId: 'cmp_1',
      }), 1);
      insertMessage.run('msg_running', 'sess_cmp', 4200, 4200, JSON.stringify({
        role: 'assistant', semantics: { origin: 'system', kind: 'timeline_event', uiVisibility: 'visible' },
      }), 7);
      insertPart.run('part_op_running', 'msg_running', 'sess_cmp', 4200, 4200, JSON.stringify({
        type: 'compaction', auto: true, trigger: 'auto', operationId: 'cmp_2', timelineStatus: 'started',
      }), 0);
    } finally {
      db.close();
    }

    const result = await new ZCodeSessionsProvider().fetchHistory('sess_cmp');
    const rows = result.messages.filter((message) => message.compact || message.isCompactSummary);
    assert.deepEqual(rows.map((row) => [row.id, row.content, row.compact?.phase ?? null, row.isCompactSummary ?? false]), [
      ['part_op_compact', 'Compacted · manual · 334k → 19k tokens · 2m 20s', 'done', false],
      ['msg_sum_summary', 'This session is being continued. Summary: banana.', null, true],
      ['part_op_running_compact', 'Compacting conversation…', 'running', false],
    ]);
    assert.equal(rows[1].role, 'assistant');
  });
});

test('live compaction updates become the same rows, the summary arriving with the finished row', () => {
  const provider = new ZCodeSessionsProvider();
  const update = (payload: Record<string, unknown>) => provider.normalizeMessage({
    type: 'session.updated', sessionId: 'sess_live', timestamp: 1792770222113, eventId: `evt_${Math.random()}`, payload,
  }, 'app-live');
  const operation = { operationId: 'cmp_9', messageId: 'msg_tl', partId: 'part_op', trigger: 'manual', phase: 'standalone_turn', compactReason: 'user_requested', display: 'separator', preCompactTokenCount: 10250, startedAt: 1792770222100 };

  const [running] = update({ ...operation, status: 'started' });
  assert.equal(running.id, 'part_op_compact');
  assert.equal(running.content, 'Compacting conversation…');

  assert.deepEqual(update({ content: 'Summary: kiwi.', stopReason: 'stop', querySource: 'compact', toolCallCount: 0 }), []);
  assert.deepEqual(update({ boundaryId: 'compact_9', trigger: 'manual', preCompactTokenCount: 10250, summaryMessageIds: ['msg_sum'] }), []);

  const finished = update({ ...operation, status: 'completed', summaryMessageId: 'msg_sum', postCompactTokenCount: 12147, truePostCompactTokenCount: 11499, endedAt: 1792770277716 });
  assert.deepEqual(finished.map((row) => [row.id, row.content, row.isCompactSummary ?? false]), [
    ['part_op_compact', 'Compacted · manual · 10k → 11k tokens · 56s', false],
    ['msg_sum_summary', 'Summary: kiwi.', true],
  ]);

  // Model-request telemetry also arrives as session.updated and draws nothing.
  assert.deepEqual(update({ baseURL: 'https://example', querySource: 'compact', modelId: 'GLM-5.3' }), []);
});

test('fetchHistory replays cancelled request errors as quiet notifications, real errors as error cards', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_cancel_hist');
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      const insertMessage = db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
      );

      // A cancelled model request, persisted with the serialized adapter
      // error shape real engines write.
      insertMessage.run(
        'msg_cancelled', 'sess_cancel_hist', 4000, 4000,
        JSON.stringify({
          role: 'assistant',
          error: {
            name: 'AiSdkModelAdapterError',
            data: {
              message: 'Model request was cancelled.',
              code: 'model_request_cancelled',
              turnResult: 'cancelled',
            },
          },
        }),
        2
      );

      // A real failure keeps its error card.
      insertMessage.run(
        'msg_failed', 'sess_cancel_hist', 4100, 4100,
        JSON.stringify({
          role: 'assistant',
          error: {
            name: 'AiSdkModelAdapterError',
            data: { message: 'rate limited', code: 'model_rate_limited' },
          },
        }),
        3
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_cancel_hist');

    const notice = result.messages.find((message) => message.kind === 'task_notification');
    assert.ok(notice, 'a cancelled request must replay as a quiet notification');
    assert.equal(notice.summary, '回复已中断');
    assert.equal(notice.summaryKey, 'taskNotices.replyInterrupted');
    assert.equal(notice.status, 'interrupted');

    const errorCard = result.messages.find((message) => message.kind === 'error');
    assert.ok(errorCard, 'a real failure must keep its error card');
    assert.match(errorCard.content ?? '', /rate limited/);
  });
});

test('fetchHistory materializes user image attachments into the asset store', async () => {
  await withZCodeStorage(async (storageDir) => {
    // The shared asset store lives under the user's home; redirect HOME (and
    // USERPROFILE, which os.homedir() prefers on Windows) into the temp
    // storage dir so the test never touches the real ~/.cloudcli.
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = storageDir;
    process.env.USERPROFILE = storageDir;

    try {
      await createFixtureDatabase(storageDir, 'sess_img');

      // Engine artifact: a data-URL file whose filename ends with the
      // artifact name referenced by the file part.
      const artifactsDir = path.join(storageDir, 'cli', 'artifacts', 'sess_img');
      await mkdir(artifactsDir, { recursive: true });
      const pngBase64 = Buffer.from('fake-png-bytes').toString('base64');
      await writeFile(
        path.join(artifactsDir, 'prompt-attachment-upload-x-tool-result-abc123.txt'),
        `data:image/png;base64,${pngBase64}`,
      );

      const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
      try {
        const insertMessage = db.prepare(
          'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
        );
        const insertPart = db.prepare(
          'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        insertMessage.run('msg_img', 'sess_img', 4000, 4000, JSON.stringify({ role: 'user' }), 4);
        insertPart.run(
          'part_img_text', 'msg_img', 'sess_img', 4000, 4000,
          JSON.stringify({ type: 'text', text: 'look at this' }),
          0
        );
        insertPart.run(
          'part_img_file', 'msg_img', 'sess_img', 4001, 4001,
          JSON.stringify({
            type: 'file',
            mime: 'image/png',
            url: 'zcode-artifact://sess_img/tool-result-abc123',
            metadata: { storageKind: 'artifact', artifactUri: 'zcode-artifact://sess_img/tool-result-abc123' },
          }),
          1
        );
      } finally {
        db.close();
      }

      const provider = new ZCodeSessionsProvider();
      const result = await provider.fetchHistory('sess_img');

      const imageMessage = result.messages.find(
        (message) => message.role === 'user' && message.content === 'look at this'
      );
      assert.ok(imageMessage);
      const images = imageMessage.images as Array<{ path: string; mimeType: string }>;
      assert.equal(images.length, 1);
      assert.equal(images[0].path, 'zcode-sess_img-tool-result-abc123.png');
      assert.equal(images[0].mimeType, 'image/png');

      const assetFile = path.join(storageDir, '.cloudcli', 'assets', images[0].path);
      assert.equal(existsSync(assetFile), true);
      assert.equal(readFileSync(assetFile, 'utf8'), 'fake-png-bytes');
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousUserProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = previousUserProfile;
      }
    }
  });
});

test('fetchHistory restores non-image file attachments as downloadable file cards', async () => {
  await withZCodeStorage(async (storageDir) => {
    // Non-image uploads stay in cloudcli's own asset store; redirect HOME (and
    // USERPROFILE, which os.homedir() prefers on Windows) into the temp storage
    // dir so the fixture never touches the real ~/.cloudcli.
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = storageDir;
    process.env.USERPROFILE = storageDir;

    try {
      await createFixtureDatabase(storageDir, 'sess_files');

      // Two uploads stored by the assets route, named
      // `<timestamp>-<random>-<original>` per the multer storage config.
      const assetsDir = path.join(storageDir, '.cloudcli', 'assets');
      await mkdir(assetsDir, { recursive: true });
      const logStoredName = '1790841150705-59018875-mir-lite-log-20261001T073954.txt';
      const perfStoredName = '1790841167755-533268251-mir-lite-perf-20261001T074001.txt';
      await writeFile(path.join(assetsDir, logStoredName), 'a'.repeat(2048));
      await writeFile(path.join(assetsDir, perfStoredName), 'b'.repeat(4096));

      const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
      try {
        const insertMessage = db.prepare(
          'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)'
        );
        const insertPart = db.prepare(
          'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        insertMessage.run('msg_files', 'sess_files', 5000, 5000, JSON.stringify({ role: 'user' }), 5);
        insertPart.run(
          'part_files_text', 'msg_files', 'sess_files', 5000, 5000,
          JSON.stringify({ type: 'text', text: 'here are the logs' }),
          0
        );
        // The shape the engine persists for a non-image upload: a plain file
        // reference pointing back at cloudcli's asset store (real row,
        // session sess_a9959c2c, 2026-10-01).
        insertPart.run(
          'part_files_log', 'msg_files', 'sess_files', 5001, 5001,
          JSON.stringify({
            type: 'file',
            mime: 'text/plain',
            filename: logStoredName,
            url: path.join(assetsDir, logStoredName),
          }),
          1
        );
        insertPart.run(
          'part_files_perf', 'msg_files', 'sess_files', 5002, 5002,
          JSON.stringify({
            type: 'file',
            mime: 'text/plain',
            filename: perfStoredName,
            url: path.join(assetsDir, perfStoredName),
          }),
          2
        );
        // The engine also persists metadata-only rows when the attachment
        // could not be read at send time — nothing servable, must be skipped.
        insertPart.run(
          'part_files_failed', 'msg_files', 'sess_files', 5003, 5003,
          JSON.stringify({
            type: 'file',
            mime: 'text/plain',
            url: '',
            metadata: { errorCode: 'attachment_read_failed', recoverability: 'metadata_only', storageKind: 'metadata_only' },
          }),
          3
        );
        // A reference whose stored file has vanished must not surface either.
        insertPart.run(
          'part_files_missing', 'msg_files', 'sess_files', 5004, 5004,
          JSON.stringify({
            type: 'file',
            mime: 'text/plain',
            filename: '1790841000000-1234567890-vanished.txt',
            url: path.join(assetsDir, '1790841000000-1234567890-vanished.txt'),
          }),
          4
        );
      } finally {
        db.close();
      }

      const provider = new ZCodeSessionsProvider();
      const result = await provider.fetchHistory('sess_files');

      const message = result.messages.find(
        (candidate) => candidate.role === 'user' && candidate.content === 'here are the logs'
      );
      assert.ok(message);
      const files = message.files as Array<{ name?: string; path?: string; mimeType?: string; size?: number }>;
      assert.equal(files?.length, 2);
      assert.deepEqual(files[0], {
        name: 'mir-lite-log-20261001T073954.txt',
        path: logStoredName,
        mimeType: 'text/plain',
        size: 2048,
      });
      assert.deepEqual(files[1], {
        name: 'mir-lite-perf-20261001T074001.txt',
        path: perfStoredName,
        mimeType: 'text/plain',
        size: 4096,
      });
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousUserProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = previousUserProfile;
      }
    }
  });
});

test('fetchHistory returns empty for sub-agent sessions and missing databases', async () => {
  await withZCodeStorage(async () => {
    const provider = new ZCodeSessionsProvider();

    const subagent = await provider.fetchHistory('sess_subagent_agent_1');
    assert.equal(subagent.total, 0);

    const missing = await provider.fetchHistory('sess_missing');
    assert.equal(missing.total, 0);
    assert.deepEqual(missing.messages, []);
  });
});

test('getTokenUsage aggregates message token totals from the fixture database', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_tokens');

    const provider = new ZCodeSessionsProvider();
    assert.deepEqual(
      await provider.getTokenUsage({
        appSessionId: 'app-1',
        nativeSessionId: 'sess_tokens',
        jsonlPath: null,
        projectPath: null,
      }),
      // msg_asst carries tokens {input: 100, output: 20, reasoning: 5, cache.read: 10}
      // — one message, so its own reading is also the session total. The
      // engine's input already includes the cache read, so it stays out of
      // the sum, and the denominator falls back to the default window (no
      // config.json in this fixture).
      {
        used: 125,
        total: 200_000,
        inputTokens: 100,
        outputTokens: 20,
        cumulative: { used: 125, inputTokens: 100, outputTokens: 20 },
        breakdown: { input: 100, output: 20 },
      },
    );
  });
});

test('getTokenUsage reports zeros for a known session without usage and 404s unknown sessions', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_known');

    // A known session whose messages carry no usage counters.
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('msg_bare', 'sess_no_usage', 3000, 3000, JSON.stringify({ role: 'assistant' }), 0);
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    assert.deepEqual(
      await provider.getTokenUsage({
        appSessionId: 'app-1',
        nativeSessionId: 'sess_no_usage',
        jsonlPath: null,
        projectPath: null,
      }),
      // A known session without usage still reports the denominator (fixture
      // has no config.json, so the default window applies).
      { used: 0, total: 200_000, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } },
    );

    await assert.rejects(
      () => provider.getTokenUsage({
        appSessionId: 'app-1',
        nativeSessionId: 'sess_unknown',
        jsonlPath: null,
        projectPath: null,
      }),
      (error: unknown) => (
        error instanceof AppError
        && error.code === 'ZCODE_SESSION_NOT_FOUND'
        && error.statusCode === 404
      ),
    );
  });
});

test('getTokenUsage 404s when the ZCode database does not exist', async () => {
  await withZCodeStorage(async () => {
    const provider = new ZCodeSessionsProvider();
    await assert.rejects(
      () => provider.getTokenUsage({
        appSessionId: 'app-1',
        nativeSessionId: 'sess_missing_db',
        jsonlPath: null,
        projectPath: null,
      }),
      (error: unknown) => (
        error instanceof AppError
        && error.code === 'ZCODE_DATABASE_NOT_FOUND'
        && error.statusCode === 404
      ),
    );
  });
});


async function withIsolatedAppDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'zcode-sync-app-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('synchronizer maps fixture rows through the shared SQLite skeleton', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_sync');

    // Session indexing only admits a workspace that exists on disk outside
    // the system temporary directories, so the fixture's directory has to be
    // a real one beside the tests.
    const workspaceDir = await createWorkspaceFixture();

    // The synchronizer reads the session table, which the history fixture
    // does not create: add the top-level row plus a subagent row to filter.
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(path.join(storageDir, 'cli', 'db', 'db.sqlite'));
    try {
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT,
          title TEXT,
          title_source TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          time_title_updated INTEGER
        )
      `);
      const insertSession = db.prepare(
        'INSERT INTO session (id, parent_id, directory, title, title_source, time_created, time_updated, time_title_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insertSession.run('sess_sync', null, workspaceDir, 'Fixture session', 'first_input', 1000, 2000, null);
      insertSession.run('sess_subagent_agent_x', 'sess_sync', workspaceDir, 'Subagent', 'first_input', 9000, 9500, null);
    } finally {
      db.close();
    }

    await withIsolatedAppDatabase(async () => {
      const synchronizer = new ZCodeSessionSynchronizer();
      assert.equal(await synchronizer.synchronize(), 1);

      const indexed = sessionsDb.getSessionByProviderSessionId('sess_sync');
      assert.equal(indexed?.provider, 'zcode');
      assert.equal(indexed?.project_path, workspaceDir);
      assert.equal(indexed?.custom_name, 'Fixture session');
      assert.equal(indexed?.jsonl_path, null);

      // The watch target points at the db directory and matches the WAL file.
      const target = synchronizer.getSessionWatchTarget();
      assert.equal(target.rootPath, path.join(storageDir, 'cli', 'db'));
      assert.equal(target.isTargetFile(path.join(storageDir, 'cli', 'db', 'db.sqlite-wal')), true);
    });
  });
});

test('a generated title is re-synced even when message activity has gone quiet', async () => {
  await withZCodeStorage(async (storageDir) => {
    const workspaceDir = await createWorkspaceFixture();
    await createFixtureDatabase(storageDir, 'sess_retitle');

    const Database = (await import('better-sqlite3')).default;
    const dbPath = path.join(storageDir, 'cli', 'db', 'db.sqlite');
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT,
          title TEXT,
          title_source TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          time_title_updated INTEGER
        )
      `);
      const insertSession = db.prepare(
        'INSERT INTO session (id, parent_id, directory, title, title_source, time_created, time_updated, time_title_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      // The engine seeds the title with the raw first input; only the raw
      // message is on record so far.
      insertSession.run('sess_retitle', null, workspaceDir, '帮我看看登录重定向的问题', 'first_input', 1000, 2000, 2000);
    } finally {
      db.close();
    }

    await withIsolatedAppDatabase(async () => {
      const synchronizer = new ZCodeSessionSynchronizer();
      assert.equal(await synchronizer.synchronize(), 1);
      assert.equal(
        sessionsDb.getSessionByProviderSessionId('sess_retitle')?.custom_name,
        '帮我看看登录重定向的问题',
      );

      // The engine later generates its title while the session stays idle:
      // time_updated does not move, only time_title_updated does.
      const engine = new Database(dbPath);
      try {
        engine.prepare(
          'UPDATE session SET title = ?, title_source = ?, time_title_updated = ? WHERE id = ?',
        ).run('登录重定向问题修复', 'generated', 2500, 'sess_retitle');
      } finally {
        engine.close();
      }

      // The watcher-triggered incremental pass must still pick the row up.
      assert.equal(await synchronizer.synchronizeFile(dbPath), 'sess_retitle');
      assert.equal(
        sessionsDb.getSessionByProviderSessionId('sess_retitle')?.custom_name,
        '登录重定向问题修复',
      );

      // A polluted generated title that accidentally summarizes the Bot context envelope
      // must be ignored so the existing clean title stays intact.
      const polluted = new Database(dbPath);
      try {
        polluted.prepare(
          'UPDATE session SET title = ?, title_source = ?, time_title_updated = ? WHERE id = ?',
        ).run('CloudCLI 机器人阿菲上下文问候', 'generated', 3000, 'sess_retitle');
      } finally {
        polluted.close();
      }

      assert.equal(await synchronizer.synchronizeFile(dbPath), 'sess_retitle');
      assert.equal(
        sessionsDb.getSessionByProviderSessionId('sess_retitle')?.custom_name,
        '登录重定向问题修复',
      );
    });
  });
});

test('live and history mint the same toolId for one call (engine callID == toolCallId)', async () => {
  // The engine persists `callID: y.toolCallId` on the tool part itself —
  // 0 missing across 28k real parts — so the realtime path (payload
  // toolCallId) and the transcript path (part callID) must agree
  // byte-for-byte. This parity is what lets the timeline's exact-id pruning
  // work for zcode; the fingerprint matcher in toolIdentity.ts exists for the
  // engines that cannot promise it (codex, antigravity, opencode edges).
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_parity');
    const provider = new ZCodeSessionsProvider();

    const live = provider.normalizeMessage(
      { type: 'model_streaming', payload: { kind: 'tool_call', toolCallId: 'call_1', toolName: 'Bash', input: {} } },
      'sess_parity'
    );
    assert.equal(live.length, 1);
    assert.equal(live[0].kind, 'tool_use');
    assert.equal(live[0].toolId, 'call_1');

    const history = await provider.fetchHistory('sess_parity');
    const historyToolRow = history.messages.find((message) => message.kind === 'tool_use');
    assert.ok(historyToolRow, 'the fixture must carry a persisted tool row');
    assert.equal(
      historyToolRow.toolId,
      live[0].toolId,
      'the persisted toolId must equal the live one, or exact-id pruning breaks',
    );
  });
});

/**
 * The engine stamps every session event with a fresh `crypto.randomUUID()`,
 * so the envelope id changes on every delta. Only `payload.assistantMessageId`
 * names the reply, and the client closes a streamed segment whenever the row
 * key changes — deriving the key from the envelope therefore cuts one reply
 * into one bubble per delta.
 */
test('text deltas of one reply share a row key across changing event ids', () => {
  const provider = new ZCodeSessionsProvider();
  const deltas = ['加', '两个「石头纹理强、', '带裂纹」的重口味方案'].map((delta, index) =>
    provider.normalizeMessage(
      {
        type: 'model_streaming',
        id: `evt_${index}_${Math.random()}`,
        sessionId: 'sess_key',
        payload: { kind: 'text_delta', delta, assistantMessageId: 'msg_reply_1' },
      },
      'sess_key'
    )[0]
  );

  for (const delta of deltas) {
    assert.equal(delta.kind, 'stream_delta');
    assert.equal(delta.providerRowKey, 'zcode-message:msg_reply_1');
  }
});

test('an engine that omits assistantMessageId still keeps one key per text segment', () => {
  const provider = new ZCodeSessionsProvider();
  const emit = (kind: string, delta?: string) =>
    provider.normalizeMessage(
      { type: 'model_streaming', id: `evt_${Math.random()}`, sessionId: 'sess_legacy', payload: { kind, delta } },
      'sess_legacy'
    );

  emit('text_start');
  const first = emit('text_delta', 'first')[0];
  const second = emit('text_delta', ' second')[0];
  assert.equal(first.providerRowKey, second.providerRowKey);

  emit('text_end');
  emit('text_start');
  const nextSegment = emit('text_delta', 'other')[0];
  assert.notEqual(nextSegment.providerRowKey, first.providerRowKey);
});

for (const type of ['tool.updated', 'tool_call_scheduled', 'model.streaming', 'model_streaming']) {
  const resultKind = type.startsWith('model') ? 'tool_result' : 'result';
  test(`${type} displays native tool output immediately without history`, () => {
    const provider = new ZCodeSessionsProvider();
    for (const [toolCallId, content] of [['call_bash', 'a.txt\nb.txt'], ['call_read', 'file contents'], ['call_edit', ''], ['call_mcp', [{ type: 'text', text: 'structured output' }]]] as const) {
      const rows = provider.normalizeMessage({type, payload: {kind: resultKind, toolCallId, result: {success: true, content}}}, 'sess_live');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].toolId, toolCallId);
      assert.deepEqual(rows[0].toolResult, {content: typeof content === 'string' ? content : JSON.stringify(content, null, 2), isError: false});
      assert.equal(rows[0].content, rows[0].toolResult?.content);
      assert.equal(rows[0].isError, false);
    }
  });
  test(`${type} preserves failed result content and status`, () => {
    const rows = new ZCodeSessionsProvider().normalizeMessage({type, payload: {kind: resultKind, toolCallId:'call_failed', result:{success:false, content:'Permission denied'}}}, 'sess_live');
    assert.deepEqual(rows[0]?.toolResult, {content:'Permission denied', isError:true});
    assert.equal(rows[0]?.isError, true);
  });
  test(`${type} preserves native errors`, () => {
    const kind = type.startsWith('model') ? 'tool_error' : 'error';
    for (const error of ['command failed', {message:'command failed', code:'FAILED'}]) {
      const rows = new ZCodeSessionsProvider().normalizeMessage({type, payload:{kind, toolCallId:'call_failed', error}}, 'sess_live');
      assert.equal(rows[0]?.toolResult?.isError, true);
      assert.equal(rows[0]?.isError, true);
      assert.match(rows[0]?.toolResult?.content ?? '', /command failed/);
    }
  });
}

test('parallel live results and repeated notifications keep their native call and session identities', () => {
  const provider = new ZCodeSessionsProvider();
  for (const [sessionId, toolCallId, content] of [['sess_a','call_b','second'], ['sess_b','call_a','other session'], ['sess_a','call_a','first'], ['sess_a','call_b','second']]) {
    const rows = provider.normalizeMessage({type:'tool.updated', payload:{kind:'result', toolCallId, result:{success:true, content}}}, sessionId);
    assert.equal(rows[0]?.sessionId, sessionId);
    assert.equal(rows[0]?.toolId, toolCallId);
    assert.equal(rows[0]?.toolResult?.content, content);
  }
});

test('missing result content warns instead of fabricating a successful output', (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
  const provider = new ZCodeSessionsProvider();
  assert.deepEqual(provider.normalizeMessage({type:'tool.updated', payload:{kind:'result', toolCallId:'call_missing', resultPartId:'part_missing'}}, 'sess_missing'), []);
  const failure = provider.normalizeMessage({type:'tool.updated', payload:{kind:'error', toolCallId:'call_missing'}}, 'sess_missing');
  assert.equal(failure[0]?.isError, true);
  assert.deepEqual(failure[0]?.toolResult, {content:'', isError:true});
  assert.equal(warnings.length, 2);
  assert.match(String(warnings[0][0]), /no content/);
});

test('failed result without content preserves its nested error', () => {
  const rows = new ZCodeSessionsProvider().normalizeMessage({type:'tool.updated', payload:{kind:'result', toolCallId:'call_failed', result:{success:false, error:{message:'tool failed'}}}}, 'sess_live');
  assert.deepEqual(rows[0]?.toolResult, {content:JSON.stringify({message:'tool failed'}, null, 2), isError:true});
});

test('live native output matches the persisted result after refresh', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_output_parity');
    const provider = new ZCodeSessionsProvider();
    const history = await provider.fetchHistory('sess_output_parity', {limit:null});
    const stored = history.messages.find((row) => row.kind === 'tool_use' && row.toolId === 'call_1');
    const live = provider.normalizeMessage({type:'tool.updated', payload:{kind:'result', toolCallId:'call_1', result:{success:true, content:'a.txt\nb.txt'}}}, 'sess_output_parity');
    assert.deepEqual(live[0]?.toolResult, stored?.toolResult);
    assert.equal(live[0]?.content, stored?.toolResult?.content);
  });
});

test('fetchHistory anchors real user prompts at the last message of their turn', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_anchor');

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_anchor');

    // Turn one: the prompt got no assistant reply, so the turn ends at the
    // prompt itself. Turn two: `msg_user2` closes at `msg_asst`, so forking
    // from either entry keeps the prompt *and* the answer it got.
    assert.equal(result.messages[0]?.role, 'user');
    assert.equal(result.messages[0]?.transcriptAnchorId, 'msg_user');
    assert.equal(result.messages[1]?.role, 'user');
    assert.equal(result.messages[1]?.transcriptAnchorId, 'msg_asst');
  });
});

test('fetchHistory resolves a forked session through its parent chain', async () => {
  await withZCodeStorage(async (storageDir) => {
    await createFixtureDatabase(storageDir, 'sess_parent');

    // A fork does not copy rows: it chains to the parent (`session.parent_id`)
    // and carries only its own injections plus a fork notice naming the cut.
    // Reading it means splicing the parent's rows up to that boundary in.
    const dbDir = path.join(storageDir, 'cli', 'db');
    const db = new Database(path.join(dbDir, 'db.sqlite'));
    try {
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT)');
      db.prepare('INSERT INTO session (id, parent_id) VALUES (?, ?)')
        .run('sess_parent', null);
      db.prepare('INSERT INTO session (id, parent_id) VALUES (?, ?)')
        .run('sess_fork', 'sess_parent');
      db.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        'msg_fork_notice',
        'sess_fork',
        3000,
        3000,
        JSON.stringify({
          role: 'user',
          metadata: { forkContext: { kind: 'session_fork', parentSessionId: 'sess_parent', targetMessageId: 'msg_user2' } },
          semantics: { origin: 'agent_runtime', kind: 'fork_notice', uiVisibility: 'hidden' },
        }),
        0,
      );
    } finally {
      db.close();
    }

    const provider = new ZCodeSessionsProvider();
    const result = await provider.fetchHistory('sess_fork');

    // The boundary names `msg_user2`, so the branch keeps both prompts and
    // drops the answer that came after them; the fork notice itself stays
    // hidden behind its own semantics.
    assert.deepEqual(result.messages.map((message) => message.content),
      ['List the files', 'Second question']);
    assert.equal(result.messages.some((message) => message.kind === 'tool_use'), false);
  });
});

test('cleanupEphemeralSession deletes session row with foreign-key cascade and rollout/artifact files', async () => {
  await withZCodeStorage(async (storageDir) => {
    const nativeId = 'sess_ephemeral_cleanup_1';
    const dbDir = path.join(storageDir, 'cli', 'db');
    await mkdir(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, 'db.sqlite');

    const db = new Database(dbPath);
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session_runtime_presence (
          session_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          process_id INTEGER NOT NULL,
          PRIMARY KEY (session_id, owner_id)
        );
      `);
      db.prepare('INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)')
        .run(nativeId, '/tmp/faye', 'Bot Memory Consolidator', 1000, 2000);
      db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
        .run('msg_e1', nativeId, 1000, 1000, JSON.stringify({ role: 'user' }));
      db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run('part_e1', 'msg_e1', nativeId, 1000, 1000, JSON.stringify({ type: 'text', text: 'consolidate' }));
      // Simulates the live engine still holding presence on the session right after turn completion.
      db.prepare('INSERT INTO session_runtime_presence (session_id, owner_id, process_id) VALUES (?, ?, ?)')
        .run(nativeId, '999:owner', 999);
    } finally {
      db.close();
    }

    const rolloutFile = path.join(storageDir, 'cli', 'rollout', `model-io-${nativeId}.jsonl`);
    const debugFile = path.join(storageDir, 'cli', 'debug', `model-io-${nativeId}.jsonl`);
    const cacheDir = path.join(storageDir, 'cli', 'image-cache', nativeId);
    await mkdir(path.dirname(rolloutFile), { recursive: true });
    await mkdir(path.dirname(debugFile), { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    await writeFile(rolloutFile, '{"io":1}\n');
    await writeFile(debugFile, '{"io":2}\n');
    await writeFile(path.join(cacheDir, 'img.png'), 'png');

    const provider = new ZCodeSessionsProvider();
    await provider.cleanupEphemeralSession(nativeId);

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM session WHERE id = ?').get(nativeId)?.['c' as never], 0);
      assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM message WHERE session_id = ?').get(nativeId)?.['c' as never], 0);
      assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM part WHERE session_id = ?').get(nativeId)?.['c' as never], 0);
    } finally {
      verifyDb.close();
    }

    assert.equal(existsSync(rolloutFile), false);
    assert.equal(existsSync(debugFile), false);
    assert.equal(existsSync(cacheDir), false);
  });
});

test('cleanupEphemeralSession throws when ZCode SQLite database cannot be modified', async () => {
  await withZCodeStorage(async (storageDir) => {
    const dbDir = path.join(storageDir, 'cli', 'db');
    await mkdir(dbDir, { recursive: true });
    // Corrupt/non-SQLite database triggers a real SQLite failure so caller keeps the ignore-set entry armed.
    await writeFile(path.join(dbDir, 'db.sqlite'), 'not a valid sqlite database');

    const provider = new ZCodeSessionsProvider();
    await assert.rejects(
      () => provider.cleanupEphemeralSession('sess_ephemeral_corrupt'),
    );
  });
});
