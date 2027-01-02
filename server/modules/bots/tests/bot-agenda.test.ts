import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

import {
  formatBotAgendaPromptSection,
  getBotAgendaBoard,
  getBotAutomationSettings,
  manageBotAgendaFromMcp,
  pollAgendaChecks,
  updateBotAgendaSettings,
  updateBotAutomationSettings,
  withAgendaUnreadCounts,
} from '../bot-agenda.service.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import { getBotMemoryFilePath, getBotStateFilePath } from '../bot-workspace.store.js';
import { botsService } from '../bots.service.js';

async function withAgendaEnv(
  fn: (ctx: {
    tempDir: string;
    projectPath: string;
    userId: number;
  }) => Promise<void> | void,
) {
  const previousDbPath = process.env.DATABASE_PATH;
  const tempDir = mkdtempSync(path.join(tmpdir(), 'cloudcli-bot-agenda-'));
  const projectPath = path.join(tempDir, 'workspace');
  mkdirSync(projectPath, { recursive: true });
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');

  try {
    await initializeDatabase();
    projectsDb.createProjectPath(projectPath, 'Agenda Workspace');
    const userId = Number(userDb.createUser('agenda-owner', 'unused-hash').id);
    appConfigDb.set('scheduled_jobs_settings', JSON.stringify({ enabled: true, ownerUserId: userId }));
    await fn({ tempDir, projectPath, userId });
  } finally {
    closeConnection();
    if (previousDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDbPath;
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test('single-source workbench agenda syncs .bot/STATE.md, retains decision memory on drop, and injects prompt context', async () => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const bot = botsService.createBot({
      projectPath,
      slug: 'afei',
      name: '阿菲',
      workingState: {
        activeGoals: ['跟进 job-homes PM2 泄漏'],
        blockers: ['待确认 192.168.1.23 是否为自有设备'],
        nextWakeupNote: '明日 05:00 核对日报',
      },
    });
    sessionsDb.createAppSession('sess-1', 'zcode', projectPath, 'Chat');
    sessionsDb.setSessionBotId('sess-1', bot.botId);

    const initialBoard = getBotAgendaBoard(bot.botId, { userId });
    assert.equal(initialBoard.waitingItems.length, 1);
    assert.equal(initialBoard.activeItems.length, 1);
    assert.equal(initialBoard.activeItems[0]?.detail, '明日 05:00 核对日报');

    const now = Date.parse('2026-12-24T12:00:00Z');
    const checkDueIso = '2026-12-25T05:10:00+08:00';
    const upserted = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-1' },
      {
        action: 'upsert',
        title: '补量 ~/Library/Caches 目录磁盘占用',
        status: 'active',
        detail: '首次尚未取样',
        checkCriteria: '使用 du -sh 读取占用并找出前三大目录',
        nextCheckAt: checkDueIso,
        checkIntervalMinutes: 120,
      },
      { memoryManager: memory, now },
    );
    assert.equal(upserted.status, 'upserted');

    // `.bot/STATE.md` and `bot.workingState` mirror the agenda immediately.
    const stateMd = readFileSync(getBotStateFilePath(projectPath), 'utf8');
    assert.match(stateMd, /补量 ~\/Library\/Caches 目录磁盘占用/);
    assert.match(stateMd, /待确认 192\.168\.1\.23 是否为自有设备/);

    const promptSection = formatBotAgendaPromptSection(bot.botId);
    assert.ok(promptSection);
    assert.match(promptSection, /Waiting for User Decision/);
    assert.match(promptSection, /补量 ~\/Library\/Caches 目录磁盘占用/);

    // Dropping the device question closes it on the agenda, removes it from STATE.md,
    // and writes a durable decision memory to MEMORY.md.
    const waitingId = initialBoard.waitingItems[0]!.id;
    const dropped = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-1' },
      {
        action: 'resolve',
        id: waitingId.slice(0, 8),
        outcome: 'dropped',
        resolutionNote: '老大确认是自己的设备，不再跟进',
        decisionFact: '192.168.1.23 是老大自有设备，后续巡检不再作为陌生设备提醒。',
      },
      { memoryManager: memory, now: now + 5_000 },
    );
    assert.equal(dropped.status, 'resolved');
    assert.equal(dropped.outcome, 'dropped');
    assert.ok(dropped.decisionMemoryId);

    const afterDropBoard = getBotAgendaBoard(bot.botId, { userId, now: now + 5_000 });
    assert.equal(afterDropBoard.waitingItems.length, 0);
    assert.equal(afterDropBoard.resolvedItems[0]?.status, 'dropped');

    const updatedStateMd = readFileSync(getBotStateFilePath(projectPath), 'utf8');
    assert.doesNotMatch(updatedStateMd, /192\.168\.1\.23/);

    const memoryMd = readFileSync(getBotMemoryFilePath(projectPath), 'utf8');
    assert.match(memoryMd, /192\.168\.1\.23 是老大自有设备/);

    memory.close();
  });
});

