import assert from 'node:assert/strict';
import { symlinkSync, utimesSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  userDb,
} from '@/modules/database/index.js';
import { scheduledJobsSettingsService } from '@/modules/scheduled-jobs/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { AppError, isTimeWithinWallClockWindow } from '@/shared/utils.js';

import {
  appendBotActivity,
  listBotActivities,
} from '../bot-activity.store.js';
import {
  getBotAutomationSettings,
  updateBotAutomationSettings,
} from '../bot-agenda.service.js';
import {
  buildDetachedWakeupPrompt,
  buildInteractiveFirstTurnCommand,
} from '../bot-context.service.js';
import {
  createBotMemoryDreamService,
  parseAndGuardDreamPlan,
} from '../bot-memory-dream.service.js';
import {
  createBotMemoryManager,
  getBotExternalMemoryStatus,
  testBotExternalMemoryConnection,
} from '../bot-memory-manager.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import {
  botWorkspaceStore,
  getBotEpisodeFilePath,
  getBotLedgerPath,
  getBotMemoryFilePath,
} from '../bot-workspace.store.js';
import { createBotsRouter } from '../bots.routes.js';
import { botsService } from '../bots.service.js';

type TestEnv = {
  tempDir: string;
  projectPath: string;
};

async function withIsolatedDreamEnv(
  runTest: (env: TestEnv) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousBotServiceEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('CLOUDCLI_BOT_QMD_') || key.startsWith('CLOUDCLI_BOT_EMBEDDING_')) {
      previousBotServiceEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-dream-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const projectPath = path.join(tempDir, 'bot-workspace');
  mkdirSync(projectPath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  userDb.createUser('dream-tester', 'hashed-password');
  const createdProject = projectsDb.createProjectPath(projectPath, 'Dream Workspace');
  assert.ok(createdProject.project);

  try {
    await runTest({
      tempDir,
      projectPath: createdProject.project.project_path,
    });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    for (const [key, value] of previousBotServiceEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Reasons recorded on skipped dream runs, newest first. */
function dreamSkipReasons(botId: string): Array<unknown> {
  return listBotActivities(botId, { types: ['dream'] }).entries
    .filter((entry) => entry.status === 'skipped')
    .map((entry) => entry.details?.reason);
}

test('per-Bot automation settings validate quiet hours, dream windows (including overnight wrap), and custom dream model', async () => {
  await withIsolatedDreamEnv(({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'AutoBot',
      defaultProvider: 'codex',
    });
    const user = userDb.getUserByUsername('dream-tester');
    assert.ok(user);

    const initial = getBotAutomationSettings(bot.botId, { userId: Number(user.id) });
    assert.equal(initial.dreamEnabled, false);
    assert.equal(initial.dreamWindowStart, '04:00');
    assert.equal(initial.dreamWindowEnd, '06:00');
    assert.equal(initial.dreamModelMode, 'follow_consolidation');
    assert.equal(initial.quietStart, '22:00');
    assert.equal(initial.quietEnd, '08:00');
    assert.equal(initial.maxDailyChecks, 12);

    assert.equal(isTimeWithinWallClockWindow(new Date(2026, 11, 26, 4, 30), '04:00', '06:00'), true);
    assert.equal(isTimeWithinWallClockWindow(new Date(2026, 11, 26, 6, 0), '04:00', '06:00'), false);
    assert.equal(isTimeWithinWallClockWindow(new Date(2026, 11, 26, 23, 15), '23:00', '02:00'), true);
    assert.equal(isTimeWithinWallClockWindow(new Date(2026, 11, 26, 1, 59), '23:00', '02:00'), true);
    assert.equal(isTimeWithinWallClockWindow(new Date(2026, 11, 26, 2, 0), '23:00', '02:00'), false);

    const updated = updateBotAutomationSettings(bot.botId, Number(user.id), {
      quietStart: '03:30',
      quietEnd: '10:00',
      maxDailyChecks: 20,
      dreamEnabled: true,
      dreamWindowStart: '23:00',
      dreamWindowEnd: '02:00',
      dreamModelMode: 'custom',
      dreamProvider: 'claude',
      dreamModel: 'claude-sonnet-4-6',
      dreamEffort: 'medium',
    });
    assert.equal(updated.dreamEnabled, true);
    assert.equal(updated.dreamWindowStart, '23:00');
    assert.equal(updated.dreamWindowEnd, '02:00');
    assert.equal(updated.dreamModelMode, 'custom');
    assert.equal(updated.dreamProvider, 'claude');
    assert.equal(updated.dreamModel, 'claude-sonnet-4-6');
    assert.equal(updated.quietStart, '03:30');
    assert.equal(updated.quietEnd, '10:00');
    assert.equal(updated.maxDailyChecks, 20);

    assert.throws(
      () => updateBotAutomationSettings(bot.botId, Number(user.id), {
        dreamWindowStart: '04:00',
        dreamWindowEnd: '04:00',
      }),
      /不能相同/,
    );
    assert.throws(
      () => updateBotAutomationSettings(bot.botId, Number(user.id), {
        quietStart: '25:00',
        quietEnd: '08:00',
      }),
      /HH:MM/,
    );
  });
});

test('warm context loads concise MEMORY.md in full, switches oversized MEMORY.md to outline, lists topic notes, and supports local bot_memory_read', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'Faye',
      defaultProvider: 'codex',
      soulPrompt: '你是主动型个人助理。',
    });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });

    try {
      assert.equal(await memoryManager.readExternalDocument({
        botId: bot.botId,
        uri: 'qmd://nexus-kb/notes/example.md',
      }), null);
      await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '用户偏好 TypeScript 和 pnpm，晚间活跃。',
        importance: 4,
      });
      botWorkspaceStore.writeKnowledgeNote(
        projectPath,
        'services-and-inspection',
        '# 本机服务与巡检例外\n\n## 托管服务\n- oMLX.app 跑在 127.0.0.1:8888。\n',
      );

      // 1. Concise MEMORY.md (<= 1200 chars) loads in full + lists topic notes.
      const firstTurn = await buildInteractiveFirstTurnCommand(bot, '帮我看下状态', {
        includeL0Guidance: false,
        memoryManager,
      });
      assert.match(firstTurn, /Core Long-term Memory \(\.bot\/MEMORY\.md, reference only\):/);
      assert.match(firstTurn, /用户偏好 TypeScript 和 pnpm/);
      assert.match(firstTurn, /Topic Knowledge Notes/);
      assert.match(firstTurn, /\.bot\/knowledge\/services-and-inspection\.md — 本机服务与巡检例外/);

      // 2. Local readExternalDocument supports MEMORY.md and .bot/knowledge/<slug>.md without QMD.
      const noteDoc = await memoryManager.readExternalDocument({
        botId: bot.botId,
        uri: '.bot/knowledge/services-and-inspection.md',
      });
      assert.ok(noteDoc);
      assert.equal(noteDoc.title, '本机服务与巡检例外');
      assert.match(noteDoc.content, /oMLX\.app/);

      const memoryDoc = await memoryManager.readExternalDocument({
        botId: bot.botId,
        uri: 'MEMORY.md',
      });
      assert.ok(memoryDoc);
      assert.equal(memoryDoc.uri, '.bot/MEMORY.md');
      assert.match(memoryDoc.content, /TypeScript/);

      const dottedMemoryDoc = await memoryManager.readExternalDocument({
        botId: bot.botId,
        uri: '.bot/MEMORY.md',
      });
      assert.ok(dottedMemoryDoc);
      assert.equal(dottedMemoryDoc.uri, '.bot/MEMORY.md');

      // Rejects traversal paths explicitly before any external provider is queried.
      await assert.rejects(
        () => memoryManager.readExternalDocument({
          botId: bot.botId,
          uri: '.bot/knowledge/../../AGENTS.md',
        }),
        /Invalid workspace memory path/i,
      );

      // 3. Oversized MEMORY.md (> 1200 chars) switches to outline mode with direct-read guidance.
      for (let i = 0; i < 8; i += 1) {
        await memoryManager.retain({
          botId: bot.botId,
          tier: 'semantic',
          category: 'decision',
          content: `长期架构边界第 ${i + 1} 条：${'这里是详细说明用于撑大记忆文本触发大纲模式'.repeat(9)}`,
          importance: 4,
        });
      }
      const wakeupPrompt = await buildDetachedWakeupPrompt(bot, '每日巡检开始', memoryManager);
      assert.match(wakeupPrompt, /Core Long-term Memory Outline \(\.bot\/MEMORY\.md/);
      assert.match(wakeupPrompt, /read \.bot\/MEMORY\.md directly/i);
      assert.match(wakeupPrompt, /\.bot\/knowledge\/services-and-inspection\.md/);
    } finally {
      memoryManager.close();
    }
  });
});

