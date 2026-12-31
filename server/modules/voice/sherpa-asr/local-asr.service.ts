import { access, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { ModelSpec } from '@/shared/types.js';

import { installModel, verifyModel } from './model-cache.js';
import { cacheName, catalog, defaultModel, findModel, modelBytes, punctuationModel } from './model-manifest.js';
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
  private punctCandidate?: WorkerHost;
  private host = this.createHost();
  private turnHosts = new Map<string, WorkerHost>();
  private retiredHosts = new Set<WorkerHost>();
  private punctEnabled = false;
  private punctStage: 'disabled' | 'downloading' | 'warming' | 'ready' | 'error' = 'disabled';
  private punctBytes = 0;
  private punctError?: string;
  private punctJob?: Promise<void>;
  private punctAborter?: AbortController;
  private safeErrorCode(error: unknown, fallback: string): string {
    const raw = error instanceof Error ? error.message : '';
    return knownErrors.has(raw) ? raw : fallback;
  }
  private logDiagnostic(scope: string, code: string) {
    console.warn('[local-asr]', scope, code);
  }
  private hasActiveTurns(): boolean {
    if (this.host.active > 0) return true;
    for (const host of this.retiredHosts) {
      if (host.active > 0) return true;
    }
    return false;
  }
  private stopRetiredHosts() {
    for (const host of this.retiredHosts) host.stop();
    this.retiredHosts.clear();
  }
  private retireHost(previous: WorkerHost) {
    if (previous.active === 0) {
      previous.stop();
      return;
    }
    this.retiredHosts.add(previous);
  }
  private drainRetiredHost(host: WorkerHost) {
    if (this.retiredHosts.has(host) && host.active === 0) {
      this.retiredHosts.delete(host);
      host.stop();
    }
  }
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
        const pending = this.job ?? this.punctJob;
        if (pending) void pending.then(resume);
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
  private get punctMarker() {
    return path.join(this.root, 'punctuation-enabled');
  }
  private async verifyPunctModelFile(): Promise<string> {
    const dir = path.join(await realpath(this.root), cacheName(punctuationModel));
    await this.model.verify(dir, punctuationModel);
    return path.join(dir, punctuationModel.files[0][0]);
  }
  private async resolvedPunctModelPath(): Promise<string | undefined> {
    if (!this.punctEnabled) return undefined;
    try {
      return await this.verifyPunctModelFile();
    } catch (error) {
      this.logDiagnostic('punctuation-verify', this.safeErrorCode(error, 'invalid-model'));
      return undefined;
    }
  }
  private init() {
    return (this.initialized ??= (async () => {
      const error = this.capabilityError();
      if (error) {
        this.stage = 'unsupported';
        this.code = error;
        return;
      }
      let hasPunctMarker = false;
      try {
        await access(this.punctMarker);
        hasPunctMarker = true;
      } catch {
        hasPunctMarker = false;
      }
      if (hasPunctMarker) {
        try {
          const punctDir = path.join(await realpath(this.root), cacheName(punctuationModel));
          await this.model.verify(punctDir, punctuationModel);
          this.punctEnabled = true;
          this.punctStage = 'ready';
          this.punctBytes = modelBytes(punctuationModel);
        } catch (verifyError) {
          this.logDiagnostic('punctuation-verify', this.safeErrorCode(verifyError, 'invalid-model'));
          this.punctEnabled = false;
          this.punctStage = 'disabled';
        }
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
  private async isCached(spec: ModelSpec): Promise<boolean> {
    const dir = path.join(this.root, cacheName(spec));
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory()) return false;
      for (const [name, size] of spec.files) {
        const fileStat = await lstat(path.join(dir, name));
        if (!fileStat.isFile() || fileStat.size !== size) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  async status() {
    await this.init();
    const cachedById = new Map(await Promise.all(catalog.map(async (spec) => [spec.id, await this.isCached(spec)] as const)));
    const present = (spec: ModelSpec) => ({
      modelId: spec.id, label: spec.label, language: spec.language ?? 'zh-en', revision: spec.revision, source: spec.source,
      totalBytes: modelBytes(spec), downloadBytes: spec.archive?.bytes ?? modelBytes(spec),
      importDirectory: '~/.cloudcli/models/sherpa-asr/import/' + cacheName(spec),
      cached: cachedById.get(spec.id) ?? false,
    });
    return {
      ...present(this.current), status: this.stage, bytes: this.bytes,
      license: 'Apache-2.0', error: this.code,
      catalog: catalog.map(present),
      pendingModel: this.pending ? present(this.pending) : undefined,
      active: this.hasActiveTurns(),
      transferBytes: this.transferBytes,
      punctuation: {
        enabled: this.punctEnabled,
        status: this.punctStage,
        bytes: this.punctBytes,
        downloadBytes: punctuationModel.archive?.bytes ?? modelBytes(punctuationModel),
        totalBytes: modelBytes(punctuationModel),
        error: this.punctError,
      },
    };
  }
  private begin(
    allowDownload: boolean,
    importing: boolean,
    spec = this.current,
    initialStage: 'downloading' | 'warming' = importing ? 'downloading' : 'warming',
  ) {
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
    this.stage = initialStage;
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
      await target.warmup(await canonicalDirectory(), spec.id, await this.resolvedPunctModelPath());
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
        if (this.code !== 'aborted') this.logDiagnostic('model-install', this.code);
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
        if (this.hasActiveTurns() || this.job || this.punctJob) throw new Error('busy');
        if (this.stage === 'ready' && spec === this.current) return this.status();
        this.clearRecovery();
        if (this.stage !== 'ready') {
          this.host.stop();
          this.host.resetFailures();
        }
        // Check local presence before returning status so uncached switches report downloading immediately.
        const initialStage = action === 'import' || !(await this.isCached(spec)) ? 'downloading' : 'warming';
        this.begin(true, action === 'import', spec, initialStage);
      } else if (['cancel', 'disable', 'remove'].includes(action)) {
        if (action === 'remove' && (this.hasActiveTurns() || this.job || this.punctJob)) throw new Error('busy');
        if (action === 'remove' && spec !== this.current) {
          const cached = cacheName(spec);
          await Promise.all([
            rm(path.join(this.root, cached), { force: true, recursive: true }),
            rm(path.join(this.root, `.partial-${cached}.tar.bz2`), { force: true, recursive: true }),
            rm(path.join(this.root, `.partial-${cached}`), { force: true, recursive: true }),
          ]);
          return this.status();
        }
        const switching = !!this.candidate || !!this.punctJob;
        if (action !== 'cancel' || !switching) this.clearRecovery();
        this.aborter?.abort();
        this.punctAborter?.abort();
        // Cancel a candidate startup immediately without interrupting the previous recognizer.
        this.candidate?.stop();
        await Promise.all([this.job, this.punctJob]);
        if (action === 'cancel' && (this.stage === 'ready' || switching)) return this.status();
        this.punctCandidate?.stop();
        this.stopRetiredHosts();
        this.turnHosts.clear();
        this.host.stop();
        await rm(this.marker, { force: true });
        if (action === 'remove') {
          const cached = cacheName(this.current);
          await Promise.all([
            rm(this.directory, { force: true, recursive: true }),
            rm(path.join(this.root, `.partial-${cached}.tar.bz2`), { force: true, recursive: true }),
            rm(path.join(this.root, `.partial-${cached}`), { force: true, recursive: true }),
          ]);
        }
        this.stage = 'disabled';
        this.code = undefined;
        this.bytes = 0;
      } else if (action === 'enable-punctuation') {
        if (this.hasActiveTurns() || this.job || this.punctJob) throw new Error('busy');
        if (this.punctEnabled && this.punctStage === 'ready') return this.status();
        const ctl = (this.punctAborter = new AbortController());
        this.punctError = undefined;
        this.punctBytes = 0;
        this.punctStage = 'warming';
        let markerCommitted = false;
        this.punctJob = (async () => {
          let punctPath: string | undefined;
          try {
            punctPath = await this.verifyPunctModelFile();
          } catch {
            punctPath = undefined;
          }
          if (!punctPath) {
            this.punctStage = 'downloading';
            await installModel(
              this.root,
              false,
              AbortSignal.any([ctl.signal, AbortSignal.timeout(30 * 60 * 1000)]),
              (n) => { this.punctBytes = n; },
              undefined,
              punctuationModel,
            );
            ctl.signal.throwIfAborted();
            punctPath = await this.verifyPunctModelFile();
          }
          ctl.signal.throwIfAborted();

          let next: WorkerHost | undefined;
          if (this.stage === 'ready') {
            this.punctStage = 'warming';
            next = this.candidate = this.createHost();
            const dir = path.join(await realpath(this.root), cacheName(this.current));
            await next.warmup(dir, this.current.id, punctPath);
            ctl.signal.throwIfAborted();
            if (!next.warm) throw new Error('worker-unavailable');
          }

          await mkdir(this.root, { recursive: true, mode: 0o700 });
          const tmp = this.punctMarker + '.' + randomUUID();
          try {
            await writeFile(tmp, cacheName(punctuationModel), { flag: 'wx', mode: 0o600 });
            ctl.signal.throwIfAborted();
            if (next && !next.warm) throw new Error('worker-unavailable');
            await this.model.commitMarker(tmp, this.punctMarker);
            markerCommitted = true;
          } finally {
            await rm(tmp, { force: true });
          }
          ctl.signal.throwIfAborted();
          if (next && !next.warm) throw new Error('worker-unavailable');

          if (next) {
            const previous = this.host;
            if (this.stopping || this.stage !== 'ready') {
              throw new Error('worker-unavailable');
            }
            this.host = next;
            // Never kill a worker with an active recording; drain it until idle.
            this.retireHost(previous);
          }
          this.punctEnabled = true;
          this.punctBytes = modelBytes(punctuationModel);
          this.punctStage = 'ready';
          this.punctError = undefined;
        })()
          .catch(async (e: unknown) => {
            this.candidate?.stop();
            if (markerCommitted && !this.punctEnabled) {
              await rm(this.punctMarker, { force: true }).catch(() => console.warn('[voice] Failed to roll back punctuation marker'));
            }
            if (ctl.signal.aborted) {
              this.punctStage = this.punctEnabled ? 'ready' : 'disabled';
              this.punctError = undefined;
              return;
            }
            this.punctStage = 'error';
            this.punctError = this.safeErrorCode(e, 'model-unavailable');
            this.logDiagnostic('punctuation', this.punctError);
          })
          .finally(() => {
            this.candidate = undefined;
            this.punctAborter = undefined;
            this.punctJob = undefined;
          });
      } else if (action === 'disable-punctuation') {
        if (this.hasActiveTurns() || this.job || this.punctJob) throw new Error('busy');
        if (!this.punctEnabled && this.punctStage === 'disabled') return this.status();
        const ctl = (this.punctAborter = new AbortController());
        this.punctError = undefined;
        if (this.stage === 'ready') {
          this.punctStage = 'warming';
          this.punctJob = (async () => {
            const next = (this.candidate = this.createHost());
            const dir = path.join(await realpath(this.root), cacheName(this.current));
            await next.warmup(dir, this.current.id, undefined);
            ctl.signal.throwIfAborted();
            if (!next.warm || this.stopping || this.stage !== 'ready') throw new Error('worker-unavailable');
            await rm(this.punctMarker, { force: true });
            const previous = this.host;
            this.host = next;
            this.retireHost(previous);
            this.punctEnabled = false;
            this.punctBytes = 0;
            this.punctStage = 'disabled';
          })()
            .catch((err: unknown) => {
              this.candidate?.stop();
              if (ctl.signal.aborted) {
                this.punctStage = this.punctEnabled ? 'ready' : 'disabled';
                this.punctError = undefined;
                return;
              }
              this.punctStage = 'error';
              this.punctError = this.safeErrorCode(err, 'model-unavailable');
              this.logDiagnostic('punctuation', this.punctError);
            })
            .finally(() => {
              this.candidate = undefined;
              this.punctAborter = undefined;
              this.punctJob = undefined;
            });
        } else {
          await rm(this.punctMarker, { force: true });
          this.punctEnabled = false;
          this.punctBytes = 0;
          this.punctStage = 'disabled';
        }
      } else throw new Error('unknown-action');
      return this.status();
    } finally {
      this.acting = false;
    }
  }
  async open(turn: string, sub: Parameters<WorkerHost['open']>[1], error: (code: string) => void) {
    await this.init();
    if (this.stage !== 'ready' || this.job || this.acting) throw new Error('not-ready');
    const host = this.host;
    // Register ownership before awaiting IPC ACK so a cancel arriving during a hot-swap routes to `host`.
    this.turnHosts.set(turn, host);
    try {
      await host.open(turn, sub, (code) => {
        if (this.turnHosts.get(turn) === host) this.turnHosts.delete(turn);
        error(code);
        this.drainRetiredHost(host);
      });
    } catch (err) {
      if (this.turnHosts.get(turn) === host) this.turnHosts.delete(turn);
      this.drainRetiredHost(host);
      throw err;
    }
  }
  private clearRecovery() {
    clearTimeout(this.recovery);
    this.recovery = undefined;
  }
  shutdown() {
    this.stopping = true;
    this.clearRecovery();
    this.aborter?.abort();
    this.punctAborter?.abort();
    this.candidate?.stop();
    this.punctCandidate?.stop();
    for (const host of this.retiredHosts) host.stop();
    this.retiredHosts.clear();
    this.turnHosts.clear();
    this.host.stop();
  }
  push(turn: string, pcm: Buffer) {
    return (this.turnHosts.get(turn) ?? this.host).push(turn, pcm);
  }
  async finish(turn: string) {
    const host = this.turnHosts.get(turn) ?? this.host;
    try {
      return await host.finish(turn);
    } finally {
      if (this.turnHosts.get(turn) === host) this.turnHosts.delete(turn);
      this.drainRetiredHost(host);
    }
  }
  cancel(turn: string) {
    const host = this.turnHosts.get(turn) ?? this.host;
    if (this.turnHosts.get(turn) === host) this.turnHosts.delete(turn);
    host.cancel(turn);
    this.drainRetiredHost(host);
  }
}

/** The composition root shares exactly one recognizer pool with the REST capability and voice transport. */
export const localAsr = new LocalAsrService();
