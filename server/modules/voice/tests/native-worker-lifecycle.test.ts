import assert from 'node:assert/strict';
import type { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { LocalAsrService } from '../sherpa-asr/local-asr.service.js';
import { cacheName, defaultModel } from '../sherpa-asr/model-manifest.js';
import { WorkerHost } from '../sherpa-asr/worker-host.js';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
type Cmd = { operation: string; id: number; turnId: string };
class Child extends EventEmitter {
  connected = true;
  killed = false;
  sent: { cmd: Cmd; callback: (error: Error | null) => void }[] = [];
  constructor(readonly generation: string) {
    super();
  }
  send(cmd: Cmd, callback: (error: Error | null) => void) {
    this.sent.push({ cmd, callback });
    if (cmd.operation === 'open') this.ack(cmd);
  }
  ack(cmd: Cmd, text = '') {
    this.emit('message', { ...cmd, generation: this.generation, kind: 'ack', text });
  }
  kill() {
    this.killed = true;
    this.connected = false;
  }
}
function pair(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let child!: Child;
  let failures = 0;
  const launch = (_entry: string, args: string[]) => {
    child = new Child(args[1]);
    const current = child;
    queueMicrotask(() =>
      current.emit('message', { generation: current.generation, kind: 'ready' }),
    );
    return child;
  };
  const host = new WorkerHost(
    () => {
      failures++;
    },
    launch as unknown as typeof fork,
    () => '/mock',
  );
  t.after(() => host.stop());
  return {
    host,
    get child() {
      return child;
    },
    get failures() {
      return failures;
    },
  };
}
const noop = () => {};
test('lost cancel ACK reserves the native slot, isolates outstanding audio, then recycles at idle', async (t) => {
  const f = pair(t);
  await f.host.warmup('/test');
  await f.host.open('a', noop, noop);
  const bErrors: string[] = [];
  await f.host.open('b', noop, (e) => bErrors.push(e));
  const pending = f.host.push('a', Buffer.alloc(2));
  const audio = f.child.sent.at(-1)!;
  const rejected = assert.rejects(pending, /turn-cancelled/);
  f.host.cancel('a');
  const lost = f.child.sent.at(-1)!;
  await rejected;
  await assert.rejects(f.host.open('c', noop, noop), /busy/);
  audio.callback(new Error('late'));
  f.child.ack(audio.cmd);
  t.mock.timers.tick(5001);
  await tick();
  f.child.ack(lost.cmd);
  assert.equal(f.child.killed, false);
  assert.equal(f.failures, 0);
  const finishing = f.host.finish('b');
  f.child.ack(f.child.sent.at(-1)!.cmd, 'second transcript');
  assert.equal(await finishing, 'second transcript');
  assert.deepEqual(bErrors, []);
  assert.equal(f.child.killed, true);
  assert.equal(f.failures, 1);
  const old = f.child;
  t.mock.timers.tick(f.host.recoveryDelay()!);
  await f.host.warmup('/test');
  old.emit('exit', 1, 'SIGABRT');
  await f.host.open('c', noop, noop);
  assert.equal(f.failures, 1);
});
test('confirmed cancellation immediately frees the native slot without a restart', async (t) => {
  const f = pair(t);
  await f.host.warmup('/test');
  await f.host.open('a', noop, noop);
  await f.host.open('b', noop, noop);
  f.host.cancel('a');
  f.child.ack(f.child.sent.at(-1)!.cmd);
  await tick();
  await f.host.open('c', noop, noop);
  t.mock.timers.tick(6000);
  await tick();
  assert.equal(f.child.killed, false);
});
test('a genuinely hung healthy-turn request still restarts a shared worker', async (t) => {
  const f = pair(t);
  await f.host.warmup('/test');
  const errors: string[] = [];
  await f.host.open('a', noop, noop);
  await f.host.open('b', noop, (e) => errors.push(e));
  f.host.cancel('a');
  const rejected = assert.rejects(f.host.push('b', Buffer.alloc(2)), /worker-unavailable/);
  t.mock.timers.tick(5001);
  await rejected;
  assert.equal(f.child.killed, true);
  assert.equal(f.failures, 1);
  assert.deepEqual(errors, ['worker-unavailable']);
});
test('worker diagnostics report only bounded classifications, not child or exception content', async (t) => {
  const f = pair(t);
  const logs: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => logs.push(args.join(' ')));
  await f.host.warmup('/test');
  await f.host.open('b', noop, noop);
  for (let i = 0; i < 2; i++) {
    const rejected = assert.rejects(f.host.push('b', Buffer.alloc(2)), /inference-error/);
    const cmd = f.child.sent.at(-1)!.cmd;
    f.child.emit('message', {
      ...cmd,
      generation: f.child.generation,
      kind: 'error',
      text: 'SECRET TRANSCRIPT /path/token',
    });
    await rejected;
  }
  f.child.emit('exit', 17, 'SIGSEGV');
  assert.deepEqual(logs, [
    '[local-asr] recognizing inference-error',
    '[local-asr] recognizing SIGSEGV',
  ]);
});
test('cancel during enabled-marker rename removes it and stays disabled across restart', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-marker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, cacheName(defaultModel)));
  t.mock.method(WorkerHost.prototype, 'warmup', async () => {});
  t.mock.getter(WorkerHost.prototype, 'warm', () => true);
  let allowRename!: () => void, reachedRename!: () => void;
  const gate = new Promise<void>((r) => {
    allowRename = r;
  });
  const entered = new Promise<void>((r) => {
    reachedRename = r;
  });
  const asr = new LocalAsrService(
    root,
    {
      verify: async () => {},
      commitMarker: async (from, to) => {
        reachedRename();
        await gate;
        await rename(from, to);
      },
    },
    () => undefined,
  );
  t.after(() => asr.shutdown());
  await asr.command('enable');
  await entered;
  const stopping = asr.command('cancel');
  await tick();
  allowRename();
  assert.equal((await stopping).status, 'disabled');
  await assert.rejects(readFile(path.join(root, 'enabled')), { code: 'ENOENT' });
  const restarted = new LocalAsrService(root, undefined, () => undefined);
  t.after(() => restarted.shutdown());
  assert.equal((await restarted.status()).status, 'disabled');
});
test('manual retry cancels a scheduled recovery instead of making a second model attempt', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, cacheName(defaultModel)));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asr = new LocalAsrService(
    root,
    { verify: async () => {}, commitMarker: rename },
    () => undefined,
  );
  t.after(() => asr.shutdown());
  let attempts = 0;
  // Deliver the same crash notification the host sends on the first run. On the
  // manual attempt return a model error, which must not resurrect its stale timer.
  t.mock.method(WorkerHost.prototype, 'warmup', async function (this: WorkerHost) {
    if (++attempts === 1) this['crashed']();
    throw new Error('invalid-model');
  });
  await asr.command('enable');
  await asr['job'];
  assert.equal((await asr.status()).status, 'error');
  await asr.command('retry');
  await asr['job'];
  assert.equal(attempts, 2);
  t.mock.timers.tick(3000);
  await new Promise((resolve) => setImmediate(resolve));
  await asr['job'];
  assert.equal(attempts, 2);
});