test('autonomous agenda checks coalesce due items into a controlled detached turn, yield when busy, retry failures, and respect quiet hours', async () => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const registry = createBotRunRegistry();
    const bot = botsService.createBot({
      projectPath,
      slug: 'patrol',
      name: '巡检助手',
    });

    sessionsDb.createAppSession('sess-main', 'zcode', projectPath, 'Main');
    sessionsDb.setSessionBotId('sess-main', bot.botId);

    const baseNow = Date.parse('2026-12-25T02:00:00Z'); // 10:00 Asia/Shanghai (daytime)
    updateBotAgendaSettings(bot.botId, userId, { enabled: true, timezone: 'Asia/Shanghai' }, baseNow);

    const created = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-main' },
      {
        action: 'upsert',
        title: '复查 Caches 占用',
        status: 'active',
        detail: '待实测',
        nextCheckAt: new Date(baseNow + 60_000).toISOString(),
        checkIntervalMinutes: 60,
      },
      { memoryManager: memory, now: baseNow },
    );
    const itemId = (created as { item: { id: string } | null }).item!.id;

    let checkSessionCounter = 0;
    const createCheckSession = (botId: string) => {
      checkSessionCounter += 1;
      const sid = `sess-check-${checkSessionCounter}`;
      sessionsDb.createAppSession(sid, 'zcode', projectPath, 'Check');
      sessionsDb.setSessionBotId(sid, botId);
      return { sessionId: sid, provider: 'zcode' as const };
    };

    // 1. Busy yield: foreground turn holds the Bot lock -> zero check turn launched, item annotated as busy.
    const foregroundLease = registry.tryAcquire(bot.botId, { sessionId: 'sess-main', source: 'interactive' });
    assert.ok(foregroundLease);
    let launchedTurns = 0;
    await pollAgendaChecks({
      registry,
      isBotAllowed: () => true,
      createCheckSession,
      now: baseNow + 120_000,
      runTurn: async () => {
        launchedTurns += 1;
        return { started: true, error: null, terminalStatus: 'completed' };
      },
    });
    assert.equal(launchedTurns, 0);
    assert.match(getBotAgendaBoard(bot.botId).activeItems[0]?.lastError ?? '', /Bot 忙/);
    foregroundLease.release();

    // 2. Normal check turn where Bot inspects with tools and turns the item into waiting_user with notify=true.
    const notices: Array<{ uid: number; text?: string }> = [];
    await pollAgendaChecks({
      registry,
      isBotAllowed: () => true,
      createCheckSession,
      now: baseNow + 180_000,
      deliverNotice: async (uid, text) => {
        notices.push({ uid, text });
        return 'accepted';
      },
      runTurn: async (turnInput) => {
        launchedTurns += 1;
        assert.match(turnInput.content, /只读取证/);
        assert.match(turnInput.content, new RegExp(itemId));
        await manageBotAgendaFromMcp(
          { botId: bot.botId, sessionId: turnInput.sessionId },
          {
            action: 'upsert',
            id: itemId,
            status: 'waiting_user',
            detail: '实测 ~/Library/Caches 达 38 GB（Homebrew 占 19 GB），是否清理？',
            notify: true,
          },
          { memoryManager: memory, now: baseNow + 180_000 },
        );
        return { started: true, error: null, terminalStatus: 'completed' };
      },
    });

    assert.equal(launchedTurns, 1);
    assert.equal(notices.length, 1);
    assert.match(notices[0]?.text ?? '', /38 GB/);

    // Unread badge appears on Bot summary until the workbench board is opened with markRead=true.
    const [withUnread] = withAgendaUnreadCounts([{ botId: bot.botId }]);
    assert.equal((withUnread as { agendaUnread?: number }).agendaUnread, 1);
    const readBoard = getBotAgendaBoard(bot.botId, { userId, markRead: true });
    assert.equal(readBoard.waitingItems.length, 1);
    const [afterRead] = withAgendaUnreadCounts([{ botId: bot.botId }]);
    assert.equal((afterRead as { agendaUnread?: number }).agendaUnread, undefined);

    // 3. Failure retry backoff (5 -> 15 -> 60 -> circuit break) + quiet-hours deferral (23:00 Asia/Shanghai).
    const nightNow = Date.parse('2026-12-25T15:00:00Z'); // 23:00 Asia/Shanghai
    const failingCreated = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-main' },
      {
        action: 'upsert',
        title: '夜间复查日志状态',
        status: 'active',
        nextCheckAt: new Date(nightNow + 60_000).toISOString(),
      },
      { memoryManager: memory, now: nightNow },
    );
    const failId = (failingCreated as { item: { id: string } | null }).item!.id;

    let clock = nightNow + 120_000;
    for (const expectedDelayMin of [5, 15, 60, null]) {
      await pollAgendaChecks({
        registry,
        isBotAllowed: () => true,
        createCheckSession,
        now: clock,
        deliverNotice: async (uid, text) => {
          notices.push({ uid, text });
          return 'accepted';
        },
        runTurn: async () => expectedDelayMin === 5
          ? { started: true, error: null, terminalStatus: 'unknown' }
          : { started: false, error: '引擎连接中断' },
      });
      const item = getBotAgendaBoard(bot.botId).activeItems.find((entry) => entry.id === failId)!;
      if (expectedDelayMin !== null) {
        assert.equal(item.events[0]?.kind, 'error');
        assert.equal(item.nextCheckAt, clock + expectedDelayMin * 60_000);
        clock = item.nextCheckAt!;
      } else {
        assert.equal(item.nextCheckAt, null);
        assert.match(item.lastError, /连续复查失败/);
      }
    }

    // Circuit-break notice generated at night is held until 08:00 local time.
    assert.equal(notices.length, 1);
    const morningNow = Date.parse('2026-12-26T00:30:00Z'); // 08:30 Asia/Shanghai
    await pollAgendaChecks({
      registry,
      isBotAllowed: () => true,
      createCheckSession,
      now: morningNow,
      deliverNotice: async (uid, text) => {
        notices.push({ uid, text });
        return 'accepted';
      },
      runTurn: async () => ({ started: true, error: null }),
    });
    assert.equal(notices.length, 2);

    // 4. Master circuit-breaker disabled -> zero turns executed even when due.
    updateBotAgendaSettings(bot.botId, userId, { enabled: false }, morningNow);
    await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-main' },
      {
        action: 'upsert',
        id: failId,
        status: 'active',
        nextCheckAt: new Date(morningNow + 60_000).toISOString(),
      },
      { memoryManager: memory, now: morningNow },
    );
    let disabledLaunches = 0;
    await pollAgendaChecks({
      registry,
      isBotAllowed: () => true,
      createCheckSession,
      now: morningNow + 120_000,
      runTurn: async () => {
        disabledLaunches += 1;
        return { started: true, error: null };
      },
    });
    assert.equal(disabledLaunches, 0);

    memory.close();
  });
});

