import assert from 'node:assert/strict';
import test from 'node:test';

import { runEphemeralAgentPrompt } from '@/modules/providers/index.js';
import type { EphemeralAgentPromptDependencies } from '@/modules/providers/index.js';
import {
  isEphemeralNativeSession,
  unmarkEphemeralNativeSession,
} from '@/modules/providers/shared/sessions/ephemeral-native-sessions.js';
import type { AnyRecord } from '@/shared/types.js';

function createStubDeps(
  overrides: Partial<EphemeralAgentPromptDependencies>,
): Partial<EphemeralAgentPromptDependencies> {
  return {
    listCodexResidentSessions: () => [],
    createCodexTitleWorker: async () => ({ key: 'worker-unused', generation: 1 }),
    releaseCodexResidentSession: () => undefined,
    readCodexResidentMetadata: async () => ({ config: {} }),
    borrowCodexAuxiliaryThread: async () => {
      throw new Error('unexpected borrowCodexAuxiliaryThread call');
    },
    createClaudeQuery: (() => {
      throw new Error('unexpected createClaudeQuery call');
    }) as unknown as EphemeralAgentPromptDependencies['createClaudeQuery'],
    runProviderRuntime: async () => {
      throw new Error('unexpected runProviderRuntime call');
    },
    abortProviderRuntime: async () => true,
    purgeZCodeNativeSession: async () => undefined,
    purgeAntigravityNativeSession: async () => undefined,
    removeShadowedEphemeralSession: () => undefined,
    ...overrides,
  };
}

test('Codex borrows an ephemeral read-only auxiliary thread on an already-resident session and passes outputSchema', async () => {
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  let released = false;
  let capturedStartParams: AnyRecord | null = null;
  let notifyFn: ((method: string, params: AnyRecord) => void) | null = null;

  const controller = new AbortController();
  const outputSchema = { type: 'object', properties: { episodeSummary: { type: 'string' } } };

  const result = await runEphemeralAgentPrompt(
    {
      provider: 'codex',
      projectPath: '/tmp/bot-workspace',
      sourceSessionId: 'app-sess-codex-1',
      model: 'gpt-5.4',
      effort: 'low',
      systemPrompt: 'Extract structured memory JSON.',
      userPrompt: 'Transcript payload',
      outputSchema,
      signal: controller.signal,
    },
    createStubDeps({
      listCodexResidentSessions: () => [
        { appSessionId: 'app-sess-codex-1', generation: 7, threadId: 'native-thread-1' },
      ],
      borrowCodexAuxiliaryThread: async (options) => {
        capturedStartParams = options.start;
        notifyFn = options.onNotification;
        return {
          startResult: {
            sandbox: { type: 'readOnly' },
            thread: { id: 'aux-thread-99', ephemeral: true },
          },
          appSessionId: options.appSessionId,
          generation: 7,
          threadId: 'aux-thread-99',
          call: async (method, params) => {
            rpcCalls.push({ method, params });
            if (method === 'turn/start') {
              queueMicrotask(() => {
                notifyFn?.('turn/started', { threadId: 'aux-thread-99', turnId: 'turn-1' });
                notifyFn?.('item/completed', {
                  threadId: 'aux-thread-99',
                  turnId: 'turn-1',
                  item: {
                    type: 'agentMessage',
                    phase: 'final_answer',
                    text: '{"skip":false,"episodeSummary":"完成排查"}',
                  },
                });
                notifyFn?.('turn/completed', {
                  threadId: 'aux-thread-99',
                  turn: { id: 'turn-1', status: 'completed' },
                });
              });
              return { turn: { id: 'turn-1' } };
            }
            return {};
          },
          release: () => {
            released = true;
          },
        };
      },
    }),
  );

  assert.equal(result.provider, 'codex');
  assert.equal(result.mode, 'codex-auxiliary-resident');
  assert.equal(result.text, '{"skip":false,"episodeSummary":"完成排查"}');
  assert.equal(released, true);
  assert.equal((capturedStartParams as AnyRecord | null)?.ephemeral, true);
  assert.equal((capturedStartParams as AnyRecord | null)?.sandbox, 'read-only');
  assert.equal((capturedStartParams as AnyRecord | null)?.approvalPolicy, 'never');
  assert.deepEqual((capturedStartParams as AnyRecord | null)?.dynamicTools, []);

  const turnStartCall = rpcCalls.find((c) => c.method === 'turn/start');
  assert.ok(turnStartCall);
  assert.deepEqual((turnStartCall.params as AnyRecord).outputSchema, outputSchema);
  assert.ok(rpcCalls.some((c) => c.method === 'thread/unsubscribe'));
});