test('BotMemoryDreamService merges fragmented memories, splits topic notes, backs up, protects recent episodes, and enforces dirty-gating', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '阿菲',
      defaultProvider: 'codex',
      soulPrompt: '你是阿菲。',
    });
    const memoryManager = createBotMemoryManager();
    const runRegistry = createBotRunRegistry();

    try {
      const r1 = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '老大在深圳，主力机 Mac mini，常用 TypeScript。',
        importance: 4,
      });
      const r2 = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: 'oMLX.app 跑在 127.0.0.1:8888，不走 PM2，巡检不关。',
        importance: 4,
      });
      const r3 = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: 'mlxaudio 仅绑定 Tailscale 100.109.235.60:8700，401 为预期现状。',
        importance: 4,
      });

      // Authoritative workspace doc to be indexed in prompt.
      mkdirSync(path.join(projectPath, 'reports'), { recursive: true });
      writeFileSync(path.join(projectPath, 'reports', 'whitelist.md'), '# 巡检白名单规则\n\nPM2 为唯一准绳。\n', 'utf8');

      // One old episode (eligible for cleanup) + one today non-empty episode (hard-protected).
      const oldEpisodePath = getBotEpisodeFilePath(projectPath, '2026-12-20');
      mkdirSync(path.dirname(oldEpisodePath), { recursive: true });
      writeFileSync(oldEpisodePath, '# 中期记录 (2026-12-20)\n\n## 10:00\n旧记录\n', 'utf8');

      const oldTime = new Date(2026, 11, 20);
      utimesSync(oldEpisodePath, oldTime, oldTime);
      const todayDate = new Date(2026, 11, 26, 4, 30, 0);
      const todayEpisodePath = getBotEpisodeFilePath(projectPath, '2026-12-26');
      writeFileSync(todayEpisodePath, '# 中期记录 (2026-12-26)\n\n## 04:10\n未完成跟进事项\n', 'utf8');

      let promptCallCount = 0;
      let capturedUserPrompt = '';
      const dreamService = createBotMemoryDreamService({
        memoryManager,
        runRegistry,
        now: () => todayDate,
        getBotDreamConfig: () => ({
          dreamEnabled: true,
          dreamWindowStart: '04:00',
          dreamWindowEnd: '06:00',
          timezone: '',
          dreamModelMode: 'follow_consolidation',
          dreamProvider: null,
          dreamModel: null,
          dreamEffort: null,
        }),
        runAgentPrompt: async (req) => {
          promptCallCount += 1;
          capturedUserPrompt = req.userPrompt;
          return {
            text: JSON.stringify({
              skip: false,
              summary: '归并 2 条服务巡检例外到专题笔记，清理 1 份过期交接',
              coreMemory: {
                upsertFacts: [
                  {
                    content: '本机托管服务与巡检例外详见 .bot/knowledge/services-and-inspection.md 与 reports/whitelist.md。',
                    category: 'decision',
                    importance: 4,
                    replacesRecordIds: [r2.record.recordId, r3.record.recordId],
                  },
                ],
                retireRecordIds: [],
              },
              knowledgeNotes: {
                upsert: [
                  {
                    slug: 'services-and-inspection',
                    content: '# 本机服务与巡检例外\n\n## 托管服务\n- oMLX.app (127.0.0.1:8888) 桌面托管不走 PM2。\n- mlxaudio 绑定 Tailscale 100.109.235.60:8700，401 为预期现状。\n',
                  },
                ],
                deleteSlugs: [],
              },
              // Attempt to clean BOTH old and protected today's episode; guard must protect today's!
              cleanupEpisodeDateKeys: ['2026-12-20', '2026-12-26'],
            }),
            provider: req.provider,
            mode: 'codex-auxiliary-worker',
          };
        },
      });

      const result = await dreamService.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(result.status, 'completed');
      assert.equal(promptCallCount, 1);
      assert.match(capturedUserPrompt, /reports\/whitelist\.md — 巡检白名单规则/);
      assert.equal(result.stats.coreUpserted, 1);
      assert.equal(result.stats.coreRetired, 2);
      assert.equal(result.stats.knowledgeUpserted, 1);
      assert.equal(result.stats.episodesCleaned, 1);
      assert.ok(result.backupDir);
      assert.equal(existsSync(path.join(projectPath, result.backupDir, 'MEMORY.md')), true);

      // Verify MEMORY.md now keeps r1 + the new consolidated pointer, and retired r2 & r3.
      const memoryContent = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
      assert.match(memoryContent, /老大在深圳/);
      assert.match(memoryContent, /services-and-inspection\.md/);
      assert.doesNotMatch(memoryContent, new RegExp(r2.record.recordId));
      assert.doesNotMatch(memoryContent, new RegExp(r3.record.recordId));
      assert.match(memoryContent, new RegExp(r1.record.recordId));

      // Verify topic knowledge note exists and is searchable via hybrid recall!
      const notes = botWorkspaceStore.listKnowledgeNotes(projectPath);
      assert.equal(notes.length, 1);
      assert.equal(notes[0]?.slug, 'services-and-inspection');
      const recallHits = await memoryManager.recall({
        botId: bot.botId,
        query: 'mlxaudio Tailscale 8700',
        tiers: ['semantic'],
        limit: 5,
      });
      assert.ok(
        recallHits.some((hit) => hit.content.includes('100.109.235.60:8700')),
        'Expected newly created topic note to be indexed and recallable immediately',
      );

      // Verify old episode cleaned while protected recent episode survives.
      assert.equal(existsSync(oldEpisodePath), false);
      assert.equal(existsSync(todayEpisodePath), true);

      // Verify auto mode dirty-gating skips when nothing changed since last dream.
      const skipped = await dreamService.runDream(bot.botId, { trigger: 'auto' });
      assert.equal(skipped.status, 'skipped');
      assert.equal(skipped.reason, 'no_changes');
      assert.equal(promptCallCount, 1);
    } finally {
      memoryManager.close();
    }
  });
});

test('parseAndGuardDreamPlan fails closed when a model attempts to wipe all active core memories', () => {
  assert.throws(
    () => parseAndGuardDreamPlan(
      JSON.stringify({
        skip: false,
        summary: '清空一切',
        coreMemory: {
          upsertFacts: [],
          retireRecordIds: ['id-1', 'id-2', 'id-3'],
        },
        knowledgeNotes: { upsert: [], deleteSlugs: [] },
        cleanupEpisodeDateKeys: [],
      }),
      {
        allowedRecordIds: new Set(['id-1', 'id-2', 'id-3']),
        memoryBullets: [
          { recordId: 'id-1', category: 'preference', body: 'A' },
          { recordId: 'id-2', category: 'decision', body: 'B' },
          { recordId: 'id-3', category: 'decision', body: 'C' },
        ],
        knowledgeNotes: [],
        episodeFiles: [],
      },
    ),
    /cannot wipe all active core memories/i,
  );
});

test('BotMemoryDreamService yields immediately on preempt(botId) with zero disk writes', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'PreemptBot',
      defaultProvider: 'codex',
    });
    const memoryManager = createBotMemoryManager();
    const runRegistry = createBotRunRegistry();

    try {
      await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '保留这条不被中断写入破坏的规则。',
        importance: 4,
      });

      let resolvePrompt!: () => void;
      const promptStarted = new Promise<void>((resolve) => {
        resolvePrompt = resolve;
      });

      const dreamService = createBotMemoryDreamService({
        memoryManager,
        runRegistry,
        runAgentPrompt: async (req) => {
          resolvePrompt();
          await new Promise<void>((resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            setTimeout(resolve, 5_000);
          });
          return { text: '{}', provider: req.provider, mode: 'codex-auxiliary-worker' };
        },
      });

      const runPromise = dreamService.runDream(bot.botId, { trigger: 'auto' });
      await promptStarted;
      assert.equal(dreamService.isDreaming(bot.botId), true);
      assert.equal(dreamService.preempt(bot.botId), true);

      const res = await runPromise;
      assert.equal(res.status, 'preempted');
      assert.equal(dreamService.isDreaming(bot.botId), false);
      assert.equal(botWorkspaceStore.listKnowledgeNotes(projectPath).length, 0);
      assert.equal(existsSync(path.join(projectPath, '.bot', 'dream-backups')), false);
    } finally {
      memoryManager.close();
    }
  });
});

