import { fork, type ChildProcess } from 'node:child_process';
import { realpath, rm, readFile, writeFile, rename } from 'node:fs/promises';
import { createRequire } from 'node:module';

import path from 'node:path';
import { getCloudCliDataDir } from '@/shared/utils.js';
import { localAsr } from '../sherpa-asr/local-asr.service.js';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installModel, verifyModel } from '../sherpa-asr/model-cache.js';
import { cacheName } from '../sherpa-asr/model-manifest.js';
import { installedNativeDirectory } from '../sherpa-asr/worker-host.js';

import { kokoro } from './catalog.js';

const sids: readonly number[] = [3, 24, 58, 77];
/** Isolated, lazy, memory-bounded Kokoro host. Install/remove are owner routes only. */
export class LocalTts {
  private phase: 'missing' | 'ready' | 'downloading' | 'warming' | 'unsupported' | 'error' = 'missing';
  private checked?: Promise<void>;
  private downloading?: AbortController;
  private bytes = 0;
  private child?: ChildProcess;
  private idle?: ReturnType<typeof setTimeout>;
  private busy = false;
  constructor(private readonly root = path.join(getCloudCliDataDir(), 'models', 'sherpa-tts')) {}
  private directory() {
    return path.join(this.root, cacheName(kokoro));
  }
  private async check() {
    if (!this.checked)
      this.checked = (async () => {
        try {
          installedNativeDirectory();
        } catch {
          this.phase = 'unsupported';
          return;
        }
        try {
          if ((await readFile(path.join(this.directory(), '.tts-ready'), 'utf8')) !== kokoro.archive!.digest)
            throw Error('not-warmed');
          await verifyModel(path.join(await realpath(this.root), cacheName(kokoro)), kokoro);
          this.phase = 'ready';
        } catch {
          this.phase = 'missing';
        }
      })();
    await this.checked;
  }
  async status() {
    await this.check();
    return { modelId: kokoro.id, phase: this.phase, bytes: this.bytes, total: kokoro.archive!.bytes, sids };
  }
  async command(action: string) {
    await this.check();
    if (action === 'cancel') {
      this.downloading?.abort();
      return this.status();
    }
    if (this.phase === 'unsupported') throw Error('unsupported');
    if (this.downloading || this.busy) throw Error('busy');
    if (action === 'remove') {
      this.stop();
      await rm(this.directory(), { recursive: true, force: true });
      this.phase = 'missing';
      this.bytes = 0;
    } else if (action === 'download' || action === 'import') {
      if (this.phase === 'ready') return this.status();
      const ctl = new AbortController();
      this.downloading = ctl;
      this.phase = 'downloading';
      this.bytes = 0;
      void installModel(
        this.root,
        action === 'import',
        ctl.signal,
        (n) => {
          this.bytes = n;
        },
        undefined,
        kokoro,
      )
        .then(async () => {
          this.phase = 'warming';
          await this.generate('你好。', 3, ctl.signal, true);
          ctl.signal.throwIfAborted();
          const marker = path.join(this.directory(), '.tts-ready');
          await writeFile(marker + '.tmp', kokoro.archive!.digest, { mode: 0o600 });
          ctl.signal.throwIfAborted();
          await rename(marker + '.tmp', marker);
          this.phase = 'ready';
          this.bytes = kokoro.archive!.bytes;
        })
        .catch(() => {
          this.phase = ctl.signal.aborted ? 'missing' : 'error';
        })
        .finally(() => {
          this.downloading = undefined;
        });
    } else throw Error('unknown-action');
    return this.status();
  }
  private stop() {
    if (this.idle) clearTimeout(this.idle);
    this.child?.kill('SIGKILL');
    this.child = undefined;
  }
  private worker() {
    if (this.child) return this.child;
    const loader = installedNativeDirectory();
    const source = import.meta.url.endsWith('.ts');
    const env: NodeJS.ProcessEnv =
      process.platform === 'win32'
        ? { PATH: loader, SystemRoot: process.env.SystemRoot }
        : process.platform === 'darwin'
          ? { DYLD_LIBRARY_PATH: loader }
          : { LD_LIBRARY_PATH: loader };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    const child = fork(
      fileURLToPath(new URL(source ? './synthesis-worker.ts' : './synthesis-worker.js', import.meta.url)),
      [this.directory()],
      {
        cwd: this.directory(),
        env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
        execArgv: source
          ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href]
          : [],
      },
    );
    this.child = child;
    child.on('exit', () => {
      if (this.child === child) this.child = undefined;
    });
    return child;
  }
  /** Each HTTP request is one short segment. No queue, retained text or cross-user cache. */
  synthesize(text: string, sid: number, signal: AbortSignal) {
    return this.generate(text, sid, signal, false);
  }
  preempt() {
    if (this.busy) this.stop();
  }
  private async generate(text: string, sid: number, signal: AbortSignal, warmup: boolean): Promise<Buffer> {
    if (!sids.includes(sid) || !text.trim() || Array.from(text).length > 160) throw Error('invalid-input');
    await this.check();
    signal.throwIfAborted();
    if (!warmup && this.phase !== 'ready') throw Error('model-not-ready');
    if (this.busy || localAsr.hasCaptureWork()) throw Error('busy');
    this.busy = true;
    if (this.idle) clearTimeout(this.idle);
    try {
      const child = this.worker();
      return await new Promise<Buffer>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          child.off('message', message);
          child.off('exit', fail);
          child.off('error', fail);
        };
        const fail = () => {
          cleanup();
          this.stop();
          reject(Error('synthesis-failed'));
        };
        const abort = () => {
          cleanup();
          this.stop();
          reject(Error('cancelled'));
        };
        const message = (data: unknown) => {
          if (!Buffer.isBuffer(data) || data.length < 46) {
            fail();
            return;
          }
          cleanup();
          resolve(data);
        };
        const timer = setTimeout(fail, 45_000);
        signal.addEventListener('abort', abort, { once: true });
        child.once('message', message);
        child.once('exit', fail);
        child.once('error', fail);
        child.send({ text, sid }, (err) => {
          if (err && this.child === child) fail();
        });
      });
    } finally {
      this.busy = false;
      this.idle = setTimeout(() => this.stop(), 60_000);
      this.idle.unref();
    }
  }
}
/** Shared by automatic and explicit playback endpoints, with only a single native worker. */
export const localTts = new LocalTts();

localAsr.beforeCapture = () => localTts.preempt();