test('Codex spawns and disposes a transient worker when no resident session exists and interrupts on abort', async () => {
  const releasedWorkers: Array<{ key: string; dispose?: boolean }> = [];
  const rpcCalls: string[] = [];
  let notifyFn: ((method: string, params: AnyRecord) => void) | null = null;
  let turnStartedResolve!: () => void;
  const turnStarted = new Promise<void>((resolve) => {
    turnStartedResolve = resolve;
  });

  const controller = new AbortController();

  const pending = runEphemeralAgentPrompt(
    {
      provider: 'codex',
      projectPath: '/tmp/bot-workspace',
      sourceSessionId: 'app-sess-cold',
      systemPrompt: 'System',
      userPrompt: 'User',
      signal: controller.signal,
    },
    createStubDeps({
      listCodexResidentSessions: () => [],
      createCodexTitleWorker: async () => ({ key: 'codex-worker-temp', generation: 3 }),
      releaseCodexResidentSession: (key, opts) => {
        releasedWorkers.push({ key, dispose: opts?.dispose });
      },
      borrowCodexAuxiliaryThread: async (options) => {
        notifyFn = options.onNotification;
        return {
          startResult: {
            sandbox: { type: 'readOnly' },
            thread: { id: 'aux-worker-thread', ephemeral: true },
          },
          appSessionId: options.appSessionId,
          generation: 3,
          threadId: 'aux-worker-thread',
          call: async (method) => {
            rpcCalls.push(method);
            if (method === 'turn/start') {
              notifyFn?.('turn/started', { threadId: 'aux-worker-thread', turnId: 'turn-cold-1' });
              turnStartedResolve();
              return { turn: { id: 'turn-cold-1' } };
            }
            return {};
          },
          release: () => undefined,
        };
      },
    }),
  );

  await turnStarted;
  controller.abort();

  await assert.rejects(
    () => pending,
    (error: unknown) => (error as { code?: string }).code === 'EPHEMERAL_PROMPT_ABORTED',
  );
  assert.ok(rpcCalls.includes('turn/interrupt'));
  assert.ok(rpcCalls.includes('thread/unsubscribe'));
  assert.deepEqual(releasedWorkers, [{ key: 'codex-worker-temp', dispose: true }]);
});

test('Claude runs tool-less non-persisted SDK query and forwards AbortSignal', async () => {
  let capturedOptions: AnyRecord | null = null;
  const controller = new AbortController();

  const result = await runEphemeralAgentPrompt(
    {
      provider: 'claude',
      projectPath: '/tmp/claude-workspace',
      model: 'claude-sonnet-4-6',
      systemPrompt: 'Only return JSON.',
      userPrompt: 'Delta transcript',
      signal: controller.signal,
    },
    createStubDeps({
      createClaudeQuery: (({ options }: { prompt: unknown; options: AnyRecord }) => {
        capturedOptions = options;
        return (async function* () {
          yield {
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"skip":false,' } },
          };
          yield {
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '"episodeSummary":"Claude 摘要"}' } },
          };
          yield {
            type: 'result',
            subtype: 'success',
            result: '{"skip":false,"episodeSummary":"Claude 摘要"}',
          };
        })();
      }) as unknown as EphemeralAgentPromptDependencies['createClaudeQuery'],
    }),
  );

  assert.equal(result.provider, 'claude');
  assert.equal(result.mode, 'claude-ephemeral');
  assert.equal(result.text, '{"skip":false,"episodeSummary":"Claude 摘要"}');
  assert.equal((capturedOptions as AnyRecord | null)?.persistSession, false);
  assert.deepEqual((capturedOptions as AnyRecord | null)?.tools, []);
  assert.deepEqual((capturedOptions as AnyRecord | null)?.allowedTools, []);
  assert.equal((capturedOptions as AnyRecord | null)?.strictMcpConfig, true);
  assert.equal((capturedOptions as AnyRecord | null)?.maxTurns, 1);
  assert.equal((capturedOptions as AnyRecord | null)?.permissionMode, 'dontAsk');
});

