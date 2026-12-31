import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import type { BotConsolidationPlan, NormalizedMessage } from '@/shared/types.js';

import {
  buildAgentConsolidationPrompts,
  createAgentConsolidationExtractor,
  parseAgentConsolidationOutput,
} from '../bot-agent-extractor.service.js';
import {
  getBotConsolidationSettingsView,
  resetBotConsolidationSettings,
  resolveBotBackgroundEngine,
  updateBotConsolidationSettings,
} from '../bot-consolidation-settings.service.js';
import type { BotConsolidationResult } from '../bot-auto-consolidator.service.js';
import {
  createBotAutoConsolidator,
  defaultExtractConsolidationPlan,
} from '../bot-auto-consolidator.service.js';
import { buildDetachedWakeupPrompt } from '../bot-context.service.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import {
  botWorkspaceStore,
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
  projectPath: string;
  userId: number;
};

async function withIsolatedConsolidatorEnv(
  runTest: (env: TestEnv) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-consolidator-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const projectPath = path.join(tempDir, 'bot-workspace');
  mkdirSync(projectPath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  const user = userDb.createUser('consolidator-tester', 'hashed-password');
  const createdProject = projectsDb.createProjectPath(projectPath, 'Consolidator Workspace');
  assert.ok(createdProject.project);

  try {
    await runTest({
      tempDir,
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

function getConsolidationCursorsPath(projectPath: string): string {
  return path.join(projectPath, '.bot', 'consolidation-cursors.json');
}

function readPersistedCursorEntry(projectPath: string, sessionId: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(getConsolidationCursorsPath(projectPath), 'utf8')) as Record<
    string,
    Record<string, unknown>
  >;
  return parsed[sessionId] ?? {};
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Installs a temporary SQLite trigger so DB workbench writes fail after checkpointing. */
async function breakWorkbenchFile(_projectPath: string): Promise<void> {
  getConnection().exec(`
    DROP TRIGGER IF EXISTS fail_workbench_update;
    CREATE TEMP TRIGGER fail_workbench_update BEFORE UPDATE OF working_state_json ON bots
    BEGIN SELECT RAISE(ABORT, 'BOT_WORKSPACE_WRITE_FAILED'); END;
  `);
}

async function restoreWorkbenchFile(_projectPath: string): Promise<void> {
  getConnection().exec('DROP TRIGGER IF EXISTS fail_workbench_update;');
}

test('idle debounce uses local Agent structured JSON extraction to clear resolved goals/blockers, write episodes/MEMORY.md, and never mutate AGENTS.md', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date();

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
            episodeReason: 'blocker',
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
      assert.match(wakeupPrompt, /Recent Session Handoffs/);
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
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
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
      const result = await consolidator.triggerImmediate(bot.botId, 'sess-fallback-1', 'rotation');
      assert.equal(result.status, 'consolidated');
      if (result.status === 'consolidated') {
        assert.equal(result.episodeWritten, false, 'fallback must not write raw Q → A transcript as an episode');
        assert.equal(result.durableFactsWritten, 0, 'untrusted fallback preferences must never pollute .bot/MEMORY.md');
      }
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);
      const episodicRecords = await memoryManager.listRecords(bot.botId, { tiers: ['episodic'], includeInvalidated: true });
      assert.equal(episodicRecords.total, 0);
      assert.doesNotMatch(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /默认先跑 typecheck/);
      assert.ok(
        botsService.getBotById(bot.botId)?.workingState.blockers.some((b) => b.includes('等待测试环境恢复')),
      );

      // Casual Q&A with no explicit preferences or blockers produces null in fallback (zero pollution).
      assert.equal(
        defaultExtractConsolidationPlan({
          bot,
          sessionId: 'sess-fallback-casual',
          trigger: 'clear',
          messages: [
            makeMessage('q1', 'user', '你有搜索工具可以用吗'),
            makeMessage('q2', 'assistant', '查到了，以下是今天的国际新闻重点...'),
          ],
          alreadyPatchedStateInDelta: false,
        }),
        null,
      );
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('preempt aborts in-flight background consolidation immediately with zero partial writes', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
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
  await withIsolatedConsolidatorEnv(async ({ projectPath, userId }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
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
            episodeReason: 'unfinished_task',
            episodeSummary: req.sourceSessionId === clearSessionId
              ? '发版核对还需检查 CI。'
              : '本周巡检还需补交报告。',
            episodeBullets: [],
            statePatch: null,
            durableFacts: [],
          }),
        }),
        fetchSessionMessages: async (sid) => {
          if (sid === clearSessionId) {
            return [
              makeMessage('c1', 'user', '整理清屏前的发版核对结论。'),
              makeMessage('c2', 'assistant', '核对还需检查 CI。'),
            ];
          }
          return [
            makeMessage('r1', 'user', '执行每周定时巡检并归档。'),
            makeMessage('r2', 'assistant', '本周巡检还需补交报告。'),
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
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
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
        if (input.tier === 'semantic' || input.tier === undefined) {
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
        durableFacts: [{ content: '抢占窗口长期事实', category: 'decision', importance: 5 }],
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
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const day1 = new Date(2026, 11, 22, 18, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 30, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '写盘失败恢复 Bot',
    });

    // Install a DB trigger so writing working_state_json fails after the checkpoint is saved.
    await breakWorkbenchFile(projectPath);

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
              importance: 5,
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

      // Drop the failure trigger, advance to Day 2, switch trigger (`clear` -> `rotation`), and simulate restart
      // with a brand new consolidator instance -> MUST reuse checkpointed payload without 409 opId conflict!
      await restoreWorkbenchFile(projectPath);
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

test('recovery replays a checkpointed batch at its original boundary when history only grew, then consolidates the appended messages in the same run', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const day1 = new Date(2026, 11, 22, 18, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 30, 0);
    const sessionId = 'sess-append';

    const bot = botsService.createBot({ projectPath, name: '追加消息恢复 Bot' });
    await breakWorkbenchFile(projectPath);

    const firstBatch = [
      makeMessage('a1', 'user', '背景'.repeat(100) + '第一批次：排查端口冲突'),
      makeMessage('a2', 'assistant', '第一批次：已定位原因，等待复现'),
    ];
    const appendedBatch = [
      makeMessage('a3', 'user', '第二批次：补齐回归测试'),
      makeMessage('a4', 'assistant', '第二批次：回归测试已补齐'),
    ];

    const extractedBatches: string[][] = [];
    const day1Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => firstBatch,
      extractor: async () => ({
        episodeSummary: '第一批次摘要：端口冲突已定位',
        statePatch: { activeGoals: ['第一批次目标：等待复现'] },
        durableFacts: [
          { content: '第一批次长期记忆：端口排查先看占用进程。', category: 'decision', importance: 5 },
        ],
      }),
      now: () => day1,
    });
    const day2Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [...firstBatch, ...appendedBatch],
      extractor: async (ctx) => {
        extractedBatches.push(ctx.messages.map((msg) => msg.id));
        return {
          episodeSummary: '第二批次摘要：回归测试已补齐',
          statePatch: { activeGoals: ['第二批次目标：跑完回归'] },
          durableFacts: [
            { content: '第二批次长期记忆：改动后必须补回归。', category: 'preference', importance: 5 },
          ],
        };
      },
      now: () => day2,
    });

    try {
      const failedRun = await day1Consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.equal(failedRun.status, 'failed');

      await restoreWorkbenchFile(projectPath);
      const recoveredRun = await day2Consolidator.triggerImmediate(bot.botId, sessionId, 'rotation');
      assert.equal(recoveredRun.status, 'consolidated');
      if (recoveredRun.status === 'consolidated') {
        assert.equal(recoveredRun.trigger, 'rotation');
        assert.equal(recoveredRun.durableFactsWritten, 2, 'both the old and the new durable facts land');
        assert.equal(recoveredRun.stateUpdated, true);
      }

      // Only the appended messages are extracted; the checkpointed batch is replayed, never re-distilled.
      assert.deepEqual(extractedBatches, [['a3', 'a4']]);

      // The old batch keeps its original date and trigger and is written exactly once.
      const day1Episode = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day1)), 'utf8');
      assert.match(day1Episode, /上下文清空前整理 \(sess-append\)/);
      assert.equal(countOccurrences(day1Episode, '第一批次摘要：端口冲突已定位'), 1);
      const day2Episode = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day2)), 'utf8');
      assert.match(day2Episode, /定时会话轮转整理 \(sess-append\)/);
      assert.match(day2Episode, /第二批次摘要：回归测试已补齐/);
      assert.doesNotMatch(day2Episode, /第一批次摘要/);

      // Old durable facts survive next to the new ones.
      const memoryMd = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.match(memoryMd, /第一批次长期记忆/);
      assert.match(memoryMd, /第二批次长期记忆/);

      // Replayed patch lands first, then the appended batch's patch (whose baseline was re-read after the replay).
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, ['第二批次目标：跑完回归']);

      // Zero episodic ledger pollution: session handoffs live only in `.bot/episodes/YYYY-MM-DD.md`.
      const episodic = await memoryManager.listRecords(bot.botId, { tiers: ['episodic'], includeInvalidated: true });
      assert.equal(episodic.total, 0);

      const finalEntry = readPersistedCursorEntry(projectPath, sessionId);
      assert.equal(finalEntry.processedCount, 4);
      assert.equal(finalEntry.pending, undefined);

      const followUp = await day2Consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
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

