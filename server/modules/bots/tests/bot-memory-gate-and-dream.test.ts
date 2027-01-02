import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';
import {
  formatBotAgendaPromptSection,
  manageBotAgendaFromMcp,
  updateBotAutomationSettings,
} from '../bot-agenda.service.js';
import { createBotAutoConsolidator } from '../bot-auto-consolidator.service.js';
import {
  DEFAULT_MEMORY_CANDIDATE_TTL_MS,
  listMemoryCandidates,
  observeMemoryCandidate,
} from '../bot-memory-candidates.store.js';
import {
  createBotMemoryDreamService,
  parseAndGuardDreamPlan,
} from '../bot-memory-dream.service.js';
import { resolveBotBackgroundEngine } from '../bot-consolidation-settings.service.js';
import {
  checkLongTermMemoryHygiene,
  evaluateLongTermMemoryAdmission,
  isCosmeticSingleRecordRewrite,
} from '../bot-memory-gate.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { flushMemoryUsageStats, readMemoryUsageStats } from '../bot-memory-stats.store.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import { getBotMemoryFilePath } from '../bot-workspace.store.js';
import { botsService } from '../bots.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

async function withIsolatedBotEnv(
  run: (ctx: { projectPath: string; userId: number }) => Promise<void>,
): Promise<void> {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'cloudcli-bot-gate-dream-'));
  const dbPath = path.join(tempRoot, 'auth.db');
  const projectPath = path.join(tempRoot, 'workspace');
  const prevDbPath = process.env.DATABASE_PATH;
  const prevDisableWatchers = process.env.CLOUDCLI_DISABLE_BOT_WATCHERS;
  process.env.DATABASE_PATH = dbPath;
  process.env.CLOUDCLI_DISABLE_BOT_WATCHERS = '1';

  const { mkdirSync } = await import('node:fs');
  mkdirSync(projectPath, { recursive: true });
  closeConnection();
  initializeDatabase();
  projectsDb.ensureProjectPath(projectPath, 'gate-workspace');

  const insertedUser = getConnection()
    .prepare("INSERT INTO users(username, password_hash, is_active) VALUES ('tester', 'hash', 1)")
    .run();
  const userId = Number(insertedUser.lastInsertRowid);

  try {
    await run({ projectPath, userId });
  } finally {
    flushMemoryUsageStats();
    closeConnection();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    if (prevDisableWatchers === undefined) {
      delete process.env.CLOUDCLI_DISABLE_BOT_WATCHERS;
    } else {
      process.env.CLOUDCLI_DISABLE_BOT_WATCHERS = prevDisableWatchers;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function makeMessage(id: string, role: 'user' | 'assistant', content: string): NormalizedMessage {
  return {
    id,
    sessionId: 'sess-test',
    provider: 'antigravity',
    role,
    kind: 'text',
    content,
    timestamp: '2026-12-29T10:00:00.000Z',
  };
}

test('bot-memory-gate rejects /tmp artifacts, stray-task cleanups, raw stacks, and one-off reminders while staging importance=4 inferences', () => {
  const rejectedSamples = [
    '不再跟进 /tmp/login-page/login.html 登录页原型（未做过该页面、疑似串任务，按要求不纳入待办并清理）。',
    '不再跟进/tmp/login.html',
    '已确认不再跟进「登录页」（疑似串任务误建，清理）',
    'TypeError: Cannot read properties of undefined (reading id)\n  at handleClick (app.tsx:42:11)',
    '明天记得去山姆买牛肉',
    '当前版本 v2.41.0',
    '好的',
  ];
  for (const sample of rejectedSamples) {
    const hygiene = checkLongTermMemoryHygiene(sample);
    assert.equal(hygiene.ok, false, `expected hygiene reject for: ${sample}`);
    const decision = evaluateLongTermMemoryAdmission({
      content: sample,
      category: 'decision',
      importance: 5,
      sourceType: 'mcp_agent',
    });
    assert.equal(decision.action, 'reject', `expected reject for: ${sample}`);
  }

  const durableRule = 'cloudcli 发版脚本面向所有仓库使用者，不在发版脚本或 PM2 重启流程中加入个人标签。';
  assert.equal(checkLongTermMemoryHygiene(durableRule).ok, true);
  assert.equal(checkLongTermMemoryHygiene('生产 API 文档位于 https://docs.example.com/tmp/spec 页面。').ok, true);

  assert.equal(
    evaluateLongTermMemoryAdmission({
      content: durableRule,
      category: 'decision',
      importance: 4,
      sourceType: 'auto_consolidator',
    }).action,
    'stage',
  );
  assert.equal(
    evaluateLongTermMemoryAdmission({
      content: durableRule,
      category: 'decision',
      importance: 5,
      sourceType: 'auto_consolidator',
    }).action,
    'allow',
  );
  assert.equal(
    evaluateLongTermMemoryAdmission({
      content: durableRule,
      category: 'decision',
      importance: 4,
      sourceType: 'mcp_agent',
    }).action,
    'stage',
  );
  assert.equal(
    evaluateLongTermMemoryAdmission({
      content: durableRule,
      category: 'decision',
      importance: 5,
      sourceType: 'mcp_agent',
    }).action,
    'allow',
  );

  assert.equal(
    isCosmeticSingleRecordRewrite(
      { content: '2026-12-24 确认：不在发版脚本中加入个人重启标签。', category: 'decision' },
      { content: '不在发版脚本中加入个人重启标签。', category: 'decision' },
    ),
    true,
  );
  // Polarity and numeric factual changes MUST NOT be blocked as cosmetic rewrites.
  assert.equal(
    isCosmeticSingleRecordRewrite(
      { content: '巡检阶段禁止自动重启本地异常服务进程。', category: 'decision' },
      { content: '巡检阶段允许自动重启本地异常服务进程。', category: 'decision' },
    ),
    false,
  );
  assert.equal(
    isCosmeticSingleRecordRewrite(
      { content: '本地预览代理服务默认监听 8080 端口。', category: 'decision' },
      { content: '本地预览代理服务默认监听 8081 端口。', category: 'decision' },
    ),
    false,
  );
  assert.equal(
    isCosmeticSingleRecordRewrite(
      {
        content: '部署服务时需要先检查端口占用、确认配置文件无本地路径污染、再执行平滑重启并核对健康检查接口是否返回 200 状态码，避免误操作。',
        category: 'decision',
      },
      { content: '部署前须查端口与配置并核对健康检查 200。', category: 'decision' },
    ),
    false,
  );
});

test('agenda dropped no longer pollutes MEMORY.md by default; recent dropped items appear in workbench prompt, dismissed leaves zero trace, and explicit decisionFact still retains', async () => {
  await withIsolatedBotEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '巡检 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-helium',
    });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    try {
      const stray = await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: 'sess-1' },
        { action: 'upsert', title: '跟进 /tmp/login-page/login.html 原型', status: 'active' },
        { memoryManager },
      );
      const strayId = (stray as { item: { id: string } }).item.id;
      const dismissed = await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: 'sess-1' },
        { action: 'resolve', id: strayId, outcome: 'dismissed', resolutionNote: '疑似串任务误建，直接清理' },
        { memoryManager },
      );
      assert.equal((dismissed as { outcome: string; decisionMemoryId: string | null }).outcome, 'dismissed');
      assert.equal((dismissed as { decisionMemoryId: string | null }).decisionMemoryId, null);

      const declined = await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: 'sess-1' },
        { action: 'upsert', title: '升级本地实验插件版本', status: 'waiting_user' },
        { memoryManager },
      );
      const declinedId = (declined as { item: { id: string } }).item.id;
      const dropped = await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: 'sess-1' },
        { action: 'resolve', id: declinedId, outcome: 'dropped', resolutionNote: '暂不折腾' },
        { memoryManager },
      );
      assert.equal((dropped as { decisionMemoryId: string | null }).decisionMemoryId, null);

      // Neither dismissed nor plain dropped wrote into long-term memory.
      const memList = await memoryManager.listRecords(bot.botId, { includeInvalidated: false, tiers: ['semantic'] });
      assert.equal(memList.records.length, 0);

      // Workbench prompt carries recently dropped items (14-day TTL) even after 12 completed items,
      // without leaking dismissed noise.
      for (let i = 0; i < 12; i += 1) {
        const created = await manageBotAgendaFromMcp(
          { botId: bot.botId, sessionId: 'sess-1' },
          { action: 'upsert', title: `常规完成事项 #${i + 1}`, status: 'active' },
          { memoryManager },
        );
        await manageBotAgendaFromMcp(
          { botId: bot.botId, sessionId: 'sess-1' },
          { action: 'resolve', id: (created as { item: { id: string } }).item.id, outcome: 'completed' },
          { memoryManager },
        );
      }
      const promptSection = formatBotAgendaPromptSection(bot.botId) ?? '';
      assert.match(promptSection, /Recently Dropped/);
      assert.match(promptSection, /升级本地实验插件版本/);
      assert.doesNotMatch(promptSection, /login-page/);

      // Explicit clean decisionFact still persists as durable decision memory.
      const ruled = await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: 'sess-1' },
        { action: 'upsert', title: '给发版脚本加个人标签', status: 'waiting_user' },
        { memoryManager },
      );
      const ruledId = (ruled as { item: { id: string } }).item.id;
      const droppedWithRule = await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: 'sess-1' },
        {
          action: 'resolve',
          id: ruledId,
          outcome: 'dropped',
          decisionFact: '不在发版脚本中加入个人重启标签，保持面向所有仓库使用者的通用口径。',
        },
        { memoryManager },
      );
      assert.ok((droppedWithRule as { decisionMemoryId: string | null }).decisionMemoryId);
      const afterList = await memoryManager.listRecords(bot.botId, { includeInvalidated: false, tiers: ['semantic'] });
      assert.equal(afterList.records.length, 1);
      assert.match(afterList.records[0]!.content, /不在发版脚本中加入个人重启标签/);
    } finally {
      memoryManager.close();
    }
  });
});

