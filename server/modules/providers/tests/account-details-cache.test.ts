import assert from 'node:assert/strict';
import test from 'node:test';

import { AccountDetailsCache } from '../services/account-details-cache.js';

test('account cache shares pending lookups, expires after one day and invalidates on logout', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const cache = new AccountDetailsCache();
  let calls = 0;
  const load = async () => ({ plan: 'Plan ' + ++calls });
  const [a, b] = await Promise.all([cache.read('first', load), cache.read('first', load)]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  now += 86_399_999;
  assert.equal((await cache.read('first', load)).plan, 'Plan 1');
  now++;
  assert.equal((await cache.read('first', load)).plan, 'Plan 2');
  cache.invalidateUnless(null);
  assert.equal((await cache.read('first', load)).plan, 'Plan 3');
});

test('an old response cannot replace the new account and failures do not poison its cache', async () => {
  const cache = new AccountDetailsCache();
  const old = cache.read('first', async () => ({plan: 'Old'}));
  await assert.rejects(cache.read('next', async () => { throw new Error('offline'); }));
  assert.deepEqual(await old, {});
  assert.deepEqual(await cache.read('next', async () => ({})), {});
  const next = await cache.read('next', async () => ({plan: 'New'}));
  assert.equal(next.plan, 'New');
  assert.deepEqual(await cache.read('next', async () => ({})), next);
  assert.deepEqual(await cache.read(null, async () => ({})), {});
});