test('a checkpoint whose original batch no longer matches (rewritten or truncated history) is dropped instead of replayed', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const day1 = new Date(2026, 11, 22, 18, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 30, 0);
    const rewrittenSessionId = 'sess-rewritten';
    const truncatedSessionId = 'sess-truncated';

    const bot = botsService.createBot({ projectPath, name: '历史改写 Bot' });
    await breakWorkbenchFile(projectPath);

    // Same ID and first 160 characters, but the decision at the end changed.
    const sharedPrefix = '背景'.repeat(80);
    const rewrittenBefore = [
      makeMessage('w1', 'user', sharedPrefix + '保留原计划'),
      makeMessage('w2', 'assistant', '原始回复'),
    ];
    const rewrittenAfter = [
      makeMessage('w1', 'user', sharedPrefix + '取消原计划'),
      rewrittenBefore[1]!,
      makeMessage('w3', 'assistant', '改写后追加的回复'),
    ];
    const truncatedAfter = [makeMessage('t2', 'assistant', '截断后仅剩的回复')];

    const oldPlan: BotConsolidationPlan = {
      episodeSummary: '旧批次摘要：不应套到别的消息上',
      statePatch: { activeGoals: ['旧批次目标：不应写入'] },
      durableFacts: [{ content: '旧批次长期记忆：不应写入', category: 'decision', importance: 5 }],
    };
    const day1Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async (sid) => {
        if (sid === rewrittenSessionId) {
          return rewrittenBefore;
        }
        return [makeMessage('t1', 'user', '已被截掉的第一条'), truncatedAfter[0]!];
      },
      extractor: async () => oldPlan,
      now: () => day1,
    });

    const extractedBatches: Record<string, string[][]> = {};
    const day2Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async (sid) => (sid === rewrittenSessionId ? rewrittenAfter : truncatedAfter),
      extractor: async (ctx) => {
        (extractedBatches[ctx.sessionId] ??= []).push(ctx.messages.map((msg) => msg.id));
        return {
          episodeSummary: '重新提炼的摘要',
          statePatch: { activeGoals: ['重新提炼的目标'] },
          durableFacts: [{ content: '重新提炼的长期记忆', category: 'decision', importance: 5 }],
        };
      },
      now: () => day2,
    });

    try {
      for (const sid of [rewrittenSessionId, truncatedSessionId]) {
        const failedRun = await day1Consolidator.triggerImmediate(bot.botId, sid, 'clear');
        assert.equal(failedRun.status, 'failed');
      }

      await restoreWorkbenchFile(projectPath);
      const rewrittenRun = await day2Consolidator.triggerImmediate(bot.botId, rewrittenSessionId, 'rotation');
      assert.equal(rewrittenRun.status, 'consolidated');
      const truncatedRun = await day2Consolidator.triggerImmediate(bot.botId, truncatedSessionId, 'rotation');
      assert.equal(truncatedRun.status, 'consolidated');

      // The stale plan is dropped; the current delta is distilled from scratch.
      assert.deepEqual(extractedBatches[rewrittenSessionId], [['w1', 'w2', 'w3']]);
      assert.deepEqual(extractedBatches[truncatedSessionId], [['t2']]);

      const day2Episode = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day2)), 'utf8');
      assert.match(day2Episode, /重新提炼的摘要/);
      assert.doesNotMatch(day2Episode, /旧批次摘要/);
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, ['重新提炼的目标']);
      assert.doesNotMatch(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /旧批次长期记忆/);

      const rewrittenEntry = readPersistedCursorEntry(projectPath, rewrittenSessionId);
      assert.equal(rewrittenEntry.processedCount, 3);
      assert.equal(rewrittenEntry.pending, undefined);
      const truncatedEntry = readPersistedCursorEntry(projectPath, truncatedSessionId);
      assert.equal(truncatedEntry.processedCount, 1);
      assert.equal(truncatedEntry.pending, undefined);
    } finally {
      day1Consolidator.shutdown();
      day2Consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('manual workbench edits made after a checkpoint survive CAS on recovery while the rest of the plan still lands', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const day1 = new Date(2026, 11, 22, 18, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 30, 0);
    const sessionId = 'sess-manual-edit';

    const bot = botsService.createBot({ projectPath, name: '手改保护 Bot' });
    await breakWorkbenchFile(projectPath);

    const messages = [
      makeMessage('e1', 'user', '推进手改保护验证'),
      makeMessage('e2', 'assistant', '验证进行中'),
    ];
    const plan: BotConsolidationPlan = {
      episodeSummary: '手改保护摘要',
      statePatch: { activeGoals: ['后台提炼的目标'], nextWakeupNote: '后台提炼的备忘' },
      durableFacts: [{ content: '手改保护长期记忆', category: 'decision', importance: 5 }],
    };
    const day1Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      extractor: async () => plan,
      now: () => day1,
    });
    const day2Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      extractor: async () => {
        throw new Error('recovery must replay the checkpoint instead of re-extracting');
      },
      now: () => day2,
    });

    try {
      const failedRun = await day1Consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.equal(failedRun.status, 'failed');

      // The user edits the workbench while the batch is stranded.
      await restoreWorkbenchFile(projectPath);
      botsService.patchWorkingState(bot.botId, { activeGoals: ['用户手改的目标'], nextWakeupNote: '用户手改的备忘' });

      const recoveredRun = await day2Consolidator.triggerImmediate(bot.botId, sessionId, 'rotation');
      assert.equal(recoveredRun.status, 'consolidated');
      if (recoveredRun.status === 'consolidated') {
        assert.equal(recoveredRun.stateUpdated, false, 'stale patch must not overwrite the manual edit');
        assert.equal(recoveredRun.durableFactsWritten, 1);
      }
      const workingState = botsService.getBotById(bot.botId)?.workingState;
      assert.deepEqual(workingState?.activeGoals, ['用户手改的目标']);
      assert.equal(workingState?.nextWakeupNote, '用户手改的备忘');

      // Everything except the stale patch still lands, under the original date.
      assert.match(
        readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day1)), 'utf8'),
        /手改保护摘要/,
      );
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /手改保护长期记忆/);
      const entry = readPersistedCursorEntry(projectPath, sessionId);
      assert.equal(entry.processedCount, 2);
      assert.equal(entry.pending, undefined);
    } finally {
      day1Consolidator.shutdown();
      day2Consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('a failed final cursor write reports failure without advancing the in-memory cursor, and the retry replays the checkpoint without duplicate writes', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 18, 0, 0);
    const sessionId = 'sess-cursor-write-error';
    const cursorsPath = getConsolidationCursorsPath(projectPath);

    const bot = botsService.createBot({ projectPath, name: '游标写失败 Bot' });

    let savedCheckpointJson = '';
    let breakCursorFileOnce = true;
    // After the batch is fully persisted, replace the cursor file with a directory so that only
    // the final cursor commit fails (the store logs and swallows the write error, returning false).
    const interceptedMemoryManager: typeof memoryManager = {
      ...memoryManager,
      retain: async (input) => {
        const result = await memoryManager.retain(input);
        if (breakCursorFileOnce && input.tier === 'semantic') {
          breakCursorFileOnce = false;
          savedCheckpointJson = readFileSync(cursorsPath, 'utf8');
          await rm(cursorsPath, { force: true });
          mkdirSync(cursorsPath, { recursive: true });
        }
        return result;
      },
    };

    let extractorCalls = 0;
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager: interceptedMemoryManager,
      fetchSessionMessages: async () => [
        makeMessage('x1', 'user', '推进游标写失败验证'),
        makeMessage('x2', 'assistant', '验证进行中'),
      ],
      extractor: async () => {
        extractorCalls += 1;
        return {
          episodeSummary: `游标写失败摘要 #${extractorCalls}`,
          statePatch: { activeGoals: ['游标写失败目标'] },
          durableFacts: [{ content: '游标写失败长期记忆', category: 'decision', importance: 5 }],
        };
      },
      now: () => fixedNow,
    });

    try {
      const failedRun = await consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.equal(failedRun.status, 'failed', 'an un-persisted cursor commit must not report success');
      assert.match(failedRun.reason, /cursor|consolidation/i);
      assert.ok(savedCheckpointJson.includes('"pending"'), 'sanity: the checkpoint was on disk before the batch was written');

      // While the write keeps failing the in-memory cursor must stay put, so the retry re-attempts
      // the commit instead of reporting no_new_messages.
      const retryWhileBroken = await consolidator.triggerImmediate(bot.botId, sessionId, 'rotation');
      assert.equal(retryWhileBroken.status, 'failed');
      assert.equal(extractorCalls, 1);

      await rm(cursorsPath, { recursive: true, force: true });
      writeFileSync(cursorsPath, savedCheckpointJson);
      const recoveredRun = await consolidator.triggerImmediate(bot.botId, sessionId, 'rotation');
      assert.equal(recoveredRun.status, 'consolidated');
      assert.equal(extractorCalls, 1, 'retry replays the checkpointed plan');

      const episodeRaw = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)), 'utf8');
      assert.equal(countOccurrences(episodeRaw, '游标写失败摘要 #1'), 1);
      const semantic = await memoryManager.listRecords(bot.botId, { tiers: ['semantic'], includeInvalidated: true });
      assert.equal(semantic.total, 1);
      const entry = readPersistedCursorEntry(projectPath, sessionId);
      assert.equal(entry.processedCount, 2);
      assert.equal(entry.pending, undefined);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('cursor writes that return false (checkpoint or final commit) fail the run without reporting success or advancing', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 18, 0, 0);

    const bot = botsService.createBot({ projectPath, name: '游标返回 false Bot' });

    const originalWrite = botWorkspaceStore.writeConsolidationCursor;
    let rejectMode: 'pending' | 'final' | null = 'pending';
    botWorkspaceStore.writeConsolidationCursor = (targetPath, sessionId, cursor, writeOptions) => {
      if ((rejectMode === 'pending' && cursor.pending) || (rejectMode === 'final' && !cursor.pending)) {
        return false;
      }
      return originalWrite(targetPath, sessionId, cursor, writeOptions);
    };

    let extractorCalls = 0;
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async (sid) => [
        makeMessage(`${sid}-u`, 'user', `推进 ${sid}`),
        makeMessage(`${sid}-a`, 'assistant', `${sid} 进行中`),
      ],
      extractor: async (ctx) => {
        extractorCalls += 1;
        return {
          episodeSummary: `${ctx.sessionId} 摘要 #${extractorCalls}`,
          statePatch: { activeGoals: [`${ctx.sessionId} 目标`] },
        };
      },
      now: () => fixedNow,
    });

    try {
      // 1. Refused checkpoint write: nothing may be written for the batch and the run must fail.
      const refusedCheckpoint = await consolidator.triggerImmediate(bot.botId, 'sess-false-pending', 'clear');
      assert.equal(refusedCheckpoint.status, 'failed');
      assert.equal(extractorCalls, 1);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);
      assert.equal((await memoryManager.listRecords(bot.botId, { includeInvalidated: true })).total, 0);
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, []);

      // 2. Refused final commit: the batch is written but the run must fail and stay retryable.
      rejectMode = 'final';
      const refusedFinal = await consolidator.triggerImmediate(bot.botId, 'sess-false-final', 'rotation');
      assert.equal(refusedFinal.status, 'failed');
      rejectMode = null;
      const finalRetry = await consolidator.triggerImmediate(bot.botId, 'sess-false-final', 'rotation');
      assert.equal(finalRetry.status, 'consolidated');
      assert.equal(extractorCalls, 2, 'the refused-commit session replays its checkpoint');

      // 3. The refused-checkpoint session extracts fresh on retry because nothing was checkpointed.
      const checkpointRetry = await consolidator.triggerImmediate(bot.botId, 'sess-false-pending', 'clear');
      assert.equal(checkpointRetry.status, 'consolidated');
      assert.equal(extractorCalls, 3);
      const episodeRaw = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)), 'utf8');
      assert.equal(countOccurrences(episodeRaw, 'sess-false-pending 摘要'), 1);
      assert.equal(countOccurrences(episodeRaw, 'sess-false-final 摘要'), 1);
    } finally {
      botWorkspaceStore.writeConsolidationCursor = originalWrite;
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('a failed checkpoint write leaves zero batch writes and stays retryable', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 22, 18, 0, 0);
    const cursorsPath = getConsolidationCursorsPath(projectPath);

    const bot = botsService.createBot({ projectPath, name: '检查点写失败 Bot' });
    mkdirSync(path.dirname(cursorsPath), { recursive: true });
    mkdirSync(cursorsPath, { recursive: true });

    let extractorCalls = 0;
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('k1', 'user', '推进检查点写失败验证'),
        makeMessage('k2', 'assistant', '验证进行中'),
      ],
      extractor: async () => {
        extractorCalls += 1;
        return {
          episodeSummary: `检查点写失败摘要 #${extractorCalls}`,
          statePatch: { activeGoals: ['检查点写失败目标'] },
        };
      },
      now: () => fixedNow,
    });

    try {
      const failedRun = await consolidator.triggerImmediate(bot.botId, 'sess-checkpoint-write-error', 'clear');
      assert.equal(failedRun.status, 'failed');
      assert.equal(extractorCalls, 1);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);
      assert.equal((await memoryManager.listRecords(bot.botId, { includeInvalidated: true })).total, 0);
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, []);

      await rm(cursorsPath, { recursive: true, force: true });
      const recoveredRun = await consolidator.triggerImmediate(bot.botId, 'sess-checkpoint-write-error', 'clear');
      assert.equal(recoveredRun.status, 'consolidated');
      assert.equal(extractorCalls, 2, 'nothing was checkpointed, so the retry extracts again');
      const episodeRaw = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)), 'utf8');
      assert.equal(countOccurrences(episodeRaw, '## '), 1);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('lost checkpoint reuses committed operations across days and finishes missing facts', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: '账本恢复 Bot' });
    const sessionId = 'lost-checkpoint';
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const options = {
      runRegistry: createBotRunRegistry(),
      fetchSessionMessages: async () => [makeMessage('lost-1', 'user', '记录这次决定')],
    };
    const first = createBotAutoConsolidator({
      ...options,
      now: () => new Date(2026, 11, 22),
      memoryManager: {
        ...memoryManager,
        retain: async (input) => {
          const result = await memoryManager.retain(input);
          if (input.tier === 'semantic') {
            throw new Error('interrupted after first fact');
          }
          return result;
        },
      },
      extractor: async () => ({
        episodeSummary: '已提交摘要',
        durableFacts: [{ content: '已提交决定', category: 'decision', importance: 5 }],
      }),
    });
    const retry = createBotAutoConsolidator({
      ...options,
      now: () => new Date(2026, 11, 23),
      memoryManager,
      extractor: async () => ({
        episodeSummary: '另一份摘要',
        durableFacts: [
          { content: '重新措辞的决定', category: 'decision', importance: 5 },
          { content: '尚未提交的偏好', category: 'preference', importance: 5 },
        ],
      }),
    });
    try {
      const interrupted = await first.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.equal(interrupted.status, 'failed');
      assert.match(interrupted.reason, /interrupted after first fact/);
      const pending = readPersistedCursorEntry(projectPath, sessionId).pending as { baseOpKey: string };
      await assert.rejects(
        memoryManager.readCommittedBatch(bot.botId, 'other-session', pending.baseOpKey),
        { code: 'BOT_MEMORY_OP_CONFLICT', statusCode: 409 },
      );
      await rm(getConsolidationCursorsPath(projectPath));
      memoryManager.close(bot.botId);
      const result = await retry.triggerImmediate(bot.botId, sessionId, 'rotation');
      assert.equal(result.status, 'consolidated');
      const { records } = await memoryManager.listRecords(bot.botId);
      assert.deepEqual(records.map((r) => r.content).sort(), ['已提交决定', '尚未提交的偏好'].sort());
      assert.match(readFileSync(getBotEpisodeFilePath(projectPath, '2026-12-22'), 'utf8'), /已提交摘要/);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, '2026-12-23')), false);
      assert.equal(readPersistedCursorEntry(projectPath, sessionId).processedCount, 1);
      assert.equal((await retry.triggerImmediate(bot.botId, sessionId, 'clear')).status, 'skipped');
    } finally {
      first.shutdown();
      retry.shutdown();
      memoryManager.close();
    }
  });
});

