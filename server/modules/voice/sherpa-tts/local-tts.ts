import { fork, type ChildProcess } from 'node:child_process';
import { realpath, rm, readFile, writeFile, rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import path from 'node:path';
import { getCloudCliDataDir } from '@/shared/utils.js';
import { localAsr } from '../sherpa-asr/local-asr.service.js';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installModel, verifyModel } from '../sherpa-asr/model-cache.js';
import { cacheName } from '../sherpa-asr/model-manifest.js';
import { installedNativeDirectory } from '../sherpa-asr/worker-host.js';

import { kokoro, ttsCatalog, voicesFor, assetsFor, downloadSize, matcha, vocos } from './catalog.js';
import type { ModelSpec } from '@/shared/types.js';

/** One active model; verified catalog caches are independent. */
export class LocalTts {
  private phase: 'missing' | 'ready' | 'downloading' | 'warming' | 'unsupported' | 'error' = 'missing';
  private checked?: Promise<void>;
  private downloading?: AbortController;
  private pending?: ModelSpec;
  private active = kokoro;
  private cached = new Set<string>();
  private switchError = false;
  private committing = false;
  private bytes = 0;
  private transferTotal = 0;
  private child?: ChildProcess;
  private idle?: ReturnType<typeof setTimeout>;
  private busy = false;
  constructor(private readonly root = path.join(getCloudCliDataDir(), 'models', 'sherpa-tts')) {}
  private directory(spec = this.active) { return path.join(this.root, cacheName(spec)); }
  private async verify(spec: ModelSpec) {
    for (const asset of assetsFor(spec)) await verifyModel(path.join(await realpath(this.root), cacheName(asset)), asset);
  }
  private async check() {
    if (!this.checked) this.checked = (async () => {
      try { installedNativeDirectory(); } catch { this.phase = 'unsupported'; return; }
      const saved = await readFile(path.join(this.root,'.active-model'),'utf8').catch(()=>'');
      this.active = ttsCatalog.find(s=>s.id===saved) ?? kokoro;
      for (const spec of ttsCatalog) {
        try {
          if ((await readFile(path.join(this.directory(spec), '.tts-ready'),'utf8')) !== spec.archive!.digest) continue;
          await this.verify(spec);
          this.cached.add(spec.id);
        } catch { /* no ready cache */ }
      }
      this.phase = this.cached.has(this.active.id) ? 'ready' : 'missing';
    })();
    await this.checked;
  }
  async status() {
    await this.check();
    const options = ttsCatalog.map(s=>({modelId:s.id,label:s.label,revision:s.revision,source:s.source,
      cached:this.cached.has(s.id),downloadBytes:downloadSize(s),totalBytes:assetsFor(s).reduce((n,a)=>n+a.files.reduce((m,f)=>m+f[1],0),0),
      sids:voicesFor(s), importDirectory:path.join(this.root,'import',cacheName(s)),
      ...(s===matcha?{limitedEnglish:true, extraImportDirectory:path.join(this.root,'import',cacheName(vocos))}:{}),
    }));
    const describe = (s:ModelSpec) => options.find(o=>o.modelId===s.id)!;
    return {...describe(this.active),phase:this.phase,bytes:this.bytes,total:this.pending ? this.transferTotal : downloadSize(this.active),
      activeReady:this.cached.has(this.active.id),catalog:options,pendingModel:this.pending?describe(this.pending):undefined,switchError:this.switchError,busy:this.busy};
  }
  async command(action: string, modelId?: unknown) {
    await this.check();
    if (action === 'cancel') { if(this.committing) throw Error('busy'); this.downloading?.abort(); return this.status(); }
    if (this.phase === 'unsupported') throw Error('unsupported');
    if (this.downloading || this.busy || localAsr.hasCaptureWork()) throw Error('busy');
    const spec = modelId===undefined ? this.active : ttsCatalog.find(s=>s.id===modelId);
    if (!spec) throw Error('unknown-action');
    if (action === 'remove') {
      this.busy=true;
      try {
        this.stop();
        for(const asset of assetsFor(spec)){
          await rm(this.directory(asset), {recursive:true,force:true});
          await rm(path.join(this.root,'.partial-'+cacheName(asset)+'.tar.bz2'),{force:true});
        }
        this.cached.delete(spec.id);
        if(spec===this.active) {this.phase='missing';this.bytes=0;}
      } finally {this.busy=false;}
    } else if (action === 'download' || action === 'import') {
      if (spec === this.active && this.phase === 'ready') return this.status();
      const ctl = new AbortController();
      this.downloading=ctl;this.pending=spec;this.switchError=false;this.bytes=0;
      this.phase='downloading';
      const transfer=(asset:ModelSpec)=>action==='import'?asset.files.reduce((n,f)=>n+f[1],0):asset.archive!.bytes;
      this.transferTotal=assetsFor(spec).reduce((n,a)=>n+transfer(a),0);
      void (async()=>{
        let candidateWorker=false;
        try {
          let offset=0;
          for(const asset of assetsFor(spec)){
            ctl.signal.throwIfAborted();
            try {await verifyModel(path.join(await realpath(this.root),cacheName(asset)),asset);}
            catch {
              await installModel(this.root,action==='import',ctl.signal,n=>{this.bytes=offset+Math.min(n,transfer(asset));},undefined,asset);
            }
            offset+=transfer(asset);this.bytes=offset;
          }
          this.phase='warming';
          while(this.busy) await delay(50,undefined,{signal:ctl.signal});
          ctl.signal.throwIfAborted();
          this.stop();candidateWorker=true;
          await this.generate('你好。',voicesFor(spec)[0],ctl.signal,true,spec);
          ctl.signal.throwIfAborted();
          const marker=path.join(this.directory(spec),'.tts-ready');
          await writeFile(marker+'.tmp',spec.archive!.digest,{mode:0o600});
          await rename(marker+'.tmp',marker);
          this.cached.add(spec.id);
          const selected=path.join(this.root,'.active-model');
          await writeFile(selected+'.tmp',spec.id,{mode:0o600});
          ctl.signal.throwIfAborted();
          this.committing=true;
          await rename(selected+'.tmp',selected);
          this.active=spec;this.phase='ready';
        } catch {
          if(candidateWorker)this.stop();
          this.phase=this.cached.has(this.active.id)?'ready':ctl.signal.aborted?'missing':'error';
          this.switchError=!ctl.signal.aborted;
        } finally {this.committing=false;this.downloading=undefined;this.pending=undefined;}
      })();
    } else throw Error('unknown-action');
    return this.status();
  }
  private stop() {
    if (this.idle) clearTimeout(this.idle);
    this.child?.kill('SIGKILL');
    this.child = undefined;
  }
  private worker(spec: ModelSpec) {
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
      [this.directory(spec),spec.id,this.directory(vocos)],
      {
        cwd: this.directory(spec),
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
  async synthesize(text: string, sid: number, signal: AbortSignal) {
    await this.check();
    const deadline=Date.now()+45000;
    while(this.phase==='warming'){if(Date.now()>deadline)throw Error('busy');await delay(50,undefined,{signal});}
    return this.generate(text, voicesFor(this.active).length === 1 ? 0 : sid === 0 ? 3 : sid, signal, false);
  }
  preempt() {
    if (this.busy) this.stop();
  }
  private async generate(text: string, sid: number, signal: AbortSignal, warmup: boolean, spec = this.active): Promise<Buffer> {
    if (!voicesFor(spec).includes(sid) || !text.trim() || Array.from(text).length > 160) throw Error('invalid-input');
    signal.throwIfAborted();
    if (!warmup && !this.cached.has(this.active.id)) throw Error('model-not-ready');
    if (this.busy || localAsr.hasCaptureWork()) throw Error('busy');
    this.busy = true;
    if (this.idle) clearTimeout(this.idle);
    try {
      const child = this.worker(spec);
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
          if (typeof data==='object' && data && 'error' in data && data.error==='unsupported-text') {cleanup();reject(Error('unsupported-text'));return;}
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