test('ZCode runs unpersisted one-shot prompt, collects streamed text, and purges its temporary native session', async () => {
  const purgedNativeIds: string[] = [];
  let capturedRunOptions: AnyRecord | null = null;
  const controller = new AbortController();

  const result = await runEphemeralAgentPrompt(
    {
      provider: 'zcode',
      projectPath: '/tmp/zcode-workspace',
      model: 'zcode-pro',
      systemPrompt: 'System',
      userPrompt: 'Transcript',
      signal: controller.signal,
    },
    createStubDeps({
      runProviderRuntime: async (_provider, _command, options, writer) => {
        capturedRunOptions = options;
        writer.setSessionId?.('sess_zcode_temp_123');
        writer.send({ kind: 'session_created', sessionId: 'sess_zcode_temp_123' });
        writer.send({ kind: 'stream_delta', content: '{"skip":false,' });
        writer.send({ kind: 'stream_delta', content: '"episodeSummary":"ZCode 提炼完成"}' });
        return { success: true };
      },
      purgeZCodeNativeSession: async (nativeId) => {
        purgedNativeIds.push(nativeId);
      },
    }),
  );

  assert.equal(result.provider, 'zcode');
  assert.equal(result.mode, 'zcode-oneshot');
  assert.equal(result.text, '{"skip":false,"episodeSummary":"ZCode 提炼完成"}');
  assert.equal((capturedRunOptions as AnyRecord | null)?.forceNewSession, true);
  assert.equal((capturedRunOptions as AnyRecord | null)?.residentBetweenTurns, false);
  assert.equal((capturedRunOptions as AnyRecord | null)?.suppressNotifications, true);
  assert.equal((capturedRunOptions as AnyRecord | null)?.permissionMode, 'plan');
  assert.deepEqual(purgedNativeIds, ['sess_zcode_temp_123']);
});

test('Antigravity runs unpersisted one-shot prompt with forceNewSession and purges its temporary native session', async () => {
  const purgedNativeIds: string[] = [];
  let capturedRunOptions: AnyRecord | null = null;
  const controller = new AbortController();

  const result = await runEphemeralAgentPrompt(
    {
      provider: 'antigravity',
      projectPath: '/tmp/agy-workspace',
      model: 'gemini-4-neon-high',
      systemPrompt: 'System',
      userPrompt: 'Transcript',
      signal: controller.signal,
    },
    createStubDeps({
      runProviderRuntime: async (_provider, _command, options, writer) => {
        capturedRunOptions = options;
        writer.setSessionId?.('acp-temp-conv-456');
        writer.send({ kind: 'text', role: 'assistant', content: '{"skip":false,"episodeSummary":"AGY 提炼完成"}' });
        return { success: true };
      },
      purgeAntigravityNativeSession: async (nativeId) => {
        purgedNativeIds.push(nativeId);
      },
    }),
  );

  assert.equal(result.provider, 'antigravity');
  assert.equal(result.mode, 'antigravity-oneshot');
  assert.equal(result.text, '{"skip":false,"episodeSummary":"AGY 提炼完成"}');
  assert.equal((capturedRunOptions as AnyRecord | null)?.forceNewSession, true);
  assert.equal((capturedRunOptions as AnyRecord | null)?.residentBetweenTurns, false);
  assert.equal((capturedRunOptions as AnyRecord | null)?.suppressNotifications, true);
  assert.equal((capturedRunOptions as AnyRecord | null)?.unattended, true);
  assert.equal((capturedRunOptions as AnyRecord | null)?.permissionMode, 'default');
  assert.deepEqual(purgedNativeIds, ['acp-temp-conv-456']);
});

test('Antigravity forwards preemption AbortSignal directly to providerRuntimeService.abort', async () => {
  const abortedCalls: Array<{ provider: string; sessionId: string }> = [];
  let runEnteredResolve!: () => void;
  const runEntered = new Promise<void>((resolve) => {
    runEnteredResolve = resolve;
  });
  let releaseRun!: () => void;
  const holdRun = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });

  const controller = new AbortController();

  const pending = runEphemeralAgentPrompt(
    {
      provider: 'antigravity',
      projectPath: '/tmp/agy-workspace',
      systemPrompt: 'System',
      userPrompt: 'Transcript',
      signal: controller.signal,
    },
    createStubDeps({
      runProviderRuntime: async () => {
        runEnteredResolve();
        await holdRun;
        return { success: true };
      },
      abortProviderRuntime: async (provider, sessionId) => {
        abortedCalls.push({ provider, sessionId });
        releaseRun();
        return true;
      },
    }),
  );

  await runEntered;
  controller.abort();

  await assert.rejects(
    () => pending,
    (error: unknown) => (error as { code?: string }).code === 'EPHEMERAL_PROMPT_ABORTED',
  );
  assert.equal(abortedCalls.length, 1);
  assert.equal(abortedCalls[0]?.provider, 'antigravity');
  assert.match(abortedCalls[0]?.sessionId ?? '', /^bot-consolidate-antigravity-/);
});