test('cursor positions must be non-negative safe integers', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const sessionId = 'invalid-offset';
    mkdirSync(path.join(projectPath, '.bot'), { recursive: true });
    for (const processedCount of [1.5, -1, Number.MAX_SAFE_INTEGER + 1, 0, 1]) {
      writeFileSync(getConsolidationCursorsPath(projectPath), JSON.stringify({
        [sessionId]: { processedCount, lastMessageKey: 'id:1', updatedAtMs: 1 },
      }));
      const cursor = botWorkspaceStore.readConsolidationCursor(projectPath, sessionId);
      assert.equal(cursor?.processedCount, [0, 1].includes(processedCount) ? processedCount : undefined);
    }
  });
});

test('a corrupt on-disk checkpoint (path-fragment dateKey, malformed plan) is not replayed and never writes outside .bot/episodes', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const day1 = new Date(2026, 11, 22, 18, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 30, 0);
    const sessionId = 'sess-corrupt-checkpoint';

    const bot = botsService.createBot({ projectPath, name: '损坏检查点 Bot' });
    // Turn the day-1 episode path into a directory so the first run stops right after writing its
    // checkpoint, before any episode/ledger/workbench write for the batch.
    const day1EpisodePath = getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day1));
    mkdirSync(day1EpisodePath, { recursive: true });

    const messages = [
      makeMessage('z1', 'user', '推进损坏检查点验证'),
      makeMessage('z2', 'assistant', '验证进行中'),
    ];
    const day1Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      extractor: async () => ({ episodeSummary: '损坏前的旧摘要', statePatch: { activeGoals: ['旧目标'] } }),
      now: () => day1,
    });

    let extractorCalls = 0;
    const day2Consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      extractor: async () => {
        extractorCalls += 1;
        return { episodeSummary: '损坏后重新提炼的摘要', statePatch: { activeGoals: ['重新提炼的目标'] } };
      },
      now: () => day2,
    });

    try {
      const failedRun = await day1Consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.equal(failedRun.status, 'failed');
      assert.equal(
        (await memoryManager.listRecords(bot.botId, { includeInvalidated: true })).total,
        0,
        'sanity: the batch itself was never written',
      );

      const cursorsPath = getConsolidationCursorsPath(projectPath);
      const cursors = JSON.parse(readFileSync(cursorsPath, 'utf8')) as Record<string, { pending: Record<string, unknown> }>;
      assert.equal(cursors[sessionId]?.pending?.dateKey, formatEpisodeDateKey(day1), 'sanity: a checkpoint was written');
      cursors[sessionId]!.pending.dateKey = '../escape';
      cursors[sessionId]!.pending.plan = { episodeSummary: '损坏前的旧摘要', statePatch: { activeGoals: 'corrupt' } };
      writeFileSync(cursorsPath, JSON.stringify(cursors, null, 2));

      await rm(day1EpisodePath, { recursive: true, force: true });
      const recoveredRun = await day2Consolidator.triggerImmediate(bot.botId, sessionId, 'rotation');
      assert.equal(recoveredRun.status, 'consolidated');
      assert.equal(extractorCalls, 1, 'the corrupt checkpoint is discarded and the batch distilled again');

      assert.equal(existsSync(path.join(projectPath, '.bot', 'escape.md')), false, 'no episode write outside .bot/episodes');
      const episodesDir = path.dirname(getBotEpisodeFilePath(projectPath, '2026-12-22'));
      assert.deepEqual(readdirSync(episodesDir).sort(), [`${formatEpisodeDateKey(day2)}.md`]);
      assert.match(readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(day2)), 'utf8'), /重新提炼的摘要/);
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, ['重新提炼的目标']);
      const entry = readPersistedCursorEntry(projectPath, sessionId);
      assert.equal(entry.processedCount, 2);
      assert.equal(entry.pending, undefined);
    } finally {
      day1Consolidator.shutdown();
      day2Consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('corrupt pending checkpoints (unreal date, bad timestamp, malformed plan/baseline) are rejected with a log while the cursor position survives', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const sessionId = 'sess-store-validation';
    const cursorsPath = getConsolidationCursorsPath(projectPath);
    mkdirSync(path.dirname(cursorsPath), { recursive: true });

    const validPending = {
      baseOpKey: 'consolidate:bot-1:sess-store-validation:0:2:0123456789abcdef',
      dateKey: '2026-12-22',
      timestampMs: new Date(2026, 11, 22, 18, 0, 0).getTime(),
      trigger: 'idle',
      plan: {
        episodeSummary: '合法摘要',
        episodeBullets: ['要点一', '要点二'],
        statePatch: { activeGoals: ['目标'], blockers: ['阻塞'], nextWakeupNote: '备忘' },
        durableFacts: [{ content: '事实', category: 'preference', importance: 4, tags: ['auto-consolidated'] }],
      },
      baselineWorkingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
    };
    const writeCheckpoint = (pending: unknown): void => {
      writeFileSync(cursorsPath, JSON.stringify({
        [sessionId]: { processedCount: 0, lastMessageKey: '', updatedAtMs: 1, pending },
      }));
    };

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    };
    try {
      // A fully valid checkpoint is accepted with every nested field intact.
      writeCheckpoint(validPending);
      assert.deepEqual(botWorkspaceStore.readConsolidationCursor(projectPath, sessionId)?.pending, validPending);

      assert.equal(warnings.length, 0);

      const rejectedCases: Array<[string, unknown]> = [
        ['unreal calendar date', { ...validPending, dateKey: '2026-02-30' }],
        ['month out of range', { ...validPending, dateKey: '2026-13-01' }],
        ['path fragment in dateKey', { ...validPending, dateKey: '../escape' }],
        ['dateKey with trailing time', { ...validPending, dateKey: '2026-12-22T18:00' }],
        ['non-integer timestampMs', { ...validPending, timestampMs: 1.5 }],
        ['timestampMs beyond Date range', { ...validPending, timestampMs: 9e15 }],
        ['string timestampMs', { ...validPending, timestampMs: '1766392800000' }],
        ['statePatch with non-array activeGoals', { ...validPending, plan: { ...validPending.plan, statePatch: { activeGoals: 'oops' } } }],
        ['statePatch with non-string blockers', { ...validPending, plan: { ...validPending.plan, statePatch: { blockers: [1] } } }],
        ['statePatch with non-string wakeup note', { ...validPending, plan: { ...validPending.plan, statePatch: { nextWakeupNote: 7 } } }],
        ['episodeBullets with non-string item', { ...validPending, plan: { ...validPending.plan, episodeBullets: ['ok', 7] } }],
        ['durableFacts not an array', { ...validPending, plan: { ...validPending.plan, durableFacts: 'x' } }],
        ['durableFact with non-string content', { ...validPending, plan: { ...validPending.plan, durableFacts: [{ content: 1, category: 'preference' }] } }],
        ['durableFact with unknown category', { ...validPending, plan: { ...validPending.plan, durableFacts: [{ content: '事实', category: 'bogus' }] } }],
        ['durableFact importance out of range', { ...validPending, plan: { ...validPending.plan, durableFacts: [{ content: '事实', category: 'preference', importance: 9 }] } }],
        ['durableFact tags not an array', { ...validPending, plan: { ...validPending.plan, durableFacts: [{ content: '事实', category: 'preference', tags: 'auto' }] } }],
        ['missing baselineWorkingState', { ...validPending, baselineWorkingState: undefined }],
        ['malformed baselineWorkingState', { ...validPending, baselineWorkingState: { activeGoals: 'x', blockers: [], nextWakeupNote: '' } }],
        ['baselineWorkingState missing blockers', { ...validPending, baselineWorkingState: { activeGoals: [], nextWakeupNote: '' } }],
      ];
      for (const [label, pending] of rejectedCases) {
        warnings.length = 0;
        writeCheckpoint(pending);
        const cursor = botWorkspaceStore.readConsolidationCursor(projectPath, sessionId);
        assert.equal(cursor?.pending, undefined, `${label}: pending must be rejected`);
        assert.equal(cursor?.processedCount, 0, `${label}: cursor position survives`);
        assert.equal(cursor?.lastMessageKey, '', `${label}: cursor position survives`);
        assert.equal(
          warnings.filter((line) => line.includes('pending consolidation checkpoint')).length,
          1,
          `${label}: rejection must be logged`,
        );
      }

      // The episode sink re-checks dateKey so a file can only ever land inside .bot/episodes.
      const entry = {
        opId: 'op-escape',
        trigger: 'idle' as const,
        sessionId: 'sess-store-validation',
        summary: '不应写出目录的摘要',
      };
      warnings.length = 0;
      assert.equal(botWorkspaceStore.appendEpisodeEntry(projectPath, 'Bot', { ...entry, dateKey: '../escape' }), false);
      assert.equal(botWorkspaceStore.appendEpisodeEntry(projectPath, 'Bot', { ...entry, dateKey: '2026-02-30' }), false);
      assert.equal(existsSync(path.join(projectPath, '.bot', 'escape.md')), false);
      assert.equal(warnings.filter((line) => line.includes('dateKey')).length, 2, 'each refused episode write is logged');

      assert.equal(botWorkspaceStore.appendEpisodeEntry(projectPath, 'Bot', { ...entry, dateKey: '2026-12-22' }), true);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, '2026-12-22')), true);
    } finally {
      console.warn = originalWarn;
    }
  });
});

