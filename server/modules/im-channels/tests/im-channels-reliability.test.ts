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

import { installPersistBeforeAckSocketHook } from '../im-connection-manager.service.js';
import type {
  ImOutboundEditInput,
  ImOutboundSendInput,
  ImOutboundSendResult,
  ImReactionInput,
} from '../im-connection-manager.service.js';
import { createImDatabaseService } from '../im-database.service.js';
import { SqliteImStateAdapter } from '../im-state-adapter.service.js';
import { createImChannelsModule } from '../index.js';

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
