import assert from 'node:assert/strict';
import test from 'node:test';

import { SIDE_QUESTION_ANSWER_SEPARATOR } from '@/shared/utils.js';
import type { AnyRecord, SideQuestionRequest } from '@/shared/types.js';

import { SESSION_LOST_METHOD, type ProtocolNotification, type SessionEventListener } from '../list/zcode/zcode-codec.js';
import {
  askZCodeSideQuestion,
  hasActiveZCodeSideQuestionForParent,
} from '../list/zcode/zcode-side-question.js';

type RecordedRpc = { method: string; params: Record<string, unknown> };

function makeRequest(overrides: Partial<SideQuestionRequest> = {}): SideQuestionRequest {
  return {
    appSessionId: 'app-sess-1',
    providerSessionId: 'sess_parent_1',
    projectPath: '/tmp/workspace',
    question: 'What does foo() return?',
    model: null,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function createHarness(options: {
  childId?: string;
  createStatus?: string;
  sendStatus?: string;
  purgeResult?: unknown;
  purgeError?: Error;
  cleanupError?: Error;
  onSubscribe?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  onSendText?: (emit: (notification: ProtocolNotification) => void, params: Record<string, unknown>) => void;
} = {}) {
  const childId = options.childId ?? 'sess_side_1';
  const calls: RecordedRpc[] = [];
  const listeners = new Map<string, SessionEventListener[]>();
  const marked: string[] = [];
  const unmarked: string[] = [];
  const forgotten: string[] = [];
  const cleanedUp: string[] = [];
  const tracked: Array<{ id: string; directory: string; appId?: string }> = [];
  const touched: string[] = [];
  let openCount = 0;
  let openPeak = 0;

  const emit = (sessionId: string, notification: ProtocolNotification) => {
    for (const listener of [...(listeners.get(sessionId) ?? [])]) {
      listener(notification);
    }
  };

  const sendRequest = async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    calls.push({ method, params });

    if (method === 'session/resume') {
      return { session: { workspace: { workspacePath: '/tmp/workspace' } } } as T;
    }

    if (method === 'v4/command') {
      const type = params.type;
      if (type === 'createSelectionSideSession') {
        const status = options.createStatus ?? 'accepted';
        return (status === 'accepted'
          ? { status, result: { type: 'createSelectionSideSession', sessionId: childId } }
          : { status, reasonCode: 'fault.command.rejected', message: 'cannot create side chat' }) as T;
      }
      if (type === 'sendText') {
        const status = options.sendStatus ?? 'accepted';
        if (status !== 'accepted') {
          return { status, reasonCode: 'guard.busy', message: 'send rejected' } as T;
        }
        queueMicrotask(() => {
          options.onSendText?.((notification) => emit(childId, notification), params);
        });
        return { status: 'accepted' } as T;
      }
      if (type === 'stop') {
        await options.onStop?.();
        return { status: 'accepted' } as T;
      }
    }

    if (method === 'session/subscribe') {
      await options.onSubscribe?.();
      return { ok: true } as T;
    }

    if (method === 'session/close' || method === 'session/setMode') {
      return { ok: true } as T;
    }

    if (method === 'v4/storage/sessionData/purge') {
      if (options.purgeError) {
        throw options.purgeError;
      }
      if (options.purgeResult !== undefined) {
        return options.purgeResult as T;
      }
      return { deleted: [{ sessionId: childId, bytes: 0 }], kept: [], failed: [], memory: [] } as T;
    }

    throw new Error(`Unexpected RPC method: ${method}`);
  };

  const deps = {
    sendRequest,
    addSessionListener: (sessionId: string, listener: SessionEventListener) => {
      const list = listeners.get(sessionId) ?? [];
      list.push(listener);
      listeners.set(sessionId, list);
    },
    removeSessionListener: (sessionId: string, listener: SessionEventListener) => {
      const list = listeners.get(sessionId) ?? [];
      const next = list.filter((entry) => entry !== listener);
      if (next.length > 0) listeners.set(sessionId, next);
      else listeners.delete(sessionId);
    },
    idleSessions: {
      beginOpen: async () => {
        openCount += 1;
        openPeak = Math.max(openPeak, openCount);
      },
      endOpen: () => {
        openCount -= 1;
      },
      track: (id: string, directory: string, appId?: string) => {
        tracked.push({ id, directory, appId });
      },
      touch: (id: string) => {
        touched.push(id);
      },
    },
    readSessionEffort: () => null as string | null,
    buildModelParams: () => null,
    cleanupEphemeralSession: async (nativeSessionId: string) => {
      cleanedUp.push(nativeSessionId);
      if (options.cleanupError) {
        throw options.cleanupError;
      }
    },
    markEphemeral: (_provider: string, id: string) => {
      marked.push(id);
    },
    unmarkEphemeral: (_provider: string, id: string) => {
      unmarked.push(id);
    },
    forgetEngineTurn: (id: string) => {
      forgotten.push(id);
    },
  };

  return {
    childId,
    calls,
    listeners,
    marked,
    unmarked,
    forgotten,
    cleanedUp,
    tracked,
    touched,
    emit,
    deps,
    getOpenCount: () => openCount,
    getOpenPeak: () => openPeak,
  };
}

function sessionEvent(sessionId: string, type: string, payload: AnyRecord): ProtocolNotification {
  return {
    method: 'session/event',
    params: {
      sessionId,
      type,
      timestamp: new Date().toISOString(),
      payload,
    },
  };
}

test('runs full read-only side-question lifecycle, inserts tool separator, and cleans up via purge', async () => {
  const harness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'First part.' }));
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'tool_call', toolCallId: 'tc_1', toolName: 'Read' }));
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'Second part.' }));
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'success' }));
    },
  });

  const deltas: string[] = [];
  const outcome = await askZCodeSideQuestion(makeRequest(), { delta: (t) => deltas.push(t) }, harness.deps);

  assert.deepEqual(outcome, {
    status: 'done',
    answer: `First part.${SIDE_QUESTION_ANSWER_SEPARATOR}Second part.`,
  });
  assert.deepEqual(deltas, ['First part.', SIDE_QUESTION_ANSWER_SEPARATOR, 'Second part.']);

  assert.deepEqual(
    harness.calls.map((c) => (c.method === 'v4/command' ? `v4/command:${String(c.params.type)}` : c.method)),
    [
      'session/resume',
      'v4/command:createSelectionSideSession',
      'session/close',
      'session/resume',
      'session/setMode',
      'session/subscribe',
      'v4/command:sendText',
      'session/close',
      'v4/storage/sessionData/purge',
    ],
  );

  // Verify the child resume pins the strict read-only tool allowlist and empty MCPs.
  const childResume = harness.calls[3];
  assert.deepEqual(childResume.params, {
    sessionId: 'sess_side_1',
    toolAllowlist: ['Read', 'Glob', 'Grep'],
    mcpServers: [],
    dynamicWorkflowEnabled: false,
    offPeakToolEnabled: false,
  });

  // Verify mode pinned to build (not plan/yolo) and child is never tracked in idleSessions.
  assert.deepEqual(harness.calls[4].params, { sessionId: 'sess_side_1', mode: 'build' });
  assert.deepEqual(harness.tracked, [{ id: 'sess_parent_1', directory: '/tmp/workspace', appId: 'app-sess-1' }]);
  assert.deepEqual(harness.touched, ['sess_parent_1']);
  assert.equal(harness.getOpenCount(), 0);
  assert.equal(harness.getOpenPeak(), 1);
  assert.deepEqual(harness.marked, ['sess_side_1']);
  assert.deepEqual(harness.unmarked, ['sess_side_1']);
  assert.deepEqual(harness.forgotten, ['sess_side_1']);
  assert.deepEqual(harness.cleanedUp, []);
  assert.equal(harness.listeners.size, 0);
  assert.equal(hasActiveZCodeSideQuestionForParent('sess_parent_1'), false);
});

