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
  manageBotAgendaFromMcp,
  pollAgendaChecks,
  updateBotAgendaSettings,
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

test('workbench lane reconciliation preserves same-name owners, asymmetric moves, overflow and event order', async () => {
  await withAgendaEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath, name: 'Lane control',
      workingState: {
        activeGoals: ['same', 'to-wait', 'remove'],
        blockers: ['same', 'to-active'],
        nextWakeupNote: '',
      },
    });
    const db = getConnection();
    type Row = { id: string; title: string; status: string; next_check_at: number | null; lease_until: number; version: number; detail: string };
    const rows = () => db.prepare('SELECT id,title,status,next_check_at,lease_until,version,detail FROM bot_agenda_items WHERE bot_id=? ORDER BY id').all(bot.botId) as Row[];
    const find = (title: string, status: string) => rows().find(row => row.title === title && row.status === status)!;
    const originalActive = find('same', 'active');
    const originalWaiting = find('same', 'waiting_user');
    const toWait = find('to-wait', 'active');
    const toActive = find('to-active', 'waiting_user');
    const removed = find('remove', 'active');
    const update = db.prepare('UPDATE bot_agenda_items SET updated_at=?, next_check_at=?, lease_until=? WHERE id=?');
    update.run(500, null, 0, originalWaiting.id);
    update.run(400, null, 0, originalActive.id);
    update.run(300, 999, 111, toWait.id);
    update.run(200, 888, 222, toActive.id);
    update.run(100, null, 0, removed.id);
    // A legacy item was outside the previous capped summary. It must not be
    // closed when a non-empty visible lane is patched.
    db.prepare("INSERT INTO bot_agenda_items(id,bot_id,title,status,created_at,updated_at) VALUES('overflow',?,'invisible','active',1,1)")
      .run(bot.botId);
    const lastSeq = () => (db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM bot_agenda_events').get() as { seq: number }).seq;
    const before = lastSeq();
    const state = {
      activeGoals: ['to-active', 'same', 'new goal', 'NEW GOAL'],
      blockers: ['to-wait', 'same', 'new blocker', 'NEW BLOCKER'],
      nextWakeupNote: '',
    };
    // Exact UTF-8 summary boundary: the agenda truncates only its assigned
    // detail, not the stored workbench note.
    state.nextWakeupNote = 'n'.repeat(2048 - Buffer.byteLength(JSON.stringify(state), 'utf8'));
    const changed = botsService.patchWorkingState(bot.botId, state);
    assert.deepEqual(changed.workingState, state);
    assert.equal(Buffer.byteLength(JSON.stringify(changed.workingState)), 2048);
    assert.equal(find('same', 'active').id, originalActive.id);
    assert.equal(find('same', 'waiting_user').id, originalWaiting.id);
    assert.deepEqual(find('to-wait', 'waiting_user'), { ...toWait, status: 'waiting_user', next_check_at: null, lease_until: 0, version: 2 });
    assert.deepEqual(find('to-active', 'active'), { ...toActive, status: 'active', next_check_at: 888, lease_until: 222, version: 2 });
    assert.equal(find('remove', 'completed').id, removed.id);
    assert.equal(find('invisible', 'active').id, 'overflow');
    assert.equal(find('new goal', 'active').detail, 'n'.repeat(600));
    assert.equal(find('new blocker', 'waiting_user').detail, '');
    const events = db.prepare(
      'SELECT e.kind,i.title,e.summary FROM bot_agenda_events e JOIN bot_agenda_items i ON i.id=e.item_id WHERE e.seq>? ORDER BY e.seq',
    ).all(before);
    assert.deepEqual(events, [
      { kind: 'waiting_user', title: 'to-wait', summary: '转为待拍板/阻塞事项' },
      { kind: 'updated', title: 'to-active', summary: '从阻塞项转为进行中目标' },
      { kind: 'completed', title: 'remove', summary: '目标已完成或移出工作台' },
      { kind: 'waiting_user', title: 'new blocker', summary: '登记待拍板/阻塞事项' },
      { kind: 'created', title: 'new goal', summary: ('加入工作台议程：' + 'n'.repeat(600)).slice(0, 600) },
    ]);
    const priorRows = rows();
    const after = lastSeq();
    botsService.patchWorkingState(bot.botId, state);
    assert.deepEqual(rows(), priorRows);
    assert.equal(lastSeq(), after);
    botsService.patchWorkingState(bot.botId, { activeGoals: [] });
    assert.equal(find('invisible', 'completed').id, 'overflow');
  });
});