test('BotMemoryDreamService pollScheduledDreams respects enabled toggle, window, idle duration, and 20h cooldown', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'NightBot',
      defaultProvider: 'codex',
    });
    const memoryManager = createBotMemoryManager();
    const runRegistry = createBotRunRegistry();

    try {
      await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '夜间整理测试条目。',
        importance: 4,
      });

      let fakeNow = new Date(2026, 11, 26, 4, 30, 0);
      let enabled = false;
      let dreamCalls = 0;

      const dreamService = createBotMemoryDreamService({
        memoryManager,
        runRegistry,
        now: () => fakeNow,
        pollIntervalMs: 1,
        minIdleMs: 30 * 60 * 1000,
        getBotDreamConfig: () => ({
          dreamEnabled: enabled,
          dreamWindowStart: '04:00',
          dreamWindowEnd: '06:00',
          timezone: '',
          dreamModelMode: 'follow_consolidation',
          dreamProvider: null,
          dreamModel: null,
          dreamEffort: null,
        }),
        runAgentPrompt: async (req) => {
          dreamCalls += 1;
          return {
            text: JSON.stringify({
              skip: true,
              summary: '无需调整',
              coreMemory: { upsertFacts: [], retireRecordIds: [] },
              knowledgeNotes: { upsert: [], deleteSlugs: [] },
              cleanupEpisodeDateKeys: [],
            }),
            provider: req.provider,
            mode: 'codex-auxiliary-worker',
          };
        },
      });

      // Disabled -> skipped
      await dreamService.pollScheduledDreams();
      assert.equal(dreamCalls, 0);

      // Enabled but recently active -> skipped
      enabled = true;
      const lease = runRegistry.tryAcquire(bot.botId, { sessionId: 'long-run', source: 'scheduled' });
      assert.ok(lease);
      fakeNow = new Date(fakeNow.getTime() + 35 * 60 * 1000);
      lease.release();
      fakeNow = new Date(fakeNow.getTime() + 10 * 60 * 1000);
      await dreamService.pollScheduledDreams();
      assert.equal(dreamCalls, 0);

      // Idle >= 30m inside 04:00-06:00 -> triggers once
      fakeNow = new Date(fakeNow.getTime() + 25 * 60 * 1000);
      await dreamService.pollScheduledDreams();
      assert.equal(dreamCalls, 1);

      // A model-noop skip is saved as a finished run.
      const savedState = botWorkspaceStore.readDreamState(projectPath);
      assert.equal(savedState.lastStatus, 'skipped');
      assert.equal(savedState.lastSummary, '无需调整');
      assert.equal(savedState.lastTrigger, 'auto');
      assert.equal(savedState.lastDreamAtMs, fakeNow.getTime());
      assert.ok(savedState.lastInputHash);

      // Second poll inside cooldown -> skipped
      fakeNow = new Date(fakeNow.getTime() + 5 * 60 * 1000);
      await dreamService.pollScheduledDreams();
      assert.equal(dreamCalls, 1);
    } finally {
      memoryManager.close();
    }
  });
});

test('Dream saves an incomplete-note skip and starts the cooldown, so polling stops re-prompting the model', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: 'StuckBot', defaultProvider: 'codex' });
    const memoryManager = createBotMemoryManager();
    const original = '# Note\n' + 'a'.repeat(4000);
    botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', original);
    let fakeNow = new Date(2026, 11, 26, 4, 10, 0);
    let prompts = 0;

    const dreamService = createBotMemoryDreamService({
      memoryManager,
      runRegistry: createBotRunRegistry(),
      now: () => fakeNow,
      pollIntervalMs: 0,
      minIdleMs: 0,
      getBotDreamConfig: () => ({
        dreamEnabled: true,
        dreamWindowStart: '04:00',
        dreamWindowEnd: '06:00',
        timezone: '',
        dreamModelMode: 'follow_consolidation',
        dreamProvider: null,
        dreamModel: null,
        dreamEffort: null,
      }),
      runAgentPrompt: async (req) => {
        prompts += 1;
        return {
          text: JSON.stringify({
            skip: false,
            summary: '清理过长专题',
            knowledgeNotes: { deleteSlugs: ['topic'] },
          }),
          provider: req.provider,
          mode: 'codex-auxiliary-worker',
        };
      },
    });

    try {
      // The plan touches a note the model only saw truncated -> skipped, but saved as a real run.
      await dreamService.pollScheduledDreams();
      assert.equal(prompts, 1);
      const state = botWorkspaceStore.readDreamState(projectPath);
      assert.equal(state.lastStatus, 'skipped');
      assert.equal(state.lastSummary, '专题未完整加载，已跳过整理');
      assert.equal(state.lastDreamAtMs, fakeNow.getTime());
      assert.ok(state.lastInputHash);
      assert.equal(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic')?.content.trim(), original);

      // Later polls in the same window no longer reach the model.
      fakeNow = new Date(fakeNow.getTime() + 15 * 60 * 1000);
      await dreamService.pollScheduledDreams();
      fakeNow = new Date(fakeNow.getTime() + 15 * 60 * 1000);
      await dreamService.pollScheduledDreams();
      assert.equal(prompts, 1);

      // Once the note is shortened and the cooldown has passed, the next night retries;
      // under Batch 3 conservative dreaming, deleting a topic note in auto mode stages pending_review.
      botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', '# Short');
      fakeNow = new Date(fakeNow.getTime() + 24 * 60 * 60 * 1000);
      await dreamService.pollScheduledDreams();
      assert.equal(prompts, 2);
      assert.equal(botWorkspaceStore.readDreamState(projectPath).lastStatus, 'pending_review');
      assert.ok(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic'));
    } finally {
      memoryManager.close();
    }
  });
});

