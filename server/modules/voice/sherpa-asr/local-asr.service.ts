import { access, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { ModelSpec } from '@/shared/types.js';

import { installModel, verifyModel } from './model-cache.js';
import { cacheName, catalog, defaultModel, findModel, modelBytes } from './model-manifest.js';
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
  private current = defaultModel;
  private pending?: ModelSpec;
  private transferBytes?: number;
  private candidate?: WorkerHost;
  private host = this.createHost();
  private createHost() {
    const host = new WorkerHost(() => {
      if (this.host !== host) return;
      if (!this.candidate) this.stage = 'error';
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
    return host;
  }
  constructor(
    private readonly root = path.join(os.homedir(), '.cloudcli', 'models', 'sherpa-asr'),
    private readonly model = { verify: verifyModel, commitMarker: rename },
    private readonly capabilityError = localCapabilityError,
  ) {}
  private get directory() {
    return path.join(this.root, cacheName(this.current));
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
        const marker = (await readFile(this.marker, 'utf8')).trim();
        // Preserve the revision-only marker from the original single-model release.
        const spec = catalog.find((entry) => cacheName(entry) === marker);
        if (spec) {
          this.current = spec;
          this.begin(false, false, spec);
        }
      } catch {
        /* not enabled */
      }
    })());
  }
  async status() {
    await this.init();
    const present = (spec: ModelSpec) => ({
      modelId: spec.id, label: spec.label, revision: spec.revision, source: spec.source,
      totalBytes: modelBytes(spec), downloadBytes: spec.archive?.bytes ?? modelBytes(spec),
      importDirectory: '~/.cloudcli/models/sherpa-asr/import/' + cacheName(spec),
    });
    return {
      ...present(this.current), status: this.stage, bytes: this.bytes,
      language: 'zh-en', license: 'Apache-2.0', error: this.code,
      catalog: catalog.map(present),
      pendingModel: this.pending ? present(this.pending) : undefined,
      active: this.host.active > 0,
      transferBytes: this.transferBytes,
    };
  }
  private begin(allowDownload: boolean, importing: boolean, spec = this.current) {
    const ctl = (this.aborter = new AbortController());
    // macOS /tmp and some HOME roots are legitimate parent symlinks. Resolve
    // only the cache root; the version directory and every file must NOT be links.
    const canonicalDirectory = async () => path.join(await realpath(this.root), cacheName(spec));
    const previous = this.host;
    const switching = this.stage === 'ready' && spec !== this.current;
    const target = switching ? this.createHost() : previous;
    if (switching) this.candidate = target;
    else this.current = spec;
    this.pending = spec;
    this.transferBytes = importing ? modelBytes(spec) : spec.archive?.bytes ?? modelBytes(spec);
    this.bytes = 0;
    this.code = undefined;
    this.stage = 'warming';
    let committed = false;
    this.job = (async () => {
      let exists = true;
      try {
        await access(path.join(this.root, cacheName(spec)));
      } catch {
        exists = false;
      }
      let verified = false;
      if (exists && !importing) {
        try {
          await this.model.verify(await canonicalDirectory(), spec);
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
        await installModel(
          this.root, importing, AbortSignal.any([ctl.signal, timeout]),
          (n) => { this.bytes = n; }, undefined, spec,
        );
      }
      ctl.signal.throwIfAborted();
      if (!verified) await this.model.verify(await canonicalDirectory(), spec);
      ctl.signal.throwIfAborted();
      this.stage = 'warming';
      this.bytes = spec.archive?.bytes ?? modelBytes(spec);
      await target.warmup(await canonicalDirectory(), spec.id);
      ctl.signal.throwIfAborted();
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const tmp = this.marker + '.' + randomUUID();
      try {
        await writeFile(tmp, cacheName(spec), { flag: 'wx', mode: 0o600 });
        ctl.signal.throwIfAborted();
        if (!target.warm) throw new Error('worker-unavailable');
        await this.model.commitMarker(tmp, this.marker);
        committed = true;
      } finally {
        await rm(tmp, { force: true });
      }
      // cancel may arrive while the atomic enabled marker is being committed.
      // The command then waits for this job and removes the marker.
      // While a switch is outstanding, cancellation restores the previous
      // marker even if the atomic rename completed during the cancellation.
      ctl.signal.throwIfAborted();
      if (!target.warm) throw new Error('worker-unavailable');
      if (switching) {
        this.host = target;
        this.current = spec;
        previous.stop();
        this.clearRecovery();
      }
      this.code = undefined;
      this.bytes = modelBytes(spec);
      this.stage = 'ready';
    })()
      .catch(async (e: unknown) => {
        target.stop();
        const raw = e instanceof Error ? e.message : '';
        this.code = ctl.signal.aborted
          ? 'aborted'
          : knownErrors.has(raw)
            ? raw
            : 'model-unavailable';
        if (switching && committed && this.host === previous) {
          const rollback = this.marker + '.' + randomUUID();
          try {
            await writeFile(rollback, cacheName(this.current), { flag: 'wx', mode: 0o600 });
            await rename(rollback, this.marker);
          } catch {
            // Never advertise the old model as durable if the marker cannot be restored.
            previous.stop();
            this.stage = 'error';
            this.code = 'disk-write';
            return;
          } finally {
            await rm(rollback, { force: true }).catch(() => console.warn('[voice] Failed to clean up rollback marker'));
          }
        }
        if (switching && this.host === previous && previous.warm) {
          this.stage = 'ready';
          this.bytes = modelBytes(this.current);
          if (ctl.signal.aborted) this.code = undefined;
          return;
        }
        if (switching && this.host === previous) {
          this.stage = 'error';
          return;
        }
        this.stage =
          this.code === 'aborted'
            ? 'disabled'
            : this.code === 'missing-model'
              ? 'missing'
              : 'error';
      })
      .finally(() => {
        this.pending = undefined;
        this.transferBytes = undefined;
        this.candidate = undefined;
        this.aborter = undefined;
        this.job = undefined;
      });
  }
  private acting = false;
  async command(action: string, selected?: string) {
    await this.init();
    if (this.stage === 'unsupported') throw new Error('unsupported');
    const spec = selected === undefined ? this.current : findModel(selected);
    if (!spec) throw new Error('unknown-model');
    if (this.acting) throw new Error('busy');
    this.acting = true;
    try {
      if (['enable', 'retry', 'import'].includes(action)) {
        if (this.host.active) throw new Error('busy');
        if (this.job) throw new Error('busy');
        if (this.stage === 'ready' && spec === this.current) return this.status();
        this.clearRecovery();
        if (this.stage !== 'ready') {
          this.host.stop();
          this.host.resetFailures();
        }
        this.begin(true, action === 'import', spec);
      } else if (['cancel', 'disable', 'remove'].includes(action)) {
        if (action === 'remove' && (this.host.active || this.job)) throw new Error('busy');
        if (action === 'remove' && spec !== this.current) {
          await rm(path.join(this.root, cacheName(spec)), { force: true, recursive: true });
          return this.status();
        }
        const switching = !!this.candidate;
        if (action !== 'cancel' || !switching) this.clearRecovery();
        this.aborter?.abort();
        // Cancel a candidate startup immediately without interrupting the previous recognizer.
        this.candidate?.stop();
        await this.job;
        if (action === 'cancel' && (this.stage === 'ready' || switching)) return this.status();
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
    if (this.stage !== 'ready' || this.job || this.acting) throw new Error('not-ready');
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
    this.candidate?.stop();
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