test('catalog switch stages independent worker, rejects active turn and preserves marker on failure/cancel', async (t) => {
  const { catalog, cacheName } = await import('../sherpa-asr/model-manifest.js');
  const [old, next] = catalog;
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const spec of [old, next]) await mkdir(path.join(root, cacheName(spec)));
  await writeFile(path.join(root, 'enabled'), cacheName(old));
  const warmed = new Map<WorkerHost, string>();
  const marker = path.join(root, 'enabled');
  let failNext = false, holdNext: undefined | Promise<void>;
  let recording = false;
  t.mock.method(WorkerHost.prototype, 'warmup', async function (this: WorkerHost, _dir: string, id: string) {
    if (id === next.id) {
      if (holdNext) await holdNext;
      if (failNext) throw new Error('invalid-model');
    }
    warmed.set(this, id);
  });
  t.mock.getter(WorkerHost.prototype, 'warm', function(this: WorkerHost) { return warmed.has(this); });
  t.mock.getter(WorkerHost.prototype, 'active', () => recording ? 1 : 0);
  t.mock.method(WorkerHost.prototype, 'stop', function(this: WorkerHost) { warmed.delete(this); });
  const config = { verify: async () => {}, commitMarker: rename };
  const asr = new LocalAsrService(root, config, () => undefined);
  t.after(() => asr.shutdown());
  await asr.status(); await asr['job'];
  assert.equal((await asr.status()).modelId, old.id);
  assert.equal((await asr.status()).status, 'ready');
  const originalHost = asr['host'];
  recording = true;
  await assert.rejects(asr.command('enable', next.id), /busy/);
  recording = false;
  await assert.rejects(asr.command('enable', '../bad'), /unknown-model/);
  failNext = true;
  await asr.command('enable', next.id); await asr['job'];
  assert.equal((await asr.status()).status, 'ready');
  assert.equal((await asr.status()).modelId, old.id);
  assert.equal((await asr.status()).error, 'invalid-model');
  assert.equal(await readFile(marker, 'utf8'), cacheName(old));
  assert.equal(asr['host'], originalHost);
  failNext = false;
  let release!: () => void;
  holdNext = new Promise(resolve => { release = resolve; });
  await asr.command('enable', next.id);
  assert.equal((await asr.status()).pendingModel?.modelId, next.id);
  await assert.rejects(asr.open('another', noop, noop), /not-ready/);
  await assert.rejects(asr.command('enable', next.id), /busy/);
  const cancel = asr.command('cancel');
  await tick(); release(); await cancel;
  assert.equal((await asr.status()).status, 'ready');
  assert.equal(await readFile(marker, 'utf8'), cacheName(old));
  assert.equal(warmed.size, 1);
  holdNext = undefined;
  await asr.command('enable', next.id); await asr['job'];
  assert.equal((await asr.status()).modelId, next.id);
  assert.equal(await readFile(marker, 'utf8'), cacheName(next));
  assert.notEqual(asr['host'], originalHost);
  assert.equal(warmed.size, 1);
  const restarted = new LocalAsrService(root, config, () => undefined);
  t.after(() => restarted.shutdown());
  await restarted.status(); await restarted['job'];
  assert.equal((await restarted.status()).modelId, next.id);
  assert.equal((await restarted.status()).status, 'ready');
  await asr.command('enable', old.id); await asr['job'];
  assert.equal((await asr.status()).modelId, old.id);
  await asr.command('remove', next.id);
  assert.equal((await asr.status()).status, 'ready');
  await assert.rejects(access(path.join(root, cacheName(next))));
});