test('database migration upgrades legacy bot_followups and working_state_json, avoids resurrecting cancelled items, and stays idempotent on restart', async () => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const bot = botsService.createBot({
      projectPath,
      slug: 'legacy-bot',
      name: '存量迁移测试',
    });
    const db = getConnection();

    // Simulate legacy pre-upgrade state: retired goal + stale cancelled goal in working_state_json + legacy followup tables.
    db.prepare('DELETE FROM bot_agenda_items WHERE bot_id = ?').run(bot.botId);
    db.prepare('DELETE FROM bot_agenda_settings WHERE bot_id = ?').run(bot.botId);
    db.prepare("DELETE FROM app_config WHERE key = 'bot_agenda_migrated_v1'").run();
    db.prepare('UPDATE bots SET working_state_json = ? WHERE bot_id = ?').run(
      JSON.stringify({
        activeGoals: [
          '跟进系统防火墙',
          '待老大确认：`192.168.1.23` 是不是他的设备',
          '已定、不再跟：oMLX 常驻不关',
        ],
        blockers: ['待确认设备 IP'],
        nextWakeupNote: '核对早报',
      }),
      bot.botId,
    );

    db.exec(`
      CREATE TABLE bot_followup_settings (bot TEXT NOT NULL, owner INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(bot, owner));
      CREATE TABLE bot_followup_plans (bot TEXT NOT NULL, owner INTEGER NOT NULL, zone TEXT NOT NULL DEFAULT '', last_run INTEGER, PRIMARY KEY(bot, owner));
      CREATE TABLE bot_followups (
        id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner INTEGER NOT NULL, source TEXT,
        goal TEXT NOT NULL, kind TEXT NOT NULL, zone TEXT NOT NULL, due INTEGER,
        stop INTEGER, minutes INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT DEFAULT ''
      );
    `);
    db.prepare('INSERT INTO bot_followup_settings(bot, owner, enabled) VALUES (?, ?, 1)').run(bot.botId, userId);
    db.prepare('INSERT INTO bot_followup_plans(bot, owner, zone, last_run) VALUES (?, ?, ?, 1700000000000)').run(
      bot.botId,
      userId,
      'Asia/Shanghai',
    );
    db.prepare(
      `INSERT INTO bot_followups(id, bot, owner, source, goal, kind, zone, due, stop, minutes, state)
       VALUES ('legacy-active-1', ?, ?, NULL, '补量 Caches', 'review', 'Asia/Shanghai', 1800000000000, NULL, 120, 'active')`,
    ).run(bot.botId, userId);
    db.prepare(
      `INSERT INTO bot_followups(id, bot, owner, source, goal, kind, zone, due, stop, minutes, state)
       VALUES ('legacy-cancelled-1', ?, ?, NULL, '192.168.1.23 是不是你的设备?', 'question', 'Asia/Shanghai', NULL, NULL, 120, 'cancelled')`,
    ).run(bot.botId, userId);

    await initializeDatabase();

    const board = getBotAgendaBoard(bot.botId, { userId });
    assert.equal(board.settings.enabled, true);
    assert.equal(board.settings.timezone, 'Asia/Shanghai');
    assert.equal(board.waitingItems.some((item) => item.title === '待确认设备 IP'), true);
    assert.equal(board.activeItems.some((item) => item.title === '补量 Caches' && item.nextCheckAt === 1800000000000), true);
    assert.equal(board.activeItems.some((item) => item.title === '跟进系统防火墙'), true);
    assert.equal(board.activeItems.some((item) => item.title.includes('已定、不再跟')), false);
    assert.equal(board.activeItems.some((item) => item.title.includes('192.168.1.23')), false);
    assert.equal(board.resolvedItems.some((item) => item.id === 'legacy-cancelled-1' && item.status === 'dropped'), true);

    // Cross-status move via patchWorkingState preserves item ID & event history; cross-day board view resets dailyRuns.
    const waitingBefore = board.waitingItems.find((item) => item.title === '待确认设备 IP')!;
    botsService.patchWorkingState(bot.botId, {
      blockers: [],
      activeGoals: ['待确认设备 IP', '补量 Caches', '跟进系统防火墙'],
    });
    const afterMove = getBotAgendaBoard(bot.botId, {
      userId,
      now: Date.parse('2026-12-28T02:00:00Z'),
    });
    const promoted = afterMove.activeItems.find((item) => item.title === '待确认设备 IP');
    assert.equal(promoted?.id, waitingBefore.id);
    assert.equal(afterMove.settings.dailyRuns, 0);

    // Subsequent restart does NOT re-seed closed items even if working_state_json had stale text.
    await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-restart' },
      { action: 'resolve', id: promoted!.id, outcome: 'completed', resolutionNote: '已核实' },
    );
    await initializeDatabase();
    const afterRestart = getBotAgendaBoard(bot.botId, { userId });
    assert.equal(afterRestart.activeItems.some((item) => item.title === '待确认设备 IP'), false);
  });
});

