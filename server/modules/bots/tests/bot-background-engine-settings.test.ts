import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { scheduledJobsSettingsService } from '@/modules/scheduled-jobs/index.js';
import type { BotConsolidationSettingsView, BotResolvedBackgroundEngine } from '@/shared/types.js';

import { listBotActivities } from '../bot-activity.store.js';
import {
  getBotAutomationSettings,
  manageBotAgendaFromMcp,
  pollAgendaChecks,
  updateBotAutomationSettings,
} from '../bot-agenda.service.js';
import {
  getBotConsolidationSettingsView,
  resetBotConsolidationSettings,
  resolveBotBackgroundEngine,
  updateBotConsolidationSettings,
} from '../bot-consolidation-settings.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import { botsService } from '../bots.service.js';

async function withTempDb<T>(fn: (ctx: { tempRoot: string; workspaceDir: string; userId: number }) => Promise<T>): Promise<T> {
  const prevDbPath = process.env.DATABASE_PATH;
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-bg-engine-'));
  const workspaceDir = path.join(tempRoot, 'ws');
  await mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();
  projectsDb.createProjectPath(workspaceDir, 'BG Engine WS');
  const createdUser = userDb.createUser('bg-owner', 'hash');

  try {
    return await fn({ tempRoot, workspaceDir, userId: Number(createdUser.id) });
  } finally {
    closeConnection();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

test('global background engine settings persist overrides, remain backward compatible with legacy JSON, and validate inputs', async () => {
  await withTempDb(async () => {
    // 1. Legacy JSON without `overrides` loads cleanly with all 4 task overrides defaulting to `follow_default`.
    appConfigDb.set(
      'bot_consolidation_settings',
      JSON.stringify({
        mode: 'custom',
        provider: 'antigravity',
        model: 'gemini-helium',
        effort: 'medium',
      }),
    );
    const legacyView = getBotConsolidationSettingsView();
    assert.equal(legacyView.mode, 'custom');
    assert.equal(legacyView.provider, 'antigravity');
    assert.equal(legacyView.model, 'gemini-helium');
    assert.equal(legacyView.effort, 'medium');
    assert.equal(legacyView.overrides.consolidation.mode, 'follow_default');
    assert.equal(legacyView.overrides.dream.mode, 'follow_default');
    assert.equal(legacyView.overrides.agenda_check.mode, 'follow_default');
    assert.equal(legacyView.overrides.title_generation.mode, 'follow_default');

    // 2. Updating with per-task overrides persists and returns full overrides map.
    const updated = updateBotConsolidationSettings({
      mode: 'custom',
      provider: 'antigravity',
      model: 'gemini-helium',
      effort: 'low',
      overrides: {
        dream: { mode: 'custom', provider: 'claude', model: 'claude-sonnet-4-6', effort: 'high' },
        agenda_check: { mode: 'bot_default' },
      },
    });
    assert.equal(updated.overrides.dream.mode, 'custom');
    assert.equal(updated.overrides.dream.provider, 'claude');
    assert.equal(updated.overrides.dream.model, 'claude-sonnet-4-6');
    assert.equal(updated.overrides.dream.effort, 'high');
    assert.equal(updated.overrides.agenda_check.mode, 'bot_default');
    assert.equal(updated.overrides.consolidation.mode, 'follow_default');
    assert.equal(updated.overrides.title_generation.mode, 'follow_default');

    // 3. Invalid custom override without provider is rejected.
    assert.throws(
      () =>
        updateBotConsolidationSettings({
          mode: 'bot_default',
          overrides: {
            title_generation: { mode: 'custom', provider: null },
          },
        }),
      /valid provider/i,
    );

    // 4. Reset clears both top-level default and per-task overrides.
    const reset = resetBotConsolidationSettings();
    assert.equal(reset.mode, 'bot_default');
    assert.equal(reset.overrides.dream.mode, 'follow_default');
    assert.equal(reset.overrides.agenda_check.mode, 'follow_default');
    assert.equal(appConfigDb.get('bot_consolidation_settings'), null);
  });
});

test('retired background providers never fall back to Bot defaults', async () => {
  await withTempDb(async () => {
    const retired = { mode: 'custom', provider: 'cursor' };
    for (const settings of [retired, { mode: 'bot_default', overrides: { dream: retired } }]) {
      appConfigDb.set('bot_consolidation_settings', JSON.stringify(settings));
      assert.throws(() => getBotConsolidationSettingsView(), { code: 'PROVIDER_RETIRED' });
      resetBotConsolidationSettings();
      assert.equal(getBotConsolidationSettingsView().mode, 'bot_default');
    }
  });
});

test('resolveBotBackgroundEngine enforces precedence and effort capping rules', () => {
  const bot = {
    defaultProvider: 'claude' as const,
    defaultModel: 'claude-opus-4-6',
    defaultEffort: 'xhigh',
  };

  const globalSettings: BotConsolidationSettingsView = {
    mode: 'custom',
    provider: 'antigravity',
    model: 'gemini-helium',
    effort: 'medium',
    overrides: {
      consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
      dream: { mode: 'custom', provider: 'codex', model: 'gpt-5.4-mini', effort: 'high' },
      agenda_check: { mode: 'bot_default', provider: null, model: null, effort: null },
      title_generation: { mode: 'custom', provider: 'antigravity', model: 'gemini-flash', effort: 'medium' },
    },
  };

  // Per-Bot custom beats global override & global default.
  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'agenda_check',
      perBot: { mode: 'custom', provider: 'codex', model: 'gpt-5.4-mini', effort: 'low' },
      globalSettings,
    }),
    { provider: 'codex', model: 'gpt-5.4-mini', effort: 'low', source: 'bot_custom' },
  );

  // Per-Bot bot_default beats global override and caps dream effort to medium.
  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'dream',
      perBot: { mode: 'bot_default', provider: null, model: null, effort: null },
      globalSettings,
    }),
    { provider: 'claude', model: 'claude-opus-4-6', effort: 'medium', source: 'bot_default' },
  );

  // Per-Bot follow_consolidation / follow_global falls through to global per-task override.
  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'dream',
      perBot: { mode: 'follow_consolidation', provider: null, model: null, effort: null },
      globalSettings,
    }),
    { provider: 'codex', model: 'gpt-5.4-mini', effort: 'high', source: 'global_override' },
  );

  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'agenda_check',
      perBot: { mode: 'follow_global', provider: null, model: null, effort: null },
      globalSettings,
    }),
    { provider: 'claude', model: 'claude-opus-4-6', effort: 'xhigh', source: 'bot_default' },
  );

  // Consolidation inherits global default when its override is follow_default.
  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'consolidation',
      globalSettings,
    }),
    { provider: 'antigravity', model: 'gemini-helium', effort: 'medium', source: 'global_default' },
  );

  // Title generation respects explicit effort on its own override, but stays `low` when inheriting global default.
  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'title_generation',
      globalSettings,
    }),
    { provider: 'antigravity', model: 'gemini-flash', effort: 'medium', source: 'global_override' },
  );
  assert.deepEqual(
    resolveBotBackgroundEngine({
      bot,
      taskKind: 'title_generation',
      globalSettings: {
        ...globalSettings,
        overrides: {
          ...globalSettings.overrides,
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      },
    }),
    { provider: 'antigravity', model: 'gemini-helium', effort: 'low', source: 'global_default' },
  );
});