test('bots REST routes expose /:botId/automation, /:botId/activity, /:botId/memory/dream, /:botId/knowledge (incl. cold archive), and /settings/external-memory', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'RouteBot',
      defaultProvider: 'codex',
    });
    const user = userDb.getUserByUsername('dream-tester');
    assert.ok(user);

    // Seed a bound scheduled job + run to verify activity timeline merges scheduled_job_runs.
    const job = scheduledJobsDb.create({
      userId: Number(user.id),
      projectPath,
      provider: 'codex',
      sessionId: null,
      sessionMode: 'new',
      rotateAfterDays: null,
      name: '每日系统巡检',
      prompt: '巡检状态',
      options: {},
      cronExpression: '0 5 * * *',
      timezone: 'Asia/Shanghai',
      runAt: null,
      nextRunAt: new Date(Date.now() + 3600_000),
      botId: bot.botId,
    });
    const jobRun = scheduledJobsDb.insertRun({
      jobId: job.id,
      sessionId: null,
      trigger: 'schedule',
      status: 'running',
      startedAt: new Date(Date.now() - 120_000),
    });
    scheduledJobsDb.finishRun(jobRun.id, 'succeeded', null, new Date(Date.now() - 100_000));
    assert.ok(jobRun);

    // Seed a cold archive file to verify read-only archiveNote exposure.
    mkdirSync(path.join(projectPath, '.bot', 'knowledge'), { recursive: true });
    writeFileSync(
      path.join(projectPath, '.bot', 'knowledge', 'memory-archive.md'),
      '# Archived Core Memory — RouteBot\n\n- 旧冷记忆条目\n',
      'utf8',
    );

    const memoryManager = createBotMemoryManager();
    const dreamService = createBotMemoryDreamService({
      memoryManager,
      runAgentPrompt: async (req) => ({
        text: JSON.stringify({
          skip: false,
          summary: '路由测试整理完成',
          coreMemory: { upsertFacts: [], retireRecordIds: [] },
          knowledgeNotes: {
            upsert: [{ slug: 'env-map', content: '# 环境地图\n\n- Mac mini\n' }],
            deleteSlugs: [],
          },
          cleanupEpisodeDateKeys: [],
        }),
        provider: req.provider,
        mode: 'codex-auxiliary-worker',
      }),
    });

    await memoryManager.retain({
      botId: bot.botId,
      tier: 'semantic',
      category: 'preference',
      content: '测试偏好。',
      importance: 4,
    });

    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { id: number } }).user = { id: Number(user.id) };
      next();
    });
    app.use('/api/bots', createBotsRouter({ memoryManager, dreamService }));
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ success: false, error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}/api/bots`;

    try {
      // External memory status endpoint
      const extRes = await fetch(`${baseUrl}/settings/external-memory`);
      assert.equal(extRes.status, 200);
      const extJson = (await extRes.json()) as { data: { status: { qmd: { configured: boolean } } } };
      assert.equal(typeof extJson.data.status.qmd.configured, 'boolean');

      // Per-Bot automation GET / PUT
      const autoGet = await fetch(`${baseUrl}/${bot.botId}/automation`);
      assert.equal(autoGet.status, 200);
      const autoGetJson = (await autoGet.json()) as { data: { settings: { dreamEnabled: boolean; boundJobs: Array<{ name: string }> } } };
      assert.equal(autoGetJson.data.settings.dreamEnabled, false);
      assert.equal(autoGetJson.data.settings.boundJobs.length, 1);

      const autoPut = await fetch(`${baseUrl}/${bot.botId}/automation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          dreamEnabled: true,
          dreamWindowStart: '03:00',
          dreamWindowEnd: '04:30',
          dreamModelMode: 'bot_default',
          quietStart: '03:30',
          quietEnd: '10:00',
          maxDailyChecks: 16,
        }),
      });
      assert.equal(autoPut.status, 200);
      const autoPutJson = (await autoPut.json()) as { data: { settings: { dreamEnabled: boolean; dreamWindowStart: string; quietStart: string; maxDailyChecks: number } } };
      assert.equal(autoPutJson.data.settings.dreamEnabled, true);
      assert.equal(autoPutJson.data.settings.dreamWindowStart, '03:00');
      assert.equal(autoPutJson.data.settings.quietStart, '03:30');
      assert.equal(autoPutJson.data.settings.maxDailyChecks, 16);

      // Manual dream trigger
      const dreamRes = await fetch(`${baseUrl}/${bot.botId}/memory/dream`, { method: 'POST' });
      assert.equal(dreamRes.status, 200);
      const dreamJson = (await dreamRes.json()) as { data: { result: { status: string; stats: { knowledgeUpserted: number } } } };
      assert.equal(dreamJson.data.result.status, 'completed');
      assert.equal(dreamJson.data.result.stats.knowledgeUpserted, 1);

      // Unified activity timeline includes both dream entry and bound scheduled_job run
      const actRes = await fetch(`${baseUrl}/${bot.botId}/activity`);
      assert.equal(actRes.status, 200);
      const actJson = (await actRes.json()) as { data: { entries: Array<{ type: string; summary: string }>; total: number } };
      assert.ok(actJson.data.entries.some((e) => e.type === 'dream' && e.summary.includes('路由测试整理完成')));
      assert.ok(actJson.data.entries.some((e) => e.type === 'scheduled_job' && e.summary.includes('每日系统巡检')));

      const dreamOnlyRes = await fetch(`${baseUrl}/${bot.botId}/activity?type=dream`);
      assert.equal(dreamOnlyRes.status, 200);
      const dreamOnlyJson = (await dreamOnlyRes.json()) as { data: { entries: Array<{ type: string }> } };
      assert.equal(dreamOnlyJson.data.entries.every((e) => e.type === 'dream'), true);

      // List knowledge notes & read detail + read-only memory-archive
      const listRes = await fetch(`${baseUrl}/${bot.botId}/knowledge`);
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { data: { notes: Array<{ slug: string }>; archiveNote: { slug: string } | null; dreamState: { lastStatus: string } } };
      assert.equal(listJson.data.notes.length, 1);
      assert.equal(listJson.data.notes[0]?.slug, 'env-map');
      assert.equal(listJson.data.archiveNote?.slug, 'memory-archive');
      assert.equal(listJson.data.dreamState.lastStatus, 'completed');

      const detailRes = await fetch(`${baseUrl}/${bot.botId}/knowledge/env-map`);
      assert.equal(detailRes.status, 200);
      const detailJson = (await detailRes.json()) as { data: { note: { title: string; content: string } } };
      assert.equal(detailJson.data.note.title, '环境地图');
      assert.match(detailJson.data.note.content, /Mac mini/);

      const archiveRes = await fetch(`${baseUrl}/${bot.botId}/knowledge/memory-archive`);
      assert.equal(archiveRes.status, 200);
      const archiveJson = (await archiveRes.json()) as { data: { note: { slug: string; content: string } } };
      assert.equal(archiveJson.data.note.slug, 'memory-archive');
      assert.match(archiveJson.data.note.content, /旧冷记忆条目/);

      // Rejects invalid slug
      const badSlugRes = await fetch(`${baseUrl}/${bot.botId}/knowledge/BAD_SLUG!`);
      assert.equal(badSlugRes.status, 400);

      // Verify backup dir exists and rolls properly
      const backupsDir = path.join(projectPath, '.bot', 'dream-backups');
      assert.equal(readdirSync(backupsDir).length, 1);
    } finally {
      server.close();
      memoryManager.close();
    }
  });
});

test('parseAndGuardDreamPlan preserves embedded fenced code blocks in notes, rejects malformed empty JSON, and caps total topic notes at 12', () => {
  // 1. Embedded markdown fenced code blocks inside JSON string values must not break extraction.
  const embeddedNote = '# 运维脚本\n\n```bash\ncurl http://127.0.0.1:8888/v1/models\n```\n\n```json\n{"example":true}\n```';
  const parsed = parseAndGuardDreamPlan(
    JSON.stringify({
      skip: false,
      summary: '包含代码块的专题笔记',
      coreMemory: { upsertFacts: [], retireRecordIds: [] },
      knowledgeNotes: {
        upsert: [{ slug: 'ops-scripts', content: embeddedNote }],
        deleteSlugs: [],
      },
      cleanupEpisodeDateKeys: [],
    }),
    {
      allowedRecordIds: new Set(),
      memoryBullets: [],
      knowledgeNotes: [],
      episodeFiles: [],
    },
  );
  assert.equal(parsed.skip, false);
  assert.equal(parsed.upsertKnowledgeNotes.length, 1);
  assert.equal(parsed.upsertKnowledgeNotes[0]?.content, embeddedNote);

  // 2. Empty/malformed JSON objects must fail strict schema validation rather than silently skipping.
  assert.throws(
    () => parseAndGuardDreamPlan('{}', {
      allowedRecordIds: new Set(),
      memoryBullets: [],
      knowledgeNotes: [],
      episodeFiles: [],
    }),
  );

  // 3. Cap at 12 topic notes even when new slugs precede updates to existing slugs.
  const existing11 = Array.from({ length: 11 }, (_, idx) => ({
    slug: `topic-${idx + 1}`,
    relPath: `.bot/knowledge/topic-${idx + 1}.md`,
    title: `Topic ${idx + 1}`,
    content: `# Topic ${idx + 1}`,
    updatedAtMs: 0,
  }));
  const capped = parseAndGuardDreamPlan(
    JSON.stringify({
      skip: false,
      summary: '测试上限',
      coreMemory: { upsertFacts: [], retireRecordIds: [] },
      knowledgeNotes: {
        upsert: [
          { slug: 'new-1', content: '# New 1' },
          { slug: 'new-2', content: '# New 2' },
          { slug: 'new-3', content: '# New 3' },
          { slug: 'topic-1', content: '# Topic 1 Updated' },
        ],
        deleteSlugs: [],
      },
      cleanupEpisodeDateKeys: [],
    }),
    {
      allowedRecordIds: new Set(),
      memoryBullets: [],
      knowledgeNotes: existing11,
      episodeFiles: [],
    },
  );
  const resultingSlugs = capped.upsertKnowledgeNotes.map((note) => note.slug);
  assert.deepEqual(resultingSlugs, ['new-1', 'topic-1']);
  assert.throws(() => parseAndGuardDreamPlan(JSON.stringify({
    skip: false, summary: '不能丢失下沉目标',
    coreMemory: { retireRecordIds: ['old'] },
    knowledgeNotes: { upsert: [{ slug: 'new-1', content: 'a' }, { slug: 'new-2', content: 'b' }] },
  }), {
    allowedRecordIds: new Set(['old']),
    memoryBullets: [{ recordId: 'old', body: 'old fact', category: 'decision' }],
    knowledgeNotes: existing11,
    episodeFiles: [],
  }), { code: 'BOT_DREAM_SAFETY_REJECTED' });
});

