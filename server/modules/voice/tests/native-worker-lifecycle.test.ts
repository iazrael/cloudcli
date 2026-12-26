import assert from 'node:assert/strict';
import type { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rename, rm } from 'node:fs/promises';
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
