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
      INSERT INTO im_sdk_state (namespace, state_key, state_value, expires_at, updated_at)
      VALUES
        ('conn:conn-1:wx-in', 'src-1', '{"attachments":[{"path":"/a1"}]}', NULL, 1000),
        ('conn:conn-1:wx-pending', 'b1:cred1', '{"lastId":"old"}', NULL, 1000);
    `);
    raw.close();

    const db = createImDatabaseService({ imDatabasePath: dbPath, skipRuntimeLock: true });
    assert.equal(db.initialize().ok, true);
    // v7 migration moves legacy `wx-in` to `in-media` and removes legacy `wx-pending`.
    assert.equal(db.sdkStateGet('conn:conn-1:wx-in', 'src-1'), null);
    assert.equal(db.sdkStateGet('conn:conn-1:wx-pending', 'b1:cred1'), null);
    assert.ok(db.getInboundMediaSnapshot('conn-1', 'src-1'));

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

    // Store inbound media snapshots for r1 and r2 with old timestamps past content retention.
    const oldMs = now - 10 * 24 * 60 * 60 * 1000;
    db.saveInboundMediaSnapshot('conn-1', 'src-1', JSON.stringify({ attachments: [{ path: '/a1' }] }));
    db.saveInboundMediaSnapshot('conn-1', 'src-2', JSON.stringify({ attachments: [{ path: '/a2' }] }));

    const batch = db.claimNextQueuedInboxBatchForBot('bot-1', { now });
    assert.ok(batch);
    assert.equal(batch.inbox_id, r1.inbox_id);
    assert.equal(batch.prompt_text, '第一句\n第二句');
    assert.deepEqual(JSON.parse(batch.merged_source_keys_json ?? '[]'), ['src-1', 'src-2']);

    // Queue barrier regression check: a command/user barrier after `batch` blocks hasLaterQueuedPlainMessage
    // even if a later matching plain message exists beyond the barrier, AND a barrier=1 command itself
    // must never be superseded/coalesced by a later plain message.
    const r5 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k5', sourceMessageTs: 'src-5', promptText: '屏障后' }).row;
    const r6 = db.insertInboxIdempotent({ ...base, idempotencyKey: 'k6', sourceMessageTs: 'src-6', promptText: '屏障后第二条' }).row;
    assert.ok(r5 && r6);
    assert.equal(
      db.hasLaterQueuedPlainMessage('conn-1', 'dm:ws-1:ch-1:u-1', r1.inbox_id, 1, 1, now),
      null,
    );
    assert.equal(
      db.hasLaterQueuedPlainMessage('conn-1', 'dm:ws-1:ch-1:u-1', r4.inbox_id, 1, 1, now),
      null,
    );
    assert.equal(
      db.hasLaterQueuedPlainMessage('conn-1', 'dm:ws-1:ch-1:u-1', r5.inbox_id, 1, 1, now)?.inbox_id,
      r6.inbox_id,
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
    assert.ok(db.getInboundMediaSnapshot('conn-1', 'src-1'));
    assert.ok(db.getInboundMediaSnapshot('conn-1', 'src-2'));
    assert.equal(db.getInboxById(r2.inbox_id)?.prompt_text, '第二句');

    // Once parent completes and ages past content retention, both snapshots and child text are purged.
    db.markInboxTerminal(r1.inbox_id, 'completed');
    const inspect2 = new Database(dbPath);
    inspect2.prepare('UPDATE im_inbox SET updated_at = ? WHERE inbox_id = ?').run(oldMs, r1.inbox_id);
    inspect2.close();

    db.purgeRetentionData(now);
    assert.equal(db.getInboundMediaSnapshot('conn-1', 'src-1'), null);
    assert.equal(db.getInboundMediaSnapshot('conn-1', 'src-2'), null);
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
      onRun: async (_sessionId, _command, runtimeOptions, emit, signal) => {
        const idx = runStates.length;
        runStates.push(signal);
        runEmits.push(emit);
        if (idx === 0) {
          // Turn 0 has already persisted its prompt and entered thinking/streaming (no tool_use)
          // before Turn 1 supersedes it, so Turn 0 marks `superseded` without re-sending old text.
          emit({ kind: 'session_created', provider: 'zcode', sessionId: 'zcode-native-p1', newSessionId: 'zcode-native-p1' });
          (runtimeOptions.onUserInputPersisted as ((persisted: boolean) => void) | undefined)?.(true);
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

test('control command barrier prevents debounced plain messages from crossing /new into a rotated session and unified outbox fence cancels stale Slack replies on config_version bump', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-barrier-fence-'));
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
  let throttleFinalReply = false;

  try {
    await initializeDatabase();
    const userId = Number(
      getConnection()
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_barrier_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Barrier Workspace');
    const bot = botsService.createBot({
      name: 'Barrier Bot',
      projectPath: tempDir,
      defaultProvider: 'zcode',
      permissionMode: 'default',
    });

    const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
      tempDir,
      posted,
      edited,
      runtimeCalls,
      onRun: async (_sessionId, command, _opts, emit) => {
        emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: `m-${runtimeCalls.length}`, content: `Reply:${command}` });
        return { terminalStatus: 'completed' };
      },
    });

    const imModule = createImChannelsModule({
      botsRuntime,
      runtime: fakeRuntime,
      installMode: 'npm',
      imDatabasePath: ':memory:',
      skipRuntimeLock: true,
      previewThrottleMs: 0,
      plainMessageDebounceMs: 2500,
      plainMessageMaxWaitMs: 5000,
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
          if (throttleFinalReply && input.markdown.startsWith('Reply:')) {
            return { ok: false, rateLimited: true, retryAfterMs: 60_000, error: 'rate_limited' };
          }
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
      botToken: 'xoxb-barrier-fixture',
      appToken: 'xapp-barrier-fixture',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Barrier Slack',
      externalInstallationId: 'T_B:A_B',
      workspaceId: 'T_B',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
      remotePermissionMode: 'default',
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_B',
      externalUserId: 'U_B',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    const send = (eventId: string, text: string) => imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_B',
      channelId: 'D_B',
      messageTs: `ts-${eventId}`,
      replyThreadTs: null,
      eventId,
      externalUserId: 'U_B',
      text,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });

    // Establish initial session S1 via `/new`.
    const initNew = await send('b-init', '/new');
    assert.equal(initNew.reason, 'control_new');
    const initialConv = imModule.db.getConversationByKey(conn.connection_id, 'dm:T_B:D_B:U_B');
    assert.ok(initialConv);
    const s1 = initialConv.session_id;

    // 1. Send plain message -> debounced (`dispatch_after > now`, not yet running).
    const plain = await send('b-plain-1', '旧会话任务');
    assert.equal(plain.accepted, true);
    assert.equal(runtimeCalls.length, 0);

    // Immediately send `/new`: must flush the prior message's debounce barrier AND reject `/new` as busy
    // rather than rotating to S2 and letting `旧会话任务` execute inside S2.
    const racingNew = await send('b-new-race', '/new');
    assert.equal(racingNew.reason, 'control_new_busy');
    await waitUntil(() => runtimeCalls.length === 1);
    assert.equal(runtimeCalls[0]?.sessionId, s1);
    assert.match(runtimeCalls[0]!.command, /旧会话任务/);
    await waitUntil(() => imModule.db.getInboxById(plain.inboxId!)?.status === 'completed');

    // 2. Unified outbox security fence: throttled Slack final reply is cancelled if `config_version` bumps.
    throttleFinalReply = true;
    const fenced = await send('b-fenced', '受围栏保护的回复');
    assert.equal(fenced.accepted, true);
    const outboxRow = () => imModule.db.listOutboxByInboxId(fenced.inboxId!)[0];
    await waitUntil(() => imModule.db.getInboxById(fenced.inboxId!)?.status === 'completed' && outboxRow()?.status === 'pending');

    throttleFinalReply = false;
    imModule.db.updateConnection(conn.connection_id, {
      remotePermissionMode: 'acceptEdits',
      bumpConfigVersion: true,
    });
    imModule.db.scheduleOutboxRetry(outboxRow()!.outbox_id, Date.now(), 'retry');
    await imModule.dispatcher.processOutboxOnce();
    assert.equal(outboxRow()?.status, 'cancelled');
    assert.equal(posted.some((m) => m.markdown.includes('Reply:受围栏保护的回复')), false);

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

test('two 8000-char plain messages split across batches and advance without onBeforeEngineLaunch requeue loop', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-im-split-16k-'));
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  const prevDisableIm = process.env.CLOUDCLI_DISABLE_IM;
  process.env.DATABASE_PATH = ':memory:';
  process.env.IM_DATABASE_PATH = path.join(tempDir, 'im.db');
  process.env.CLOUDCLI_DISABLE_IM = '1';
  closeConnection();

  try {
    await initializeDatabase();
    const userId = Number(
      getConnection()
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_split_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Split Workspace');
    const bot = botsService.createBot({
      name: '拆批测试 Bot',
      projectPath: tempDir,
      defaultProvider: 'zcode',
      permissionMode: 'default',
    });

    const posted: ImOutboundSendInput[] = [];
    const edited: ImOutboundEditInput[] = [];
    const runtimeCalls: Array<{ sessionId: string; command: string; options: AnyRecord }> = [];
    const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
      tempDir,
      posted,
      edited,
      runtimeCalls,
      onRun: async (_sessionId, command, _opts, emit) => {
        emit({ type: 'message', id: `m-${runtimeCalls.length}`, role: 'assistant', content: `收到长度=${command.length}` });
      },
    });

    const imModule = createImChannelsModule({
      installMode: 'git',
      botsRuntime,
      runtime: fakeRuntime,
      plainMessageDebounceMs: 0,
      transportFactory: () => ({
        start: async () => undefined,
        stop: async () => undefined,
        postMessage: async (input) => {
          posted.push(input);
          return { ok: true, messageTs: `out-${posted.length}` };
        },
        editMessage: async (input) => {
          edited.push(input);
          return { ok: true, messageTs: input.messageTs };
        },
      }),
    });
    assert.equal((await imModule.startup()).ok, true);

    const savedCreds = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-split-fixture',
      appToken: 'xapp-split-fixture',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Split Slack',
      externalInstallationId: 'T_S:A_S',
      workspaceId: 'T_S',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
      remotePermissionMode: 'default',
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_S',
      externalUserId: 'U_S',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    const msgA = 'A'.repeat(8000);
    const msgB = 'B'.repeat(8000);
    const now = Date.now();
    imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'split-1',
      workspaceId: 'T_S',
      channelId: 'D_S',
      replyThreadTs: null,
      externalUserId: 'U_S',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_S:D_S:U_S',
      botId: bot.botId,
      promptText: msgA,
      configVersionAtAccept: conn.config_version,
      expiresAt: now + 60_000,
    });
    imModule.db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'split-2',
      workspaceId: 'T_S',
      channelId: 'D_S',
      replyThreadTs: null,
      externalUserId: 'U_S',
      principalUserId: userId,
      canonicalThreadKey: 'dm:T_S:D_S:U_S',
      botId: bot.botId,
      promptText: msgB,
      configVersionAtAccept: conn.config_version,
      expiresAt: now + 60_000,
    });

    await imModule.dispatcher.drainBot(bot.botId);
    assert.equal(runtimeCalls.length, 2);
    assert.ok(runtimeCalls[0]?.command.includes(msgA));
    assert.ok(runtimeCalls[1]?.command.includes(msgB));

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

test('getNextPendingDispatchAfter ignores expired rows on busy bots and /status + custom commands + /compact form barriers', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-im-barriers-'));
  try {
    const db = createImDatabaseService({
      imDatabasePath: path.join(tempDir, 'im.db'),
      skipRuntimeLock: true,
    });
    assert.equal(db.initialize().ok, true);

    const now = Date.now();
    const base = {
      connectionId: 'conn-b',
      workspaceId: 'ws-b',
      channelId: 'ch-b',
      replyThreadTs: null,
      externalUserId: 'u-b',
      principalUserId: 1,
      canonicalThreadKey: 'dm:ws-b:ch-b:u-b',
      botId: 'bot-b',
      configVersionAtAccept: 1,
      expiresAt: now + 60_000,
    };

    // Expired dispatch_after must not cause 0ms busy-loop wakeups; only future timestamps are scheduled.
    const rDue = db.insertInboxIdempotent({
      ...base,
      idempotencyKey: 'due-1',
      promptText: '已到期消息',
      debounceMs: 100,
    }).row;
    assert.ok(rDue.dispatch_after > 0);
    assert.equal(db.getNextPendingDispatchAfter(rDue.dispatch_after + 10), null);
    assert.equal(db.getNextPendingDispatchAfter(rDue.dispatch_after - 10), rDue.dispatch_after);

    // Clear queue for barrier tests.
    db.markInboxTerminal(rDue.inbox_id, 'completed');

    // Sequence: A1, A2 -> /status (seal) -> B1 -> custom command (allowSlashPassthrough=false, barrier=true) -> C1 -> /compact -> D1
    db.insertInboxIdempotent({ ...base, idempotencyKey: 'a1', promptText: 'A1' });
    db.insertInboxIdempotent({ ...base, idempotencyKey: 'a2', promptText: 'A2' });
    db.sealConversationCoalesceBarrier('conn-b', 'dm:ws-b:ch-b:u-b');
    db.insertInboxIdempotent({ ...base, idempotencyKey: 'b1', promptText: 'B1' });
    db.insertInboxIdempotent({
      ...base,
      idempotencyKey: 'custom-1',
      promptText: '展开后的自定义命令正文',
      allowSlashPassthrough: false,
      coalesceBarrier: true,
    });
    db.insertInboxIdempotent({ ...base, idempotencyKey: 'c1', promptText: 'C1' });
    db.insertInboxIdempotent({
      ...base,
      idempotencyKey: 'compact-1',
      promptText: '/compact',
      allowSlashPassthrough: true,
      coalesceBarrier: true,
    });
    db.insertInboxIdempotent({ ...base, idempotencyKey: 'd1', promptText: 'D1' });

    const b1 = db.claimNextQueuedInboxBatchForBot('bot-b', { now: now + 10_000 });
    assert.equal(b1?.prompt_text, 'A1\nA2');
    assert.equal(b1?.coalesce_barrier, 2);
    // Sealed batch must not see B1 across the /status barrier.
    assert.equal(
      db.hasLaterQueuedPlainMessage('conn-b', 'dm:ws-b:ch-b:u-b', b1!.inbox_id, 1, 1, now + 10_000),
      null,
    );

    const b2 = db.claimNextQueuedInboxBatchForBot('bot-b', { now: now + 10_000 });
    assert.equal(b2?.prompt_text, 'B1');

    const b3 = db.claimNextQueuedInboxBatchForBot('bot-b', { now: now + 10_000 });
    assert.equal(b3?.prompt_text, '展开后的自定义命令正文');
    assert.equal(b3?.allow_slash_passthrough, 0);
    assert.equal(b3?.coalesce_barrier, 1);

    const b4 = db.claimNextQueuedInboxBatchForBot('bot-b', { now: now + 10_000 });
    assert.equal(b4?.prompt_text, 'C1');

    const b5 = db.claimNextQueuedInboxBatchForBot('bot-b', { now: now + 10_000 });
    assert.equal(b5?.prompt_text, '/compact');
    assert.equal(b5?.allow_slash_passthrough, 1);
    assert.equal(b5?.coalesce_barrier, 1);

    const b6 = db.claimNextQueuedInboxBatchForBot('bot-b', { now: now + 10_000 });
    assert.equal(b6?.prompt_text, 'D1');

    db.close();
  } finally {
    if (fs.existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true });
  }
});

test('running barrier=1 command (/compact or custom command) in thinking phase is NOT auto-interrupted by incoming plain message, and busy bot wakes via onReleased', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-cmd-no-interrupt-'));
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
  const runSignals: Array<{ aborted: boolean }> = [];
  const resolvers: Array<() => void> = [];

  try {
    await initializeDatabase();
    const userId = Number(
      getConnection()
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_cmd_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Cmd Barrier Workspace');
    const bot = botsService.createBot({
      name: 'Cmd Barrier Bot',
      projectPath: tempDir,
      defaultProvider: 'zcode',
      permissionMode: 'default',
    });

    const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
      tempDir,
      posted,
      edited,
      runtimeCalls,
      onRun: async (_sessionId, command, _opts, emit, signal) => {
        const idx = runSignals.length;
        runSignals.push(signal);
        if (idx === 0) {
          // Stay in thinking phase (no tool_use/approval/progress) until released.
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          if (signal.aborted) {
            return { terminalStatus: 'interrupted' };
          }
          emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'cmd-1', content: '命令完成' });
          return { terminalStatus: 'completed' };
        }
        emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: `plain-${idx}`, content: `后续完成:${command}` });
        return { terminalStatus: 'completed' };
      },
      onAbort: () => {
        resolvers[0]?.();
        return true;
      },
    });

    const imModule = createImChannelsModule({
      botsRuntime,
      runtime: fakeRuntime,
      installMode: 'npm',
      imDatabasePath: ':memory:',
      skipRuntimeLock: true,
      previewThrottleMs: 0,
      plainMessageDebounceMs: 60,
      plainMessageMaxWaitMs: 120,
      interruptCooldownMs: 0,
      commandRouterDeps: {
        listProviderSkills: async () => [],
        listCustomCommands: async () => [{ name: 'deploy-check', path: '/tmp/deploy-check.md' }],
        expandCustomCommand: async () => ({ content: '执行自定义检查步骤' }),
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
      botToken: 'xoxb-cmd-fixture',
      appToken: 'xapp-cmd-fixture',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Cmd Slack',
      externalInstallationId: 'T_CMD:A_CMD',
      workspaceId: 'T_CMD',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
      remotePermissionMode: 'default',
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_CMD',
      externalUserId: 'U_CMD',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    const send = (eventId: string, text: string) => imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_CMD',
      channelId: 'D_CMD',
      messageTs: `ts-${eventId}`,
      replyThreadTs: null,
      eventId,
      externalUserId: 'U_CMD',
      text,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });

    // Launch a custom command (barrier=1, allow_slash_passthrough=0).
    await send('cmd-1', '/deploy-check');
    await waitUntil(() => runtimeCalls.length === 1);

    // Send a plain message while the command is still in thinking phase.
    await send('plain-after-cmd', '顺便帮我看下日志');
    // Wait past debounce window (60ms) while the bot is still busy running the command.
    await new Promise((resolve) => setTimeout(resolve, 120));

    // The running barrier=1 command must NEVER be auto-interrupted by the plain message!
    assert.equal(runSignals[0]?.aborted, false, 'barrier=1 command in thinking phase must not be superseded');
    assert.equal(runtimeCalls.length, 1);

    // Release the command turn; onReleased must immediately wake and dispatch the due plain message.
    resolvers[0]?.();
    await waitUntil(() => runtimeCalls.length === 2);
    assert.match(runtimeCalls[1]!.command, /顺便帮我看下日志/);
    await waitUntil(() => posted.some((m) => m.markdown.includes('后续完成')));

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

test('temp DB v5->v6 migration backfills coalesce_barrier on legacy slash rows and 11-message queue splits at maxMessages=10 without requeue loop', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-im-v5-v6-'));
  const dbPath = path.join(tempDir, 'im-v5.db');
  try {
    // Seed a realistic v5 database (without coalesce_barrier column) in tempDir only.
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO im_schema_migrations (version, applied_at) VALUES (5, '2026-12-28T00:00:00.000Z');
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
        dispatch_after INTEGER NOT NULL DEFAULT 0,
        merged_into_inbox_id TEXT,
        merged_source_keys_json TEXT,
        error_code TEXT,
        error_message TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (connection_id, idempotency_key)
      );
    `);
    const now = Date.now();
    const insertLegacy = seed.prepare(`
      INSERT INTO im_inbox (
        inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
        reply_thread_ts, source_message_ts, external_user_id, principal_user_id, canonical_thread_key,
        bot_id, session_id, run_id, prompt_text, allow_slash_passthrough,
        status, config_version_at_accept, attempt_count, lease_expires_at,
        engine_launched, dispatch_after, merged_into_inbox_id, merged_source_keys_json,
        error_code, error_message, expires_at, created_at, updated_at
      ) VALUES (?, 'conn-v5', ?, 'ws-v5', 'ch-v5', NULL, NULL, 'u-v5', 1, 'dm:ws-v5:ch-v5:u-v5',
        'bot-v5', NULL, NULL, ?, ?, 'queued', 1, 0, NULL, 0, 0, NULL, NULL, NULL, NULL, ?, ?, ?)
    `);
    insertLegacy.run('v5-plain-1', 'k-p1', '旧普通消息1', 0, now + 60_000, now - 30, now - 30);
    insertLegacy.run('v5-compact', 'k-c1', '/compact', 1, now + 60_000, now - 20, now - 20);
    insertLegacy.run('v5-plain-2', 'k-p2', '旧普通消息2', 0, now + 60_000, now - 10, now - 10);
    seed.close();

    const db = createImDatabaseService({ imDatabasePath: dbPath, skipRuntimeLock: true });
    assert.equal(db.initialize().ok, true);

    // Verify v5->v6 backfill: legacy slash row gets coalesce_barrier=1, plain rows stay 0.
    assert.equal(db.getInboxById('v5-plain-1')?.coalesce_barrier, 0);
    assert.equal(db.getInboxById('v5-compact')?.coalesce_barrier, 1);
    assert.equal(db.getInboxById('v5-plain-2')?.coalesce_barrier, 0);

    // Legacy queue drains in exact barrier order: plain1 -> /compact -> plain2.
    const c1 = db.claimNextQueuedInboxBatchForBot('bot-v5', { now });
    assert.equal(c1?.inbox_id, 'v5-plain-1');
    const c2 = db.claimNextQueuedInboxBatchForBot('bot-v5', { now });
    assert.equal(c2?.inbox_id, 'v5-compact');
    assert.equal(c2?.allow_slash_passthrough, 1);
    const c3 = db.claimNextQueuedInboxBatchForBot('bot-v5', { now });
    assert.equal(c3?.inbox_id, 'v5-plain-2');

    // Queue cap test: 11 plain messages split into batch of 10 + remainder of 1,
    // and forBatchCoalesce must return null on the full 10-message lead so it does not requeue loop.
    for (let i = 1; i <= 11; i += 1) {
      db.insertInboxIdempotent({
        connectionId: 'conn-v5',
        idempotencyKey: `cap-${i}`,
        workspaceId: 'ws-v5',
        channelId: 'ch-v5',
        replyThreadTs: null,
        externalUserId: 'u-v5',
        principalUserId: 1,
        canonicalThreadKey: 'dm:ws-v5:ch-v5:u-v5',
        botId: 'bot-cap',
        promptText: `msg-${i}`,
        configVersionAtAccept: 1,
        expiresAt: now + 60_000,
      });
    }
    const batch10 = db.claimNextQueuedInboxBatchForBot('bot-cap', { now });
    assert.ok(batch10);
    assert.equal(batch10.prompt_text?.split('\n').length, 10);
    assert.equal(
      db.hasLaterQueuedPlainMessage(
        'conn-v5',
        'dm:ws-v5:ch-v5:u-v5',
        batch10.inbox_id,
        1,
        1,
        now,
        { forBatchCoalesce: true },
      ),
      null,
      'full 10-message batch must not bounce back for coalescing with the 11th message',
    );
    const batch1 = db.claimNextQueuedInboxBatchForBot('bot-cap', { now });
    assert.equal(batch1?.prompt_text, 'msg-11');

    db.close();
  } finally {
    if (fs.existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true });
  }
});