test('candidate pool stages importance=4 consolidations, ignores same-session repeats, auto-promotes on second distinct session, and prunes expired TTL entries', async () => {
  await withIsolatedBotEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '候选观察 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-helium',
    });
    const runRegistry = createBotRunRegistry();
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const t0 = new Date(2026, 11, 20, 10, 0, 0);

    const consolidator = createBotAutoConsolidator({
      runRegistry,
      memoryManager,
      fetchSessionMessages: async (sid) => [
        makeMessage(`${sid}-u1`, 'user', '巡检时跳过桌面托管应用的进程状态告警'),
        makeMessage(`${sid}-a1`, 'assistant', '好的'),
      ],
      extractor: async () => ({
        episodeSummary: '',
        durableFacts: [
          {
            content: '巡检时跳过桌面托管应用的进程状态告警。',
            category: 'decision',
            importance: 4,
          },
          {
            content: '不再跟进 /tmp/foo/bar.html 疑似串任务。',
            category: 'decision',
            importance: 5,
          },
        ],
      }),
      now: () => t0,
    });

    try {
      const first = await consolidator.triggerImmediate(bot.botId, 'sess-alpha', 'clear');
      assert.equal(first.status, 'consolidated');
      if (first.status === 'consolidated') {
        assert.equal(first.durableFactsWritten, 0);
        assert.equal(first.candidatesStaged, 1);
      }
      const memoryAfterFirst = existsSync(getBotMemoryFilePath(projectPath))
        ? readFileSync(getBotMemoryFilePath(projectPath), 'utf8')
        : '';
      assert.doesNotMatch(memoryAfterFirst, /巡检时跳过桌面托管应用/);
      assert.doesNotMatch(memoryAfterFirst, /\/tmp\/foo\/bar\.html/);
      const stagedAfterFirst = listMemoryCandidates(projectPath, t0.getTime());
      assert.equal(stagedAfterFirst.length, 1);
      assert.equal(stagedAfterFirst[0]!.seenCount, 1);

      // Same-session observation does NOT auto-promote.
      const sameSessionObs = observeMemoryCandidate(
        projectPath,
        {
          content: '巡检时跳过桌面托管应用的进程状态告警。',
          category: 'decision',
          importance: 4,
          sourceType: 'auto_consolidator',
          sourceSessionId: 'sess-alpha',
        },
        t0.getTime() + 60_000,
      );
      assert.ok(sameSessionObs);
      assert.equal(sameSessionObs.shouldAutoPromote, false);
      assert.equal(sameSessionObs.candidate.seenCount, 1);

      // Second distinct session triggers automatic promotion into long-term memory.
      const second = await consolidator.triggerImmediate(bot.botId, 'sess-beta', 'clear');
      assert.equal(second.status, 'consolidated');
      if (second.status === 'consolidated') {
        assert.equal(second.durableFactsWritten, 1);
      }
      assert.equal(listMemoryCandidates(projectPath, t0.getTime()).length, 0);
      const listed = await memoryManager.listRecords(bot.botId, { includeInvalidated: false, tiers: ['semantic'] });
      assert.equal(listed.records.length, 1);
      assert.equal(listed.records[0]!.sourceType, 'candidate_promotion');
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /巡检时跳过桌面托管应用/);

      // Expired candidate is pruned lazily after 14-day TTL.
      observeMemoryCandidate(
        projectPath,
        {
          content: '一条短期候选经验观察记录',
          category: 'observation',
          importance: 4,
          sourceType: 'mcp_agent',
          sourceSessionId: 'sess-ttl',
        },
        t0.getTime(),
      );
      assert.equal(listMemoryCandidates(projectPath, t0.getTime() + 1000).length, 1);
      assert.equal(
        listMemoryCandidates(projectPath, t0.getTime() + DEFAULT_MEMORY_CANDIDATE_TTL_MS + 1000).length,
        0,
      );
    } finally {
      consolidator.shutdown();
      memoryManager.close();
    }
  });
});

