import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { createBotAutoConsolidator } from '../bot-auto-consolidator.service.js';
import { buildDetachedWakeupPrompt } from '../bot-context.service.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import {
  formatEpisodeDateKey,
  getBotAgentsFilePath,
  getBotEpisodeFilePath,
  getBotMemoryFilePath,
  getBotStateFilePath,
} from '../bot-workspace.store.js';
import { createBotsRuntime } from '../bots-runtime.service.js';
import { botsService } from '../bots.service.js';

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

test('idle debounce uses local Agent structured JSON extraction to clear resolved goals/blockers, write episodes/MEMORY.md, and never mutate AGENTS.md', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 14, 30, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '阿菲',
      defaultProvider: 'codex',
      defaultModel: 'gpt-5.4',
      soulPrompt: '保持直截了当，先给结论再展开细节。',
      workingState: {
        activeGoals: ['排查发布脚本里的端口冲突', '补齐单测覆盖'],
        blockers: ['旧阻塞：端口占用未定位'],
        nextWakeupNote: '',
      },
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
        '端口冲突已修复；目前等待 CI 镜像构建完成后做最终验证。',
      ),
    ];

    const capturedRequests: Array<{ provider: string; sourceSessionId?: string; userPrompt: string }> = [];
    let settledResolve!: () => void;
    const settled = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });

    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 25,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => transcript,
      runAgentPrompt: async (req) => {
        capturedRequests.push({
          provider: req.provider,
          sourceSessionId: req.sourceSessionId,
          userPrompt: req.userPrompt,
        });
        return {
          provider: req.provider,
          mode: 'codex-auxiliary-resident',
          text: JSON.stringify({
            skip: false,
            episodeSummary: '已修复发布脚本端口冲突，等待 CI 镜像构建完成后验证。',
            episodeBullets: [
              '定位并修复发布脚本端口冲突',
              '确认 TypeScript 编码规范偏好',
            ],
            statePatch: {
              activeGoals: ['补齐单测覆盖'],
              blockers: ['等待 CI 镜像构建完成后做最终验证'],
              nextWakeupNote: '确认 CI 镜像构建通过后跑回归',
            },
            durableFacts: [
              {
                content: 'TypeScript 统一使用 4 空格缩进，禁止使用 any 类型。',
                category: 'preference',
                importance: 5,
              },
            ],
          }),
        };
      },
      now: () => fixedNow,
      onConsolidated: () => settledResolve(),
    });

    try {
      consolidator.scheduleIdleConsolidation(bot.botId, 'sess-idle-1');
      await settled;

      assert.equal(capturedRequests.length, 1);
      assert.equal(capturedRequests[0]?.provider, 'codex');
      assert.equal(capturedRequests[0]?.sourceSessionId, 'sess-idle-1');
      assert.match(capturedRequests[0]?.userPrompt ?? '', /旧阻塞：端口占用未定位/);

      // 1. Daily episode Markdown created with Agent-distilled summary & bullets.
      const dateKey = formatEpisodeDateKey(fixedNow);
      const episodePath = getBotEpisodeFilePath(projectPath, dateKey);
      assert.equal(existsSync(episodePath), true);
      const episodeRaw = readFileSync(episodePath, 'utf8');
      assert.match(episodeRaw, /对话空闲自动整理 \(sess-idle-1\)/);
      assert.match(episodeRaw, /已修复发布脚本端口冲突/);

      // 2. Workbench `.bot/STATE.md` removed completed goal & resolved blocker cleanly.
      const updatedBot = botsService.getBotById(bot.botId);
      assert.ok(updatedBot);
      assert.deepEqual(updatedBot.workingState.activeGoals, ['补齐单测覆盖']);
      assert.deepEqual(updatedBot.workingState.blockers, ['等待 CI 镜像构建完成后做最终验证']);
      assert.equal(updatedBot.workingState.nextWakeupNote, '确认 CI 镜像构建通过后跑回归');
      assert.match(readFileSync(getBotStateFilePath(projectPath), 'utf8'), /等待 CI 镜像构建完成后做最终验证/);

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

test('local Agent error or invalid JSON degrades cleanly to rule-based fallback extraction', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 14, 45, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '降级测试 Bot',
      defaultProvider: 'claude',
    });

    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('f1', 'user', '排查日志。以后默认先跑 typecheck 再提交。'),
        makeMessage('f2', 'assistant', '目前等待测试环境恢复后再复测。'),
      ],
      runAgentPrompt: async () => ({
        provider: 'claude',
        mode: 'claude-ephemeral',
        text: 'sorry I returned invalid non-JSON text',
      }),
      now: () => fixedNow,
    });

    try {
      const result = await consolidator.triggerImmediate(bot.botId, 'sess-fallback-1', 'clear');
      assert.equal(result.status, 'consolidated');
      if (result.status === 'consolidated') {
        assert.equal(result.episodeWritten, true);
        assert.equal(result.durableFactsWritten, 1);
      }
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /默认先跑 typecheck/);
      assert.ok(
        botsService.getBotById(bot.botId)?.workingState.blockers.some((b) => b.includes('等待测试环境恢复')),
      );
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
      runAgentPrompt: async (req) => {
        extractorEntered();
        await releasePromise;
        observedAborted = req.signal.aborted;
        return {
          provider: req.provider,
          mode: 'zcode-oneshot',
          text: JSON.stringify({
            skip: false,
            episodeSummary: '不应落盘的被抢占记录',
            episodeBullets: [],
            statePatch: { activeGoals: ['不应写入的目标'], blockers: [], nextWakeupNote: '' },
            durableFacts: [{ content: '不应写入的长期记忆', category: 'preference', importance: 4 }],
          }),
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
        runAgentPrompt: async (req) => ({
          provider: req.provider,
          mode: 'claude-ephemeral',
          text: JSON.stringify({
            skip: false,
            episodeSummary: req.sourceSessionId === clearSessionId
              ? '清屏前发版核对完成，无遗留阻塞。'
              : '本周巡检全部通过，已完成会话轮转归档。',
            episodeBullets: [],
            statePatch: null,
            durableFacts: [],
          }),
        }),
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

test('P1-4 & P2-1 & P2-2: preemption during persist skips workbench/cursor, multi-session timers survive switches, and cursors persist across restarts', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 17, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '并发与游标 Bot',
      workingState: {
        activeGoals: ['初始目标'],
        blockers: [],
        nextWakeupNote: '',
      },
    });

    // 1. P1-4: Preempting while `memoryManager.retain` is awaited must NOT overwrite foreground workbench or advance cursor.
    let retainEntered!: () => void;
    const retainEnteredPromise = new Promise<void>((resolve) => {
      retainEntered = resolve;
    });
    let releaseRetain!: () => void;
    const releaseRetainPromise = new Promise<void>((resolve) => {
      releaseRetain = resolve;
    });
    const interceptedMemoryManager: typeof memoryManager = {
      ...memoryManager,
      retain: async (input) => {
        if (input.tier === 'episodic') {
          retainEntered();
          await releaseRetainPromise;
        }
        return memoryManager.retain(input);
      },
    };

    const consolidator1 = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager: interceptedMemoryManager,
      fetchSessionMessages: async () => [
        makeMessage('p1', 'user', '测试抢占窗口'),
        makeMessage('p2', 'assistant', '测试回复'),
      ],
      extractor: async () => ({
        episodeSummary: '后台抢占测试摘要',
        statePatch: { activeGoals: ['旧的后台目标，不应覆盖前台'] },
      }),
      now: () => fixedNow,
    });

    try {
      const inFlight = consolidator1.triggerImmediate(bot.botId, 'sess-p1-4', 'clear');
      await retainEnteredPromise;

      // Foreground updates workbench & preempts while retain is in flight.
      botsService.patchWorkingState(bot.botId, { activeGoals: ['前台最新目标'] });
      consolidator1.preempt(bot.botId, 'sess-p1-4');
      releaseRetain();

      const preemptedResult = await inFlight;
      assert.equal(preemptedResult.status, 'preempted');
      // Foreground workbench MUST be preserved intact.
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, ['前台最新目标']);

      // 2. P2-1 & P2-2: Scheduling session A and switching to session B preserves BOTH sessions' idle timers,
      // and a fresh consolidator instance (simulated server restart) skips already-consolidated sessions via persisted cursor.
      const consolidatedSessions: string[] = [];
      let bothDone!: () => void;
      const bothDonePromise = new Promise<void>((resolve) => {
        bothDone = resolve;
      });
      let extractorCalls = 0;

      const consolidator2 = createBotAutoConsolidator({
        idleDelayMs: 30,
        runRegistry,
        memoryManager,
        fetchSessionMessages: async (sid) => [
          makeMessage(`${sid}-u1`, 'user', `会话 ${sid} 的工作内容`),
          makeMessage(`${sid}-a1`, 'assistant', `会话 ${sid} 已完成`),
        ],
        extractor: async (ctx) => {
          extractorCalls += 1;
          return { episodeSummary: `整理完成：${ctx.sessionId}` };
        },
        now: () => fixedNow,
        onConsolidated: (res) => {
          if (res.status === 'consolidated') {
            consolidatedSessions.push(res.sessionId);
            if (consolidatedSessions.length === 2) {
              bothDone();
            }
          }
        },
      });

      try {
        consolidator2.scheduleIdleConsolidation(bot.botId, 'sess-A');
        // Switching to session B preempts only B, never erasing A's pending timer.
        consolidator2.preempt(bot.botId, 'sess-B');
        consolidator2.scheduleIdleConsolidation(bot.botId, 'sess-B');
        await bothDonePromise;
        assert.ok(consolidatedSessions.includes('sess-A'));
        assert.ok(consolidatedSessions.includes('sess-B'));
        assert.equal(extractorCalls, 2);
      } finally {
        consolidator2.shutdown();
      }

      // Simulate server restart with a brand new consolidator instance: persisted cursor prevents re-extracting sess-A.
      let restartExtractorCalls = 0;
      const consolidatorAfterRestart = createBotAutoConsolidator({
        idleDelayMs: 60_000,
        runRegistry,
        memoryManager,
        fetchSessionMessages: async (sid) => [
          makeMessage(`${sid}-u1`, 'user', `会话 ${sid} 的工作内容`),
          makeMessage(`${sid}-a1`, 'assistant', `会话 ${sid} 已完成`),
        ],
        extractor: async () => {
          restartExtractorCalls += 1;
          return { episodeSummary: '不应重复提炼' };
        },
        now: () => fixedNow,
      });

      try {
        const res = await consolidatorAfterRestart.triggerImmediate(bot.botId, 'sess-A', 'clear');
        assert.equal(res.status, 'skipped');
        assert.equal(res.reason, 'no_new_messages');
        assert.equal(restartExtractorCalls, 0);
      } finally {
        consolidatorAfterRestart.shutdown();
      }
    } finally {
      consolidator1.shutdown();
      memoryManager.close();
    }
  });
});