test('temp DB v6 migration rolls back atomically on failure, recovers interrupted ALTER, repairs v5-downgrade passthrough rows on re-upgrade, and stays idempotent on restart', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-im-v6-resilience-'));
  const now = Date.now();
  const v5InboxSchema = `
    CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO im_schema_migrations (version, applied_at) VALUES (5, '2026-12-28T00:00:00.000Z');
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
      dispatch_after INTEGER NOT NULL DEFAULT 0,
      merged_into_inbox_id TEXT,
      merged_source_keys_json TEXT,
      error_code TEXT,
      error_message TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (connection_id, idempotency_key)
    );
  `;
  const insertV5RowSql = `
    INSERT INTO im_inbox (
      inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
      reply_thread_ts, source_message_ts, external_user_id, principal_user_id, canonical_thread_key,
      bot_id, session_id, run_id, prompt_text, allow_slash_passthrough,
      status, config_version_at_accept, attempt_count, lease_expires_at,
      engine_launched, dispatch_after, merged_into_inbox_id, merged_source_keys_json,
      error_code, error_message, expires_at, created_at, updated_at
    ) VALUES (?, 'conn-r', ?, 'ws-r', 'ch-r', NULL, NULL, 'u-r', 1, 'dm:ws-r:ch-r:u-r',
      'bot-r', NULL, NULL, ?, ?, 'queued', 1, 0, NULL, 0, 0, NULL, NULL, NULL, NULL, ?, ?, ?)
  `;

  try {
    // 1. Atomic rollback when v6 migration fails mid-way (simulated via trigger on im_schema_migrations).
    const rollbackPath = path.join(tempDir, 'rollback.db');
    {
      const seed = new Database(rollbackPath);
      seed.exec(v5InboxSchema);
      seed.prepare(insertV5RowSql).run('rb-compact', 'rb-k1', '/compact', 1, now + 60_000, now - 10, now - 10);
      seed.exec(`
        CREATE TRIGGER fail_v6_version_insert
        BEFORE INSERT ON im_schema_migrations
        WHEN NEW.version = 6
        BEGIN
          SELECT RAISE(ABORT, 'simulated_v6_version_failure');
        END;
      `);
      seed.close();

      const failedDb = createImDatabaseService({ imDatabasePath: rollbackPath, skipRuntimeLock: true });
      const initRes = failedDb.initialize();
      assert.equal(initRes.ok, false);
      assert.match(initRes.error ?? '', /simulated_v6_version_failure/);
      failedDb.close();

      // Verify full transaction rollback: version stays 5 and coalesce_barrier column was rolled back.
      const inspect = new Database(rollbackPath);
      const ver = inspect.prepare('SELECT MAX(version) AS v FROM im_schema_migrations').get() as { v: number };
      const cols = inspect.pragma('table_info(im_inbox)') as Array<{ name: string }>;
      assert.equal(ver.v, 5);
      assert.equal(cols.some((c) => c.name === 'coalesce_barrier'), false);
      inspect.exec('DROP TRIGGER fail_v6_version_insert');
      inspect.close();

      // Retry after clearing failure succeeds cleanly.
      const retryDb = createImDatabaseService({ imDatabasePath: rollbackPath, skipRuntimeLock: true });
      assert.equal(retryDb.initialize().ok, true);
      assert.equal(retryDb.getInboxById('rb-compact')?.coalesce_barrier, 1);
      retryDb.close();
    }

    // 2. Interrupted ALTER recovery: v5 DB already has coalesce_barrier column (default 0) without backfill.
    const interruptedPath = path.join(tempDir, 'interrupted.db');
    {
      const seed = new Database(interruptedPath);
      seed.exec(v5InboxSchema);
      seed.exec('ALTER TABLE im_inbox ADD COLUMN coalesce_barrier INTEGER NOT NULL DEFAULT 0');
      const ins = seed.prepare(insertV5RowSql);
      ins.run('int-plain', 'int-k1', '普通消息', 0, now + 60_000, now - 20, now - 20);
      ins.run('int-compact', 'int-k2', '/compact', 1, now + 60_000, now - 10, now - 10);
      seed.close();

      const db = createImDatabaseService({ imDatabasePath: interruptedPath, skipRuntimeLock: true });
      assert.equal(db.initialize().ok, true);
      assert.equal(db.getInboxById('int-plain')?.coalesce_barrier, 0);
      assert.equal(db.getInboxById('int-compact')?.coalesce_barrier, 1);
      const first = db.claimNextQueuedInboxBatchForBot('bot-r', { now });
      assert.equal(first?.prompt_text, '普通消息');
      const second = db.claimNextQueuedInboxBatchForBot('bot-r', { now });
      assert.equal(second?.prompt_text, '/compact');
      db.close();
    }

    // 3. Downgrade to v5 writes passthrough command (default barrier=0), then re-upgrade to v6 + repeated restart.
    const downgradePath = path.join(tempDir, 'downgrade.db');
    {
      const db1 = createImDatabaseService({ imDatabasePath: downgradePath, skipRuntimeLock: true });
      assert.equal(db1.initialize().ok, true);

      // Existing v6 rows: sealed plain (barrier=2), custom command (barrier=1, passthrough=0), ordinary plain (barrier=0).
      const base = {
        connectionId: 'conn-r',
        workspaceId: 'ws-r',
        channelId: 'ch-r',
        replyThreadTs: null,
        externalUserId: 'u-r',
        principalUserId: 1,
        canonicalThreadKey: 'dm:ws-r:ch-r:u-r',
        botId: 'bot-r',
        configVersionAtAccept: 1,
        expiresAt: now + 60_000,
      };
      const sealedRow = db1.insertInboxIdempotent({ ...base, idempotencyKey: 'dg-sealed', promptText: '封口普通消息' }).row;
      db1.sealConversationCoalesceBarrier('conn-r', 'dm:ws-r:ch-r:u-r');
      const customRow = db1.insertInboxIdempotent({
        ...base,
        idempotencyKey: 'dg-custom',
        promptText: '自定义命令正文',
        allowSlashPassthrough: false,
        coalesceBarrier: true,
      }).row;
      const plainRow = db1.insertInboxIdempotent({ ...base, idempotencyKey: 'dg-plain', promptText: '普通新消息' }).row;
      db1.close();

      // Simulate v5 runtime writing a queued slash passthrough row without setting coalesce_barrier.
      const v5WriteAt = Date.now() + 100;
      const v5Writer = new Database(downgradePath);
      v5Writer.prepare(insertV5RowSql).run('dg-v5-compact', 'dg-k-v5', '/compact', 1, v5WriteAt + 60_000, v5WriteAt, v5WriteAt);
      v5Writer.close();

      // Re-upgrade to v6: must repair dg-v5-compact to barrier=1 without altering sealed/custom/plain rows.
      const db2 = createImDatabaseService({ imDatabasePath: downgradePath, skipRuntimeLock: true });
      assert.equal(db2.initialize().ok, true);
      assert.equal(db2.getInboxById(sealedRow.inbox_id)?.coalesce_barrier, 2);
      assert.equal(db2.getInboxById(customRow.inbox_id)?.coalesce_barrier, 1);
      assert.equal(db2.getInboxById(customRow.inbox_id)?.allow_slash_passthrough, 0);
      assert.equal(db2.getInboxById(plainRow.inbox_id)?.coalesce_barrier, 0);
      assert.equal(db2.getInboxById('dg-v5-compact')?.coalesce_barrier, 1);
      db2.close();

      // Repeated restart stays completely idempotent and preserves exact barrier ordering on claim.
      const db3 = createImDatabaseService({ imDatabasePath: downgradePath, skipRuntimeLock: true });
      assert.equal(db3.initialize().ok, true);
      assert.equal(db3.getInboxById(sealedRow.inbox_id)?.coalesce_barrier, 2);
      assert.equal(db3.getInboxById('dg-v5-compact')?.coalesce_barrier, 1);
      assert.equal(db3.claimNextQueuedInboxBatchForBot('bot-r', { now: v5WriteAt + 100 })?.prompt_text, '封口普通消息');
      assert.equal(db3.claimNextQueuedInboxBatchForBot('bot-r', { now: v5WriteAt + 100 })?.prompt_text, '自定义命令正文');
      assert.equal(db3.claimNextQueuedInboxBatchForBot('bot-r', { now: v5WriteAt + 100 })?.prompt_text, '普通新消息');
      assert.equal(db3.claimNextQueuedInboxBatchForBot('bot-r', { now: v5WriteAt + 100 })?.prompt_text, '/compact');
      db3.close();
    }
  } finally {
    if (fs.existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true });
  }
});

