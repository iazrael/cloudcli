import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import type { EphemeralAgentPromptRequest } from '@/modules/providers/index.js';
import { wrapWithBotContextEnvelope } from '@/shared/bot-context-envelope.js';
import type { BotRecord } from '@/shared/types.js';

import {
  createBotTitleGenerator,
  generateBotSessionTitle,
  resolveBotTitleTargetEngine,
} from '../bot-title-generator.service.js';

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  const now = new Date().toISOString();
  return {
    botId: 'bot-faye',
    projectPath: '/tmp/faye-ws',
    slug: 'faye',
    name: '阿菲',
    avatar: null,
    soulPrompt: '',
    defaultProvider: 'antigravity',
    defaultModel: 'gemini-3-pro',
    defaultEffort: 'high',
    permissionMode: 'acceptEdits',
    status: 'active',
    workingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('resolveBotTitleTargetEngine reuses custom consolidation engine/model and always forces effort=low', () => {
  const bot = makeBot({
    defaultProvider: 'antigravity',
    defaultModel: 'gemini-3-pro',
    defaultEffort: 'xhigh',
  });

  const emptyOverrides = {
    consolidation: { mode: 'follow_default' as const, provider: null, model: null, effort: null },
    dream: { mode: 'follow_default' as const, provider: null, model: null, effort: null },
    agenda_check: { mode: 'follow_default' as const, provider: null, model: null, effort: null },
    title_generation: { mode: 'follow_default' as const, provider: null, model: null, effort: null },
  };

  const customTarget = resolveBotTitleTargetEngine(bot, {
    mode: 'custom',
    provider: 'claude',
    model: 'claude-haiku-4-5',
    effort: 'high',
    overrides: emptyOverrides,
  });
  assert.deepEqual(customTarget, {
    provider: 'claude',
    model: 'claude-haiku-4-5',
    effort: 'low',
  });

  const defaultTarget = resolveBotTitleTargetEngine(bot, {
    mode: 'bot_default',
    provider: null,
    model: null,
    effort: null,
    overrides: emptyOverrides,
  });
  assert.deepEqual(defaultTarget, {
    provider: 'antigravity',
    model: 'gemini-3-pro',
    effort: 'low',
  });
});

test('generateBotSessionTitle parses JSON title, strips envelopes/quotes, rejects polluted output, and fails open on errors', async () => {
  const capturedRequests: EphemeralAgentPromptRequest[] = [];
  const bot = makeBot();

  const envelopedInput = wrapWithBotContextEnvelope({
    botId: bot.botId,
    botName: bot.name,
    mode: 'interactive',
    contextBody: 'Recent Mid-term Episodes:\n- 每日系统健康与安全巡检',
    userPrompt: '帮我看看「智能审批安全模型」里写的反模式和待验证项分别是什么？',
  });

  const generated = await generateBotSessionTitle(
    { bot, userPrompt: envelopedInput },
    {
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
        capturedRequests.push(req);
        return {
          text: '```json\n{"title": "《智能审批安全模型反模式与待验证》。"}\n```',
          provider: req.provider,
          mode: 'codex-auxiliary-worker',
        };
      },
    },
  );

  assert.equal(generated, '智能审批安全模型反模式与待验证');
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0]?.provider, 'codex');
  assert.equal(capturedRequests[0]?.model, 'gpt-5.4-mini');
  assert.equal(capturedRequests[0]?.effort, 'low');
  assert.doesNotMatch(capturedRequests[0]?.userPrompt ?? '', /每日系统健康与安全巡检/);
  assert.match(capturedRequests[0]?.userPrompt ?? '', /智能审批安全模型/);

  // Polluted title mentioning CloudCLI Bot Context is rejected -> returns null for fallback.
  const polluted = await generateBotSessionTitle(
    { bot, userPrompt: '排查登录问题' },
    {
      getConsolidationSettings: () => ({
        mode: 'bot_default',
        provider: null,
        model: null,
        effort: null,
        overrides: {
          consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
          dream: { mode: 'follow_default', provider: null, model: null, effort: null },
          agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      }),
      runPrompt: async (req) => ({
        text: '{"title": "CloudCLI Bot Context 问候"}',
        provider: req.provider,
        mode: 'antigravity-oneshot',
      }),
    },
  );
  assert.equal(polluted, null);

  // Engine failure fails open -> returns null without throwing.
  const failed = await generateBotSessionTitle(
    { bot, userPrompt: '排查登录问题' },
    {
      getConsolidationSettings: () => ({
        mode: 'bot_default',
        provider: null,
        model: null,
        effort: null,
        overrides: {
          consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
          dream: { mode: 'follow_default', provider: null, model: null, effort: null },
          agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      }),
      runPrompt: async () => {
        throw new Error('ephemeral timeout');
      },
    },
  );
  assert.equal(failed, null);
});