test('recall tracks per-record usage stats independently of index.db rebuilds and surfaces user negative examples', async () => {
  await withIsolatedBotEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '活跃度统计 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-helium',
    });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    try {
      const kept = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '每日巡检遵循 reports/whitelist.md 白名单口径',
        importance: 5,
        sourceType: 'mcp_agent',
      });
      const noisy = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '一次性测试临时记录无需长期保存',
        importance: 4,
        sourceType: 'agenda_resolution',
      });

      // Normal recall increments stats; trackUsage:false does not.
      const hits1 = await memoryManager.recall({
        botId: bot.botId,
        query: 'reports/whitelist.md 白名单',
        tiers: ['semantic'],
        limit: 5,
      });
      assert.ok(hits1.some((hit) => hit.recordId === kept.record.recordId));

      await memoryManager.recall({
        botId: bot.botId,
        query: 'reports/whitelist.md 白名单',
        tiers: ['semantic'],
        limit: 5,
        trackUsage: false,
      });

      flushMemoryUsageStats(projectPath);
      const statsBeforeRebuild = readMemoryUsageStats(projectPath);
      assert.equal(statsBeforeRebuild[kept.record.recordId]?.recallCount, 1);

      // Rebuilding derived .bot/index.db preserves recall stats.
      await memoryManager.rebuildFromLedger(bot.botId);
      const listed = await memoryManager.listRecords(bot.botId, { includeInvalidated: false, tiers: ['semantic'] });
      const keptInspect = listed.records.find((r) => r.recordId === kept.record.recordId);
      assert.equal(keptInspect?.recallCount, 1);
      assert.ok((keptInspect?.lastRecalledAtMs ?? 0) > 0);

      // User manual invalidation feeds back into negative examples, but undoing it removes it from negatives.
      const invRes = await botsService.invalidateBotMemory(bot.botId, noisy.record.recordId, {}, memoryManager);
      const negatives = await memoryManager.listRecentUserNegativeExamples(bot.botId, 5);
      assert.equal(negatives.length, 1);
      assert.match(negatives[0]!.content, /一次性测试临时记录/);

      await botsService.undoBotMemoryOp(bot.botId, invRes.opId, { principal: 'user:1' }, memoryManager);
      const negativesAfterUndo = await memoryManager.listRecentUserNegativeExamples(bot.botId, 5);
      assert.equal(negativesAfterUndo.length, 0);
    } finally {
      memoryManager.close();
    }
  });
});