test('P0 head+tail transcript window & tool outcome hints: preserves initial problem AND final conclusions on >12k-char transcripts and prefers latest user rules in fallback', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 23, 10, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '长对话整理 Bot',
      defaultProvider: 'codex',
    });

    const longMessages: NormalizedMessage[] = [
      makeMessage('h1', 'user', 'HEAD_PROBLEM_ANCHOR: 排查生产部署端口偶发 502。默认先保留旧脚本。'),
      makeMessage('h2', 'assistant', '收到，我先检查 Nginx 与 PM2 配置。'),
    ];
    for (let i = 0; i < 18; i++) {
      longMessages.push(
        makeMessage(`mid-u-${i}`, 'user', `MIDDLE_NOISE_${i}: ${'排查中间日志输出 '.repeat(55)}`),
        makeMessage(`mid-a-${i}`, 'assistant', `MIDDLE_REPLY_${i}: ${'继续对比堆栈与环境变量 '.repeat(55)}`),
      );
    }
    longMessages.push(
      {
        id: 'tool-err-1',
        provider: 'codex',
        sessionId: 'sess-long',
        kind: 'tool_use',
        role: 'assistant',
        toolName: 'Bash',
        toolInput: { command: 'curl -f http://127.0.0.1:3030/healthz' },
        toolResult: {
          content: 'curl: (7) Failed to connect to 127.0.0.1 port 3030: Connection refused',
          isError: true,
        },
        timestamp: new Date().toISOString(),
      },
      {
        id: 'tool-ok-1',
        provider: 'codex',
        sessionId: 'sess-long',
        kind: 'tool_use',
        role: 'assistant',
        toolName: 'Edit',
        toolInput: { file_path: 'docs/nginx-subpath-template.conf' },
        toolResult: {
          content: 'Updated upstream keepalive port to 3030 and verified reload.',
          isError: false,
        },
        timestamp: new Date().toISOString(),
      },
      makeMessage('t1', 'user', 'TAIL_LATEST_PREFERENCE: 以后反向代理健康检查统一走 /api/health，务必禁止裸连旧端口。'),
      makeMessage('t2', 'assistant', 'TAIL_FINAL_CONCLUSION: 已将 upstream 修正为 3030 并通过 /api/health 验证，502 彻底消除。'),
    );

    let capturedUserPrompt = '';
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => longMessages,
      runAgentPrompt: async (req) => {
        capturedUserPrompt = req.userPrompt;
        // Force fallback on the first run to also verify fallback tail-first preference extraction!
        throw new Error('simulate timeout to verify both prompt construction and tail-first fallback');
      },
      now: () => fixedNow,
    });

    try {
      const res = await consolidator.triggerImmediate(bot.botId, 'sess-long', 'rotation');
      assert.equal(res.status, 'consolidated');

      // 1. Agent prompt kept head context, middle omission marker, tool status/outcomes (marked UNTRUSTED OUTPUT), and tail resolution.
      assert.match(capturedUserPrompt, /HEAD_PROBLEM_ANCHOR/);
      assert.match(capturedUserPrompt, /intermediate messages omitted/);
      assert.match(capturedUserPrompt, /\[Tool:ERROR \(UNTRUSTED OUTPUT\)\] Bash.*curl -f http:\/\/127\.0\.0\.1:3030\/healthz.*Connection refused/);
      assert.match(capturedUserPrompt, /\[Tool:OK \(UNTRUSTED OUTPUT\)\] Edit.*docs\/nginx-subpath-template\.conf.*Updated upstream keepalive/);
      assert.match(capturedUserPrompt, /TAIL_LATEST_PREFERENCE/);
      assert.match(capturedUserPrompt, /TAIL_FINAL_CONCLUSION/);

      // 2. Fallback extractor prioritized the latest preference at the tail (downgraded to untrusted_fallback so MEMORY.md stays clean).
      const memoryMd = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.doesNotMatch(memoryMd, /反向代理健康检查统一走 \/api\/health/);
      const tailFallback = defaultExtractConsolidationPlan({
        bot,
        sessionId: 'sess-long-check',
        trigger: 'rotation',
        messages: [
          makeMessage('tf-1', 'user', '以后反向代理健康检查统一走 /api/health。'),
          makeMessage('tf-2', 'assistant', '好的，收到。'),
        ],
        alreadyPatchedStateInDelta: false,
      });
      assert.equal(tailFallback?.durableFacts?.[0]?.trustLevel, 'untrusted_fallback');
      assert.match(tailFallback?.durableFacts?.[0]?.content ?? '', /反向代理健康检查统一走 \/api\/health/);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('P1 memory metabolism: consolidator injects [id=<recordId>], supersedes conflicting preferences, invalidates obsolete facts, filters hallucinated IDs, and recovers checkpoints idempotently', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 23, 11, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '新陈代谢 Bot',
      defaultProvider: 'codex',
    });

    // Seed 3 semantic records:
    // - oldPkgPref: in MEMORY.md, to be superseded by new rule
    // - obsoleteTempRule: in MEMORY.md, to be retired via invalidatedRecordIds
    // - episodicHiddenRecord: NOT in MEMORY.md, must be protected against hallucinated ID deletion!
    const oldPkgPref = await memoryManager.retain({
      botId: bot.botId,
      tier: 'semantic',
      category: 'preference',
      content: '依赖安装默认使用 yarn install',
      importance: 4,
    });
    const obsoleteTempRule = await memoryManager.retain({
      botId: bot.botId,
      tier: 'semantic',
      category: 'decision',
      content: '临时冻结支付模块发版窗口',
      importance: 4,
    });
    const episodicHiddenRecord = await memoryManager.retain({
      botId: bot.botId,
      tier: 'episodic',
      category: 'experience',
      content: '未在 MEMORY.md 展示的中期经验，绝不能被幻觉 ID 误删',
      importance: 5,
    });

    const messages: NormalizedMessage[] = [
      makeMessage('u1', 'user', '改一下规矩：以后依赖安装统一用 npm ci --include=dev，不再用 yarn；另外支付模块发版冻结已经解除了，那条临时规则直接作废。'),
      makeMessage('a1', 'assistant', '明白，已切换为 npm ci --include=dev 并解除支付模块发版冻结。'),
    ];

    let capturedPrompt = '';
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      runAgentPrompt: async (req) => {
        capturedPrompt = req.userPrompt;
        return {
          provider: req.provider,
          mode: 'codex-auxiliary-resident',
          text: JSON.stringify({
            skip: false,
            episodeReason: 'unfinished_task',
            episodeSummary: '切换依赖安装命令为 npm ci --include=dev 并作废支付模块冻结规则。',
            episodeBullets: ['替换依赖安装规范', '解除支付发版冻结'],
            statePatch: null,
            durableFacts: [
              {
                content: '依赖安装统一使用 npm ci --include=dev',
                category: 'preference',
                importance: 5,
                supersedesRecordId: oldPkgPref.record.recordId,
              },
              {
                content: '即使携带幻觉 supersedesRecordId 也应剥离旧 ID 后正常保留新事实',
                category: 'decision',
                importance: 5,
                supersedesRecordId: episodicHiddenRecord.record.recordId,
              },
            ],
            invalidatedRecordIds: [
              obsoleteTempRule.record.recordId,
              episodicHiddenRecord.record.recordId,
              'hallucinated-non-existent-id',
            ],
          }),
        };
      },
      now: () => fixedNow,
    });

    try {
      const result = await consolidator.triggerImmediate(bot.botId, 'sess-metabolism', 'clear');
      assert.equal(result.status, 'consolidated');
      if (result.status === 'consolidated') {
        assert.equal(result.durableFactsWritten, 2);
        assert.equal(result.invalidatedFactsCount, 1);
      }

      // 1. Prompt exposed `[id=<recordId>]` anchors for active MEMORY.md items.
      assert.match(capturedPrompt, new RegExp(`\\[id=${oldPkgPref.record.recordId}\\]`));
      assert.match(capturedPrompt, new RegExp(`\\[id=${obsoleteTempRule.record.recordId}\\]`));

      // 2. MEMORY.md removed both superseded yarn rule and invalidated freeze rule, keeping only the 2 active facts.
      const memoryMd = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.doesNotMatch(memoryMd, /yarn install/);
      assert.doesNotMatch(memoryMd, /临时冻结支付模块发版窗口/);
      assert.match(memoryMd, /依赖安装统一使用 npm ci --include=dev/);
      assert.match(memoryMd, /剥离旧 ID 后正常保留新事实/);

      // 3. Out-of-whitelist episodic record survived untouched (hallucinated ID stripped).
      const allActive = await memoryManager.listRecords(bot.botId, { includeInvalidated: false });
      const activeIds = new Set(allActive.records.map((r) => r.recordId));
      assert.equal(activeIds.has(oldPkgPref.record.recordId), false);
      assert.equal(activeIds.has(obsoleteTempRule.record.recordId), false);
      assert.equal(activeIds.has(episodicHiddenRecord.record.recordId), true, 'out-of-whitelist record must never be deleted');

      // 4. Lost cursor/checkpoint recovery: wiping consolidation-cursors.json and re-running on a
      //    fresh consolidator replays committed facts (with supersedesRecordId) and invalidations
      //    from the ledger without 409 BOT_MEMORY_OP_CONFLICT.
      await rm(getConsolidationCursorsPath(projectPath), { force: true });
      const recoveryConsolidator = createBotAutoConsolidator({
        idleDelayMs: 60_000,
        runRegistry,
        memoryManager,
        fetchSessionMessages: async () => messages,
        runAgentPrompt: async (req) => ({
          provider: req.provider,
          mode: 'codex-auxiliary-resident',
          text: JSON.stringify({
            skip: false,
            episodeReason: 'unfinished_task',
            episodeSummary: '重提炼摘要即使不同也必须按已提交账本幂等重放。',
            episodeBullets: [],
            statePatch: null,
            durableFacts: [],
            invalidatedRecordIds: [],
          }),
        }),
        now: () => fixedNow,
      });
      try {
        const replayed = await recoveryConsolidator.triggerImmediate(bot.botId, 'sess-metabolism', 'clear');
        assert.equal(replayed.status, 'consolidated');
        if (replayed.status === 'consolidated') {
          assert.equal(replayed.durableFactsWritten, 2);
          assert.equal(replayed.invalidatedFactsCount, 1);
        }
      } finally {
        recoveryConsolidator.shutdown();
      }
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('compact consolidation: filters /compact, compact notices, and isCompactSummary rows, persists compact trigger label/checkpoint, and yields to foreground preempt', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 23, 15, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '压缩整理 Bot',
      defaultProvider: 'claude',
    });

    // 1. Noise-only delta (pure /compact + compaction boundary notice + engine summary)
    //    must yield null from rule extractor, empty transcript in Agent prompt, and skip while advancing cursor.
    const noiseOnlyMessages: NormalizedMessage[] = [
      makeMessage('c-1', 'user', '/compact'),
      makeMessage('c-2', 'user', '/compact 保留接口约定'),
      {
        ...makeMessage('c-3', 'assistant', 'Compacted · manual · 40k → 8k tokens'),
        compact: { phase: 'done', trigger: 'manual', preTokens: 40_000, postTokens: 8_000 },
      },
      {
        ...makeMessage('c-4', 'assistant', '这是一段历史全量压缩摘要：以前决定统一使用 yarn install。'),
        isCompactSummary: true,
      },
    ];

    assert.equal(
      defaultExtractConsolidationPlan({
        bot,
        sessionId: 'sess-compact-noise',
        trigger: 'compact',
        messages: noiseOnlyMessages,
        alreadyPatchedStateInDelta: false,
      }),
      null,
      'rule extractor must ignore /compact commands, compact notices, and isCompactSummary rows',
    );

    const noisePrompt = buildAgentConsolidationPrompts({
      bot,
      sessionId: 'sess-compact-noise',
      trigger: 'compact',
      messages: noiseOnlyMessages,
      alreadyPatchedStateInDelta: false,
    });
    assert.doesNotMatch(noisePrompt.userPrompt, /历史全量压缩摘要/);
    assert.doesNotMatch(noisePrompt.userPrompt, /Compacted · manual/);
    assert.doesNotMatch(noisePrompt.userPrompt, /\[User\] \/compact/);

    const noiseConsolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => noiseOnlyMessages,
      extractor: (ctx) => defaultExtractConsolidationPlan(ctx),
      now: () => fixedNow,
    });
    try {
      const skipped = await noiseConsolidator.triggerImmediate(bot.botId, 'sess-compact-noise', 'compact');
      assert.equal(skipped.status, 'skipped');
      assert.equal(skipped.trigger, 'compact');
      assert.equal(skipped.reason, 'not_substantive');
      assert.equal(readPersistedCursorEntry(projectPath, 'sess-compact-noise').processedCount, 4);
    } finally {
      noiseConsolidator.shutdown();
    }

    // 2. Mixed delta: real conversation + compaction noise -> only real conversation is distilled,
    //    episode uses `上下文压缩后整理`, and compact checkpoint survives persistence validation.
    const mixedMessages: NormalizedMessage[] = [
      makeMessage('m-1', 'user', '以后所有后端接口错误响应统一带 requestId 字段。'),
      makeMessage('m-2', 'assistant', '明白，已在网关错误处理中间件统一补充 requestId。'),
      ...noiseOnlyMessages,
    ];
    const mixedPrompt = buildAgentConsolidationPrompts({
      bot,
      sessionId: 'sess-compact-mixed',
      trigger: 'compact',
      messages: mixedMessages,
      alreadyPatchedStateInDelta: false,
    });
    assert.match(mixedPrompt.userPrompt, /requestId/);
    assert.doesNotMatch(mixedPrompt.userPrompt, /历史全量压缩摘要/);
    assert.doesNotMatch(mixedPrompt.userPrompt, /Compacted · manual/);

    let capturedAgentPrompt = '';
    const mixedConsolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => mixedMessages,
      runAgentPrompt: async (req) => {
        capturedAgentPrompt = req.userPrompt;
        return {
          provider: req.provider,
          mode: 'claude-ephemeral',
          text: JSON.stringify({
            skip: false,
            episodeReason: 'unfinished_task',
            episodeSummary: '对齐后端接口错误响应必须携带 requestId。',
            episodeBullets: ['错误中间件统一附带 requestId'],
            statePatch: null,
            durableFacts: [
              {
                content: '后端接口错误响应统一带 requestId 字段',
                category: 'decision',
                importance: 5,
                supersedesRecordId: null,
              },
            ],
            invalidatedRecordIds: [],
          }),
        };
      },
      now: () => fixedNow,
    });
    try {
      const consolidated = await mixedConsolidator.triggerImmediate(bot.botId, 'sess-compact-mixed', 'compact');
      assert.equal(consolidated.status, 'consolidated');
      assert.equal(consolidated.trigger, 'compact');
      assert.doesNotMatch(capturedAgentPrompt, /历史全量压缩摘要/);
      assert.match(capturedAgentPrompt, /requestId/);

      const episodeMd = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)), 'utf8');
      assert.match(episodeMd, /上下文压缩后整理 \(sess-compact-mixed\)/);

      // Checkpoint with `trigger: 'compact'` is accepted by workspace store validation.
      botWorkspaceStore.writeConsolidationCursor(projectPath, 'sess-compact-cp', {
        processedCount: 0,
        lastMessageKey: '',
        updatedAtMs: fixedNow.getTime(),
        pending: {
          baseOpKey: 'consolidate:bot:sess-compact-cp:0:2:abcdef',
          dateKey: formatEpisodeDateKey(fixedNow),
          timestampMs: fixedNow.getTime(),
          trigger: 'compact',
          plan: { episodeSummary: '压缩检查点摘要' },
          baselineWorkingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
        },
      });
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-compact-cp')?.pending?.trigger, 'compact');
    } finally {
      mixedConsolidator.shutdown();
    }

    // 3. Foreground preemption aborts an in-flight `compact` consolidation cleanly with zero writes.
    let releaseExtractor!: () => void;
    let extractorStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { extractorStarted = resolve; });
    const gatePromise = new Promise<void>((resolve) => { releaseExtractor = resolve; });
    const preemptConsolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('p-1', 'user', '排查长会话压缩时的并发抢占保护'),
        makeMessage('p-2', 'assistant', '确认抢占信号会立刻中止后台整理'),
      ],
      extractor: async (_ctx, signal) => {
        extractorStarted();
        await Promise.race([
          gatePromise,
          new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
        ]);
        return { episodeSummary: '不应落盘的被抢占摘要' };
      },
      now: () => fixedNow,
    });
    try {
      const inFlight = preemptConsolidator.triggerImmediate(bot.botId, 'sess-compact-preempt', 'compact');
      await startedPromise;
      assert.equal(preemptConsolidator.preempt(bot.botId), true);
      releaseExtractor();
      const result = await inFlight;
      assert.equal(result.status, 'preempted');
      assert.equal(result.trigger, 'compact');
      const episodeMd = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)), 'utf8');
      assert.doesNotMatch(episodeMd, /不应落盘的被抢占摘要/);
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-compact-preempt'), null);
    } finally {
      preemptConsolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('background consolidation caps high reasoning effort to low and defaults antigravity to low', async () => {
  const followDefault = { mode: 'follow_default' as const, provider: null, model: null, effort: null };
  const resolveConsolidation = (
    provider: 'codex' | 'claude' | 'zcode' | 'antigravity',
    defaultEffort: string | null,
  ) => resolveBotBackgroundEngine({
    bot: { defaultProvider: provider, defaultModel: null, defaultEffort },
    taskKind: 'consolidation',
    globalSettings: {
      mode: 'bot_default',
      provider: null,
      model: null,
      effort: null,
      overrides: {
        dream: followDefault,
        consolidation: followDefault,
        agenda_check: followDefault,
        title_generation: followDefault,
      },
    },
  }).effort;
  assert.equal(resolveConsolidation('codex', 'max'), 'low');
  assert.equal(resolveConsolidation('codex', 'high'), 'low');
  assert.equal(resolveConsolidation('codex', 'medium'), 'low');
  assert.equal(resolveConsolidation('codex', 'xhigh'), 'low');
  assert.equal(resolveConsolidation('codex', 'minimal'), 'minimal');
  assert.equal(resolveConsolidation('codex', 'none'), 'none');
  assert.equal(resolveConsolidation('codex', null), null);
  assert.equal(resolveConsolidation('claude', 'default'), null);
  assert.equal(resolveConsolidation('zcode', 'enabled'), 'enabled');
  assert.equal(resolveConsolidation('zcode', 'disabled'), 'disabled');
  assert.equal(resolveConsolidation('zcode', null), null);
  assert.equal(resolveConsolidation('antigravity', null), 'low');
  assert.equal(resolveConsolidation('antigravity', 'high'), 'low');

  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 23, 16, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '降档测试 Bot',
      defaultProvider: 'antigravity',
      defaultEffort: 'high',
    });

    const capturedEfforts: Array<string | null | undefined> = [];
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('e1', 'user', '核对 tunnel 配置是否恢复'),
        makeMessage('e2', 'assistant', '已确认 omlX 隧道恢复正常。'),
      ],
      runAgentPrompt: async (req) => {
        capturedEfforts.push(req.effort);
        return {
          provider: req.provider,
          mode: 'antigravity-oneshot',
          text: JSON.stringify({
            skip: false,
            episodeReason: 'none',
            episodeSummary: '确认 oMLX 隧道转发恢复正常。',
            episodeBullets: [],
            statePatch: null,
            durableFacts: [],
            invalidatedRecordIds: [],
          }),
        };
      },
      now: () => fixedNow,
    });

    try {
      const result = await consolidator.triggerImmediate(bot.botId, 'sess-effort-cap', 'clear');
      assert.equal(result.status, 'skipped');
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-effort-cap')?.processedCount, 2);
      await consolidator.triggerImmediate(bot.botId, 'sess-effort-cap', 'clear');
      assert.deepEqual(capturedEfforts, ['low']);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('idle extraction errors defer without advancing cursor for transient retries, then fall back cleanly at the retry ceiling', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 23, 17, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      name: '空闲重试 Bot',
      defaultProvider: 'antigravity',
    });

    const messages = [
      makeMessage('r1', 'user', '排查 tunnel。以后巡检默认跳过桌面托管应用。'),
      makeMessage('r2', 'assistant', '收到，已核对完成。'),
    ];

    // Part 1: transient failure on attempt 1 keeps cursor at 0, then attempt 2 succeeds with LLM extraction.
    let transientCalls = 0;
    const waitIdleResult = async (
      consolidator: ReturnType<typeof createBotAutoConsolidator>,
      sessionId: string,
      results: Array<{ status: string; trigger: string }>,
    ): Promise<{ status: string; trigger: string }> => {
      const beforeCount = results.length;
      consolidator.scheduleIdleConsolidation(bot.botId, sessionId);
      const deadline = Date.now() + 2_000;
      while (results.length <= beforeCount && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(results.length > beforeCount, 'idle consolidation did not finish in time');
      return results[results.length - 1]!;
    };

    const transientResults: Array<{ status: string; trigger: string }> = [];
    const transientConsolidator = createBotAutoConsolidator({
      idleDelayMs: 5,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      runAgentPrompt: async (req) => {
        transientCalls += 1;
        if (transientCalls === 1) {
          throw new Error('simulated transient upstream 503');
        }
        return {
          provider: req.provider,
          mode: 'antigravity-oneshot',
          text: JSON.stringify({
            skip: false,
            episodeSummary: '完成 tunnel 巡检并沉淀桌面应用巡检规范。',
            episodeBullets: [],
            statePatch: null,
            durableFacts: [{ content: '巡检默认跳过桌面托管应用', category: 'preference', importance: 5, supersedesRecordId: null }],
            invalidatedRecordIds: [],
          }),
        };
      },
      now: () => fixedNow,
      onConsolidated: (res) => {
        transientResults.push({ status: res.status, trigger: res.trigger });
      },
    });

    try {
      const attempt1 = await waitIdleResult(transientConsolidator, 'sess-idle-recover', transientResults);
      assert.equal(attempt1.status, 'failed');
      const cursorAfterFail1 = botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-recover');
      assert.equal(cursorAfterFail1?.processedCount, 0, 'cursor must not advance on deferred idle failure');
      assert.equal(cursorAfterFail1?.consecutiveFailures, 1);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);

      const attempt2 = await waitIdleResult(transientConsolidator, 'sess-idle-recover', transientResults);
      assert.equal(attempt2.status, 'consolidated');
      const cursorAfterRecover = botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-recover');
      assert.equal(cursorAfterRecover?.processedCount, 2);
      assert.equal(cursorAfterRecover?.consecutiveFailures, undefined, 'successful run resets consecutiveFailures');
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /巡检默认跳过桌面托管应用/);
    } finally {
      transientConsolidator.shutdown();
    }

    // Part 2: 3 consecutive idle failures hit the ceiling, apply conservative fallback (no raw episode),
    // and advance the cursor so the session is never wedged permanently.
    const ceilingResults: Array<{ status: string; trigger: string }> = [];
    const ceilingConsolidator = createBotAutoConsolidator({
      idleDelayMs: 5,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('c1', 'user', '以后发布前务必先执行 typecheck 检查。'),
        makeMessage('c2', 'assistant', '好的，已记下。'),
      ],
      runAgentPrompt: async () => {
        throw new Error('persistent engine outage');
      },
      now: () => fixedNow,
      onConsolidated: (res) => {
        ceilingResults.push({ status: res.status, trigger: res.trigger });
      },
    });

    try {
      const fail1 = await waitIdleResult(ceilingConsolidator, 'sess-idle-ceiling', ceilingResults);
      assert.equal(fail1.status, 'failed');
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-ceiling')?.processedCount, 0);
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-ceiling')?.consecutiveFailures, 1);

      const fail2 = await waitIdleResult(ceilingConsolidator, 'sess-idle-ceiling', ceilingResults);
      assert.equal(fail2.status, 'failed');
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-ceiling')?.processedCount, 0);
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-ceiling')?.consecutiveFailures, 2);

      const attempt3 = await waitIdleResult(ceilingConsolidator, 'sess-idle-ceiling', ceilingResults);
      assert.equal(attempt3.status, 'consolidated');
      const finalCursor = botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-idle-ceiling');
      assert.equal(finalCursor?.processedCount, 2, 'cursor advances once retry ceiling falls back');
      assert.equal(finalCursor?.consecutiveFailures, undefined);
      assert.doesNotMatch(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /务必先执行 typecheck 检查/);
      assert.equal(existsSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow))), false);
    } finally {
      ceilingConsolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('parseAgentConsolidationOutput drops low-importance (< 4) durableFacts while keeping high-value ones', () => {
  const plan = parseAgentConsolidationOutput(
    JSON.stringify({
      skip: false,
      episodeSummary: '盘点了外部旧目录，最终决定放弃导入。',
      episodeBullets: ['外部旧库有 13 个任务', '用户确认不导入'],
      statePatch: null,
      durableFacts: [
        {
          content: '外部旧库表结构包含 13 个旧任务。',
          category: 'observation',
          importance: 3,
          supersedesRecordId: null,
        },
        {
          content: '所有常驻服务统一交由 PM2 托管，不手工后台启动。',
          category: 'decision',
          importance: 4,
          supersedesRecordId: null,
        },
      ],
      invalidatedRecordIds: [],
    }),
    'idle',
  );

  assert.ok(plan);
  assert.equal(plan.episodeSummary, '');
  assert.equal(plan.episodeBullets, undefined);
  assert.equal(plan.durableFacts?.length, 1);
  assert.equal(plan.durableFacts?.[0]?.content, '所有常驻服务统一交由 PM2 托管，不手工后台启动。');
  assert.equal(plan.durableFacts?.[0]?.importance, 4);
});

test('BotAutoConsolidator excludes importance < 4 durableFacts from MEMORY.md while preserving episode records', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '记忆门槛测试 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-helium',
    });
    const runRegistry = createBotRunRegistry();
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const fixedNow = new Date(2026, 11, 23, 19, 45, 0);

    const consolidator = createBotAutoConsolidator({
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('m1', 'user', '看一下旧目录，算了不导入了，以后服务统一用 PM2 管。'),
        makeMessage('m2', 'assistant', '好的，已记下。'),
      ],
      extractor: async (): Promise<BotConsolidationPlan> => ({
        episodeSummary: '确认放弃旧目录导入，并约定服务统一由 PM2 托管。',
        durableFacts: [
          {
            content: '旧目录里有 13 个历史脚本。',
            category: 'observation',
            importance: 3,
          },
          {
            content: '常驻服务统一由 PM2 托管。',
            category: 'decision',
            importance: 5,
          },
        ],
      }),
      now: () => fixedNow,
    });

    try {
      const result = await consolidator.triggerImmediate(bot.botId, 'sess-importance-gate', 'clear');
      assert.equal(result.status, 'consolidated');
      if (result.status === 'consolidated') {
        assert.equal(result.episodeWritten, true);
        assert.equal(result.durableFactsWritten, 1);
      }

      const memoryText = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.doesNotMatch(memoryText, /旧目录里有 13 个历史脚本/);
      assert.match(memoryText, /常驻服务统一由 PM2 托管/);

      const episodeText = readFileSync(getBotEpisodeFilePath(projectPath, formatEpisodeDateKey(fixedNow)), 'utf8');
      assert.match(episodeText, /确认放弃旧目录导入/);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('invalid consolidation settings warn without printing the stored payload', async (t) => {
  await withIsolatedConsolidatorEnv(async () => {
    const warn = t.mock.method(console, 'warn', () => {});
    appConfigDb.set('bot_consolidation_settings', 'malformed-payload');
    assert.equal(getBotConsolidationSettingsView().mode, 'bot_default');
    assert.match(JSON.stringify(warn.mock.calls), /Invalid settings JSON/);
    assert.doesNotMatch(JSON.stringify(warn.mock.calls), /malformed-payload/);
  });
});

test('bot consolidation settings service persists custom engine override, validates provider, and resets to bot_default', async () => {
  await withIsolatedConsolidatorEnv(async () => {
    const defaultOverrides = {
      consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
      dream: { mode: 'follow_default', provider: null, model: null, effort: null },
      agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
      title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
    };

    assert.deepEqual(getBotConsolidationSettingsView(), {
      mode: 'bot_default',
      provider: null,
      model: null,
      effort: null,
      overrides: defaultOverrides,
    });

    assert.throws(
      () => updateBotConsolidationSettings({ mode: 'custom', provider: null }),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_BOT_CONSOLIDATION_SETTINGS',
    );

    const saved = updateBotConsolidationSettings({
      mode: 'custom',
      provider: 'codex',
      model: 'gpt-5.4-mini',
      effort: 'medium',
    });
    assert.deepEqual(saved, {
      mode: 'custom',
      provider: 'codex',
      model: 'gpt-5.4-mini',
      effort: 'medium',
      overrides: defaultOverrides,
    });
    assert.deepEqual(getBotConsolidationSettingsView(), saved);

    const reset = resetBotConsolidationSettings();
    assert.deepEqual(reset, {
      mode: 'bot_default',
      provider: null,
      model: null,
      effort: null,
      overrides: defaultOverrides,
    });
    assert.deepEqual(getBotConsolidationSettingsView(), reset);
  });
});

test('createAgentConsolidationExtractor honors custom global engine override and omits sourceSessionId across providers', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '跨引擎整理测试 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-helium',
      defaultEffort: 'high',
    });

    const capturedRequests: Array<{
      provider: string;
      model?: string | null;
      effort?: string | null;
      sourceSessionId?: string;
    }> = [];

    const extractor = createAgentConsolidationExtractor({
      getConsolidationSettings: () => ({
        mode: 'custom',
        provider: 'codex',
        model: 'gpt-5.4-mini',
        effort: 'medium',
        overrides: {
          consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
          dream: { mode: 'follow_default', provider: null, model: null, effort: null },
          agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      }),
      runPrompt: async (req) => {
        capturedRequests.push({
          provider: req.provider,
          model: req.model,
          effort: req.effort,
          sourceSessionId: req.sourceSessionId,
        });
        return {
          text: JSON.stringify({
            skip: false,
            episodeReason: 'unfinished_task',
            episodeSummary: '等待下一次跨引擎验证。',
            episodeBullets: [],
            statePatch: null,
            durableFacts: [],
            invalidatedRecordIds: [],
          }),
          provider: 'codex',
          mode: 'codex-auxiliary-resident',
        };
      },
    });

    const plan = await extractor(
      {
        bot,
        sessionId: 'app-sess-agy-1',
        trigger: 'idle',
        messages: [
          makeMessage('u1', 'user', '确认发版流程'),
          makeMessage('a1', 'assistant', '已确认发版流程。'),
        ],
        alreadyPatchedStateInDelta: false,
      },
      new AbortController().signal,
    );

    assert.ok(plan);
    assert.equal(capturedRequests.length, 1);
    assert.deepEqual(capturedRequests[0], {
      provider: 'codex',
      model: 'gpt-5.4-mini',
      effort: 'medium',
      sourceSessionId: undefined,
    });
  });
});