test('createBotTitleGenerator updates unlocked Bot sessions asynchronously, respects name_locked, and preserves fallback on failure', async () => {
  const prevDbPath = process.env.DATABASE_PATH;
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-title-'));
  const workspaceDir = path.join(tempRoot, 'ws');
  await mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();
  projectsDb.createProjectPath(workspaceDir, 'Bot Title WS');

  try {
    const bot = makeBot({ projectPath: workspaceDir });

    // 1. Unlocked session gets updated with generated title.
    sessionsDb.createAppSession('sess-1', 'antigravity', workspaceDir, '帮我看看智能审批安全模型');
    sessionsDb.setSessionBotId('sess-1', bot.botId);

    const applied: Array<{ sessionId: string; title: string }> = [];
    const generator = createBotTitleGenerator({
      getConsolidationSettings: () => ({
        mode: 'bot_default',
        provider: null,
        model: null,
        effort: null,
        overrides: {
          consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
          dream: { mode: 'follow_default', provider: null, model: null, effort: null },
          agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      }),
      runPrompt: async (req) => {
        if (req.userPrompt.includes('失败测试')) {
          throw new Error('provider unavailable');
        }
        return {
          text: '{"title": "智能审批反模式与待验证"}',
          provider: req.provider,
          mode: 'antigravity-oneshot',
        };
      },
      onTitleApplied: (sessionId, title) => applied.push({ sessionId, title }),
    });

    generator.scheduleTitleGeneration({
      sessionId: 'sess-1',
      bot,
      userPrompt: '帮我看看「智能审批安全模型」里写的反模式和待验证项分别是什么？',
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sessionsDb.getSessionById('sess-1')?.custom_name, '智能审批反模式与待验证');
    assert.deepEqual(applied, [{ sessionId: 'sess-1', title: '智能审批反模式与待验证' }]);

    // 2. User-locked session (`name_locked = 1`) must never be overwritten.
    sessionsDb.createAppSession('sess-locked', 'antigravity', workspaceDir, '旧标题');
    sessionsDb.setSessionBotId('sess-locked', bot.botId);
    sessionsDb.updateSessionCustomName('sess-locked', '我手改的标题', { lockName: true });

    generator.scheduleTitleGeneration({
      sessionId: 'sess-locked',
      bot,
      userPrompt: '帮我看看智能审批安全模型',
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sessionsDb.getSessionById('sess-locked')?.custom_name, '我手改的标题');

    // 3. Failure preserves the seeded fallback title.
    sessionsDb.createAppSession('sess-fallback', 'antigravity', workspaceDir, '失败测试首句兜底');
    sessionsDb.setSessionBotId('sess-fallback', bot.botId);

    generator.scheduleTitleGeneration({
      sessionId: 'sess-fallback',
      bot,
      userPrompt: '失败测试首句兜底',
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sessionsDb.getSessionById('sess-fallback')?.custom_name, '失败测试首句兜底');

    generator.shutdown();
  } finally {
    closeConnection();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('invalid structured titles preserve the local fallback', async () => {
  for (const text of ['{"title":""}', '{"title":42}', '{"error":"busy"}', '{"title":']) {
    const title = await generateBotSessionTitle({ bot: makeBot(), userPrompt: '保留首句' }, {
      getConsolidationSettings: () => ({
        mode: 'bot_default',
        provider: null,
        model: null,
        effort: null,
        overrides: {
          consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
          dream: { mode: 'follow_default', provider: null, model: null, effort: null },
          agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      }),
      runPrompt: async ({ provider }) => ({ text, provider, mode: 'codex-auxiliary-worker' }),
    });
    assert.equal(title, null, text);
  }
});
