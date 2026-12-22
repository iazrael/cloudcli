import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import {
  getBotAgentsFilePath,
  getBotMemoryFilePath,
  getBotStateFilePath,
} from '../bot-workspace.store.js';
import { botsService, setBotDeactivationHook } from '../bots.service.js';

type TestEnv = {
  tempDir: string;
  botsDir: string;
  projectPath: string;
  projectId: string;
  userId: number;
};

async function withIsolatedBotEnv(runTest: (env: TestEnv) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousBotsDir = process.env.CLOUDCLI_BOTS_DIR;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bots-svc-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const botsDir = path.join(tempDir, 'bots');
  const projectPath = path.join(tempDir, 'workspace-demo');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  process.env.CLOUDCLI_BOTS_DIR = botsDir;
  await initializeDatabase();

  const user = userDb.createUser('bot-tester', 'hash-placeholder');
  const createdProject = projectsDb.createProjectPath(projectPath, 'Workspace Demo');
  assert.ok(createdProject.project);

  try {
    await runTest({
      tempDir,
      botsDir,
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
    if (previousBotsDir === undefined) {
      delete process.env.CLOUDCLI_BOTS_DIR;
    } else {
      process.env.CLOUDCLI_BOTS_DIR = previousBotsDir;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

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
        defaultProvider: 'opencode' as never,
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
  await withIsolatedBotEnv(async ({ projectPath, userId, botsDir }) => {
    const memory = createBotMemoryManager({ baseDir: botsDir });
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

    // Scheduled job is disabled but NOT deleted; session binding and ledger remain intact.
    const jobAfterArchive = scheduledJobsDb.getById(userId, job.id);
    assert.ok(jobAfterArchive);
    assert.equal(jobAfterArchive.enabled, 0);
    assert.equal(sessionsDb.getSessionById('sess-bot-1')?.bot_id, bot.botId);
    assert.equal(existsSync(path.join(botsDir, bot.botId, 'ledger.jsonl')), true);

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

    // Legacy `paused` rows in SQLite migrate back to `active` on restart without re-enabling disabled jobs.
    getConnection().prepare("UPDATE bots SET status = 'paused' WHERE bot_id = ?").run(bot.botId);
    closeConnection();
    await initializeDatabase();
    assert.equal(botsService.getBotById(bot.botId)?.status, 'active');
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);

    memory.close();
  });
});

test('project soft-archive preserves bots & ledger while disabling jobs; force-delete removes bots, jobs, and disk ledger', async () => {
  await withIsolatedBotEnv(async ({ projectId, projectPath, userId, botsDir }) => {
    const memory = createBotMemoryManager({ baseDir: botsDir });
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

    const botDir = path.join(botsDir, bot.botId);
    assert.equal(existsSync(path.join(botDir, 'ledger.jsonl')), true);

    // 1) Soft archive (force = false): disables scheduled jobs, keeps bot rows and ledger.
    await deleteOrArchiveProject(projectId, false);
    assert.equal(projectsDb.getProjectById(projectId)?.isArchived, 1);
    assert.ok(botsService.getBotById(bot.botId));
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);
    assert.equal(existsSync(path.join(botDir, 'ledger.jsonl')), true);
    assert.deepEqual(deactivatedEvents, [{ botId: bot.botId, reason: 'project_archived' }]);

    // 2) Force delete (force = true): removes scheduled jobs, cascades bots row, and purges disk ledger dir.
    await deleteOrArchiveProject(projectId, true);
    assert.equal(projectsDb.getProjectById(projectId), null);
    assert.equal(botsService.getBotById(bot.botId), null);
    assert.equal(scheduledJobsDb.getById(userId, job.id), null);
    assert.equal(existsSync(botDir), false);
    assert.deepEqual(botsService.listPendingStorageCleanups(), []);
    assert.deepEqual(deactivatedEvents, [
      { botId: bot.botId, reason: 'project_archived' },
      { botId: bot.botId, reason: 'project_force_deleted' },
    ]);

    memory.close();
  });
});

test('project force-delete persists cleanup manifest on disk I/O failure and resumes idempotently via drainPendingStorageCleanups', async () => {
  await withIsolatedBotEnv(async ({ projectId, projectPath, botsDir }) => {
    const healthyMemory = createBotMemoryManager({ baseDir: botsDir });
    const botA = botsService.createBot({
      projectPath,
      slug: 'bot-a',
      name: 'Bot A',
    });

    await healthyMemory.retain({
      botId: botA.botId,
      tier: 'semantic',
      category: 'decision',
      content: 'Bot A ledger payload',
    });

    const botADir = path.join(botsDir, botA.botId);
    assert.equal(existsSync(path.join(botADir, 'ledger.jsonl')), true);

    // Inject a transient I/O error for botA during force-delete so it stays queued for retry.
    const flakyMemory = {
      ...healthyMemory,
      async purgeBotMemory(targetBotId: string): Promise<void> {
        if (targetBotId === botA.botId) {
          throw new Error('EACCES: simulated disk purge failure');
        }
        await healthyMemory.purgeBotMemory(targetBotId);
      },
    };
    setProjectDeleteLifecycleHook(botsService.createProjectDeleteLifecycleHook(flakyMemory));

    await assert.rejects(
      () => deleteOrArchiveProject(projectId, true),
      (error: unknown) => (error as { code?: string }).code === 'BOT_STORAGE_CLEANUP_PENDING',
    );

    // Project and Bot DB rows are gone, while botA remains queued with last_error.
    assert.equal(projectsDb.getProjectById(projectId), null);
    assert.equal(botsService.getBotById(botA.botId), null);
    assert.equal(existsSync(botADir), true);

    const pendingBeforeRetry = botsService.listPendingStorageCleanups();
    assert.equal(pendingBeforeRetry.length, 1);
    assert.equal(pendingBeforeRetry[0]?.bot_id, botA.botId);
    assert.match(pendingBeforeRetry[0]?.last_error ?? '', /simulated disk purge failure/);

    // Subsequent drain (e.g., on retry or server restart) completes cleanup idempotently without needing the project row.
    const drained = await botsService.drainPendingStorageCleanups(healthyMemory);
    assert.deepEqual(drained, { cleanedBotIds: [botA.botId], failed: [] });
    assert.equal(existsSync(botADir), false);
    assert.deepEqual(botsService.listPendingStorageCleanups(), []);

    // Running drain again is a safe no-op.
    const secondDrain = await botsService.drainPendingStorageCleanups(healthyMemory);
    assert.deepEqual(secondDrain, { cleanedBotIds: [], failed: [] });

    healthyMemory.close();
  });
});

test('project force-delete failure before DB commit rolls back cleanup queue and startup recovery preserves surviving Bot memory', async () => {
  await withIsolatedBotEnv(async ({ projectId, projectPath, userId, botsDir }) => {
    const memory = createBotMemoryManager({ baseDir: botsDir });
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

    // The entire DB transaction rolled back: project, Bot, job still exist and cleanup queue is empty.
    assert.ok(projectsDb.getProjectById(projectId));
    assert.ok(botsService.getBotById(bot.botId));
    assert.ok(scheduledJobsDb.getById(userId, job.id));
    assert.deepEqual(botsService.listPendingStorageCleanups(), []);

    const botDir = path.join(botsDir, bot.botId);
    assert.equal(existsSync(path.join(botDir, 'ledger.jsonl')), true);

    // Simulate restart + defense-in-depth: even if a stale queue entry existed for a surviving Bot,
    // startup drain must never purge disk memory for a Bot whose identity row still exists.
    getConnection()
      .prepare('INSERT INTO bot_storage_cleanup_queue (bot_id, project_path, last_error) VALUES (?, ?, NULL)')
      .run(bot.botId, projectPath);

    closeConnection();
    await initializeDatabase();
    const restartedMemory = createBotMemoryManager({ baseDir: botsDir });

    const drained = await botsService.drainPendingStorageCleanups(restartedMemory);
    assert.deepEqual(drained, { cleanedBotIds: [], failed: [] });
    assert.deepEqual(botsService.listPendingStorageCleanups(), []);
    assert.ok(projectsDb.getProjectById(projectId));
    assert.ok(botsService.getBotById(bot.botId));
    assert.equal(existsSync(path.join(botDir, 'ledger.jsonl')), true);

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
  });
  assert.equal(stripBotContextEnvelopeText(wrapped), '请核对迁移脚本');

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

test('dedicated Bot workspace initializes AGENTS.md, MEMORY.md, .bot/STATE.md, git exclude, and syncs bidirectionally', async () => {
  await withIsolatedBotEnv(({ tempDir }) => {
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
    assert.match(readFileSync(statePath, 'utf8'), /- \[ \] 初始化工作区模板/);

    // Editing AGENTS.md and .bot/STATE.md directly on disk syncs back into Bot reads.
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
      activeGoals: ['推进中期记忆归档'],
      blockers: [],
      nextWakeupNote: '复查自动整理触发条件',
    });

    // Updating via service writes back to AGENTS.md and .bot/STATE.md.
    botsService.updateBot(bot.botId, { soulPrompt: '保持精炼，代码变更先补测试。' });
    botsService.patchWorkingState(bot.botId, { blockers: ['等待发版窗口'] });
    assert.match(readFileSync(agentsPath, 'utf8'), /保持精炼，代码变更先补测试。/);
    assert.match(readFileSync(statePath, 'utf8'), /- 等待发版窗口/);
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

test('deleteBot rejects active Bots, permanently deletes archived Bots while unbinding sessions, removing jobs & ledger, freeing workspace, and optionally cleaning .bot/', async () => {
  await withIsolatedBotEnv(async ({ tempDir, botsDir, userId }) => {
    const workspaceDir = path.join(tempDir, 'delete-bot-ws');
    mkdirSync(workspaceDir, { recursive: true });
    projectsDb.createProjectPath(workspaceDir, 'Delete Bot WS');

    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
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

      await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '删除测试记忆条目',
      });
      assert.equal(existsSync(path.join(botsDir, bot.botId, 'ledger.jsonl')), true);

      // 1. Active Bot cannot be deleted directly (409 BOT_NOT_ARCHIVED).
      await assert.rejects(
        () => botsService.deleteBot(bot.botId, {}, memoryManager),
        (error: unknown) => (error as { code?: string; statusCode?: number }).code === 'BOT_NOT_ARCHIVED'
          && (error as { statusCode?: number }).statusCode === 409,
      );

      // 2. Archive first, then delete with cleanWorkspaceMeta = false -> preserves AGENTS.md, MEMORY.md, and .bot/.
      await botsService.archiveBot(bot.botId);
      const deleted = await botsService.deleteBot(bot.botId, { cleanWorkspaceMeta: false }, memoryManager);
      assert.equal(deleted.botId, bot.botId);
      assert.equal(deleted.unboundSessionCount, 1);
      assert.equal(deleted.deletedJobCount, 1);
      assert.equal(deleted.workspaceMetaCleaned, false);
      assert.equal(deleted.storageCleanupPending, false);

      assert.equal(botsService.getBotById(bot.botId), null);
      assert.equal(scheduledJobsDb.getById(userId, job.id), null);
      assert.equal(existsSync(path.join(botsDir, bot.botId)), false);

      // Historical session is preserved as a regular unbound project session.
      const survivingSession = sessionsDb.getSessionById('sess-keep-history');
      assert.ok(survivingSession);
      assert.equal(survivingSession.bot_id, null);
      assert.equal(survivingSession.bot_l0_snapshot, null);

      // Workspace root Markdown & .bot/ are preserved by default.
      assert.equal(existsSync(getBotAgentsFilePath(workspaceDir)), true);
      assert.equal(existsSync(getBotMemoryFilePath(workspaceDir)), true);
      assert.equal(existsSync(path.join(workspaceDir, '.bot')), true);
      assert.ok(deactivatedEvents.some((ev) => ev.botId === bot.botId && ev.reason === 'deleted'));

      // 3. Workspace is immediately freed -> can create a new Bot, archive it, and delete with cleanWorkspaceMeta = true.
      const secondBot = botsService.createBot({
        projectPath: workspaceDir,
        name: '重建后的 Bot',
      });
      await botsService.archiveBot(secondBot.botId);
      const deletedWithMeta = await botsService.deleteBot(
        secondBot.botId,
        { cleanWorkspaceMeta: true },
        memoryManager,
      );
      assert.equal(deletedWithMeta.workspaceMetaCleaned, true);
      assert.equal(existsSync(path.join(workspaceDir, '.bot')), false);
      // Root AGENTS.md and MEMORY.md are STILL preserved even when cleanWorkspaceMeta = true.
      assert.equal(existsSync(getBotAgentsFilePath(workspaceDir)), true);
      assert.equal(existsSync(getBotMemoryFilePath(workspaceDir)), true);
    } finally {
      setBotDeactivationHook(null);
      memoryManager.close();
    }
  });
});
