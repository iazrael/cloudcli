import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

const script = '../../../../scripts/update/pm2.mjs';
const { createServiceControl } = await import(script);

function probe(t: TestContext, results: Array<string | null>) {
  const logs: string[] = [];
  const delays: number[] = [];
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    const commit = results.shift();
    if (commit === 'unhealthy') return new Response('not ready', { status: 503 });
    if (!commit) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return Response.json({ commit });
  });
  const control = createServiceControl({
    supervised: true, childEnvironment: {}, verifyInterval: 2000, verifyTimeout: 20000,
    log: (message: string) => logs.push(message),
    sleep: async (ms: number) => { delays.push(ms); now += ms; },
  });
  return { check: control.findRestartProblem, logs, delays };
}

test('health probes speed up only on a matching build and reset after a mismatch', async t => {
  const { check, delays, logs } = probe(t, [null, null, 'new', 'old', 'new', 'new', 'new']);
  assert.equal(await check('new'), null);
  assert.deepEqual(delays, [2000, 2000, 500, 2000, 500, 500]);
  assert.doesNotMatch(logs.join('\n'), /TypeError|unavailable/);
});

test('timeout includes the connection cause without logging each failed probe', async t => {
  const { check, logs } = probe(t, []);
  assert.match(await check('new'), /not healthy within.*ECONNREFUSED/);
  assert.ok(logs.length < 6);
});

test('a non-JSON error response retains its HTTP status', async t => {
  const { check } = probe(t, ['unhealthy']);
  assert.match(await check('new', undefined, 1000), /HTTP 503/);
});

test('timeout during confirmation reports the number of matches', async t => {
  const { check } = probe(t, [null, 'new', 'new']);
  assert.match(await check('new', undefined, 3000), /2\/3 consecutive/);
});