test('editing the workbench never resolves goals omitted from its summary', async () => {
  await withAgendaEnv(async ({ projectPath }) => {
    const { botId } = botsService.createBot({ projectPath, slug: 'overflow', name: 'Overflow' });
    const now = Date.now();
    for (let i = 1; i <= 13; i++) {
      await manageBotAgendaFromMcp(
        { botId, sessionId: 'sess-overflow' },
        { action: 'upsert', title: `goal-${i}`, nextCheckAt: new Date(now + i * 60_000).toISOString() },
        { now: now + i },
      );
    }
    const edited = botsService.patchWorkingState(botId, { nextWakeupNote: '只改备注' });
    assert.equal(edited.workingState.activeGoals.length, 12);
    assert.equal(getBotAgendaBoard(botId).activeItems.length, 13);
    botsService.patchWorkingState(botId, { activeGoals: edited.workingState.activeGoals.slice(1) });
    botsService.patchWorkingState(botId, { nextWakeupNote: '再次修改' });
    const board = getBotAgendaBoard(botId);
    assert.deepEqual(board.resolvedItems.map((item) => item.title), ['goal-1']);
    assert.equal(board.activeItems.find((item) => item.title === 'goal-13')?.nextCheckAt, now + 13 * 60_000);
  });
});

test('two-stage sentinel dispatch launches a main Bot action session with default permissions, consolidates completion notices, and enforces per-item/daily caps', async () => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const registry = createBotRunRegistry();
    const bot = botsService.createBot({
      projectPath,
      slug: 'proactive',
      name: '主动助手',
      defaultProvider: 'zcode',
      permissionMode: 'acceptEdits',
    });

    sessionsDb.createAppSession('sess-chat', 'zcode', projectPath, 'Chat');
    sessionsDb.setSessionBotId('sess-chat', bot.botId);

    const now = Date.parse('2026-12-25T02:00:00Z'); // 10:00 Asia/Shanghai
    const defaults = getBotAutomationSettings(bot.botId, { userId, now });
    assert.equal(defaults.actionEnabled, true);
    assert.equal(defaults.maxDailyActions, 6);
    assert.equal(defaults.notifyEnabled, true);
    assert.equal(defaults.notifyIm, true);
    assert.equal(defaults.waitingRemindIntervalHours, 8);
    assert.equal(defaults.waitingMaxReminders, 2);

    updateBotAgendaSettings(bot.botId, userId, { enabled: true, timezone: 'Asia/Shanghai' }, now);

    const created = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-chat' },
      {
        action: 'upsert',
        title: '修复 CI 构建失败',
        status: 'active',
        detail: '等待构建完成后检查日志',
        nextCheckAt: new Date(now + 60_000).toISOString(),
        checkIntervalMinutes: 60,
      },
      { memoryManager: memory, now },
    );
    const itemId = (created as { item: { id: string } | null }).item!.id;

    let checkSeq = 0;
    let actionSeq = 0;
    const actionSessionsCreated: string[] = [];
    const webNotices: Array<{ uid: number; text?: string }> = [];
    const imNotices: Array<{ botId: string; userId: number; text: string; dedupeKey: string }> = [];

    // Sentinel checks item -> calls `dispatch` -> after check lock releases, main action session runs & resolves completed.
    await pollAgendaChecks({
      registry,
      isBotAllowed: () => true,
      now: now + 60_000,
      createCheckSession: (botId) => {
        checkSeq += 1;
        const sid = `sess-check-${checkSeq}`;
        sessionsDb.createAppSession(sid, 'zcode', projectPath, 'Check');
        sessionsDb.setSessionBotId(sid, botId);
        return { sessionId: sid, provider: 'zcode' };
      },
      createActionSession: (botId, item) => {
        actionSeq += 1;
        const sid = `sess-action-${actionSeq}`;
        sessionsDb.createAppSession(sid, 'zcode', projectPath, `[自动推进] ${item.title}`);
        sessionsDb.setSessionBotId(sid, botId);
        sessionsDb.setSessionPermissionMode(sid, bot.permissionMode);
        actionSessionsCreated.push(sid);
        return { sessionId: sid, provider: 'zcode' };
      },
      runTurn: async (turnInput) => {
        assert.match(turnInput.content, /action: "dispatch"/);
        const queued = await manageBotAgendaFromMcp(
          { botId: bot.botId, sessionId: turnInput.sessionId },
          {
            action: 'dispatch',
            id: itemId,
            reason: '检测到测试报错，需要主会话按默认权限修复',
            suggestedPlan: '1. 定位失败用例 2. 修复并验证',
          },
          { memoryManager: memory, now: now + 60_000 },
        );
        assert.equal((queued as { status: string }).status, 'queued');
        return { started: true, error: null, terminalStatus: 'completed' };
      },
      runActionTurn: async (turnInput) => {
        assert.equal(turnInput.sessionId, 'sess-action-1');
        assert.match(turnInput.content, /系统自动推进任务/);
        assert.match(turnInput.content, /定位失败用例/);
        // Main action session (and any non-check session) must be forbidden from calling `dispatch`.
        await assert.rejects(
          () =>
            manageBotAgendaFromMcp(
              { botId: bot.botId, sessionId: turnInput.sessionId },
              { action: 'dispatch', id: itemId, reason: 'loop' },
              { memoryManager: memory, now: now + 60_000 },
            ),
          /dispatch 仅允许在自主复查回合内调用/,
        );
        await assert.rejects(
          () =>
            manageBotAgendaFromMcp(
              { botId: bot.botId, sessionId: 'sess-chat' },
              { action: 'dispatch', id: itemId, reason: 'im-or-interactive-escalation' },
              { memoryManager: memory, now: now + 60_000 },
            ),
          /dispatch 仅允许在自主复查回合内调用/,
        );
        await manageBotAgendaFromMcp(
          { botId: bot.botId, sessionId: turnInput.sessionId },
          {
            action: 'resolve',
            id: itemId,
            outcome: 'completed',
            resolutionNote: '已修复构建失败并验证通过',
          },
          { memoryManager: memory, now: now + 60_000 },
        );
        return { started: true, error: null, terminalStatus: 'completed' };
      },
      deliverNotice: async (uid, text) => {
        webNotices.push({ uid, text });
        return 'accepted';
      },
      deliverImNotice: async (input) => {
        imNotices.push(input);
        return { attempted: 1, sent: 1 };
      },
    });

    assert.deepEqual(actionSessionsCreated, ['sess-action-1']);
    assert.equal(registry.isBotRunning(bot.botId), false);
    const boardAfterAction = getBotAgendaBoard(bot.botId, { userId, now: now + 80_000 });
    assert.equal(boardAfterAction.activeItems.length, 0);
    assert.equal(boardAfterAction.resolvedItems[0]?.status, 'completed');
    assert.equal(boardAfterAction.resolvedItems[0]?.actionCount, 1);
    assert.equal(boardAfterAction.settings.dailyActionRuns, 1);
    // Completion from action session notifies both Web and IM automatically.
    assert.equal(webNotices.length, 1);
    assert.match(webNotices[0]?.text ?? '', /已修复构建失败并验证通过/);
    assert.equal(imNotices.length, 1);
    assert.match(imNotices[0]?.text ?? '', /主动助手/);

    // Per-item action cap (default 3) escalates to waiting_user with notice instead of looping forever.
    const cappedCreated = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-chat' },
      {
        action: 'upsert',
        title: '反复失败的任务',
        status: 'active',
        nextCheckAt: new Date(now + 120_000).toISOString(),
      },
      { memoryManager: memory, now: now + 80_000 },
    );
    const cappedId = (cappedCreated as { item: { id: string } | null }).item!.id;
    getConnection().prepare('UPDATE bot_agenda_items SET action_count = 3 WHERE id = ?').run(cappedId);
    const capResp = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-check-1' },
      { action: 'dispatch', id: cappedId, reason: '再次重试' },
      { memoryManager: memory, now: now + 120_000 },
    );
    assert.equal((capResp as { status: string }).status, 'action_limit_reached');
    const cappedBoard = getBotAgendaBoard(bot.botId, { userId, now: now + 120_000 });
    assert.equal(cappedBoard.waitingItems.find((entry) => entry.id === cappedId)?.status, 'waiting_user');

    memory.close();
  });
});