test('automatic episodes require explicit unfinished work even when the agent returns a summary', () => {
  for (const episodeReason of [undefined, 'none']) {
    const output = {
      skip: false,
      episodeReason,
      episodeSummary: '核实了智能审批文档，一次性查询，无决策、无后续跟进。',
      episodeBullets: ['列出反模式和待验证项'],
    };
    assert.equal(parseAgentConsolidationOutput(JSON.stringify(output), 'idle'), null);
  }
  assert.equal(parseAgentConsolidationOutput(JSON.stringify({
    episodeReason: 'pending_decision', episodeSummary: '等待用户选择迁移窗口。',
  }), 'idle')?.episodeSummary, '等待用户选择迁移窗口。');
});

test('empty summary preserves independent updates and drops orphan bullets', () => {
  const parse = (patch: object) => parseAgentConsolidationOutput(JSON.stringify({
    skip: false, episodeReason: 'none', episodeSummary: '', episodeBullets: ['查询结束'], ...patch,
  }), 'clear', new Set(['old']));
  assert.deepEqual(parse({ statePatch: { blockers: [] } }), {
    episodeSummary: '', statePatch: { blockers: [] },
  });
  assert.deepEqual(parse({ invalidatedRecordIds: ['old', 'unknown'] }), {
    episodeSummary: '', invalidatedRecordIds: ['old'],
  });
  const facts = [{ content: '默认用中文回答', importance: 5 }];
  assert.equal(parse({ durableFacts: facts })?.durableFacts?.length, 1);
  assert.equal(parse({ durableFacts: [{ content: '查询完毕' }] }), null);
  assert.equal(parse({ skip: true, durableFacts: facts }), null);
});

