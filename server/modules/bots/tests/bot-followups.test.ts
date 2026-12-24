import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';

import { createBotAuthService } from '../bot-auth.service.js';
import { queueFollowupTurn } from '../bot-followup-planner.service.js';
import { manageFollowups, pollFollowups } from '../bot-followups.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';

test('follow-up tool changes credentials on owner and interactive/background transitions', () => {
  const auth = createBotAuthService();
  const first = auth.issueSessionToken('a', 's', 1);
  assert.equal(auth.issueSessionToken('a', 's', 1).generation, first.generation);
  const second = auth.issueSessionToken('a', 's', 2);
  assert.equal(auth.resolveToken('Bearer ' + first.token), null);
  auth.issueSessionToken('a', 's');
  assert.equal(auth.resolveToken('Bearer ' + second.token), null);
});

test('72 simulated hours without chat: report changes, missing evidence, lease recovery, waiting and suspension', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'followup-'));
  const old = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(root, 'test.db');
  t.after(async () => {
    closeConnection();
    if (old === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = old;
    await rm(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const owner = Number(userDb.createUser('alice', 'unused').id);
  const other = Number(userDb.createUser('bob', 'unused').id);
  projectsDb.createProjectPath(root, 'test');
  getConnection().prepare("INSERT INTO bots(bot_id,project_path,slug,name) VALUES('a',?,'a','A')").run(root);
  const start = Date.parse('2026-12-24T20:00Z');
  const hour = 3600000;
  let now = start - hour;
  const manage = (action: string, args: Record<string, unknown> = {}) =>
    manageFollowups({ bot: 'a', owner }, { action, ...args }, now);
  assert.throws(() => manage('enable'));
  appConfigDb.set('scheduled_jobs_settings', JSON.stringify({ enabled: true, ownerUserId: owner }));
  manage('enable');
  const create = (kind: string, extra: Record<string, unknown> = {}) =>
    manage('create', {
      kind,
      goal: 'Check',
      zone: 'Asia/Singapore',
      due: new Date(start).toISOString(),
      ...extra,
    }).id!;
  assert.throws(() => create('question', { minutes: 1 }));
  const question = create('question');
  const expired = create('question', { minutes: 30, stop: new Date(start + 40 * 60000).toISOString() });
  const short = create('question', { stop: new Date(start + 60000).toISOString() });
  const cancelled = create('question');
  const report = create('report');
  manage('cancel', { id: cancelled, version: 1 });
  assert.throws(() => manageFollowups({ bot: 'a', owner: other }, { action: 'read', id: question }));
  const dir = join(root, 'reports/daily/2026-12');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '2026-12-25.md'), 'job-homes PID 111');
  const registry = createBotRunRegistry();
  const poll = async (offset: number) => {
    now = start + offset * hour;
    await pollFollowups(registry, () => true, now);
  };
  const item = (id: string) =>
    getConnection().prepare('SELECT * FROM bot_followups WHERE id=?').get(id) as {
      state: string;
      version: number;
      due: number | null;
      reason: string;
    };
  const events = (id: string) =>
    getConnection().prepare('SELECT * FROM bot_followup_events WHERE item=? ORDER BY seq').all(id) as {
      message: string;
      delivery: string;
      unread: number;
    }[];
  const lease = registry.tryAcquire('a', { source: 'interactive', sessionId: 's' });
  await poll(0);
  assert.match(item(question).reason, /忙/);
  lease?.release();
  await poll(0);
  assert.equal(item(short).state, 'waiting');
  assert.equal(item(short).due, null);
  assert.equal(events(question)[0].delivery, 'pending');
  assert.throws(() => manage('read', { id: short, version: 1 }));
  manage('read', { id: short, version: item(short).version });
  const race = create('report', { due: new Date(start + hour).toISOString() });
  const checking = poll(1);
  manage('cancel', { id: race, version: item(race).version });
  await checking;
  assert.equal(item(race).state, 'cancelled');
  assert.equal(events(race).length, 1);
  let sends = 0;
  await pollFollowups(
    registry,
    () => true,
    start + 5 * hour,
    async (user) => {
      assert.equal(user, owner);
      sends++;
      return 'failed';
    },
  );
  assert.equal(events(question)[0].delivery, 'failed');
  assert.equal(sends, 1);
  await poll(5.1);
  assert.equal(item(expired).state, 'waiting');
  assert.equal(item(expired).due, null);
  assert.equal(events(question).length, 1);
  assert.equal(events(short)[0].delivery, 'cancelled');
  assert.equal(events(question)[0].delivery, 'local');
  assert.equal(events(report)[0].unread, 0);
  await writeFile(
    join(dir, '2026-12-26.md'),
    '| 111 | job-homes/mcp-job-a/.pm2 |\n| 222 | job-homes/mcp-job-b/.pm2 |',
  );
  getConnection()
    .prepare('UPDATE bot_followups SET lease=? WHERE id=?')
    .run(start + 24.1 * hour, report);
  closeConnection();
  await initializeDatabase();
  await poll(24);
  assert.equal(events(report).length, 1);
  await poll(24.5);
  assert.equal(item(report).due, start + 48 * hour);
  await writeFile(join(dir, '2026-12-27.md'), 'job-homes PID 111\njob-homes PID 222');
  await poll(48);
  await poll(48);
  assert.equal(events(report).filter((e) => e.unread).length, 1);
  assert.equal(events(report).length, 3);
  for (const time of [72, 72.1, 72.4, 73.5]) await poll(time);
  assert.equal(item(report).state, 'paused');
  assert.match(events(report).at(-1)!.message, /失败/);
  assert.equal(events(cancelled).length, 1);
  assert.equal(events(question).length, 2);
  assert.equal(item(question).due, null);
  assert.throws(() => manage('cancel', { id: question, version: 1 }));
  manage('answer', { id: question, version: item(question).version, answer: 'yes' });
  assert.equal(item(question).state, 'done');
  getConnection().prepare('UPDATE users SET is_active=0 WHERE id=?').run(owner);
  getConnection().prepare('UPDATE users SET is_active=1 WHERE id=?').run(owner);
  assert.equal(manage('list').enabled, false);
  assert.equal(item(short).state, 'paused');
});

