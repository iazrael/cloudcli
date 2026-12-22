import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { ZCodeIdleSessions } from '../list/zcode/zcode-idle-sessions.js';
import { protocolClient } from '../list/zcode/zcode-protocol.client.js';

const directory = path.resolve('workspace');

test('idle release respects recent siblings, nested work and the full idle period', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const calls: unknown[] = [];
  const released: string[] = [];
  let busy = true;
  const pool = new ZCodeIdleSessions((id) => busy && id === 'child', (id) => released.push(id));
  t.after(() => pool.forget());
  t.mock.method(protocolClient, 'sendRequest', async (method: string, params: unknown) => {
    calls.push([method, params]);
    return { released: ['old', 'new', 'child'] };
  });
  pool.track('old', directory);
  t.mock.timers.tick(29 * 60_000);
  await pool.sweep();
  assert.equal(calls.length, 0);
  pool.track('new', directory);
  t.mock.timers.tick(60_000);
  await pool.sweep();
  assert.equal(calls.length, 0);
  pool.track('child', path.join(directory, 'child'));
  t.mock.timers.tick(30 * 60_000);
  await pool.sweep();
  assert.equal(calls.length, 0);
  busy = false;
  pool.track('other', directory + '-other');
  t.mock.timers.tick(30 * 60_000 - 1);
  await pool.sweep();
  assert.equal(calls.length, 0);
  pool.touch('other');
  t.mock.timers.tick(1);
  await pool.sweep();
  assert.deepEqual(calls, [['session/releaseUnderDirectory', { directory }]]);
  assert.deepEqual(released, ['old', 'new', 'child']);
});

test('busy reply retains the session and activation waits for the retry', async (t) => {
  const released: string[] = [];
  const pool = new ZCodeIdleSessions(() => false, (id) => released.push(id));
  t.after(() => pool.forget());
  let calls = 0;
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  t.mock.method(protocolClient, 'sendRequest', async () => {
    if (++calls === 1) return { busy: ['id'], released: [] };
    await wait;
    return { released: ['id'] };
  });
  pool.track('id', directory, 'app');
  await pool.beginOpen();
  await pool.archive('app');
  assert.equal(calls, 0);
  pool.endOpen();
  await pool.sweep();
  assert.deepEqual(released, []);
  const release = pool.sweep();
  let opened = false;
  const open = pool.beginOpen().then(() => { opened = true; });
  await Promise.resolve();
  assert.equal(opened, false);
  finish();
  await Promise.all([release, open]);
  pool.endOpen();
  assert.equal(opened, true);
  assert.deepEqual(released, ['id']);
});

test('one failed directory does not block its peers and retries on the next sweep', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const released: string[] = [];
  const pool = new ZCodeIdleSessions(() => false, (id) => released.push(id));
  t.after(() => pool.forget());
  const warnings = t.mock.method(console, 'warn', () => undefined);
  let retry = false;
  t.mock.method(protocolClient, 'sendRequest', async (_: string, params: { directory: string }, timeout: number) => {
    assert.equal(timeout, 0);
    if (params.directory !== directory) return { released: ['peer'] };
    if (!retry) throw new Error('unavailable');
    return { released: ['failed'] };
  });
  pool.track('failed', directory);
  pool.track('peer', directory + '-peer');
  t.mock.timers.tick(30 * 60_000);
  await pool.sweep();
  assert.deepEqual(released, ['peer']);
  assert.equal(warnings.mock.callCount(), 1);
  retry = true;
  await pool.sweep();
  assert.deepEqual(released, ['peer', 'failed']);
});