test('cancelling a switch while marker rename is pending restores the original marker and worker', async (t) => {
  const { catalog, cacheName } = await import('../sherpa-asr/model-manifest.js');
  const [old, next] = catalog;
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-switch-marker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const spec of [old, next]) await mkdir(path.join(root, cacheName(spec)));
  await writeFile(path.join(root, 'enabled'), cacheName(old));
  const warm = new Set<WorkerHost>();
  t.mock.method(WorkerHost.prototype,'warmup',async function(this: WorkerHost) { warm.add(this); });
  t.mock.getter(WorkerHost.prototype,'warm',function(this: WorkerHost) { return warm.has(this); });
  t.mock.method(WorkerHost.prototype,'stop',function(this: WorkerHost) { warm.delete(this); });
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const asr = new LocalAsrService(root, {
    verify:async()=>{},
    commitMarker:async(from,to)=>{
      if ((await readFile(from,'utf8')) === cacheName(next)) { enter(); await gate; }
      await rename(from,to);
    },
  },()=>undefined);
  t.after(()=>asr.shutdown());
  await asr.status(); await asr['job'];
  const originalHost = asr['host'];
  await asr.command('enable',next.id); await entered;
  const cancel = asr.command('cancel');
  await tick(); release(); await cancel;
  assert.equal((await asr.status()).status,'ready');
  assert.equal((await asr.status()).modelId,old.id);
  assert.equal(asr['host'],originalHost);
  assert.equal(warm.size,1);
  assert.equal(await readFile(path.join(root,'enabled'),'utf8'),cacheName(old));
});

test('punctuation hot-swap blocks concurrent commands, commits marker only after warmup, and rolls back cleanly on failure or cancel', async (t) => {
  const { catalog, cacheName, punctuationModel } = await import('../sherpa-asr/model-manifest.js');
  const [base] = catalog;
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-punct-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, cacheName(base)));
  await mkdir(path.join(root, cacheName(punctuationModel)));
  await writeFile(path.join(root, 'enabled'), cacheName(base));

  const warmed = new Map<WorkerHost, string | undefined>();
  let holdPunct: Promise<void> | undefined;
  let failPunct = false;
  t.mock.method(WorkerHost.prototype, 'warmup', async function (this: WorkerHost, _dir: string, _id?: string, punctPath?: string) {
    if (holdPunct) await holdPunct;
    if (failPunct && punctPath !== undefined) throw new Error('invalid-model');
    warmed.set(this, punctPath);
  });
  t.mock.getter(WorkerHost.prototype, 'warm', function (this: WorkerHost) { return warmed.has(this); });
  t.mock.method(WorkerHost.prototype, 'stop', function (this: WorkerHost) { warmed.delete(this); });

  const asr = new LocalAsrService(root, { verify: async () => {}, commitMarker: rename }, () => undefined);
  t.after(() => asr.shutdown());
  await asr.status();
  await asr['job'];
  const initialHost = asr['host'];

  // 1. Warmup failure leaves punctEnabled=false, writes no marker, and preserves initial ASR host.
  failPunct = true;
  await asr.command('enable-punctuation');
  await asr['punctJob'];
  const failedStatus = await asr.status();
  assert.equal(failedStatus.status, 'ready');
  assert.equal(failedStatus.punctuation?.enabled, false);
  assert.equal(failedStatus.punctuation?.status, 'error');
  assert.equal(asr['host'], initialHost);
  await assert.rejects(access(path.join(root, 'punctuation-enabled')));

  // 2. While punctuation warmup is in flight, concurrent commands reject with busy and marker is not written yet.
  failPunct = false;
  let release!: () => void;
  holdPunct = new Promise((resolve) => { release = resolve; });
  await asr.command('enable-punctuation');
  await assert.rejects(asr.command('disable-punctuation'), /busy/);
  await assert.rejects(asr.command('enable', catalog[1].id), /busy/);
  await assert.rejects(access(path.join(root, 'punctuation-enabled')));
  release();
  await asr['punctJob'];

  const readyStatus = await asr.status();
  assert.equal(readyStatus.punctuation?.enabled, true);
  assert.equal(readyStatus.punctuation?.status, 'ready');
  assert.notEqual(asr['host'], initialHost);
  assert.equal(warmed.size, 1);
  assert.equal(await readFile(path.join(root, 'punctuation-enabled'), 'utf8'), cacheName(punctuationModel));

  // 3. Disabling punctuation hot-swaps back to a worker without punctuation and removes the marker.
  holdPunct = undefined;
  const punctHost = asr['host'];
  await asr.command('disable-punctuation');
  await asr['punctJob'];
  const disabledStatus = await asr.status();
  assert.equal(disabledStatus.punctuation?.enabled, false);
  assert.equal(disabledStatus.punctuation?.status, 'disabled');
  assert.notEqual(asr['host'], punctHost);
  assert.equal(warmed.size, 1);
  await assert.rejects(access(path.join(root, 'punctuation-enabled')));
});

