/**
 * Integration & unit tests for Bot IM Channels V1b enhancements:
 * 1. 1500ms throttled streaming preview (`post` -> `edit`) + final `target_message_ts`
 *    in-place overwrite + `message_not_found` fallback to fresh `postMessage`.
 * 2. L4 custom Markdown commands (`.claude/commands/*.md`) discovery, `$ARGUMENTS`/`$1`
 *    expansion, path-traversal rejection, and `allowSlashPassthrough: false` routing.
 * 3. `/btw` side questions (`supportsSideQuestions` gating + async `askSideQuestion` reply).
 * 4. Slack single-entry `/bot <cmd>` Slash Command normalization.
 * 5. `im.db` 7-day content redaction (keeping `idempotency_key`) + 30-day metadata purge
 *    without touching `needs_reconciliation`.
 * 6. Reconciliation & failed outbox review/acknowledge persistence helpers.
 */

import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import { createCommandsService } from '@/modules/commands/index.js';
import {
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';
import { setBotSessionTurnHook } from '@/modules/websocket/index.js';
import type { AnyRecord, LLMProvider } from '@/shared/types.js';

import { createImCommandRouter } from '../im-command-router.service.js';
import { normalizeSlackBotSlashCommandText } from '../im-connection-manager.service.js';
import type {
  ImOutboundEditInput,
  ImOutboundSendInput,
  ImOutboundSendResult,
  ImReactionInput,
} from '../im-connection-manager.service.js';
import { createImDatabaseService } from '../im-database.service.js';
import { createImTurnTextAccumulator } from '../im-dispatcher.service.js';
import { createImChannelsModule } from '../index.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

test('normalizeSlackBotSlashCommandText maps /bot <cmd> inputs cleanly', () => {
  assert.equal(normalizeSlackBotSlashCommandText(''), '/help');
  assert.equal(normalizeSlackBotSlashCommandText('   '), '/help');
  assert.equal(normalizeSlackBotSlashCommandText('status'), '/status');
  assert.equal(normalizeSlackBotSlashCommandText('commit fix login'), '/commit fix login');
  assert.equal(normalizeSlackBotSlashCommandText('/new'), '/new');
  assert.equal(normalizeSlackBotSlashCommandText('!stop'), '!stop');
});

test('createImTurnTextAccumulator aggregates stream_delta across Codex, Claude, and ZCode/Antigravity without duplication', () => {
  // 1. Codex pattern: preamble text -> stream_delta chunks -> finalized text
  const codexAcc = createImTurnTextAccumulator();
  codexAcc.upsertFinalText('item-preamble', '我会分五节展开。');
  codexAcc.appendStreamDelta('## 1. HTTP/1.1\n');
  assert.equal(codexAcc.getAggregatedText(), '我会分五节展开。\n\n## 1. HTTP/1.1');
  codexAcc.appendStreamDelta('持久连接与管线化。');
  assert.equal(codexAcc.getAggregatedText(), '我会分五节展开。\n\n## 1. HTTP/1.1\n持久连接与管线化。');
  codexAcc.upsertFinalText('item-essay', '## 1. HTTP/1.1\n持久连接与管线化。');
  assert.equal(codexAcc.getAggregatedText(), '我会分五节展开。\n\n## 1. HTTP/1.1\n持久连接与管线化。');

  // 2. Claude/OpenCode pattern: stream_delta -> stream_end -> finalized text
  const claudeAcc = createImTurnTextAccumulator();
  claudeAcc.appendStreamDelta('Hello ');
  claudeAcc.appendStreamDelta('world');
  claudeAcc.endStreamSegment();
  claudeAcc.upsertFinalText('msg-1', 'Hello world');
  assert.equal(claudeAcc.getAggregatedText(), 'Hello world');

  // 3. ZCode/Antigravity pattern: stream_delta -> stream_end -> tool barrier -> stream_delta -> stream_end (no text rows)
  const agyAcc = createImTurnTextAccumulator();
  agyAcc.appendStreamDelta('Checking files...');
  agyAcc.endStreamSegment();
  agyAcc.markNonTextBarrier();
  agyAcc.appendStreamDelta('All done.');
  agyAcc.endStreamSegment();
  assert.equal(agyAcc.getAggregatedText(), 'Checking files...\n\nAll done.');

  // 4. drainCommitted respects minChars, clears flushed segments, and ignores late updates for flushed rowKeys
  const drainAcc = createImTurnTextAccumulator();
  drainAcc.upsertFinalText('short-1', '好的');
  drainAcc.markNonTextBarrier();
  assert.equal(drainAcc.drainCommitted({ minChars: 20 }), null);
  assert.equal(drainAcc.getAggregatedText(), '好的');
  drainAcc.upsertFinalText('long-1', '我先检查一下日志文件和相关配置，确认具体原因。');
  drainAcc.markNonTextBarrier();
  assert.equal(drainAcc.drainCommitted({ minChars: 20 }), '好的\n\n我先检查一下日志文件和相关配置，确认具体原因。');
  assert.equal(drainAcc.getAggregatedText(), '');
  assert.equal(drainAcc.upsertFinalText('long-1', '迟到的重复更新'), false);
  assert.equal(drainAcc.getAggregatedText(), '');
});

test('L4 custom Markdown command discovery, $ARGUMENTS/$1 expansion, and path-traversal guard', async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-l4-cmds-'));
  const fakeHome = path.join(tempRoot, 'home');
  const projectDir = path.join(tempRoot, 'project');
  const projectCmdDir = path.join(projectDir, '.claude', 'commands');
  const userCmdDir = path.join(fakeHome, '.claude', 'commands');
  await fsp.mkdir(projectCmdDir, { recursive: true });
  await fsp.mkdir(userCmdDir, { recursive: true });

  await fsp.writeFile(
    path.join(projectCmdDir, 'deploy-check.md'),
    '---\ndescription: Run deploy checklist\n---\nVerify $1 with notes: $ARGUMENTS\n',
    'utf8',
  );
  await fsp.writeFile(
    path.join(tempRoot, 'secret.md'),
    'TOP SECRET',
    'utf8',
  );

  try {
    const cmdService = createCommandsService({
      fileSystem: fsp,
      homeDirectory: () => fakeHome,
    });

    const listed = await cmdService.listCustomCommands(projectDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.name, '/deploy-check');

    // Path traversal outside .claude/commands is rejected.
    await assert.rejects(
      () => cmdService.expandCustomCommand({
        commandPath: path.join(tempRoot, 'secret.md'),
        rawArgs: 'prod',
        projectPath: projectDir,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'COMMAND_ACCESS_DENIED',
    );

    // Command router routes ` /deploy-check prod now` as L4 expanded prompt (not raw slash passthrough).
    const router = createImCommandRouter({
      listProviderSkills: async () => [],
      listCustomCommands: async (ws) => cmdService.listCustomCommands(ws),
      expandCustomCommand: async (input) => cmdService.expandCustomCommand(input),
      getProviderCapabilities: () => ({
        supportsCompaction: true,
        supportsContextClearing: true,
        supportsSideQuestions: true,
      }),
    });

    const routed = await router.route({
      rawText: ' /deploy-check prod now',
      provider: 'claude',
      workspacePath: projectDir,
    });
    assert.equal(routed.kind, 'custom_command_expanded');
    if (routed.kind === 'custom_command_expanded') {
      assert.equal(routed.commandName, '/deploy-check');
      assert.equal(routed.expandedPrompt, 'Verify prod with notes: prod now');
    }
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test('/btw routing enforces supportsSideQuestions and requires non-empty question', async () => {
  const supportedRouter = createImCommandRouter({
    listProviderSkills: async () => [],
    listCustomCommands: async () => [],
    getProviderCapabilities: () => ({
      supportsCompaction: true,
      supportsContextClearing: true,
      supportsSideQuestions: true,
    }),
  });

  const emptyBtw = await supportedRouter.route({
    rawText: ' /btw   ',
    provider: 'claude',
    workspacePath: '/tmp',
  });
  assert.equal(emptyBtw.kind, 'web_only');

  const okBtw = await supportedRouter.route({
    rawText: ' /btw Where is auth middleware?',
    provider: 'claude',
    workspacePath: '/tmp',
  });
  assert.deepEqual(okBtw, {
    kind: 'side_question',
    question: 'Where is auth middleware?',
  });

  const unsupportedRouter = createImCommandRouter({
    listProviderSkills: async () => [],
    listCustomCommands: async () => [],
    getProviderCapabilities: () => ({
      supportsCompaction: false,
      supportsContextClearing: false,
      supportsSideQuestions: false,
    }),
  });
  const unsupportedBtw = await unsupportedRouter.route({
    rawText: '!btw quick check',
    provider: 'zcode',
    workspacePath: '/tmp',
  });
  assert.equal(unsupportedBtw.kind, 'web_only');
});

test('im.db purgeRetentionData redacts content at 7d while keeping idempotency_key, purges at 30d, and preserves needs_reconciliation', async () => {
  const prevDb = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);

  try {
    const conn = db.createConnection({
      platform: 'slack',
      displayName: 'Retention Test',
      externalInstallationId: 'T1:A1',
      workspaceId: 'T1',
      botId: 'bot-1',
      credentialRef: 'ref-1',
      credentialMask: 'mask',
    });

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // 1. 10-day-old completed inbox + sent outbox -> content redacted, idempotency_key preserved
    const tenDayInbox = db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'slack:T1:evt-10d',
      workspaceId: 'T1',
      channelId: 'D1',
      replyThreadTs: null,
      externalUserId: 'U1',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T1:D1:U1',
      botId: 'bot-1',
      promptText: 'Sensitive 10d prompt',
      configVersionAtAccept: 1,
      expiresAt: now + 60_000,
    }).row;
    db.markInboxTerminal(tenDayInbox.inbox_id, 'completed');
    const tenDayOutbox = db.enqueueOutboxIdempotent({
      inboxId: tenDayInbox.inbox_id,
      connectionId: conn.connection_id,
      segmentKey: 'final:0',
      channelId: 'D1',
      threadTs: null,
      contentMarkdown: 'Sensitive 10d reply',
    }).row;
    db.markOutboxSent(tenDayOutbox.outbox_id, '1700.1');

    // 2. 35-day-old completed inbox -> deleted completely
    const oldInbox = db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'slack:T1:evt-35d',
      workspaceId: 'T1',
      channelId: 'D1',
      replyThreadTs: null,
      externalUserId: 'U1',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T1:D1:U1',
      botId: 'bot-1',
      promptText: 'Very old prompt',
      configVersionAtAccept: 1,
      expiresAt: now + 60_000,
    }).row;
    db.markInboxTerminal(oldInbox.inbox_id, 'completed');

    // 3. 35-day-old needs_reconciliation inbox -> NEVER auto-redacted or deleted
    const recInbox = db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'slack:T1:evt-rec',
      workspaceId: 'T1',
      channelId: 'D1',
      replyThreadTs: null,
      externalUserId: 'U1',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T1:D1:U1',
      botId: 'bot-1',
      promptText: 'Mid-run crash prompt',
      configVersionAtAccept: 1,
      expiresAt: now + 60_000,
    }).row;
    db.markInboxTerminal(recInbox.inbox_id, 'needs_reconciliation', 'PROCESS_RESTARTED_MID_RUN', 'restarted');

    // 4. Failed permanent outbox -> listed in issues and acknowledgeable
    const failOutbox = db.enqueueOutboxIdempotent({
      inboxId: recInbox.inbox_id,
      connectionId: conn.connection_id,
      segmentKey: 'terminal_notice',
      channelId: 'D1',
      threadTs: null,
      contentMarkdown: 'Failed notice',
    }).row;
    db.markOutboxFailedPermanent(failOutbox.outbox_id, 'channel_not_found');

    // Backdate timestamps by simulating `now` 10d / 35d in the future via two retention runs:
    // First test 10d window on tenDayInbox by running purgeRetentionData at now + 10d with custom windows.
    // To test both 10d and 35d accurately against the same `now`, use custom thresholds:
    const stats10d = db.purgeRetentionData(now + 10 * dayMs);
    assert.equal(stats10d.redactedInboxCount, 2); // tenDayInbox + oldInbox (recInbox untouched)
    assert.equal(stats10d.redactedOutboxCount, 1); // tenDayOutbox (failOutbox untouched)
    assert.equal(stats10d.deletedInboxCount, 0);

    // Content is redacted, but duplicate event replay is STILL deduplicated!
    assert.equal(db.getInboxById(tenDayInbox.inbox_id)?.prompt_text, null);
    const replay = db.insertInboxIdempotent({
      connectionId: conn.connection_id,
      idempotencyKey: 'slack:T1:evt-10d',
      workspaceId: 'T1',
      channelId: 'D1',
      replyThreadTs: null,
      externalUserId: 'U1',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T1:D1:U1',
      botId: 'bot-1',
      promptText: 'Replayed',
      configVersionAtAccept: 1,
      expiresAt: now + 60_000,
    });
    assert.equal(replay.inserted, false);

    // At 35d, terminal rows are deleted, while `needs_reconciliation` & `failed_permanent` remain for admin review.
    const stats35d = db.purgeRetentionData(now + 35 * dayMs);
    assert.equal(stats35d.deletedInboxCount, 2);
    assert.equal(stats35d.deletedOutboxCount, 1);

    const issues = db.listIssuesByConnectionId(conn.connection_id);
    assert.equal(issues.reconciliationInbox.length, 1);
    assert.equal(issues.reconciliationInbox[0]?.inbox_id, recInbox.inbox_id);
    assert.equal(issues.failedOutbox.length, 1);
    assert.equal(issues.failedOutbox[0]?.outbox_id, failOutbox.outbox_id);

    // Admin acknowledges both issues.
    assert.ok(db.acknowledgeReconciliationInbox(conn.connection_id, recInbox.inbox_id));
    assert.equal(db.acknowledgeFailedOutbox(conn.connection_id, failOutbox.outbox_id), true);
    const afterAck = db.listIssuesByConnectionId(conn.connection_id);
    assert.equal(afterAck.reconciliationInbox.length, 0);
    assert.equal(afterAck.failedOutbox.length, 0);
  } finally {
    db.close();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
  }
});

