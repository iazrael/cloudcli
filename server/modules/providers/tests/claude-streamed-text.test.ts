import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { abortClaudeSDKSession, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

const NATIVE_ID = 'native-streamed-session';

const pause = (milliseconds: number) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });
const flushed = () => pause(120);

const streamEvent = (event: Record<string, unknown>, parentToolUseId: string | null = null) => ({
  type: 'stream_event', session_id: NATIVE_ID, parent_tool_use_id: parentToolUseId, event,
});
const messageStart = () => streamEvent({ type: 'message_start', message: {} });
const piece = (text: string, parentToolUseId: string | null = null) => (
  streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parentToolUseId)
);
const wholeText = (text: string, uuid: string) => ({
  type: 'assistant', session_id: NATIVE_ID, uuid, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });

type Step = Record<string, unknown> | (() => Promise<unknown>);

async function runScript(steps: Step[], options: Record<string, unknown> = { streamsText: true }) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-streamed-text-'));
  const sent: NormalizedMessage[] = [];
  let sdkOptions: Record<string, unknown> = {};
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = (input) => {
    sdkOptions = (input as unknown as { options: Record<string, unknown> }).options;
    const messages = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: NATIVE_ID };
      for (const step of steps) {
        if (typeof step === 'function') {
          await step();
        } else {
          yield step;
        }
      }
    })();
    return Object.assign(messages, { interrupt: async () => {}, stopTask: async () => {} });
  };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });

  try {
    await queryClaudeSDK('hello', { sessionId: 'app-streamed-session', cwd, ...options }, {
      send: (message: NormalizedMessage) => { sent.push(message); },
      userId: null,
    } as never, {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
      normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
      createQuery,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }

  return {
    sdkOptions,
    shown: sent
      .filter((message) => message.kind === 'stream_delta' || message.kind === 'text')
      .map(({ kind, content, replacesStreamedText, startsStreamedText }) => (
        [kind, content, ...(replacesStreamedText ? ['replaces'] : []), ...(startsStreamedText ? ['starts'] : [])]
      )),
  };
}

test('a reply is sent while it is written, then whole in place of the pieces', async () => {
  const { shown, sdkOptions } = await runScript([
    messageStart(), piece('Let '), piece('me '), flushed, piece('check.'), flushed,
    wholeText('Let me check.', 'row-1'),
    messageStart(), piece('Done.'), wholeText('Done.', 'row-2'), flushed,
    messageStart(), piece('Then '), flushed, piece('this.'), flushed, wholeText('Then this.', 'row-4'),
    wholeText('Bye.', 'row-3'),
    result(),
  ]);

  assert.equal(sdkOptions.includePartialMessages, true);
  assert.deepEqual(shown, [
    ['stream_delta', 'Let me ', 'starts'],
    ['stream_delta', 'check.'],
    ['text', 'Let me check.', 'replaces'],
    ['text', 'Done.', 'replaces'],
    ['stream_delta', 'Then ', 'starts'],
    ['stream_delta', 'this.'],
    ['text', 'Then this.', 'replaces'],
    ['text', 'Bye.'],
  ]);
});

test('a message begun again after a broken attempt starts its text over', async () => {
  const { shown } = await runScript([
    messageStart(), piece('The answer i'), flushed,
    messageStart(), piece('It is '), flushed, piece('four.'), flushed,
    wholeText('It is four.', 'row-1'),
    result(),
  ]);

  assert.deepEqual(shown, [
    ['stream_delta', 'The answer i', 'starts'],
    ['stream_delta', 'It is ', 'starts'],
    ['stream_delta', 'four.'],
    ['text', 'It is four.', 'replaces'],
  ]);
});

test('a subagent\'s text is not streamed into the main reply', async () => {
  const { shown } = await runScript([messageStart(), piece('from the subagent', 'toolu_agent'), flushed, wholeText('Hello.', 'row-1'), result()]);

  assert.deepEqual(shown, [['text', 'Hello.']]);
});

test('a caller that did not ask for streaming gets finished messages only', async () => {
  const { shown, sdkOptions } = await runScript([wholeText('Hello.', 'row-1'), result()], {});

  assert.equal(sdkOptions.includePartialMessages, undefined);
  assert.deepEqual(shown, [['text', 'Hello.']]);
});

test('resident turn handover resets streamed-text state after a turn ends mid-stream', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-streamed-resident-'));
  const appSessionId = 'app-streamed-resident-reset';
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let promptCount = 0;
  const push = (item: Record<string, unknown> | null) => {
    queue.push(item);
    wake?.();
  };
  const waitForPromptCount = async (expected: number) => {
    for (let i = 0; i < 200 && promptCount < expected; i += 1) {
      await pause(5);
    }
    assert.equal(promptCount, expected);
  };

  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: ({ prompt }) => {
      void (async () => {
        for await (const _msg of prompt) {
          promptCount += 1;
        }
      })();
      const iterator = (async function* () {
        while (true) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { wake = resolve; });
            wake = null;
            continue;
          }
          const next = queue.shift();
          if (next === null || next === undefined) return;
          yield next;
        }
      })();
      return Object.assign(iterator, {
        interrupt: async () => {},
        stopTask: async () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
      }) as never;
    },
  };

  const formatShown = (sent: NormalizedMessage[]) => sent
    .filter((message) => message.kind === 'stream_delta' || message.kind === 'text')
    .map(({ kind, content, replacesStreamedText, startsStreamedText }) => (
      [kind, content, ...(replacesStreamedText ? ['replaces'] : []), ...(startsStreamedText ? ['starts'] : [])]
    ));

  const turn1Sent: NormalizedMessage[] = [];
  const turn2Sent: NormalizedMessage[] = [];
  const turn3Sent: NormalizedMessage[] = [];

  try {
    // Turn 1 streams partial text, then ends without a closing whole-text row.
    const turn1 = queryClaudeSDK(
      'turn 1',
      { sessionId: appSessionId, cwd, streamsText: true, residentBetweenTurns: true },
      { send: (message: NormalizedMessage) => { turn1Sent.push(message); }, userId: null } as never,
      context,
    );
    await waitForPromptCount(1);
    push({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
    push(messageStart());
    push(piece('Partial '));
    await flushed();
    push({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: NATIVE_ID, errors: ['aborted'] });
    await turn1;

    assert.deepEqual(formatShown(turn1Sent), [['stream_delta', 'Partial ', 'starts']]);

    // Turn 2 runs on the same resident process without streaming deltas: whole text must NOT claim replacement.
    const turn2 = queryClaudeSDK(
      'turn 2',
      { sessionId: appSessionId, cwd, streamsText: true, residentBetweenTurns: true },
      { send: (message: NormalizedMessage) => { turn2Sent.push(message); }, userId: null } as never,
      context,
    );
    await waitForPromptCount(2);
    push(wholeText('Fresh reply.', 'row-2'));
    push(result());
    await turn2;

    assert.deepEqual(formatShown(turn2Sent), [['text', 'Fresh reply.']]);

    // Turn 3 streams again after handover: the first delta must carry `startsStreamedText`.
    const turn3 = queryClaudeSDK(
      'turn 3',
      { sessionId: appSessionId, cwd, streamsText: true, residentBetweenTurns: true },
      { send: (message: NormalizedMessage) => { turn3Sent.push(message); }, userId: null } as never,
      context,
    );
    await waitForPromptCount(3);
    push(piece('Next '));
    await flushed();
    push(wholeText('Next ', 'row-3'));
    push(result());
    await turn3;

    assert.deepEqual(formatShown(turn3Sent), [
      ['stream_delta', 'Next ', 'starts'],
      ['text', 'Next ', 'replaces'],
    ]);
  } finally {
    push(null);
    await abortClaudeSDKSession(appSessionId);
    await rm(cwd, { recursive: true, force: true });
  }
});
