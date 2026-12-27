import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Subtitle = {
  type: 'partial' | 'segmentFinal';
  segment: number;
  revision: number;
  text: string;
};
type Call = {
  turn: string;
  resolve: (text: string) => void;
  reject: (e: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};
type Session = {
  onSubtitle: (e: Subtitle) => void;
  onError: (code: string) => void;
  pending: number;
};

function backoffMs(failures: number) {
  return 300 * 2 ** failures;
}

/** Resolve the npm packages without evaluating native code in the server. */
export function installedNativeDirectory(entry = import.meta.url): string {
  const wrapper = createRequire(entry).resolve('sherpa-onnx-node/package.json');
  // The optional binary belongs to sherpa, NOT to CloudCLI. In npm nested
  // or pnpm layouts the wrapper's own resolution is the only correct anchor.
  const resolve = createRequire(wrapper).resolve;
  const platform = process.platform === 'win32' ? 'win' : process.platform;
  return path.dirname(resolve('sherpa-onnx-' + platform + '-' + process.arch + '/package.json'));
}

/** Isolates native failures from chat; public methods service the voice coordinator and model administrator. */
export class WorkerHost {
  private child?: ChildProcess;
  private generation = '';
  private serial = 0;
  private waiting = new Map<number, Call>();
  private sessions = new Map<string, Session>();
  private failures: number[] = [];
  private cancelling = new Set<string>();
  private retiring = false;
  private reported = new Set<string>();
  private phase: 'launch' | 'addon-load' | 'model-init' | 'recognizing' = 'launch';
  private starting?: Promise<void>;
  private onStartup?: { ok: () => void; bad: () => void };
  constructor(
    private readonly crashed: () => void,
    private readonly launch: typeof fork = fork,
    private readonly nativeDirectory = installedNativeDirectory,
  ) {}

  // Only call with fixed internal classifications. No stderr, paths, audio or subtitles.
  private diagnostic(code: string) {
    if (this.reported.has(code)) return;
    this.reported.add(code);
    console.warn('[local-asr]', this.phase, code);
  }
  get active() {
    return this.sessions.size;
  }
  get warm() {
    return !!this.child && !this.starting;
  }
  recoveryDelay(): number | null {
    const n = this.failures.filter((t) => Date.now() - t < 60_000).length;
    return n >= 3 ? null : backoffMs(n);
  }
  resetFailures() {
    this.failures = [];
  }
  async warmup(dir: string, modelId?: string, punctModelPath?: string) {
    if (this.starting) return this.starting;
    if (this.warm) return;
    this.failures = this.failures.filter((t) => Date.now() - t < 60_000);
    if (this.failures.length >= 3) throw new Error('worker-circuit-open');
    const last = this.failures.at(-1);
    if (last && Date.now() - last < backoffMs(this.failures.length))
      throw new Error('worker-backoff');
    const loader = this.nativeDirectory();
    const generation = randomUUID();
    this.phase = 'launch';
    this.reported.clear();
    const env: NodeJS.ProcessEnv = {};
    if (process.platform === 'win32') {
      env.PATH = loader;
      env.SystemRoot = process.env.SystemRoot;
    } else if (process.platform === 'darwin') env.DYLD_LIBRARY_PATH = loader;
    else env.LD_LIBRARY_PATH = loader;
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    // server:dev runs source through tsx. Never inherit arbitrary parent execArgv
    // (inspect ports, --require hooks, or a user's loader) in either mode.
    const sourceMode = import.meta.url.endsWith('.ts');
    const workerEntry = sourceMode ? './recognizer-worker.ts' : './recognizer-worker.js';
    const child = (this.child = this.launch(
      fileURLToPath(new URL(workerEntry, import.meta.url)),
      [dir, generation, modelId ?? '', ...(punctModelPath ? [punctModelPath] : [])],
      {
        execPath: process.execPath,
        execArgv: sourceMode
          ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href]
          : [],
        cwd: dir,
        env,
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    ));
    this.generation = generation;
    child.on('error', () => this.fail(generation, 'child-error'));
    child.on('exit', (_code, signal) => {
      const reason =
        signal === 'SIGABRT' || signal === 'SIGSEGV' || signal === 'SIGKILL'
          ? signal
          : 'child-exit';
      this.fail(generation, reason);
    });
    child.on(
      'message',
      (m: {
        generation: string;
        kind: string;
        turnId: string;
        id: number;
        event: Subtitle;
        text?: string;
        phase?: string;
        code?: string;
      }) => {
        if (this.generation !== generation || m.generation !== generation) return;
        if (m.kind === 'phase' && (m.phase === 'addon-load' || m.phase === 'model-init')) {
          this.phase = m.phase;
          return;
        }
        if (
          m.kind === 'diagnostic' &&
          (m.code === 'punctuation-inference-error' || m.code === 'punctuation-text-mismatch')
        ) {
          this.diagnostic(m.code);
          return;
        }
        if (m.kind === 'startup-error') {
          this.fail(generation, 'initialization-failed');
          return;
        }
        if (m.kind === 'ready') {
          this.phase = 'recognizing';
          this.onStartup?.ok();
          return;
        }
        if (m.kind === 'subtitle') {
          this.sessions.get(m.turnId)?.onSubtitle(m.event);
          return;
        }
        const call = this.waiting.get(m.id);
        if (!call || call.turn !== m.turnId) return;
        clearTimeout(call.timeout);
        this.waiting.delete(m.id);
        if (m.kind === 'ack') call.resolve(m.text || '');
        else {
          this.diagnostic('inference-error');
          call.reject(new Error('inference-error'));
        }
      },
    );
    this.starting = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(generation, 'startup-timeout'), 20_000);
      this.onStartup = {
        ok: () => {
          clearTimeout(timer);
          resolve();
        },
        bad: () => {
          clearTimeout(timer);
          reject(new Error('worker-unavailable'));
        },
      };
    });
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
      this.onStartup = undefined;
    }
  }
  private fail(generation: string, reason: string) {
    if (!generation || generation !== this.generation) return;
    this.diagnostic(reason);
    this.failures.push(Date.now());
    this.stop();
    this.crashed();
  }
  stop() {
    this.generation = '';
    this.retiring = false;
    this.cancelling.clear();
    const c = this.child;
    this.child = undefined;
    c?.kill('SIGKILL');
    this.onStartup?.bad();
    const calls = [...this.waiting.values()];
    this.waiting.clear();
    for (const call of calls) {
      clearTimeout(call.timeout);
      call.reject(new Error('worker-unavailable'));
    }
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const a of sessions) a.onError('worker-unavailable');
  }
  private request(operation: string, turnId: string, pcm?: Buffer): Promise<string> {
    const child = this.child,
      generation = this.generation;
    if (!child?.connected) return Promise.reject(new Error('worker-unavailable'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const failed = (reason: string) => {
        if (this.generation !== generation || !this.waiting.has(id)) return;
        if (operation !== 'cancel') return this.fail(generation, reason);
        clearTimeout(timeout);
        this.waiting.delete(id);
        reject(new Error('cancel-unconfirmed'));
      };
      const timeout = setTimeout(() => failed('ipc-timeout'), 5000);
      this.waiting.set(id, { turn: turnId, resolve, reject, timeout });
      try {
        child.send({ id, operation, turnId, pcm }, (error) => {
          if (error) failed('ipc-send');
        });
      } catch {
        failed('ipc-send');
      }
    });
  }
  async open(turn: string, onSubtitle: (e: Subtitle) => void, onError: (code: string) => void) {
    if (
      this.retiring ||
      this.cancelling.has(turn) ||
      this.sessions.has(turn) ||
      this.sessions.size + this.cancelling.size >= 2
    )
      throw new Error('busy');
    const session = { onSubtitle, onError, pending: 0 };
    this.sessions.set(turn, session);
    try {
      await this.request('open', turn);
    } catch (e) {
      this.release(turn, session);
      throw e;
    }
  }
  async push(turn: string, pcm: Buffer) {
    const a = this.sessions.get(turn);
    if (!a || !pcm.length || pcm.length > 1280 || pcm.length % 2) throw new Error('bad-frame');
    // Matches voice-stream gateway MAX_QUEUE so pre-recorded bursts on ready do not trip false overload.
    if (a.pending >= 300) {
      this.cancel(turn);
      throw new Error('overloaded');
    }
    a.pending++;
    try {
      await this.request('audio', turn, pcm);
    } finally {
      a.pending--;
    }
  }
  async finish(turn: string) {
    const session = this.sessions.get(turn);
    if (!session) throw new Error('unknown-turn');
    try {
      return await this.request('finish', turn);
    } finally {
      this.release(turn, session);
    }
  }
  private release(turn: string, session: Session) {
    if (this.sessions.get(turn) === session) this.sessions.delete(turn);
    this.recycleIfIdle();
  }
  private recycleIfIdle() {
    if (this.retiring && this.sessions.size === 0) this.fail(this.generation, 'cancel-unconfirmed');
  }
  cancel(turn: string) {
    if (!this.sessions.delete(turn)) return;
    const generation = this.generation;
    this.cancelling.add(turn);
    // Late audio/open ACKs and send callbacks from this turn cannot fail its neighbour.
    for (const [id, call] of this.waiting) {
      if (call.turn !== turn) continue;
      clearTimeout(call.timeout);
      this.waiting.delete(id);
      call.reject(new Error('turn-cancelled'));
    }
    void this.request('cancel', turn).then(
      () => {
        if (this.generation === generation) this.cancelling.delete(turn);
      },
      () => {
        if (this.generation !== generation) return;
        // The native slot may still exist. Stop admitting new users until the
        // unaffected stream finishes; a genuine global failure retains its watchdog.
        this.retiring = true;
        this.recycleIfIdle();
      },
    );
    this.recycleIfIdle();
  }
}