test('removing a local ASR model also cleans up leftover .partial-* resume files', async (t) => {
  const { catalog, cacheName } = await import('../sherpa-asr/model-manifest.js');
  const [first, second] = catalog;
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-remove-partial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const firstPartArchive = path.join(root, `.partial-${cacheName(first)}.tar.bz2`);
  const firstPartDir = path.join(root, `.partial-${cacheName(first)}`);
  const secondPartArchive = path.join(root, `.partial-${cacheName(second)}.tar.bz2`);
  await mkdir(path.join(root, cacheName(first)));
  await writeFile(firstPartArchive, 'partial-bytes');
  await mkdir(firstPartDir);
  await writeFile(secondPartArchive, 'other-partial-bytes');

  const asr = new LocalAsrService(root, { verify: async () => {}, commitMarker: rename }, () => undefined);
  t.after(() => asr.shutdown());

  await asr.command('remove', second.id);
  await assert.rejects(access(secondPartArchive));

  await asr.command('remove', first.id);
  await assert.rejects(access(path.join(root, cacheName(first))));
  await assert.rejects(access(firstPartArchive));
  await assert.rejects(access(firstPartDir));
});

test('recognizer worker preserves technical dots and punctuates each segment once without full-transcript re-inference on finish', async () => {
  const { createWorkerCommandHandler, stripSparseAsrPunctuation } = await import('../sherpa-asr/recognizer-worker.js');

  assert.equal(
    stripSparseAsrPunctuation('检查 local-asr.service.ts，还有 v1.6.0. 然后跑 package.json？'),
    '检查 local-asr.service.ts 还有 v1.6.0 然后跑 package.json',
  );

  let currentText = '';
  let currentEndpoint = false;
  const punctInputs: string[] = [];
  const emitted: Array<Record<string, unknown>> = [];
  const handler = createWorkerCommandHandler({
    recognizer: {
      createStream: () => ({ acceptWaveform: () => {}, inputFinished: () => {} }),
      isReady: () => false,
      decode: () => {},
      isEndpoint: () => currentEndpoint,
      reset: () => { currentText = ''; currentEndpoint = false; },
      getResult: () => ({ text: currentText }),
    },
    punctuator: {
      addPunct: (input: string) => {
        punctInputs.push(input);
        return `${input}。`;
      },
    },
    tailPaddingMs: 500,
    send: (msg) => emitted.push(msg),
  });

  handler({ operation: 'open', id: 1, turnId: 't1' });
  currentText = '先看 local-asr.service.ts，';
  currentEndpoint = true;
  handler({ operation: 'audio', id: 2, turnId: 't1', pcm: Buffer.alloc(4) });

  currentText = '再核对 v1.6.0 版本';
  currentEndpoint = false;
  handler({ operation: 'finish', id: 3, turnId: 't1' });

  // Punctuator ran once on segment 0 and once on tail segment 1 — never a third full-text pass.
  assert.deepEqual(punctInputs, [
    '先看 local-asr.service.ts',
    '再核对 v1.6.0 版本',
  ]);
  const finishAck = emitted.find((m) => m.kind === 'ack' && m.id === 3);
  assert.equal(finishAck?.text, '先看 local-asr.service.ts。再核对 v1.6.0 版本。');
});