test('waiting_user defaults to notify=true, re-checks after 8h and re-reminds up to maxReminders before switching to silent checks, and respects notifyEnabled=false', async () => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const registry = createBotRunRegistry();
    const bot = botsService.createBot({
      projectPath,
      slug: 'reminder-bot',
      name: '提醒助手',
    });

    sessionsDb.createAppSession('sess-patrol', 'zcode', projectPath, 'Patrol');
    sessionsDb.setSessionBotId('sess-patrol', bot.botId);

    const t0 = Date.parse('2026-12-25T01:00:00Z'); // 09:00 Asia/Shanghai
    updateBotAutomationSettings(bot.botId, userId, {
      agendaEnabled: true,
      timezone: 'Asia/Shanghai',
      quietStart: '22:00',
      quietEnd: '08:00',
      notifyEnabled: true,
      notifyIm: true,
      waitingRemindIntervalHours: 8,
      waitingMaxReminders: 2,
    }, t0);

    // Ordinary patrol creates waiting_user WITHOUT passing `notify` -> defaults to notify=true and schedules 8h follow-up check.
    const created = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-patrol' },
      {
        action: 'upsert',
        title: '修复 index.db slot_key 升级报错',
        status: 'waiting_user',
        detail: '已定位根因，请拍板方案 A 或 B',
      },
      { memoryManager: memory, now: t0 },
    );
    const waitItem = (created as { item: { id: string; nextCheckAt: number | null } | null }).item!;
    assert.equal(waitItem.nextCheckAt, t0 + 8 * 3_600_000);

    const webNotices: string[] = [];
    const imNotices: string[] = [];
    let checkTurns = 0;
    const poll = (nowMs: number, onCheck?: (sessionId: string) => Promise<void>) =>
      pollAgendaChecks({
        registry,
        isBotAllowed: () => true,
        now: nowMs,
        createCheckSession: (botId) => {
          const sid = 'sess-wait-check';
          if (!sessionsDb.getSessionById(sid)) {
            sessionsDb.createAppSession(sid, 'zcode', projectPath, 'Check');
            sessionsDb.setSessionBotId(sid, botId);
          }
          return { sessionId: sid, provider: 'zcode' };
        },
        runTurn: async (turnInput) => {
          checkTurns += 1;
          await onCheck?.(turnInput.sessionId);
          return { started: true, error: null, terminalStatus: 'completed' };
        },
        deliverNotice: async (_uid, text) => {
          webNotices.push(text ?? '');
          return 'accepted';
        },
        deliverImNotice: async (input) => {
          imNotices.push(input.text);
          return { attempted: 1, sent: 1 };
        },
      });

    // T0 + 30s (09:00:30): real scheduler tick delivers initial waiting_user notice (reminder 1/2)
    // and aligns `next_check_at` forward to `t0 + 30s + 8h` so the 2nd reminder never drifts to 16h.
    const tDeliver1 = t0 + 30_000;
    await poll(tDeliver1);
    assert.equal(checkTurns, 0);
    assert.equal(webNotices.length, 1);
    assert.equal(imNotices.length, 1);
    const afterFirst = getBotAgendaBoard(bot.botId, { now: tDeliver1 }).waitingItems[0]!;
    assert.equal(afterFirst.remindCount, 1);
    assert.equal(afterFirst.nextCheckAt, tDeliver1 + 8 * 3_600_000);

    // T0 + 30s + 8h (17:00:30): sentinel checks first; issue still unresolved -> sends 2nd (final) reminder (2/2).
    const t8 = tDeliver1 + 8 * 3_600_000;
    await poll(t8);
    assert.equal(checkTurns, 1);
    assert.equal(webNotices.length, 2);
    assert.equal(imNotices.length, 2);
    assert.match(webNotices[1] ?? '', /再次提醒/);
    const afterSecond = getBotAgendaBoard(bot.botId, { now: t8 }).waitingItems[0]!;
    assert.equal(afterSecond.remindCount, 2);
    assert.equal(afterSecond.nextCheckAt, t8 + 8 * 3_600_000);

    // T0 + 24h (09:00 next day): already reminded 2/2 -> silent check only, zero new notifications!
    const t24 = t0 + 24 * 3_600_000;
    await poll(t24);
    assert.equal(checkTurns, 2);
    assert.equal(webNotices.length, 2);
    assert.equal(imNotices.length, 2);
    const afterSilent = getBotAgendaBoard(bot.botId, { now: t24 }).waitingItems[0]!;
    assert.equal(afterSilent.remindCount, 2);
    assert.match(afterSilent.events[0]?.summary ?? '', /继续静默复查/);

    // Turning off notifyEnabled keeps waiting_user checks strictly silent (no waiting_reminder loops or unread growth).
    updateBotAutomationSettings(bot.botId, userId, { notifyEnabled: false }, t24 + 1_000);
    const mutedCreated = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-patrol' },
      {
        action: 'upsert',
        title: '静音模式下的待拍板项',
        status: 'waiting_user',
        detail: '需要人工关注但不弹提醒',
      },
      { memoryManager: memory, now: t24 + 2_000 },
    );
    const mutedId = (mutedCreated as { item: { id: string } | null }).item!.id;
    await poll(t24 + 3_000);
    assert.equal(webNotices.length, 2);
    const t32 = t24 + 8 * 3_600_000 + 5_000;
    await poll(t32, async (sid) => {
      await manageBotAgendaFromMcp(
        { botId: bot.botId, sessionId: sid },
        {
          action: 'resolve',
          id: waitItem.id,
          outcome: 'completed',
          resolutionNote: '实测已升级修复，自动结项',
        },
        { memoryManager: memory, now: t32 },
      );
    });
    assert.equal(checkTurns, 3);
    assert.equal(getBotAgendaBoard(bot.botId, { now: t32 }).waitingItems.map((entry) => entry.id).includes(waitItem.id), false);
    assert.equal(getBotAgendaBoard(bot.botId, { now: t32 }).resolvedItems[0]?.status, 'completed');
    const mutedItemAfter = getBotAgendaBoard(bot.botId, { now: t32 }).waitingItems.find((entry) => entry.id === mutedId)!;
    assert.equal(mutedItemAfter.events[0]?.kind, 'checked');
    assert.equal(webNotices.length, 2);
    assert.equal(imNotices.length, 2);

    memory.close();
  });
});