test('consolidation omits persona and preloads scheduled jobs, foreground memory tool ops, and recalled cold-archived recordIds while stripping diary date prefixes', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath, userId }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 25, 10, 0, 0);

    const bot = botsService.createBot({
      projectPath,
      slug: 'levy',
      name: '蕾比',
      defaultProvider: 'claude',
      soulPrompt: '你是《妖精的尾巴》公会里的书虫蕾比·马库嘎登，使用立体文字魔法，常负责解读古籍与情报。',
    });

    scheduledJobsDb.create({
      userId,
      name: '每周一 09:00 巡检 Nexus KB',
      provider: 'claude',
      projectPath,
      sessionId: null,
      sessionMode: 'reuse',
      rotateAfterDays: null,
      prompt: '执行六维健康巡检',
      options: {},
      cronExpression: '0 9 * * 1',
      timezone: 'Asia/Singapore',
      runAt: null,
      nextRunAt: new Date(Date.now() + 3600_000),
      botId: bot.botId,
    });

    // Create a cold-archived semantic fact that was evicted out of MEMORY.md into `.bot/knowledge/memory-archive.md`.
    const coldArchived = await memoryManager.retain({
      botId: bot.botId,
      tier: 'semantic',
      category: 'preference',
      content: '家庭记录：老婆的生日纪念日偏好选香水礼盒',
      importance: 4,
    });
    botWorkspaceStore.archiveMemoryBulletsToKnowledge(
      projectPath,
      bot.name,
      new Set([coldArchived.record.recordId]),
    );
    await memoryManager.reconcileWorkspaceMemoryFile(bot.botId);
    assert.doesNotMatch(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /香水礼盒/);

    const messages: NormalizedMessage[] = [
      makeMessage('u-1', 'user', '老婆生日礼物偏好改啦，现在喜欢轻便的户外徒步装备，另外下周一要去山姆买牛肉。'),
      {
        ...makeMessage('tool-1', 'assistant', ''),
        kind: 'tool_use',
        toolName: 'call_mcp_tool',
        toolInput: {
          ServerName: 'cloudcli-bot',
          ToolName: 'bot_memory_retain',
          Arguments: JSON.stringify({
            category: 'decision',
            content: '巡检只输出报告不自动修改，经用户确认后再执行改动',
            importance: 4,
          }),
        },
        toolResult: { content: '{"deduplicated":false}' },
      },
      makeMessage('a-1', 'assistant', '收到！已经记下新的礼物偏好，并把下周一去山姆买牛肉放进工作台待办。'),
    ];

    let capturedSystem = '';
    let capturedUser = '';
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => messages,
      runAgentPrompt: async (req) => {
        capturedSystem = req.systemPrompt ?? '';
        capturedUser = req.userPrompt;
        return {
          provider: req.provider,
          mode: 'claude-ephemeral',
          text: JSON.stringify({
            skip: false,
            episodeReason: 'none',
            episodeSummary: '',
            episodeBullets: [],
            statePatch: {
              activeGoals: ['下周一去山姆买牛肉'],
              blockers: [],
              nextWakeupNote: '',
            },
            durableFacts: [
              {
                content: '用户 2026-12-25 指定家庭记录：老婆生日礼物偏好轻便的户外徒步装备',
                category: 'preference',
                importance: 5,
                supersedesRecordId: coldArchived.record.recordId,
              },
              {
                // Duplicate of AGENTS.md persona without supersedesRecordId -> must be filtered out server-side!
                content: '《妖精的尾巴》公会里的书虫蕾比·马库嘎登，使用立体文字魔法',
                category: 'decision',
                importance: 4,
              },
            ],
            invalidatedRecordIds: [],
          }),
        };
      },
      now: () => fixedNow,
    });

    try {
      const result = await consolidator.triggerImmediate(bot.botId, 'sess-levy-1', 'clear');
      assert.equal(result.status, 'consolidated');

      // 1. Consolidator saw scheduled jobs, foreground memory ops, and recalled cold-archived recordId.
      assert.match(capturedSystem, /Five Nevers/);
      assert.doesNotMatch(capturedUser, /妖精的尾巴|Recent Session Handoffs/);
      assert.match(capturedUser, /每周一 09:00 巡检 Nexus KB/);
      assert.match(capturedUser, /retained\(decision\): 巡检只输出报告不自动修改/);
      assert.equal(capturedUser.includes(`[id=${coldArchived.record.recordId}]`), true);

      // 2. Cold-archived record was cleanly superseded by ID, diary date prefix was stripped, and AGENTS.md persona duplicate was dropped!
      const activeSemantic = await memoryManager.listRecords(bot.botId, { includeInvalidated: false });
      assert.equal(activeSemantic.records.length, 1);
      assert.equal(activeSemantic.records.some((r) => r.recordId === coldArchived.record.recordId), false);
      assert.equal(
        activeSemantic.records.some((r) => r.content === '用户指定家庭记录：老婆生日礼物偏好轻便的户外徒步装备'),
        true,
      );
      const memoryMd = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.doesNotMatch(memoryMd, /2026-12-25/);
      assert.doesNotMatch(memoryMd, /妖精的尾巴/);
      assert.match(memoryMd, /用户指定家庭记录：老婆生日礼物偏好轻便的户外徒步装备/);

      // 3. Actionable future errand went into Workbench, NOT long-term memory.
      assert.deepEqual(botsService.getBotById(bot.botId)?.workingState.activeGoals, ['下周一去山姆买牛肉']);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('consolidation distinguishes successful edits from queries and checks subsequent memory pages', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: '查重测试' });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const content = '用户明确要求下班后关闭办公室照明';
    const seen: boolean[] = [];
    const consolidator = createBotAutoConsolidator({
      runRegistry: createBotRunRegistry(),
      memoryManager: {
        ...memoryManager,
        listRecords: async (_, options) => {
          const offset = options?.offset ?? 0;
          return {
            total: 201,
            records: Array.from({ length: offset === 0 ? 200 : 1 }, (_, i) => ({
              recordId: String(offset + i), botId: bot.botId, category: 'decision' as const,
              tier: 'semantic' as const, importance: 4, tags: [], invalidated: false, recordedAtMs: 1,
              content: offset === 0 ? `其他记录 ${i}` : content,
            })),
          };
        },
      },
      fetchSessionMessages: async (sessionId) => [
        makeMessage('u', 'user', '请核对工作台的进展并记住关灯要求'),
        {
          ...makeMessage('tool', 'assistant', ''), kind: 'tool_use', toolName: 'bot_agenda',
          toolInput: { action: sessionId === 'query' ? 'list' : 'resolve' },
          toolResult: { content: '{}', isError: sessionId === 'failed' },
        },
        makeMessage('a', 'assistant', '已核对'),
      ],
      extractor: async (context) => {
        seen.push(context.alreadyPatchedStateInDelta);
        return { episodeSummary: '已核对工作台', durableFacts: [{ content, category: 'decision', importance: 5 }] };
      },
    });
    try {
      for (const sessionId of ['query', 'failed', 'edited']) {
        const result = await consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
        assert.equal(result.status, 'consolidated');
        assert.equal(result.durableFactsWritten, 0);
      }
      assert.deepEqual(seen, [false, false, true]);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('clear and compact defer fallback until retry ceiling and reschedule idle retry on failure or preemption', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 26, 9, 0, 0);
    const bot = botsService.createBot({
      projectPath,
      name: '边界重试 Bot',
      defaultProvider: 'claude',
    });

    const events: BotConsolidationResult[] = [];
    let attempt = 0;
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 30,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('m1', 'user', '决定把发布脚本超时时间调到 180 秒。'),
        makeMessage('m2', 'assistant', '已确认，稍后一起提交并验证。'),
      ],
      runAgentPrompt: async () => {
        attempt += 1;
        if (attempt <= 2) {
          throw new Error('transient network error on compact');
        }
        return {
          provider: 'claude',
          mode: 'claude-ephemeral',
          text: JSON.stringify({
            episodeReason: 'unfinished_task',
            episodeSummary: '已决定将发布脚本超时调到 180 秒，待提交验证',
            durableFacts: [
              { content: '发布脚本超时统一设置为 180 秒', category: 'decision', importance: 5 },
            ],
          }),
        };
      },
      now: () => fixedNow,
      onConsolidated: (result) => {
        events.push(result);
      },
    });

    try {
      // First failure on `compact` must NOT fall back or advance cursor, and must auto-schedule idle retry.
      const first = await consolidator.triggerImmediate(bot.botId, 'sess-compact-retry', 'compact', {
        rescheduleOnDefer: true,
      });
      assert.equal(first.status, 'failed');
      const cursorAfterFirst = botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-compact-retry');
      assert.equal(cursorAfterFirst?.processedCount, 0);
      assert.equal(cursorAfterFirst?.consecutiveFailures, 1);

      // Wait for the rescheduled idle retry to run and succeed via full Agent extraction.
      const deadline = Date.now() + 2_000;
      while (events.length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.equal(events.length, 3, JSON.stringify(events));
      assert.equal(events[1]?.status, 'failed');
      assert.equal(events[2]?.status, 'consolidated');
      assert.equal(events[2]?.trigger, 'idle');
      if (events[2]?.status === 'consolidated') {
        assert.equal(events[2].episodeWritten, true);
        assert.equal(events[2].durableFactsWritten, 1);
      }
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /180 秒/);
      const finalCursor = botWorkspaceStore.readConsolidationCursor(projectPath, 'sess-compact-retry');
      assert.equal(finalCursor?.processedCount, 2);
      assert.equal(finalCursor?.consecutiveFailures, undefined);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('reanchorClearedSessionCursor prevents rescan and new-segment ID collision on Codex/Antigravity /clear', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 26, 9, 15, 0);
    const bot = botsService.createBot({
      projectPath,
      name: '游标重锚 Bot',
      defaultProvider: 'codex',
    });

    const sessionId = 'sess-codex-clear';
    let currentHistory: NormalizedMessage[] = [
      makeMessage('ord_0', 'user', 'SEG0_OLD_USER'),
      makeMessage('ord_1', 'assistant', 'SEG0_OLD_ASSISTANT'),
    ];
    const extractedDeltas: string[][] = [];

    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => currentHistory,
      extractor: async (context) => {
        extractedDeltas.push(context.messages.map((m) => m.id));
        return { episodeSummary: '' };
      },
      now: () => fixedNow,
    });

    try {
      // 1. Consolidate initial live segment up through `ord_1`.
      await consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.deepEqual(extractedDeltas[0], ['ord_0', 'ord_1']);
      assert.equal(
        botWorkspaceStore.readConsolidationCursor(projectPath, sessionId)?.lastMessageKey,
        'id:ord_1',
      );

      // 2. More turns happen in seg-0, then `/clear` moves seg-0 into clearedSegments
      //    (prefixing its IDs with `seg-0:`) and a new live segment starts again at `ord_0..ord_1`.
      const reanchored = consolidator.reanchorClearedSessionCursor(bot.botId, sessionId, 'seg-0', []);
      assert.equal(reanchored, true);
      assert.equal(
        botWorkspaceStore.readConsolidationCursor(projectPath, sessionId)?.lastMessageKey,
        'id:seg-0:ord_1',
      );
      // Calling again with a second clear must NOT double-prefix an earlier segment anchor.
      assert.equal(
        consolidator.reanchorClearedSessionCursor(bot.botId, sessionId, 'seg-1', ['seg-0']),
        false,
      );

      currentHistory = [
        makeMessage('seg-0:ord_0', 'user', 'SEG0_OLD_USER'),
        makeMessage('seg-0:ord_1', 'assistant', 'SEG0_OLD_ASSISTANT'),
        makeMessage('seg-0:ord_2', 'user', 'SEG0_UNCONSOLIDATED_USER'),
        makeMessage('seg-0:ord_3', 'assistant', 'SEG0_UNCONSOLIDATED_ASSISTANT'),
        {
          ...makeMessage('context_cleared_seg-0', 'assistant', 'Context cleared'),
          contextCleared: true,
        },
        makeMessage('ord_0', 'user', 'SEG1_NEW_USER'),
        makeMessage('ord_1', 'assistant', 'SEG1_NEW_ASSISTANT'),
      ];

      // 3. Next consolidation must anchor at `seg-0:ord_1` (neither rescanning ord_0..1
      //    nor mistakenly jumping to the new segment's `ord_1`).
      await consolidator.triggerImmediate(bot.botId, sessionId, 'clear');
      assert.deepEqual(extractedDeltas[1], [
        'seg-0:ord_2',
        'seg-0:ord_3',
        'context_cleared_seg-0',
        'ord_0',
        'ord_1',
      ]);
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('contextCleared boundary markers are ignored as consolidation noise', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    const fixedNow = new Date(2026, 11, 26, 9, 30, 0);
    const bot = botsService.createBot({
      projectPath,
      name: '清屏噪声测试 Bot',
      defaultProvider: 'claude',
    });

    let promptInvocations = 0;
    let capturedPrompt = '';
    const noiseOnly = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('u1', 'user', '刚才准备问个问题还没收到回复'),
        {
          ...makeMessage('context_cleared_seg-a', 'assistant', 'Context cleared'),
          contextCleared: true,
        },
      ],
      runAgentPrompt: async () => {
        promptInvocations += 1;
        return { provider: 'claude', mode: 'claude-ephemeral', text: '{}' };
      },
      now: () => fixedNow,
    });

    const mixed = createBotAutoConsolidator({
      idleDelayMs: 60_000,
      runRegistry,
      memoryManager,
      fetchSessionMessages: async () => [
        makeMessage('u1', 'user', '以后日志默认带请求 ID。'),
        makeMessage('a1', 'assistant', '好的，记住了。'),
        {
          ...makeMessage('context_cleared_seg-b', 'assistant', 'Context cleared'),
          contextCleared: true,
        },
      ],
      runAgentPrompt: async (req) => {
        capturedPrompt = req.userPrompt;
        return {
          provider: 'claude',
          mode: 'claude-ephemeral',
          text: JSON.stringify({ episodeReason: 'none', episodeSummary: '' }),
        };
      },
      now: () => fixedNow,
    });

    try {
      const skipped = await noiseOnly.triggerImmediate(bot.botId, 'sess-clear-noise-only', 'clear');
      assert.equal(skipped.status, 'skipped');
      assert.equal(promptInvocations, 0, 'contextCleared marker must not satisfy assistant presence');

      await mixed.triggerImmediate(bot.botId, 'sess-clear-mixed', 'clear');
      assert.match(capturedPrompt, /以后日志默认带请求 ID/);
      assert.doesNotMatch(capturedPrompt, /Context cleared/);
    } finally {
      noiseOnly.shutdown();
      mixed.shutdown();
      memoryManager.close();
    }
  });
});

