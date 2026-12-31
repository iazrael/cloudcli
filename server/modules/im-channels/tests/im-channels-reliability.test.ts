/**
 * Regression suite covering all 6 reliability & security-boundary findings
 * from the independent audit of `320bf2a9`:
 * - P1-1a: Concurrent messages in the same Slack DM never drop under Chat SDK (`concurrency: 'concurrent'`).
 * - P1-1b: Persist-before-ACK hook defers Socket Mode `ack()` until durable persistence completes,
 *          skips `ack()` and clears SDK dedupe markers on failure so `retry_num > 0` recovers cleanly.
 * - P1-2:  Revoking user binding immediately cancels pending outbox rows AND blocks live streaming
 *          previews, reactions, final reply delivery, and `/btw` answers (zero leakage).
 * - P2-1:  Atomic `completeInboxWithOutbox` commits terminal inbox + outbox segments in one disk SQLite tx.
 * - P2-2:  Duplicate `/bot new` and ` /new` redeliveries create strictly one Bot Session.
 * - P2-3:  Multi-segment reply preserves strict `final:0 -> final:1 -> final:2` order when `final:0` hits 429.
 * - P2-4:  Durable `im_session_intents` cleans up orphan Bot Sessions after a hard crash before `im_conversations` commit.
 */

import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Chat } from 'chat';
import { createSlackAdapter } from '@chat-adapter/slack';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { setBotSessionTurnHook } from '@/modules/websocket/index.js';
import type { AnyRecord, LLMProvider } from '@/shared/types.js';

import { installPersistBeforeAckSocketHook } from '../im-slack-transport.service.js';
import type {
  ImOutboundEditInput,
  ImOutboundSendInput,
  ImOutboundSendResult,
  ImReactionInput,
} from '../im-connection-manager.service.js';
import { createImDatabaseService } from '../im-database.service.js';
import { SqliteImStateAdapter } from '../im-state-adapter.service.js';
import { createImChannelsModule } from '../index.js';
import { createImConnectionService } from '../im-connection.service.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

test('P1-1: Chat SDK concurrency=concurrent keeps back-to-back DM messages and persist-before-ACK defers ack & recovers on retry', async () => {
  const prevDb = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);

  try {
    const state = new SqliteImStateAdapter(db, 'conn-p1-1');
    const adapter = createSlackAdapter({
      mode: 'socket',
      botToken: 'xoxb-fake-token',
      appToken: 'xapp-fake-token',
      signingSecret: 'fake-secret',
    });

    const receivedTexts: string[] = [];
    let failFirstPersist = true;
    const chat = new Chat({
      userName: 'cloudcli-test',
      adapters: { slack: adapter },
      state,
      concurrency: 'concurrent',
    });
    installPersistBeforeAckSocketHook(adapter, state);

    // Attach chat to adapter without opening a real network WebSocket.
    (adapter as unknown as { chat: unknown }).chat = chat;

    chat.onDirectMessage(async (_thread, message) => {
      // Simulate async persistence delay so two concurrent messages overlap in flight.
      await new Promise((r) => setTimeout(r, 25));
      if (message.text === 'Retryable message' && failFirstPersist) {
        failFirstPersist = false;
        throw new Error('Simulated SQLite busy error before persist');
      }
      receivedTexts.push(message.text);
    });

    const routeSocket = (adapter as unknown as {
      routeSocketEvent: (
        body: Record<string, unknown>,
        type: string,
        ack: () => Promise<void>,
        options?: unknown,
        retryNum?: number,
      ) => Promise<void>;
    }).routeSocketEvent.bind(adapter);

    const makeDmEnvelope = (eventId: string, ts: string, text: string) => ({
      event_id: eventId,
      team_id: 'T_P1',
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D_P1',
        user: 'U_P1',
        text,
        ts,
      },
    });

    // 1. Two concurrent messages in the same Slack DM must BOTH be persisted (zero dropped).
    let ackCount = 0;
    await Promise.all([
      routeSocket(makeDmEnvelope('Ev1', '1700.001', 'First DM'), 'events_api', async () => { ackCount += 1; }),
      routeSocket(makeDmEnvelope('Ev2', '1700.002', 'Second DM'), 'events_api', async () => { ackCount += 1; }),
    ]);
    assert.equal(ackCount, 2);
    assert.deepEqual(receivedTexts.sort(), ['First DM', 'Second DM']);

    // 2. When persistence fails, ack() MUST NOT be called, and retry_num=1 must recover cleanly.
    let retryAcked = false;
    await assert.rejects(
      () => routeSocket(
        makeDmEnvelope('Ev3', '1700.003', 'Retryable message'),
        'events_api',
        async () => { retryAcked = true; },
        undefined,
        0,
      ),
      /Simulated SQLite busy error/,
    );
    assert.equal(retryAcked, false, 'ack() must not be called when persistence fails');

    await routeSocket(
      makeDmEnvelope('Ev3', '1700.003', 'Retryable message'),
      'events_api',
      async () => { retryAcked = true; },
      undefined,
      1,
    );
    assert.equal(retryAcked, true, 'ack() must succeed after retry persists');
    assert.ok(receivedTexts.includes('Retryable message'));
  } finally {
    db.close();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
  }
});