test('disabling actionEnabled unblocks queued items and action failures apply 5/15/60m backoff before escalating to waiting_user', async () => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const memory = createBotMemoryManager({ externalProviders: [] });
    const registry = createBotRunRegistry();
    const bot = botsService.createBot({
      projectPath,
      slug: 'backoff-bot',
      name: '退避助手',
      defaultProvider: 'zcode',
      permissionMode: 'acceptEdits',
    });

    sessionsDb.createAppSession('sess-main', 'zcode', projectPath, 'Main');
    sessionsDb.setSessionBotId('sess-main', bot.botId);
    sessionsDb.createAppSession('sess-check-fixed', 'zcode', projectPath, 'Check');
    sessionsDb.setSessionBotId('sess-check-fixed', bot.botId);

    const now = Date.parse('2026-12-25T02:00:00Z');
    updateBotAgendaSettings(bot.botId, userId, { enabled: true, timezone: 'Asia/Shanghai' }, now);
    getConnection()
      .prepare('UPDATE bot_agenda_settings SET check_session_id = ? WHERE bot_id = ?')
      .run('sess-check-fixed', bot.botId);

    const created = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-main' },
      {
        action: 'upsert',
        title: '自动推进退避测试',
        status: 'active',
        nextCheckAt: new Date(now + 60_000).toISOString(),
      },
      { memoryManager: memory, now },
    );
    const itemId = (created as { item: { id: string } | null }).item!.id;

    // 1. Queue dispatch from sentinel, then disable actionEnabled -> pending_action_json must clear so item is not wedged.
    const queued = await manageBotAgendaFromMcp(
      { botId: bot.botId, sessionId: 'sess-check-fixed' },
      { action: 'dispatch', id: itemId, reason: '准备推进' },
      { memoryManager: memory, now: now + 60_000 },
    );
    assert.equal((queued as { status: string }).status, 'queued');
    updateBotAutomationSettings(bot.botId, userId, { actionEnabled: false }, now + 61_000);
    const pendingAfterDisable = getConnection()
      .prepare('SELECT pending_action_json FROM bot_agenda_items WHERE id = ?')
      .get(itemId) as { pending_action_json: string | null };
    assert.equal(pendingAfterDisable.pending_action_json, null);

    // 2. Re-enable actionEnabled and simulate 4 consecutive action turn failures:
    // backoff must progress 5m -> 15m -> 60m -> escalate to waiting_user (failure_count must NOT reset on re-dispatch).
    updateBotAutomationSettings(bot.botId, userId, { actionEnabled: true, maxDailyActions: 10 }, now + 62_000);
    getConnection().prepare('UPDATE bot_agenda_items SET max_actions = 10 WHERE id = ?').run(itemId);

    let clock = now + 120_000;
    let actionSeq = 0;
    for (const expectedBackoffMin of [5, 15, 60, null]) {
      await pollAgendaChecks({
        registry,
        isBotAllowed: () => true,
        now: clock,
        createCheckSession: () => ({ sessionId: 'sess-check-fixed', provider: 'zcode' }),
        createActionSession: (bId) => {
          actionSeq += 1;
          const sid = `sess-act-fail-${actionSeq}`;
          sessionsDb.createAppSession(sid, 'zcode', projectPath, 'Act');
          sessionsDb.setSessionBotId(sid, bId);
          return { sessionId: sid, provider: 'zcode' };
        },
        runTurn: async (turnInput) => {
          await manageBotAgendaFromMcp(
            { botId: bot.botId, sessionId: turnInput.sessionId },
            { action: 'dispatch', id: itemId, reason: `attempt-${actionSeq + 1}` },
            { memoryManager: memory, now: clock },
          );
          return { started: true, error: null, terminalStatus: 'completed' };
        },
        runActionTurn: async () => ({ started: false, error: '执行失败' }),
        deliverNotice: async () => 'accepted',
      });

      const board = getBotAgendaBoard(bot.botId, { now: clock });
      const item = [...board.activeItems, ...board.waitingItems].find((entry) => entry.id === itemId)!;
      if (expectedBackoffMin !== null) {
        assert.equal(item.status, 'active');
        assert.equal(item.nextCheckAt, clock + expectedBackoffMin * 60_000);
        clock = item.nextCheckAt!;
      } else {
        assert.equal(item.status, 'waiting_user');
        assert.match(item.lastError, /自动推进连续失败/);
      }
    }

    memory.close();
  });
});

