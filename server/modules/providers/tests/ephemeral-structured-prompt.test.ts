import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { runEphemeralAgentPrompt } from '@/modules/providers/index.js';
import type { EphemeralAgentPromptDependencies } from '@/modules/providers/index.js';
import type { OpenCodeApiClient } from '@/modules/providers/list/opencode/opencode-api.client.js';
import { runOpenCodeEphemeralPrompt } from '@/modules/providers/list/opencode/opencode-ephemeral-prompt.js';
import { ZCodeSessionSynchronizer } from '@/modules/providers/list/zcode/zcode-session-synchronizer.provider.js';
import {
  isEphemeralNativeSession,
  unmarkEphemeralNativeSession,
} from '@/modules/providers/shared/sessions/ephemeral-native-sessions.js';
import type { AnyRecord } from '@/shared/types.js';

import { withZCodeStorage } from './zcode-storage-fixture.js';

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
    runOpenCodePrompt: async () => {
      throw new Error('unexpected runOpenCodePrompt call');
    },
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
  assert.equal((capturedRunOptions as AnyRecord | null)?.unattended, true);
  assert.equal((capturedRunOptions as AnyRecord | null)?.permissionMode, 'default');
  assert.equal((capturedRunOptions as AnyRecord | null)?.disableMcp, true);
  assert.deepEqual((capturedRunOptions as AnyRecord | null)?.toolAllowlist, []);
  assert.deepEqual(purgedNativeIds, ['sess_zcode_temp_123']);
});