test('recognizer worker falls back to raw text when punctuation drops trailing words or alters content', async () => {
  const { createWorkerCommandHandler } = await import('../sherpa-asr/recognizer-worker.js');

  let currentText = '';
  let currentEndpoint = false;
  const emitted: Array<Record<string, unknown>> = [];
  const handler = createWorkerCommandHandler({
    recognizer: {
      createStream: () => ({ acceptWaveform: () => {}, inputFinished: () => {} }),
      isReady: () => false,
      decode: () => {},
      isEndpoint: () => currentEndpoint,
      reset: () => { currentText = ''; currentEndpoint = false; },
      getResult: () => ({ text: currentText }),
    },
    punctuator: {
      addPunct: (input: string) => {
        if (input.includes('帮我改吧')) return '你觉得哪个更好？你觉得呢？';
        return '检查foo . ts，还有v1 . 6 . 0。';
      },
    },
    tailPaddingMs: 500,
    send: (msg) => emitted.push(msg),
  });

  handler({ operation: 'open', id: 1, turnId: 't-keep' });
  currentText = '检查 foo.ts，还有 v1.6.0';
  currentEndpoint = false;
  handler({ operation: 'finish', id: 2, turnId: 't-keep' });
  assert.equal(emitted.find((m) => m.kind === 'ack' && m.id === 2)?.text, '检查foo . ts，还有v1 . 6 . 0。');
  assert.equal(emitted.some((m) => m.kind === 'diagnostic'), false);

  emitted.length = 0;
  handler({ operation: 'open', id: 3, turnId: 't-drop' });
  currentText = '你觉得哪个更好？ 你觉得呢？ 帮我改吧';
  currentEndpoint = false;
  handler({ operation: 'finish', id: 4, turnId: 't-drop' });
  assert.equal(emitted.find((m) => m.kind === 'ack' && m.id === 4)?.text, '你觉得哪个更好？ 你觉得呢？ 帮我改吧');
  const finalSubtitle = emitted.find(
    (m) => m.kind === 'subtitle' && (m.event as { type: string }).type === 'segmentFinal',
  );
  assert.equal((finalSubtitle?.event as { text: string } | undefined)?.text, '你觉得哪个更好？ 你觉得呢？ 帮我改吧');
  assert.deepEqual(
    emitted.filter((m) => m.kind === 'diagnostic'),
    [{ kind: 'diagnostic', code: 'punctuation-text-mismatch' }],
  );
});