test('streaming preview posts, edits, overwrites in-place at completion, and falls back on message_not_found + /btw answers', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-v1b-stream-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  await fsp.mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const createdUser = userDb.createUser('v1b-admin', 'hash');
  const userId = Number(createdUser.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'V1b Workspace');
  assert.ok(projectRes.project);
  const projectPath = projectRes.project.project_path;
  const bot = botsService.createBot({
    projectPath,
    slug: 'v1b-bot',
    name: 'V1b Bot',
    defaultProvider: 'claude',
    permissionMode: 'acceptEdits',
  });

  const posts: ImOutboundSendInput[] = [];
  const edits: ImOutboundEditInput[] = [];
  const addedReactions: ImReactionInput[] = [];
  const removedReactions: ImReactionInput[] = [];
  let failNextEditNotFound = false;
  let simulateFailureAndApproval = false;
  let postSeq = 0;

  const sideQuestionsAsked: string[] = [];
  const fakeRuntime = {
    hasRuntime: () => true,
    run: async (
      provider: LLMProvider,
      _command: string,
      _opts: AnyRecord,
      writer: { send: (msg: unknown) => void },
    ) => {
      if (simulateFailureAndApproval) {
        writer.send({
          kind: 'permission_request',
          requestId: 'req-react-1',
          toolName: 'Bash',
          provider,
          timestamp: new Date().toISOString(),
        });
        return { terminalStatus: 'failed', error: 'Denied by test' };
      }
      writer.send({
        kind: 'text',
        role: 'assistant',
        provider,
        id: 'row-preamble',
        content: 'Preamble.',
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 30));
      writer.send({
        kind: 'stream_delta',
        role: 'assistant',
        provider,
        content: 'First streamed part ',
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 30));
      writer.send({
        kind: 'stream_delta',
        role: 'assistant',
        provider,
        content: '+ second streamed part',
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 30));
      writer.send({
        kind: 'text',
        role: 'assistant',
        provider,
        id: 'row-stream',
        content: 'First streamed part + second streamed part',
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    },
    abort: async () => true,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async (_provider: LLMProvider, req: { question: string }) => {
      sideQuestionsAsked.push(req.question);
      return { status: 'done' as const, answer: `Side answer for: ${req.question}` };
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
    previewThrottleMs: 20,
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
        posts.push(input);
        postSeq += 1;
        return { ok: true, messageTs: `1700.${postSeq}` };
      },
      editMessage: async (input): Promise<ImOutboundSendResult> => {
        edits.push(input);
        if (failNextEditNotFound && !input.markdown.includes('_✍️ 正在输入…_')) {
          failNextEditNotFound = false;
          return { ok: false, rateLimited: false, permanent: false, error: 'message_not_found' };
        }
        return { ok: true, messageTs: input.messageTs };
      },
      addReaction: async (input) => {
        addedReactions.push(input);
        return { ok: true };
      },
      removeReaction: async (input) => {
        removedReactions.push(input);
        return { ok: true };
      },
    }),
  });

  try {
    assert.equal((await imModule.startup()).ok, true);
    const saved = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-test-1234',
      appToken: 'xapp-test-5678',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'V1b Slack',
      externalInstallationId: 'T_V1B:A_V1B',
      workspaceId: 'T_V1B',
      botId: bot.botId,
      credentialRef: saved.credentialRef,
      credentialMask: saved.credentialMask,
      remotePermissionMode: 'default',
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_V1B',
      externalUserId: 'U_V1B',
      principalUserId: userId,
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    // 1. Streaming preview posts preview message and final:0 overwrites it via editMessage.
    const r1 = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_V1B',
      channelId: 'D_V1B',
      messageTs: '100.1',
      replyThreadTs: null,
      eventId: 'ev-stream-1',
      externalUserId: 'U_V1B',
      text: 'Stream something',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(r1.accepted, true);
    assert.ok(addedReactions.some((r) => r.messageTs === '100.1' && r.emoji === 'eyes'));

    // Duplicate replay must NOT emit a second eyes reaction.
    const reactionsBeforeDup = addedReactions.length;
    const dup = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_V1B',
      channelId: 'D_V1B',
      messageTs: '100.1',
      replyThreadTs: null,
      eventId: 'ev-stream-1',
      externalUserId: 'U_V1B',
      text: 'Stream something',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(dup.accepted, false);
    assert.equal(addedReactions.length, reactionsBeforeDup);
    const expectedFinal = 'Preamble.\n\nFirst streamed part + second streamed part';
    await waitUntil(() => edits.some((e) => e.markdown === expectedFinal));
    await waitUntil(() => addedReactions.some((r) => r.messageTs === '100.1' && r.emoji === 'ok_hand'));
    assert.ok(posts.some((p) => p.markdown.includes('_✍️ 正在输入…_')));
    // Verify progressive live preview edits occurred during stream_delta before completion.
    assert.ok(edits.some((e) => e.markdown.includes('First streamed part') && e.markdown.includes('_✍️ 正在输入…_')));
    assert.ok(edits.some((e) => e.messageTs === '1700.1' && e.markdown === expectedFinal));
    // Verify reaction lifecycle: eyes -> thinking_face -> ok_hand (with prior reactions removed).
    assert.deepEqual(
      addedReactions.filter((r) => r.messageTs === '100.1').map((r) => r.emoji),
      ['eyes', 'thinking_face', 'ok_hand'],
    );
    assert.deepEqual(
      removedReactions.filter((r) => r.messageTs === '100.1').map((r) => r.emoji),
      ['eyes', 'thinking_face'],
    );

    // 2. If final edit hits message_not_found, outbox clears target_message_ts and posts fresh.
    const postsBefore = posts.length;
    failNextEditNotFound = true;
    const r2 = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_V1B',
      channelId: 'D_V1B',
      messageTs: '100.2',
      replyThreadTs: null,
      eventId: 'ev-stream-2',
      externalUserId: 'U_V1B',
      text: 'Stream with deleted preview',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(r2.accepted, true);
    await waitUntil(() => {
      void imModule.dispatcher.processOutboxOnce();
      return posts.slice(postsBefore).some((p) => p.markdown === expectedFinal);
    });

    // 3. /btw side question calls askSideQuestion and posts answer directly.
    const r3 = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_V1B',
      channelId: 'D_V1B',
      messageTs: '100.3',
      replyThreadTs: null,
      eventId: 'ev-btw-1',
      externalUserId: 'U_V1B',
      text: ' /btw Which port is used?',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(r3.accepted, true);
    assert.equal(r3.reason, 'side_question');
    await waitUntil(() => posts.some((p) => p.markdown.includes('Side answer for: Which port is used?')));
    await waitUntil(() => addedReactions.some((r) => r.messageTs === '100.3' && r.emoji === 'ok_hand'));
    assert.deepEqual(
      addedReactions.filter((r) => r.messageTs === '100.3').map((r) => r.emoji),
      ['eyes', 'thinking_face', 'ok_hand'],
    );
    assert.deepEqual(sideQuestionsAsked, ['Which port is used?']);

    // 4. Permission request transitions reaction to closed_lock_with_key, and failure transitions to x.
    simulateFailureAndApproval = true;
    const r4 = await imModule.conversationRouter.handleInboundEvent({
      connectionId: conn.connection_id,
      platform: 'slack',
      workspaceId: 'T_V1B',
      channelId: 'D_V1B',
      messageTs: '100.4',
      replyThreadTs: null,
      eventId: 'ev-fail-4',
      externalUserId: 'U_V1B',
      text: 'Run risky command',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    assert.equal(r4.accepted, true);
    await waitUntil(() => addedReactions.some((r) => r.messageTs === '100.4' && r.emoji === 'x'));
    assert.deepEqual(
      addedReactions.filter((r) => r.messageTs === '100.4').map((r) => r.emoji),
      ['eyes', 'thinking_face', 'closed_lock_with_key', 'x'],
    );
  } finally {
    await imModule.shutdown();
    setBotSessionTurnHook(null);
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
    // Suppress unused getConnection warning if any
    void getConnection;
  }
});