test('ZCode keeps ephemeral native id suppressed when native cleanup fails', async () => {
  const nativeId = 'sess_zcode_cleanup_fail_303';
  const shadowRemovals: Array<{ provider: string; nativeId: string }> = [];
  const controller = new AbortController();
  const originalWarn = console.warn;
  console.warn = () => undefined;

  try {
    await runEphemeralAgentPrompt(
      {
        provider: 'zcode',
        projectPath: '/tmp/zcode-workspace',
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
        purgeZCodeNativeSession: async () => {
          throw new Error('SQLITE_BUSY');
        },
        removeShadowedEphemeralSession: (provider, id) => {
          shadowRemovals.push({ provider, nativeId: id });
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(isEphemeralNativeSession('zcode', nativeId), true);
    assert.deepEqual(shadowRemovals, [
      { provider: 'zcode', nativeId },
      { provider: 'zcode', nativeId },
    ]);
  } finally {
    console.warn = originalWarn;
    unmarkEphemeralNativeSession('zcode', nativeId);
  }
});

test('ZCode default native cleanup deletes SQLite session row even with active runtime presence so synchronizer never imports it', async () => {
  await withZCodeStorage(async (storageDir) => {
    const nativeId = 'sess_zcode_e2e_presence_404';
    const dbDir = path.join(storageDir, 'cli', 'db');
    await mkdir(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, 'db.sqlite');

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
        );
        CREATE TABLE session_runtime_presence (
          session_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          process_id INTEGER NOT NULL,
          PRIMARY KEY (session_id, owner_id)
        );
      `);
    } finally {
      db.close();
    }

    const controller = new AbortController();
    // Intentionally omit `purgeZCodeNativeSession` override so the real default cleanup executes.
    const deps = createStubDeps({
      runProviderRuntime: async (_provider, _command, _options, writer) => {
        const writeDb = new Database(dbPath);
        try {
          writeDb.prepare(
            'INSERT INTO session (id, parent_id, directory, title, title_source, time_created, time_updated, time_title_updated) VALUES (?, NULL, ?, ?, ?, ?, ?, NULL)',
          ).run(nativeId, '/tmp/faye', 'Bot Memory Consolidator', 'first_input', 1_000, 2_000);
          writeDb.prepare(
            'INSERT INTO session_runtime_presence (session_id, owner_id, process_id) VALUES (?, ?, ?)',
          ).run(nativeId, '12345:owner', 12345);
        } finally {
          writeDb.close();
        }
        writer.setSessionId?.(nativeId);
        writer.send({ kind: 'text', role: 'assistant', content: '{"skip":true}' });
        return { success: true };
      },
    });
    delete deps.purgeZCodeNativeSession;

    await runEphemeralAgentPrompt(
      {
        provider: 'zcode',
        projectPath: '/tmp/faye',
        systemPrompt: 'System',
        userPrompt: 'Transcript',
        signal: controller.signal,
      },
      deps,
    );

    // Wait for async cleanup in finally to finish.
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Simulate ZCode's async turn-0 title update arriving 1.5s after turn completion:
    // because the row was deleted, UPDATE touches 0 rows and synchronizer sees nothing.
    const lateTitleDb = new Database(dbPath);
    try {
      const updateResult = lateTitleDb.prepare(
        'UPDATE session SET title = ?, title_source = ?, time_title_updated = ? WHERE id = ?',
      ).run('Bot Memory Consolidator Instruction Review', 'generated', 3_500, nativeId);
      assert.equal(updateResult.changes, 0);
      assert.equal(
        (lateTitleDb.prepare('SELECT COUNT(*) AS c FROM session WHERE id = ?').get(nativeId) as { c: number }).c,
        0,
      );
    } finally {
      lateTitleDb.close();
    }

    assert.equal(isEphemeralNativeSession('zcode', nativeId), false);
    const synchronizer = new ZCodeSessionSynchronizer();
    assert.equal(await synchronizer.synchronize(), 0);
  });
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
  assert.equal((capturedRunOptions as AnyRecord | null)?.disableMcp, true);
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
  const trackedDuringShadowRemoval: boolean[] = [];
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
        trackedDuringShadowRemoval.push(isEphemeralNativeSession(provider, id));
        shadowRemovals.push({ provider, nativeId: id });
      },
    }),
  );

  // Wait for the async purge promise chain to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(trackedDuringRun, true);
  assert.equal(trackedDuringPurge, true);
  assert.deepEqual(trackedDuringShadowRemoval, [true, true]);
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

test('OpenCode answers a one-shot prompt from a hidden session and aborts with the caller', async () => {
  const removed: string[] = [];
  let hiddenWhileRunning = false;
  const request = {
    provider: 'opencode' as const,
    projectPath: '/tmp/bot-workspace',
    model: 'zai/glm-5.3',
    effort: 'low',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Transcript',
  };
  const result = await runEphemeralAgentPrompt(
    { ...request, signal: new AbortController().signal },
    createStubDeps({
      runOpenCodePrompt: async (input) => {
        assert.equal(input.prompt, 'Return JSON.\n\nTranscript');
        input.onSessionCreated('ses_tmp');
        hiddenWhileRunning = isEphemeralNativeSession('opencode', 'ses_tmp');
        return ' {"ok":true} ';
      },
      removeShadowedEphemeralSession: (_provider, id) => { removed.push(id); },
    }),
  );
  assert.equal(result.text, '{"ok":true}');
  assert.equal(result.provider, 'opencode');
  assert.equal(result.mode, 'opencode-generate');
  assert.equal(result.usage, null);
  assert.equal(typeof result.durationMs, 'number');
  assert.ok((result.durationMs ?? -1) >= 0);
  assert.equal(hiddenWhileRunning, true);
  assert.deepEqual(removed, ['ses_tmp']);
  assert.equal(isEphemeralNativeSession('opencode', 'ses_tmp'), false);

  const controller = new AbortController();
  const aborted = runEphemeralAgentPrompt(
    { ...request, signal: controller.signal },
    createStubDeps({ runOpenCodePrompt: () => new Promise<string>(() => {}) }),
  );
  controller.abort();
  await assert.rejects(aborted);
});

test('the OpenCode one-shot session has no tools, only efforts the model offers, and is always deleted', async () => {
  const created: AnyRecord[] = [];
  const deleted: string[] = [];
  let failure: Error | null = null;
  const client = {
    createSession: async (input: AnyRecord) => { created.push(input); return { id: 'ses_tmp' }; },
    generateText: async () => {
      if (failure) {
        throw failure;
      }
      return 'answer';
    },
    deleteSession: async (id: string) => { deleted.push(id); },
  } as unknown as OpenCodeApiClient;
  const getModels = async () => ({
    OPTIONS: [{ value: 'zai/glm-5.3', label: 'GLM', effort: { values: [{ value: 'high' }] } }],
    DEFAULT: 'zai/glm-5.3',
  });
  const ask = (effort: string) => runOpenCodeEphemeralPrompt({
    directory: '/tmp/p', prompt: 'q', model: 'zai/glm-5.3', effort, signal: new AbortController().signal, onSessionCreated: () => {},
  }, { client, getModels });

  assert.equal(await ask('low'), 'answer');
  assert.deepEqual(created[0].model, { providerID: 'zai', id: 'glm-5.3' });
  assert.deepEqual(created[0].permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
  await ask('high');
  assert.deepEqual(created[1].model, { providerID: 'zai', id: 'glm-5.3', variant: 'high' });

  failure = new Error('model refused');
  await assert.rejects(ask('high'), /model refused/);
  assert.deepEqual(deleted, ['ses_tmp', 'ses_tmp', 'ses_tmp']);
});