test('one switch plans mixed work, skips retired goals and follows a non-system project without any manual creation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'auto-follow-'));
  const before = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(root, 'isolated.db');
  t.after(async () => {
    closeConnection();
    if (before === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = before;
    await rm(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const owner = Number(userDb.createUser('planner', 'unused').id);
  projectsDb.createProjectPath(root, 'demo');
  const db = getConnection();
  const work = {
    activeGoals: ['跟进画册打样和确认纸张', '已定、不再跟：旧海报'],
    blockers: [],
    nextWakeupNote: '',
  };
  db.prepare(
    "INSERT INTO bots(bot_id,project_path,slug,name,working_state_json) VALUES('art',?,'art','设计助理',?)",
  ).run(root, JSON.stringify(work));
  appConfigDb.set('scheduled_jobs_settings', JSON.stringify({ enabled: true, ownerUserId: owner }));
  const scope = { bot: 'art', owner };
  let now = Date.parse('2026-12-24T10:00Z');
  const registry = createBotRunRegistry();
  const manage = (action: string, fields: Record<string, unknown> = {}) =>
    manageFollowups(scope, { action, ...fields }, now);
  const list = () =>
    manage('list').items as { id: string; goal: string; state: string; due: number; version: number }[];
  const decision = (goal: string, action = 'review', id = '', evidence = goal) => ({
    id,
    goal,
    action,
    evidence,
    message: '核实画册交付日期？',
    next: new Date(now + 3600000).toISOString(),
    minutes: 60,
  });
  let calls = 0;
  const poll = (actions: unknown[], onRun?: () => void) =>
    pollFollowups(
      registry,
      () => true,
      now,
      async () => 'local',
      async (request) => {
        calls++;
        assert.ok(request.outputSchema);
        onRun?.();
        return { provider: 'claude', mode: 'claude-ephemeral', text: JSON.stringify({ actions }) };
      },
    );
  manage('enable', { zone: 'UTC' });
  await poll([
    decision('画册打样'),
    decision('确认纸张', 'question'),
    decision('旧海报'),
    decision('虚构目标'),
  ]);
  assert.deepEqual(
    list()
      .map((i) => i.goal)
      .sort(),
    ['画册打样', '确认纸张'].sort(),
  );
  const proof = list().find((i) => i.goal === '画册打样')!;
  const paper = list().find((i) => i.goal === '确认纸张')!;
  manage('pause', { id: paper.id, version: paper.version });
  await poll([]);
  assert.equal(calls, 1);
  now += 3600000;
  await poll([decision(proof.goal, 'ask', proof.id)]);
  assert.equal(list().find((i) => i.id === proof.id)?.state, 'waiting');
  now += 3600000;
  await poll([]);
  const latest = db
    .prepare('SELECT message FROM bot_followup_events WHERE item=? ORDER BY seq DESC LIMIT 1')
    .get(proof.id) as { message: string };
  assert.equal(latest.message, '核实画册交付日期？');
  queueFollowupTurn('art', owner, 's', '下周核对印刷报价', now);
  now += 20000;
  await poll([
    decision('印刷报价'),
    decision('确认纸张'),
    decision(proof.goal, 'complete', proof.id, '画册打样'),
  ]);
  assert.equal(list().length, 3);
  assert.equal(list().find((i) => i.id === proof.id)?.state, 'waiting');
  const quote = list().find((i) => i.goal === '印刷报价')!;
  now += 3600000;
  await poll([
    { ...decision(quote.goal, 'review', quote.id), next: new Date(now + 5 * 3600000).toISOString() },
  ]);
  assert.equal(list().find((i) => i.id === quote.id)?.due, now + 5 * 3600000);
  queueFollowupTurn('art', owner, 's', '印刷报价已确认', now);
  now += 20000;
  await poll([decision(quote.goal, 'complete', quote.id, '印刷报价已确认')]);
  assert.equal(list().find((i) => i.id === quote.id)?.state, 'done');
  queueFollowupTurn('art', owner, 's', '复查插图进度', now);
  now += 20000;
  await poll([decision('插图进度')], () => {
    const lock = registry.tryAcquire('art', { source: 'interactive', sessionId: 's' });
    assert.ok(lock);
    lock.release();
    manage('disable');
  });
  assert.equal(list().length, 3);
  manage('enable', { zone: 'UTC' });
  await poll([{ action: 'shell' }]);
  const attempts = calls;
  await poll([]);
  assert.equal(calls, attempts);
  now += 6 * 60000;
  await poll([]);
  assert.equal(calls, attempts + 1);
  db.prepare("UPDATE bots SET working_state_json=? WHERE bot_id='art'").run(
    JSON.stringify({ ...work, activeGoals: ['核实样张颜色'] }),
  );
  await poll([decision('样张颜色')]);
  const colors = list().find((i) => i.goal === '样张颜色')!;
  queueFollowupTurn('art', owner, 's', '请再看看样张颜色', now);
  now += 20000;
  await poll([decision('重新检查印样色彩', 'review', '', '样张颜色')], () => {
    manage('pause', { id: colors.id, version: colors.version });
  });
  assert.equal(list().find((i) => i.id === colors.id)?.state, 'paused');
  assert.equal(list().length, 4);
  await poll([decision('重新检查印样色彩', 'review', '', '样张颜色')]);
  assert.equal(list().length, 4);
});