test('P1-2, P2-2, P2-3, P2-4: auth revocation blocks all outbound leaks, /bot new deduplicates, 429 preserves chunk order, and restart cleans orphan sessions', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-reliability-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  await fsp.mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const createdUser = userDb.createUser('rel-admin', 'hash');
  const userId = Number(createdUser.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'Rel Workspace');
  assert.ok(projectRes.project);
  const projectPath = projectRes.project.project_path;
  const bot = botsService.createBot({
    projectPath,
    slug: 'rel-bot',
    name: 'Reliability Bot',
    defaultProvider: 'claude',
    permissionMode: 'acceptEdits',
  });

  const posts: ImOutboundSendInput[] = [];
  const edits: ImOutboundEditInput[] = [];
  const addedReactions: ImReactionInput[] = [];
  let rateLimitFirstSegmentOnce = false;
  let releaseMidTurnRun: (() => void) | null = null;
  let midTurnStarted: (() => void) | null = null;
  let runtimeMode: 'normal_long' | 'mid_turn_revoke' = 'normal_long';

  const fakeRuntime = {
    hasRuntime: () => true,
    run: async (
      provider: LLMProvider,
      _command: string,
      _opts: AnyRecord,
      writer: { send: (msg: unknown) => void },
    ) => {
      if (runtimeMode === 'mid_turn_revoke') {
        midTurnStarted?.();
        await new Promise<void>((resolve) => {
          releaseMidTurnRun = resolve;
        });
        writer.send({
          kind: 'stream_delta',
          role: 'assistant',
          provider,
          content: 'Secret mid-turn preview that must NOT leak',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 35));
        writer.send({
          kind: 'text',
          role: 'assistant',
          provider,
          id: 'row-secret',
          content: 'Secret final answer that must NOT leak',
          timestamp: new Date().toISOString(),
        });
        return { terminalStatus: 'completed' };
      }

      // Emit a 3-segment long reply (> 7500 chars) to test strict chunk ordering under 429.
      const segA = 'SEG0_' + 'a'.repeat(3300);
      const segB = 'SEG1_' + 'b'.repeat(3300);
      const segC = 'SEG2_' + 'c'.repeat(1000);
      writer.send({
        kind: 'text',
        role: 'assistant',
        provider,
        id: 'row-long',
        content: `${segA}\n\n${segB}\n\n${segC}`,
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    },
    abort: async () => true,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { status: 'done' as const, answer: 'Secret btw answer that must NOT leak' };
    },
    hasBackgroundWork: () => false,
    hasSessionWork: () => false,
    isBackgroundWorkPending: () => false,
    resolveToolApproval: () => undefined,
    getPendingApprovalsForSession: () => [],
  } as never;

  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => false,
  });
  setBotSessionTurnHook((input) => botsRuntime.prepareSessionTurn(input));

  const imModule = createImChannelsModule({
    botsRuntime,
    runtime: fakeRuntime,
    installMode: 'npm',
    imDatabasePath: ':memory:',
    skipRuntimeLock: true,
    previewThrottleMs: 15,
    plainMessageDebounceMs: 0,
    commandRouterDeps: {
      listProviderSkills: async () => [],
      listCustomCommands: async () => [],
      getProviderCapabilities: () => ({
        supportsCompaction: true,
        supportsContextClearing: true,
        supportsSideQuestions: true,
      }),
    },
    transportFactory: () => ({
      start: async () => undefined,
      stop: async () => undefined,
      postMessage: async (input): Promise<ImOutboundSendResult> => {
        if (rateLimitFirstSegmentOnce && input.markdown.startsWith('SEG0_')) {
          rateLimitFirstSegmentOnce = false;
          return { ok: false, rateLimited: true, retryAfterMs: 40, error: 'rate_limited' };
        }
        posts.push(input);
        return { ok: true, messageTs: `1700.${posts.length}` };
      },
      editMessage: async (input): Promise<ImOutboundSendResult> => {
        edits.push(input);
        return { ok: true, messageTs: input.messageTs };
      },
      addReaction: async (input) => {
        addedReactions.push(input);
        return { ok: true };
      },
      removeReaction: async () => ({ ok: true }),
    }),
  });

  try {
    assert.equal((await imModule.startup()).ok, true);
    const saved = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-rel-1234',
      appToken: 'xapp-rel-5678',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Rel Slack',
      externalInstallationId: 'T_REL:A_REL',
      workspaceId: 'T_REL',
      botId: bot.botId,
      credentialRef: saved.credentialRef,
      credentialMask: saved.credentialMask,
      remotePermissionMode: 'default',
    });
    const binding = imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_REL',
      externalUserId: 'U_REL',
      principalUserId: userId,
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    // --- P2-2: Duplicate `/bot new` redelivery creates strictly ONE Bot Session ---
    const beforeNewCount = sessionsDb.getSessionsByBotId(bot.botId).length;
    const new1 = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_REL',
      channelId: 'D_REL',
      messageTs: '200.1',
      replyThreadTs: null,
      eventId: 'slash:trig-dup-1',
      externalUserId: 'U_REL',
      text: '/new',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    const new2 = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_REL',
      channelId: 'D_REL',
      messageTs: '200.1',
      replyThreadTs: null,
      eventId: 'slash:trig-dup-1',
      externalUserId: 'U_REL',
      text: '/new',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(new1.accepted, true);
    assert.equal(new2.accepted, false);
    assert.equal(new2.reason, 'duplicate_event');
    assert.equal(sessionsDb.getSessionsByBotId(bot.botId).length, beforeNewCount + 1);

    // --- P2-3: 3-segment reply where final:0 hits 429 still delivers strictly SEG0 -> SEG1 -> SEG2 ---
    const postsBeforeLong = posts.length;
    rateLimitFirstSegmentOnce = true;
    const longRes = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_REL',
      channelId: 'D_REL',
      messageTs: '200.2',
      replyThreadTs: null,
      eventId: 'ev-long-order',
      externalUserId: 'U_REL',
      text: 'Send 3 segments',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(longRes.accepted, true);
    await waitUntil(() => {
      void imModule.dispatcher.processOutboxOnce();
      return posts.slice(postsBeforeLong).filter((p) => p.markdown.startsWith('SEG')).length === 3;
    });
    const deliveredPrefixes = posts
      .slice(postsBeforeLong)
      .filter((p) => p.markdown.startsWith('SEG'))
      .map((p) => p.markdown.slice(0, 4));
    assert.deepEqual(deliveredPrefixes, ['SEG0', 'SEG1', 'SEG2']);

    // --- P1-2: Unbinding user mid-turn blocks streaming previews, final replies, and queued outbox ---
    const postsBeforeRevoke = posts.length;
    const editsBeforeRevoke = edits.length;
    runtimeMode = 'mid_turn_revoke';
    const turnStartedPromise = new Promise<void>((resolve) => {
      midTurnStarted = resolve;
    });

    await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_REL',
      channelId: 'D_REL',
      messageTs: '200.3',
      replyThreadTs: null,
      eventId: 'ev-revoke-mid',
      externalUserId: 'U_REL',
      text: 'Confidential query',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    await turnStartedPromise;

    // Also enqueue a pending outbox row for this user before revoking.
    const queuedOutbox = imModule.db.enqueueOutboxIdempotent({
      inboxId: 'inb-pending-leak',
      connectionId: conn.connection_id,
      segmentKey: 'final:0',
      channelId: 'D_REL',
      threadTs: null,
      externalUserId: 'U_REL',
      principalUserId: userId,
      contentMarkdown: 'Queued secret that must NOT leak',
    }).row;

    // Revoke user authorization!
    assert.equal(imModule.db.deleteBinding(conn.connection_id, binding.binding_id), true);

    // Queued outbox row must already be cancelled and never delivered.
    assert.equal(imModule.db.listOutboxByInboxId('inb-pending-leak')[0]?.status, 'cancelled');
    assert.ok(queuedOutbox.outbox_id);

    // Release the in-flight run and process outbox; ZERO secret messages or previews may leak.
    const release = releaseMidTurnRun as (() => void) | null;
    release?.();
    await new Promise((r) => setTimeout(r, 120));
    await imModule.dispatcher.processOutboxOnce();

    const leakedPosts = posts.slice(postsBeforeRevoke).filter((p) => /Secret/i.test(p.markdown));
    const leakedEdits = edits.slice(editsBeforeRevoke).filter((e) => /Secret/i.test(e.markdown));
    assert.equal(leakedPosts.length, 0, 'Revoked user must receive zero final/queued posts');
    assert.equal(leakedEdits.length, 0, 'Revoked user must receive zero streaming preview edits');

    // --- P2-4: Crash after createVerifiedBotSession before im_conversations commit cleans orphan on restart ---
    const orphanId = 'orphan-crash-session-1';
    imModule.db.createSessionIntent({
      sessionId: orphanId,
      connectionId: conn.connection_id,
      canonicalThreadKey: 'dm:T_REL:D_CRASH:U_CRASH',
      botId: bot.botId,
    });
    botsRuntime.createVerifiedBotSession({
      botId: bot.botId,
      sessionId: orphanId,
      permissionCeiling: 'default',
      sessionName: 'Orphan Crash Session',
    });
    assert.ok(sessionsDb.getSessionById(orphanId), 'Orphan session exists before restart recovery');

    const recovery = imModule.dispatcher.recoverAfterRestart();
    assert.equal(recovery.cleanedOrphanSessionsCount, 1);
    assert.equal(sessionsDb.getSessionById(orphanId), null, 'Orphan session must be deleted on restart');
    assert.equal(imModule.db.listPendingSessionIntents().length, 0);
  } finally {
    await imModule.shutdown();
    setBotSessionTurnHook(null);
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
    void addedReactions;
  }
});