test('dreaming injects metadata/candidates/negatives, blocks cosmetic 1-to-1 rewrites, actively retires noise + triages candidates, and honors custom high effort + 150s timeout', async () => {
  const followDefault = { mode: 'follow_default' as const, provider: null, model: null, effort: null };
  const botDefault = { defaultProvider: 'antigravity' as const, defaultModel: null, defaultEffort: 'high' };
  const botDefaultSettings = {
    mode: 'bot_default' as const,
    provider: null,
    model: null,
    effort: null,
    overrides: {
      dream: followDefault,
      consolidation: followDefault,
      agenda_check: followDefault,
      title_generation: followDefault,
    },
  };
  assert.equal(resolveBotBackgroundEngine({ bot: botDefault, taskKind: 'dream', globalSettings: botDefaultSettings }).effort, 'medium');
  assert.equal(
    resolveBotBackgroundEngine({
      bot: botDefault,
      taskKind: 'dream',
      perBot: { mode: 'custom', provider: 'antigravity', model: null, effort: 'high' },
      globalSettings: botDefaultSettings,
    }).effort,
    'high',
  );
  assert.equal(
    resolveBotBackgroundEngine({
      bot: botDefault,
      taskKind: 'dream',
      perBot: { mode: 'custom', provider: 'antigravity', model: null, effort: 'xhigh' },
      globalSettings: botDefaultSettings,
    }).effort,
    'xhigh',
  );

  // Cosmetic 1-to-1 rewrite (even with duplicate replacesRecordIds or overlapping retireRecordIds)
  // is filtered out safely and never retires the original record without replacement.
  const cosmeticResult = parseAndGuardDreamPlan(
    JSON.stringify({
      skip: false,
      summary: '精简一条记忆并移除日记式确认日期',
      coreMemory: {
        upsertFacts: [
          {
            content: '不在发版脚本中加入个人重启标签。',
            category: 'decision',
            importance: 4,
            replacesRecordIds: ['rec-1', 'rec-1'],
          },
        ],
        retireRecordIds: ['rec-1'],
      },
      knowledgeNotes: { upsert: [], deleteSlugs: [] },
      cleanupEpisodeDateKeys: [],
      candidateDecisions: { promoteIds: [], dismissIds: [] },
    }),
    {
      allowedRecordIds: new Set(['rec-1']),
      memoryBullets: [
        { recordId: 'rec-1', category: 'decision', body: '2026-12-24 确认：不在发版脚本中加入个人重启标签。' },
      ],
      knowledgeNotes: [],
      episodeFiles: [],
    },
  );
  assert.equal(cosmeticResult.skip, true);
  assert.equal(cosmeticResult.upsertFacts.length, 0);
  assert.equal(cosmeticResult.retireRecordIds.length, 0);

  await withIsolatedBotEnv(async ({ projectPath, userId }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '梦境测试 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-helium',
      defaultEffort: 'medium',
    });
    updateBotAutomationSettings(bot.botId, userId, {
      dreamModelMode: 'custom',
      dreamProvider: 'antigravity',
      dreamModel: 'gemini-neon',
      dreamEffort: 'high',
    });

    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    try {
      const keepRec = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: 'cloudcli 发版脚本面向所有仓库使用者，不加个人标签。',
        importance: 5,
        sourceType: 'mcp_agent',
      });
      const junkRec = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '不再跟进旧临时登录页（疑似误建）。',
        importance: 4,
        sourceType: 'agenda_resolution',
      });
      const dismissedByUser = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'observation',
        content: '单次端口探测日志记录',
        importance: 4,
        sourceType: 'auto_consolidator',
      });
      await botsService.invalidateBotMemory(bot.botId, dismissedByUser.record.recordId, {}, memoryManager);

      // Seed recall count on kept record + two candidates (one to promote, one to dismiss).
      await memoryManager.recall({ botId: bot.botId, query: '发版脚本', tiers: ['semantic'] });
      flushMemoryUsageStats(projectPath);

      const goodCand = observeMemoryCandidate(projectPath, {
        content: '后端接口变更时必须同步更新 docs/core/ 对应文档。',
        category: 'preference',
        importance: 4,
        sourceType: 'auto_consolidator',
        sourceSessionId: 'sess-1',
      })!.candidate;
      const badCand = observeMemoryCandidate(projectPath, {
        content: '今天查了一次日志没有报错。',
        category: 'observation',
        importance: 4,
        sourceType: 'auto_consolidator',
        sourceSessionId: 'sess-1',
      })!.candidate;

      let capturedEffort: string | null | undefined;
      let capturedTimeoutMs: number | undefined;
      let capturedUserPrompt = '';
      const dreamService = createBotMemoryDreamService({
        runRegistry,
        memoryManager,
        runAgentPrompt: async (req) => {
          capturedEffort = req.effort;
          capturedTimeoutMs = req.timeoutMs;
          capturedUserPrompt = req.userPrompt;
          return {
            provider: req.provider,
            mode: 'claude-ephemeral',
            text: JSON.stringify({
              skip: false,
              summary: '淘汰 1 条无价值旧记录，晋升 1 条候选并忽略 1 条噪音候选',
              coreMemory: {
                upsertFacts: [],
                retireRecordIds: [junkRec.record.recordId],
              },
              knowledgeNotes: { upsert: [], deleteSlugs: [] },
              cleanupEpisodeDateKeys: [],
              candidateDecisions: {
                promoteIds: [goodCand.id],
                dismissIds: [badCand.id],
              },
            }),
          };
        },
      });

      const result = await dreamService.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(capturedEffort, 'high');
      assert.equal(capturedTimeoutMs, 150_000);
      assert.match(capturedUserPrompt, /src=mcp_agent/);
      assert.match(capturedUserPrompt, /recalls=1/);
      assert.match(capturedUserPrompt, /Pending memory candidates/);
      assert.match(capturedUserPrompt, /Recently rejected \/ undone memories by user/);
      assert.match(capturedUserPrompt, /单次端口探测日志记录/);

      // 1 of 2 bullets retired (50%) -> activeCountBefore < 4 so it commits directly cleanly.
      assert.equal(result.status, 'completed');
      assert.equal(result.stats.coreRetired, 1);
      assert.equal(result.stats.candidatesPromoted, 1);
      assert.equal(result.stats.candidatesDismissed, 1);

      const finalActive = await memoryManager.listRecords(bot.botId, {
        includeInvalidated: false,
        tiers: ['semantic'],
      });
      assert.equal(finalActive.records.some((r) => r.recordId === junkRec.record.recordId), false);
      assert.equal(finalActive.records.some((r) => r.recordId === keepRec.record.recordId), true);
      assert.equal(finalActive.records.some((r) => r.content.includes('同步更新 docs/core/')), true);
      assert.equal(listMemoryCandidates(projectPath).length, 0);

      // Verify manual promote & dismiss service methods cleanly handle candidate lifecycle.
      const manualCand = observeMemoryCandidate(projectPath, {
        content: '提交前统一执行 typecheck 与单测。',
        category: 'preference',
        importance: 4,
        sourceType: 'mcp_agent',
        sourceSessionId: 'sess-manual',
      })!.candidate;
      assert.equal(botsService.listBotMemoryCandidates(bot.botId).candidates.length, 1);
      await botsService.promoteBotMemoryCandidate(bot.botId, manualCand.id, { principal: 'user:1' }, memoryManager);
      assert.equal(botsService.listBotMemoryCandidates(bot.botId).candidates.length, 0);
      const afterManual = await memoryManager.listRecords(bot.botId, {
        includeInvalidated: false,
        tiers: ['semantic'],
      });
      assert.equal(afterManual.records.some((r) => r.content.includes('提交前统一执行 typecheck')), true);

      const dismissCand = observeMemoryCandidate(projectPath, {
        content: '一条待忽略候选观察。',
        category: 'observation',
        importance: 4,
        sourceType: 'mcp_agent',
        sourceSessionId: 'sess-manual',
      })!.candidate;
      const dismissedRes = botsService.dismissBotMemoryCandidate(bot.botId, dismissCand.id);
      assert.equal(dismissedRes.dismissed, true);
      assert.equal(botsService.listBotMemoryCandidates(bot.botId).candidates.length, 0);
    } finally {
      memoryManager.close();
    }
  });
});