test('punctuation warmup switch does not interrupt a recording opened during warmup and retires old host when idle', async (t) => {
  const { cacheName, defaultModel, punctuationModel } = await import('../sherpa-asr/model-manifest.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-punct-switch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, cacheName(defaultModel)));
  await mkdir(path.join(root, cacheName(punctuationModel)));
  await writeFile(path.join(root, 'enabled'), cacheName(defaultModel));

  const warm = new Set<WorkerHost>();
  const activeTurns = new Map<WorkerHost, Set<string>>();
  const stopped: WorkerHost[] = [];
  let releasePunctWarmup!: () => void;
  const punctWarmupGate = new Promise<void>((resolve) => { releasePunctWarmup = resolve; });
  let punctWarmupStarted!: () => void;
  const punctStarted = new Promise<void>((resolve) => { punctWarmupStarted = resolve; });

  t.mock.method(WorkerHost.prototype, 'warmup', async function (this: WorkerHost, _dir: string, _id?: string, punctPath?: string) {
    if (punctPath) {
      punctWarmupStarted();
      await punctWarmupGate;
    }
    warm.add(this);
  });
  t.mock.getter(WorkerHost.prototype, 'warm', function (this: WorkerHost) { return warm.has(this); });
  t.mock.getter(WorkerHost.prototype, 'active', function (this: WorkerHost) { return activeTurns.get(this)?.size ?? 0; });
  t.mock.method(WorkerHost.prototype, 'open', async function (this: WorkerHost, turn: string) {
    let set = activeTurns.get(this);
    if (!set) { set = new Set(); activeTurns.set(this, set); }
    set.add(turn);
  });
  t.mock.method(WorkerHost.prototype, 'push', async function (this: WorkerHost, turn: string) {
    if (!activeTurns.get(this)?.has(turn)) throw new Error('bad-frame');
  });
  t.mock.method(WorkerHost.prototype, 'finish', async function (this: WorkerHost, turn: string) {
    const set = activeTurns.get(this);
    if (!set?.has(turn)) throw new Error('unknown-turn');
    set.delete(turn);
    return 'finished-on-original';
  });
  t.mock.method(WorkerHost.prototype, 'stop', function (this: WorkerHost) {
    warm.delete(this);
    stopped.push(this);
  });

  const asr = new LocalAsrService(root, { verify: async () => {}, commitMarker: rename }, () => undefined);
  t.after(() => asr.shutdown());
  await asr.status();
  await asr['job'];
  const originalHost = asr['host'];

  // Start enabling punctuation (warms a new worker asynchronously).
  await asr.command('enable-punctuation');
  await punctStarted;

  // A new recording starts on the original host while punctuation worker is still warming up.
  const turnErrors: string[] = [];
  await asr.open('turn-during-warmup', noop, (code) => turnErrors.push(code));

  // Complete punctuation warmup: host swaps to new worker, but originalHost MUST NOT be stopped yet.
  releasePunctWarmup();
  await asr['punctJob'];
  assert.notEqual(asr['host'], originalHost);
  assert.equal(stopped.includes(originalHost), false);

  // Ongoing recording on originalHost continues to push and finish cleanly.
  await asr.push('turn-during-warmup', Buffer.alloc(640));
  assert.equal(await asr.finish('turn-during-warmup'), 'finished-on-original');
  assert.deepEqual(turnErrors, []);
  // Once the turn ends, originalHost is retired and stopped.
  assert.equal(stopped.includes(originalHost), true);
});

test('punctuation verify failure and worker punctuation inference error log bounded safe classifications', async (t) => {
  const f = pair(t);
  const logs: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => logs.push(args.join(' ')));
  await f.host.warmup('/test');
  // Worker emits safe diagnostic classifications for punctuation errors/mismatches.
  f.child.emit('message', {
    generation: f.child.generation,
    kind: 'diagnostic',
    code: 'punctuation-inference-error',
  });
  f.child.emit('message', {
    generation: f.child.generation,
    kind: 'diagnostic',
    code: 'punctuation-text-mismatch',
  });
  // Arbitrary/secret diagnostic codes must be ignored.
  f.child.emit('message', {
    generation: f.child.generation,
    kind: 'diagnostic',
    code: 'SECRET /path/to/audio',
  });
  assert.deepEqual(logs, [
    '[local-asr] recognizing punctuation-inference-error',
    '[local-asr] recognizing punctuation-text-mismatch',
  ]);

  // Verify failure during init logs bounded safe classification without leaking paths.
  logs.length = 0;
  const { cacheName, punctuationModel } = await import('../sherpa-asr/model-manifest.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-punct-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'punctuation-enabled'), cacheName(punctuationModel));
  const asr = new LocalAsrService(
    root,
    {
      verify: async () => { throw new Error('/secret/path/corrupt'); },
      commitMarker: rename,
    },
    () => undefined,
  );
  t.after(() => asr.shutdown());
  const status = await asr.status();
  assert.equal(status.punctuation.enabled, false);
  assert.deepEqual(logs, ['[local-asr] punctuation-verify invalid-model']);
});

test('recognizer worker joins Chinese segments without spaces, matches subtitles to finish text, and reports punctuation inference errors', async (t) => {
  const { fork: childFork } = await import('node:child_process');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { createRequire } = await import('node:module');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asr-worker-seg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const preload = path.join(dir, 'mock-sherpa.mjs');
  await writeFile(
    preload,
    `import Module from 'node:module';
const orig = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'sherpa-onnx-node') {
    class OnlineRecognizer {
      createStream() {
        return { step: 0, finished: false, acceptWaveform() { this.step++; }, inputFinished() { this.finished = true; } };
      }
      isReady() { return false; }
      decode() {}
      isEndpoint(stream) { return stream.step === 1 || stream.step === 3; }
      reset() {}
      getResult(stream) {
        if (stream.finished) return { text: 'world' };
        if (stream.step === 1) return { text: '你好' };
        if (stream.step === 2) return { text: '今天天气不错' };
        if (stream.step === 3) return { text: '今天天气不错' };
        return { text: 'hello' };
      }
    }
    class OfflinePunctuation {
      constructor(cfg) { this.fail = cfg.model.ctTransformer === 'fail-punct'; }
      addPunct(text) {
        if (this.fail) throw new Error('secret-punct-crash');
        return text + '。';
      }
    }
    return { OnlineRecognizer, OfflinePunctuation };
  }
  return orig.apply(this, arguments);
};`,
  );

  const workerPath = fileURLToPath(new URL('../sherpa-asr/recognizer-worker.ts', import.meta.url));
  const tsxEsm = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;

  async function runWorker(punctArg: string) {
    const child = childFork(workerPath, [dir, 'gen-1', '', punctArg], {
      execArgv: ['--import', tsxEsm, '--import', pathToFileURL(preload).href],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    });
    t.after(() => child.kill('SIGKILL'));
    const messages: Array<Record<string, unknown>> = [];
    const waitFor = (pred: (m: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker-test-timeout')), 5000);
        const onMsg = (m: Record<string, unknown>) => {
          messages.push(m);
          if (pred(m)) {
            clearTimeout(timer);
            child.off('message', onMsg);
            resolve(m);
          }
        };
        child.on('message', onMsg);
      });
    await waitFor((m) => m.kind === 'ready');
    const rpc = (cmd: Record<string, unknown>) => {
      const done = waitFor((m) => (m.kind === 'ack' || m.kind === 'error') && m.id === cmd.id);
      child.send(cmd);
      return done;
    };
    await rpc({ operation: 'open', turnId: 't1', id: 1 });
    await rpc({ operation: 'audio', turnId: 't1', id: 2, pcm: Buffer.alloc(640) }); // endpoint: 你好
    await rpc({ operation: 'audio', turnId: 't1', id: 3, pcm: Buffer.alloc(640) }); // partial: 今天天气不错
    await rpc({ operation: 'audio', turnId: 't1', id: 4, pcm: Buffer.alloc(640) }); // endpoint: 今天天气不错
    await rpc({ operation: 'audio', turnId: 't1', id: 5, pcm: Buffer.alloc(640) }); // partial: hello
    const finished = await rpc({ operation: 'finish', turnId: 't1', id: 6 }); // tail: world
    child.kill('SIGKILL');
    return { messages, finished };
  }

  // 1. With working punctuation: segmentFinal subtitles match finish text with no extra Chinese space.
  const okRun = await runWorker('ok-punct');
  const finals = okRun.messages
    .filter((m) => m.kind === 'subtitle' && (m.event as { type: string }).type === 'segmentFinal')
    .map((m) => (m.event as { text: string }).text);
  assert.deepEqual(finals, ['你好。', '今天天气不错。', 'world。']);
  assert.equal(okRun.finished.text, '你好。今天天气不错。world。');

  // 2. When punctuation inference throws: degrades to raw text and emits safe diagnostic classification.
  const failRun = await runWorker('fail-punct');
  assert.equal(failRun.finished.text, '你好今天天气不错world');
  assert.ok(
    failRun.messages.some((m) => m.kind === 'diagnostic' && m.code === 'punctuation-inference-error'),
  );
});

test('retired host active turns block remove/switch, are stopped by disable, and route cancel/failure during pending open ACK', async (t) => {
  const { catalog, cacheName, defaultModel, punctuationModel } = await import('../sherpa-asr/model-manifest.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-retired-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, cacheName(defaultModel)));
  await mkdir(path.join(root, cacheName(catalog[1])));
  await mkdir(path.join(root, cacheName(punctuationModel)));
  await writeFile(path.join(root, 'enabled'), cacheName(defaultModel));

  const warm = new Set<WorkerHost>();
  const activeTurns = new Map<WorkerHost, Set<string>>();
  const stopped: WorkerHost[] = [];
  const cancelledOn = new Map<string, WorkerHost>();
  let holdOpenAck: Promise<void> | undefined;
  let rejectOpenAck = false;
  let releasePunct!: () => void;
  let punctStartedResolve!: () => void;
  let punctGate: Promise<void> | undefined;

  t.mock.method(WorkerHost.prototype, 'warmup', async function (this: WorkerHost, _dir: string, _id?: string, punctPath?: string) {
    if (punctPath && punctGate) {
      punctStartedResolve();
      await punctGate;
    }
    warm.add(this);
  });
  t.mock.getter(WorkerHost.prototype, 'warm', function (this: WorkerHost) { return warm.has(this); });
  t.mock.getter(WorkerHost.prototype, 'active', function (this: WorkerHost) { return activeTurns.get(this)?.size ?? 0; });
  t.mock.method(WorkerHost.prototype, 'open', async function (this: WorkerHost, turn: string) {
    let set = activeTurns.get(this);
    if (!set) { set = new Set(); activeTurns.set(this, set); }
    set.add(turn);
    if (holdOpenAck) {
      await holdOpenAck;
      if (rejectOpenAck) {
        set.delete(turn);
        throw new Error('open-failed');
      }
    }
  });
  t.mock.method(WorkerHost.prototype, 'cancel', function (this: WorkerHost, turn: string) {
    cancelledOn.set(turn, this);
    activeTurns.get(this)?.delete(turn);
  });
  t.mock.method(WorkerHost.prototype, 'push', async function (this: WorkerHost, turn: string) {
    if (!activeTurns.get(this)?.has(turn)) throw new Error('bad-frame');
  });
  t.mock.method(WorkerHost.prototype, 'finish', async function (this: WorkerHost, turn: string) {
    if (!activeTurns.get(this)?.delete(turn)) throw new Error('unknown-turn');
    return 'ok';
  });
  t.mock.method(WorkerHost.prototype, 'stop', function (this: WorkerHost) {
    warm.delete(this);
    activeTurns.delete(this);
    stopped.push(this);
  });

  const asr = new LocalAsrService(root, { verify: async () => {}, commitMarker: rename }, () => undefined);
  t.after(() => asr.shutdown());
  await asr.status();
  await asr['job'];

  // Part A: open() awaiting ACK during hot-swap -> cancel() must route to original host and stop it.
  const hostA = asr['host'];
  let releaseOpenA!: () => void;
  holdOpenAck = new Promise<void>((resolve) => { releaseOpenA = resolve; });
  const punctStartedA = new Promise<void>((resolve) => { punctStartedResolve = resolve; });
  punctGate = new Promise<void>((resolve) => { releasePunct = resolve; });

  await asr.command('enable-punctuation');
  await punctStartedA;
  const openingA = asr.open('turn-pending-cancel', noop, noop);
  await tick();
  releasePunct();
  await asr['punctJob'];
  assert.notEqual(asr['host'], hostA);
  assert.equal(stopped.includes(hostA), false);

  // Cancel while open() is still awaiting ACK: must route to hostA and retire/stop hostA.
  asr.cancel('turn-pending-cancel');
  assert.equal(cancelledOn.get('turn-pending-cancel'), hostA);
  assert.equal(stopped.includes(hostA), true);
  releaseOpenA();
  await openingA;
  holdOpenAck = undefined;

  // Part B: open() rejects after hot-swap -> retired host is cleaned up and stopped.
  await asr.command('disable-punctuation');
  await asr['punctJob'];
  const hostB = asr['host'];
  let releaseOpenB!: () => void;
  holdOpenAck = new Promise<void>((resolve) => { releaseOpenB = resolve; });
  rejectOpenAck = true;
  const punctStartedB = new Promise<void>((resolve) => { punctStartedResolve = resolve; });
  punctGate = new Promise<void>((resolve) => { releasePunct = resolve; });

  await asr.command('enable-punctuation');
  await punctStartedB;
  const openingB = asr.open('turn-pending-fail', noop, noop);
  await tick();
  releasePunct();
  await asr['punctJob'];
  assert.equal(stopped.includes(hostB), false);

  releaseOpenB();
  await assert.rejects(openingB, /open-failed/);
  assert.equal(stopped.includes(hostB), true);
  holdOpenAck = undefined;
  rejectOpenAck = false;

  // Part C: active turn on retired host blocks remove/switch and is stopped by disable.
  await asr.command('disable-punctuation');
  await asr['punctJob'];
  const hostC = asr['host'];
  const punctStartedC = new Promise<void>((resolve) => { punctStartedResolve = resolve; });
  punctGate = new Promise<void>((resolve) => { releasePunct = resolve; });
  await asr.command('enable-punctuation');
  await punctStartedC;
  await asr.open('turn-retired-active', noop, noop);
  releasePunct();
  await asr['punctJob'];

  assert.equal((await asr.status()).active, true);
  await assert.rejects(asr.command('remove'), /busy/);
  await assert.rejects(asr.command('enable', catalog[1].id), /busy/);
  await assert.rejects(asr.command('disable-punctuation'), /busy/);

  // disable must stop both current host and retired host so retired turn cannot continue push/finish.
  await asr.command('disable');
  assert.equal(stopped.includes(hostC), true);
  await assert.rejects(asr.push('turn-retired-active', Buffer.alloc(640)), /bad-frame/);
  await assert.rejects(asr.finish('turn-retired-active'), /unknown-turn/);
});

test('Paraformer flushes buffered right context before endpoint reset and on final stop', async () => {
  const { createWorkerCommandHandler } = await import('../sherpa-asr/recognizer-worker.js');
  let segment = 0, buffered = false, text = '', ended = false;
  const messages: Array<Record<string, unknown>> = [];
  const handler = createWorkerCommandHandler({
    recognizer: {
      createStream: () => ({
        acceptWaveform: ({ samples }) => { buffered = samples.length === 16000; },
        inputFinished: () => { ended = true; },
      }),
      isReady: () => buffered,
      decode: () => { buffered = false; text = segment ? '第二句' : '第一句'; },
      isEndpoint: () => !segment,
      getResult: () => ({ text }),
      reset: () => { assert.equal(ended, false); segment++; text = ''; },
    },
    punctuator: null, tailPaddingMs: 1000, padEndpoint: true,
    send: (message) => messages.push(message),
  });
  handler({ operation: 'open', id: 1, turnId: 'a' });
  handler({ operation: 'audio', id: 2, turnId: 'a', pcm: Buffer.alloc(1280) });
  handler({ operation: 'finish', id: 3, turnId: 'a' });
  assert.equal(ended, true);
  assert.deepEqual(messages.filter(m => m.kind === 'subtitle').map(m => m.event), [
    { type: 'segmentFinal', segment: 0, revision: 1, text: '第一句' },
    { type: 'segmentFinal', segment: 1, revision: 1, text: '第二句' },
  ]);
  assert.equal(messages.at(-1)?.text, '第一句第二句');
});

test('switching to an uncached model reports downloading immediately instead of flashing warming', async (t) => {
  const { catalog, cacheName } = await import('../sherpa-asr/model-manifest.js');
  const [old, uncached] = catalog;
  const root = await mkdtemp(path.join(os.tmpdir(), 'asr-initial-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, cacheName(old)));
  await writeFile(path.join(root, 'enabled'), cacheName(old));
  const warmed = new Set<WorkerHost>();
  t.mock.method(WorkerHost.prototype, 'warmup', async function (this: WorkerHost) { warmed.add(this); });
  t.mock.getter(WorkerHost.prototype, 'warm', function (this: WorkerHost) { return warmed.has(this); });
  t.mock.method(WorkerHost.prototype, 'stop', function (this: WorkerHost) { warmed.delete(this); });
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });

  const asr = new LocalAsrService(root, { verify: async () => {}, commitMarker: rename }, () => undefined);
  t.after(() => asr.shutdown());
  await asr.status();
  await asr['job'];
  assert.equal((await asr.status()).status, 'ready');

  const immediate = await asr.command('enable', uncached.id);
  assert.equal(immediate.status, 'downloading');
  assert.equal(immediate.pendingModel?.modelId, uncached.id);

  await asr.command('cancel');
  assert.equal((await asr.status()).status, 'ready');
});
