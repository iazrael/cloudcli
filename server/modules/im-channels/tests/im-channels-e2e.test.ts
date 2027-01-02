/**
 * End-to-end integration tests for `server/modules/im-channels/` (V1a acceptance suite).
 *
 * Covers:
 * 1. DM same-session reuse, DM thread reply routing, and `/new` rebind.
 * 2. Default-deny auth, inactive user (`is_active=0`), bot self-echo, and 100x idempotency.
 * 3. Permission clamping without overwriting Web `sessions.permission_mode`.
 * 4. `/stop` controlled abort (with `expectedRunId`) and pure-queue cancellation.
 * 5. Approval notice, `bot_profile_propose` notice, empty-reply `terminal_notice`, and 429 retry recovery.
 * 6. Crash recovery (`engine_launched=1` -> `needs_reconciliation` without auto-rerun) & orphan session rollback.
 * 7. Bot deactivation & session archive invalidation lifecycle hooks.
 * 8. Credential masking in approval summaries.
 */

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import { encode } from 'silk-wasm';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import { closeConnection, getConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { localAsr } from '@/modules/voice/index.js';
import { chatRunRegistry, setBotSessionTurnHook } from '@/modules/websocket/index.js';
import type { AnyRecord, ImInboundEvent, LLMProvider } from '@/shared/types.js';

import type {
  ImOutboundSendInput,
  ImOutboundSendResult } from '../im-connection-manager.service.js';
import { maskCredentialLikeText } from '../im-dispatcher.service.js';
import { createImChannelsModule } from '../index.js';
import { loadWeixinPackage } from '../im-weixin-transport.service.js';

async function serveTools(router: express.Router) {
  const app = express();
  app.use('/mcp/im',express.json(),router);
  const server = app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp/im';
  return {
    close() { server.close(); },
    async connect(opts:AnyRecord) {
      const descriptor = opts.sessionMcpServers.find((entry:AnyRecord)=>entry.name === 'cloudcli-im');
      const client = new Client({name:'im-test',version:'1.0.0'});
      await client.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:descriptor.headers}}));
      return client;
    },
    async call(options: AnyRecord, name: string, args: AnyRecord = {}) {
      const descriptor = options.sessionMcpServers.find((entry:AnyRecord)=>entry.name === 'cloudcli-im');
      assert.ok(descriptor);
      assert.equal(new URL(descriptor.url).pathname,'/mcp/im');
      const response = await fetch(url,{
        method:'POST',headers:{...descriptor.headers,accept:'application/json, text/event-stream','content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'cloudcli-im-'+name,arguments:args}}),
      });
      if (response.status === 403) return 'denied';
      const body = await response.json() as AnyRecord;
      return body.result?.isError || body.error ? 'error' : 'ok';
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

async function withImTestHarness(
  fn: (ctx: {
    tempDir: string;
    projectPath: string;
    userId: number;
    botId: string;
    connectionId: string;
    postedMessages: ImOutboundSendInput[];
    runtimeCalls: Array<{ command: string; options: AnyRecord; sessionId: string }>;
    setNextPostResult: (fn: (input: ImOutboundSendInput) => ImOutboundSendResult) => void;
    setRuntimeBehavior: (
      handler: (
        provider: LLMProvider,
        command: string,
        options: AnyRecord,
        writer: { send: (msg: unknown) => void },
      ) => Promise<Record<string, unknown>>,
    ) => void;
    setSessionHasBackgroundWork: (flag: boolean) => void;
    sendInbound: (partial: Partial<ImInboundEvent>) => Promise<{ accepted: boolean; reason?: string; inboxId?: string }>;
    imModule: ReturnType<typeof createImChannelsModule>;
    botsRuntime: ReturnType<typeof createBotsRuntime>;
  }) => Promise<void>,
  options: {
    diskInbox?: boolean;
    onTransportStart?: () => Promise<void>;
    loadWeixin?: typeof loadWeixinPackage;
    onBeforePersistConversation?: (sessionId: string) => void;
  } = {},
): Promise<void> {
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-e2e-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  await import('node:fs/promises').then((fsp) => fsp.mkdir(workspaceDir, { recursive: true }));

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  await initializeDatabase();

  const createdUser = userDb.createUser('im-admin', 'hash');
  const userId = Number(createdUser.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'IM Workspace');
  assert.ok(projectRes.project);
  const projectPath = projectRes.project.project_path;

  const bot = botsService.createBot({
    projectPath,
    slug: 'slack-bot',
    name: '阿菲 IM Bot',
    defaultProvider: 'zcode',
    permissionMode: 'bypassPermissions',
    allowUnattendedElevation: true,
  });

  const postedMessages: ImOutboundSendInput[] = [];
  const runtimeCalls: Array<{ command: string; options: AnyRecord; sessionId: string }> = [];
  let customPostHandler: ((input: ImOutboundSendInput) => ImOutboundSendResult) | null = null;
  let hasBackgroundWorkFlag = false;
  let customRuntimeHandler: ((
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: { send: (msg: unknown) => void },
  ) => Promise<Record<string, unknown>>) | null = null;
  let activeAbortRelease: (() => void) | null = null;

  const fakeRuntime = {
    hasRuntime: () => true,
    run: async (
      provider: LLMProvider,
      command: string,
      opts: AnyRecord,
      writer: { send: (msg: unknown) => void },
    ) => {
      runtimeCalls.push({ command, options: opts, sessionId: String(opts.sessionId ?? '') });
      if (customRuntimeHandler) {
        return customRuntimeHandler(provider, command, opts, writer);
      }
      writer.send({
        kind: 'text',
        role: 'assistant',
        provider,
        id: 'row-reply-1',
        content: `Echo: ${command.slice(-40)}`,
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    },
    abort: async () => {
      activeAbortRelease?.();
      activeAbortRelease = null;
      return true;
    },
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
    hasBackgroundWork: () => hasBackgroundWorkFlag,
    hasSessionWork: () => hasBackgroundWorkFlag,
    isBackgroundWorkPending: () => hasBackgroundWorkFlag,
    resolveToolApproval: () => undefined,
    getPendingApprovalsForSession: () => [],
  } as never;

  const botsRuntime = createBotsRuntime({
    isSessionBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId),
    abortSessionRun: async () => true,
    titleGenerator: null,
  });
  setBotSessionTurnHook((input) => botsRuntime.prepareSessionTurn(input));

  const imModule = createImChannelsModule({
    botsRuntime,
    runtime: fakeRuntime,
    installMode: 'npm',
    plainMessageDebounceMs: 0,
    imDatabasePath: options.diskInbox ? path.join(tempDir,'im.db') : undefined,
    loadWeixin: options.loadWeixin,
    onBeforePersistConversation: options.onBeforePersistConversation,
    transportFactory: () => ({
      media:{file:'file'},
      async start() { await options.onTransportStart?.(); },
      async stop() {},
      async postMessage(input) {
        if (customPostHandler) {
          const res = customPostHandler(input);
          if (res.ok) postedMessages.push(input);
          return res;
        }
        postedMessages.push(input);
        return { ok: true, messageTs: `ts-${postedMessages.length}` };
      },
      async editMessage(input) {
        postedMessages.push({ channelId: input.channelId, threadTs: input.threadTs, markdown: input.markdown });
        return { ok: true, messageTs: input.messageTs };
      },
    }),
    commandRouterDeps: {
      listProviderSkills: async () => [
        { name: 'commit', command: '/commit', description: 'Commit staged changes' },
      ],
    },
  });

  try {
    const autoConnect = test.mock.method(imModule.connectionManager, 'startAllEnabled', async () => {});
    const startRes = await imModule.startup();
    autoConnect.mock.restore();
    assert.equal(autoConnect.mock.callCount(), 0, 'local startup must not wait for network');
    assert.equal(startRes.ok, true);

    const creds = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-test-token-1234',
      appToken: 'xapp-test-token-5678',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Test Slack DM',
      externalInstallationId: 'T001:A001',
      workspaceId: 'T001',
      botId: bot.botId,
      credentialRef: creds.credentialRef,
      credentialMask: creds.credentialMask,
      remotePermissionMode: 'acceptEdits',
      approvalTimeoutMs: 600_000,
      maxQueueDepth: 5,
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T001',
      externalUserId: 'U001',
      principalUserId: userId,
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    await fn({
      tempDir,
      projectPath,
      userId,
      botId: bot.botId,
      connectionId: conn.connection_id,
      postedMessages,
      runtimeCalls,
      setNextPostResult: (handler) => {
        customPostHandler = handler;
      },
      setRuntimeBehavior: (handler) => {
        customRuntimeHandler = handler;
      },
      setSessionHasBackgroundWork: (flag) => {
        hasBackgroundWorkFlag = flag;
      },
      sendInbound: (partial) => imModule.conversationRouter.handleInboundEvent({
        connectionId: conn.connection_id,
        platform: 'slack',
        workspaceId: 'T001',
        channelId: 'D001',
        messageTs: `1700000.${Math.random().toString().slice(2, 8)}`,
        replyThreadTs: null,
        eventId: `Ev-${Math.random().toString(36).slice(2, 10)}`,
        externalUserId: 'U001',
        text: 'hello bot',
        isDM: true,
        isSelf: false,
        isSystemChange: false,
        ...partial,
      }),
      imModule,
      botsRuntime,
    });
  } finally {
    setBotSessionTurnHook(null);
    await imModule.shutdown();
    botsRuntime.shutdown();
    chatRunRegistry.clearAll();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
    await rm(tempDir, { recursive: true, force: true });
  }
}

test('DM end-to-end reuses same session, preserves DM thread reply_thread_ts, clamps permission without polluting Web mode, and rebinds on " /new"', async () => {
  await withImTestHarness(async ({
    sendInbound,
    postedMessages,
    runtimeCalls,
    imModule,
    connectionId,
  }) => {
    // 1) First top-level DM message (Bot=bypassPermissions, connection=acceptEdits -> clamped to acceptEdits)
    const first = await sendInbound({ text: '帮我看下项目结构', eventId: 'Ev-first' });
    assert.equal(first.accepted, true);
    await waitUntil(() => postedMessages.length >= 1);
    assert.equal(postedMessages[0].threadTs, null);
    assert.equal(runtimeCalls.length, 1);
    const firstSessionId = runtimeCalls[0].sessionId;
    assert.equal(runtimeCalls[0].options.permissionMode, 'acceptEdits');
    assert.equal(runtimeCalls[0].options.strictPermissionMode, true);
    assert.equal(sessionsDb.getSessionById(firstSessionId)?.permission_mode, 'acceptEdits');

    // 2) Simulate Web user switching the same session to default; IM follow-up stays capped at acceptEdits & does not overwrite DB
    sessionsDb.setSessionPermissionMode(firstSessionId, 'default');
    const second = await sendInbound({
      text: '继续分析',
      replyThreadTs: '1700000.111',
      eventId: 'Ev-second',
    });
    assert.equal(second.accepted, true);
    await waitUntil(() => postedMessages.length >= 2);
    assert.equal(runtimeCalls[1].sessionId, firstSessionId);
    assert.equal(runtimeCalls[1].options.permissionMode, 'acceptEdits');
    assert.equal(postedMessages[1].threadTs, '1700000.111');
    assert.equal(sessionsDb.getSessionById(firstSessionId)?.permission_mode, 'default');

    // 3) /status shows effective clamped permission mode and notes the Bot config ceiling
    const statusCmd = await sendInbound({ text: '/status', eventId: 'Ev-status' });
    assert.equal(statusCmd.accepted, true);
    assert.equal(statusCmd.reason, 'control_status');
    await waitUntil(() => postedMessages.length >= 3);
    assert.match(postedMessages[2].markdown, /权限模式：`acceptEdits`/);
    assert.match(postedMessages[2].markdown, /bypassPermissions/);

    // 4) Explicitly setting remotePermissionMode='default' clamps turns to 'default'
    imModule.db.updateConnection(connectionId, { remotePermissionMode: 'default', bumpConfigVersion: true });
    const third = await sendInbound({ text: '低权限测试', eventId: 'Ev-third-default' });
    assert.equal(third.accepted, true);
    await waitUntil(() => runtimeCalls.length >= 3);
    assert.equal(runtimeCalls[2].options.permissionMode, 'default');

    // 5) /status reflects explicit default ceiling
    const statusDefault = await sendInbound({ text: '/status', eventId: 'Ev-status-default' });
    assert.equal(statusDefault.accepted, true);
    await waitUntil(() => postedMessages.some((m) => m.markdown.includes('权限模式：`default`')));

    // 6) Slack leading-space slash command ` /new` rebinds DM to a brand-new verified Bot session with the connection ceiling
    const newCmd = await sendInbound({ text: '  /new', eventId: 'Ev-new' });
    assert.equal(newCmd.accepted, true);
    assert.equal(newCmd.reason, 'control_new');
    const convs = imModule.db.listConversationsByConnectionId(connectionId);
    assert.equal(convs.length, 1);
    assert.notEqual(convs[0].session_id, firstSessionId);
    assert.equal(sessionsDb.getSessionById(convs[0].session_id)?.permission_mode, 'default');
  });
});

test('IM inheritance follows Bot changes on the same session without changing its Web permission', async () => {
  await withImTestHarness(async ({ imModule, connectionId, botId, sendInbound, runtimeCalls, postedMessages }) => {
    imModule.db.updateConnection(connectionId, { remotePermissionMode: 'bot_default', bumpConfigVersion: true });
    await sendInbound({ text: 'first', eventId: 'Ev-inherit' });
    await waitUntil(() => postedMessages.length >= 1);
    const sessionId = runtimeCalls[0].sessionId;
    assert.equal(runtimeCalls[0].options.permissionMode, 'bypassPermissions');
    assert.equal(sessionsDb.getSessionById(sessionId)?.permission_mode, 'bypassPermissions');
    sessionsDb.setSessionPermissionMode(sessionId, 'default');
    botsService.updateBot(botId, { permissionMode: 'plan' });
    await sendInbound({ text: 'second', eventId: 'Ev-lower' });
    await waitUntil(() => postedMessages.length >= 2);
    assert.equal(runtimeCalls[1].sessionId, sessionId);
    assert.equal(runtimeCalls[1].options.permissionMode, 'plan');
    assert.equal(sessionsDb.getSessionById(sessionId)?.permission_mode, 'default');
  });
});

test('a Bot downgrade after IM preparation revokes the pending engine launch', async () => {
  await withImTestHarness(async ({ imModule, connectionId, botId, sendInbound, runtimeCalls, botsRuntime }) => {
    imModule.db.updateConnection(connectionId, { remotePermissionMode: 'bot_default', bumpConfigVersion: true });
    setBotSessionTurnHook(async (input) => {
      const prepared = await botsRuntime.prepareSessionTurn(input);
      assert.ok(prepared.allowed && prepared.permissionMode === 'bypassPermissions');
      botsService.updateBot(botId, { permissionMode: 'plan' });
      return prepared;
    });
    const event = await sendInbound({ text: 'pending', eventId: 'Ev-pending' });
    await waitUntil(() => ['cancelled', 'completed'].includes(imModule.db.getInboxById(event.inboxId!)?.status ?? ''));
    assert.equal(runtimeCalls.length, 0);
    assert.equal(imModule.db.getInboxById(event.inboxId!)?.status, 'cancelled');
  });
});

test('default-deny auth rejects unbound users, inactive admins, self-echo, group messages, and deduplicates 100x event replays', async () => {
  await withImTestHarness(async ({ sendInbound, runtimeCalls, userId, postedMessages }) => {
    assert.equal((await sendInbound({ externalUserId: 'U_STRANGER' })).accepted, false);
    assert.equal((await sendInbound({ isSelf: true })).accepted, false);
    assert.equal((await sendInbound({ isSystemChange: true })).accepted, false);
    assert.equal((await sendInbound({ isDM: false })).accepted, false);

    // 100x identical event replay -> only 1 execution
    const results = await Promise.all(
      Array.from({ length: 100 }, () => sendInbound({ eventId: 'Ev-replay-100', text: '去重测试' })),
    );
    assert.equal(results.filter((r) => r.accepted).length, 1);
    await waitUntil(() => postedMessages.length >= 1);
    assert.equal(runtimeCalls.length, 1);

    // Deactivate CloudCLI user -> rejected fail-closed
    getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    const inactive = await sendInbound({ eventId: 'Ev-inactive', text: '不应该执行' });
    assert.equal(inactive.accepted, false);
    assert.equal(inactive.reason, 'principal_user_inactive');
  });
});

test('approval notice, bot_profile_propose notice, empty-reply terminal_notice, and 429 retry recovery work reliably', async () => {
  await withImTestHarness(async ({
    sendInbound,
    postedMessages,
    setRuntimeBehavior,
    setNextPostResult,
    imModule,
  }) => {
    let failFirst429 = true;
    setNextPostResult(() => {
      if (failFirst429) {
        failFirst429 = false;
        return { ok: false, rateLimited: true, retryAfterMs: 10, error: 'rate_limited' };
      }
      return { ok: true, messageTs: `ts-ok-${postedMessages.length + 1}` };
    });

    setRuntimeBehavior(async (provider, _cmd, _opts, writer) => {
      writer.send({
        kind: 'permission_request',
        provider,
        requestId: 'req-42',
        toolName: 'Bash',
        input: { command: 'git status --short' },
        timestamp: new Date().toISOString(),
      });
      writer.send({
        kind: 'tool_use',
        provider,
        toolId: 'tool-prop-1',
        toolName: 'bot_profile_propose',
        timestamp: new Date().toISOString(),
      });
      // Emit no visible assistant text -> triggers terminal_notice
      return { terminalStatus: 'completed' };
    });

    const accepted = await sendInbound({ text: '触发审批和提案', eventId: 'Ev-notices' });
    assert.equal(accepted.accepted, true);

    await waitUntil(() => {
      void imModule.dispatcher.processOutboxOnce();
      return postedMessages.length >= 3;
    });
    const combined = postedMessages.map((m) => m.markdown).join('\n');
    assert.match(combined, /需要权限审批.*`Bash`.*`git status --short`/);
    assert.match(combined, /人设提案卡片/);
    assert.match(combined, /已完成本轮处理/);
  });
});

test('an approval notice masks credential-shaped values before the command summary leaves for IM', async () => {
  await withImTestHarness(async ({ sendInbound, postedMessages, setRuntimeBehavior, imModule }) => {
    setRuntimeBehavior(async (provider, _cmd, _opts, writer) => {
      writer.send({
        kind: 'permission_request',
        provider,
        requestId: 'req-masked',
        toolName: 'Bash',
        input: {
          command: 'deploy --token=hunter2 --api-key="sk-abcdefghijklmnopqrstuvwxyz" https://user:hunter2@example.invalid',
        },
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    });

    const accepted = await sendInbound({ text: '触发带凭据的审批', eventId: 'Ev-masked-approval' });
    assert.equal(accepted.accepted, true);

    await waitUntil(() => {
      void imModule.dispatcher.processOutboxOnce();
      return postedMessages.some((m) => m.markdown.includes('需要权限审批'));
    });
    const notice = postedMessages.find((m) => m.markdown.includes('需要权限审批'))!.markdown;
    assert.match(
      notice,
      /`Bash`（`deploy --token=\*\*\* --api-key="\*\*\*" https:\/\/user:\*\*\*@example\.invalid`）/,
    );
    assert.doesNotMatch(notice, /hunter2|sk-abcdefghijklmnopqrstuvwxyz/);
  });
});

test('an automatic compaction around a reply stays out of the delivered IM message', async () => {
  await withImTestHarness(async ({ sendInbound, postedMessages, setRuntimeBehavior, imModule }) => {
    setRuntimeBehavior(async (provider, _cmd, _opts, writer) => {
      const row = (id: string, content: string, fields = {}) => writer.send({
        id, kind: 'text', role: 'assistant', provider, content, timestamp: new Date().toISOString(), ...fields,
      });
      row('compact-1', 'Compacting conversation…', { compact: { phase: 'running' } });
      row('reply-1', 'Tests passed');
      row('compact-2', 'Compacted · auto · 180k tokens', { compact: { phase: 'done', trigger: 'auto' } });
      return { terminalStatus: 'completed' };
    });

    const accepted = await sendInbound({ text: '跑一下测试', eventId: 'Ev-auto-compact' });
    assert.equal(accepted.accepted, true);
    await waitUntil(() => {
      void imModule.dispatcher.processOutboxOnce();
      return postedMessages.some((message) => message.markdown.includes('Tests passed'));
    });
    assert.doesNotMatch(postedMessages.map((message) => message.markdown).join('\n'), /Compact/);
  });
});

test('restart crash recovery marks engine_launched=1 as needs_reconciliation without auto-rerunning and rolls back orphan sessions on map failure', async () => {
  await withImTestHarness(
    async ({ imModule, connectionId, botId, userId, postedMessages }) => {
      // Simulate mid-run crash row (`engine_launched = 1`)
      const { row } = imModule.db.insertInboxIdempotent({
        connectionId,
        idempotencyKey: 'slack:T001:Ev-crash',
        workspaceId: 'T001',
        channelId: 'D001',
        replyThreadTs: null,
        externalUserId: 'U001',
        principalUserId: userId,
        canonicalThreadKey: 'dm:T001:D001:U001',
        botId,
        promptText: 'dangerous deploy command',
        configVersionAtAccept: 1,
        expiresAt: Date.now() + 600_000,
      });
      imModule.db.claimNextQueuedInboxForBot(botId);
      imModule.db.markInboxEngineLaunched(row.inbox_id);

      const summary = imModule.dispatcher.recoverAfterRestart();
      assert.equal(summary.needsReconciliationCount, 1);
      assert.equal(imModule.db.getInboxById(row.inbox_id)?.status, 'needs_reconciliation');

      await waitUntil(() => postedMessages.length >= 1);
      assert.match(postedMessages[0].markdown, /重启/);
    },
  );

  // Orphan session rollback when persisting im_conversations throws
  let createdSessionId: string | null = null;
  await withImTestHarness(
    async ({ sendInbound, postedMessages }) => {
      await sendInbound({ text: 'trigger map failure', eventId: 'Ev-map-fail' });
      await waitUntil(() => postedMessages.length >= 1);
      assert.ok(createdSessionId);
      assert.equal(sessionsDb.getSessionById(createdSessionId!), null);
    },
    {
      onBeforePersistConversation: (sid) => {
        createdSessionId = sid;
        throw new Error('simulated UNIQUE conflict');
      },
    },
  );
});

test('Bot deactivation disables connections, cancels unlaunched inbox, and invalidates conversations', async () => {
  await withImTestHarness(async ({ imModule, botId, connectionId, setSessionHasBackgroundWork, sendInbound }) => {
    setSessionHasBackgroundWork(true);
    const queued = await sendInbound({ text: 'queued while busy', eventId: 'Ev-deact' });
    assert.equal(queued.accepted, true);

    await imModule.onBotDeactivated(botId, 'archived');
    const conn = imModule.db.getConnectionById(connectionId);
    assert.equal(conn?.enabled, 0);
    assert.equal(conn?.status, 'disabled');
    assert.equal(imModule.db.getInboxById(queued.inboxId!)?.status, 'cancelled');
  });
});

test('maskCredentialLikeText hides common credential spellings and leaves ordinary commands alone', () => {
  const mask = maskCredentialLikeText;
  // Ordinary commands, including keys and words that merely look similar, stay readable.
  assert.equal(mask('git status --short'), 'git status --short');
  assert.equal(
    mask('npm run build -- --author=azrael --tokenizer=bert --key-mode=strict http://localhost:3030/api'),
    'npm run build -- --author=azrael --tokenizer=bert --key-mode=strict http://localhost:3030/api',
  );
  assert.equal(mask('git commit -m "feat: add token refresh"'), 'git commit -m "feat: add token refresh"');
  assert.equal(mask('docker run --rm -u 1000:1000 -p 8080:80 alpine'), 'docker run --rm -u 1000:1000 -p 8080:80 alpine');
  assert.equal(
    mask('ssh -p 22 deploy@example.invalid && mkdir -p src/app'),
    'ssh -p 22 deploy@example.invalid && mkdir -p src/app',
  );
  // A keyword in the middle of an option name does not make its value a credential.
  assert.equal(
    mask('ssh -o StrictHostKeyChecking=no -o PasswordAuthentication=no -p 2222 deploy@example.invalid'),
    'ssh -o StrictHostKeyChecking=no -o PasswordAuthentication=no -p 2222 deploy@example.invalid',
  );
  // A variable in quotes is not a quoted JSON key, even when it is named like one.
  assert.equal(
    mask('docker run --rm -v "$PWD":/work -w /work golang:1.22 go build ./...'),
    'docker run --rm -v "$PWD":/work -w /work golang:1.22 go build ./...',
  );
  assert.equal(mask('gh auth login --with-token < token.txt'), 'gh auth login --with-token < token.txt');
  assert.equal(
    mask('ddb put-item --table t --primary-key=id --sort-key=ts'),
    'ddb put-item --table t --primary-key=id --sort-key=ts',
  );
  // key=value / key: value, any casing, quoted or bare, including a JSON-shaped input.
  assert.equal(
    mask('GITHUB_TOKEN=ghp_x deploy --api-key="a b" awsSecretAccessKey:wJalrXUtnFEMI PGPASSWORD=hunter2'),
    'GITHUB_TOKEN=*** deploy --api-key="***" awsSecretAccessKey:*** PGPASSWORD=***',
  );
  // A key id or key name is not the credential itself, so it stays readable.
  assert.equal(
    mask('AWS_ACCESS_KEY_ID=ASIAEXAMPLE aws kms decrypt --key-id alias/prod --query Plaintext'),
    'AWS_ACCESS_KEY_ID=ASIAEXAMPLE aws kms decrypt --key-id alias/prod --query Plaintext',
  );
  assert.equal(mask('{"password": "hunter2", "path": "a.md"}'), '{"password": "***", "path": "a.md"}');
  assert.equal(mask('terraform plan --upload-key=KEY'), 'terraform plan --upload-key=***');
  assert.equal(mask('AZURE_STORAGE_KEY=abc123'), 'AZURE_STORAGE_KEY=***');
  // A space-separated flag value, but never the next flag or a redirection.
  assert.equal(
    mask('curl --password hunter2 https://example.invalid && docker login --password-stdin -i my-image'),
    'curl --password *** https://example.invalid && docker login --password-stdin -i my-image',
  );
  // Header values with an auth scheme in any casing, and a bare scheme token.
  assert.equal(
    mask('curl -H "Authorization: Bearer abc.def.ghi" https://example.invalid && echo Basic dXNlcjpwYXNz'),
    'curl -H "Authorization: ***" https://example.invalid && echo Basic ***',
  );
  assert.equal(
    mask('curl -H "authorization: bearer abc.def.ghi" https://example.invalid'),
    'curl -H "authorization: ***" https://example.invalid',
  );
  // URL passwords and `-u` / `--user user:password`; a numeric uid:gid is not a password.
  assert.equal(
    mask('git clone https://user:hunter2@github.com/x.git; curl -u admin:hunter2 https://example.invalid'),
    'git clone https://user:***@github.com/x.git; curl -u admin:*** https://example.invalid',
  );
  assert.equal(mask('curl --user=admin:hunter2 https://example.invalid'), 'curl --user=admin:*** https://example.invalid');
  // A bare `-p` is a password only for the few tools where it always is one.
  assert.equal(
    mask('docker login -u user -p hunter2 registry.example.invalid'),
    'docker login -u user -p *** registry.example.invalid',
  );
  assert.equal(
    mask('MYSQL_PWD=hunter2 mysql -u admin -phunter2 -h db.internal | mysqldump -pSecret db > dump.sql'),
    'MYSQL_PWD=*** mysql -u admin -p*** -h db.internal | mysqldump -p*** db > dump.sql',
  );
  assert.equal(
    mask('sshpass -p hunter2 scp a.txt deploy@example.invalid:/tmp/'),
    'sshpass -p *** scp a.txt deploy@example.invalid:/tmp/',
  );
  assert.equal(
    mask('redis-cli -a hunter2 --no-auth-warning info'),
    'redis-cli -a *** --no-auth-warning info',
  );
  // A nested pair must not be swallowed by the outer one.
  assert.equal(mask('kubectl create secret generic db --from-literal=password=abc'), 'kubectl create secret generic db --from-literal=password=***');
  // Well-known token shapes are masked even without a recognisable key.
  assert.equal(mask('echo sk-abcdefghijklmnopqrstuvwxyz0123'), 'echo ***');
  // A value cut by the length limit is still masked, because masking runs first.
  const longSecret = `TOKEN=${'x'.repeat(400)}`;
  assert.equal(mask(longSecret), 'TOKEN=***');
});

test('Slack control retries retain both identities and are cancelled on unbind', async (t) => {
  await withImTestHarness(async ({ imModule, userId, connectionId, sendInbound, setNextPostResult }) => {
    const enqueue = t.mock.method(imModule.db, 'enqueueOutboxIdempotent');
    setNextPostResult(() => ({ ok: false, rateLimited: true, retryAfterMs: 60000, error: 'rate limited' }));
    for (const text of ['!help', '!skills', '!status']) {
      await sendInbound({ text });
    }
    assert.equal(enqueue.mock.calls.length, 3);
    const binding = imModule.db.findActiveBinding(connectionId, 'T001', 'U001')!;
    imModule.db.deleteBinding(connectionId, binding.binding_id);
    for (const call of enqueue.mock.calls) {
      const [input] = call.arguments;
      assert.equal(input.externalUserId, 'U001');
      assert.equal(input.principalUserId, userId);
      assert.equal(imModule.db.listOutboxByInboxId(input.inboxId)[0]?.status, 'cancelled');
    }
  });
});

test('Slack status includes the engine and model, and unowned legacy control replies never send', async () => {
  await withImTestHarness(async ({ imModule, connectionId, postedMessages, sendInbound }) => {
    await sendInbound({ text: '!status' });
    assert.match(postedMessages[0]!.markdown, /引擎.*zcode/);
    assert.match(postedMessages[0]!.markdown, /模型/);
    const inboxId = 'ctrl_legacy';
    imModule.db.enqueueOutboxIdempotent({
      connectionId, inboxId, segmentKey: 'control_reply', channelId: 'D001', threadTs: null,
      contentMarkdown: 'legacy',
    });
    await imModule.dispatcher.processOutboxOnce();
    assert.equal(imModule.db.listOutboxByInboxId(inboxId)[0]?.status, 'cancelled');
    assert.equal(postedMessages.length, 1);
  });
});

test('unbinding during a failed Slack send prevents a new pending retry', async (t) => {
  await withImTestHarness(async ({ imModule, connectionId, sendInbound, setNextPostResult }) => {
    const enqueue = t.mock.method(imModule.db, 'enqueueOutboxIdempotent');
    const binding = imModule.db.findActiveBinding(connectionId, 'T001', 'U001')!;
    setNextPostResult(() => {
      imModule.db.deleteBinding(connectionId, binding.binding_id);
      return { ok: false, rateLimited: true, error: 'rate limited' };
    });
    await sendInbound({ text: '!status' });
    assert.equal(enqueue.mock.callCount(), 0);
    assert.equal(imModule.db.findActiveBinding(connectionId, 'T001', 'U001'), null);
  });
});

test('a throttled control reply is claimable only when the initial Retry-After expires', async (t) => {
  await withImTestHarness(async ({ imModule, sendInbound, setNextPostResult }) => {
    const enqueue = t.mock.method(imModule.db, 'enqueueOutboxIdempotent');
    setNextPostResult(() => ({ ok: false, rateLimited: true, retryAfterMs: 60_000, error: 'rate limited' }));
    const start = Date.now();
    await sendInbound({ text: '!status' });
    const [input] = enqueue.mock.calls[0]!.arguments;
    const [row] = imModule.db.listOutboxByInboxId(input.inboxId);
    assert.ok(row && row.next_retry_at >= start + 60_000);
    assert.equal(imModule.db.claimDueOutbox(1, row.next_retry_at - 1).length, 0);
    assert.equal(imModule.db.claimDueOutbox(1, row.next_retry_at)[0]?.outbox_id, row.outbox_id);
  });
});

test('Weixin startup failure is isolated from Slack; ambiguous sends stay blocked across restart', async (t) => {
  await withImTestHarness(async ({imModule:m,userId,botId,connectionId}) => {
    const saved = m.credentials.saveWeixinCredentials({accountId:'acct',ownerId:'owner',token:'test-secret',baseUrl:'https://ilinkai.weixin.qq.com'});
    const conn = m.db.createVerifiedOwnerConnection({platform:'weixin',botId,displayName:'wx',workspaceId:'acct',externalUserId:'owner',principalUserId:userId,...saved});
    assert.equal(conn.remote_permission_mode, 'bot_default');
    assert.equal(m.db.listBindingsByConnectionId(conn.connection_id).length,1);
    const warn = t.mock.method(console, 'warn');
    await m.connectionManager.startConnection(conn.connection_id);
    assert.equal(m.db.getConnectionById(conn.connection_id)?.status,'error');
    assert.doesNotMatch(m.db.getConnectionById(conn.connection_id)?.last_error ?? '',/test-secret/);
    // The stored status stays generic, so the original failure must reach the log instead of vanishing.
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments).find((args) => args[0] === '[ImConnectionManager] Failed to start connection:'),
      ['[ImConnectionManager] Failed to start connection:', { connectionId: conn.connection_id, error: '微信连接启动失败。', cause: 'test-secret' }],
    );
    assert.ok(m.connectionManager.getActiveTransport(connectionId));
    const enqueue = (i:number) => m.db.enqueueOutboxIdempotent({inboxId:'wx-fixture',connectionId:conn.connection_id,
      segmentKey:'final:'+i,channelId:'fixture',threadTs:null,contentMarkdown:'chunk'}).row;
    const first = enqueue(0);
    enqueue(1);
    assert.equal(m.db.claimDueOutbox(10).length,1);
    m.db.recoverAfterRestart();
    assert.deepEqual(m.db.listOutboxByInboxId('wx-fixture').map(r=>r.status),['uncertain','pending']);
    assert.equal(m.db.claimDueOutbox(10).length,0);
    assert.equal(m.db.acknowledgeFailedOutbox(conn.connection_id,first.outbox_id),true);
    assert.deepEqual(m.db.listOutboxByInboxId('wx-fixture').map(r=>r.status),['cancelled','cancelled']);
  },{loadWeixin:async()=>{throw new Error('test-secret');}});
});

// Exercise the pinned production npm package with synthetic iLink responses and a local HTTP server.
test('published adapter → durable inbox → Bot turn → final owner DM (offline)', async (t) => {
  const pkg = await loadWeixinPackage();
  let poll: (() => Promise<void>) | undefined;
  const sent: Array<{to_user_id:string;item_list:{text_item:{text:string}}[]}> = [];
  const typingStatuses: number[] = [];
  let loseReplyAfterSending = false;
  let now = Date.now();
  const peers = [['stranger','unauthorized'],['owner','/new'],['owner','hello from Weixin'],['owner','second line']];
  const fetchFn:typeof fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/getupdates')) return Response.json({get_updates_buf:'next',msgs:peers.map(([peer,text],i)=>({
      message_type:1,from_user_id:peer,to_user_id:'acct',message_id:i+1,context_token:'fixture-context',
      item_list: text === '微信语音测试'
        ? [{type:3,voice_item:{text,encode_type:6}}]
        : [{type:1,text_item:{text}}],
    }))});
    if (pathname.endsWith('/getconfig')) {
      return Response.json({ ret: 0, typing_ticket: 'fixture-typing-ticket' });
    }
    if (pathname.endsWith('/sendtyping')) {
      const payload = JSON.parse(String(init?.body)) as { status?: number };
      if (typeof payload.status === 'number') typingStatuses.push(payload.status);
      return Response.json({ ret: 0 });
    }
    if(pathname.endsWith('/sendmessage')) {
      sent.push(JSON.parse(String(init?.body)).msg);
      if (loseReplyAfterSending) throw new TypeError('synthetic lost response');
      return Response.json({ret:0});
    }
    throw new Error('Unexpected network method in fixture');
  };
  await withImTestHarness(async ({imModule:m,userId,botId,runtimeCalls}) => {
    // Exercise exactly the routes used by the Bot settings panel. Only the upstream protocol and engine are fixtures.
    const app = express();
    app.use(express.json(), (req, _res, next) => { Object.assign(req,{user:{id:userId}}); next(); });
    app.use('/api/im-channels',m.router);
    const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
      const listener = app.listen(0,'127.0.0.1',()=>resolve(listener));
    });
    const local = 'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/im-channels/bots/'+botId+'/weixin/login';
    const originalFetch = globalThis.fetch;
    let resolveScan!: () => void;
    const scanned = new Promise<void>(r=>{resolveScan=r;});
    globalThis.fetch = async (input,init) => {
      const u = new URL(String(input));
      assert.equal(u.origin,'https://ilinkai.weixin.qq.com');
      if (u.pathname.endsWith('/get_bot_qrcode')) return Response.json({qrcode:'fixture-qr',qrcode_img_content:'fixture-image'});
      assert.match(u.pathname,/get_qrcode_status$/);
      if (!u.searchParams.has('verify_code')) {await scanned; return Response.json({status:'need_verifycode'});}
      assert.equal(u.searchParams.get('verify_code'),'1234');
      return Response.json({status:'confirmed',bot_token:'fixture-token',ilink_bot_id:'acct',ilink_user_id:'owner'});
    };
    let connId: string;
    const request = async (suffix:string, method:string, body?:unknown) => {
      const response = await originalFetch(local+suffix,{method,headers:{'Content-Type':'application/json'},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
      assert.equal(response.ok,true,'unexpected route result '+response.status);
      assert.match(response.headers.get('cache-control')??'',/no-store/);
      const data = await response.text();
      assert.doesNotMatch(data,/fixture-token/);
      return JSON.parse(data);
    };
    try {
      const {id}=await request('','POST',{});
      const untilPhase=async(phase:string) => {
        for(let i=0;i<100;i++){
          const current=await request('/'+id,'GET');
          if(current.phase===phase) return current;
          if(current.phase==='failed') assert.fail('synthetic Weixin login failed');
          await new Promise(r=>setTimeout(r,10));
        }
        assert.fail('timeout waiting for '+phase);
      };
      assert.equal((await untilPhase('qr')).qr,'fixture-image');
      resolveScan(); await untilPhase('pin'); await request('/'+id+'/pin','POST',{pin:'1234'});
      await untilPhase('verified'); connId=(await request('/'+id+'/commit','POST',{})).connectionId;
    } finally {resolveScan(); globalThis.fetch=originalFetch; await new Promise<void>(r=>server.close(()=>r()));}
    const conn = m.db.getConnectionById(connId);
    assert.ok(conn);
    assert.equal(m.credentials.resolveWeixinCredentials(conn.credential_ref).ownerId,'owner');
    await m.connectionManager.startConnection(conn.connection_id);
    assert.ok(poll);
    // Capacity failure is not a receipt; the adapter must replay this batch.
    const full = t.mock.method(m.db,'countPendingInboxForBot',()=>Number.MAX_SAFE_INTEGER);
    await poll();
    assert.ok(full.mock.callCount() > 0);
    assert.equal(m.db.listRecentInboxByConnection(conn.connection_id).length,0);
    // `/new` is a control command: it executes even while ordinary prompts hit the queue cap.
    // Weixin has no direct-send path for control replies (sendId is mandatory), so the
    // feedback lands asynchronously through the durable outbox.
    await waitUntil(()=>sent.length===1);
    assert.match(sent[0].item_list[0].text_item.text,/开启新会话/);
    full.mock.restore();
    await poll();
    await poll();
    await waitUntil(()=>sent.length===2);
    assert.equal(runtimeCalls.length,1);
    assert.ok(typingStatuses.includes(1), 'Weixin turn should emit typing start (status=1)');
    assert.ok(typingStatuses.includes(2), 'Weixin turn should emit typing cancel (status=2)');
    assert.equal(m.db.listRecentInboxByConnection(conn.connection_id).length,1);
    assert.equal(sent[0].to_user_id,'owner');
    assert.match(sent[0].item_list[0].text_item.text,/开启新会话/);
    assert.equal(sent[1].to_user_id,'owner');
    assert.match(sent[1].item_list[0].text_item.text,/hello from Weixin[\s\S]*second line/);
    const inbox = m.db.listRecentInboxByConnection(conn.connection_id)[0];
    assert.ok(m.db.listOutboxByInboxId(inbox.inbox_id).every(r=>r.status==='sent'));
    const info = t.mock.method(console, 'info', () => {});
    const open = t.mock.method(localAsr, 'open', async () => {});
    peers.push(['owner','微信语音测试']);
    await poll();
    await poll();
    await waitUntil(()=>sent.length===3);
    assert.match(sent[2].item_list[0].text_item.text,/微信语音测试/);
    assert.equal(open.mock.callCount(), 0);
    t.mock.method(localAsr, 'push', async () => {});
    t.mock.method(localAsr, 'finish', async () => '本机识别结果');
    peers.push(['owner','audio fixture']);
    await poll();
    await waitUntil(()=>sent.length===4);
    assert.match(sent[3].item_list[0].text_item.text,/本机识别结果/);
    const logs = info.mock.calls.map(call => call.arguments)
      .filter(args => args[0] === '[ImWeixinTransport] Inbound text');
    assert.equal(logs.length, 2);
    for (const [index, source] of ['weixin_text', 'local_asr'].entries()) {
      const at = logs[index][1].at;
      assert.equal(new Date(at).toISOString(), at);
      assert.deepEqual(logs[index], ['[ImWeixinTransport] Inbound text', { source, at }]);
    }
    loseReplyAfterSending = true;
    peers.push(['owner','ack-loss scenario']);
    await poll();
    await waitUntil(()=>m.db.listIssuesByConnectionId(conn.connection_id).failedOutbox.some(r=>r.status==='uncertain'));
    await m.dispatcher.processOutboxOnce();
    await poll();
    assert.equal(runtimeCalls.length,4);
    assert.equal(sent.length,5,'the same final reply must not be automatically posted again');
    loseReplyAfterSending = false;
    // Weixin slash commands: `/help` and an unknown command reply through control feedback.
    peers.push(['owner','/help'],['owner','/no-such-command']);
    await poll();
    await poll();
    await waitUntil(()=>sent.length===7);
    assert.match(sent[5].item_list[0].text_item.text,/可用指令/);
    assert.match(sent[6].item_list[0].text_item.text,/未找到指令或 Skill/);
  },{loadWeixin:async()=>({...pkg,
    WeixinBatchInbox: class extends pkg.WeixinBatchInbox {
      constructor(options: ConstructorParameters<typeof pkg.WeixinBatchInbox>[0]) {
        super({...options,clock:()=>now});
      }
      override async ingest(event: Parameters<InstanceType<typeof pkg.WeixinBatchInbox>['ingest']>[0]) {
        if (event.text !== 'audio fixture') return super.ingest(event);
        const silk = await encode(Buffer.alloc(3200),16000);
        return super.ingest({...event,text:'',parts:[{type:'attachment',index:0}],
          attachments:[{type:'audio',mimeType:'audio/silk',fetchData:async()=>Buffer.from(silk.data)}]});
      }
    },
    createWeixinAdapter(options){
    const overrides={...options,fetchFn,polling:{enabled:false}};
    const adapter=pkg.createWeixinAdapter(overrides) as ReturnType<typeof pkg.createWeixinAdapter> & {pollOnce():Promise<void>};
    poll=async()=>{
      await adapter.pollOnce();
      now += 3000;
      await options.messageBatching.flushDue();
    };
    return adapter;
  }})});
});