test('BotMemoryDreamService skips write on concurrent manual MEMORY.md edit (CAS) and refreshes index on knowledge-only updates', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'CasBot',
      defaultProvider: 'codex',
    });
    const memoryManager = createBotMemoryManager();
    const runRegistry = createBotRunRegistry();

    try {
      const r1 = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '原始规则内容。',
        importance: 4,
      });

      // Case A: User manually edits MEMORY.md while LLM is thinking -> CAS aborts write safely.
      const dreamServiceCas = createBotMemoryDreamService({
        memoryManager,
        runRegistry,
        runAgentPrompt: async (req) => {
          const memPath = getBotMemoryFilePath(projectPath);
          const cur = readFileSync(memPath, 'utf8');
          writeFileSync(memPath, `${cur}\n- 用户刚刚手写的新规则\n`, 'utf8');
          return {
            text: JSON.stringify({
              skip: false,
              summary: '准备淘汰旧规则',
              coreMemory: { upsertFacts: [], retireRecordIds: [r1.record.recordId] },
              knowledgeNotes: { upsert: [{ slug: 'cas-note', content: '# CAS Note' }], deleteSlugs: [] },
              cleanupEpisodeDateKeys: [],
            }),
            provider: req.provider,
            mode: 'codex-auxiliary-worker',
          };
        },
      });
      const casRes = await dreamServiceCas.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(casRes.status, 'skipped');
      assert.equal(casRes.reason, 'memory_changed_concurrently');
      assert.match(readFileSync(getBotMemoryFilePath(projectPath), 'utf8'), /用户刚刚手写的新规则/);
      assert.equal(botWorkspaceStore.listKnowledgeNotes(projectPath).length, 0);
      assert.deepEqual(dreamSkipReasons(bot.botId), ['memory_changed_concurrently']);

      // Case B: Knowledge-only dream (zero ledger writes) still syncs workspace hybrid index immediately.
      const dreamServiceKbOnly = createBotMemoryDreamService({
        memoryManager,
        runRegistry,
        runAgentPrompt: async (req) => ({
          text: JSON.stringify({
            skip: false,
            summary: '只新增专题笔记',
            coreMemory: { upsertFacts: [], retireRecordIds: [] },
            knowledgeNotes: {
              upsert: [{ slug: 'unique-kb-topic', content: '# 专属专题\n\n## 校验\n- 关键字 ZephyrQuantumToken42。\n' }],
              deleteSlugs: [],
            },
            cleanupEpisodeDateKeys: [],
          }),
          provider: req.provider,
          mode: 'codex-auxiliary-worker',
        }),
      });
      const kbRes = await dreamServiceKbOnly.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(kbRes.status, 'completed');
      const hits = await memoryManager.recall({
        botId: bot.botId,
        query: 'ZephyrQuantumToken42',
        tiers: ['semantic'],
        limit: 5,
      });
      assert.ok(hits.some((h) => h.content.includes('ZephyrQuantumToken42')));
    } finally {
      memoryManager.close();
    }
  });
});

test('Dream stops retirements on duplicate rejection and stops subsequent writes on preemption', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: 'Guard', defaultProvider: 'codex' });
    const botId = bot.botId;
    const memoryManager = createBotMemoryManager();
    try {
      const ids: string[] = [];
      const first = '用户明确要求每周五发送工作简报。';
      for (const content of [first, '主力开发机使用 macOS 系统。', '本项目采用 SQLite 存储。']) {
        const result = await memoryManager.retain({ botId, tier: 'semantic', category: 'decision', content, importance: 4 });
        ids.push(result.record.recordId);
      }
      const ledger = readFileSync(getBotLedgerPath(projectPath), 'utf8');
      await assert.rejects(memoryManager.invalidate({
        botId, targetRecordId: ids[0]!, signal: AbortSignal.abort(),
      }), { name: 'AbortError' });
      assert.equal(readFileSync(getBotLedgerPath(projectPath), 'utf8'), ledger);
      const episode = getBotEpisodeFilePath(projectPath, '2026-12-20');
      mkdirSync(path.dirname(episode), { recursive: true });
      writeFileSync(episode, '# 交接\n');
      let interrupt = false;
      const service = createBotMemoryDreamService({
        runRegistry: createBotRunRegistry(),
        memoryManager: {
          ...memoryManager,
          retain: async (input) => {
            const result = await memoryManager.retain(input);
            if (interrupt) {
              assert.ok(service.preempt(botId));
              writeFileSync(episode, '# 交接\n## 04:01\n新交接');
            }
            return result;
          },
        },
        runAgentPrompt: async ({ provider }) => ({
          provider, mode: 'codex-auxiliary-worker',
          text: JSON.stringify({
            skip: false, summary: '整理',
            coreMemory: {
              upsertFacts: [{ content: interrupt ? '新的汇报时间为周五下午。' : first, replacesRecordIds: interrupt ? ids : [] }],
              retireRecordIds: interrupt ? [] : ids,
            },
            cleanupEpisodeDateKeys: ['2026-12-20'],
          }),
        }),
      });
      await assert.rejects(service.runDream(botId, { trigger: 'manual', applyHighRisk: true }), { code: 'BOT_MEMORY_DUPLICATE_FACT' });
      assert.equal(botWorkspaceStore.parseMemoryDocument(projectPath)?.bullets.length, 3);
      interrupt = true;
      assert.equal((await service.runDream(botId, { trigger: 'manual', applyHighRisk: true })).status, 'preempted');
      assert.match(readFileSync(episode, 'utf8'), /新交接/);
      assert.equal(botWorkspaceStore.parseMemoryDocument(projectPath)?.bullets.length, 3);
    } finally {
      memoryManager.close();
    }
  });
});

test('Dream protects incomplete notes, concurrent edits and fresh episode bodies', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: 'Files', defaultProvider: 'codex' });
    const manager = createBotMemoryManager();
    const key = '2026-12-19';
    const ep = getBotEpisodeFilePath(projectPath, key);
    mkdirSync(path.dirname(ep), { recursive: true });
    const now = new Date(2026, 11, 26, 4);
    const original = '# Note\n' + 'a'.repeat(4000);
    botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', original);
    writeFileSync(ep, '# 交接\n仍有未完成的任务');
    utimesSync(ep, now, now);
    let edit = false;
    const service = createBotMemoryDreamService({
      memoryManager: manager, runRegistry: createBotRunRegistry(), now: () => now,
      runAgentPrompt: async ({ provider }) => {
        if (edit) {
          botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', '# User edit');
        }
        return { provider, mode: 'codex-auxiliary-worker', text: JSON.stringify({
          skip: false, summary: '清理', knowledgeNotes: { deleteSlugs: ['topic'] }, cleanupEpisodeDateKeys: [key],
        }) };
      },
    });
    try {
      assert.equal((await service.runDream(bot.botId)).reason, 'incomplete_note');
      assert.equal(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic')?.content.trim(), original);
      assert.ok(existsSync(ep));
      assert.deepEqual(dreamSkipReasons(bot.botId), ['incomplete_note']);
      botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', '# Short');
      const result = await service.runDream(bot.botId, { trigger: 'manual', applyHighRisk: true });
      assert.equal(result.stats.knowledgeDeleted, 1);
      assert.equal(result.stats.episodesCleaned, 0);
      assert.ok(existsSync(ep));
      botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', '# Short');
      edit = true;
      assert.equal((await service.runDream(bot.botId, { trigger: 'manual', applyHighRisk: true })).reason, 'workspace_changed_concurrently');
      assert.equal(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic')?.content.trim(), '# User edit');
      assert.ok(existsSync(ep));
      assert.deepEqual(dreamSkipReasons(bot.botId).sort(), ['incomplete_note', 'workspace_changed_concurrently']);
    } finally {
      manager.close();
    }
  });
});

test('Dream announces every finished run so the panel drops its dreaming state after skips, preemption and failures', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: 'Announce', defaultProvider: 'codex' });
    const manager = createBotMemoryManager();
    botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', '# Note');
    const frames: Array<{ kind?: string; botId?: string }> = [];
    const observer = { readyState: WS_OPEN_STATE, send: (data: string) => frames.push(JSON.parse(data)) };
    connectedClients.add(observer as never);
    let step: 'concurrent-edit' | 'fail' | 'preempt' | 'complete' = 'concurrent-edit';
    const service = createBotMemoryDreamService({
      memoryManager: manager,
      runRegistry: createBotRunRegistry(),
      runAgentPrompt: async ({ provider }) => {
        if (step === 'fail') {
          throw new Error('model unavailable');
        }
        if (step === 'preempt') {
          assert.ok(service.preempt(bot.botId));
        }
        if (step === 'concurrent-edit') {
          botWorkspaceStore.writeKnowledgeNote(projectPath, 'topic', '# User edit');
        }
        return { provider, mode: 'codex-auxiliary-worker', text: JSON.stringify({
          skip: false, summary: '整理',
          knowledgeNotes: { upsert: [{ slug: 'fresh-topic', content: '# Fresh' }] },
        }) };
      },
    });
    const announcements = () => frames.filter((frame) => frame.kind === 'bots_changed' && frame.botId === bot.botId).length;
    try {
      assert.equal((await service.runDream(bot.botId)).reason, 'workspace_changed_concurrently');
      assert.equal(announcements(), 1);
      step = 'fail';
      assert.equal((await service.runDream(bot.botId, { trigger: 'auto' })).status, 'failed');
      assert.equal(announcements(), 2);
      step = 'preempt';
      assert.equal((await service.runDream(bot.botId)).status, 'preempted');
      assert.equal(announcements(), 3);
      assert.equal(service.isDreaming(bot.botId), false);
      step = 'complete';
      assert.equal((await service.runDream(bot.botId)).status, 'completed');
      assert.equal(announcements(), 4, 'a finished run is announced exactly once');
      assert.equal(service.isDreaming(bot.botId), false);
    } finally {
      connectedClients.delete(observer as never);
      manager.close();
    }
  });
});