test('P1-1: workbench disk write failure aborts without advancing cursor and recovers cleanly across days, trigger changes, and restarts', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, botsDir }) => {
    const memoryManager = createBotMemoryManager({ baseDir: botsDir });
    const runRegistry = createBotRunRegistry();
    const day1 = new Date(2026, 11, 22, 18, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 30, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '写盘失败恢复 Bot',
    });

    const statePath = getBotStateFilePath(projectPath);
    // Replace `.bot/STATE.md` with a directory so writing STATE.md throws EISDIR (BOT_WORKSPACE_WRITE_FAILED).
    await rm(statePath, { force: true });
    mkdirSync(statePath, { recursive: true });

    let extractorCalls = 0;
    const messages = [
      makeMessage('w1', 'user', '推进新功能'),
      makeMessage('w2', 'assistant', '需要跟进验证'),
    ];

    const day1Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      extractor: async () => {
        extractorCalls += 1;
        return {
          episodeSummary: `写盘失败测试摘要 #${extractorCalls}`,
          statePatch: { activeGoals: ['磁盘恢复后应落盘的目标'] },
          durableFacts: [
            {
              content: '跨天重试记忆：必须完整落盘且无 opId 冲突。',
              category: 'decision',
              importance: 4,
            },
          ],
        };
      },
      now: () => day1,
    });

    const day2Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      extractor: async () => {
        extractorCalls += 1;
        // If extractor were wrongly re-run on retry, this divergent summary would collide on opId.
        return {
          episodeSummary: `第二天重新生成的不同摘要 #${extractorCalls}`,
          statePatch: { activeGoals: ['不应使用的第二版目标'] },
        };
      },
      now: () => day2,
    });

    try {
      const failedRun = await day1Consolidator.triggerImmediate(bot.botId, 'sess-disk-err', 'clear');
      assert.equal(failedRun.status, 'failed');
      assert.equal(extractorCalls, 1);

      // Restore `.bot/STATE.md`, advance to Day 2, switch trigger (`clear` -> `rotation`), and simulate restart
      // with a brand new consolidator instance -> MUST reuse checkpointed payload without 409 opId conflict!
      await rm(statePath, { recursive: true, force: true });
      const recoveredRun = await day2Consolidator.triggerImmediate(bot.botId, 'sess-disk-err', 'rotation');
      assert.equal(recoveredRun.status, 'consolidated');
      if (recoveredRun.status === 'consolidated') {
        assert.equal(recoveredRun.stateUpdated, true);
        assert.equal(recoveredRun.durableFactsWritten, 1);
      }
      assert.equal(extractorCalls, 1, 'retry must reuse checkpointed extraction plan instead of re-invoking extractor');
      assert.deepEqual(
        botsService.getBotById(bot.botId)?.workingState.activeGoals,
        ['磁盘恢复后应落盘的目标'],
      );
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day1))), true);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day2))), false);
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /必须完整落盘且无 opId 冲突/);

      // Once recovered, cursor has advanced and pending checkpoint is cleared.
      const followUp = await day2Consolidator.triggerImmediate(bot.botId, 'sess-disk-err', 'clear');
      assert.equal(followUp.status, 'skipped');
      if (followUp.status === 'skipped') {
        assert.equal(followUp.reason, 'no_new_messages');
      }
    } finally {
      day1Consolidator.shutdown();
      day2Consolidator.shutdown();
      memoryManager.close();
    }
  });
});