test('generic im_inbox awaiting_instruction stages uninstructed files across platforms, surfaces in /status, absorbs in order with placeholder renumbering, and clears on /stop or /new', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-awaiting-inbox-'));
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

  try {
    await initializeDatabase();
    const userId = Number(
      getConnection()
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_await_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Awaiting Workspace');
    const assetsDir = path.join(tempDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const prevDataDir = process.env.CLOUDCLI_DATA_DIR;
    process.env.CLOUDCLI_DATA_DIR = tempDir;

    try {
      const { getGlobalImageAssetsDir } = await import('@/shared/image-attachments.js');
      const realAssetsDir = getGlobalImageAssetsDir();
      fs.mkdirSync(realAssetsDir, { recursive: true });
      const fileA = path.join(realAssetsDir, 'await-a.txt');
      const fileB = path.join(realAssetsDir, 'await-b.txt');
      fs.writeFileSync(fileA, 'alpha');
      fs.writeFileSync(fileB, 'beta');

      const bot = botsService.createBot({
        name: 'Await Bot',
        projectPath: tempDir,
        defaultProvider: 'zcode',
        permissionMode: 'default',
      });

      const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
        tempDir,
        posted,
        edited,
        runtimeCalls,
        onRun: async (_sessionId, command, _opts, emit) => {
          emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: `m-${runtimeCalls.length}`, content: `Done:${command}` });
          return { terminalStatus: 'completed' };
        },
      });

      const imModule = createImChannelsModule({
        botsRuntime,
        runtime: fakeRuntime,
        installMode: 'npm',
        imDatabasePath: ':memory:',
        skipRuntimeLock: true,
        previewThrottleMs: 0,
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
        botToken: 'xoxb-await-fixture',
        appToken: 'xapp-await-fixture',
      });
      const conn = imModule.db.createConnection({
        platform: 'slack',
        displayName: 'Await Slack',
        externalInstallationId: 'T_AW:A_AW',
        workspaceId: 'T_AW',
        botId: bot.botId,
        credentialRef: savedCreds.credentialRef,
        credentialMask: savedCreds.credentialMask,
        maxQueueDepth: 1,
      });
      imModule.db.createBinding({
        connectionId: conn.connection_id,
        workspaceId: 'T_AW',
        externalUserId: 'U_AW',
        principalUserId: userId,
        scope: 'dm_only',
      });
      await imModule.connectionManager.startConnection(conn.connection_id);

      // 1. Stage two uninstructed attachment batches on a Slack connection (even with maxQueueDepth=1!).
      imModule.db.saveInboundMediaSnapshot(conn.connection_id, 'ts-f1', JSON.stringify({
        attachments: [{ path: fileA, name: 'a.txt', mimeType: 'text/plain', size: 5 }],
      }));
      const f1 = await imModule.conversationRouter.handleInboundEvent({
        connectionId: conn.connection_id,
        platform: 'slack',
        workspaceId: 'T_AW',
        channelId: 'D_AW',
        messageTs: 'ts-f1',
        replyThreadTs: null,
        eventId: 'ev-f1',
        externalUserId: 'U_AW',
        text: '[文件 1]',
        hasInstruction: false,
        hasFileAttachment: true,
        attachmentCount: 1,
        isDM: true,
        isSelf: false,
        isSystemChange: false,
      });
      assert.equal(f1.accepted, true);
      assert.equal(f1.reason, 'awaiting_instruction');
      assert.equal(imModule.db.getInboxById(f1.inboxId!)?.status, 'awaiting_instruction');

      imModule.db.saveInboundMediaSnapshot(conn.connection_id, 'ts-f2', JSON.stringify({
        attachments: [{ path: fileB, name: 'b.txt', mimeType: 'text/plain', size: 4 }],
      }));
      const f2 = await imModule.conversationRouter.handleInboundEvent({
        connectionId: conn.connection_id,
        platform: 'slack',
        workspaceId: 'T_AW',
        channelId: 'D_AW',
        messageTs: 'ts-f2',
        replyThreadTs: null,
        eventId: 'ev-f2',
        externalUserId: 'U_AW',
        text: '[文件 1]',
        hasInstruction: false,
        hasFileAttachment: false,
        attachmentCount: 1,
        isDM: true,
        isSelf: false,
        isSystemChange: false,
      });
      assert.equal(f2.accepted, true);
      assert.equal(f2.reason, 'awaiting_instruction');
      assert.equal(runtimeCalls.length, 0);

      // 2. `/status` reports awaiting batches without consuming them.
      await imModule.conversationRouter.handleInboundEvent({
        connectionId: conn.connection_id,
        platform: 'slack',
        workspaceId: 'T_AW',
        channelId: 'D_AW',
        messageTs: 'ts-status',
        replyThreadTs: null,
        eventId: 'ev-status',
        externalUserId: 'U_AW',
        text: '/status',
        isDM: true,
        isSelf: false,
        isSystemChange: false,
      });
      assert.match(posted.at(-1)?.markdown ?? '', /待补充说明文件批次：2/);

      // 3. Plain instruction absorbs both awaiting rows in order and renumbers `[文件 1]` -> `[文件 1]\n[文件 2]`.
      const instruct = await imModule.conversationRouter.handleInboundEvent({
        connectionId: conn.connection_id,
        platform: 'slack',
        workspaceId: 'T_AW',
        channelId: 'D_AW',
        messageTs: 'ts-go',
        replyThreadTs: null,
        eventId: 'ev-go',
        externalUserId: 'U_AW',
        text: '对比这两个文件',
        isDM: true,
        isSelf: false,
        isSystemChange: false,
      });
      assert.equal(instruct.accepted, true);
      await waitUntil(() => runtimeCalls.length === 1);
      assert.match(runtimeCalls[0]!.command, /\[文件 1\]\n\[文件 2\]\n对比这两个文件/);
      assert.deepEqual(
        (runtimeCalls[0]!.options.files as Array<{ path: string }>).map((item) => item.path),
        [fileA, fileB],
      );
      assert.equal(imModule.db.getInboxById(f1.inboxId!)?.status, 'merged');
      assert.equal(imModule.db.getInboxById(f2.inboxId!)?.status, 'merged');

      await imModule.shutdown();
    } finally {
      if (prevDataDir === undefined) delete process.env.CLOUDCLI_DATA_DIR;
      else process.env.CLOUDCLI_DATA_DIR = prevDataDir;
    }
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