test('high-risk dream proposal includes exact retireFactsPreview and promoteCandidatesPreview', async () => {
  await withIsolatedBotEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '高危预览 Bot',
      defaultProvider: 'antigravity',
      defaultModel: 'gemini-neon',
    });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const runRegistry = createBotRunRegistry();
    try {
      const r1 = await memoryManager.retain({ botId: bot.botId, tier: 'semantic', category: 'decision', content: '保留规则一：统一用 TypeScript', importance: 5, sourceType: 'mcp_agent' });
      const r2 = await memoryManager.retain({ botId: bot.botId, tier: 'semantic', category: 'decision', content: '待淘汰旧条二：临时排查说明', importance: 4, sourceType: 'agenda_resolution' });
      const r3 = await memoryManager.retain({ botId: bot.botId, tier: 'semantic', category: 'decision', content: '待淘汰旧条三：旧环境端口备忘', importance: 4, sourceType: 'agenda_resolution' });
      const r4 = await memoryManager.retain({ botId: bot.botId, tier: 'semantic', category: 'decision', content: '待淘汰旧条四：一次性清理记录', importance: 4, sourceType: 'agenda_resolution' });

      const cand = observeMemoryCandidate(projectPath, {
        content: '新提炼候选规则：发布必须先过构建门禁。',
        category: 'decision',
        importance: 4,
        sourceType: 'auto_consolidator',
        sourceSessionId: 'sess-p',
      })!.candidate;

      const dreamService = createBotMemoryDreamService({
        runRegistry,
        memoryManager,
        runAgentPrompt: async () => ({
          provider: 'antigravity',
          mode: 'claude-ephemeral',
          text: JSON.stringify({
            skip: false,
            summary: '批量淘汰 3 条旧记录并晋升 1 条新候选',
            coreMemory: {
              upsertFacts: [],
              retireRecordIds: [r2.record.recordId, r3.record.recordId, r4.record.recordId],
            },
            knowledgeNotes: { upsert: [], deleteSlugs: [] },
            cleanupEpisodeDateKeys: [],
            candidateDecisions: {
              promoteIds: [cand.id],
              dismissIds: [],
            },
          }),
        }),
      });

      const pending = await dreamService.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(pending.status, 'pending_review');
      assert.equal(pending.proposal?.retireFactsPreview?.length, 3);
      assert.equal(pending.proposal?.promoteCandidatesPreview?.length, 1);
      assert.match(pending.proposal?.retireFactsPreview?.[0]?.content ?? '', /待淘汰旧条二/);

      const applied = await dreamService.applyDreamProposal!(bot.botId, pending.proposal!.proposalId);
      assert.equal(applied.status, 'completed');
      assert.equal(applied.stats.coreRetired, 3);
      assert.equal(applied.stats.candidatesPromoted, 1);
      const active = await memoryManager.listRecords(bot.botId, { includeInvalidated: false, tiers: ['semantic'] });
      assert.equal(active.records.some((r) => r.recordId === r1.record.recordId), true);
      assert.equal(active.records.some((r) => r.content.includes('发布必须先过构建门禁')), true);
      assert.equal(active.records.length, 2);
    } finally {
      memoryManager.close();
    }
  });
});