for (const interruption of ['preemption', 'history failure', 'counter write failure']) {
  test(`boundary retry after ${interruption} still reaches the third extraction fallback`, async () => {
    await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
      const memoryManager = createBotMemoryManager({ externalProviders: [] });
      const bot = botsService.createBot({ projectPath, name: '抢占重试 Bot', defaultProvider: 'claude' });
      const events: BotConsolidationResult[] = [];
      let reads = 0;
      const consolidator = createBotAutoConsolidator({
        idleDelayMs: 30,
        runRegistry: createBotRunRegistry(),
        memoryManager,
        fetchSessionMessages: async () => {
          if (++reads === 2 && interruption !== 'counter write failure') {
            if (interruption === 'history failure') throw new Error('temporary history failure');
            consolidator.preempt(bot.botId, 'new-session');
          }
          return [
            makeMessage('m1', 'user', '排查日志。以后默认先跑 typecheck 再提交。'),
            makeMessage('m2', 'assistant', '已确认，稍后一起提交并验证。'),
          ];
        },
        runAgentPrompt: async () => { throw new Error('temporary extraction failure'); },
        onConsolidated: (result) => { events.push(result); },
      });
      const originalWrite = botWorkspaceStore.writeConsolidationCursor;
      let rejected = false;
      if (interruption === 'counter write failure') {
        botWorkspaceStore.writeConsolidationCursor = (path, id, cursor, options) => {
          if (!rejected && id === 'old-session' && cursor.consecutiveFailures === 1) {
            rejected = true;
            return false;
          }
          return originalWrite(path, id, cursor, options);
        };
      }
      try {
        await consolidator.triggerImmediate(bot.botId, 'old-session', 'clear', { rescheduleOnDefer: true });
        const deadline = Date.now() + 2000;
        const expected = ['failed', 'failed', 'consolidated'];
        if (interruption === 'counter write failure') {
          assert.equal(rejected, true);
          assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'old-session')?.processedCount ?? 0, 0);
        } else {
          expected.splice(1, 0, interruption === 'preemption' ? 'preempted' : 'failed');
        }
        while (events.length < expected.length && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        assert.deepEqual(events.map(event => event.status), expected);
        assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'old-session')?.processedCount, 2);
      } finally {
        botWorkspaceStore.writeConsolidationCursor = originalWrite;
        consolidator.shutdown();
        memoryManager.close();
      }
    });
  });
}

