import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  deleteOrArchiveProject,
  setProjectDeleteLifecycleHook,
} from '@/modules/projects/index.js';
import {
  isBotContextPollutedTitle,
  stripBotContextEnvelope,
  stripBotContextEnvelopeText,
  wrapWithBotContextEnvelope,
} from '@/shared/bot-context-envelope.js';
import type { BotWorkspaceMarkdownIndex } from '@/shared/types.js';

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import {
  botWorkspaceStore,
  getBotAgentsFilePath,
  getBotLedgerPath,
  getBotMemoryFilePath,
  getBotStateFilePath,
} from '../bot-workspace.store.js';
import { botsService, setBotDeactivationHook } from '../bots.service.js';
import {
  createWorkspaceMarkdownIndex,
  getBotWorkspaceIndexDbPath,
} from '../markdown-hybrid-index.service.js';

type TestEnv = {
  tempDir: string;
  projectPath: string;
  projectId: string;
  userId: number;
};

async function withIsolatedBotEnv(runTest: (env: TestEnv) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bots-svc-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const projectPath = path.join(tempDir, 'workspace-demo');
  mkdirSync(projectPath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  const user = userDb.createUser('bot-tester', 'hash-placeholder');
  const createdProject = projectsDb.createProjectPath(projectPath, 'Workspace Demo');
  assert.ok(createdProject.project);

  try {
    await runTest({
      tempDir,
      projectPath: createdProject.project.project_path,
      projectId: createdProject.project.project_id,
      userId: Number(user.id),
    });
  } finally {
    setBotDeactivationHook(null);
    setProjectDeleteLifecycleHook(null);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

test('relative paths and symlinks cannot rebind an active or archived Bot workspace', async () => {
  await withIsolatedBotEnv(async ({ projectPath, tempDir }) => {
    const link = path.join(tempDir, 'alias');
    symlinkSync(projectPath, link, 'junction');
    const bot = botsService.createBot({ projectPath: path.relative(process.cwd(), projectPath), name: 'First' });
    assert.equal(bot.projectPath, projectPath);
    for (const alias of [projectPath, link]) {
      assert.throws(
        () => botsService.createBot({ projectPath: alias, name: 'Second' }),
        { code: 'BOT_PROJECT_CONFLICT' },
      );
      if (alias === projectPath) await botsService.archiveBot(bot.botId);
    }
  });
});

test('a broken archived workspace does not prevent binding another directory', async () => {
  await withIsolatedBotEnv(async ({ tempDir, projectPath }) => {
    const parent = path.join(tempDir, 'detached');
    const child = path.join(parent, 'old');
    mkdirSync(child, { recursive: true });
    const bot = botsService.createBot({ projectPath: child, name: 'Old' });
    await botsService.archiveBot(bot.botId);
    await rm(parent, { recursive: true });
    writeFileSync(parent, 'offline');
    assert.equal(botsService.createBot({ projectPath, name: 'New' }).projectPath, projectPath);
  });
});

test('createBot enforces 1 workspace <-> 1 Bot, defaults to zcode + acceptEdits, and requires explicit confirmation for bypassPermissions', async () => {
  await withIsolatedBotEnv(({ tempDir, projectPath }) => {
    const releaseBot = botsService.createBot({
      projectPath,
      slug: 'release-check',
      name: '发布检查',
      soulPrompt: '负责发布前回归验证与阻塞跟踪。',
    });

    assert.equal(releaseBot.defaultProvider, 'zcode');
    assert.equal(releaseBot.permissionMode, 'acceptEdits');
    assert.equal(releaseBot.status, 'active');
    assert.deepEqual(releaseBot.workingState, {
      activeGoals: [],
      blockers: [],
      nextWakeupNote: '',
    });

    // Creating a second Bot in the same workspace is rejected (`1 workspace <-> 1 Bot`).
    assert.throws(
      () => botsService.createBot({ projectPath, slug: 'test-patrol', name: '重复目录 Bot' }),
      (error: unknown) => (error as { code?: string }).code === 'BOT_PROJECT_CONFLICT',
    );

    // Distinct workspace directories each host their own Bot independently.
    const secondProjectPath = path.join(tempDir, 'workspace-patrol');
    projectsDb.createProjectPath(secondProjectPath, 'Patrol Workspace');
    const testBot = botsService.createBot({
      projectPath: secondProjectPath,
      slug: 'test-patrol',
      name: '测试巡检',
      defaultProvider: 'claude',
      permissionMode: 'acceptEdits',
    });
    assert.equal(testBot.defaultProvider, 'claude');
    assert.equal(testBot.permissionMode, 'acceptEdits');
    assert.equal(botsService.listBotsByProject(projectPath).length, 1);
    assert.equal(botsService.listBotsByProject(secondProjectPath).length, 1);

    // Non-coordinator providers are rejected.
    const thirdProjectPath = path.join(tempDir, 'workspace-elevated');
    projectsDb.createProjectPath(thirdProjectPath, 'Elevated Workspace');
    assert.throws(
      () => botsService.createBot({
        projectPath: thirdProjectPath,
        slug: 'bad-provider',
        name: 'Bad',
        defaultProvider: 'unknown-coordinator' as never,
      }),
      (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_BOT_PROVIDER',
    );

    // Unattended bypassPermissions requires explicit per-Bot opt-in.
    assert.throws(
      () => botsService.createBot({
        projectPath: thirdProjectPath,
        slug: 'unconfirmed-yolo',
        name: 'Unconfirmed',
        permissionMode: 'bypassPermissions',
      }),
      (error: unknown) => (error as { code?: string }).code === 'BOT_ELEVATED_PERMISSION_CONFIRMATION_REQUIRED',
    );

    const elevatedBot = botsService.createBot({
      projectPath: thirdProjectPath,
      slug: 'confirmed-yolo',
      name: 'Confirmed Elevated',
      permissionMode: 'bypassPermissions',
      allowUnattendedElevation: true,
    });
    assert.equal(elevatedBot.permissionMode, 'bypassPermissions');

    // Upgrading an existing Bot to bypassPermissions also requires explicit opt-in.
    assert.throws(
      () => botsService.updateBot(releaseBot.botId, { permissionMode: 'bypassPermissions' }),
      (error: unknown) => (error as { code?: string }).code === 'BOT_ELEVATED_PERMISSION_CONFIRMATION_REQUIRED',
    );
    const upgraded = botsService.updateBot(releaseBot.botId, {
      permissionMode: 'bypassPermissions',
      allowUnattendedElevation: true,
    });
    assert.equal(upgraded.permissionMode, 'bypassPermissions');
  });
});

test('patchWorkingState enforces 2048-byte UTF-8 ceiling and preserves existing state on rejection', async () => {
  await withIsolatedBotEnv(({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      slug: 'state-bot',
      name: '工作台测试',
    });

    const patched = botsService.patchWorkingState(bot.botId, {
      activeGoals: ['  验证迁移脚本  ', ''],
      blockers: ['等待 CI 结果'],
      nextWakeupNote: '  明日 9 点复查  ',
    });

    assert.deepEqual(patched.workingState, {
      activeGoals: ['验证迁移脚本'],
      blockers: ['等待 CI 结果'],
      nextWakeupNote: '明日 9 点复查',
    });

    // Multibyte UTF-8 characters (> 2048 bytes) must be rejected without mutating saved state.
    const oversizedNote = '阻'.repeat(700); // 700 * 3 = 2100 UTF-8 bytes
    assert.throws(
      () => botsService.patchWorkingState(bot.botId, { nextWakeupNote: oversizedNote }),
      (error: unknown) => (error as { code?: string }).code === 'BOT_WORKING_STATE_TOO_LARGE',
    );

    const reloaded = botsService.getBotById(bot.botId);
    assert.deepEqual(reloaded?.workingState, patched.workingState);
  });
});

test('archiveBot disables bound scheduled jobs, enforces read-only workbench & memory, and resumeBot restores without re-enabling schedules', async () => {
  await withIsolatedBotEnv(async ({ projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const bot = botsService.createBot({
      projectPath,
      slug: 'release-bot',
      name: '发布助手',
    });

    sessionsDb.createAppSession('sess-bot-1', 'zcode', projectPath, 'Bot chat');
    sessionsDb.setSessionBotId('sess-bot-1', bot.botId);

    const job = scheduledJobsDb.create({
      userId,
      name: '每日发布巡检',
      provider: 'zcode',
      projectPath,
      sessionId: 'sess-bot-1',
      sessionMode: 'reuse',
      rotateAfterDays: 7,
      prompt: '检查发布阻塞项',
      options: {},
      cronExpression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
      botId: bot.botId,
    });

    const retained = await memory.retain({
      botId: bot.botId,
      tier: 'semantic',
      category: 'decision',
      content: '发布前必须运行 database migration 集成测试',
      sourceSessionId: 'sess-bot-1',
    });

    const deactivatedEvents: Array<{ botId: string; reason: string }> = [];
    setBotDeactivationHook((botId, reason) => {
      deactivatedEvents.push({ botId, reason });
    });

    const archived = await botsService.archiveBot(bot.botId);
    assert.equal(archived.bot.status, 'archived');
    assert.equal(archived.disabledJobCount, 1);
    assert.deepEqual(deactivatedEvents, [{ botId: bot.botId, reason: 'archived' }]);
    assert.equal(botsService.listBotsByProject(projectPath).length, 0);
    assert.equal(botsService.listBotsByProject(projectPath, { includeArchived: true }).length, 1);

    assert.throws(
      () => botsService.createBot({ projectPath, name: 'Second Bot' }),
      (error: unknown) => (error as { code?: string }).code === 'BOT_PROJECT_CONFLICT',
    );
    assert.throws(
      () => getConnection().prepare(
        "INSERT INTO bots (bot_id, project_path, slug, name) VALUES ('other', ?, 'other', 'Other')",
      ).run(projectPath),
      /UNIQUE constraint failed: bots.project_path/,
    );

    // Scheduled job is disabled but NOT deleted; session binding and ledger remain intact.
    const jobAfterArchive = scheduledJobsDb.getById(userId, job.id);
    assert.ok(jobAfterArchive);
    assert.equal(jobAfterArchive.enabled, 0);
    assert.equal(sessionsDb.getSessionById('sess-bot-1')?.bot_id, bot.botId);
    assert.equal(existsSync(getBotLedgerPath(projectPath)), true);

    // Archived Bot stays readable, but working state & memory writes are strictly rejected (409 BOT_INACTIVE).
    const historyWhileArchived = await botsService.listBotMemory(bot.botId, {}, memory);
    assert.equal(historyWhileArchived.total, 1);

    assert.throws(
      () => botsService.patchWorkingState(bot.botId, { blockers: ['归档期不应可写'] }),
      (error: unknown) => {
        const err = error as { code?: string; statusCode?: number };
        return err.code === 'BOT_INACTIVE' && err.statusCode === 409;
      },
    );
    assert.throws(
      () => botsService.updateBot(bot.botId, { name: '归档期不应改名' }),
      (error: unknown) => {
        const err = error as { code?: string; statusCode?: number };
        return err.code === 'BOT_INACTIVE' && err.statusCode === 409;
      },
    );
    assert.throws(
      () => botsService.updateBot(bot.botId, { workingState: { activeGoals: ['归档期不应可写'] } }),
      (error: unknown) => {
        const err = error as { code?: string; statusCode?: number };
        return err.code === 'BOT_INACTIVE' && err.statusCode === 409;
      },
    );
    await assert.rejects(
      () => botsService.invalidateBotMemory(bot.botId, retained.record.recordId, {}, memory),
      (error: unknown) => {
        const err = error as { code?: string; statusCode?: number };
        return err.code === 'BOT_INACTIVE' && err.statusCode === 409;
      },
    );

    // Restoring reactivates the Bot without auto-re-enabling disabled scheduled jobs, and re-enables writes.
    const resumed = botsService.resumeBot(bot.botId);
    assert.equal(resumed.status, 'active');
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);
    const patchedAfterRestore = botsService.patchWorkingState(bot.botId, { nextWakeupNote: '恢复后可写' });
    assert.equal(patchedAfterRestore.workingState.nextWakeupNote, '恢复后可写');
    const invalidatedAfterRestore = await botsService.invalidateBotMemory(
      bot.botId,
      retained.record.recordId,
      {},
      memory,
    );
    assert.equal(invalidatedAfterRestore.targetRecordId, retained.record.recordId);

    memory.close();
  });
});

test('project soft-archive preserves bots & workspace ledger while disabling jobs; force-delete removes bots & jobs while keeping workspace files intact', async () => {
  await withIsolatedBotEnv(async ({ projectId, projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const deactivatedEvents: Array<{ botId: string; reason: string }> = [];
    setBotDeactivationHook((botId, reason) => {
      deactivatedEvents.push({ botId, reason });
    });
    setProjectDeleteLifecycleHook(botsService.createProjectDeleteLifecycleHook(memory));

    const bot = botsService.createBot({
      projectPath,
      slug: 'patrol-bot',
      name: '巡检助手',
    });
    const job = scheduledJobsDb.create({
      userId,
      name: '巡检任务',
      provider: 'zcode',
      projectPath,
      sessionId: null,
      sessionMode: 'new',
      rotateAfterDays: null,
      prompt: '巡检测试',
      options: {},
      cronExpression: '0 10 * * *',
      timezone: 'Asia/Shanghai',
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
      botId: bot.botId,
    });

    await memory.retain({
      botId: bot.botId,
      tier: 'episodic',
      category: 'observation',
      content: '上次巡检全部通过',
    });

    const ledgerPath = getBotLedgerPath(projectPath);
    assert.equal(existsSync(ledgerPath), true);

    // 1) Soft archive (force = false): disables scheduled jobs, keeps bot rows and workspace ledger.
    await deleteOrArchiveProject(projectId, false);
    assert.equal(projectsDb.getProjectById(projectId)?.isArchived, 1);
    assert.ok(botsService.getBotById(bot.botId));
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);
    assert.equal(existsSync(ledgerPath), true);
    assert.deepEqual(deactivatedEvents, [{ botId: bot.botId, reason: 'project_archived' }]);

    // 2) Force delete (force = true): removes scheduled jobs & cascades bots row, leaving user workspace files untouched.
    await deleteOrArchiveProject(projectId, true);
    assert.equal(projectsDb.getProjectById(projectId), null);
    assert.equal(botsService.getBotById(bot.botId), null);
    assert.equal(scheduledJobsDb.getById(userId, job.id), null);
    assert.equal(existsSync(ledgerPath), true);
    assert.deepEqual(deactivatedEvents, [
      { botId: bot.botId, reason: 'project_archived' },
      { botId: bot.botId, reason: 'project_force_deleted' },
    ]);

    memory.close();
  });
});

test('project force-delete failure before DB commit rolls back cleanly and preserves surviving Bot memory', async () => {
  await withIsolatedBotEnv(async ({ projectId, projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    setProjectDeleteLifecycleHook(botsService.createProjectDeleteLifecycleHook(memory));

    const bot = botsService.createBot({
      projectPath,
      slug: 'surviving-bot',
      name: '存活回归 Bot',
    });
    const job = scheduledJobsDb.create({
      userId,
      name: '存活定时任务',
      provider: 'zcode',
      projectPath,
      sessionId: null,
      sessionMode: 'new',
      rotateAfterDays: null,
      prompt: '检查状态',
      options: {},
      cronExpression: '0 10 * * *',
      timezone: 'Asia/Shanghai',
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
      botId: bot.botId,
    });

    await memory.retain({
      botId: bot.botId,
      tier: 'semantic',
      category: 'decision',
      content: 'SURVIVING_MEMORY_FACT: 项目删除失败后不得清空存活 Bot 记忆',
      importance: 5,
    });

    // Inject a SQLite failure right before deleting the project row.
    getConnection().exec(`
      CREATE TRIGGER fail_project_delete_for_test
      BEFORE DELETE ON projects
      BEGIN
        SELECT RAISE(ABORT, 'simulated project row delete failure');
      END;
    `);

    await assert.rejects(
      () => deleteOrArchiveProject(projectId, true),
      /simulated project row delete failure/,
    );

    // The entire DB transaction rolled back: project, Bot, job, and workspace ledger still exist.
    assert.ok(projectsDb.getProjectById(projectId));
    assert.ok(botsService.getBotById(bot.botId));
    assert.ok(scheduledJobsDb.getById(userId, job.id));
    assert.equal(existsSync(getBotLedgerPath(projectPath)), true);

    closeConnection();
    await initializeDatabase();
    const restartedMemory = createBotMemoryManager({ externalProviders: [] });

    assert.ok(projectsDb.getProjectById(projectId));
    assert.ok(botsService.getBotById(bot.botId));
    assert.equal(existsSync(getBotLedgerPath(projectPath)), true);

    const recalled = await restartedMemory.recall({
      botId: bot.botId,
      query: 'SURVIVING_MEMORY_FACT',
    });
    assert.equal(recalled.length, 1);
    assert.match(recalled[0]?.content ?? '', /SURVIVING_MEMORY_FACT/);

    getConnection().exec('DROP TRIGGER IF EXISTS fail_project_delete_for_test');
    restartedMemory.close();
    memory.close();
  });
});

test('bot context envelope stripping requires botId/botName/mode attributes and never strips user-typed [CloudCLI Bot Context] text', () => {
  const wrapped = wrapWithBotContextEnvelope({
    botId: 'bot-release',
    botName: '发布检查',
    mode: 'interactive',
    contextBody: 'L0 instructions here',
    userPrompt: '请核对迁移脚本',
  });
  const parsed = stripBotContextEnvelope(wrapped);
  assert.ok(parsed);
  assert.equal(parsed.strippedText, '请核对迁移脚本');
  assert.deepEqual(parsed.badge, {
    botId: 'bot-release',
    botName: '发布检查',
    mode: 'interactive',
    contextBody: 'L0 instructions here',
  });
  assert.equal(stripBotContextEnvelopeText(wrapped), '请核对迁移脚本');

  // P2 `mode=recall` envelope round-trips cleanly into `badge.mode === 'recall'` with body preserved.
  const wrappedRecall = wrapWithBotContextEnvelope({
    botId: 'bot-release',
    botName: '发布检查',
    mode: 'recall',
    contextBody: 'Recalled Workspace Memories for this turn:\n- 网关限流突发桶容量设为 200',
    userPrompt: '那网关限流突发桶应该设多少？',
  });
  const parsedRecall = stripBotContextEnvelope(wrappedRecall);
  assert.ok(parsedRecall, 'expected stripBotContextEnvelope to parse mode=recall');
  assert.equal(parsedRecall.strippedText, '那网关限流突发桶应该设多少？');
  assert.deepEqual(parsedRecall.badge, {
    botId: 'bot-release',
    botName: '发布检查',
    mode: 'recall',
    contextBody: 'Recalled Workspace Memories for this turn:\n- 网关限流突发桶容量设为 200',
  });
  assert.equal(stripBotContextEnvelopeText(wrappedRecall), '那网关限流突发桶应该设多少？');

  // Escaped closing markers inside contextBody are unescaped cleanly when stripped.
  const wrappedEscaped = wrapWithBotContextEnvelope({
    botId: 'bot-release',
    botName: '发布检查',
    mode: 'interactive',
    contextBody: 'Note mentioning [/CloudCLI Bot Context] inside body',
    userPrompt: '正文内容',
  });
  const parsedEscaped = stripBotContextEnvelope(wrappedEscaped);
  assert.equal(parsedEscaped?.strippedText, '正文内容');
  assert.equal(parsedEscaped?.badge.contextBody, 'Note mentioning [/CloudCLI Bot Context] inside body');

  // Plain user message starting with `[CloudCLI Bot Context]` without structured attributes must stay untouched.
  const userTypedBlock = '[CloudCLI Bot Context]\n这是用户手打的笔记\n[/CloudCLI Bot Context]\n\n请帮我总结';
  assert.equal(stripBotContextEnvelope(userTypedBlock), null);
  assert.equal(stripBotContextEnvelopeText(userTypedBlock), userTypedBlock);

  const userTypedPrefix = '[CloudCLI Bot Context] 为什么这里有个标签？';
  assert.equal(stripBotContextEnvelope(userTypedPrefix), null);
  assert.equal(stripBotContextEnvelopeText(userTypedPrefix), userTypedPrefix);

  // Polluted generated titles summarizing the envelope must be detected, while normal titles pass.
  assert.equal(isBotContextPollutedTitle('CloudCLI 机器人阿菲上下文问候'), true);
  assert.equal(isBotContextPollutedTitle('CloudCLI Bot Context Greeting'), true);
  assert.equal(isBotContextPollutedTitle('使用 bot_memory_retain 保存记忆'), true);
  assert.equal(isBotContextPollutedTitle('调用 bot_memory_invalidate 作废旧记忆'), true);
  assert.equal(isBotContextPollutedTitle('排查登录重定向异常'), false);
  assert.equal(isBotContextPollutedTitle('重构 Bot 创建弹窗交互'), false);
});

test('createBot generates a fallback ASCII slug for pure non-ASCII names and leaves new empty sessions untitled', async () => {
  await withIsolatedBotEnv(async ({ tempDir, projectPath }) => {
    const chineseBot = botsService.createBot({
      projectPath,
      name: '阿菲',
    });
    assert.match(chineseBot.slug, /^bot-[0-9a-f]{8}$/);
    assert.equal(chineseBot.name, '阿菲');

    // Explicit invalid slug still fails validation on a free workspace.
    const otherProjectPath = path.join(tempDir, 'workspace-invalid-slug');
    projectsDb.createProjectPath(otherProjectPath, 'Invalid Slug Workspace');
    assert.throws(
      () => botsService.createBot({ projectPath: otherProjectPath, name: '阿菲二号', slug: '纯中文标识' }),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_BOT_SLUG',
    );

    // Opening a new Bot session without initialMessage must not stamp bot.name onto every session,
    // and must return the Bot's permissionMode on creation and the session's persisted permissionMode on reuse.
    const opened = await botsService.openOrCreateBotSession(chineseBot.botId, { reuseLatest: false });
    assert.notEqual(opened.sessionName, '阿菲');
    assert.equal(opened.sessionName, 'Untitled Session');
    assert.equal(opened.permissionMode, 'acceptEdits');
    assert.equal(opened.reused, false);

    sessionsDb.setSessionPermissionMode(opened.sessionId, 'plan');
    const reused = await botsService.openOrCreateBotSession(chineseBot.botId, { reuseLatest: true });
    assert.equal(reused.sessionId, opened.sessionId);
    assert.equal(reused.reused, true);
    assert.equal(reused.permissionMode, 'plan');

    // Applying a soulPrompt proposal automatically prunes pending persona-confirmation blockers
    // while keeping unrelated operational blockers intact.
    botsService.patchWorkingState(chineseBot.botId, {
      blockers: [
        'L0 soulPrompt 草案卡片待老大在界面点确认；确认前人格只靠记忆层按需召回',
        '等待 CI 镜像构建完成',
      ],
    });
    const afterApply = botsService.updateBot(chineseBot.botId, {
      soulPrompt: '新角色人设与规范已确认。',
    });
    assert.deepEqual(afterApply.workingState.blockers, ['等待 CI 镜像构建完成']);
  });
});

test('dedicated Bot workspace initializes AGENTS.md, MEMORY.md, read-only .bot/STATE.md export, git exclude, and keeps DB authoritative for STATE.md', async () => {
  await withIsolatedBotEnv(async ({ tempDir }) => {
    const workspaceDir = path.join(tempDir, 'afei-workspace');
    mkdirSync(path.join(workspaceDir, '.git', 'info'), { recursive: true });
    projectsDb.createProjectPath(workspaceDir, 'afei-workspace');

    const bot = botsService.createBot({
      projectPath: workspaceDir,
      name: '阿菲',
      soulPrompt: '直接给结论，少说废话。',
      workingState: {
        activeGoals: ['初始化工作区模板'],
        blockers: ['等待确认配色'],
        nextWakeupNote: '明日 9 点检查进度',
      },
    });

    const agentsPath = getBotAgentsFilePath(workspaceDir);
    const memoryPath = getBotMemoryFilePath(workspaceDir);
    const statePath = getBotStateFilePath(workspaceDir);

    assert.equal(existsSync(agentsPath), true);
    assert.equal(existsSync(memoryPath), true);
    assert.equal(existsSync(statePath), true);
    assert.equal(existsSync(path.join(workspaceDir, '.bot', 'episodes')), true);
    assert.equal(existsSync(path.join(workspaceDir, '.bot', 'knowledge')), true);

    // Git info/exclude ignores `.bot/` so repository status stays clean.
    const excludeContent = readFileSync(path.join(workspaceDir, '.git', 'info', 'exclude'), 'utf8');
    assert.match(excludeContent, /^\.bot\/$/m);

    assert.match(readFileSync(agentsPath, 'utf8'), /直接给结论，少说废话。/);
    const initialStateMd = readFileSync(statePath, 'utf8');
    assert.match(initialStateMd, /^<!-- AUTO-GENERATED by CloudCLI from auth\.db \(bot_agenda_items\)\./);
    assert.match(initialStateMd, /- \[ \] 初始化工作区模板/);

    // Editing AGENTS.md syncs back into Bot reads, while manual edits to .bot/STATE.md MUST NOT mutate auth.db.
    const updatedAgents = readFileSync(agentsPath, 'utf8').replace(
      '直接给结论，少说废话。',
      '直接给结论，优先跑单测。',
    );
    writeFileSync(agentsPath, updatedAgents, 'utf8');
    writeFileSync(
      statePath,
      [
        '# Workbench State — 阿菲',
        '',
        '## Active Goals',
        '- [x] 初始化工作区模板',
        '- [ ] 推进中期记忆归档',
        '',
        '## Blockers',
        '<!-- none -->',
        '',
        '## Next Wakeup Note',
        '复查自动整理触发条件',
        '',
      ].join('\n'),
      'utf8',
    );

    const hydrated = botsService.getBotById(bot.botId);
    assert.equal(hydrated?.soulPrompt, '直接给结论，优先跑单测。');
    assert.deepEqual(hydrated?.workingState, {
      activeGoals: ['初始化工作区模板'],
      blockers: ['等待确认配色'],
      nextWakeupNote: '明日 9 点检查进度',
    });

    // Updating via service writes back to AGENTS.md and overwrites .bot/STATE.md with the AUTO-GENERATED snapshot.
    botsService.updateBot(bot.botId, { soulPrompt: '保持精炼，代码变更先补测试。' });
    botsService.patchWorkingState(bot.botId, { blockers: ['等待发版窗口'] });
    assert.match(readFileSync(agentsPath, 'utf8'), /保持精炼，代码变更先补测试。/);
    const exportedStateMd = readFileSync(statePath, 'utf8');
    assert.match(exportedStateMd, /^<!-- AUTO-GENERATED by CloudCLI from auth\.db \(bot_agenda_items\)\./);
    assert.match(exportedStateMd, /- 等待发版窗口/);

    // Best-effort export: if .bot/STATE.md is unwritable (replaced with a directory), DB updates still commit.
    await rm(statePath, { force: true });
    mkdirSync(statePath, { recursive: true });
    const afterUnwritablePatch = botsService.patchWorkingState(bot.botId, {
      activeGoals: ['DB 优先写入不依赖 STATE.md'],
    });
    assert.deepEqual(afterUnwritablePatch.workingState.activeGoals, ['DB 优先写入不依赖 STATE.md']);
    assert.deepEqual(
      botsService.getBotById(bot.botId)?.workingState.activeGoals,
      ['DB 优先写入不依赖 STATE.md'],
    );
  });
});

test('P1-2: createBot rolls back DB on workspace init failure and listBots isolates broken workspaces', async () => {
  await withIsolatedBotEnv(async ({ tempDir }) => {
    const brokenDir = path.join(tempDir, 'broken-workspace');
    const healthyDir = path.join(tempDir, 'healthy-workspace');
    mkdirSync(brokenDir, { recursive: true });
    mkdirSync(healthyDir, { recursive: true });

    // Place a regular file named `.bot` inside brokenDir to trigger ENOTDIR.
    writeFileSync(path.join(brokenDir, '.bot'), 'not-a-directory', 'utf8');
    projectsDb.createProjectPath(brokenDir, 'Broken Workspace');
    projectsDb.createProjectPath(healthyDir, 'Healthy Workspace');

    // 1. Creating a Bot in brokenDir fails cleanly AND rolls back DB row so retry works after fixing disk.
    assert.throws(
      () => botsService.createBot({ projectPath: brokenDir, name: '受损目录 Bot' }),
      (error: unknown) => (error as { code?: string }).code === 'BOT_WORKSPACE_INIT_FAILED',
    );
    assert.equal(botsService.listBotsByProject(brokenDir).length, 0);

    // Fix the conflicting `.bot` file -> retry succeeds without BOT_PROJECT_CONFLICT!
    await rm(path.join(brokenDir, '.bot'), { force: true });
    const recoveredBot = botsService.createBot({ projectPath: brokenDir, name: '修复后 Bot' });
    const healthyBot = botsService.createBot({ projectPath: healthyDir, name: '健康 Bot' });

    // 2. Corrupting one Bot's `.bot` after creation isolates workspaceSyncError without breaking other Bots in list.
    await rm(path.join(brokenDir, '.bot'), { recursive: true, force: true });
    writeFileSync(path.join(brokenDir, '.bot'), 'corrupted-file', 'utf8');

    const listed = botsService.listBotsByProjectWithSummary();
    assert.equal(listed.length, 2);
    const brokenEntry = listed.find((b) => b.botId === recoveredBot.botId);
    const healthyEntry = listed.find((b) => b.botId === healthyBot.botId);
    assert.ok(brokenEntry?.workspaceSyncError);
    assert.equal(healthyEntry?.workspaceSyncError ?? null, null);
  });
});

test('deleteBot rejects active Bots, permanently deletes archived Bots while unbinding sessions, removing jobs, freeing workspace, preserving/inheriting .bot/ by default, and cleaning .bot/ when requested', async () => {
  await withIsolatedBotEnv(async ({ tempDir, userId }) => {
    const workspaceDir = path.join(tempDir, 'delete-bot-ws');
    mkdirSync(workspaceDir, { recursive: true });
    projectsDb.createProjectPath(workspaceDir, 'Delete Bot WS');

    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const deactivatedEvents: Array<{ botId: string; reason: string }> = [];
    setBotDeactivationHook((id, reason) => {
      deactivatedEvents.push({ botId: id, reason });
    });

    try {
      const bot = botsService.createBot({
        projectPath: workspaceDir,
        name: '待删除 Bot',
        soulPrompt: '测试删除边界。',
      });

      // Bind a session, a scheduled job, and a memory record.
      sessionsDb.createAppSession('sess-keep-history', 'claude', workspaceDir, '历史对话');
      sessionsDb.setSessionBotId('sess-keep-history', bot.botId);
      sessionsDb.setSessionBotL0Snapshot('sess-keep-history', 'snapshot-v1');

      const job = scheduledJobsDb.create({
        userId,
        name: '待清理定时任务',
        provider: 'claude',
        projectPath: workspaceDir,
        sessionId: 'sess-keep-history',
        sessionMode: 'reuse',
        rotateAfterDays: 7,
        prompt: '巡检',
        options: {},
        cronExpression: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        runAt: null,
        nextRunAt: new Date(Date.now() + 60_000),
        botId: bot.botId,
      });

      const retained = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '删除测试记忆条目',
      });
      const ledgerPath = getBotLedgerPath(workspaceDir);
      const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
      assert.equal(existsSync(ledgerPath), true);
      assert.equal(existsSync(indexDbPath), true);

      // 1. Active Bot cannot be deleted directly (409 BOT_NOT_ARCHIVED).
      await assert.rejects(
        () => botsService.deleteBot(bot.botId, {}, memoryManager),
        (error: unknown) => (error as { code?: string; statusCode?: number }).code === 'BOT_NOT_ARCHIVED'
          && (error as { statusCode?: number }).statusCode === 409,
      );

      // 2. Archive first, then delete with cleanWorkspaceMeta = false -> preserves AGENTS.md, MEMORY.md, and .bot/ (including ledger.jsonl & index.db).
      await botsService.archiveBot(bot.botId);
      const deleted = await botsService.deleteBot(bot.botId, { cleanWorkspaceMeta: false }, memoryManager);
      assert.equal(deleted.botId, bot.botId);
      assert.equal(deleted.unboundSessionCount, 1);
      assert.equal(deleted.deletedJobCount, 1);
      assert.equal(deleted.workspaceMetaCleaned, false);

      assert.equal(botsService.getBotById(bot.botId), null);
      assert.equal(scheduledJobsDb.getById(userId, job.id), null);

      // Historical session is preserved as a regular unbound project session.
      const survivingSession = sessionsDb.getSessionById('sess-keep-history');
      assert.ok(survivingSession);
      assert.equal(survivingSession.bot_id, null);
      assert.equal(survivingSession.bot_l0_snapshot, null);

      // Workspace root Markdown & .bot/ (including ledger.jsonl) are preserved by default.
      assert.equal(existsSync(getBotAgentsFilePath(workspaceDir)), true);
      assert.equal(existsSync(getBotMemoryFilePath(workspaceDir)), true);
      assert.equal(existsSync(ledgerPath), true);
      assert.ok(deactivatedEvents.some((ev) => ev.botId === bot.botId && ev.reason === 'deleted'));

      // 3. Workspace is immediately freed -> recreating a new Bot (new botId) seamlessly inherits `.bot/ledger.jsonl`!
      const secondBot = botsService.createBot({
        projectPath: workspaceDir,
        name: '重建后的 Bot',
      });
      assert.notEqual(secondBot.botId, bot.botId);
      const inherited = await botsService.listBotMemory(secondBot.botId, {}, memoryManager);
      assert.equal(inherited.total, 1);
      assert.equal(inherited.records[0]?.recordId, retained.record.recordId);

      // 4. Archiving and deleting with cleanWorkspaceMeta = true removes the entire `.bot/`
      // (including `.bot/AGENTS.md`, `.bot/MEMORY.md`, `ledger.jsonl`, and `index.db`)
      // while leaving any project root `AGENTS.md` untouched.
      const rootProjectAgentsPath = path.join(workspaceDir, 'AGENTS.md');
      writeFileSync(rootProjectAgentsPath, '# Project Rules\nKeep root AGENTS.md intact.\n', 'utf8');
      await botsService.archiveBot(secondBot.botId);
      const deletedWithMeta = await botsService.deleteBot(
        secondBot.botId,
        { cleanWorkspaceMeta: true },
        memoryManager,
      );
      assert.equal(deletedWithMeta.workspaceMetaCleaned, true);
      assert.equal(deletedWithMeta.workspaceMetaCleanupError, null);
      assert.equal(existsSync(path.join(workspaceDir, '.bot')), false);
      assert.equal(existsSync(ledgerPath), false);
      assert.equal(existsSync(indexDbPath), false);
      assert.equal(existsSync(getBotAgentsFilePath(workspaceDir)), false);
      assert.equal(existsSync(getBotMemoryFilePath(workspaceDir)), false);
      assert.equal(existsSync(rootProjectAgentsPath), true);
    } finally {
      setBotDeactivationHook(null);
      memoryManager.close();
    }
  });
});

test('P1-1: deleting a Bot with cleanWorkspaceMeta=true fences queued in-flight writes so old ledger is never recreated', async () => {
  await withIsolatedBotEnv(async ({ tempDir }) => {
    const workspaceDir = path.join(tempDir, 'race-delete-ws');
    mkdirSync(workspaceDir, { recursive: true });
    projectsDb.createProjectPath(workspaceDir, 'Race Delete WS');

    let resolveRecallGate!: () => void;
    let markRecallEntered!: () => void;
    const recallEntered = new Promise<void>((resolve) => {
      markRecallEntered = resolve;
    });
    const recallGate = new Promise<void>((resolve) => {
      resolveRecallGate = resolve;
    });

    const realIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    let gateOnce = true;
    const gatedIndex: BotWorkspaceMarkdownIndex = {
      ...realIndex,
      async recallWorkspace(input) {
        if (gateOnce) {
          gateOnce = false;
          markRecallEntered();
          await recallGate;
        }
        return realIndex.recallWorkspace(input);
      },
    };
    const memoryManager = createBotMemoryManager({ externalProviders: [], workspaceIndex: gatedIndex });

    try {
      const oldBot = botsService.createBot({
        projectPath: workspaceDir,
        name: '旧 Bot',
      });
      await memoryManager.retain({
        botId: oldBot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '旧 Bot 已存在的记忆',
      });

      // 1. Start and block an in-flight recall on the workspace queue.
      const blockedRecall = memoryManager.recall({ botId: oldBot.botId, query: '已存在' });
      await recallEntered;

      // 2. Queue a memory write behind the blocked recall while the Bot is still active.
      const queuedWrite = memoryManager.retain({
        botId: oldBot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '在途写入绝不能在删除后复活账本',
      });

      // 3. Archive and start deleting the Bot with cleanWorkspaceMeta=true.
      await botsService.archiveBot(oldBot.botId);
      const deletePromise = botsService.deleteBot(
        oldBot.botId,
        { cleanWorkspaceMeta: true },
        memoryManager,
      );

      // 4. Release the blocked recall: the queued write must reject and deletion must finish cleanly.
      resolveRecallGate();
      await blockedRecall;
      await assert.rejects(
        () => queuedWrite,
        (error: unknown) => (error as { code?: string }).code === 'BOT_INACTIVE',
      );

      const deleted = await deletePromise;
      assert.equal(deleted.workspaceMetaCleaned, true);
      assert.equal(deleted.workspaceMetaCleanupError, null);
      assert.equal(existsSync(getBotLedgerPath(workspaceDir)), false);
      assert.equal(existsSync(path.join(workspaceDir, '.bot')), false);

      // 5. Recreating a Bot in the same workspace must NOT see any memory from the deleted Bot.
      const freshBot = botsService.createBot({
        projectPath: workspaceDir,
        name: '新 Bot',
      });
      const freshRecords = await botsService.listBotMemory(freshBot.botId, {}, memoryManager);
      assert.equal(freshRecords.total, 0);
    } finally {
      memoryManager.close();
    }
  });
});

test('P1-2: deleteBot surfaces workspaceMetaCleanupError when removing .bot/ fails on disk', async (t) => {
  await withIsolatedBotEnv(async ({ tempDir }) => {
    const workspaceDir = path.join(tempDir, 'cleanup-fail-ws');
    mkdirSync(workspaceDir, { recursive: true });
    projectsDb.createProjectPath(workspaceDir, 'Cleanup Fail WS');

    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    try {
      const bot = botsService.createBot({
        projectPath: workspaceDir,
        name: '清理失败测试 Bot',
      });
      await botsService.archiveBot(bot.botId);

      t.mock.method(botWorkspaceStore, 'removeWorkspaceMetaDir', () => {
        throw new Error('EACCES: permission denied removing .bot');
      });

      const deleted = await botsService.deleteBot(
        bot.botId,
        { cleanWorkspaceMeta: true },
        memoryManager,
      );
      assert.equal(deleted.workspaceMetaCleaned, false);
      assert.match(deleted.workspaceMetaCleanupError ?? '', /EACCES/);
      assert.equal(botsService.getBotById(bot.botId), null);
    } finally {
      memoryManager.close();
    }
  });
});

test('P1-3: subdirectory workspaces inside regular Git repos and linked worktrees exclude <rel>/.bot/ in enclosing info/exclude', async () => {
  await withIsolatedBotEnv(async ({ tempDir }) => {
    const repoDir = path.join(tempDir, 'git-repo');
    const subDir = path.join(repoDir, 'packages', 'sub-bot');
    mkdirSync(subDir, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    try {
      // 1) Regular Git repo subdirectory workspace.
      projectsDb.createProjectPath(subDir, 'Sub Bot');
      const subBot = botsService.createBot({
        projectPath: subDir,
        name: '子目录 Bot',
      });
      await memoryManager.retain({
        botId: subBot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '子目录工作区账本不得出现在 git status',
      });

      const excludeContent = readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
      assert.match(excludeContent, /^\/packages\/sub-bot\/\.bot\/$/m);
      const porcelain = execFileSync('git', ['status', '--porcelain', '-uall'], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      assert.doesNotMatch(porcelain, /\.bot\//);

      // 2) Linked Git worktree subdirectory workspace.
      const worktreeDir = path.join(tempDir, 'linked-wt');
      execFileSync('git', ['worktree', 'add', '-b', 'wt/sub-test', worktreeDir], {
        cwd: repoDir,
        stdio: 'ignore',
      });
      const wtSubDir = path.join(worktreeDir, 'apps', 'worker');
      mkdirSync(wtSubDir, { recursive: true });
      projectsDb.createProjectPath(wtSubDir, 'Worktree Sub Bot');
      const wtBot = botsService.createBot({
        projectPath: wtSubDir,
        name: 'Worktree 子目录 Bot',
      });
      await memoryManager.retain({
        botId: wtBot.botId,
        tier: 'episodic',
        category: 'observation',
        content: 'Linked worktree 子目录账本同样必须被排除',
      });

      const updatedExclude = readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
      assert.match(updatedExclude, /^\/apps\/worker\/\.bot\/$/m);
      const wtPorcelain = execFileSync('git', ['status', '--porcelain', '-uall'], {
        cwd: worktreeDir,
        encoding: 'utf8',
      });
      assert.doesNotMatch(wtPorcelain, /\.bot\//);

      // 3) Subdirectory containing Git fnmatch metacharacters (e.g. Next.js `app/[id]`):
      //    must escape `[id]` so `app/[id]/.bot/` is ignored while sibling `app/i/.bot/` is NOT matched.
      const bracketSubDir = path.join(repoDir, 'app', '[id]');
      const siblingSubDir = path.join(repoDir, 'app', 'i');
      mkdirSync(bracketSubDir, { recursive: true });
      mkdirSync(path.join(siblingSubDir, '.bot'), { recursive: true });
      writeFileSync(path.join(siblingSubDir, '.bot', 'keep.txt'), 'sibling file\n', 'utf8');

      projectsDb.createProjectPath(bracketSubDir, 'Dynamic Route Bot');
      const bracketBot = botsService.createBot({
        projectPath: bracketSubDir,
        name: '方括号目录 Bot',
      });
      await memoryManager.retain({
        botId: bracketBot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '含方括号路径的账本必须被正确转义排除',
      });

      const escapedExclude = readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
      assert.match(escapedExclude, /^\/app\/\\\[id\\\]\/\.bot\/$/m);
      const bracketPorcelain = execFileSync('git', ['status', '--porcelain', '-uall'], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      assert.doesNotMatch(bracketPorcelain, /app\/\[id\]\/\.bot\//);
      assert.match(bracketPorcelain, /app\/i\/\.bot\/keep\.txt/);
    } finally {
      memoryManager.close();
    }
  });
});

test('P2-1: deleting a Bot with cleanWorkspaceMeta=true reports workspaceMetaCleanupError when the workspace directory is offline/missing', async () => {
  await withIsolatedBotEnv(async ({ tempDir }) => {
    const workspaceDir = path.join(tempDir, 'offline-mount-ws');
    const detachedBackupDir = path.join(tempDir, 'offline-mount-backup');
    mkdirSync(workspaceDir, { recursive: true });
    projectsDb.createProjectPath(workspaceDir, 'Offline Mount WS');

    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    try {
      const bot = botsService.createBot({
        projectPath: workspaceDir,
        name: '离线挂载盘 Bot',
      });
      await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '挂载盘离线期间删 Bot 必须告警未清理',
      });
      await botsService.archiveBot(bot.botId);
      memoryManager.close(bot.botId, workspaceDir);

      // Simulate an unmounted/offline external drive by moving the workspace directory away.
      const fsModule = await import('node:fs');
      fsModule.renameSync(workspaceDir, detachedBackupDir);

      const deleted = await botsService.deleteBot(
        bot.botId,
        { cleanWorkspaceMeta: true },
        memoryManager,
      );
      assert.equal(deleted.workspaceMetaCleaned, false);
      assert.match(deleted.workspaceMetaCleanupError ?? '', /unavailable|offline/i);
      assert.equal(botsService.getBotById(bot.botId), null);

      // Re-mount the workspace -> original ledger is still intact on disk.
      fsModule.renameSync(detachedBackupDir, workspaceDir);
      assert.equal(existsSync(getBotLedgerPath(workspaceDir)), true);
    } finally {
      memoryManager.close();
    }
  });
});

test('retired provider Bot creation and resuming a bound historical session fail without reassigning it', async () => {
  await withIsolatedBotEnv(async ({ projectPath }) => {
    const retired = { code: 'PROVIDER_RETIRED', statusCode: 410 };
    // Exercise the public request boundary with an obsolete client payload.
    const oldRequest = JSON.parse('{"name":"Legacy","defaultProvider":"cursor"}');
    assert.throws(() => botsService.createBot({ projectPath, ...oldRequest }), retired);
    const bot = botsService.createBot({ projectPath, name: 'Supported' });
    sessionsDb.createAppSession('old-cursor', 'cursor', projectPath, 'A legacy session');
    sessionsDb.setSessionBotId('old-cursor', bot.botId);
    await assert.rejects(botsService.openOrCreateBotSession(bot.botId), retired);
    assert.equal(sessionsDb.getSessionById('old-cursor')?.bot_id, bot.botId);
    assert.equal(sessionsDb.getSessionById('old-cursor')?.provider, 'cursor');
    assert.equal(sessionsDb.getSessionsByBotId(bot.botId).length, 1);
  });
});
