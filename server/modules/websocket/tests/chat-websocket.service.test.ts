/**
 * Chat WebSocket Service Unit Tests
 *
 * Covers `emitRuntimeFailureFallback`: the safety net that turns a thrown
 * provider runtime into a visible error message, unless the runtime already
 * reported one itself.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import {
  abortDetachedChatTurn,
  emitRuntimeFailureFallback,
  handleChatConnection,
  runDetachedChatTurn,
  setBotSessionTurnHook,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';

const createRun = (events: Array<Pick<NormalizedMessage, 'kind'>>) => {
  const sent: unknown[] = [];
  return {
    run: {
      events,
      writer: {
        send: (data: unknown) => sent.push(data),
      },
    },
    sent,
  };
};

test('runtime failure without a prior error event emits one error message', () => {
  const { run, sent } = createRun([]);

  emitRuntimeFailureFallback(run, {
    provider: 'zcode',
    sessionId: 'app-sess-1',
    message: 'Failed to create ZCode session: timeout',
  });

  assert.equal(sent.length, 1);
  const message = sent[0] as NormalizedMessage;
  assert.equal(message.kind, 'error');
  assert.equal(message.sessionId, 'app-sess-1');
  assert.equal(message.text, 'Failed to create ZCode session: timeout');
});

test('runtime failure after a self-reported error is not duplicated', () => {
  const { run, sent } = createRun([{ kind: 'error' }]);

  emitRuntimeFailureFallback(run, {
    provider: 'claude',
    sessionId: 'app-sess-2',
    message: 'spawn claude ENOENT',
  });

  assert.equal(sent.length, 0);
});

test('chat.send strips server-reserved forceNewSession from client runtime options', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-ws-reserved-opts-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const capturedOptions: AnyRecord[] = [];
  let runDone!: () => void;
  const runFinished = new Promise<void>((resolve) => {
    runDone = resolve;
  });

  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.send = () => undefined;

  try {
    const sessionId = 'sess-reserved-opts-1';
    sessionsDb.createAppSession(sessionId, 'antigravity', tempDirectory);
    sessionsDb.assignProviderSessionId(sessionId, 'native-agy-1');

    handleChatConnection(
      socket as never,
      { user: { id: 1 } } as never,
      {
        runtime: {
          hasRuntime: () => true,
          run: async (_provider: string, _command: string, options: AnyRecord) => {
            capturedOptions.push(options);
            runDone();
            return { terminalStatus: 'completed' };
          },
          abort: async () => true,
          stopBackgroundTask: async () => false,
          steer: async () => false,
          askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
          hasBackgroundWork: () => false,
          hasSessionWork: () => false,
          isBackgroundWorkPending: () => false,
          resolveToolApproval: () => undefined,
          getPendingApprovalsForSession: () => [],
        } as never,
      },
    );

    socket.emit('message', JSON.stringify({
      type: 'chat.send',
      sessionId,
      command: 'hello',
      options: {
        forceNewSession: true,
        model: 'gemini-4-neon-high',
      },
    }));

    await runFinished;
    // Wait for dispatchRun's `finally` (completeRunIfCurrent + touchSession) before closing DB.
    const settleDeadline = Date.now() + 1_000;
    while (chatRunRegistry.isProcessing(sessionId) && Date.now() < settleDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(capturedOptions.length, 1);
    assert.equal('forceNewSession' in capturedOptions[0], false);
    assert.equal(capturedOptions[0].model, 'gemini-4-neon-high');
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('runDetachedChatTurn for IM observes runId/outbound events without overwriting session permission_mode and abortDetachedChatTurn enforces expectedRunId', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-ws-im-detached-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    const sessionId = 'sess-im-detached-1';
    sessionsDb.createAppSession(sessionId, 'zcode', tempDirectory);
    sessionsDb.setSessionPermissionMode(sessionId, 'bypassPermissions');

    const observedRunIds: string[] = [];
    const observedEvents: NormalizedMessage[] = [];
    const capturedOptions: AnyRecord[] = [];
    let releaseRun!: () => void;
    const holdRun = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let runStarted!: () => void;
    const waitRunStarted = new Promise<void>((resolve) => {
      runStarted = resolve;
    });

    const dependencies = {
      runtime: {
        hasRuntime: () => true,
        run: async (_provider: string, _command: string, options: AnyRecord, writer: { send: (msg: unknown) => void }) => {
          capturedOptions.push(options);
          runStarted();
          writer.send({
            kind: 'text',
            role: 'assistant',
            provider: 'zcode',
            id: 'msg-1',
            content: 'hello from im run',
            timestamp: new Date().toISOString(),
          });
          await holdRun;
          return { terminalStatus: 'interrupted' };
        },
        abort: async () => {
          releaseRun();
          return true;
        },
        stopBackgroundTask: async () => false,
        steer: async () => false,
        askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
        hasBackgroundWork: () => false,
        hasSessionWork: () => false,
        isBackgroundWorkPending: () => false,
        resolveToolApproval: () => undefined,
        getPendingApprovalsForSession: () => [],
      } as never,
    };

    const turnPromise = runDetachedChatTurn(
      {
        sessionId,
        userId: 1,
        content: 'ping',
        options: { permissionMode: 'default' },
        botRunSource: 'im',
        permissionCeiling: 'default',
        onRunCreated: ({ runId }) => observedRunIds.push(runId),
        onOutboundEvent: (message) => observedEvents.push(message),
      },
      dependencies,
    );

    await waitRunStarted;
    assert.equal(observedRunIds.length, 1);

    const mismatch = await abortDetachedChatTurn(
      { sessionId, expectedRunId: 'wrong-run-id' },
      dependencies,
    );
    assert.deepEqual(mismatch, { aborted: false, reason: 'run_id_mismatch' });

    const aborted = await abortDetachedChatTurn(
      { sessionId, expectedRunId: observedRunIds[0] },
      dependencies,
    );
    assert.deepEqual(aborted, { aborted: true });

    await turnPromise;
    assert.equal(capturedOptions[0]?.strictPermissionMode, true);
    assert.equal('onRunCreated' in capturedOptions[0], false);
    assert.equal('onOutboundEvent' in capturedOptions[0], false);
    assert.equal(sessionsDb.getSessionById(sessionId)?.permission_mode, 'bypassPermissions');
    assert.ok(observedEvents.some((event) => event.kind === 'text' && event.content === 'hello from im run'));
    assert.ok(observedEvents.some((event) => event.kind === 'complete' && event.aborted === true));
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('chat-websocket fails closed with BOT_RUNTIME_UNAVAILABLE when session.bot_id is set without botSessionTurnHook', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bot-failclosed-'));
  const projectPath = path.join(tempDirectory, 'project');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(projectPath, { recursive: true });
  const databasePath = path.join(tempDirectory, 'auth.db');
  const sessionId = 'bot-sess-failclosed';

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  let runtimeRunCalls = 0;
  setBotSessionTurnHook(null);
  try {
    sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Bot Fail Closed');
    sessionsDb.setSessionBotId(sessionId, 'bot-missing-hook');

    const sent: AnyRecord[] = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      userId: 1,
      send(raw: string) {
        sent.push(JSON.parse(raw) as AnyRecord);
      },
    });

    const dependencies = {
      runtime: {
        hasRuntime: () => true,
        supportsInputAcceptance: () => false,
        hasBackgroundWork: () => false,
        async run() {
          runtimeRunCalls += 1;
          return { success: true };
        },
        async abort() {
          return true;
        },
        stopBackgroundTask: async () => false,
        steer: async () => false,
        askSideQuestion: async () => ({ status: 'error' as const, error: 'unused', answer: '' }),
        isBackgroundWorkPending: () => false,
        resolveToolApproval: () => undefined,
        getPendingApprovalsForSession: () => [],
      },
    };

    handleChatConnection(socket as never, { user: { id: 1 } } as never, dependencies);
    socket.emit('message', JSON.stringify({
      type: 'chat.send',
      sessionId,
      content: 'hello without hook',
    }));

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(runtimeRunCalls, 0);
    const errorFrame = sent.find((msg) => msg.type === 'error' || msg.code === 'BOT_RUNTIME_UNAVAILABLE');
    assert.ok(errorFrame, `expected BOT_RUNTIME_UNAVAILABLE error frame, got ${JSON.stringify(sent)}`);
    assert.equal(errorFrame.code, 'BOT_RUNTIME_UNAVAILABLE');

    const detachedResult = await runDetachedChatTurn(
      { sessionId, userId: 1, content: 'detached without hook' },
      dependencies,
    );
    assert.equal(detachedResult.started, false);
    assert.equal(runtimeRunCalls, 0);
  } finally {
    setBotSessionTurnHook(null);
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('runDetachedChatTurn autoDenyPermissionRequests immediately denies tool approval and strips client-forged flags', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-autodeny-'));
  const projectPath = path.join(tempDirectory, 'project');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(projectPath, { recursive: true });
  const databasePath = path.join(tempDirectory, 'auth.db');
  const sessionId = 'sess-autodeny';

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  const resolvedApprovals: Array<{ requestId: string; decision: { allow: boolean; message?: string } }> = [];
  const capturedOptions: AnyRecord[] = [];
  try {
    sessionsDb.createAppSession(sessionId, 'codex', projectPath, 'Auto Deny Check');
    const dependencies = {
      runtime: {
        hasRuntime: () => true,
        supportsInputAcceptance: () => false,
        hasBackgroundWork: () => false,
        resolveToolApproval(requestId: string, decision: { allow: boolean; message?: string }) {
          resolvedApprovals.push({ requestId, decision });
          return true;
        },
        async run(_provider: string, _command: string, options: AnyRecord, writer: { send: (msg: NormalizedMessage) => void }) {
          capturedOptions.push({ ...options });
          writer.send({
            kind: 'permission_request',
            id: 'perm-1',
            provider: 'codex',
            requestId: 'req-write-1',
            toolName: 'Bash',
            input: { command: 'rm -rf /tmp/x' },
            timestamp: new Date().toISOString(),
          } as unknown as NormalizedMessage);
          await new Promise((resolve) => setTimeout(resolve, 40));
          writer.send({
            kind: 'complete',
            id: 'complete-1',
            provider: 'codex',
            exitCode: 0,
            timestamp: new Date().toISOString(),
          } as unknown as NormalizedMessage);
          return { success: true, terminalStatus: 'completed' };
        },
        async abort() {
          return true;
        },
        stopBackgroundTask: async () => false,
        steer: async () => false,
        askSideQuestion: async () => ({ status: 'error' as const, error: 'unused', answer: '' }),
        isBackgroundWorkPending: () => false,
        getPendingApprovalsForSession: () => [],
      },
    };

    const result = await runDetachedChatTurn(
      {
        sessionId,
        userId: null,
        content: 'check read-only',
        readOnlySandbox: true,
        autoDenyPermissionRequests: true,
      },
      dependencies,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(result.started, true);
    assert.equal(capturedOptions[0]?.readOnlySandbox, true);
    assert.equal(capturedOptions[0]?.strictPermissionMode, true);
    assert.equal('autoDenyPermissionRequests' in capturedOptions[0], false);
    assert.equal(resolvedApprovals.length, 1);
    assert.equal(resolvedApprovals[0]?.requestId, 'req-write-1');
    assert.equal(resolvedApprovals[0]?.decision.allow, false);
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
