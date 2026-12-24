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