test('Weixin pre-flight validation errors and unexpected disconnect do not falsely mark sends uncertain', async () => {
  const pkg = await loadWeixinPackage();
  let triggerState!: (state: { status: string }) => void;
  let postError: Error | null = null;
  await withImTestHarness(async ({ imModule: m, userId, botId }) => {
    const saved = m.credentials.saveWeixinCredentials({
      accountId: 'acct',
      ownerId: 'owner',
      token: 'tok',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    const conn = m.db.createVerifiedOwnerConnection({
      platform: 'weixin',
      botId,
      displayName: 'wx',
      workspaceId: 'acct',
      externalUserId: 'owner',
      principalUserId: userId,
      ...saved,
    });
    await m.connectionManager.startConnection(conn.connection_id);
    const channelId = 'weixin:' + Buffer.from('acct').toString('base64url') + ':' + Buffer.from('owner').toString('base64url');
    // Empty plain text after markdown conversion -> permanent failure, not uncertain.
    const emptyRes = await m.connectionManager.postMessage(conn.connection_id, {
      channelId,
      threadTs: null,
      markdown: '   ',
      sendId: 'out-empty',
    });
    assert.equal(emptyRes.ok, false);
    if (!emptyRes.ok) {
      assert.equal(emptyRes.permanent, true);
      assert.equal(emptyRes.uncertain, undefined);
    }
    // Adapter pre-flight ValidationError (e.g. missing context_token) -> permanent failure, not uncertain.
    const validationErr = new Error('No valid conversation context');
    validationErr.name = 'ValidationError';
    postError = validationErr;
    const ctxRes = await m.connectionManager.postMessage(conn.connection_id, {
      channelId,
      threadTs: null,
      markdown: 'hello',
      sendId: 'out-ctx',
    });
    assert.equal(ctxRes.ok, false);
    if (!ctxRes.ok) {
      assert.equal(ctxRes.permanent, true);
      assert.equal(ctxRes.uncertain, undefined);
    }
    // Adapter lease lost / stale session -> retryable, not uncertain.
    postError = new Error('Weixin connection lease lost');
    const leaseRes = await m.connectionManager.postMessage(conn.connection_id, {
      channelId,
      threadTs: null,
      markdown: 'hello',
      sendId: 'out-lease',
    });
    assert.equal(leaseRes.ok, false);
    if (!leaseRes.ok) {
      assert.equal(leaseRes.permanent, false);
      assert.equal(leaseRes.uncertain, undefined);
    }
    // Unexpected disconnect schedules shutdown, removes dead transport, and records an actionable error.
    assert.ok(m.connectionManager.getActiveTransport(conn.connection_id));
    triggerState({ status: 'disconnected' });
    await waitUntil(() => m.connectionManager.getActiveTransport(conn.connection_id) === null);
    assert.equal(m.db.getConnectionById(conn.connection_id)?.status, 'error');
    assert.ok(m.db.getConnectionById(conn.connection_id)?.last_error);
  }, {
    loadWeixin: async () => ({
      ...pkg,
      createWeixinAdapter(options) {
        triggerState = options.onConnectionState;
        return {
          name: 'weixin',
          userName: 'weixin-bot',
          initialize: async () => { options.onConnectionState({ status: 'connected' }); },
          disconnect: async () => {},
          postText: async () => {
            if (postError) throw postError;
            return { id: 'msg-1' };
          },
        } as unknown as ReturnType<typeof pkg.createWeixinAdapter>;
      },
    }),
  });
});

test('published adapter releases account lease on unexpected disconnect and can be re-enabled', async () => {
  const pkg = await loadWeixinPackage();
  let poll: (() => Promise<void>) | undefined;
  const fetchFn: typeof fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/getupdates')) {
      return Response.json({ get_updates_buf: 'buf-1', msgs: [] });
    }
    return Response.json({ ret: 0 });
  };
  await withImTestHarness(async ({ imModule: m, userId, botId }) => {
    const saved = m.credentials.saveWeixinCredentials({
      accountId: 'acct-lease-recover',
      ownerId: 'owner',
      token: 'tok-lease',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    const conn = m.db.createVerifiedOwnerConnection({
      platform: 'weixin',
      botId,
      displayName: 'wx',
      workspaceId: 'acct-lease-recover',
      externalUserId: 'owner',
      principalUserId: userId,
      ...saved,
    });
    await m.connectionManager.startConnection(conn.connection_id);
    assert.ok(poll);
    await poll();
    assert.equal(m.db.getConnectionById(conn.connection_id)?.status, 'connected');

    // Simulate losing the poll lock in im_sdk_state so renewLease() fails during pollOnce().
    const lockKey = ['weixin-v3', Buffer.from('acct-lease-recover', 'utf8').toString('base64url'), Buffer.from('poll-lock', 'utf8').toString('base64url')].join(':');
    m.db.sdkStateDelete(`conn:${conn.connection_id}:lock`, lockKey);
    await assert.rejects(() => poll!());
    await waitUntil(() => m.connectionManager.getActiveTransport(conn.connection_id) === null);
    assert.equal(m.db.getConnectionById(conn.connection_id)?.status, 'error');

    // Re-enabling must succeed cleanly (proving adapter.disconnect() released activeAccounts).
    await m.connectionManager.startConnection(conn.connection_id);
    assert.ok(m.connectionManager.getActiveTransport(conn.connection_id));
    await poll();
    assert.equal(m.db.getConnectionById(conn.connection_id)?.status, 'connected');
  }, {
    loadWeixin: async () => ({
      ...pkg,
      createWeixinAdapter(options) {
        const overrides = { ...options, fetchFn, polling: { enabled: false } };
        const adapter = pkg.createWeixinAdapter(overrides) as ReturnType<typeof pkg.createWeixinAdapter> & { pollOnce(): Promise<void> };
        poll = () => adapter.pollOnce();
        return adapter;
      },
    }),
  });
});

test('IM /new triggers immediate consolidation for the replaced session and dispatcher preempt preserves other session idle timers', async (t) => {
  await withImTestHarness(async ({ imModule, botsRuntime, botId, sendInbound, runtimeCalls }) => {
    // 1. Send a first message to establish the initial IM session.
    const first = await sendInbound({ text: 'hello first session', eventId: 'Ev-new-1' });
    assert.equal(first.accepted, true);
    await waitUntil(() => imModule.db.getInboxById(first.inboxId!)?.status === 'completed');

    const oldSessionId = runtimeCalls[0]?.sessionId;
    assert.ok(oldSessionId);

    const immediateCalls: Array<{ botId: string; sessionId: string; trigger: string; rescheduleOnDefer?: boolean }> = [];
    const preemptCalls: Array<{ botId: string; activeSessionId: string | null | undefined }> = [];

    t.mock.method(botsRuntime.autoConsolidator, 'triggerImmediate', async (
      targetBotId: string,
      targetSessionId: string,
      trigger: 'clear' | 'rotation' | 'compact',
      options?: { allowWhileBotLocked?: boolean; rescheduleOnDefer?: boolean },
    ) => {
      immediateCalls.push({
        botId: targetBotId,
        sessionId: targetSessionId,
        trigger,
        rescheduleOnDefer: options?.rescheduleOnDefer,
      });
      return {
        status: 'skipped' as const,
        botId: targetBotId,
        sessionId: targetSessionId,
        trigger,
        reason: 'no_new_messages',
      };
    });
    const origPreempt = botsRuntime.autoConsolidator.preempt.bind(botsRuntime.autoConsolidator);
    t.mock.method(botsRuntime.autoConsolidator, 'preempt', (
      targetBotId: string,
      activeSessionId?: string | null,
    ) => {
      preemptCalls.push({ botId: targetBotId, activeSessionId });
      return origPreempt(targetBotId, activeSessionId);
    });

    // 2. `/new` must immediately kick off consolidation on the previous session with rescheduleOnDefer.
    const switched = await sendInbound({ text: '!new', eventId: 'Ev-new-cmd' });
    assert.equal(switched.accepted, true);
    assert.equal(switched.reason, 'control_new');
    assert.equal(immediateCalls.length, 1);
    assert.deepEqual(immediateCalls[0], {
      botId,
      sessionId: oldSessionId,
      trigger: 'clear',
      rescheduleOnDefer: true,
    });

    // 3. Subsequent IM message dispatch must call `preempt(botId, null)` before session selection
    //    (never `preempt(botId, undefined)`, which would wipe pending idle timers of the old session).
    const second = await sendInbound({ text: 'hello second session', eventId: 'Ev-new-2' });
    assert.equal(second.accepted, true);
    await waitUntil(() => imModule.db.getInboxById(second.inboxId!)?.status === 'completed');
    assert.ok(preemptCalls.length >= 1);
    assert.equal(
      preemptCalls.some((call) => call.activeSessionId === undefined),
      false,
      `dispatcher must never call preempt(botId) with undefined: ${JSON.stringify(preemptCalls)}`,
    );
  });
});

test('shutdown drains a pending IM connection and stops the newly established transport', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let starts = 0;
  await withImTestHarness(async ({ imModule, connectionId }) => {
    const manager = imModule.connectionManager;
    const connecting = manager.startConnection(connectionId);
    await waitUntil(() => starts === 2);
    const stopping = manager.stopAll();
    release();
    await Promise.all([connecting, stopping]);
    assert.equal(manager.getActiveTransport(connectionId), null);
  }, { onTransportStart: async () => { if (++starts === 2) await gate; } });
});

test('shutdown during replacement prevents a new transport from starting', async t => {
  let starts = 0;
  await withImTestHarness(async ({ imModule, connectionId }) => {
    const manager = imModule.connectionManager;
    const current = manager.getActiveTransport(connectionId);
    assert.ok(current);
    let stopping: Promise<void> | undefined;
    t.mock.method(current, 'stop', async () => { stopping = manager.stopAll(); });
    await manager.startConnection(connectionId);
    await stopping;
    assert.equal(starts, 1);
  }, { onTransportStart: async () => { starts++; } });
});

test('auto-connect skips a transport already connected from the web UI', async t => {
  let starts = 0;
  await withImTestHarness(async ({ imModule }) => {
    const manager = imModule.connectionManager;
    t.mock.method(manager, 'isAutoConnectEnabled', () => true);
    await manager.startAllEnabled();
    assert.equal(starts, 1);
  }, { onTransportStart: async () => { starts++; } });
});

test('IM tools are discoverable and a running client stops sending on unbind', async () => {
  await withImTestHarness(async ({imModule,connectionId,sendInbound,setRuntimeBehavior,postedMessages}) => {
    const tools = await serveTools(imModule.dispatcher.mcpRouter);
    const discovered: string[] = [];
    let denied = false;
    try {
      setRuntimeBehavior(async (_provider,_command,opts) => {
        const client = await tools.connect(opts);
        try {
          discovered.push(...(await client.listTools()).tools.map(tool=>tool.name));
          const transport = imModule.connectionManager.getActiveTransport(connectionId)!;
          transport.media = {image:'native',file:'file'};
          transport.maxFileBytes = 20 * 1024 * 1024;
          for (const scope of ['missing','granted','unknown'] as const) {
            transport.probeUploadScope = async () => scope;
            const reply = await client.callTool({name:'cloudcli-im-capabilities',arguments:{}});
            const caps = JSON.parse((reply.content as {text:string}[])[0].text);
            assert.equal(caps.uploadScopeStatus,scope);
            assert.equal(caps.image,scope === 'missing' ? 'text' : 'native');
            assert.equal(caps.voice,scope === 'missing' ? 'text' : 'file');
            assert.equal(caps.maxBytes,20 * 1024 * 1024);
            assert.equal(caps.maxTotalBytes,32 * 1024 * 1024);
          }
          const send = () => client.callTool({name:'cloudcli-im-send-message',arguments:{text:'开始处理'}});
          await send();
          await waitUntil(()=>postedMessages.length === 1);
          const binding = imModule.db.findActiveBinding(connectionId,'T001','U001')!;
          imModule.db.deleteBinding(connectionId,binding.binding_id);
          await assert.rejects(send(),/403|Forbidden/);
          denied = true;
        } finally { await client.close(); }
        return {terminalStatus:'completed'};
      });
      await sendInbound({eventId:'tools-unbind',text:'通知我'});
      await waitUntil(()=>denied);
      assert.deepEqual(discovered.sort(),['capabilities','send-file','send-image','send-message','send-video','send-voice']
        .map(name=>'cloudcli-im-'+name));
      assert.deepEqual(postedMessages.map(message=>message.markdown),['开始处理']);
    } finally { tools.close(); }
  });
});

test('IM tools cancel throttled uploads when /new changes the conversation', async () => {
  await withImTestHarness(async ({imModule,sendInbound,setRuntimeBehavior,setNextPostResult,projectPath}) => {
    const tools = await serveTools(imModule.dispatcher.mcpRouter);
    try {
      let attempts = 0;
      setNextPostResult(input => {
        if (!input.attachment) return {ok:true,messageTs:'control'};
        attempts++;
        return {ok:false,rateLimited:true,retryAfterMs:60000,error:'limited'};
      });
      await writeFile(path.join(projectPath,'report.md'),'report');
      setRuntimeBehavior(async (_provider,_command,opts) => {
        await tools.call(opts,'send-file',{path:'report.md'});
        return {terminalStatus:'completed'};
      });
      const event = await sendInbound({eventId:'file-retry',text:'发报告'});
      const item = () => imModule.db.listOutboxByInboxId(event.inboxId!)[0];
      await waitUntil(()=>attempts === 1 && item()?.status === 'pending'
        && imModule.db.getInboxById(event.inboxId!)?.status === 'completed');
      const reset = await sendInbound({text:'/new',eventId:'reset-retry'});
      assert.equal(reset.reason,'control_new');
      imModule.db.scheduleOutboxRetry(item().outbox_id,Date.now(),'retry');
      await imModule.dispatcher.processOutboxOnce();
      assert.equal(item().status,'cancelled');
      assert.equal(attempts,1);
    } finally { tools.close(); }
  });
});

test('A text-only transport gets a notice and no file contents', async () => {
  await withImTestHarness(async ({imModule,connectionId,postedMessages}) => {
    const manager = imModule.connectionManager;
    delete manager.getActiveTransport(connectionId)!.media;
    await manager.postMessage(connectionId,{
      channelId:'D1',threadTs:'17',markdown:'报告',
      attachment:{kind:'video',filename:'movie.mp4',mimeType:'video/mp4',data:'YQ=='},
    });
    assert.equal(postedMessages[0].attachment,undefined);
    assert.match(postedMessages[0].markdown,/报告\n.*无法发送/);
  });
});

test('IM tools reuse a session, route only to the current Slack thread and expire between turns', async () => {
  await withImTestHarness(async ({imModule,sendInbound,runtimeCalls,setRuntimeBehavior,postedMessages,projectPath}) => {
    const tools = await serveTools(imModule.dispatcher.mcpRouter);
    try {
      const results: string[] = [];
      await writeFile(path.join(projectPath,'voice.wav'),'audio');
      setRuntimeBehavior(async (_provider,_command,opts) => {
        results.push(await tools.call(opts,'capabilities'));
        results.push(await tools.call(opts,'send-message',{text:'test',channelId:'other'}));
        results.push(await tools.call(opts,'send-voice',{path:'voice.wav'}));
        return {terminalStatus:'completed'};
      });
      for (const eventId of ['one','two']) {
        const event = await sendInbound({eventId,text:'发语音',replyThreadTs:eventId});
        await waitUntil(()=>imModule.db.getInboxById(event.inboxId!)?.status === 'completed');
        assert.equal(await tools.call(runtimeCalls.at(-1)!.options,'send-message',{text:'late'}),'denied');
      }
      assert.deepEqual(results,['ok','error','ok','ok','error','ok']);
      assert.equal(runtimeCalls[0].sessionId,runtimeCalls[1].sessionId);
      const header = (opts:AnyRecord) => opts.sessionMcpServers.find((s:AnyRecord)=>s.name==='cloudcli-im').headers.Authorization;
      assert.ok(header(runtimeCalls[0].options) === header(runtimeCalls[1].options));
      await waitUntil(()=>postedMessages.length >= 2);
      assert.deepEqual(postedMessages.map(post=>[post.threadTs,post.attachment?.filename]),[['one','voice.wav'],['two','voice.wav']]);
    } finally { tools.close(); }
  });
});

test('Weixin restarts mid-batch, passes actual image/file bytes to one run and posts ordered results', async (t) => {
  const pkg = await loadWeixinPackage();
  const png = await (await import('sharp')).default({create:{width:1,height:1,channels:3,background:'red'}}).png().toBuffer();
  const key = randomBytes(16);
  const media = (id:string) => ({encrypt_query_param:id, aes_key:key.toString('base64')});
  const items = [
    {type:1,text_item:{text:'对照截图和日志'}},
    {type:2,image_item:{media:media('image')}},
    {type:4,file_item:{media:media('file'),file_name:'events.log'}},
    {type:1,text_item:{text:'请交付结果'}},
  ];
  const sent: {type:number; file_item?:{file_name:string};text_item?:{text:string}}[] = [];
  let now = Date.now();
  let poll!: () => Promise<void>;
  let flush!: () => Promise<void>;
  let failUpload = true;
  let firstId = 1;
  const start = Date.now();
  const fetchFn:typeof fetch = async (url,init) => {
    const {pathname,searchParams} = new URL(String(url));
    if (pathname.endsWith('/getupdates')) return Response.json({get_updates_buf:'next',msgs:items.map((item,i)=>({
      message_type:1,from_user_id:'owner',to_user_id:'media',message_id:firstId+i,context_token:'fixture',item_list:[item],
    }))});
    if (pathname.endsWith('/download')) {
      const cipher = createCipheriv('aes-128-ecb',key,null);
      return new Response(Buffer.concat([cipher.update(searchParams.get('encrypted_query_param') === 'image' ? png : Buffer.from('log')),cipher.final()]));
    }
    if (pathname.endsWith('/getuploadurl')) return Response.json({ret:0,upload_param:'upload'});
    if (pathname.endsWith('/upload')) {
      if (failUpload) {
        failUpload = false;
        throw new Error('Temporary CDN failure');
      }
      return new Response('',{headers:{'x-encrypted-param':'uploaded'}});
    }
    if (pathname.endsWith('/sendmessage')) sent.push(JSON.parse(String(init?.body)).msg.item_list[0]);
    return Response.json({ret:0,typing_ticket:'typing'});
  };
  await withImTestHarness(async ({tempDir,projectPath,imModule:m,botId,userId,setRuntimeBehavior,runtimeCalls})=>{
    const tools = await serveTools(m.dispatcher.mcpRouter);
    const previous = process.env.CLOUDCLI_DATA_DIR;
    process.env.CLOUDCLI_DATA_DIR = tempDir;
    try {
      const credentials = m.credentials.saveWeixinCredentials({
        accountId:'media',ownerId:'owner',token:'fixture',baseUrl:'https://ilinkai.weixin.qq.com',
      });
      const conn = m.db.createVerifiedOwnerConnection({platform:'weixin',botId,displayName:'wx',workspaceId:'media',externalUserId:'owner',
        principalUserId:userId,...credentials});
      const id = conn.connection_id;
      setRuntimeBehavior(async (provider,_command,opts,writer)=>{
        await writeFile(path.join(projectPath,'1.png'),png);
        await writeFile(path.join(projectPath,'2.txt'),'done');
        assert.equal(await tools.call(opts,'send-image',{path:'1.png'}),'ok');
        assert.equal(await tools.call(opts,'send-file',{path:'2.txt'}),'ok');
        const mp4 = await readFile(new URL('./fixtures/black.mp4',import.meta.url));
        await writeFile(path.join(projectPath,'clip.mp4'),mp4);
        assert.equal(await tools.call(opts,'send-video',{path:'clip.mp4'}),'ok');
        writer.send({kind:'text',role:'assistant',provider,id:'out',content:('好'.repeat(599)+'。').repeat(3),timestamp:new Date().toISOString()});
        return {terminalStatus:'completed'};
      });
      await m.connectionManager.startConnection(id);
      await poll();
      assert.equal(runtimeCalls.length,0);
      await m.connectionManager.stopConnection(id);
      await m.connectionManager.startConnection(id);
      now += 3000;
      await flush();
      await waitUntil(()=>runtimeCalls.length === 1);
      const {command,options} = runtimeCalls[0];
      assert.doesNotMatch(command,/微信交付目录|cloudcli-weixin-/);
      assert.match(command,/对照截图和日志\s+\[图片 1\]\s+\[文件 2\]\s+请交付结果/);
      assert.equal(options.images[0].mimeType,'image/png');
      assert.deepEqual(await readFile(options.images[0].path),png);
      assert.equal(await readFile(options.files[0].path,'utf8'),'log');
      await waitUntil(()=>sent.length === 6,8000);
      assert.deepEqual(sent.map(item=>item.type),[2,4,5,1,1,1]);
      assert.equal(sent[1].file_item?.file_name,'2.txt');
      await poll();
      now += 3000;
      await flush();
      assert.equal(runtimeCalls.length,1);
      // Separate polls and completed SDK batches, like typing after sending a file.
      const send = async (item: typeof items[number]) => {
        items.splice(0,items.length,item);
        firstId += 10;
        await poll();
        now += 3000;
        await flush();
      };
      const file = items[2];
      setRuntimeBehavior(async () => ({terminalStatus:'completed'}));
      await send(file);
      await send({type:4,file_item:{media:media('second'),file_name:'second.log'}});
      assert.equal(runtimeCalls.length,1);
      await m.connectionManager.stopConnection(id);
      now += 301000;
      const realNow = Date.now.bind(Date);
      t.mock.method(Date, 'now', () => realNow() + now - start);
      await m.connectionManager.startConnection(id);
      await waitUntil(()=>sent.length > 6);
      assert.match(sent[6].text_item!.text,/已收到文件/);
      assert.equal(runtimeCalls.length,1);
      await send({type:1,text_item:{text:'总结三个重点'}});
      await waitUntil(()=>runtimeCalls.length === 2);
      assert.match(runtimeCalls[1].command,/\[文件 1\]\s+\[文件 2\]\s+总结三个重点/);
      assert.equal(runtimeCalls[1].options.files.length,2);
      await send({type:1,text_item:{text:'下一轮'}});
      await waitUntil(()=>runtimeCalls.length === 3);
      assert.doesNotMatch(runtimeCalls[2].command,/\[文件/);
      // Pending files without instructions must NOT leak across `/stop` or `/new` into another session.
      await send({type:4,file_item:{media:media('stopped-file'),file_name:'abandoned.log'}});
      const sentBeforeStop = sent.length;
      await send({type:1,text_item:{text:'/stop'}});
      await waitUntil(()=>sent.length > sentBeforeStop);
      assert.match(sent.at(-1)!.text_item?.text ?? '',/已清除暂存的待处理文件/);
      await send({type:4,file_item:{media:media('pre-new-file'),file_name:'old-session.log'}});
      const sentBeforeNew = sent.length;
      await send({type:1,text_item:{text:'/new'}});
      await waitUntil(()=>sent.length > sentBeforeNew);
      assert.match(sent.at(-1)!.text_item?.text ?? '',/开启新会话/);
      await send({type:1,text_item:{text:'新会话干净输入'}});
      await waitUntil(()=>runtimeCalls.length === 4);
      assert.doesNotMatch(runtimeCalls[3].command,/\[文件/);
      assert.equal(runtimeCalls[3].options.files.length,0);
      assert.notEqual(runtimeCalls[3].sessionId,runtimeCalls[2].sessionId);
      assert.equal(m.db.listIssuesByConnectionId(id).failedOutbox.length,0);
      await m.connectionManager.stopConnection(id);
      const batchPath = m.db.resolveConnectionSidecarDbPath('weixin', id);
      assert.ok((await readFile(batchPath)).length);
      assert.equal(m.db.deleteConnection(id),true);
      await assert.rejects(readFile(batchPath),{code:'ENOENT'});
    } finally {
      tools.close();
      if (previous === undefined) delete process.env.CLOUDCLI_DATA_DIR;
      else process.env.CLOUDCLI_DATA_DIR = previous;
    }
  },{diskInbox:true,loadWeixin:async()=>({...pkg,
    WeixinBatchInbox: class extends pkg.WeixinBatchInbox {
      constructor(options: ConstructorParameters<typeof pkg.WeixinBatchInbox>[0]) {
        super({...options,clock:()=>now});
      }
    },
    createWeixinAdapter(options) {
      const overrides={...options,fetchFn,polling:{enabled:false}};
      const adapter=pkg.createWeixinAdapter(overrides) as ReturnType<typeof pkg.createWeixinAdapter> & {pollOnce():Promise<void>};
      poll=()=>adapter.pollOnce();
      flush=()=>options.messageBatching.flushDue();
      return adapter;
    },
  })});
});

test('Weixin flushes committed prose on tool barriers with throttling, max cap, and no empty terminal notice', async (t) => {
  const pkg = await loadWeixinPackage();
  const realNow = Date.now.bind(Date);
  let clockOffsetMs = 0;
  t.mock.method(Date, 'now', () => realNow() + clockOffsetMs);
  const waitUntilReal = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
    const deadline = realNow() + timeoutMs;
    while (!predicate() && realNow() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(predicate(), true, 'Timed out waiting for condition');
  };

  const sent: string[] = [];
  let releaseTurn!: () => void;
  let turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  let poll!: () => Promise<void>;
  let flush!: () => Promise<void>;
  const inboundQueue: Array<[string, string]> = [['owner', 'first task']];

  const fetchFn: typeof fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname.endsWith('/getupdates')) {
      const batch = inboundQueue.splice(0, inboundQueue.length);
      return Response.json({
        get_updates_buf: 'next',
        msgs: batch.map(([peer, text], i) => ({
          message_type: 1,
          from_user_id: peer,
          to_user_id: 'prog',
          message_id: Math.floor(Math.random() * 1e9) + i,
          context_token: 'fixture',
          item_list: [{ type: 1, text_item: { text } }],
        })),
      });
    }
    if (pathname.endsWith('/sendmessage')) {
      const body = JSON.parse(String(init?.body)) as { msg: { item_list: Array<{ text_item?: { text: string } }> } };
      const text = body.msg.item_list[0]?.text_item?.text ?? '';
      sent.push(text);
      return Response.json({ ret: 0 });
    }
    return Response.json({ ret: 0, typing_ticket: 'typing' });
  };

  await withImTestHarness(async ({ imModule: m, botId, userId, setRuntimeBehavior }) => {
    const credentials = m.credentials.saveWeixinCredentials({
      accountId: 'prog', ownerId: 'owner', token: 'fixture', baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    const conn = m.db.createVerifiedOwnerConnection({
      platform: 'weixin', botId, displayName: 'wx', workspaceId: 'prog', externalUserId: 'owner', principalUserId: userId, ...credentials,
    });
    const id = conn.connection_id;
    let scenario = 1;

    setRuntimeBehavior(async (provider, _cmd, _opts, writer) => {
      const emitText = (rowId: string, content: string) =>
        writer.send({ kind: 'text', role: 'assistant', provider, id: rowId, content, timestamp: new Date().toISOString() });
      const emitTool = (toolId: string) =>
        writer.send({ id: toolId, kind: 'tool_use', provider, toolId, toolName: 'Bash', timestamp: new Date().toISOString() });

      if (scenario === 1) {
        // Short text stays buffered until enough prose accumulates; first long segment flushes before turn completes.
        emitText('s1-short', '好的');
        emitTool('t1-short');
        emitText('s1-p1', '我先检查一下日志文件和相关配置，确认具体原因。');
        emitTool('t1-p1');
        // Late duplicate update for the already-flushed row must not resend.
        emitText('s1-p1', '我先检查一下日志文件和相关配置，确认具体原因。（重复）');
        await turnGate;
        // Second segment inside the 10s throttle window stays buffered until turn end.
        emitText('s1-p2', '这是 10 秒节流窗口内的第二段说明文字，应该等下一次允许时再发。');
        emitTool('t1-p2');
        emitText('s1-final', '全部处理完成。');
        return { terminalStatus: 'completed' };
      }

      if (scenario === 2) {
        // Four early flushes hit the cap; the 5th segment waits for final delivery.
        for (let i = 0; i < 5; i += 1) {
          emitText(`s2-${i}`, `第 ${i + 1} 段进度汇报内容，长度超过二十个字符以便触发早发。`);
          emitTool(`t2-${i}`);
          clockOffsetMs += 11_000;
        }
        return { terminalStatus: 'completed' };
      }

      // Scenario 3: early progress sent and no trailing text -> completed cleanly without fallback terminal_notice.
      emitText('s3-0', '已经完成检查并修改了目标配置，接下来只剩一个收尾校验命令。');
      emitTool('t3-0');
      return { terminalStatus: 'completed' };
    });

    await m.connectionManager.startConnection(id);
    await poll();
    clockOffsetMs += 3000;
    await flush();

    // Must deliver the first segment BEFORE releaseTurn() resolves.
    await waitUntilReal(() => sent.length === 1);
    assert.equal(sent[0], '好的\n\n我先检查一下日志文件和相关配置，确认具体原因。');
    releaseTurn();

    await waitUntilReal(() => sent.length === 2);
    assert.equal(sent[1], '这是 10 秒节流窗口内的第二段说明文字，应该等下一次允许时再发。\n\n全部处理完成。');
    const firstInbox = m.db.listRecentInboxByConnection(id)[0]!;
    assert.deepEqual(
      m.db.listOutboxByInboxId(firstInbox.inbox_id).map((r) => r.segment_key),
      ['progress:0', 'final:0'],
    );

    // Scenario 2: max 4 progress messages + 1 final holding the 5th segment.
    scenario = 2;
    const sentBefore2 = sent.length;
    inboundQueue.push(['owner', 'second task']);
    await poll();
    clockOffsetMs += 3000;
    await flush();
    await waitUntilReal(() => sent.length === sentBefore2 + 5);
    const secondInbox = m.db.listRecentInboxByConnection(id)[0]!;
    assert.deepEqual(
      m.db.listOutboxByInboxId(secondInbox.inbox_id).map((r) => r.segment_key),
      ['progress:0', 'progress:1', 'progress:2', 'progress:3', 'final:0'],
    );
    assert.match(sent[sentBefore2 + 4]!, /^第 5 段/);

    // Scenario 3: no fallback terminal_notice when progress already went out and no trailing prose exists.
    scenario = 3;
    const sentBefore3 = sent.length;
    inboundQueue.push(['owner', 'third task']);
    await poll();
    clockOffsetMs += 3000;
    await flush();
    await waitUntilReal(() => sent.length === sentBefore3 + 1);
    await waitUntilReal(() => m.db.listRecentInboxByConnection(id)[0]?.status === 'completed');
    const thirdInbox = m.db.listRecentInboxByConnection(id)[0]!;
    assert.deepEqual(
      m.db.listOutboxByInboxId(thirdInbox.inbox_id).map((r) => r.segment_key),
      ['progress:0'],
    );
    assert.doesNotMatch(sent[sentBefore3]!, /已完成本轮处理/);
    assert.equal(sent.length, sentBefore3 + 1);
  }, {
    diskInbox: true,
    loadWeixin: async () => ({
      ...pkg,
      WeixinBatchInbox: class extends pkg.WeixinBatchInbox {
        constructor(options: ConstructorParameters<typeof pkg.WeixinBatchInbox>[0]) {
          super({ ...options, clock: () => realNow() + clockOffsetMs });
        }
      },
      createWeixinAdapter(options) {
        const overrides = { ...options, fetchFn, polling: { enabled: false } };
        const adapter = pkg.createWeixinAdapter(overrides) as ReturnType<typeof pkg.createWeixinAdapter> & { pollOnce(): Promise<void> };
        poll = () => adapter.pollOnce();
        flush = () => options.messageBatching.flushDue();
        return adapter;
      },
    }),
  });
});

test('sendProactiveBotNotice delivers only to verified 1:1 DMs owned by userId and handles missing Weixin context gracefully', async () => {
  const pkg = await loadWeixinPackage();
  const sentMessages: Array<{ channelId: string; text: string; sendId: string }> = [];
  let postError: Error | null = null;
  await withImTestHarness(async ({ imModule: m, userId, botId }) => {
    const saved = m.credentials.saveWeixinCredentials({
      accountId: 'acct-proactive',
      ownerId: 'owner-u1',
      token: 'tok-proactive',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    const conn = m.db.createVerifiedOwnerConnection({
      platform: 'weixin',
      botId,
      displayName: 'wx-proactive',
      workspaceId: 'acct-proactive',
      externalUserId: 'owner-u1',
      principalUserId: userId,
      ...saved,
    });
    await m.connectionManager.startConnection(conn.connection_id);

    // No DM conversation yet -> 0 attempts.
    const beforeDm = await m.sendProactiveBotNotice({
      botId,
      userId,
      text: '待拍板测试',
      dedupeKey: 'agenda:test:0',
    });
    assert.deepEqual(beforeDm, { attempted: 0, sent: 0 });

    const dmChannelId = 'weixin:' + Buffer.from('acct-proactive').toString('base64url') + ':' + Buffer.from('owner-u1').toString('base64url');
    const bot = botsService.getBotById(botId)!;
    sessionsDb.createAppSession('sess-dm-proactive', 'zcode', bot.projectPath, 'DM');
    sessionsDb.setSessionBotId('sess-dm-proactive', botId);
    m.db.createConversation({
      connectionId: conn.connection_id,
      workspaceId: 'acct-proactive',
      channelId: dmChannelId,
      conversationKind: 'dm',
      canonicalThreadKey: `dm:acct-proactive:${dmChannelId}:owner-u1`,
      botId,
      sessionId: 'sess-dm-proactive',
    });

    // Different userId must never receive notices on another owner's DM.
    const wrongUser = await m.sendProactiveBotNotice({
      botId,
      userId: userId + 999,
      text: '越权测试',
      dedupeKey: 'agenda:test:unauth',
    });
    assert.deepEqual(wrongUser, { attempted: 0, sent: 0 });
    assert.equal(sentMessages.length, 0);

    // Authorized owner receives the proactive notice on their verified DM.
    const ok = await m.sendProactiveBotNotice({
      botId,
      userId,
      text: '【阿菲 · 待拍板】修复 slot_key [#12345678]',
      dedupeKey: 'agenda:test:1',
    });
    assert.deepEqual(ok, { attempted: 1, sent: 1 });
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]?.channelId, dmChannelId);
    assert.match(sentMessages[0]?.text ?? '', /slot_key/);

    // Missing Weixin context_token fails cleanly without throwing.
    const ctxErr = new Error('No valid conversation context');
    ctxErr.name = 'ValidationError';
    postError = ctxErr;
    const degraded = await m.sendProactiveBotNotice({
      botId,
      userId,
      text: '【阿菲 · 待拍板】上下文过期测试',
      dedupeKey: 'agenda:test:2',
    });
    assert.deepEqual(degraded, { attempted: 1, sent: 0 });
  }, {
    loadWeixin: async () => ({
      ...pkg,
      createWeixinAdapter(options) {
        return {
          name: 'weixin',
          userName: 'weixin-bot',
          initialize: async () => { options.onConnectionState({ status: 'connected' }); },
          disconnect: async () => {},
          postText: async (channelId: string, text: string, opts: { sendId: string }) => {
            if (postError) throw postError;
            sentMessages.push({ channelId, text, sendId: opts.sendId });
            return { id: 'wx-proactive-1' };
          },
        } as unknown as ReturnType<typeof pkg.createWeixinAdapter>;
      },
    }),
  });
});