test('forwards requested model and saved session effort into sendText payload', async () => {
  let seenModelArgs: [string, string | undefined] | null = null;
  const harness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'ok' }));
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'success' }));
    },
  });

  const outcome = await askZCodeSideQuestion(
    makeRequest({ model: 'GLM-5.3' }),
    { delta: () => {} },
    {
      ...harness.deps,
      readSessionEffort: () => 'high',
      buildModelParams: (modelKey, reasoningLevel) => {
        seenModelArgs = [modelKey, reasoningLevel];
        return {
          modelSelection: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3', options: { reasoningLevel: 'high' } },
          modelExecution: { selectionScope: 'execution' },
        };
      },
    },
  );

  const sendTextCall = harness.calls.find((c) => c.method === 'v4/command' && c.params.type === 'sendText');
  const sentPayload = sendTextCall?.params.payload as AnyRecord | undefined;
  assert.equal(outcome.status, 'done');
  assert.deepEqual(seenModelArgs, ['GLM-5.3', 'high']);
  assert.deepEqual(sentPayload?.modelSelection, {
    providerId: 'account:bigmodel-individual-coding-plan',
    modelId: 'GLM-5.3',
    options: { reasoningLevel: 'high' },
  });
  assert.deepEqual(sentPayload?.modelExecution, { selectionScope: 'execution' });
});

