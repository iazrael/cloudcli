/**
 * End-to-end tests for per-IM-connection model binding (`model_mode`, `custom_provider`,
 * `custom_model`, `custom_effort`), same-engine in-place model/effort sync, cross-engine
 * automatic session rotation with handoff consolidation, and `/status` / `/new` / `/btw`
 * alignment.
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import {
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { chatRunRegistry, setBotSessionTurnHook } from '@/modules/websocket/index.js';
import type { AnyRecord, ImInboundEvent, LLMProvider } from '@/shared/types.js';

import type { ImOutboundSendInput } from '../im-connection-manager.service.js';
import { createImChannelsModule } from '../index.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

test('two IM channels on one Bot run distinct models, sync same-engine model edits in place, and rotate sessions on cross-engine change', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-channel-model-e2e-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  await mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  await initializeDatabase();

  const user = userDb.createUser('im-model-owner', 'hash');
  const userId = Number(user.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'IM Model Workspace');
  assert.ok(projectRes.project);

  const bot = botsService.createBot({
    projectPath: projectRes.project.project_path,
    slug: 'multi-im-bot',
    name: '多渠道阿菲',
    defaultProvider: 'zcode',
    defaultModel: 'glm-5',
    defaultEffort: 'low',
    permissionMode: 'default',
  });

  const postedByConn = new Map<string, ImOutboundSendInput[]>();
  const runtimeCalls: Array<{
    provider: LLMProvider;
    sessionId: string;
    model: unknown;
    effort: unknown;
    command: string;
  }> = [];
  const sideQuestionCalls: Array<{ provider: LLMProvider; model: string | null | undefined }> = [];

  const fakeRuntime = {
    hasRuntime: () => true,
    run: async (
      provider: LLMProvider,
      command: string,
      opts: AnyRecord,
      writer: { send: (msg: unknown) => void },
    ) => {
      runtimeCalls.push({
        provider,
        sessionId: String(opts.sessionId ?? ''),
        model: opts.model,
        effort: opts.effort,
        command,
      });
      writer.send({
        kind: 'text',
        role: 'assistant',
        provider,
        id: `reply-${runtimeCalls.length}`,
        content: `[${provider}] ok`,
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    },
    abort: async () => true,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async (provider: LLMProvider, opts: { model?: string | null }) => {
      sideQuestionCalls.push({ provider, model: opts.model });
      return { status: 'done', answer: 'side-answer' };
    },
    hasBackgroundWork: () => false,
    hasSessionWork: () => false,
    isBackgroundWorkPending: () => false,
    resolveToolApproval: () => undefined,
    getPendingApprovalsForSession: () => [],
  } as never;

  const botsRuntime = createBotsRuntime({
    isSessionBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId),
    abortSessionRun: async () => true,
    titleGenerator: null,
  });
  const consolidatedSessions: string[] = [];
  const origTriggerImmediate = botsRuntime.autoConsolidator.triggerImmediate.bind(botsRuntime.autoConsolidator);
  botsRuntime.autoConsolidator.triggerImmediate = async (botId, sessionId, reason, opts) => {
    consolidatedSessions.push(sessionId);
    return origTriggerImmediate(botId, sessionId, reason, opts);
  };
  setBotSessionTurnHook((input) => botsRuntime.prepareSessionTurn(input));

  const imModule = createImChannelsModule({
    botsRuntime,
    runtime: fakeRuntime,
    installMode: 'git',
    plainMessageDebounceMs: 0,
    transportFactory: ({ connection }) => ({
      async start() {},
      async stop() {},
      async postMessage(input) {
        const bucket = postedByConn.get(connection.connection_id) ?? [];
        bucket.push(input);
        postedByConn.set(connection.connection_id, bucket);
        return { ok: true, messageTs: `ts-${bucket.length}` };
      },
      async editMessage(input) {
        const bucket = postedByConn.get(connection.connection_id) ?? [];
        bucket.push({ channelId: input.channelId, threadTs: input.threadTs, markdown: input.markdown });
        postedByConn.set(connection.connection_id, bucket);
        return { ok: true, messageTs: input.messageTs };
      },
    }),
    commandRouterDeps: {
      listProviderSkills: async (provider) => provider === 'codex'
        ? [{ name: 'review-only', command: '/review-only' }]
        : [],
      listCustomCommands: async () => [],
      getProviderCapabilities: () => ({
        supportsCompaction: true,
        supportsContextClearing: true,
        supportsSideQuestions: true,
      }),
    },
  });

  try {
    assert.equal((await imModule.startup()).ok, true);

    const credsA = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-a-1234',
      appToken: 'xapp-a-5678',
    });
    const connDefault = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Default Slack',
      externalInstallationId: 'TA:A1',
      workspaceId: 'TA',
      botId: bot.botId,
      credentialRef: credsA.credentialRef,
      credentialMask: credsA.credentialMask,
    });
    imModule.db.createBinding({
      connectionId: connDefault.connection_id,
      workspaceId: 'TA',
      externalUserId: 'U1',
      principalUserId: userId,
    });

    const credsB = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-b-1234',
      appToken: 'xapp-b-5678',
    });
    const connCustom = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Custom Slack',
      externalInstallationId: 'TB:B1',
      workspaceId: 'TB',
      botId: bot.botId,
      credentialRef: credsB.credentialRef,
      credentialMask: credsB.credentialMask,
      modelMode: 'custom',
      customProvider: 'claude',
      customModel: 'claude-sonnet-4-6',
      customEffort: 'high',
    });
    imModule.db.createBinding({
      connectionId: connCustom.connection_id,
      workspaceId: 'TB',
      externalUserId: 'U2',
      principalUserId: userId,
    });

    await imModule.connectionManager.startConnection(connDefault.connection_id);
    await imModule.connectionManager.startConnection(connCustom.connection_id);

    const sendTo = (connId: string, workspaceId: string, externalUserId: string, text: string) =>
      imModule.conversationRouter.handleInboundEvent({
        connectionId: connId,
        platform: 'slack',
        workspaceId,
        channelId: `D_${workspaceId}`,
        messageTs: `1700.${Math.random().toString().slice(2, 8)}`,
        replyThreadTs: null,
        eventId: `Ev-${Math.random().toString(36).slice(2, 10)}`,
        externalUserId,
        text,
        isDM: true,
        isSelf: false,
        isSystemChange: false,
      } satisfies ImInboundEvent);

    // 1) Default channel inherits Bot default (zcode / glm-5 / low)
    await sendTo(connDefault.connection_id, 'TA', 'U1', '你好默认渠道');
    await waitUntil(() => runtimeCalls.length === 1);
    assert.equal(runtimeCalls[0]?.provider, 'zcode');
    assert.equal(runtimeCalls[0]?.model, 'glm-5');
    assert.equal(runtimeCalls[0]?.effort, 'low');

    // 2) Custom channel runs dedicated claude / claude-sonnet-4-6 / high
    await sendTo(connCustom.connection_id, 'TB', 'U2', '你好专属渠道');
    await waitUntil(() => runtimeCalls.length === 2);
    const firstClaudeSessionId = runtimeCalls[1]!.sessionId;
    assert.equal(runtimeCalls[1]?.provider, 'claude');
    assert.equal(runtimeCalls[1]?.model, 'claude-sonnet-4-6');
    assert.equal(runtimeCalls[1]?.effort, 'high');
    assert.equal(sessionsDb.getSessionById(firstClaudeSessionId)?.model, 'claude-sonnet-4-6');
    assert.equal(sessionsDb.getSessionById(firstClaudeSessionId)?.effort, 'high');

    // `/btw` on custom channel uses channel's customModel rather than bot.defaultModel
    await sendTo(connCustom.connection_id, 'TB', 'U2', ' /btw 这段逻辑在哪');
    await waitUntil(() => sideQuestionCalls.length === 1);
    assert.equal(sideQuestionCalls[0]?.provider, 'claude');
    assert.equal(sideQuestionCalls[0]?.model, 'claude-sonnet-4-6');

    // 3) Same-engine model + effort update reuses the same sessionId and updates `sessions` row in place
    imModule.db.updateConnection(connCustom.connection_id, {
      modelMode: 'custom',
      customProvider: 'claude',
      customModel: 'claude-opus-4-6',
      customEffort: null,
    });
    await sendTo(connCustom.connection_id, 'TB', 'U2', '同引擎换模型');
    await waitUntil(() => runtimeCalls.length === 3);
    assert.equal(runtimeCalls[2]?.sessionId, firstClaudeSessionId);
    assert.equal(runtimeCalls[2]?.provider, 'claude');
    assert.equal(runtimeCalls[2]?.model, 'claude-opus-4-6');
    assert.equal(runtimeCalls[2]?.effort, undefined);
    assert.equal(sessionsDb.getSessionById(firstClaudeSessionId)?.model, 'claude-opus-4-6');
    assert.equal(sessionsDb.getSessionById(firstClaudeSessionId)?.effort, null);

    // Resetting the model must take effect before the next regular message updates the session.
    imModule.db.updateConnection(connCustom.connection_id, { customModel: null });
    await sendTo(connCustom.connection_id, 'TB', 'U2', ' /status');
    const resetStatus = postedByConn.get(connCustom.connection_id)?.at(-1)?.markdown ?? '';
    await sendTo(connCustom.connection_id, 'TB', 'U2', ' /btw 默认模型');
    await waitUntil(() => sideQuestionCalls.length === 2);
    assert.match(resetStatus, /模型：引擎默认/);
    assert.equal(sideQuestionCalls[1]?.model, null);

    // 4) Cross-engine switch (claude -> codex): `/status` & `/btw` reflect pending switch, next prompt rotates session
    imModule.db.updateConnection(connCustom.connection_id, {
      modelMode: 'custom',
      customProvider: 'codex',
      customModel: 'gpt-5.4',
      customEffort: 'high',
    });

    const btwBeforeRotate = await sendTo(connCustom.connection_id, 'TB', 'U2', ' /btw 切引擎后直接旁问');
    assert.equal(btwBeforeRotate.reason, 'side_question_provider_changed');
    assert.equal(sideQuestionCalls.length, 2);

    await sendTo(connCustom.connection_id, 'TB', 'U2', ' /status');
    const customPosts = postedByConn.get(connCustom.connection_id) ?? [];
    const statusText = customPosts[customPosts.length - 1]?.markdown ?? '';
    assert.match(statusText, /引擎：codex · 模型：gpt-5\.4 · 推理：high（渠道专属）/);
    assert.match(statusText, /引擎已切换为 codex/);

    await sendTo(connCustom.connection_id, 'TB', 'U2', '跨引擎自动开新会话');
    await waitUntil(() => runtimeCalls.length === 4);
    const rotatedCodexSessionId = runtimeCalls[3]!.sessionId;
    assert.notEqual(rotatedCodexSessionId, firstClaudeSessionId);
    assert.equal(runtimeCalls[3]?.provider, 'codex');
    assert.equal(runtimeCalls[3]?.model, 'gpt-5.4');
    assert.equal(runtimeCalls[3]?.effort, 'high');
    assert.equal(consolidatedSessions.includes(firstClaudeSessionId), true);
    assert.equal(sessionsDb.getSessionById(rotatedCodexSessionId)?.provider, 'codex');
    assert.equal(sessionsDb.getSessionById(rotatedCodexSessionId)?.model, 'gpt-5.4');

    // 5) `/new` on custom channel creates a session on the channel's custom provider/model/effort
    await sendTo(connCustom.connection_id, 'TB', 'U2', ' /new');
    const convAfterNew = imModule.db.getConversationByKey(
      connCustom.connection_id,
      'dm:TB:D_TB:U2',
    );
    assert.ok(convAfterNew);
    assert.notEqual(convAfterNew.session_id, rotatedCodexSessionId);
    const newSession = sessionsDb.getSessionById(convAfterNew.session_id);
    assert.equal(newSession?.provider, 'codex');
    assert.equal(newSession?.model, 'gpt-5.4');
    assert.equal(newSession?.effort, 'high');

    await sendTo(connCustom.connection_id, 'TB', 'U2', ' /review-only diff');
    await waitUntil(() => runtimeCalls.length === 5);
    assert.equal(runtimeCalls[4]?.provider, 'codex');
    assert.match(runtimeCalls[4]!.command, /\/review-only diff/);

    // Switch after acceptance but before dispatch of a Codex-only skill.
    const poke = imModule.dispatcher.poke;
    imModule.dispatcher.poke = (botId) => {
      imModule.db.updateConnection(connCustom.connection_id, { modelMode: 'bot_default' });
      poke(botId);
    };
    const queued = await sendTo(connCustom.connection_id, 'TB', 'U2', ' /review-only');
    assert.ok(queued.inboxId);
    const readQueued = () => imModule.db.getInboxById(queued.inboxId!);
    await waitUntil(() => readQueued()?.status === 'cancelled' || runtimeCalls.length > 5);
    assert.equal(runtimeCalls.length, 5);
    assert.equal(readQueued()?.error_code, 'COMMAND_UNAVAILABLE');
    assert.equal(imModule.db.getConversationByKey(connCustom.connection_id, 'dm:TB:D_TB:U2')?.session_id, newSession?.session_id);
    // A pre-upgrade crash left an uncommitted creation intent. Preserve both the old
    // session and intent on restart; the native history may only be reachable by this id.
    sessionsDb.createAppSession('retired-orphan', 'cursor', workspaceDir, 'Old');
    imModule.db.createSessionIntent({ sessionId: 'retired-orphan', connectionId: connCustom.connection_id,
      canonicalThreadKey: 'dm:TB:D_legacy:U2', botId: bot.botId });
    imModule.dispatcher.recoverAfterRestart();
    assert.equal(sessionsDb.getSessionById('retired-orphan')?.provider, 'cursor');
    assert.ok(imModule.db.listPendingSessionIntents().some((row) => row.session_id === 'retired-orphan'));

    // A legacy conversation remains bound to its owner: neither intake nor a queued
    // dispatch may auto-rotate it to the Bot's default engine.
    const retireMappedSession = () => getConnection()
      .prepare("UPDATE sessions SET provider = 'cursor' WHERE session_id = ?").run(newSession!.session_id);
    imModule.dispatcher.poke = (botId) => {
      retireMappedSession();
      poke(botId);
    };
    imModule.db.updateConnection(connCustom.connection_id, { modelMode: 'custom', customProvider: 'codex' });
    const last = await sendTo(connCustom.connection_id, 'TB', 'U2', ' /review-only');
    assert.ok(last.inboxId);
    await waitUntil(() => imModule.db.getInboxById(last.inboxId!)?.status === 'cancelled');
    assert.equal(imModule.db.getInboxById(last.inboxId!)?.error_code, 'PROVIDER_RETIRED');
    const denied = await sendTo(connCustom.connection_id, 'TB', 'U2', '新消息');
    assert.equal(denied.reason, 'PROVIDER_RETIRED');
    assert.equal(runtimeCalls.length, 5);
    assert.equal(imModule.db.getConversationByKey(connCustom.connection_id, 'dm:TB:D_TB:U2')?.session_id, newSession!.session_id);
  } finally {
    setBotSessionTurnHook(null);
    await imModule.shutdown();
    botsRuntime.shutdown();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
    await rm(tempDir, { recursive: true, force: true });
  }
});