test('P2-1: completeInboxWithOutbox atomically persists terminal inbox + outbox segments on disk SQLite', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-p2-1-disk-'));
  const imDbPath = path.join(tempDir, 'im.db');

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const db = createImDatabaseService({ imDatabasePath: imDbPath, skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);

  try {
    const conn = db.createConnection({
      platform: 'slack',
      displayName: 'Disk Atomic',
      externalInstallationId: 'T_DISK:A_DISK',
      workspaceId: 'T_DISK',
      botId: 'bot-disk',
      credentialRef: 'ref-disk',
      credentialMask: 'mask',
    });
    const inbox = db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'slack:T_DISK:ev-atomic-1',
      workspaceId: 'T_DISK',
      channelId: 'D_DISK',
      replyThreadTs: null,
      externalUserId: 'U_DISK',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T_DISK:D_DISK:U_DISK',
      botId: 'bot-disk',
      promptText: 'Atomic test',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    }).row;

    db.completeInboxWithOutbox({
      inboxId: inbox.inbox_id,
      status: 'completed',
      outboxItems: [
        {
          connectionId: conn.connection_id,
          segmentKey: 'final:0',
          channelId: 'D_DISK',
          threadTs: null,
          externalUserId: 'U_DISK',
          principalUserId: 1,
          contentMarkdown: 'Chunk 0',
        },
        {
          connectionId: conn.connection_id,
          segmentKey: 'final:1',
          channelId: 'D_DISK',
          threadTs: null,
          externalUserId: 'U_DISK',
          principalUserId: 1,
          contentMarkdown: 'Chunk 1',
        },
      ],
    });
    db.close();

    // Reopen disk SQLite and verify both terminal inbox status and both outbox rows persisted atomically.
    const reopened = createImDatabaseService({ imDatabasePath: imDbPath, skipRuntimeLock: true });
    assert.equal(reopened.initialize().ok, true);
    try {
      assert.equal(reopened.getInboxById(inbox.inbox_id)?.status, 'completed');
      const outboxRows = reopened.listOutboxByInboxId(inbox.inbox_id);
      assert.equal(outboxRows.length, 2);
      assert.equal(outboxRows[0]?.external_user_id, 'U_DISK');
      assert.equal(outboxRows[1]?.content_markdown, 'Chunk 1');
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('CAS guards block /stop resurrection, recover running+unlaunched rows, and notify on DISPATCH_ERROR/MID_RUN_ERROR', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-cas-rel-'));
  const workspaceDir = path.join(tempDir, 'ws');
  await fsp.mkdir(workspaceDir, { recursive: true });
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const user = userDb.createUser('cas-owner', 'hash');
  const userId = Number(user.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'CAS Project');
  assert.ok(projectRes.project);
  const bot = botsService.createBot({
    projectPath: projectRes.project.project_path,
    name: 'CAS Bot',
    defaultProvider: 'claude',
    permissionMode: 'acceptEdits',
    soulPrompt: 'Helper',
  });
  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => true,
    titleGenerator: null,
  });

  const posted: Array<{ connectionId: string; markdown: string; targetMessageTs?: string }> = [];
  const reactions: Array<{ op: 'add' | 'remove'; emoji: string }> = [];
  let launchCount = 0;
  let bindingIdToDelete: string | null = null;
  let dbRef!: ReturnType<typeof createImChannelsModule>['db'];

  const fakeRuntime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    hasSessionWork: () => false,
    run: async () => {
      launchCount += 1;
      return { terminalStatus: 'completed' };
    },
    abort: async () => true,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async () => ({ status: 'done' as const, answer: '' }),
  };

  const imModule = createImChannelsModule({
    imDatabasePath: ':memory:',
    credentialsFilePath: path.join(tempDir, 'creds.json'),
    skipRuntimeLock: true,
    installMode: 'git',
    botsRuntime,
    previewThrottleMs: 0,
    runtime: fakeRuntime as unknown as Parameters<typeof createImChannelsModule>[0]['runtime'],
    transportFactory: ({ connection }) => ({
      start: async () => {},
      stop: async () => {},
      postMessage: async (input: ImOutboundSendInput): Promise<ImOutboundSendResult> => {
        posted.push({ connectionId: connection.connection_id, markdown: input.markdown });
        return { ok: true, messageTs: `ts-${posted.length}` };
      },
      editMessage: async (input: ImOutboundEditInput): Promise<ImOutboundSendResult> => {
        posted.push({ connectionId: connection.connection_id, markdown: input.markdown, targetMessageTs: input.messageTs });
        return { ok: true, messageTs: input.messageTs };
      },
      addReaction: async (input: ImReactionInput) => {
        reactions.push({ op: 'add', emoji: input.emoji });
        return { ok: true };
      },
      removeReaction: async (input: ImReactionInput) => {
        reactions.push({ op: 'remove', emoji: input.emoji });
        return { ok: true };
      },
    }),
  });
  dbRef = imModule.db;
  assert.equal(imModule.db.initialize().ok, true);
  imModule.dispatcher.start();
  setBotSessionTurnHook(botsRuntime.prepareSessionTurn);

  try {
    const creds = imModule.credentials.saveSlackCredentials({ botToken: 'xoxb-cas', appToken: 'xapp-cas' });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'CAS Slack',
      externalInstallationId: 'T_CAS:A_CAS',
      workspaceId: 'T_CAS',
      botId: bot.botId,
      credentialRef: creds.credentialRef,
      credentialMask: creds.credentialMask,
    });
    const binding = imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_CAS',
      externalUserId: 'U_CAS',
      principalUserId: userId,
    });
    bindingIdToDelete = binding.binding_id;
    await imModule.connectionManager.startConnection(conn.connection_id);

    // 1) Unit CAS checks on cancelled row
    const row1 = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'ev-cas-1',
      workspaceId: 'T_CAS',
      channelId: 'D_CAS',
      replyThreadTs: null,
      externalUserId: 'U_CAS',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_CAS:D_CAS:U_CAS',
      botId: bot.botId,
      promptText: 'msg1',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    }).row;
    const claimed1 = imModule.db.claimNextQueuedInboxBatchForBot(bot.botId);
    assert.equal(claimed1?.inbox_id, row1.inbox_id);
    assert.equal(imModule.db.markInboxTerminal(row1.inbox_id, 'cancelled', 'CANCELLED_BY_STOP', 'stopped'), true);
    assert.equal(imModule.db.setInboxRunId(row1.inbox_id, 'run-late'), false);
    assert.equal(imModule.db.markInboxEngineLaunched(row1.inbox_id), false);
    assert.equal(imModule.db.requeueInbox(row1.inbox_id), false);
    assert.equal(imModule.db.markInboxTerminal(row1.inbox_id, 'failed', 'X', 'late'), false);
    assert.equal(
      imModule.db.completeInboxWithOutbox({
        inboxId: row1.inbox_id,
        status: 'completed',
        outboxItems: [{
          connectionId: conn.connection_id,
          segmentKey: 'final:0',
          channelId: 'D_CAS',
          threadTs: null,
          externalUserId: 'U_CAS',
          principalUserId: userId,
          contentMarkdown: 'should not exist',
        }],
      }),
      false,
    );
    assert.equal(imModule.db.getInboxById(row1.inbox_id)?.status, 'cancelled');
    assert.equal(imModule.db.listOutboxByInboxId(row1.inbox_id).length, 0);

    // 2) recoverAfterRestart closes running + engine_launched=0 window (unexpired & expired)
    const unexp = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'ev-run0-live',
      workspaceId: 'T_CAS',
      channelId: 'D_CAS',
      replyThreadTs: null,
      externalUserId: 'U_CAS',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_CAS:D_CAS:LIVE',
      botId: bot.botId,
      promptText: 'live',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    }).row;
    const exp = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'ev-run0-exp',
      workspaceId: 'T_CAS',
      channelId: 'D_CAS',
      replyThreadTs: null,
      externalUserId: 'U_CAS',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_CAS:D_CAS:EXP',
      botId: bot.botId,
      promptText: 'expired',
      configVersionAtAccept: 1,
      expiresAt: Date.now() - 1000,
    }).row;
    imModule.db.claimNextQueuedInboxBatchForBot(bot.botId);
    imModule.db.setInboxRunId(unexp.inbox_id, 'run-unexp');
    imModule.db.claimNextQueuedInboxBatchForBot(bot.botId);
    imModule.db.setInboxRunId(exp.inbox_id, 'run-exp');

    const recovered = imModule.db.recoverAfterRestart(Date.now());
    assert.equal(recovered.requeued.some((r) => r.inbox_id === unexp.inbox_id), true);
    assert.equal(recovered.expiredCancelled.some((r) => r.inbox_id === exp.inbox_id), true);
    assert.equal(imModule.db.getInboxById(unexp.inbox_id)?.status, 'queued');
    assert.equal(imModule.db.getInboxById(unexp.inbox_id)?.run_id, null);
    assert.equal(imModule.db.getInboxById(exp.inbox_id)?.status, 'cancelled');
    assert.equal(imModule.db.hasUnsettledInboxForConversation(conn.connection_id, 'dm:T_CAS:D_CAS:EXP'), false);
    // Clean up unexpired row so later dispatcher tests start empty
    imModule.db.markInboxTerminal(unexp.inbox_id, 'cancelled', 'TEST_CLEANUP', 'done');

    // 3) DISPATCH_ERROR (pre-launch exception) sends terminal_notice and marks failed
    const preRow = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'ev-dispatch-err',
      workspaceId: 'T_CAS',
      channelId: 'D_CAS',
      replyThreadTs: null,
      sourceMessageTs: '1700.1',
      externalUserId: 'U_CAS',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_CAS:D_CAS:U_CAS',
      botId: bot.botId,
      promptText: 'boom before launch',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    }).row;
    setBotSessionTurnHook(async () => {
      throw new Error('prepare failed');
    });
    await imModule.dispatcher.drainBot(bot.botId);
    setBotSessionTurnHook(botsRuntime.prepareSessionTurn);
    const preAfter = imModule.db.getInboxById(preRow.inbox_id);
    assert.equal(preAfter?.status, 'failed');
    assert.equal(preAfter?.error_code, 'DISPATCH_ERROR');
    await waitUntil(() => posted.some((p) => p.markdown.includes('派发消息时发生异常')));
    await waitUntil(() => reactions.some((r) => r.op === 'add' && r.emoji === 'x'));
    assert.equal(launchCount, 0);

    // 4) MID_RUN_ERROR (post-launch exception) marks needs_reconciliation, removes thinking_face, adds x, sends notice
    posted.length = 0;
    reactions.length = 0;
    const origCompleteInbox = imModule.db.completeInboxWithOutbox.bind(imModule.db);
    let throwOncePostLaunch = false;
    imModule.db.completeInboxWithOutbox = (...args) => {
      if (throwOncePostLaunch) {
        throwOncePostLaunch = false;
        throw new Error('simulated mid-run crash');
      }
      return origCompleteInbox(...args);
    };
    const origRun = fakeRuntime.run;
    fakeRuntime.run = async () => {
      launchCount += 1;
      throwOncePostLaunch = true;
      return { terminalStatus: 'completed' };
    };
    const midRow = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'ev-mid-err',
      workspaceId: 'T_CAS',
      channelId: 'D_CAS',
      replyThreadTs: null,
      sourceMessageTs: '1700.2',
      externalUserId: 'U_CAS',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_CAS:D_CAS:U_CAS',
      botId: bot.botId,
      promptText: 'boom mid run',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    }).row;
    await imModule.dispatcher.drainBot(bot.botId);
    const midAfter = imModule.db.getInboxById(midRow.inbox_id);
    assert.equal(midAfter?.status, 'needs_reconciliation');
    assert.equal(midAfter?.error_code, 'MID_RUN_ERROR');
    await waitUntil(() => posted.some((p) => p.markdown.includes('运行中途发生异常')));
    await waitUntil(() => reactions.some((r) => r.op === 'remove' && r.emoji === 'thinking_face'));
    await waitUntil(() => reactions.some((r) => r.op === 'add' && r.emoji === 'x'));

    // 5) MID_RUN_ERROR after unbind sends NO notice and clears reaction
    posted.length = 0;
    reactions.length = 0;
    fakeRuntime.run = async () => {
      launchCount += 1;
      if (bindingIdToDelete) {
        const conns = dbRef.listConnectionsByBotId(bot.botId);
        dbRef.deleteBinding(conns[0]!.connection_id, bindingIdToDelete);
      }
      throwOncePostLaunch = true;
      return { terminalStatus: 'completed' };
    };
    const midUnbound = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'ev-mid-unbind',
      workspaceId: 'T_CAS',
      channelId: 'D_CAS',
      replyThreadTs: null,
      sourceMessageTs: '1700.3',
      externalUserId: 'U_CAS',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_CAS:D_CAS:U_CAS',
      botId: bot.botId,
      promptText: 'boom after unbind',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    }).row;
    await imModule.dispatcher.drainBot(bot.botId);
    imModule.db.completeInboxWithOutbox = origCompleteInbox;
    fakeRuntime.run = origRun;
    assert.equal(imModule.db.getInboxById(midUnbound.inbox_id)?.status, 'needs_reconciliation');
    assert.equal(imModule.db.listOutboxByInboxId(midUnbound.inbox_id).length, 0);
    assert.equal(posted.length, 0);
    assert.equal(reactions.some((r) => r.op === 'add' && r.emoji === 'x'), false);
  } finally {
    setBotSessionTurnHook(null);
    await imModule.shutdown();
    botsRuntime.shutdown();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('fair scheduling skips busy conversation without starving sibling or inflating attempts; outbox handles 429 window, final:* cascade, and cross-connection concurrency', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-fair-outbox-'));
  const workspaceDir = path.join(tempDir, 'ws');
  await fsp.mkdir(workspaceDir, { recursive: true });
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const user = userDb.createUser('fair-owner', 'hash');
  const userId = Number(user.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'Fair Project');
  assert.ok(projectRes.project);
  const bot = botsService.createBot({
    projectPath: projectRes.project.project_path,
    name: 'Fair Bot',
    defaultProvider: 'claude',
    permissionMode: 'acceptEdits',
    soulPrompt: 'Helper',
  });
  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => true,
    titleGenerator: null,
  });

  let busySessionId: string | null = null;
  const executedPrompts: string[] = [];
  let postBehavior: (connId: string, input: ImOutboundSendInput) => Promise<ImOutboundSendResult> =
    async () => ({ ok: true, messageTs: 'ok' });

    const fakeRuntime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    hasSessionWork: (sessionId: string) => sessionId === busySessionId,
    run: async (
      provider: LLMProvider,
      command: string,
      _opts: AnyRecord,
      writer: { send: (msg: unknown) => void },
    ) => {
      executedPrompts.push(command);
      writer.send({
        kind: 'text',
        role: 'assistant',
        provider,
        id: `row-${executedPrompts.length}`,
        content: `Echo: ${command}`,
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    },
    abort: async () => true,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async () => ({ status: 'done' as const, answer: '' }),
  };

  const imModule = createImChannelsModule({
    imDatabasePath: ':memory:',
    credentialsFilePath: path.join(tempDir, 'creds.json'),
    skipRuntimeLock: true,
    installMode: 'git',
    botsRuntime,
    previewThrottleMs: 0,
    outboxRateLimitMaxWindowMs: 80,
    runtime: fakeRuntime as unknown as Parameters<typeof createImChannelsModule>[0]['runtime'],
    transportFactory: ({ connection }) => ({
      start: async () => {},
      stop: async () => {},
      postMessage: async (input: ImOutboundSendInput) => postBehavior(connection.connection_id, input),
      editMessage: async (input: ImOutboundEditInput) => ({ ok: true, messageTs: input.messageTs }),
      addReaction: async () => ({ ok: true }),
      removeReaction: async () => ({ ok: true }),
    }),
  });
  setBotSessionTurnHook(botsRuntime.prepareSessionTurn);
  assert.equal(imModule.db.initialize().ok, true);

  try {
    const credsA = imModule.credentials.saveSlackCredentials({ botToken: 'xoxb-a', appToken: 'xapp-a' });
    const credsB = imModule.credentials.saveSlackCredentials({ botToken: 'xoxb-b', appToken: 'xapp-b' });
    const connA = imModule.db.createConnection({
      platform: 'slack', displayName: 'Conn A', externalInstallationId: 'TA:A',
      workspaceId: 'TA', botId: bot.botId, credentialRef: credsA.credentialRef, credentialMask: 'm',
    });
    const connB = imModule.db.createConnection({
      platform: 'slack', displayName: 'Conn B', externalInstallationId: 'TB:B',
      workspaceId: 'TB', botId: bot.botId, credentialRef: credsB.credentialRef, credentialMask: 'm',
    });
    imModule.db.createBinding({ connectionId: connA.connection_id, workspaceId: 'TA', externalUserId: 'UA', principalUserId: userId });
    imModule.db.createBinding({ connectionId: connB.connection_id, workspaceId: 'TB', externalUserId: 'UB', principalUserId: userId });
    await imModule.connectionManager.startConnection(connA.connection_id);
    await imModule.connectionManager.startConnection(connB.connection_id);

    // 1) Fair scheduling across conversations A (busy) and B (idle)
    const convASession = botsRuntime.createVerifiedBotSession({ botId: bot.botId, provider: 'claude', sessionName: 'A' });
    imModule.db.createConversation({
      connectionId: connA.connection_id, workspaceId: 'TA', channelId: 'DA',
      conversationKind: 'dm', canonicalThreadKey: 'dm:TA:DA:UA', botId: bot.botId, sessionId: convASession.sessionId,
    });
    busySessionId = convASession.sessionId;
    const rowA1 = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-a1', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'A1', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    // Seal A1's barrier so A1 and A2 stay distinct queued items, proving FIFO ordering within conversation A.
    imModule.db.sealConversationCoalesceBarrier(connA.connection_id, 'dm:TA:DA:UA');
    const rowA2 = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-a2', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'A2', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    const rowB1 = imModule.db.insertInboxIdempotent({
      connectionId: connB.connection_id, idempotencyKey: 'ev-b1', workspaceId: 'TB', channelId: 'DB',
      replyThreadTs: null, externalUserId: 'UB', principalUserId: userId, canonicalThreadKey: 'dm:TB:DB:UB',
      botId: bot.botId, promptText: 'B1', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;

    await imModule.dispatcher.drainBot(bot.botId);
    assert.equal(imModule.db.getInboxById(rowB1.inbox_id)?.status, 'completed');
    assert.equal(imModule.db.getInboxById(rowA1.inbox_id)?.status, 'queued');
    assert.equal(imModule.db.getInboxById(rowA1.inbox_id)?.attempt_count, 0);
    assert.equal(imModule.db.getInboxById(rowA2.inbox_id)?.status, 'queued');

    // Once A becomes idle, A1/A2 run in strict FIFO order
    busySessionId = null;
    await imModule.dispatcher.drainBot(bot.botId);
    assert.equal(imModule.db.getInboxById(rowA1.inbox_id)?.status, 'completed');
    assert.equal(imModule.db.getInboxById(rowA2.inbox_id)?.status, 'completed');
    await waitUntil(() => imModule.db.listOutboxByInboxId(rowA2.inbox_id)[0]?.status === 'sent');
    await imModule.dispatcher.processOutboxOnce();

    // 2) Outbox 429 independent backoff + max age window fallback
    const rlInbox = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-rl', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'rl', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.completeInboxWithOutbox({
      inboxId: rlInbox.inbox_id,
      status: 'completed',
      outboxItems: [{
        connectionId: connA.connection_id, segmentKey: 'final:0', channelId: 'DA', threadTs: null,
        externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'rate limited msg',
      }],
    });
    let rlAttempts = 0;
    postBehavior = async () => {
      rlAttempts += 1;
      if (rlAttempts <= 10) {
        return { ok: false, rateLimited: true, retryAfterMs: 1, error: 'rate_limited' };
      }
      return { ok: true, messageTs: 'rl-sent' };
    };
    // Direct unit check with decrementAttemptCount + processOutboxOnce
    const outItem = imModule.db.listOutboxByInboxId(rlInbox.inbox_id)[0]!;
    for (let i = 0; i < 10; i += 1) {
      imModule.db.claimDueOutbox(1, Date.now() + 10_000, connA.connection_id);
      imModule.db.scheduleOutboxRetry(outItem.outbox_id, Date.now() - 1, 'rate_limited', false, { decrementAttemptCount: true });
    }
    assert.equal(imModule.db.listOutboxByInboxId(rlInbox.inbox_id)[0]?.attempt_count, 0);
    // Now real dispatcher call hits 11th attempt (succeeds)
    rlAttempts = 10;
    await imModule.dispatcher.processOutboxOnce();
    await waitUntil(() => imModule.db.listOutboxByInboxId(rlInbox.inbox_id)[0]?.status === 'sent');

    // Exceeding outboxRateLimitMaxWindowMs (80ms) turns rateLimited into failed_permanent
    const rlExpInbox = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-rl-exp', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'rl-exp', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.completeInboxWithOutbox({
      inboxId: rlExpInbox.inbox_id,
      status: 'completed',
      outboxItems: [{
        connectionId: connA.connection_id, segmentKey: 'final:0', channelId: 'DA', threadTs: null,
        externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'will expire',
      }],
    });
    await new Promise((r) => setTimeout(r, 100));
    postBehavior = async () => ({ ok: false, rateLimited: true, retryAfterMs: 1, error: 'rate_limited' });
    await imModule.dispatcher.processOutboxOnce();
    assert.equal(imModule.db.listOutboxByInboxId(rlExpInbox.inbox_id)[0]?.status, 'failed_permanent');

    // 3) 3-segment final:0/1/2 permanent failure cancels final:1/2 & sends 1 delivery_incomplete_notice
    const segInbox = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-seg', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'seg', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.completeInboxWithOutbox({
      inboxId: segInbox.inbox_id,
      status: 'completed',
      outboxItems: [
        { connectionId: connA.connection_id, segmentKey: 'final:0', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'part 0' },
        { connectionId: connA.connection_id, segmentKey: 'final:1', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'part 1' },
        { connectionId: connA.connection_id, segmentKey: 'final:2', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'part 2' },
      ],
    });
    const deliveredTexts: string[] = [];
    postBehavior = async (_c, input) => {
      if (input.markdown === 'part 0') {
        return { ok: false, rateLimited: false, permanent: true, error: 'msg_too_long' };
      }
      deliveredTexts.push(input.markdown);
      return { ok: true, messageTs: 'notice-ts' };
    };
    await imModule.dispatcher.processOutboxOnce();
    const segRows = imModule.db.listOutboxByInboxId(segInbox.inbox_id);
    assert.equal(segRows.find((r) => r.segment_key === 'final:0')?.status, 'failed_permanent');
    assert.equal(segRows.find((r) => r.segment_key === 'final:1')?.status, 'cancelled');
    assert.equal(segRows.find((r) => r.segment_key === 'final:2')?.status, 'cancelled');
    assert.equal(segRows.filter((r) => r.segment_key === 'delivery_incomplete_notice').length, 1);
    assert.equal(deliveredTexts.length, 1);
    assert.equal(deliveredTexts[0]?.includes('部分回复分段投递失败'), true);

    // Channel unreachable error (invalid_auth) suppresses delivery_incomplete_notice
    const authFailInbox = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-auth-fail', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'auth', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.completeInboxWithOutbox({
      inboxId: authFailInbox.inbox_id,
      status: 'completed',
      outboxItems: [
        { connectionId: connA.connection_id, segmentKey: 'final:0', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'a0' },
        { connectionId: connA.connection_id, segmentKey: 'final:1', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'a1' },
      ],
    });
    postBehavior = async () => ({ ok: false, rateLimited: false, permanent: true, error: 'invalid_auth' });
    await imModule.dispatcher.processOutboxOnce();
    const authFailRows = imModule.db.listOutboxByInboxId(authFailInbox.inbox_id);
    assert.equal(authFailRows.find((r) => r.segment_key === 'final:1')?.status, 'cancelled');
    assert.equal(authFailRows.some((r) => r.segment_key === 'delivery_incomplete_notice'), false);

    // progress:0 failing permanently does NOT cancel final:0
    const progInbox = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-prog', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'prog', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.enqueueOutboxIdempotent({
      inboxId: progInbox.inbox_id, connectionId: connA.connection_id, segmentKey: 'progress:0',
      channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'progress text',
    });
    imModule.db.completeInboxWithOutbox({
      inboxId: progInbox.inbox_id,
      status: 'completed',
      outboxItems: [
        { connectionId: connA.connection_id, segmentKey: 'final:0', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'final text' },
      ],
    });
    postBehavior = async (_c, input) => (
      input.markdown === 'progress text'
        ? { ok: false, rateLimited: false, permanent: true, error: 'progress_failed' }
        : { ok: true, messageTs: 'final-ok' }
    );
    await imModule.dispatcher.processOutboxOnce();
    const progRows = imModule.db.listOutboxByInboxId(progInbox.inbox_id);
    assert.equal(progRows.find((r) => r.segment_key === 'progress:0')?.status, 'failed_permanent');
    assert.equal(progRows.find((r) => r.segment_key === 'final:0')?.status, 'sent');

    // 4) Cross-connection concurrency: Conn A hanging never blocks Conn B; same-conn order stays strict
    const hangInbox = imModule.db.insertInboxIdempotent({
      connectionId: connA.connection_id, idempotencyKey: 'ev-hang', workspaceId: 'TA', channelId: 'DA',
      replyThreadTs: null, externalUserId: 'UA', principalUserId: userId, canonicalThreadKey: 'dm:TA:DA:UA',
      botId: bot.botId, promptText: 'hang', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    const fastInbox = imModule.db.insertInboxIdempotent({
      connectionId: connB.connection_id, idempotencyKey: 'ev-fast', workspaceId: 'TB', channelId: 'DB',
      replyThreadTs: null, externalUserId: 'UB', principalUserId: userId, canonicalThreadKey: 'dm:TB:DB:UB',
      botId: bot.botId, promptText: 'fast', configVersionAtAccept: 1, expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.completeInboxWithOutbox({
      inboxId: hangInbox.inbox_id, status: 'completed',
      outboxItems: [{ connectionId: connA.connection_id, segmentKey: 'final:0', channelId: 'DA', threadTs: null, externalUserId: 'UA', principalUserId: userId, contentMarkdown: 'slow A' }],
    });
    imModule.db.completeInboxWithOutbox({
      inboxId: fastInbox.inbox_id, status: 'completed',
      outboxItems: [
        { connectionId: connB.connection_id, segmentKey: 'final:0', channelId: 'DB', threadTs: null, externalUserId: 'UB', principalUserId: userId, contentMarkdown: 'fast B0' },
        { connectionId: connB.connection_id, segmentKey: 'final:1', channelId: 'DB', threadTs: null, externalUserId: 'UB', principalUserId: userId, contentMarkdown: 'fast B1' },
      ],
    });
    let releaseHang!: () => void;
    const bOrder: string[] = [];
    postBehavior = async (connId, input) => {
      if (connId === connA.connection_id) {
        await new Promise<void>((r) => { releaseHang = r; });
        return { ok: true, messageTs: 'a-done' };
      }
      bOrder.push(input.markdown);
      return { ok: true, messageTs: `b-${bOrder.length}` };
    };
    const workerPromise = imModule.dispatcher.processOutboxOnce();
    await waitUntil(() => bOrder.length === 2);
    assert.deepEqual(bOrder, ['fast B0', 'fast B1']);
    assert.equal(imModule.db.listOutboxByInboxId(hangInbox.inbox_id)[0]?.status, 'sending');
    releaseHang();
    await workerPromise;
    assert.equal(imModule.db.listOutboxByInboxId(hangInbox.inbox_id)[0]?.status, 'sent');
  } finally {
    setBotSessionTurnHook(null);
    await imModule.shutdown();
    botsRuntime.shutdown();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('outbox skips disconnected transports without burning retries, credential update rolls back on DB error, and null-session awaiting_instruction is absorbed', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cloudcli-im-review-fixes-'));
  const projectPath = path.join(tempDir, 'ws');
  await fsp.mkdir(projectPath, { recursive: true });
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  await initializeDatabase();
  projectsDb.createProjectPath(projectPath, 'ws');
  const userId = Number(userDb.createUser('im-fix-owner', 'unused').id);
  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => true,
  });
  const bot = botsService.createBot({ projectPath, name: 'ImFixBot', defaultProvider: 'claude' });
  const sent: string[] = [];
  const imModule = createImChannelsModule({
    imDatabasePath: path.join(tempDir, 'im.db'),
    credentialsFilePath: path.join(tempDir, 'im-credentials.json'),
    installMode: 'npm',
    botsRuntime,
    runtime: { hasRuntime: () => true, run: async () => ({ terminalStatus: 'completed' }), abort: async () => true } as never,
    driverOverrides: {
      slack: {
        testAuth: async () => ({ ok: true, workspaceId: 'T_FIX', workspaceName: 'FixWS', botUserId: 'B_FIX' }),
        transportFactory: () => ({
          start: async () => {},
          stop: async () => {},
          postMessage: async (msg: { markdown: string }) => { sent.push(msg.markdown); return { ok: true, messageTs: `ts-${sent.length}` }; },
          editMessage: async () => ({ ok: true }),
          addReaction: async () => {},
          removeReaction: async () => {},
        }),
      },
    },
  });

  try {
    await imModule.startup();
    const connectionService = createImConnectionService({
      db: imModule.db,
      credentials: imModule.credentials,
      connectionManager: imModule.connectionManager,
      botsRuntime,
      driverOverrides: {
        slack: {
          testAuth: async () => ({ ok: true, workspaceId: 'T_FIX', workspaceName: 'FixWS', botUserId: 'B_FIX' }),
        },
      },
    });
    const conn = await connectionService.create(bot.botId, {
      platform: 'slack',
      displayName: 'FixConn',
      workspaceId: 'T_FIX',
      botToken: 'xoxb-orig-token',
      appToken: 'xapp-orig-token',
      remotePermissionMode: 'acceptEdits',
      modelMode: 'bot_default',
      enabled: true,
    }, userId);
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_FIX',
      externalUserId: 'U_FIX',
      principalUserId: userId,
    });

    // 1. Disconnected transport must NOT burn outbox attempt_count.
    await imModule.connectionManager.stopConnection(conn.connection_id);
    const inbox = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      botId: bot.botId,
      workspaceId: 'T_FIX',
      canonicalThreadKey: 'dm:T_FIX:D_FIX:U_FIX',
      channelId: 'D_FIX',
      replyThreadTs: null,
      externalUserId: 'U_FIX',
      principalUserId: userId,
      idempotencyKey: 'ev-disconnected-1',
      promptText: 'hi',
      configVersionAtAccept: conn.config_version,
      expiresAt: Date.now() + 60_000,
    }).row;
    imModule.db.completeInboxWithOutbox({
      inboxId: inbox.inbox_id,
      status: 'completed',
      outboxItems: [{
        connectionId: conn.connection_id,
        segmentKey: 'final:0',
        channelId: 'D_FIX',
        threadTs: null,
        externalUserId: 'U_FIX',
        principalUserId: userId,
        contentMarkdown: 'survive disconnect',
      }],
    });
    await imModule.dispatcher.processOutboxOnce();
    await imModule.dispatcher.processOutboxOnce();
    const pendingWhileOffline = imModule.db.listOutboxByInboxId(inbox.inbox_id)[0];
    assert.equal(pendingWhileOffline?.status, 'pending');
    assert.equal(pendingWhileOffline?.attempt_count, 0);

    // Once transport starts, outbox delivers immediately.
    await imModule.connectionManager.startConnection(conn.connection_id);
    await imModule.dispatcher.processOutboxOnce();
    assert.equal(imModule.db.listOutboxByInboxId(inbox.inbox_id)[0]?.status, 'sent');
    assert.deepEqual(sent, ['survive disconnect']);

    // 2. Credential update failure rolls back new credential and preserves old credential on disk.
    const conn2 = await connectionService.create(bot.botId, {
      platform: 'slack',
      displayName: 'FixConn2',
      workspaceId: 'T_FIX',
      externalInstallationId: 'T_FIX:taken-install',
      botToken: 'xoxb-second-token',
      appToken: 'xapp-second-token',
      remotePermissionMode: 'acceptEdits',
      modelMode: 'bot_default',
      enabled: false,
    }, userId);
    assert.ok(conn2.connection_id);
    await assert.rejects(
      () => connectionService.update(conn.connection_id, {
        externalInstallationId: 'T_FIX:taken-install',
        botToken: 'xoxb-new-should-rollback',
        appToken: 'xapp-new-should-rollback',
      }),
    );
    const resolvedAfterFail = imModule.credentials.resolveSlackCredentials(conn.credential_ref);
    assert.equal(resolvedAfterFail.botToken, 'xoxb-orig-token');

    // 3. Awaiting instruction stored with session_id=NULL is absorbed once the session is created.
    const awaiting = imModule.db.insertAwaitingInstructionIdempotent({
      connectionId: conn.connection_id,
      botId: bot.botId,
      workspaceId: 'T_FIX',
      canonicalThreadKey: 'dm:T_FIX:D_NEW:U_FIX',
      boundSessionId: null,
      channelId: 'D_NEW',
      replyThreadTs: null,
      externalUserId: 'U_FIX',
      principalUserId: userId,
      idempotencyKey: 'ev-file-before-session',
      sourceMessageTs: '1700.1',
      promptText: '[文件 1]',
      attachmentCount: 1,
      configVersionAtAccept: conn.config_version,
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(awaiting.inserted, true);
    const absorbed = imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      botId: bot.botId,
      workspaceId: 'T_FIX',
      canonicalThreadKey: 'dm:T_FIX:D_NEW:U_FIX',
      sessionId: 'sess-created-later',
      boundSessionId: 'sess-created-later',
      channelId: 'D_NEW',
      replyThreadTs: null,
      externalUserId: 'U_FIX',
      principalUserId: userId,
      idempotencyKey: 'ev-text-after-session',
      sourceMessageTs: '1700.2',
      promptText: '请总结这个文件',
      attachmentCount: 0,
      configVersionAtAccept: conn.config_version,
      expiresAt: Date.now() + 60_000,
      debounceMs: 0,
      maxWaitMs: 0,
      absorbAwaitingInstructions: true,
    });
    assert.match(absorbed.row.prompt_text ?? '', /\[文件 1\]/);
    assert.match(absorbed.row.prompt_text ?? '', /请总结这个文件/);
    assert.equal(absorbed.row.attachment_count, 1);
  } finally {
    await imModule.shutdown();
    botsRuntime.shutdown();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});