test('returns error without issuing any RPC when providerSessionId is missing', async () => {
  const harness = createHarness();
  const outcome = await askZCodeSideQuestion(
    makeRequest({ providerSessionId: null }),
    { delta: () => {} },
    harness.deps,
  );

  assert.equal(outcome.status, 'error');
  assert.match(outcome.error, /no session/i);
  assert.deepEqual(harness.calls, []);
});

test('handles pre-aborted signal and mid-turn abort by stopping child session without touching parent', async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const preHarness = createHarness();
  const preOutcome = await askZCodeSideQuestion(
    makeRequest({ signal: preAborted.signal }),
    { delta: () => {} },
    preHarness.deps,
  );
  assert.equal(preOutcome.status, 'error');
  assert.match(preOutcome.error, /aborted/i);
  assert.deepEqual(preHarness.calls, []);

  const controller = new AbortController();
  const midHarness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'partial' }));
      controller.abort();
    },
  });

  const midOutcome = await askZCodeSideQuestion(
    makeRequest({ signal: controller.signal }),
    { delta: () => {} },
    midHarness.deps,
  );

  assert.equal(midOutcome.status, 'error');
  assert.match(midOutcome.error, /aborted/i);
  assert.equal(midOutcome.answer, 'partial');

  const stopCalls = midHarness.calls.filter((c) => c.method === 'v4/command' && c.params.type === 'stop');
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0].params.sessionId, 'sess_side_1');
  const closeCalls = midHarness.calls.filter((c) => c.method === 'session/close');
  assert.ok(closeCalls.every((c) => c.params.sessionId === 'sess_side_1'));
  assert.deepEqual(midHarness.unmarked, ['sess_side_1']);
});

test('handles create rejection, turn.failed, session lost, cancelled completion, empty answer, and response fallback', async () => {
  // 1. createSelectionSideSession rejected
  const rejectedHarness = createHarness({ createStatus: 'rejected' });
  const rejected = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, rejectedHarness.deps);
  assert.equal(rejected.status, 'error');
  assert.match(rejected.error, /cannot create side chat/i);
  assert.deepEqual(rejectedHarness.marked, []);

  // 2. turn.failed
  const failedHarness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'turn.failed', { error: { message: 'rate limit exceeded' } }));
    },
  });
  const failed = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, failedHarness.deps);
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /rate limit exceeded/i);
  assert.deepEqual(failedHarness.unmarked, ['sess_side_1']);

  // 3. SESSION_LOST_METHOD
  const lostHarness = createHarness({
    onSendText: (emit) => {
      emit({ method: SESSION_LOST_METHOD, params: { sessionId: 'sess_side_1', code: 1, signal: null } });
    },
  });
  const lost = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, lostHarness.deps);
  assert.equal(lost.status, 'error');
  assert.match(lost.error, /terminated unexpectedly/i);

  // 4. turn.completed with resultType: 'cancelled'
  const cancelledHarness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'cancelled' }));
    },
  });
  const cancelled = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, cancelledHarness.deps);
  assert.equal(cancelled.status, 'error');
  assert.match(cancelled.error, /cancelled/i);

  // 5. turn.completed with empty answer
  const emptyHarness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'success' }));
    },
  });
  const empty = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, emptyHarness.deps);
  assert.equal(empty.status, 'error');
  assert.match(empty.error, /no answer/i);

  // 6. turn.completed with fallback payload.response (no text_delta)
  const fallbackDeltas: string[] = [];
  const fallbackHarness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'success', response: 'Fallback answer' }));
    },
  });
  const fallback = await askZCodeSideQuestion(
    makeRequest(),
    { delta: (t) => fallbackDeltas.push(t) },
    fallbackHarness.deps,
  );
  assert.deepEqual(fallback, { status: 'done', answer: 'Fallback answer' });
  assert.deepEqual(fallbackDeltas, ['Fallback answer']);
});

