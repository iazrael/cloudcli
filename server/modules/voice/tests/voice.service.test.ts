import assert from 'node:assert/strict';
import test from 'node:test';

import { ReportHub, safeSummary } from '../sherpa-tts/report-hub.js';
test('no connected receiver, no summary capability and no synth', () => {
  const hub = new ReportHub();
  const run = hub.begin(1, () => true);
  assert.equal(run.canReport, false);
  assert.equal(run.report('不采集'), false);
  run.finish('engine_completed');
});
test('real run closure, one winner, wrong owner/client denied, no replay or cross-run summary', async () => {
  let t = 1;
  const hub = new ReportHub(() => t);
  const a = hub.register(1);
  t++;
  const b = hub.register(1);
  const ctl = new AbortController();
  const old = hub.poll(1, a, false, ctl.signal),
    next = hub.poll(1, b, true, ctl.signal);
  let allowed = true;
  const run = hub.begin(1, () => allowed)!;
  assert.equal(run.report('测试通过。'), true);
  assert.equal(run.report('重复'), false);
  run.finish('engine_completed');
  const id = (await next)!;
  assert.throws(() => hub.claim(2, b, id));
  assert.throws(() => hub.claim(1, a, id));
  const receipt = hub.claim(1, b, id);
  assert.equal(receipt.text, '测试通过。');
  assert.throws(() => hub.claim(1, b, id));
  allowed = false;
  assert.equal(receipt.valid(), false);
  assert.equal(run.report('迟到'), false);
  const run2 = hub.begin(1, () => true)!;
  run2.report('成功。');
  run2.finish('engine_failed');
  const id2 = (await old)!;
  assert.notEqual(id, id2);
  assert.match(hub.claim(1, a, id2).text, /没能完成/);
  hub.leave(1, b);
  assert.ok(receipt.signal.aborted);
  ctl.abort();
});
test('recording/disconnected, revoked, expired, cancelled or replayed runs cannot auto-speak', async () => {
  let now = 1;
  const hub = new ReportHub(() => now),
    client = hub.register(2);
  const ctl = new AbortController();
  const poll = hub.poll(2, client, false, ctl.signal);
  const run = hub.begin(2, () => true)!;
  run.finish('client_abort');
  hub.leave(2, client);
  assert.equal(await poll, null);
  now += 16000;
  assert.throws(() => hub.poll(2, client, false, ctl.signal));
  assert.equal(hub.begin(2, () => true).canReport, false);
});
test('summary validator rejects long text, credentials, links/path/code', () => {
  for (const bad of [
    'a'.repeat(51),
    '检查 https://example.com',
    '看 src/foo.ts',
    '用 `npm` 验证',
    'key=abc',
    'demo\nfoo',
  ])
    assert.equal(safeSummary(bad), false);
  assert.equal(safeSummary('代码已经修复，CI 检查通过。'), true);
});
