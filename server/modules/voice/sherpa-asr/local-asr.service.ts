import { access, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { installModel, verifyModel } from './model-cache.js';
import { modelId, modelRevision, source, totalBytes } from './model-manifest.js';
import { WorkerHost, installedNativeDirectory } from './worker-host.js';

type Stage = 'disabled' | 'missing' | 'downloading' | 'warming' | 'ready' | 'error' | 'unsupported';
const knownErrors = new Set([
  'invalid-model',
  'disk-space',
  'model-origin',
  'download-failed',
  'worker-circuit-open',
  'worker-backoff',
  'worker-unavailable',
  'unsafe-cache',
  'disk-write',
  'missing-model',
  'busy',
  'aborted',
]);
function localCapabilityError(): 'unsupported-platform' | 'native-addon-missing' | undefined {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return 'unsupported-platform';
  try {
    installedNativeDirectory();
  } catch {
    return 'native-addon-missing';
  }
}
/** Only verified native targets are advertised. A missing addon is a local capability error, not a server startup error. */
export class LocalAsrService {
  private stage: Stage = 'disabled';
  private bytes = 0;
  private code?: string;
  private job?: Promise<void>;
  private aborter?: AbortController;
  private initialized?: Promise<void>;
  private recovery?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private host = new WorkerHost(() => {
    this.stage = 'error';
    this.code = 'worker-unavailable';
    if (this.stopping || this.recovery) return;
    const delay = this.host.recoveryDelay();
    if (delay === null) {
      this.code = 'worker-circuit-open';
      return;
    }
    const timer = setTimeout(() => {
      const resume = () => {
        if (this.recovery !== timer) return; // superseded by a manual command
        this.recovery = undefined;
        if (!this.stopping && this.stage === 'error') this.begin(false, false);
      };
      if (this.job) void this.job.then(resume);
      else resume();
    }, delay);
    this.recovery = timer;
    timer.unref();
  });
  constructor(
    private readonly root = path.join(os.homedir(), '.cloudcli', 'models', 'sherpa-asr'),
    private readonly model = { verify: verifyModel, commitMarker: rename },
    private readonly capabilityError = localCapabilityError,
  ) {}
  private get directory() {
    return path.join(this.root, modelRevision);
  }
  private get marker() {
    return path.join(this.root, 'enabled');
  }
  private init() {
    return (this.initialized ??= (async () => {
      const error = this.capabilityError();
      if (error) {
        this.stage = 'unsupported';
        this.code = error;
        return;
      }
      try {
        if ((await readFile(this.marker, 'utf8')).trim() === modelRevision) {
          this.begin(false, false);
        }
      } catch {
        /* not enabled */
      }
    })());
  }
  async status() {
    await this.init();
    return {
      status: this.stage,
      bytes: this.bytes,
      totalBytes,
      language: 'zh-en',
      modelId,
      revision: modelRevision,
      license: 'Apache-2.0',
      source,
      importDirectory: '~/.cloudcli/models/sherpa-asr/import/' + modelRevision,
      error: this.code,
    };
  }
  private begin(allowDownload: boolean, importing: boolean) {
    const ctl = (this.aborter = new AbortController());
    // macOS /tmp and some HOME roots are legitimate parent symlinks. Resolve
    // only the cache root; the version directory and every file must NOT be links.
    const canonicalDirectory = async () => path.join(await realpath(this.root), modelRevision);
    this.bytes = 0;
    this.code = undefined;
    this.stage = 'warming';
    this.job = (async () => {
      let exists = true;
      try {
        await access(this.directory);
      } catch {
        exists = false;
      }
      let verified = false;
      if (exists && !importing) {
        try {
          await this.model.verify(await canonicalDirectory());
          verified = true;
        } catch (error) {
          if (!allowDownload) throw error;
          exists = false;
        }
      }
      if (!exists && !allowDownload && !importing) throw new Error('missing-model');
      if (importing || !exists) {
        this.stage = 'downloading';
        const timeout = AbortSignal.timeout(30 * 60 * 1000);
        await installModel(this.root, importing, AbortSignal.any([ctl.signal, timeout]), (n) => {
          this.bytes = n;
        });
      }
      ctl.signal.throwIfAborted();
      if (!verified) await this.model.verify(await canonicalDirectory());
      ctl.signal.throwIfAborted();
      this.stage = 'warming';
      this.bytes = totalBytes;
      await this.host.warmup(await canonicalDirectory());
      ctl.signal.throwIfAborted();
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const tmp = this.marker + '.' + randomUUID();
      try {
        await writeFile(tmp, modelRevision, { flag: 'wx', mode: 0o600 });
        await this.model.commitMarker(tmp, this.marker);
      } finally {
        await rm(tmp, { force: true });
      }
      // cancel may arrive while the atomic enabled marker is being committed.
      // The command then waits for this job and removes the marker.
      ctl.signal.throwIfAborted();
      if (!this.host.warm) throw new Error('worker-unavailable');
      this.stage = 'ready';
    })()
      .catch((e: unknown) => {
        this.host.stop();
        const raw = e instanceof Error ? e.message : '';
        this.code = ctl.signal.aborted
          ? 'aborted'
          : knownErrors.has(raw)
            ? raw
            : 'model-unavailable';
        this.stage =
          this.code === 'aborted'
            ? 'disabled'
            : this.code === 'missing-model'
              ? 'missing'
              : 'error';
      })
      .finally(() => {
        this.aborter = undefined;
        this.job = undefined;
      });
  }
  private acting = false;
  async command(action: string) {
    await this.init();
    if (this.stage === 'unsupported') throw new Error('unsupported');
    if (this.acting) throw new Error('busy');
    this.acting = true;
    try {
      if (['enable', 'retry', 'import'].includes(action)) {
        if (this.host.active) throw new Error('busy');
        if (this.job || this.stage === 'ready') return this.status();
        this.clearRecovery();
        this.host.stop();
        this.host.resetFailures();
        this.begin(true, action === 'import');
      } else if (['cancel', 'disable', 'remove'].includes(action)) {
        if (action === 'remove' && this.host.active) throw new Error('busy');
        this.clearRecovery();
        this.aborter?.abort();
        await this.job;
        if (action === 'cancel' && this.stage === 'ready') return this.status();
        this.host.stop();
        await rm(this.marker, { force: true });
        if (action === 'remove') await rm(this.directory, { force: true, recursive: true });
        this.stage = 'disabled';
        this.code = undefined;
        this.bytes = 0;
      } else throw new Error('unknown-action');
      return this.status();
    } finally {
      this.acting = false;
    }
  }
  async open(turn: string, sub: Parameters<WorkerHost['open']>[1], error: (code: string) => void) {
    await this.init();
    if (this.stage !== 'ready') throw new Error('not-ready');
    await this.host.open(turn, sub, error);
  }
  private clearRecovery() {
    clearTimeout(this.recovery);
    this.recovery = undefined;
  }
  shutdown() {
    this.stopping = true;
    this.clearRecovery();
    this.aborter?.abort();
    this.host.stop();
  }
  push(turn: string, pcm: Buffer) {
    return this.host.push(turn, pcm);
  }
  finish(turn: string) {
    return this.host.finish(turn);
  }
  cancel(turn: string) {
    this.host.cancel(turn);
  }
}

/** The composition root shares exactly one recognizer pool with the REST capability and voice transport. */
export const localAsr = new LocalAsrService();