test('a persistent history failure stops after three boundary attempts', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: '历史异常 Bot', defaultProvider: 'claude' });
    let reads = 0;
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 20,
      runRegistry: createBotRunRegistry(),
      fetchSessionMessages: async () => {
        reads++;
        throw new Error('history unavailable');
      },
    });
    try {
      await consolidator.triggerImmediate(bot.botId, 'unreadable', 'clear', { rescheduleOnDefer: true });
      const deadline = Date.now() + 2000;
      while (reads < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(reads, 3);
    } finally {
      consolidator.shutdown();
    }
  });
});

test('a replayed boundary gives appended messages their own extraction attempts', async () => {
  await withIsolatedConsolidatorEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: '重放计数 Bot' });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const history = [makeMessage('u1', 'user', '整理发布工作'), makeMessage('a1', 'assistant', '正在整理')];
    const fallback: boolean[] = [];
    const events: BotConsolidationResult[] = [];
    const consolidator = createBotAutoConsolidator({
      idleDelayMs: 20,
      runRegistry: createBotRunRegistry(),
      memoryManager,
      fetchSessionMessages: async () => [...history],
      extractor: async (ctx) => {
        fallback.push(Boolean(ctx.allowFallback));
        if (!ctx.allowFallback) throw new Error('temporary extraction failure');
        return { episodeSummary: '整理发布工作', statePatch: { activeGoals: ['发布'] } };
      },
      onConsolidated: result => { events.push(result); },
    });
    const originalWrite = botWorkspaceStore.writeConsolidationCursor;
    botWorkspaceStore.writeConsolidationCursor = (path, id, cursor, options) => {
      if (id === 'replay' && cursor.processedCount === 2 && !cursor.pending && history.length === 2) {
        history.push(makeMessage('u2', 'user', '跟进发布进度'), makeMessage('a2', 'assistant', '正在跟进'));
        return false;
      }
      return originalWrite(path, id, cursor, options);
    };
    try {
      await consolidator.triggerImmediate(bot.botId, 'replay', 'clear', { rescheduleOnDefer: true });
      const deadline = Date.now() + 2000;
      while (events.at(-1)?.status !== 'consolidated' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.deepEqual(fallback, [false, false, true, false, false, true]);
      assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, 'replay')?.processedCount, 4);
    } finally {
      botWorkspaceStore.writeConsolidationCursor = originalWrite;
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});
