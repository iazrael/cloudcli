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
  hub.leave(1, b);
  assert.ok(receipt.signal.aborted);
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
    '密钥是 ghp_fakegeneratedtoken1234',
    '读出 123456789',
    '验证码：123456',
    '检查 https://example.com',
    '看 src/foo.ts',
    '用 `npm` 验证',
    'key=abc',
    'demo\nfoo',
  ])
    assert.equal(safeSummary(bad), false);
  assert.equal(safeSummary('代码已经修复，CI 检查通过。'), true);
});

test('receiver that opens mid-run can get a truthful template, not earlier private text', async () => {
  const hub = new ReportHub();
  const run = hub.begin(4, () => true);
  assert.equal(run.report('不采集'), false);
  const key = hub.register(4),
    ctl = new AbortController();
  const offer = hub.poll(4, key, false, ctl.signal);
  run.finish('engine_completed');
  const id = (await offer)!;
  assert.equal(hub.claim(4, key, id).text, '本轮回复已结束。');
  hub.leave(4, key);
  ctl.abort();
});

test('second turn while first WAV is playing keeps its own authorized text; device re-registration cannot recover old offers', async () => {
  let now = 10;
  const hub = new ReportHub(() => now),
    key = hub.register(1),
    ctl = new AbortController();
  const firstOffer = hub.poll(1, key, true, ctl.signal),
    first = hub.begin(1, () => true);
  first.report('第一轮结束。');
  first.finish('engine_completed');
  const id = (await firstOffer)!;
  hub.claim(1, key, id);
  hub.ack(1, key, id, 'playing');
  const second = hub.begin(1, () => true);
  assert.equal(second.canReport, true);
  assert.equal(second.report('第二轮完成。'), true);
  second.finish('engine_completed');
  now += 8000;
  hub.pulse(1, key, false);
  hub.ack(1, key, id, 'ended');
  const next = (await hub.poll(1, key, false, ctl.signal))!;
  assert.notEqual(next, id);
  assert.equal(hub.claim(1, key, next).text, '第二轮完成。');
  const third = hub.begin(1, () => true);
  third.finish('engine_completed');
  hub.leave(1, key);
  const fresh = hub.register(1);
  const waiting = hub.poll(1, fresh, false, ctl.signal);
  ctl.abort();
  assert.equal(await waiting, null);
});

test('pronunciation for the fixed Kokoro lexicon changes neither lookalike identifiers nor decimal numbers', async () => {
  const { kokoroPronunciation: say } = await import('../sherpa-tts/pronunciation.js');
  assert.equal(say('GitHub，NPM，ci，PR，api。'), ' git hub ， n p m ， c i ， p r ， a p i 。');
  assert.equal(say('v2.41.0 与 1.02.3'), '版本二点四十一点零 与 一点零二点三');
  assert.equal(say('principle apiClient pnpm 2.41'), 'principle apiClient pnpm 2.41');
});

test('TTS catalog offers two multi-speaker Kokoro models and honest single-speaker alternatives',async()=>{
  const {ttsCatalog,voicesFor,downloadSize,matcha}=await import('../sherpa-tts/catalog.js');
  assert.deepEqual(ttsCatalog.map(voicesFor),[[3,24,58,77],[3,24,58,77],[0],[0]]);
  assert.equal(downloadSize(matcha),132916686);
  const {pronunciationFor}=await import('../sherpa-tts/pronunciation.js');
  assert.doesNotMatch(pronunciationFor('GitHub npm CI PR API 2.41.0',true),/[a-z]/i);
  assert.throws(()=>pronunciationFor('arbitrary English',true),/unsupported-text/);
});

test('claimed reports have a finite 45s inference lease without extending unclaimed offers',async()=>{
  let now=1;
  const hub=new ReportHub(()=>now),key=hub.register(1),ctl=new AbortController();
  const submit=async()=>{const offer=hub.poll(1,key,false,ctl.signal);hub.begin(1,()=>true).finish('engine_completed');return (await offer)!;};
  const id=await submit(),receipt=hub.claim(1,key,id);
  for(let i=0;i<4;i++){now+=10000;hub.pulse(1,key,false);assert.ok(receipt.valid());}
  now+=5001;hub.pulse(1,key,false);assert.equal(receipt.valid(),false);assert.ok(receipt.signal.aborted);
  const second=await submit();now+=12001;hub.pulse(1,key,false);assert.throws(()=>hub.claim(1,key,second));
  const third=await submit(),r=hub.claim(1,key,third);hub.leave(1,key);assert.ok(r.signal.aborted);
  ctl.abort();
});

test('passive heartbeat and gesture-free re-registration never steal most-recent interaction', async () => {
  let now = 10_000;
  const hub = new ReportHub(() => now);
  const ctl = new AbortController();

  const a = hub.register(1);
  const b = hub.register(1);
  const pollA1 = hub.poll(1, a, false, ctl.signal);
  const pollB = hub.poll(1, b, false, ctl.signal);

  // A clicks at 12s, B clicks at 12.5s, A heartbeats passively at 14s.
  now = 12_000;
  hub.pulse(1, a, true);
  now = 12_500;
  hub.pulse(1, b, true);
  now = 14_000;
  hub.pulse(1, a, false);

  // A re-registers without a gesture at 15s (e.g. after transient disconnect).
  now = 15_000;
  hub.leave(1, a);
  const a2 = hub.register(1);
  const pollA2 = hub.poll(1, a2, false, ctl.signal);

  const run = hub.begin(1, () => true);
  run.finish('engine_completed');

  const winnerOffer = await Promise.race([
    pollB.then((offer) => ({ tab: 'B', offer })),
    pollA2.then((offer) => ({ tab: 'A2', offer })),
  ]);
  assert.equal(winnerOffer.tab, 'B');
  assert.ok(winnerOffer.offer);
  ctl.abort();
  await Promise.all([pollA1, pollA2, pollB]);
});

