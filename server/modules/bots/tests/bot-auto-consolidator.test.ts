import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  botsService,
  buildDetachedWakeupPrompt,
  createBotAutoConsolidator,
  createBotMemoryManager,
  createBotRunRegistry,
  createBotsRuntime,
  formatEpisodeDateKey,
  getBotAgentsFilePath,
  getBotEpisodeFilePath,
  getBotMemoryFilePath,
  getBotStateFilePath,
} from '@/modules/bots/index.js';
import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

type TestEnv = {
  tempDir: string;
  botsDir: string;
  projectPath: string;
  userId: number;
};

async function withIsolatedConsolidatorEnv(
  runTest: (env: TestEnv) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousBotsDir = process.env.CLOUDCLI_BOTS_DIR;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-consolidator-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const botsDir = path.join(tempDir, 'bots');
  const projectPath = path.join(tempDir, 'bot-workspace');
  mkdirSync(projectPath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  process.env.CLOUDCLI_BOTS_DIR = botsDir;
  await initializeDatabase();

  const user = userDb.createUser('consolidator-tester', 'hashed-password');
  const createdProject = projectsDb.createProjectPath(projectPath, 'Consolidator Workspace');
  assert.ok(createdProject.project);

  try {
    await runTest({
      tempDir,
      botsDir,
      projectPath: createdProject.project.project_path,
      userId: Number(user.id),
    });
  } finally {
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

function makeMessage(
  id: string,
  role: 'user' | 'assistant',
  content: string,
): NormalizedMessage {
  return {
    id,
    provider: 'claude',
    sessionId: 'sess-consolidator',
    kind: 'text',
    role,
    content,
    timestamp: new Date().toISOString(),
  };
}

test('idle debounce auto-consolidates episodes, workbench, MEMORY.md, and ledger without mutating AGENTS.md', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 14, 30, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '阿菲',
      soulPrompt: '保持直截了当，先给结论再展开细节。',
    });
    const agentsBefore = readFileSync(getBotAgentsFilePath(projectPath), 'utf8');

    const transcript: NormalizedMessage[] = [
      makeMessage(
        'm1',
        'user',
        '排查发布脚本里的端口冲突。以后写 TypeScript 统一使用 4 空格缩进，不要使用 any 类型。',
      ),
      makeMessage(
        'm2',
        'assistant',
        '已定位到端口冲突根因；目前等待 CI 镜像构建完成后做最终验证。',
      ),
    ];

    let settledResolve!: () => void;
    const settled = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });

    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 25,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => transcript,
      now: () => fixedNow,
      onConsolidated: () => settledResolve(),
    });

    try {
      consolidator.scheduleIdleConsolidation(bot.botId, 'sess-idle-1');
      await settled;

      // 1. Daily episode Markdown created with summary & bullets.
      const dateKey = formatEpisodeDateKey(fixedNow);
      const episodePath = getBotEpisodeFilePath(projectPath, dateKey);
      assert.equal(existsSync(episodePath), true);
      const episodeRaw = readFileSync(episodePath, 'utf8');
      assert.match(episodeRaw, /对话空闲自动整理 \(sess-idle-1\)/);
      assert.match(episodeRaw, /排查发布脚本里的端口冲突/);

      // 2. Workbench `.bot/STATE.md` and DB mirror updated conservatively.
      const updatedBot = botsService.getBotById(bot.botId);
      assert.ok(updatedBot);
      assert.ok(updatedBot.workingState.activeGoals.length >= 1);
      assert.ok(updatedBot.workingState.blockers.some((item) => item.includes('等待 CI 镜像构建完成')));
      assert.match(readFileSync(getBotStateFilePath(projectPath), 'utf8'), /等待 CI 镜像构建完成/);

      // 3. Durable user preference appended to MEMORY.md and semantic ledger.
      const memoryMd = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.match(memoryMd, /统一使用 4 空格缩进/);
      const semanticHits = await memoryManager.listRecords(bot.botId, {
        tiers: ['semantic'],
        includeInvalidated: false,
      });
      assert.equal(semanticHits.records.length, 1);
      assert.match(semanticHits.records[0].content, /4 空格缩进/);

      // 4. AGENTS.md core persona MUST NEVER be mutated by background consolidation.
      assert.equal(readFileSync(getBotAgentsFilePath(projectPath), 'utf8'), agentsBefore);

      // 5. Detached wakeup context automatically incorporates recent episodes & MEMORY.md.
      const wakeupPrompt = await buildDetachedWakeupPrompt(updatedBot, '检查端口与发版进展', memoryManager);
      assert.match(wakeupPrompt, /Recent Mid-term Episodes/);
      assert.match(wakeupPrompt, /Core Long-term Memory/);
      assert.match(wakeupPrompt, /4 空格缩进/);

      // 6. Re-triggering without new messages is a clean no-op (cursor prevents duplicates).
      const duplicateRun = await consolidator.triggerImmediate(bot.botId, 'sess-idle-1', 'clear');
      assert.equal(duplicateRun.status, 'skipped');
      assert.equal(duplicateRun.reason, 'no_new_messages');
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('preempt aborts in-flight background consolidation immediately with zero partial writes', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 15, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '礼让测试 Bot',
    });

    let extractorEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      extractorEntered = resolve;
    });
    let releaseExtractor!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      releaseExtractor = resolve;
    });

    let observedAborted = false;
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 5000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('m1', 'user', '永远记住测试优先。'),
        makeMessage('m2', 'assistant', '收到。'),
      ],
      extractor: async (_ctx, signal) => {
        extractorEntered();
        await releasePromise;
        observedAborted = signal.aborted;
        return {
          episodeSummary: '不应落盘的被抢占记录',
          statePatch: { activeGoals: ['不应写入的目标'] },
          durableFacts: [{ content: '不应写入的长期记忆', category: 'preference' }],
        };
      },
      now: () => fixedNow,
    });

    try {
      const inFlight = consolidator.triggerImmediate(bot.botId, 'sess-preempt', 'clear');
      await enteredPromise;
      assert.equal(consolidator.isConsolidating(bot.botId), true);

      // Foreground turn arrives and preempts synchronously.
      const didPreempt = consolidator.preempt(bot.botId);
      assert.equal(didPreempt, true);
      assert.equal(consolidator.isConsolidating(bot.botId), false);

      releaseExtractor();
      const result = await inFlight;
      assert.equal(result.status, 'preempted');
      assert.equal(observedAborted, true);

      // Verify zero writes landed in episodes, workbench, or memory ledger.
      const episodePath = getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow));
      assert.equal(existsSync(episodePath), false);
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, []);
      const ledgerRecords = await memoryManager.listRecords(bot.botId, { includeInvalidated: true });
      assert.equal(ledgerRecords.total, 0);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('runtime wires /clear and scheduled-job session rotation triggers into BotAutoConsolidator', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir, userId }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 16, 15, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '钩子集成 Bot',
      defaultProvider: 'claude',
    });

    const clearSessionId = 'sess-clear-trigger';
    const rotatedOldSessionId = 'sess-rotate-old';
    const rotatedNewSessionId = 'sess-rotate-new';
    sessionsDb.createAppSession(clearSessionId, 'claude', projectPath, 'Clear Chat');
    sessionsDb.setSessionBotId(clearSessionId, bot.botId);
    sessionsDb.createAppSession(rotatedOldSessionId, 'claude', projectPath, 'Rotate Old');
    sessionsDb.setSessionBotId(rotatedOldSessionId, bot.botId);
    sessionsDb.createAppSession(rotatedNewSessionId, 'claude', projectPath, 'Rotate New');
    sessionsDb.setSessionBotId(rotatedNewSessionId, bot.botId);

    const completedTriggers: string[] = [];
    let clearDone!: () => void;
    const clearDonePromise = new Promise<void>((resolve) => {
      clearDone = resolve;
    });

    const runtime = createBotsRuntime({
      isSessionBusy: () => false,
      abortSessionRun: async () => true,
      runRegistry,
      memoryManager,
      consolidatorOptions: {
        idleDelayMs: 60_000,
        now: () => fixedNow,
        fetchSessionMessages: async (sid) => {
          if (sid === clearSessionId) {
            return [
              makeMessage('c1', 'user', '整理清屏前的发版核对结论。'),
              makeMessage('c2', 'assistant', '清屏前核对已完成，无遗留阻塞。'),
            ];
          }
          return [
            makeMessage('r1', 'user', '执行每周定时巡检并归档。'),
            makeMessage('r2', 'assistant', '本周巡检全部通过，默认保留每周五复查习惯。'),
          ];
        },
        onConsolidated: (res) => {
          completedTriggers.push(`${res.trigger}:${res.status}`);
          if (res.trigger === 'clear') {
            clearDone();
          }
        },
      },
    });

    try {
      // 1. `/clear` invalidation triggers immediate consolidation.
      runtime.onSessionInvalidated(clearSessionId, 'cleared');
      await clearDonePromise;

      // 2. Scheduled job rotation triggers immediate consolidation even while the Bot's
      // scheduled-run lease is held by the dispatcher during `rotateReuseSessionIfDue`.
      const job = scheduledJobsDb.create({
        userId,
        name: '周巡检轮转',
        provider: 'claude',
        projectPath,
        sessionId: rotatedNewSessionId,
        sessionMode: 'reuse',
        rotateAfterDays: 7,
        prompt: '周期巡检',
        options: {},
        cronExpression: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        runAt: null,
        nextRunAt: new Date(Date.now() + 60_000),
        botId: bot.botId,
      });

      const scheduledLease = runtime.scheduledJobBotHook.tryAcquireBotRun(bot.botId, rotatedOldSessionId);
      assert.ok(scheduledLease);
      try {
        await runtime.onScheduledJobRotated({
          job,
          previousSessionId: rotatedOldSessionId,
          newSessionId: rotatedNewSessionId,
        });
      } finally {
        scheduledLease.release();
      }

      assert.deepEqual(completedTriggers, ['clear:consolidated', 'rotation:consolidated']);
      const episodeRaw = readFileSync(
        getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)),
        'utf8',
      );
      assert.match(episodeRaw, /上下文清空前整理 \(sess-clear-trigger\)/);
      assert.match(episodeRaw, /定时会话轮转整理 \(sess-rotate-old\)/);
    } finally {
      runtime.shutdown();
    }
  });
});