test('per-Bot agenda check model settings persist, rotate check session on provider switch, and sync model/effort on same provider', async () => {
  await withTempDb(async ({ workspaceDir, userId }) => {
    await scheduledJobsSettingsService.updateSettings({ enabled: true, ownerUserId: userId });
    const bot = botsService.createBot({
      name: 'Agenda Engine Bot',
      projectPath: workspaceDir,
      defaultProvider: 'claude',
      defaultModel: 'claude-opus-4-6',
      defaultEffort: 'high',
    });

    // Global default background engine is Antigravity · gemini-helium.
    updateBotConsolidationSettings({
      mode: 'custom',
      provider: 'antigravity',
      model: 'gemini-helium',
      effort: 'low',
    });

    // Default agendaModelMode is `follow_global`, so resolvedAgendaEngine uses Antigravity.
    const initial = getBotAutomationSettings(bot.botId, { userId });
    assert.equal(initial.agendaModelMode, 'follow_global');
    assert.deepEqual(initial.resolvedAgendaEngine, {
      provider: 'antigravity',
      model: 'gemini-helium',
      effort: 'low',
      source: 'global_default',
    });

    // Reject custom agenda mode without provider.
    assert.throws(
      () =>
        updateBotAutomationSettings(bot.botId, userId, {
          agendaModelMode: 'custom',
          agendaProvider: null,
        }),
      /引擎/,
    );

    // Enable agenda checks with follow_global (Antigravity).
    updateBotAutomationSettings(bot.botId, userId, {
      agendaEnabled: true,
      agendaModelMode: 'follow_global',
    });

    const now = Date.now();
    manageBotAgendaFromMcp({ botId: bot.botId, sessionId: 'seed-sess' }, {
      action: 'upsert',
      title: '核对测试部署状态',
      status: 'active',
      nextCheckAt: new Date(now + 60_000).toISOString(),
    });

    const createdSessions: Array<{ sessionId: string; target?: BotResolvedBackgroundEngine }> = [];
    const rotatedSessions: Array<{ prev: string; next: string }> = [];
    let sessionSeq = 0;

    const runPoll = async (ts: number) => {
      await pollAgendaChecks({
        registry: createBotRunRegistry(),
        isBotAllowed: () => true,
        now: ts,
        createCheckSession: (botIdArg, _prevId, targetEngine) => {
          sessionSeq += 1;
          const sessionId = `check-sess-${sessionSeq}`;
          const provider = targetEngine?.provider ?? 'claude';
          sessionsDb.createAppSession(sessionId, provider, workspaceDir, `check-${sessionSeq}`);
          sessionsDb.setSessionBotId(sessionId, botIdArg);
          sessionsDb.setSessionModel(sessionId, targetEngine?.model ?? null);
          sessionsDb.setSessionEffort(sessionId, targetEngine?.effort ?? null);
          createdSessions.push({ sessionId, target: targetEngine });
          return { sessionId, provider };
        },
        onCheckSessionRotated: (prev, next) => rotatedSessions.push({ prev, next }),
        runTurn: async () => ({ started: true, error: null, terminalStatus: 'completed' }),
      });
    };

    // 1. First poll creates an Antigravity check session.
    await runPoll(now + 120_000);
    assert.equal(createdSessions.length, 1);
    assert.equal(createdSessions[0]?.target?.provider, 'antigravity');
    assert.equal(createdSessions[0]?.target?.model, 'gemini-helium');

    // Make the item due again.
    getConnection()
      .prepare('UPDATE bot_agenda_items SET next_check_at = ?, lease_until = 0 WHERE bot_id = ?')
      .run(now + 130_000, bot.botId);

    // 2. Same provider (`antigravity`) but different model/effort -> reuses session and updates model/effort in DB.
    updateBotAutomationSettings(bot.botId, userId, {
      agendaModelMode: 'custom',
      agendaProvider: 'antigravity',
      agendaModel: 'gemini-neon',
      agendaEffort: 'medium',
    });
    await runPoll(now + 140_000);
    assert.equal(createdSessions.length, 1);
    assert.equal(rotatedSessions.length, 0);
    const updatedRow = sessionsDb.getSessionById('check-sess-1');
    assert.equal(updatedRow?.model, 'gemini-neon');
    assert.equal(updatedRow?.effort, 'medium');

    // Make the item due again.
    getConnection()
      .prepare('UPDATE bot_agenda_items SET next_check_at = ?, lease_until = 0 WHERE bot_id = ?')
      .run(now + 150_000, bot.botId);

    // 3. Switching provider (`antigravity` -> `codex`) rotates the check session immediately and records actual provider/model in activity.jsonl.
    updateBotAutomationSettings(bot.botId, userId, {
      agendaModelMode: 'custom',
      agendaProvider: 'codex',
      agendaModel: 'gpt-5.4-mini',
      agendaEffort: 'low',
    });
    await runPoll(now + 160_000);
    assert.equal(createdSessions.length, 2);
    assert.deepEqual(rotatedSessions, [{ prev: 'check-sess-1', next: 'check-sess-2' }]);
    assert.equal(Boolean(sessionsDb.getSessionById('check-sess-1')?.isArchived), true);
    assert.equal(sessionsDb.getSessionById('check-sess-2')?.provider, 'codex');
    assert.equal(sessionsDb.getSessionById('check-sess-2')?.model, 'gpt-5.4-mini');

    const activity = listBotActivities(bot.botId, { types: ['agenda_check'], limit: 5 });
    assert.equal(activity.entries[0]?.provider, 'codex');
    assert.equal(activity.entries[0]?.model, 'gpt-5.4-mini');
  });
});