test('Antigravity defers native session purge until the aborted runtime promise actually settles', async () => {
  const purgedNativeIds: string[] = [];
  let runEnteredResolve!: () => void;
  const runEntered = new Promise<void>((resolve) => {
    runEnteredResolve = resolve;
  });
  let rejectRun!: (error: Error) => void;
  const holdRun = new Promise<void>((_resolve, reject) => {
    rejectRun = reject;
  });

  const controller = new AbortController();

  const pending = runEphemeralAgentPrompt(
    {
      provider: 'antigravity',
      projectPath: '/tmp/agy-workspace',
      systemPrompt: 'System',
      userPrompt: 'Transcript',
      signal: controller.signal,
    },
    createStubDeps({
      runProviderRuntime: async (_provider, _command, _options, writer) => {
        writer.setSessionId?.('acp-aborted-temp-789');
        runEnteredResolve();
        await holdRun;
        return { success: true };
      },
      abortProviderRuntime: async () => true,
      purgeAntigravityNativeSession: async (nativeId) => {
        purgedNativeIds.push(nativeId);
      },
    }),
  );

  await runEntered;
  controller.abort();

  await assert.rejects(
    () => pending,
    (error: unknown) => (error as { code?: string }).code === 'EPHEMERAL_PROMPT_ABORTED',
  );
  // While the engine process is still winding down, purge MUST NOT race ahead of process exit.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(purgedNativeIds, []);

  // Once the runtime promise settles (even via rejection), purge runs cleanly without unhandled rejection.
  rejectRun(new Error('engine exited after abort'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(purgedNativeIds, ['acp-aborted-temp-789']);
});

test('Antigravity marks captured native id as ephemeral during run, clears shadowed rows, and unmarks after purge succeeds', async () => {
  const nativeId = 'acp-ephemeral-guard-101';
  let trackedDuringRun = false;
  let trackedDuringPurge = false;
  const shadowRemovals: Array<{ provider: string; nativeId: string }> = [];
  const controller = new AbortController();

  await runEphemeralAgentPrompt(
    {
      provider: 'antigravity',
      projectPath: '/tmp/agy-workspace',
      systemPrompt: 'System',
      userPrompt: 'Transcript',
      signal: controller.signal,
    },
    createStubDeps({
      runProviderRuntime: async (_provider, _command, _options, writer) => {
        writer.setSessionId?.(nativeId);
        trackedDuringRun = isEphemeralNativeSession('antigravity', nativeId);
        writer.send({ kind: 'text', role: 'assistant', content: '{"skip":true}' });
        return { success: true };
      },
      purgeAntigravityNativeSession: async (id) => {
        trackedDuringPurge = isEphemeralNativeSession('antigravity', id);
      },
      removeShadowedEphemeralSession: (provider, id) => {
        shadowRemovals.push({ provider, nativeId: id });
      },
    }),
  );

  // Wait for the async purge promise chain to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(trackedDuringRun, true);
  assert.equal(trackedDuringPurge, true);
  assert.equal(isEphemeralNativeSession('antigravity', nativeId), false);
  assert.deepEqual(shadowRemovals, [
    { provider: 'antigravity', nativeId },
    { provider: 'antigravity', nativeId },
  ]);
});

test('Antigravity keeps ephemeral native id suppressed and still removes shadowed rows when native purge fails', async () => {
  const nativeId = 'acp-ephemeral-purge-fail-202';
  const shadowRemovals: Array<{ provider: string; nativeId: string }> = [];
  const controller = new AbortController();
  const originalWarn = console.warn;
  console.warn = () => undefined;

  try {
    await runEphemeralAgentPrompt(
      {
        provider: 'antigravity',
        projectPath: '/tmp/agy-workspace',
        systemPrompt: 'System',
        userPrompt: 'Transcript',
        signal: controller.signal,
      },
      createStubDeps({
        runProviderRuntime: async (_provider, _command, _options, writer) => {
          writer.setSessionId?.(nativeId);
          writer.send({ kind: 'text', role: 'assistant', content: '{"skip":true}' });
          return { success: true };
        },
        purgeAntigravityNativeSession: async () => {
          throw new Error('SQLITE_BUSY');
        },
        removeShadowedEphemeralSession: (provider, id) => {
          shadowRemovals.push({ provider, nativeId: id });
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(isEphemeralNativeSession('antigravity', nativeId), true);
    assert.deepEqual(shadowRemovals, [
      { provider: 'antigravity', nativeId },
      { provider: 'antigravity', nativeId },
    ]);
  } finally {
    console.warn = originalWarn;
    unmarkEphemeralNativeSession('antigravity', nativeId);
  }
});