test('session creation errors identify the Bot, release its lock and delay the next attempt', async (t) => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const { botId } = botsService.createBot({ projectPath, name: 'Retry' });
    const now = Date.now();
    updateBotAgendaSettings(botId, userId, { enabled: true, timezone: 'UTC' }, now);
    await manageBotAgendaFromMcp(
      { botId, sessionId: 'sess-retry' },
      { action: 'upsert', title: 'Retry', nextCheckAt: new Date(now + 60_000).toISOString() },
      { now },
    );
    const registry = createBotRunRegistry();
    const log = t.mock.method(console, 'error', (..._args: unknown[]) => undefined);
    const failure = new Error('session unavailable');
    const createCheckSession = t.mock.fn(() => { throw failure; });
    const options = {
      registry, createCheckSession, isBotAllowed: () => true,
      runTurn: async () => ({ started: true, error: null }),
    };
    await pollAgendaChecks({ ...options, now: now + 60_000 });
    assert.ok(log.mock.calls.some(({ arguments: args }) => args.includes(botId) && args.includes(failure)));
    assert.equal(registry.isBotRunning(botId), false);
    await pollAgendaChecks({ ...options, now: now + 61_000 });
    assert.equal(createCheckSession.mock.callCount(), 1);
    await pollAgendaChecks({ ...options, now: now + 360_000 });
    assert.equal(createCheckSession.mock.callCount(), 2);
  });
});