test('Dream backup rotation preserves unrelated directories and refuses linked parents', async () => {
  await withIsolatedDreamEnv(({ projectPath, tempDir }) => {
    const other = path.join(projectPath, '.bot/dream-backups/000-other');
    mkdirSync(other, { recursive: true });
    for (let day = 1; day <= 6; day++) {
      botWorkspaceStore.createDreamBackup(projectPath, [], new Date(2026, 0, day));
    }
    assert.ok(existsSync(other));
    assert.equal(readdirSync(path.dirname(other)).length, 6);
    symlinkSync(path.join(tempDir, 'outside.md'), getBotMemoryFilePath(projectPath));
    assert.throws(() => botWorkspaceStore.assertDreamPaths(projectPath), /symbolic link/);
    symlinkSync(tempDir, path.join(projectPath, '.bot/knowledge'), 'dir');
    assert.throws(() => botWorkspaceStore.writeKnowledgeNote(projectPath, 'test', 'blocked'));
    assert.equal(existsSync(path.join(tempDir, 'test.md')), false);
  });
});

test('Review hardening: QMD probe fails on HTTP 500, strips credentialed URLs, scheduler-off allows dream edits, and running jobs map to running status', async () => {
  await withIsolatedDreamEnv(async ({ projectPath, tempDir }) => {
    const bot = botsService.createBot({ projectPath, name: 'HardeningBot', defaultProvider: 'codex' });
    const user = userDb.getUserByUsername('dream-tester');
    assert.ok(user);

    // 1) QMD status strips embedded URL credentials/query params.
    const previousQmdUrl = process.env.CLOUDCLI_BOT_QMD_URL;
    const server = http.createServer((_req, res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      process.env.CLOUDCLI_BOT_QMD_URL = `http://secretUser:secretPass@127.0.0.1:${addr.port}/api?token=raw`;

      const status = getBotExternalMemoryStatus();
      assert.equal(status.qmd.configured, true);
      assert.equal(status.qmd.url, `http://127.0.0.1:${addr.port}/api`);
      assert.equal(status.qmd.url?.includes('secretPass'), false);
      assert.equal(status.qmd.url?.includes('token='), false);

      const credentialedProbe = await testBotExternalMemoryConnection();
      assert.equal(credentialedProbe.ok, false);
      assert.equal(credentialedProbe.error, 'QMD /query failed.');

      // Probe MUST fail (not fail-open ok:true) when QMD returns HTTP 500.
      process.env.CLOUDCLI_BOT_QMD_URL = `http://127.0.0.1:${addr.port}`;
      const probe = await testBotExternalMemoryConnection();
      assert.equal(probe.ok, false);
      assert.equal(probe.provider, 'qmd');
      assert.match(probe.error ?? '', /500/);
    } finally {
      server.close();
      if (previousQmdUrl === undefined) delete process.env.CLOUDCLI_BOT_QMD_URL;
      else process.env.CLOUDCLI_BOT_QMD_URL = previousQmdUrl;
    }

    // 2) Scheduler-disabled guard allows editing dream/quiet hours on an already-enabled Bot,
    // while still blocking enabling agenda checks from off -> on.
    await scheduledJobsSettingsService.updateSettings({ enabled: true });
    updateBotAutomationSettings(bot.botId, Number(user.id), { agendaEnabled: true });
    await scheduledJobsSettingsService.updateSettings({ enabled: false });
    const updatedWhileOff = updateBotAutomationSettings(bot.botId, Number(user.id), {
      dreamEnabled: true,
      dreamWindowStart: '02:00',
      dreamWindowEnd: '04:00',
    });
    assert.equal(updatedWhileOff.dreamEnabled, true);
    assert.equal(updatedWhileOff.dreamWindowStart, '02:00');
    // Turning agenda checks off then trying to turn back on while scheduler is disabled must fail.
    updateBotAutomationSettings(bot.botId, Number(user.id), { agendaEnabled: false });
    assert.throws(
      () => updateBotAutomationSettings(bot.botId, Number(user.id), { agendaEnabled: true }),
      (err: unknown) => err instanceof AppError && err.code === 'SCHEDULER_DISABLED',
    );

    // 3) Running scheduled_job_runs maps to `status: 'running'` instead of `'completed'`.
    const job = scheduledJobsDb.create({
      userId: Number(user.id),
      projectPath,
      provider: 'codex',
      sessionId: null,
      sessionMode: 'new',
      rotateAfterDays: null,
      name: '长跑任务',
      prompt: '检查',
      options: {},
      cronExpression: '0 6 * * *',
      timezone: 'UTC',
      runAt: null,
      nextRunAt: new Date(Date.now() + 3600_000),
      botId: bot.botId,
    });
    scheduledJobsDb.insertRun({
      jobId: job.id,
      sessionId: null,
      trigger: 'schedule',
      status: 'running',
      startedAt: new Date(),
    });
    const activities = listBotActivities(bot.botId, { types: ['scheduled_job'] });
    assert.equal(activities.entries.length, 1);
    assert.equal(activities.entries[0]?.status, 'running');

    // 4) Symlinked `.bot` directory is refused by appendBotActivity.
    const symlinkWs = path.join(tempDir, 'symlink-activity-ws');
    mkdirSync(symlinkWs, { recursive: true });
    symlinkSync(tempDir, path.join(symlinkWs, '.bot'), 'dir');
    const refused = appendBotActivity(symlinkWs, {
      botId: bot.botId,
      type: 'dream',
      status: 'completed',
      trigger: 'manual',
      summary: 'should not write through symlink',
    });
    assert.equal(refused, null);
    assert.equal(existsSync(path.join(tempDir, 'activity.jsonl')), false);
  });
});

test('Astra review P1/P2/P3 hardening: replace dedup, full input hash, 12-note interruption recovery, multi-bot live clock, 35+ scheduled runs, and details sanitization', async () => {
  await withIsolatedDreamEnv(async ({ projectPath, tempDir }) => {
    const personaRule = '回答一律使用中文大白话，禁用空洞黑话。';
    const bot = botsService.createBot({
      projectPath,
      name: 'AstraBot',
      soulPrompt: personaRule,
      defaultProvider: 'codex',
    });
    const user = userDb.getUserByUsername('dream-tester');
    assert.ok(user);

    const memoryManager = createBotMemoryManager();
    try {
      // 1) P1: Replacing record A with existing B or persona content MUST be rejected,
      // while merging A + B into a brand-new consolidated fact with `ignoreDuplicateRecordIds` succeeds.
      const recA = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '用户希望代码评审直接给结论和行号。',
        importance: 5,
      });
      const recB = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '发布前必须核对数据库增量迁移与回滚方案。',
        importance: 5,
      });

      await assert.rejects(
        memoryManager.retain({
          botId: bot.botId,
          tier: 'semantic',
          category: 'preference',
          content: '发布前必须核对数据库增量迁移与回滚方案。',
          importance: 5,
          supersedesRecordId: recA.record.recordId,
          rejectNearDuplicates: true,
          personaText: personaRule,
        }),
        (err: unknown) => err instanceof AppError && err.code === 'BOT_MEMORY_DUPLICATE_FACT',
      );
      await assert.rejects(
        memoryManager.retain({
          botId: bot.botId,
          tier: 'semantic',
          category: 'preference',
          content: personaRule,
          importance: 5,
          supersedesRecordId: recA.record.recordId,
          rejectNearDuplicates: true,
          personaText: personaRule,
        }),
        (err: unknown) => err instanceof AppError && err.code === 'BOT_MEMORY_DUPLICATES_PERSONA',
      );

      // Merging A + B into a combined rule succeeds when both A and B are excluded.
      const merged = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '评审直给结论行号，发布前必查增量迁移与回滚。',
        importance: 5,
        supersedesRecordId: recA.record.recordId,
        ignoreDuplicateRecordIds: [recA.record.recordId, recB.record.recordId],
        rejectNearDuplicates: true,
        personaText: personaRule,
      });
      assert.ok(merged.record.recordId);

      // 2) P1: Dream input hash includes AGENTS.md and workspace docs; concurrent AGENTS.md edit aborts commit.
      let dreamCalls = 0;
      let editAgentsMidRun = false;
      let hashClockMs = new Date(2026, 11, 26, 4, 30, 0).getTime();
      const distinctDreamFacts = [
        '每周五下午导出数据库慢查询日志用于性能复盘。',
        '前端构建产物体积超过阈限时优先检查依赖分包。',
        '外部知识库接口仅限本机回环地址访问。',
      ];
      const hashService = createBotMemoryDreamService({
        memoryManager,
        runRegistry: createBotRunRegistry(),
        now: () => new Date(hashClockMs),
        runAgentPrompt: async ({ provider }) => {
          const content = distinctDreamFacts[dreamCalls] ?? `独立规则 #${dreamCalls}`;
          dreamCalls += 1;
          if (editAgentsMidRun) {
            writeFileSync(path.join(projectPath, 'AGENTS.md'), '# Updated Persona\n新的协作要求\n', 'utf8');
          }
          return {
            provider,
            mode: 'codex-auxiliary-worker',
            text: JSON.stringify({
              skip: false,
              summary: '确认指纹更新',
              coreMemory: {
                upsertFacts: [{
                  category: 'decision',
                  content,
                  importance: 4,
                  replacesRecordIds: [],
                }],
                retireRecordIds: [],
              },
            }),
          };
        },
      });
      const firstRun = await hashService.runDream(bot.botId, { trigger: 'auto' });
      assert.equal(firstRun.status, 'completed');
      // Verify unified dream tags (`dream-consolidated` + `dream`).
      const inspected = await memoryManager.listRecords(bot.botId, { limit: 20 });
      const dreamFact = inspected.records.find((r) => r.content.includes('慢查询日志'));
      assert.ok(dreamFact);
      assert.deepEqual(dreamFact.tags, ['dream-consolidated', 'dream']);

      // Without changes, auto trigger skips via inputHash dirty gate.
      hashClockMs += 60_000;
      assert.equal((await hashService.runDream(bot.botId, { trigger: 'auto' })).reason, 'no_changes');

      // Adding a workspace markdown doc changes inputHash -> auto dream runs again.
      writeFileSync(path.join(projectPath, 'RELEASE_NOTES.md'), '# Release Guide\n', 'utf8');
      hashClockMs += 60_000;
      assert.equal((await hashService.runDream(bot.botId, { trigger: 'auto' })).status, 'completed');

      // Editing AGENTS.md mid-run triggers concurrent workspace change guard.
      writeFileSync(path.join(projectPath, 'SECOND_DOC.md'), '# Second\n', 'utf8');
      hashClockMs += 60_000;
      editAgentsMidRun = true;
      const concurrentResult = await hashService.runDream(bot.botId, { trigger: 'auto' });
      assert.equal(concurrentResult.status, 'skipped');
      assert.equal(concurrentResult.reason, 'workspace_changed_concurrently');

      // 3) P2: 12-note capacity preserved across failure rollback & mid-commit preemption recovery.
      for (let i = 1; i <= 12; i += 1) {
        botWorkspaceStore.writeKnowledgeNote(projectPath, `topic-${String(i).padStart(2, '0')}`, `# Topic ${i}\nBody ${i}\n`);
      }
      assert.equal(botWorkspaceStore.listKnowledgeNotes(projectPath).length, 12);

      // Case A: First ledger retain fails (duplicate fact) -> newly created topic-13 is rolled back.
      const rollbackService = createBotMemoryDreamService({
        memoryManager,
        runRegistry: createBotRunRegistry(),
        now: () => new Date(2026, 11, 26, 4, 40, 0),
        runAgentPrompt: async ({ provider }) => ({
          provider,
          mode: 'codex-auxiliary-worker',
          text: JSON.stringify({
            skip: false,
            summary: '测试回滚超额专题',
            knowledgeNotes: {
              upsert: [{ slug: 'topic-13', content: '# Topic 13\nNew content' }],
              deleteSlugs: ['topic-01'],
            },
            coreMemory: {
              upsertFacts: [{
                category: 'preference',
                content: '发布前必须核对数据库增量迁移与回滚方案。',
                importance: 5,
                replacesRecordIds: [],
              }],
              retireRecordIds: [],
            },
          }),
        }),
      });
      await assert.rejects(rollbackService.runDream(bot.botId, { trigger: 'manual', applyHighRisk: true }), { code: 'BOT_MEMORY_DUPLICATE_FACT' });
      assert.equal(botWorkspaceStore.listKnowledgeNotes(projectPath).length, 12);
      assert.equal(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic-13'), null);
      assert.equal(botWorkspaceStore.readDreamState(projectPath).pendingDeleteSlugs, undefined);

      // Case A2 (Blocker regression): Updating an existing topic (no newly created notes) + planning
      // to delete an old topic, when first retain fails -> MUST NOT enqueue pendingDeleteSlugs!
      const updateExistingRollbackService = createBotMemoryDreamService({
        memoryManager,
        runRegistry: createBotRunRegistry(),
        now: () => new Date(2026, 11, 26, 4, 42, 0),
        runAgentPrompt: async ({ provider }) => ({
          provider,
          mode: 'codex-auxiliary-worker',
          text: JSON.stringify({
            skip: false,
            summary: '合并旧专题到已有专题但账本失败',
            knowledgeNotes: {
              upsert: [{ slug: 'topic-02', content: '# Topic 2\nUpdated body' }],
              deleteSlugs: ['topic-01'],
            },
            coreMemory: {
              upsertFacts: [{
                category: 'preference',
                content: '发布前必须核对数据库增量迁移与回滚方案。',
                importance: 5,
                replacesRecordIds: [],
              }],
              retireRecordIds: [],
            },
          }),
        }),
      });
      await assert.rejects(
        updateExistingRollbackService.runDream(bot.botId, { trigger: 'manual', applyHighRisk: true }),
        { code: 'BOT_MEMORY_DUPLICATE_FACT' },
      );
      assert.equal(botWorkspaceStore.readDreamState(projectPath).pendingDeleteSlugs, undefined);
      assert.ok(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic-01'));

      // Case B: Ledger mutation commits, then preemption happens before deleteKnowledgeSlugs ->
      // pendingDeleteSlugs is persisted and reconciled automatically on next run.
      const preemptRegistry = createBotRunRegistry();
      let preemptService!: ReturnType<typeof createBotMemoryDreamService>;
      const originalInvalidate = memoryManager.invalidate.bind(memoryManager);
      const preemptManager = {
        ...memoryManager,
        invalidate: async (input: Parameters<typeof memoryManager.invalidate>[0]) => {
          preemptService.preempt(bot.botId);
          return originalInvalidate(input);
        },
      };
      preemptService = createBotMemoryDreamService({
        memoryManager: preemptManager,
        runRegistry: preemptRegistry,
        now: () => new Date(2026, 11, 26, 4, 45, 0),
        runAgentPrompt: async ({ provider }) => ({
          provider,
          mode: 'codex-auxiliary-worker',
          text: JSON.stringify({
            skip: false,
            summary: '测试中断后补删旧专题',
            knowledgeNotes: {
              upsert: [{ slug: 'topic-13', content: '# Topic 13\nCommitted content' }],
              deleteSlugs: ['topic-01'],
            },
            coreMemory: {
              upsertFacts: [{
                category: 'decision',
                content: '中断补删测试新规则，参见 topic-13。',
                importance: 4,
                replacesRecordIds: [],
              }],
              retireRecordIds: [recB.record.recordId],
            },
          }),
        }),
      });
      const preemptedRes = await preemptService.runDream(bot.botId, { trigger: 'manual', applyHighRisk: true });
      assert.equal(preemptedRes.status, 'preempted');
      assert.equal(botWorkspaceStore.readDreamState(projectPath).pendingDeleteSlugs?.[0]?.slug, 'topic-01');

      // Reconcile automatically on the next dream run (even if noop) -> back to 12 notes.
      const reconcileService = createBotMemoryDreamService({
        memoryManager,
        runRegistry: createBotRunRegistry(),
        now: () => new Date(2026, 11, 26, 4, 50, 0),
        runAgentPrompt: async ({ provider }) => ({
          provider,
          mode: 'codex-auxiliary-worker',
          text: JSON.stringify({ skip: true, summary: 'noop' }),
        }),
      });
      await reconcileService.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(botWorkspaceStore.listKnowledgeNotes(projectPath).length, 12);
      assert.equal(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic-01'), null);
      assert.ok(botWorkspaceStore.readKnowledgeNote(projectPath, 'topic-13'));
      assert.equal(botWorkspaceStore.readDreamState(projectPath).pendingDeleteSlugs, undefined);

      // 4) P2: Multi-bot polling re-reads live clock & scheduler flag per Bot.
      const secondWs = path.join(tempDir, 'second-bot-ws');
      mkdirSync(secondWs, { recursive: true });
      projectsDb.createProjectPath(secondWs, 'second-bot-ws');
      const bot2 = botsService.createBot({ projectPath: secondWs, name: 'SecondBot', defaultProvider: 'codex' });
      await memoryManager.retain({
        botId: bot2.botId,
        tier: 'semantic',
        category: 'preference',
        content: '第二个 Bot 的长期偏好记录。',
        importance: 5,
      });

      let simulatedNow = new Date(2026, 11, 26, 5, 58, 0);
      const ranBotIds: string[] = [];
      const multiPollService = createBotMemoryDreamService({
        memoryManager,
        runRegistry: createBotRunRegistry(),
        now: () => simulatedNow,
        minIdleMs: 0,
        pollIntervalMs: 0,
        getBotDreamConfig: () => ({
          dreamEnabled: true,
          dreamWindowStart: '04:00',
          dreamWindowEnd: '06:00',
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          dreamModelMode: 'bot_default',
          dreamProvider: null,
          dreamModel: null,
          dreamEffort: null,
        }),
        runAgentPrompt: async ({ provider, userPrompt }) => {
          ranBotIds.push(userPrompt.includes('AstraBot') ? bot.botId : bot2.botId);
          // First Bot takes 5 minutes -> clock advances to 06:03 (outside 04:00-06:00 window).
          simulatedNow = new Date(2026, 11, 26, 6, 3, 0);
          return { provider, mode: 'codex-auxiliary-worker', text: JSON.stringify({ skip: true, summary: 'noop' }) };
        },
      });
      await multiPollService.pollScheduledDreams();
      assert.equal(ranBotIds.length, 1);

      // 5) P2: Activity timeline returns all 35 retained scheduled job runs (no 25-item truncation)
      // and sanitizes malformed non-string elements inside `details` arrays.
      const manyRunsJob = scheduledJobsDb.create({
        userId: Number(user.id),
        projectPath,
        provider: 'codex',
        sessionId: null,
        sessionMode: 'new',
        rotateAfterDays: null,
        name: '高频巡检任务',
        prompt: '巡检',
        options: {},
        cronExpression: '*/15 * * * *',
        timezone: 'UTC',
        runAt: null,
        nextRunAt: new Date(Date.now() + 900_000),
        botId: bot.botId,
      });
      const baseMs = Date.now() - 3600_000;
      for (let i = 0; i < 35; i += 1) {
        const run = scheduledJobsDb.insertRun({
          jobId: manyRunsJob.id,
          sessionId: null,
          trigger: 'schedule',
          status: 'running',
          startedAt: new Date(baseMs + i * 1000),
        });
        scheduledJobsDb.finishRun(run.id, 'succeeded', null, new Date(baseMs + i * 1000 + 500));
      }
      const page1 = listBotActivities(bot.botId, { types: ['scheduled_job'], limit: 25, offset: 0 });
      const page2 = listBotActivities(bot.botId, { types: ['scheduled_job'], limit: 25, offset: 25 });
      assert.equal(page1.total, 35);
      assert.equal(page1.hasMore, true);
      assert.equal(page2.entries.length, 10);
      assert.equal(page2.hasMore, false);

      // Inject malformed non-string detail items + corrupted line into activity.jsonl.
      const actPath = path.join(projectPath, '.bot', 'activity.jsonl');
      writeFileSync(
        actPath,
        [
          '{not valid json',
          JSON.stringify({
            id: 'sanitized-1',
            botId: bot.botId,
            type: 'dream',
            status: 'completed',
            trigger: 'manual',
            atMs: Date.now(),
            summary: '带异常明细的记录',
            details: {
              upsertedFacts: ['合法要点', { bad: true }, 123],
              upsertedNotes: ['topic-13', null],
              cleanedEpisodes: ['2026-12-20', { broken: 1 }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const sanitizedList = listBotActivities(bot.botId, { types: ['dream'], limit: 10, offset: 0 });
      const targetEntry = sanitizedList.entries.find((e) => e.id === 'sanitized-1');
      assert.ok(targetEntry);
      assert.deepEqual(targetEntry.details?.upsertedFacts, ['合法要点']);
      assert.deepEqual(targetEntry.details?.upsertedNotes, ['topic-13']);
      assert.deepEqual(targetEntry.details?.cleanedEpisodes, ['2026-12-20']);
    } finally {
      memoryManager.close();
    }
  });
});

test('dream JSON accepts a trailing explanation and bounds the trimmed summary', () => {
  const bundle = { allowedRecordIds: new Set<string>(), memoryBullets: [], knowledgeNotes: [], episodeFiles: [] };
  const raw = JSON.stringify({ skip: true, summary: '  ' + '甲'.repeat(241) + '  ' });
  assert.equal(parseAndGuardDreamPlan(raw + '\nDone', bundle).summary, '甲'.repeat(239) + '…');
  assert.throws(() => parseAndGuardDreamPlan('{invalid}', bundle), SyntaxError);
});

test('applyDreamProposal enforces concurrency lock, rolls back new notes on first retain failure, and persists pendingDeleteSlugs after partial ledger commit', async () => {
  await withIsolatedDreamEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: 'ProposalGuardBot',
      defaultProvider: 'codex',
    });
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    try {
      const rec = await memoryManager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '提案测试已有规则。',
        importance: 4,
      });
      await memoryManager.syncFromCursor(bot.botId);
      botWorkspaceStore.writeKnowledgeNote(projectPath, 'old-topic', '# Old Topic\nTo delete');

      const registry = createBotRunRegistry();
      const dreamService = createBotMemoryDreamService({
        memoryManager,
        runRegistry: registry,
        now: () => new Date(2026, 11, 27, 4, 0, 0),
        runAgentPrompt: async ({ provider }) => ({
          provider,
          mode: 'codex-auxiliary-worker',
          text: JSON.stringify({
            skip: false,
            summary: '高危提案测试：删除旧专题',
            knowledgeNotes: {
              upsert: [{ slug: 'new-topic', content: '# New Topic\nFresh content' }],
              deleteSlugs: ['old-topic'],
            },
            coreMemory: {
              upsertFacts: [{
                category: 'decision',
                content: '提案测试已有规则。',
                importance: 4,
                replacesRecordIds: [],
              }],
              retireRecordIds: [],
            },
          }),
        }),
      });

      const pending = await dreamService.runDream(bot.botId, { trigger: 'manual' });
      assert.equal(pending.status, 'pending_review');
      const proposalId = pending.proposal!.proposalId;

      // 1. Busy foreground run blocks applyDreamProposal with 409 BOT_BUSY.
      const lease = registry.tryAcquire(bot.botId, { sessionId: 'fg-1', source: 'interactive' });
      assert.ok(lease);
      assert.ok(dreamService.applyDreamProposal);
      await assert.rejects(
        dreamService.applyDreamProposal(bot.botId, proposalId),
        { code: 'BOT_BUSY', statusCode: 409 },
      );
      lease.release();

      // 2. First retain throws BOT_MEMORY_DUPLICATE_FACT -> new-topic is rolled back and pendingDeleteSlugs stays empty.
      await assert.rejects(
        dreamService.applyDreamProposal(bot.botId, proposalId),
        { code: 'BOT_MEMORY_DUPLICATE_FACT' },
      );
      assert.equal(botWorkspaceStore.readKnowledgeNote(projectPath, 'new-topic'), null);
      assert.ok(botWorkspaceStore.readKnowledgeNote(projectPath, 'old-topic'));
      assert.equal(botWorkspaceStore.readDreamState(projectPath).pendingDeleteSlugs, undefined);

      // 3. When ledger commit succeeds but deletion fails (topic modified concurrently), pendingDeleteSlugs is persisted.
      const proposal = botWorkspaceStore.readDreamProposal(projectPath)!;
      proposal.plan.upsertFacts = [{
        category: 'decision',
        content: '提案测试全新不重复规则。',
        importance: 4,
        replacesRecordIds: [rec.record.recordId],
      }];
      botWorkspaceStore.writeDreamProposal(projectPath, proposal);
      const originalRetain = memoryManager.retain.bind(memoryManager);
      const mutateDuringCommitManager = {
        ...memoryManager,
        retain: async (input: Parameters<typeof memoryManager.retain>[0]) => {
          const res = await originalRetain(input);
          // Mutate old-topic mid-commit so deleteKnowledgeSlugs throws after ledger commit.
          botWorkspaceStore.writeKnowledgeNote(projectPath, 'old-topic', '# Old Topic\nEdited concurrently');
          return res;
        },
      };
      const partialService = createBotMemoryDreamService({
        memoryManager: mutateDuringCommitManager,
        runRegistry: createBotRunRegistry(),
        now: () => new Date(2026, 11, 27, 4, 5, 0),
      });
      assert.ok(partialService.applyDreamProposal);
      await assert.rejects(
        partialService.applyDreamProposal(bot.botId, proposalId),
        /Topic changed during dreaming/,
      );
      assert.equal(botWorkspaceStore.readDreamState(projectPath).pendingDeleteSlugs?.[0]?.slug, 'old-topic');
    } finally {
      memoryManager.close();
    }
  });
});