test('falls back to cleanupEphemeralSession when purge keeps or throws, and retains ephemeral mark if both fail', async () => {
  // Purge reports kept -> falls back to cleanupEphemeralSession and unmarks.
  const keptHarness = createHarness({
    purgeResult: { deleted: [], kept: [{ sessionId: 'sess_side_1', reason: 'referenced' }], failed: [], memory: [] },
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'ok' }));
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'success' }));
    },
  });
  const keptOutcome = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, keptHarness.deps);
  assert.equal(keptOutcome.status, 'done');
  assert.deepEqual(keptHarness.cleanedUp, ['sess_side_1']);
  assert.deepEqual(keptHarness.unmarked, ['sess_side_1']);

  // Purge throws and cleanupEphemeralSession throws -> ephemeral mark stays armed.
  const bothFailHarness = createHarness({
    purgeError: new Error('purge failed'),
    cleanupError: new Error('sqlite locked'),
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'ok' }));
      emit(sessionEvent('sess_side_1', 'turn.completed', { resultType: 'success' }));
    },
  });
  const bothFailOutcome = await askZCodeSideQuestion(makeRequest(), { delta: () => {} }, bothFailHarness.deps);
  assert.equal(bothFailOutcome.status, 'done');
  assert.deepEqual(bothFailHarness.cleanedUp, ['sess_side_1']);
  assert.deepEqual(bothFailHarness.unmarked, []);
});

test('tracks concurrent side questions per parent session so directory release stays blocked until all finish', async () => {
  let finishFirst!: () => void;
  let finishSecond!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const secondStarted = new Promise<void>((resolve) => {
    finishSecond = resolve;
  });

  let emitFirst!: (n: ProtocolNotification) => void;
  let emitSecond!: (n: ProtocolNotification) => void;

  const h1 = createHarness({
    childId: 'sess_side_a',
    onSendText: (emit) => {
      emitFirst = emit;
      finishFirst();
    },
  });
  const h2 = createHarness({
    childId: 'sess_side_b',
    onSendText: (emit) => {
      emitSecond = emit;
      finishSecond();
    },
  });

  const p1 = askZCodeSideQuestion(makeRequest({ providerSessionId: 'sess_shared_parent' }), { delta: () => {} }, h1.deps);
  const p2 = askZCodeSideQuestion(makeRequest({ providerSessionId: 'sess_shared_parent' }), { delta: () => {} }, h2.deps);

  await Promise.all([firstStarted, secondStarted]);
  assert.equal(hasActiveZCodeSideQuestionForParent('sess_shared_parent'), true);

  emitFirst(sessionEvent('sess_side_a', 'model.streaming', { kind: 'text_delta', delta: 'one' }));
  emitFirst(sessionEvent('sess_side_a', 'turn.completed', { resultType: 'success' }));
  assert.equal((await p1).status, 'done');
  assert.equal(hasActiveZCodeSideQuestionForParent('sess_shared_parent'), true);

  emitSecond(sessionEvent('sess_side_b', 'model.streaming', { kind: 'text_delta', delta: 'two' }));
  emitSecond(sessionEvent('sess_side_b', 'turn.completed', { resultType: 'success' }));
  assert.equal((await p2).status, 'done');
  assert.equal(hasActiveZCodeSideQuestionForParent('sess_shared_parent'), false);
});