test('unpersisted superseded turn requeues and coalesces original text, attachments, and rolled-back first-turn Bot warm snapshot without loss', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-unpersisted-supersede-'));
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  const prevDisableIm = process.env.CLOUDCLI_DISABLE_IM;
  const prevDataDir = process.env.CLOUDCLI_DATA_DIR;
  process.env.DATABASE_PATH = ':memory:';
  process.env.CLOUDCLI_DATA_DIR = tempDir;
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
        .prepare("INSERT INTO users (username, password_hash, is_active) VALUES ('im_unpersisted_owner', 'hash', 1)")
        .run().lastInsertRowid,
    );
    projectsDb.createProjectPath(tempDir, 'Unpersisted Workspace');
    const { getGlobalImageAssetsDir } = await import('@/shared/image-attachments.js');
    const assetsDir = getGlobalImageAssetsDir();
    fs.mkdirSync(assetsDir, { recursive: true });
    const file1 = path.join(assetsDir, 'draft-spec.md');
    const file2 = path.join(assetsDir, 'risk-notes.md');
    fs.writeFileSync(file1, '# Draft');
    fs.writeFileSync(file2, '# Risks');

    const bot = botsService.createBot({
      name: 'ZeroLoss Bot',
      projectPath: tempDir,
      defaultProvider: 'zcode',
      permissionMode: 'default',
      soulPrompt: '严格核对每一份附件。',
    });
    fs.writeFileSync(
      path.join(tempDir, '.bot', 'MEMORY.md'),
      '# 长期记忆\n\n- 核心架构约束：绝不丢失首轮附件与上下文 <!-- mem:rec_arch_1 -->\n',
      'utf8',
    );

    const { botsRuntime, fakeRuntime } = createFakeBotHarnessDeps({
      tempDir,
      posted,
      edited,
      runtimeCalls,
      onRun: async (_sessionId, _command, runtimeOptions, emit, signal) => {
        const idx = runStates.length;
        runStates.push(signal);
        if (idx === 0) {
          // Simulate ZCode allocating `provider_session_id` during `session/create`,
          // then getting superseded during `waitForSessionMcpReady` BEFORE `sendUserMessage`
          // (`onUserInputPersisted` is NEVER called on Turn 0).
          emit({
            kind: 'session_created',
            provider: 'zcode',
            sessionId: 'zcode-cold-empty-1',
            newSessionId: 'zcode-cold-empty-1',
          });
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
            if (signal.aborted) resolve();
          });
          return { terminalStatus: 'interrupted' };
        }
        (runtimeOptions.onUserInputPersisted as ((persisted: boolean) => void) | undefined)?.(true);
        emit({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'm-merged', content: '已合并处理两份文件' });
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
      interruptCooldownMs: 20,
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
      botToken: 'xoxb-unpersisted-fixture',
      appToken: 'xapp-unpersisted-fixture',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'ZeroLoss Slack',
      externalInstallationId: 'T_ZL:A_ZL',
      workspaceId: 'T_ZL',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_ZL',
      externalUserId: 'U_ZL',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    imModule.db.saveInboundMediaSnapshot(conn.connection_id, 'ts-u1', JSON.stringify({
      attachments: [{ path: file1, name: 'draft-spec.md', mimeType: 'text/markdown', size: 7 }],
    }));
    const first = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_ZL',
      channelId: 'D_ZL',
      messageTs: 'ts-u1',
      replyThreadTs: null,
      eventId: 'ev-u1',
      externalUserId: 'U_ZL',
      text: '分析这份架构草稿\n[文件 1]',
      attachmentCount: 1,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    await waitUntil(() => runtimeCalls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Supplement arrives with a second attachment while Turn 0 is still unpersisted.
    imModule.db.saveInboundMediaSnapshot(conn.connection_id, 'ts-u2', JSON.stringify({
      attachments: [{ path: file2, name: 'risk-notes.md', mimeType: 'text/markdown', size: 7 }],
    }));
    const second = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_ZL',
      channelId: 'D_ZL',
      messageTs: 'ts-u2',
      replyThreadTs: null,
      eventId: 'ev-u2',
      externalUserId: 'U_ZL',
      text: '还要附上风险评估\n[文件 1]',
      attachmentCount: 1,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });

    await waitUntil(() => runtimeCalls.length === 2);
    await waitUntil(() => posted.some((m) => m.markdown.includes('已合并处理两份文件')));

    assert.equal(runStates[0]?.aborted, true);
    assert.equal(posted.some((m) => m.markdown.includes('当前回合已中止')), false);
    // Lead row was requeued, coalesced with `second`, and completed cleanly!
    assert.equal(imModule.db.getInboxById(first.inboxId!)?.status, 'completed');
    assert.equal(imModule.db.getInboxById(second.inboxId!)?.status, 'merged');

    // Coalesced Turn 1 carries:
    // 1) Rolled-back first-turn `[CloudCLI Bot Context]` warm snapshot (including MEMORY.md)
    //    even though `zcode-cold-empty-1` was already assigned during Turn 0's `session/create`!
    // 2) Both user prompts AND renumbered `[文件 1]` / `[文件 2]` placeholders!
    // 3) Both attachments in order!
    const mergedCall = runtimeCalls[1]!;
    assert.match(mergedCall.command, /\[CloudCLI Bot Context/);
    assert.match(mergedCall.command, /绝不丢失首轮附件与上下文/);
    assert.match(mergedCall.command, /分析这份架构草稿\n\[文件 1\]\n还要附上风险评估\n\[文件 2\]/);
    assert.deepEqual(
      (mergedCall.options.files as Array<{ path: string }>).map((f) => f.path),
      [file1, file2],
    );

    await imModule.shutdown();
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (prevDataDir === undefined) delete process.env.CLOUDCLI_DATA_DIR;
    else process.env.CLOUDCLI_DATA_DIR = prevDataDir;
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
    if (prevDisableIm === undefined) delete process.env.CLOUDCLI_DISABLE_IM;
    else process.env.CLOUDCLI_DISABLE_IM = prevDisableIm;
    if (fs.existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true });
  }
});
