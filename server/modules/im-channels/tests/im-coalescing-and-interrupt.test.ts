/**
 * Tests for IM ingress debounce (Weixin 3s / Slack `dispatch_after`), queue
 * coalescing, `im.db` v5 migration + GC protection, and phase-aware
 * auto-interruption (`superseded` vs execution-phase queueing).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  botsService,
  createBotsRuntime,
} from '@/modules/bots/index.js';
import {
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
} from '@/modules/database/index.js';
import {
  abortDetachedChatTurn,
  chatRunRegistry,
  runDetachedChatTurn,
  setBotSessionTurnHook,
  type ProviderRuntimeGateway,
} from '@/modules/websocket/index.js';
import type { AnyRecord } from '@/shared/types.js';

import type { ImOutboundEditInput, ImOutboundSendInput } from '../im-connection-manager.service.js';
import { createImDatabaseService } from '../im-database.service.js';
import { createWeixinTransport, loadWeixinPackage } from '../im-weixin-transport.service.js';
import { createImChannelsModule } from '../index.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

function createFakeBotHarnessDeps(options: {
  tempDir: string;
  posted: ImOutboundSendInput[];
  edited: ImOutboundEditInput[];
  runtimeCalls: Array<{ sessionId: string; command: string; options: AnyRecord }>;
  onRun: (
    sessionId: string,
    command: string,
    runtimeOptions: AnyRecord,
    emit: (event: AnyRecord) => void,
    signal: { aborted: boolean },
  ) => Promise<unknown>;
  onAbort?: (sessionId: string) => boolean;
}) {
  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => false,
  });
  setBotSessionTurnHook((input) => botsRuntime.prepareSessionTurn(input));

  const abortSignals = new Map<string, { aborted: boolean; resolve?: () => void }>();
  const fakeRuntime: ProviderRuntimeGateway = {
    hasRuntime: (provider) => provider === 'zcode',
    hasBackgroundWork: () => false,
    hasSessionWork: () => false,
    isBackgroundWorkPending: () => false,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
    resolveToolApproval: () => undefined,
    getPendingApprovalsForSession: () => [],
    run: async (_provider, command, runtimeOptions, writer) => {
      const sessionId = String(runtimeOptions.appSessionId ?? runtimeOptions.sessionId ?? '');
      options.runtimeCalls.push({ sessionId, command, options: runtimeOptions });
      const signal = { aborted: false };
      abortSignals.set(sessionId, signal);
      try {
        return await options.onRun(
          sessionId,
          command,
          runtimeOptions,
          (event) => writer.send(event),
          signal,
        );
      } finally {
        abortSignals.delete(sessionId);
      }
    },
    abort: async (_provider, sessionId) => {
      if (options.onAbort && !options.onAbort(sessionId)) {
        return false;
      }
      const signal = abortSignals.get(sessionId);
      if (signal) {
        signal.aborted = true;
        signal.resolve?.();
      }
      return true;
    },
  };

  return { botsRuntime, fakeRuntime, abortSignals };
}

test('createWeixinTransport configures WeixinBatchInbox with debounceMs 3000 and maxWaitMs 8000', async () => {
  const pkg = await loadWeixinPackage();
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  closeConnection();

  let capturedOptions: { debounceMs?: number; maxWaitMs?: number } | null = null;
  try {
    await initializeDatabase();
    const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
    assert.equal(db.initialize().ok, true);

    const conn = db.createConnection({
      platform: 'weixin',
      displayName: 'WX Test',
      externalInstallationId: 'wx-acc-1',
      workspaceId: 'wx-acc-1',
      botId: 'bot-wx-1',
      credentialRef: 'wx-cred-1',
      credentialMask: 'wx:****',
      remotePermissionMode: 'default',
    });
    db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'wx-acc-1',
      externalUserId: 'wx-owner-1',
      principalUserId: 1,
      scope: 'dm_only',
    });

    const transport = await createWeixinTransport({
      connection: conn,
      credentials: {
        accountId: 'wx-acc-1',
        ownerId: 'wx-owner-1',
        token: 'wx-token-fixture',
        baseUrl: 'https://ilink.invalid',
      },
      db,
      onInbound: async () => {},
      load: async () => ({
        ...pkg,
        WeixinBatchInbox: class extends pkg.WeixinBatchInbox {
          constructor(options: ConstructorParameters<typeof pkg.WeixinBatchInbox>[0]) {
            capturedOptions = { debounceMs: options.debounceMs, maxWaitMs: options.maxWaitMs };
            super(options);
          }
        },
        createWeixinAdapter: () => ({
          name: 'weixin',
          userName: 'wx-bot',
          async initialize() {},
          async disconnect() {},
          async postText() { return { id: 'm1' }; },
          async postOrdered() {
            return { sendId: 's1', threadId: 't1', parts: [] };
          },
          encodeThreadId: ({ accountId, userId }: { accountId: string; userId: string }) => `${accountId}:${userId}`,
          decodeThreadId: (tid: string) => {
            const [accountId, userId] = tid.split(':');
            return { accountId: accountId ?? '', userId: userId ?? '' };
          },
        }) as unknown as ReturnType<typeof pkg.createWeixinAdapter>,
      }),
    });

    assert.deepEqual(capturedOptions, { debounceMs: 3000, maxWaitMs: 8000 });
    await transport.stop();
    db.close();
  } finally {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
  }
});

test('im.db v4 migrates cleanly to v5 and protects merged wx-in snapshots until parent completes', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-v5-migrate-'));
  const dbPath = path.join(tempDir, 'im.db');

  try {
    // Seed a v4 im_inbox table without v5 columns.
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO im_schema_migrations (version, applied_at) VALUES (4, '2026-12-28T00:00:00.000Z');
      CREATE TABLE im_inbox (
        inbox_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        reply_thread_ts TEXT,
        source_message_ts TEXT,
        external_user_id TEXT NOT NULL,
        principal_user_id INTEGER NOT NULL,
        canonical_thread_key TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        session_id TEXT,
        run_id TEXT,
        prompt_text TEXT,
        allow_slash_passthrough INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        config_version_at_accept INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER,
        engine_launched INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (connection_id, idempotency_key)
      );
      CREATE TABLE im_sdk_state (
        namespace TEXT NOT NULL,
        state_key TEXT NOT NULL,
        state_value TEXT NOT NULL,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, state_key)
      );
    `);
    raw.close();

    const db = createImDatabaseService({ imDatabasePath: dbPath, skipRuntimeLock: true });
    assert.equal(db.initialize().ok, true);

    const now = Date.now();
    const base = {
      connectionId: 'conn-1',
      workspaceId: 'ws-1',
      channelId: 'ch-1',
      replyThreadTs: null,
      externalUserId: 'u-1',
      principalUserId: 1,
      canonicalThreadKey: 'dm:ws-1:ch-1:u-1',
      botId: 'bot-1',
      configVersionAtAccept: 1,
      expiresAt: now + 60_000,
    };
    const r1 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k1', sourceMessageTs: 'src-1', promptText: '第一句' }).row;
    const r2 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k2', sourceMessageTs: 'src-2', promptText: '第二句' }).row;
    // Different user breaks merging.
    const r3 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k3', sourceMessageTs: 'src-3', principalUserId: 2, promptText: '他人的' }).row;
    // Command breaks merging even for the same user.
    const r4 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k4', sourceMessageTs: 'src-4', allowSlashPassthrough: true, promptText: '/compact' }).row;
    assert.ok(r3 && r4);

    // Store wx-in snapshots for r1 and r2 with old timestamps past content retention.
    const oldMs = now - 10 * 24 * 60 * 60 * 1000;
    db.sdkStateSet('conn:conn-1:wx-in', 'src-1', JSON.stringify({ attachments: [{ path: '/a1' }] }), null);
    db.sdkStateSet('conn:conn-1:wx-in', 'src-2', JSON.stringify({ attachments: [{ path: '/a2' }] }), null);

    const batch = db.claimNextQueuedInboxBatchForBot('bot-1', { now });
    assert.ok(batch);
    assert.equal(batch.inbox_id, r1.inbox_id);
    assert.equal(batch.prompt_text, '第一句\n第二句');
    assert.deepEqual(JSON.parse(batch.merged_source_keys_json ?? '[]'), ['src-1', 'src-2']);

    // Queue barrier regression check: a command/user barrier after `batch` blocks hasLaterQueuedPlainMessage
    // even if a later matching plain message exists beyond the barrier.
    const r5 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k5', sourceMessageTs: 'src-5', promptText: '屏障后' }).row;
    assert.ok(r5);
    assert.equal(
      db.hasLaterQueuedPlainMessage('conn-1', 'dm:ws-1:ch-1:u-1', r1.inbox_id, 1, 1, now),
      null,
    );
    assert.equal(
      db.hasLaterQueuedPlainMessage('conn-1', 'dm:ws-1:ch-1:u-1', r4.inbox_id, 1, 1, now)?.inbox_id,
      r5.inbox_id,
    );

    const child = db.getInboxById(r2.inbox_id);
    assert.equal(child?.status, 'merged');
    assert.equal(child?.merged_into_inbox_id, r1.inbox_id);

    // Backdate SDK snapshots & child updated_at; parent is still `dispatching`, so GC must keep both!
    const inspect = new Database(dbPath);
    inspect.prepare('UPDATE im_sdk_state SET updated_at = ?').run(oldMs);
    inspect.prepare('UPDATE im_inbox SET updated_at = ? WHERE inbox_id = ?').run(oldMs, r2.inbox_id);
    inspect.close();

    db.purgeRetentionData(now);
    assert.ok(db.sdkStateGet('conn:conn-1:wx-in', 'src-1'));
    assert.ok(db.sdkStateGet('conn:conn-1:wx-in', 'src-2'));
    assert.equal(db.getInboxById(r2.inbox_id)?.prompt_text, '第二句');

    // Once parent completes and ages past content retention, both snapshots and child text are purged.
    db.markInboxTerminal(r1.inbox_id, 'completed');
    const inspect2 = new Database(dbPath);
    inspect2.prepare('UPDATE im_inbox SET updated_at = ? WHERE inbox_id = ?').run(oldMs, r1.inbox_id);
    inspect2.close();

    db.purgeRetentionData(now);
    assert.equal(db.sdkStateGet('conn:conn-1:wx-in', 'src-1'), null);
    assert.equal(db.sdkStateGet('conn:conn-1:wx-in', 'src-2'), null);
    assert.equal(db.getInboxById(r2.inbox_id)?.prompt_text, null);

    db.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Slack plain debounce coalesces within window, caps at maxWaitMs, and flushes on command barrier', async () => {
  const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);
  try {
    const base = {
      connectionId: 'conn-s',
      workspaceId: 'T1',
      channelId: 'D1',
      replyThreadTs: null,
      externalUserId: 'U1',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T1:D1:U1',
      botId: 'bot-s',
      configVersionAtAccept: 1,
      expiresAt: Date.now() + 60_000,
    };

    const m1 = db.insertInboxIdempotent({ ...base, idempotencyKey: 's1', promptText: '第一句', debounceMs: 200, maxWaitMs: 350 }).row;
    const firstDue = m1.dispatch_after;
    assert.ok(firstDue > Date.now());
    assert.deepEqual(db.listBotIdsWithQueuedInbox(Date.now()), []);

    await new Promise((resolve) => setTimeout(resolve, 60));
    const m2 = db.insertInboxIdempotent({ ...base, idempotencyKey: 's2', promptText: '第二句', debounceMs: 200, maxWaitMs: 350 }).row;
    assert.ok(m2.dispatch_after > firstDue);
    assert.equal(db.getInboxById(m1.inbox_id)?.dispatch_after, m2.dispatch_after);

    await new Promise((resolve) => setTimeout(resolve, 120));
    const m3 = db.insertInboxIdempotent({ ...base, idempotencyKey: 's3', promptText: '第三句', debounceMs: 200, maxWaitMs: 350 }).row;
    // Capped at first.created_at + maxWaitMs (350ms).
    assert.ok(m3.dispatch_after <= m1.created_at + 350);

    // Command barrier immediately clears pending dispatch_after for prior plain text.
    const cleared = db.clearPendingDispatchAfter('conn-s', 'dm:T1:D1:U1');
    assert.equal(cleared, 3);
    assert.equal(db.getInboxById(m1.inbox_id)?.dispatch_after, 0);

    db.insertInboxIdempotent({ ...base, idempotencyKey: 's4', promptText: '/compact', allowSlashPassthrough: true });
    const plainBatch = db.claimNextQueuedInboxBatchForBot('bot-s');
    assert.equal(plainBatch?.prompt_text, '第一句\n第二句\n第三句');

    const cmdBatch = db.claimNextQueuedInboxBatchForBot('bot-s');
    assert.equal(cmdBatch?.prompt_text, '/compact');
    assert.equal(cmdBatch?.allow_slash_passthrough, 1);
  } finally {
    db.close();
  }
});

test('phase-aware auto-interrupt supersedes thinking turns silently and queues after tool_use with one light notice', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-phase-interrupt-'));
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  const prevDisableIm = process.env.CLOUDCLI_DISABLE_IM;
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  delete process.env.CLOUDCLI_DISABLE_IM;
  closeConnection();
  chatRunRegistry.clearAll();

  const posted: ImOutboundSendInput[] = [];
  const edited: ImOutboundEditInput[] = [];
  const runtimeCalls: Array<{ sessionId: string; command: string; options: AnyRecord }> = [];
  const resolvers: Array<() => void> = [];
  const runEmits: Array<(event: AnyRecord) => void> = [];
  const runStates: Array<{ aborted: boolean }> = [];

  try {
    await initializeDatabase();
    const userId = Number(
      getConnection()
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_phase_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Phase Workspace');
    const bot = botsService.createBot({
      name: 'Phase Bot',
      projectPath: tempDir,
      defaultProvider: 'zcode',
      permissionMode: 'default',
    });

    const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
      tempDir,
      posted,
      edited,
      runtimeCalls,
      onRun: async (_sessionId, _command, _opts, emit, signal) => {
        const idx = runStates.length;
        runStates.push(signal);
        runEmits.push(emit);
        if (idx === 0) {
          // Turn 0 stays in thinking phase (no tool_use) until superseded by Turn 1.
          emit({ kind: 'stream_delta', provider: 'zcode', content: '正在思考登录页' });
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
            if (signal.aborted) resolve();
            else setTimeout(() => {}, 10);
          });
          return signal.aborted ? { terminalStatus: 'interrupted' } : { terminalStatus: 'completed' };
        }
        if (idx === 1) {
          // Turn 1 emits tool_use (execution phase); new message must queue and NOT abort.
          emit({ kind: 'tool_use', provider: 'zcode', toolId: 't1', toolName: 'Bash', input: { command: 'ls' } });
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'm1', content: '工具执行完成回复' });
          return { terminalStatus: 'completed' };
        }
        // Turn 2 processes the queued supplement.
        emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'm2', content: '补充消息已处理' });
        return { terminalStatus: 'completed' };
      },
    });

    // Attach resolver hook on abort so turn 0 unblocks immediately.
    const originalAbort = fakeRuntime.abort.bind(fakeRuntime);
    fakeRuntime.abort = async (provider, sessionId) => {
      const ok = await originalAbort(provider, sessionId);
      resolvers[0]?.();
      return ok;
    };

    const imModule = createImChannelsModule({
      botsRuntime,
      runtime: fakeRuntime,
      installMode: 'npm',
      imDatabasePath: ':memory:',
      skipRuntimeLock: true,
      previewThrottleMs: 10,
      plainMessageDebounceMs: 0,
      interruptCooldownMs: 30,
      maxAutoInterrupts: 3,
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
        async start() {},
        async stop() {},
        async postMessage(input) {
          posted.push(input);
          return { ok: true, messageTs: `msg-${posted.length}` };
        },
        async editMessage(input) {
          edited.push(input);
          return { ok: true, messageTs: input.messageTs };
        },
      }),
    });
    assert.equal((await imModule.startup()).ok, true);
    const savedCreds = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-phase-fixture',
      appToken: 'xapp-phase-fixture',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Phase Slack',
      externalInstallationId: 'T_P:A_P',
      workspaceId: 'T_P',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
      remotePermissionMode: 'default',
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_P',
      externalUserId: 'U_P',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    const send = (eventId: string, text: string) => imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_P',
      channelId: 'D_P',
      messageTs: `ts-${eventId}`,
      replyThreadTs: null,
      eventId,
      externalUserId: 'U_P',
      text,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });

    const first = await send('e1', '我要登录');
    await waitUntil(() => runtimeCalls.length === 1);
    await waitUntil(() => posted.some((m) => m.markdown.includes('正在思考登录页')));
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Send supplement during thinking phase -> supersedes Turn 0 silently.
    await send('e2', '还要支持手机号');
    await waitUntil(() => runtimeCalls.length === 2);
    assert.equal(runStates[0]?.aborted, true);
    assert.equal(imModule.db.getInboxById(first.inboxId!)?.status, 'superseded');
    assert.equal(posted.some((m) => m.markdown.includes('当前回合已中止')), false);
    assert.equal(edited.some((m) => m.markdown.includes('收到新补充，正在重新思考')), true);

    // Wait for Turn 1 tool_use to enter execution phase.
    await waitUntil(() => Boolean(runEmits[1]));
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Send two more messages while Turn 1 is in execution phase -> NO abort, ONE light notice.
    await send('e3', '顺便加记住密码');
    await send('e4', '按钮放底部');
    await waitUntil(() => posted.some((m) => m.markdown.includes('已收到补充，当前操作完成后一起处理')));
    assert.equal(runStates[1]?.aborted, false);
    assert.equal(posted.filter((m) => m.markdown.includes('已收到补充，当前操作完成后一起处理')).length, 1);

    // Finish Turn 1 -> e3 and e4 merge into Turn 2.
    resolvers[1]?.();
    await waitUntil(() => runtimeCalls.length === 3);
    assert.match(runtimeCalls[2]!.command, /顺便加记住密码\n按钮放底部/);

    await waitUntil(() => posted.some((m) => m.markdown.includes('补充消息已处理')));
    await imModule.shutdown();
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
    if (prevDisableIm === undefined) delete process.env.CLOUDCLI_DISABLE_IM;
    else process.env.CLOUDCLI_DISABLE_IM = prevDisableIm;
    if (fs.existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true });
  }
});

test('abortDetachedChatTurn with reason=superseded reports terminalStatus=interrupted even when provider omits it', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-ws-superseded-'));
  const prevDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = ':memory:';
  closeConnection();
  chatRunRegistry.clearAll();

  try {
    await initializeDatabase();
    projectsDb.createProjectPath(tempDir, 'Superseded Workspace');
    const { sessionsDb } = await import('@/modules/database/index.js');
    sessionsDb.createAppSession('sess-sup-1', 'zcode', tempDir);

    let releaseRun: (() => void) | null = null;
    let observedRunId: string | null = null;
    const runtime: ProviderRuntimeGateway = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      isBackgroundWorkPending: () => false,
      stopBackgroundTask: async () => false,
      steer: async () => false,
      askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
      resolveToolApproval: () => undefined,
      getPendingApprovalsForSession: () => [],
      run: async () => {
        await new Promise<void>((resolve) => { releaseRun = resolve; });
        return {};
      },
      abort: async () => {
        releaseRun?.();
        return true;
      },
    };

    const turnPromise = runDetachedChatTurn(
      {
        sessionId: 'sess-sup-1',
        userId: null,
        content: 'first message',
        onRunCreated: ({ runId }) => { observedRunId = runId; },
      },
      { runtime },
    );

    await waitUntil(() => Boolean(observedRunId));
    const aborted = await abortDetachedChatTurn(
      { sessionId: 'sess-sup-1', expectedRunId: observedRunId!, reason: 'superseded' },
      { runtime },
    );
    assert.equal(aborted.aborted, true);

    const result = await turnPromise;
    assert.equal(result.terminalStatus, 'interrupted');
    assert.equal(result.endReason, 'superseded');
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('phase-aware auto-interrupt enforces cooldown, maxAutoInterrupts cap, and queues during permission_request', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-cap-interrupt-'));
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  const prevDisableIm = process.env.CLOUDCLI_DISABLE_IM;
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  delete process.env.CLOUDCLI_DISABLE_IM;
  closeConnection();
  chatRunRegistry.clearAll();

  const posted: ImOutboundSendInput[] = [];
  const edited: ImOutboundEditInput[] = [];
  const runtimeCalls: Array<{ sessionId: string; command: string; options: AnyRecord }> = [];
  const resolvers: Array<() => void> = [];
  const runStates: Array<{ aborted: boolean }> = [];

  try {
    await initializeDatabase();
    const userId = Number(
      getConnection()
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_cap_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Cap Workspace');
    const bot = botsService.createBot({
      name: 'Cap Bot',
      projectPath: tempDir,
      defaultProvider: 'zcode',
      permissionMode: 'default',
    });

    const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
      tempDir,
      posted,
      edited,
      runtimeCalls,
      onRun: async (_sessionId, _command, _opts, emit, signal) => {
        const idx = runStates.length;
        runStates.push(signal);
        if (idx === 0) {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
            if (signal.aborted) resolve();
          });
          return signal.aborted ? { terminalStatus: 'interrupted' } : { terminalStatus: 'completed' };
        }
        if (idx === 1) {
          // Turn 1 hits maxAutoInterrupts=1 -> new message must queue (NOT abort).
          // Also emits permission_request to confirm execution phase guard.
          emit({
            kind: 'permission_request',
            provider: 'zcode',
            requestId: 'req-1',
            toolName: 'Bash',
            input: { command: 'echo hi' },
          });
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'm1', content: '审批后完成' });
          return { terminalStatus: 'completed' };
        }
        emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'm2', content: '排队后完成' });
        return { terminalStatus: 'completed' };
      },
    });
    const originalAbort = fakeRuntime.abort.bind(fakeRuntime);
    fakeRuntime.abort = async (provider, sessionId) => {
      const ok = await originalAbort(provider, sessionId);
      resolvers[0]?.();
      return ok;
    };

    const imModule = createImChannelsModule({
      botsRuntime,
      runtime: fakeRuntime,
      installMode: 'npm',
      imDatabasePath: ':memory:',
      skipRuntimeLock: true,
      previewThrottleMs: 0,
      plainMessageDebounceMs: 0,
      interruptCooldownMs: 120,
      maxAutoInterrupts: 1,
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
        async start() {},
        async stop() {},
        async postMessage(input) {
          posted.push(input);
          return { ok: true, messageTs: `msg-${posted.length}` };
        },
        async editMessage(input) {
          edited.push(input);
          return { ok: true, messageTs: input.messageTs };
        },
      }),
    });
    assert.equal((await imModule.startup()).ok, true);
    const savedCreds = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-cap-fixture',
      appToken: 'xapp-cap-fixture',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Cap Slack',
      externalInstallationId: 'T_C:A_C',
      workspaceId: 'T_C',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
      remotePermissionMode: 'default',
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_C',
      externalUserId: 'U_C',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    const send = (eventId: string, text: string) => imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_C',
      channelId: 'D_C',
      messageTs: `ts-${eventId}`,
      replyThreadTs: null,
      eventId,
      externalUserId: 'U_C',
      text,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });

    await send('c1', '第一轮');
    await waitUntil(() => runtimeCalls.length === 1);
    const startTs = Date.now();
    // Sent immediately inside cooldown (120ms): must wait until cooldown elapses before aborting.
    await send('c2', '冷却期内补充');
    await waitUntil(() => runtimeCalls.length === 2);
    assert.ok(Date.now() - startTs >= 90, 'Expected cooldown delay before superseding turn 0');
    assert.equal(runStates[0]?.aborted, true);

    await waitUntil(() => posted.some((m) => m.markdown.includes('需要权限审批')));
    await send('c3', '已达上限应排队');
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(runStates[1]?.aborted, false);
    assert.equal(runtimeCalls.length, 2);

    resolvers[1]?.();
    await waitUntil(() => runtimeCalls.length === 3);
    assert.match(runtimeCalls[2]!.command, /已达上限应排队/);
    await waitUntil(() => posted.some((m) => m.markdown.includes('排队后完成')));

    await imModule.shutdown();
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
    if (prevDisableIm === undefined) delete process.env.CLOUDCLI_DISABLE_IM;
    else process.env.CLOUDCLI_DISABLE_IM = prevDisableIm;
    if (fs.existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true });
  }
});