test('check rotation attempts token revocation even if archiving fails and reports both failures', async (t) => {
  await withAgendaEnv(async ({ projectPath, userId }) => {
    const { botId } = botsService.createBot({ projectPath, name: 'Rotate' });
    const now = Date.now() + 8 * 86_400_000;
    updateBotAgendaSettings(botId, userId, { enabled: true, timezone: 'UTC' }, now);
    sessionsDb.createAppSession('old-check', 'zcode', projectPath, 'Old');
    sessionsDb.setSessionBotId('old-check', botId);
    getConnection().prepare('UPDATE bot_agenda_settings SET check_session_id = ? WHERE bot_id = ?')
      .run('old-check', botId);
    await manageBotAgendaFromMcp(
      { botId, sessionId: 'old-check' },
      { action: 'upsert', title: 'Rotate', nextCheckAt: new Date(now + 60_000).toISOString() },
      { now },
    );
    const log = t.mock.method(console, 'error', (..._args: unknown[]) => undefined);
    t.mock.method(sessionsDb, 'updateSessionIsArchived', () => { throw new Error('archive failed'); });
    const revoke = t.mock.fn((_oldId: string, _newId: string) => { throw new Error('revoke failed'); });
    const launched: string[] = [];
    await pollAgendaChecks({
      registry: createBotRunRegistry(), isBotAllowed: () => true,
      createCheckSession: () => ({ sessionId: 'new-check', provider: 'zcode' }),
      onCheckSessionRotated: revoke,
      now: now + 60_000,
      runTurn: async ({ sessionId }) => {
        launched.push(sessionId);
        return { started: true, error: null, terminalStatus: 'completed' };
      },
    });
    assert.deepEqual(revoke.mock.calls[0]?.arguments, ['old-check', 'new-check']);
    assert.equal(log.mock.callCount(), 2);
    assert.deepEqual(launched, ['new-check']);
  });
});

test('removing a visible unabridged title closes its agenda item', async () => {
  await withAgendaEnv(async ({ projectPath }) => {
    const title = 'a'.repeat(180);
    const { botId } = botsService.createBot({
      projectPath, name: 'Long title',
      workingState: { activeGoals: [title, 'keep'], blockers: [], nextWakeupNote: '' },
    });
    botsService.patchWorkingState(botId, { activeGoals: ['keep'] });
    const board = getBotAgendaBoard(botId);
    assert.deepEqual(board.activeItems.map((item) => item.title), ['keep']);
    assert.equal(board.resolvedItems[0]?.title, title);
  });
});
