import assert from 'node:assert/strict';
import type { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { LocalAsrService } from '../sherpa-asr/local-asr.service.js';
import { modelRevision } from '../sherpa-asr/model-manifest.js';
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
  await mkdir(path.join(root, modelRevision));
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
  await mkdir(path.join(root, modelRevision));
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

test('punctuation hot-swap blocks concurrent open/command, commits marker only after warmup, and rolls back cleanly on failure or cancel', async (t) => {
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

  // 2. While punctuation warmup is in flight, open() rejects with not-ready and command() rejects with busy.
  failPunct = false;
  let release!: () => void;
  holdPunct = new Promise((resolve) => { release = resolve; });
  await asr.command('enable-punctuation');
  await assert.rejects(asr.open('turn-1', noop, noop), /not-ready/);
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
  assert.equal(finishAck?.text, '先看 local-asr.service.ts。 再核对 v1.6.0 版本。');
});