test('mid-turn abort awaits v4/command stop before closing and purging the child session', async () => {
  const controller = new AbortController();
  let stopStarted!: () => void;
  let releaseStop!: () => void;
  const stopStartedPromise = new Promise<void>((resolve) => {
    stopStarted = resolve;
  });
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });

  const harness = createHarness({
    onSendText: (emit) => {
      emit(sessionEvent('sess_side_1', 'model.streaming', { kind: 'text_delta', delta: 'partial' }));
      controller.abort();
    },
    onStop: async () => {
      stopStarted();
      await stopGate;
    },
  });

  const pendingOutcome = askZCodeSideQuestion(
    makeRequest({ signal: controller.signal }),
    { delta: () => {} },
    harness.deps,
  );

  await stopStartedPromise;
  // Let microtasks flush so any premature close/purge in finally would already have fired.
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(harness.calls.filter((c) => c.method === 'session/close').length, 1);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/storage/sessionData/purge').length, 0);

  releaseStop();
  const outcome = await pendingOutcome;

  assert.equal(outcome.status, 'error');
  assert.match(outcome.error, /aborted/i);
  assert.equal(outcome.answer, 'partial');
  assert.equal(harness.calls.filter((c) => c.method === 'session/close').length, 2);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/storage/sessionData/purge').length, 1);
  assert.deepEqual(harness.unmarked, ['sess_side_1']);
});

test('abort during session/subscribe skips sendText and stop while still cleaning up child session', async () => {
  const controller = new AbortController();
  const harness = createHarness({
    onSubscribe: () => {
      controller.abort();
    },
  });

  const outcome = await askZCodeSideQuestion(
    makeRequest({ signal: controller.signal }),
    { delta: () => {} },
    harness.deps,
  );

  assert.equal(outcome.status, 'error');
  assert.match(outcome.error, /aborted/i);
  assert.equal(outcome.answer, '');
  assert.equal(harness.calls.filter((c) => c.method === 'v4/command' && c.params.type === 'sendText').length, 0);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/command' && c.params.type === 'stop').length, 0);
  assert.equal(harness.calls.filter((c) => c.method === 'session/close').length, 2);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/storage/sessionData/purge').length, 1);
  assert.deepEqual(harness.unmarked, ['sess_side_1']);
});

test('turnTimeoutMs stops child session, awaits stop before close/purge, and returns timeout error', async () => {
  let stopStarted!: () => void;
  let releaseStop!: () => void;
  const stopStartedPromise = new Promise<void>((resolve) => {
    stopStarted = resolve;
  });
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });

  const harness = createHarness({
    onSendText: () => {
      // Intentionally never emit turn.completed so turnTimeoutMs triggers.
    },
    onStop: async () => {
      stopStarted();
      await stopGate;
    },
  });

  const pendingOutcome = askZCodeSideQuestion(
    makeRequest(),
    { delta: () => {} },
    { ...harness.deps, turnTimeoutMs: 25 },
  );

  await stopStartedPromise;
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(harness.calls.filter((c) => c.method === 'session/close').length, 1);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/storage/sessionData/purge').length, 0);

  releaseStop();
  const outcome = await pendingOutcome;

  assert.equal(outcome.status, 'error');
  assert.match(outcome.error, /timed out/i);
  assert.doesNotMatch(outcome.error, /aborted/i);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/command' && c.params.type === 'stop').length, 1);
  assert.equal(harness.calls.filter((c) => c.method === 'session/close').length, 2);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/storage/sessionData/purge').length, 1);
  assert.deepEqual(harness.unmarked, ['sess_side_1']);
});

test('surfaces buildModelParams credential errors without falling back and cleans up child session', async () => {
  const harness = createHarness();
  const outcome = await askZCodeSideQuestion(
    makeRequest({ model: 'GLM-5.3' }),
    { delta: () => {} },
    {
      ...harness.deps,
      buildModelParams: () => {
        throw new Error('ZCode individual plan credential is missing or ambiguous');
      },
    },
  );

  assert.equal(outcome.status, 'error');
  assert.match(outcome.error, /credential is missing or ambiguous/i);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/command' && c.params.type === 'sendText').length, 0);
  assert.equal(harness.calls.filter((c) => c.method === 'session/close').length, 2);
  assert.equal(harness.calls.filter((c) => c.method === 'v4/storage/sessionData/purge').length, 1);
  assert.deepEqual(harness.unmarked, ['sess_side_1']);
});