test('staggered clicks: A 10s/12s(+throttled 12.2s), B 11s/12.5s, A 14s heartbeat chooses B when false (and would choose A if true)', async () => {
  for (const heartbeatInteracted of [false, true]) {
    let now = 10_000;
    const hub = new ReportHub(() => now);
    const ctl = new AbortController();

    const a = hub.register(1);
    const pollA = hub.poll(1, a, false, ctl.signal);
    now = 11_000;
    const b = hub.register(1);
    const pollB = hub.poll(1, b, false, ctl.signal);

    // A clicks at 12.0s (12.2s rapid click is throttled client-side), B clicks at 12.5s.
    now = 12_000;
    hub.pulse(1, a, true);
    now = 12_500;
    hub.pulse(1, b, true);

    // A's 14.0s heartbeat arrives before 14.1s run settlement.
    now = 14_000;
    hub.pulse(1, a, heartbeatInteracted);
    now = 14_100;
    hub.begin(1, () => true).finish('engine_completed');

    const winner = await Promise.race([
      pollA.then((offer) => ({ tab: 'A', offer })),
      pollB.then((offer) => ({ tab: 'B', offer })),
    ]);
    assert.equal(winner.tab, heartbeatInteracted ? 'A' : 'B');
    assert.ok(winner.offer);
    ctl.abort();
    await Promise.all([pollA, pollB]);
  }
});

test('LocalTts.command covers download, cancel, and switch failure fallback without losing active model', async (t) => {
  const { mkdir, mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { LocalTts } = await import('../sherpa-tts/local-tts.js');
  const { kokoro, matcha } = await import('../sherpa-tts/catalog.js');
  const { cacheName } = await import('../sherpa-asr/model-manifest.js');

  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-local-tts-cmd-'));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  t.after(async () => {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  });

  const installedAssets = new Set<string>();
  let blockInstall: ((signal: AbortSignal) => Promise<void>) | null = null;
  let failInstallFor: string | null = null;
  let failWarmupFor: string | null = null;

  const tts = new LocalTts(root, {
    installedNativeDirectory: () => root,
    hasCaptureWork: () => false,
    verifyModel: async (_dir, spec) => {
      if (!spec || !installedAssets.has(spec.id)) {
        const err = Object.assign(new Error('missing'), { code: 'ENOENT' });
        throw err;
      }
    },
    installModel: async (_root, _fromImport, signal, onProgress, _fetch, spec) => {
      assert.ok(spec);
      if (blockInstall) {
        await blockInstall(signal);
      }
      signal.throwIfAborted();
      if (failInstallFor === spec.id) {
        throw new Error('simulated-download-error');
      }
      onProgress?.(spec.archive!.bytes);
      await mkdir(path.join(root, cacheName(spec)), { recursive: true });
      installedAssets.add(spec.id);
    },
    synthesize: async (_text, _sid, signal, spec) => {
      signal.throwIfAborted();
      if (failWarmupFor === spec.id) {
        throw new Error('simulated-warmup-error');
      }
      return Buffer.alloc(64, 1);
    },
  });

  const waitUntilSettled = async () => {
    for (let i = 0; i < 100; i++) {
      const s = await tts.status();
      if (s.phase !== 'downloading' && s.phase !== 'warming') return s;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail('LocalTts did not settle');
  };

  // 1. Cancel during initial download reverts to missing without switchError.
  blockInstall = (signal) =>
    new Promise<void>((_resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  const startedCancel = await tts.command('download', kokoro.id);
  assert.equal(startedCancel.phase, 'downloading');
  await tts.command('cancel');
  const afterCancel = await waitUntilSettled();
  assert.equal(afterCancel.phase, 'missing');
  assert.equal(afterCancel.switchError, false);
  assert.equal(afterCancel.activeReady, false);

  // 2. Normal download completes and marks active model ready.
  blockInstall = null;
  await tts.command('download', kokoro.id);
  const ready = await waitUntilSettled();
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.modelId, kokoro.id);
  assert.equal(ready.activeReady, true);
  assert.equal(await readFile(path.join(root, '.active-model'), 'utf8'), kokoro.id);

  // 3. Switch failure during download falls back to active ready model and logs warning.
  warnings.length = 0;
  failInstallFor = matcha.id;
  await tts.command('download', matcha.id);
  const afterDownloadFail = await waitUntilSettled();
  assert.equal(afterDownloadFail.phase, 'ready');
  assert.equal(afterDownloadFail.modelId, kokoro.id);
  assert.equal(afterDownloadFail.activeReady, true);
  assert.equal(afterDownloadFail.switchError, true);
  assert.ok(warnings.some((line) => line.includes(matcha.id)));

  // 4. Switch failure during warmup also falls back to active ready model.
  failInstallFor = null;
  failWarmupFor = matcha.id;
  await tts.command('download', matcha.id);
  const afterWarmupFail = await waitUntilSettled();
  assert.equal(afterWarmupFail.phase, 'ready');
  assert.equal(afterWarmupFail.modelId, kokoro.id);
  assert.equal(afterWarmupFail.activeReady, true);
  assert.equal(afterWarmupFail.switchError, true);
});
