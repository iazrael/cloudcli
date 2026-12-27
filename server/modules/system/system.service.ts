import path from 'node:path';

import type {
  SystemUpdateCommit,
  SystemUpdateJob,
  SystemUpdateMode,
  SystemUpdateRefusal,
  SystemUpdateStatus,
  SystemUpdateUnsupportedReason,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { parseUpdateManifest, stableVersion } from '../../../shared/updatePackage.js';

type SystemUpdateInstallStrategy = SystemUpdateJob['installStrategy'];
type SystemUpdateVersionSource = NonNullable<SystemUpdateStatus['versionSource']>;

type GitResult = { exitCode: number; stdout: string; stderr: string };

type SystemUpdateDependencies = {
  appRoot: string;
  installMode: 'git' | 'npm';
  isPlatform: boolean;
  /** PM2 app name when this server is supervised by PM2, else null. */
  pm2AppName: string | null;
  /** JSON job state shared with `scripts/self-update.mjs`. */
  statePath: string;
  /** Plain-text log the updater appends to. */
  logPath: string;
  runGit(args: string[], cwd?: string): Promise<GitResult>;
  readTextFile(filePath: string): string | null;
  /** Whether a file or directory exists; used to validate the deploy source repository. */
  pathExists(filePath: string): boolean;
  /** Source checkout a `fixed-runtime` deploy builds from (`CLOUDCLI_SOURCE_REPO`); null on installs without one. */
  repoRoot: string | null;
  /** A persistent path inside a directory replaced by deployment blocks source builds too. */
  dataConflict?: string | null;
  writeTextFile(filePath: string, content: string): void;
  isProcessAlive(pid: number): boolean;
  /** Claims this installation for one update; false while another one holds it. Must be synchronous. */
  claimUpdateLock(): boolean;
  /** Gives the claim back unless the updater has taken it over. */
  releaseUpdateLock(): void;
  /** Starts the detached updater carried by this installation; it takes over the job state from here. */
  launchUpdater(mode: SystemUpdateMode, installStrategy: SystemUpdateInstallStrategy, target: string): void;
  npm?: {
    strategy: 'fixed-runtime' | 'npm-global';
    current: string;
    latest(): Promise<string>;
  };
  manualInstall?: 'npm' | 'npx';
  now(): Date;
};

/** The job as persisted: the public job shape plus the runner's pid, without the log tail. */
type PersistedJob = Omit<SystemUpdateJob, 'logTail' | 'installStrategy'> & {
  installStrategy?: SystemUpdateInstallStrategy;
  pid: number | null;
};

type StatusDraft = Omit<SystemUpdateStatus, 'canStart' | 'blockReason' | 'job'> & {
  job?: SystemUpdateJob | null;
};

/** The UI polls every 30 minutes; fetching a little more eagerly keeps a poll from ever hitting a stale cache. */
const FETCH_INTERVAL_MS = 25 * 60 * 1000;
/** How long a queued job may wait for the runner to record its pid before it counts as lost. */
const LAUNCH_GRACE_MS = 60 * 1000;
const MAX_LISTED_COMMITS = 30;
const MAX_LISTED_DIRTY_FILES = 20;
const LOG_TAIL_LINES = 40;

/**
 * The commit the build under `appRoot` was made from, or null when it predates
 * build-info. Read once at startup, because an update replaces the file while
 * the old server still runs. Used by the server entrypoint, whose `/health`
 * answer tells the updater which build came up, and by the service below.
 */
export function readBuiltCommit(appRoot: string, readTextFile: (filePath: string) => string | null): string | null {
  const raw = readTextFile(path.join(appRoot, 'dist', 'build-info.json'));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { commit?: unknown };
    return typeof parsed.commit === 'string' && parsed.commit ? parsed.commit : null;
  } catch (error) {
    console.warn(`[SystemUpdate] Invalid build metadata: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function inferStrategyFromMode(mode: SystemUpdateMode): SystemUpdateInstallStrategy {
  return mode === 'deploy' ? 'fixed-runtime' : 'git-checkout';
}

/** Parses `git log --format=%h%x09%s` output into the public commit list. */
function parseCommitLog(output: string): SystemUpdateCommit[] {
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash, ...subject] = line.split('\t');
    return { hash, subject: subject.join('\t') };
  });
}

function resolveBlockReason(
  draft: Omit<StatusDraft, 'job'>,
  job: SystemUpdateJob | null,
): SystemUpdateRefusal | null {
  if (!draft.supported) return draft.reason ?? 'not-configured';
  if (job && (job.state === 'running' || job.state === 'restarting')) {
    return 'already-running';
  }
  if (draft.installStrategy === 'git-checkout' && draft.diverged) {
    return 'diverged';
  }
  // A fixed-runtime deploy builds the source repository as-is (uncommitted
  // changes only warn); only in-place git-checkout updates are blocked by a
  // dirty working tree when an update would otherwise run.
  if (
    draft.installStrategy === 'git-checkout'
    && draft.availableMode !== null
    && draft.dirtyFiles.length > 0
  ) {
    return 'dirty';
  }
  if (!draft.availableMode || (draft.availableMode !== 'npm' && !draft.headCommit)) {
    return 'up-to-date';
  }
  return null;
}

function refusalMessageFor(status: SystemUpdateStatus, code: SystemUpdateRefusal): string {
  switch (code) {
    case 'already-running':
      return 'An update is already running.';
    case 'dirty':
      return 'The checkout has uncommitted changes; commit or stash them first.';
    case 'diverged':
      return `Local commits and ${status.upstream ?? 'upstream'} have diverged; a fast-forward is impossible.`;
    case 'up-to-date':
      return 'Already up to date.';
    default:
      return status.statusError
        ? `This installation cannot update itself (${code}): ${status.statusError}`
        : `This installation cannot update itself (${code}).`;
  }
}

/**
 * Creates the self-update planner and job coordinator used by the system module:
 * it inspects the running installation (`git-checkout` or `fixed-runtime`),
 * decides the update plan (`installStrategy`, `versionSource`, `availableMode`,
 * `canStart`, `blockReason`, `statusError`), and hands a confirmed update to
 * this installation's detached `scripts/self-update.mjs` runner.
 * The runner alone decides and records the outcome; this service only steps in
 * for a runner that died without one.
 */
export function createSystemUpdateService(dependencies: SystemUpdateDependencies) {
  const builtCommit = readBuiltCommit(dependencies.appRoot, dependencies.readTextFile);
  let lastFetchedAt: Date | null = null;
  let fetchError: string | null = null;
  let inflightFetch: Promise<void> | null = null;

  function readJob(): PersistedJob | null {
    const raw = dependencies.readTextFile(dependencies.statePath);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PersistedJob;
    } catch (error) {
      console.warn(`[SystemUpdate] Invalid job state: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  function writeJob(job: PersistedJob): void {
    dependencies.writeTextFile(dependencies.statePath, JSON.stringify(job, null, 2));
  }

  function failJob(job: PersistedJob, error: string): PersistedJob {
    const failed: PersistedJob = {
      ...job,
      state: 'failed',
      step: null,
      error,
      finishedAt: dependencies.now().toISOString(),
    };
    writeJob(failed);
    return failed;
  }

  // A runner that died without recording an outcome would otherwise block
  // every later update behind a job that never finishes. After the restart that
  // is a failure too, even when this server runs the target build: nothing
  // confirmed that it stays up, and the process list was not saved.
  function currentJob(): PersistedJob | null {
    const job = readJob();
    if (!job || (job.state !== 'running' && job.state !== 'restarting')) return job;
    if (job.pid !== null) {
      if (dependencies.isProcessAlive(job.pid)) return job;
      return failJob(job, job.state === 'restarting'
        ? `The updater stopped before it could confirm the restarted server, which runs build ${builtCommit ?? 'unknown'}.`
        : 'The updater exited without reporting a result. See the log below.');
    }
    const queuedFor = dependencies.now().getTime() - Date.parse(job.startedAt);
    if (queuedFor <= LAUNCH_GRACE_MS) return job;
    dependencies.releaseUpdateLock();
    return failJob(job, 'The updater never started.');
  }

  function readLogTail(): string[] {
    const raw = dependencies.readTextFile(dependencies.logPath);
    if (!raw) return [];
    return raw.split(/\r?\n/).filter(Boolean).slice(-LOG_TAIL_LINES);
  }

  function toPublicJob(job: PersistedJob | null): SystemUpdateJob | null {
    if (!job) return null;
    const { pid: _pid, installStrategy, ...publicJob } = job;
    return {
      ...publicJob,
      installStrategy: installStrategy ?? inferStrategyFromMode(job.mode),
      logTail: readLogTail(),
    };
  }

  function finalizeStatus(draft: StatusDraft): SystemUpdateStatus {
    const job = draft.job === undefined ? toPublicJob(currentJob()) : draft.job;
    const blockReason = resolveBlockReason(draft, job);
    return {
      ...draft,
      canStart: blockReason === null,
      blockReason,
      job,
    };
  }

  function emptyStatusDraft(
    reason: SystemUpdateUnsupportedReason,
    installStrategy: SystemUpdateInstallStrategy | null,
  ): Omit<StatusDraft, 'job'> {
    return {
      supported: false,
      reason,
      installStrategy,
      versionSource: null,
      statusError: null,
      branch: null,
      upstream: null,
      headCommit: null,
      remoteCommit: null,
      builtCommit,
      behind: 0,
      ahead: 0,
      commits: [],
      dirtyFiles: [],
      availableMode: null,
      diverged: false,
      lastFetchedAt: null,
      fetchError: null,
      deployConfigured: false,
      repoVersion: null,
    };
  }

  async function git(args: string[], cwd?: string): Promise<string | null> {
    const result = await dependencies.runGit(args, cwd);
    if (result.exitCode !== 0) {
      if (args.includes('--symbolic-full-name')) return null;
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new AppError(`Git check failed (git ${args[0]}): ${detail}`, {
        code: 'GIT_CHECK_FAILED',
        statusCode: 503,
      });
    }
    return args[0] === 'status' ? result.stdout : result.stdout.trim();
  }

  async function fetchIfStale(force: boolean): Promise<void> {
    const stale = !lastFetchedAt || dependencies.now().getTime() - lastFetchedAt.getTime() >= FETCH_INTERVAL_MS;
    if (!force && !stale) return;
    // Concurrent status requests share one fetch instead of racing on the same refs.
    inflightFetch ??= (async () => {
      const result = await dependencies.runGit(['fetch', '--quiet']);
      lastFetchedAt = dependencies.now();
      fetchError = result.exitCode === 0 ? null : (result.stderr.trim() || `git fetch exited with code ${result.exitCode}`);
    })().finally(() => {
      inflightFetch = null;
    });
    await inflightFetch;
  }

  function getStatus({ refresh = false }: { refresh?: boolean } = {}): Promise<SystemUpdateStatus> {
    if (dependencies.isPlatform) {
      return Promise.resolve(finalizeStatus(emptyStatusDraft('platform', null)));
    }
    if (dependencies.installMode === 'git') {
      return getGitCheckoutUpdateStatus({ refresh });
    }
    if (!dependencies.repoRoot && dependencies.npm) return getNpmStatus(dependencies.npm, refresh);
    return getFixedRuntimeUpdateStatus();
  }

  let npmLookup: Promise<string> | undefined;
  let npmCheckedAt = 0;

  async function getNpmStatus(npm: NonNullable<SystemUpdateDependencies['npm']>, refresh: boolean) {
    const base = emptyStatusDraft('registry-unavailable', npm.strategy);
    const now = dependencies.now().getTime();
    if (!npmLookup || refresh || now - npmCheckedAt > FETCH_INTERVAL_MS) {
      npmCheckedAt = now;
      npmLookup = npm.latest();
    }
    try {
      const version = await npmLookup;
      if (!stableVersion(version) || !stableVersion(npm.current)) throw new Error('Expected stable npm versions');
      const available = version.localeCompare(npm.current, 'en', { numeric: true }) > 0;
      return finalizeStatus({
        ...base, supported: true, reason: null, npmVersion: version,
        versionSource: available ? 'npm' : null, availableMode: available ? 'npm' : null,
      });
    } catch (error) {
      npmLookup = undefined;
      return finalizeStatus({
        ...base, statusError: error instanceof Error ? error.message : String(error),
        manualInstall: dependencies.manualInstall,
      });
    }
  }

  /** Plans an in-place update (`git-checkout` strategy) against upstream and the running build. */
  async function getGitCheckoutUpdateStatus({ refresh = false }: { refresh?: boolean }): Promise<SystemUpdateStatus> {
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (!upstream) {
      return finalizeStatus({ ...emptyStatusDraft('no-upstream', 'git-checkout'), branch });
    }

    await fetchIfStale(refresh);

    const headCommit = await git(['rev-parse', 'HEAD']);
    const remoteCommit = await git(['rev-parse', '@{u}']);
    const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
    if (!branch || !headCommit || !remoteCommit || !counts || !/^\d+\s+\d+$/.test(counts)) {
      throw new AppError('Git check failed (invalid revision data).', { code: 'GIT_CHECK_FAILED', statusCode: 503 });
    }
    const [ahead, behind] = counts.split(/\s+/).map(Number);

    const commits: SystemUpdateCommit[] = behind > 0
      ? parseCommitLog((await git(['log', '--format=%h%x09%s', `-n${MAX_LISTED_COMMITS}`, 'HEAD..@{u}'])) ?? '')
      : [];

    const diverged = ahead > 0 && behind > 0;
    const versionSource: SystemUpdateVersionSource | null = diverged
      ? null
      : behind > 0
        ? 'upstream'
        : builtCommit && headCommit && builtCommit !== headCommit
          ? 'local-head'
          : null;
    const availableMode: SystemUpdateMode | null = versionSource === 'upstream'
      ? 'pull'
      : versionSource === 'local-head'
        ? 'rebuild'
        : null;

    const reason: SystemUpdateUnsupportedReason | null = dependencies.pm2AppName ? null : 'not-pm2';
    return finalizeStatus({
      supported: reason === null,
      reason,
      installStrategy: 'git-checkout',
      versionSource,
      statusError: null,
      branch,
      upstream,
      headCommit,
      remoteCommit,
      builtCommit,
      behind,
      ahead,
      commits,
      dirtyFiles: await listDirtyFiles(),
      availableMode,
      diverged,
      lastFetchedAt: lastFetchedAt?.toISOString() ?? null,
      fetchError,
      deployConfigured: false,
      repoVersion: null,
    });
  }

  /**
   * Plans a fixed-runtime update (`fixed-runtime` strategy) from the configured
   * source repository (`CLOUDCLI_SOURCE_REPO`). A configured-but-invalid
   * repository stays visible (`deployConfigured: true`) with `statusError`
   * populated so the operator sees the exact cause instead of a silent hide or
   * a false "up to date" message.
   */
  async function getFixedRuntimeUpdateStatus(): Promise<SystemUpdateStatus> {
    const repoRoot = dependencies.repoRoot;
    if (repoRoot && dependencies.dataConflict) {
      return finalizeStatus({
        ...emptyStatusDraft('repo-invalid', 'fixed-runtime'), deployConfigured: true,
        statusError: `${dependencies.dataConflict} must be outside the runtime directories before deployment.`,
      });
    }
    if (!repoRoot) {
      return finalizeStatus({ ...emptyStatusDraft('not-configured', null), manualInstall: dependencies.manualInstall });
    }

    const invalidRepo = (statusError: string) => finalizeStatus({
      ...emptyStatusDraft('repo-invalid', 'fixed-runtime'), deployConfigured: true, statusError,
    });
    const missingEntries = ['.git', 'package.json'].filter(
      (entry) => !dependencies.pathExists(path.join(repoRoot, entry)),
    );
    if (missingEntries.length > 0) {
      return invalidRepo(`Source repository ${repoRoot} is missing ${missingEntries.join(', ')}.`);
    }

    const packageMetadata = readRepoPackageMetadata(repoRoot);
    if (!packageMetadata.ok) {
      return invalidRepo(packageMetadata.error);
    }

    let branch: string | null;
    let headCommit: string | null;
    let dirtyFiles: string[];
    try {
      branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
      headCommit = await git(['rev-parse', 'HEAD'], repoRoot);
      dirtyFiles = await listDirtyFiles(repoRoot);
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'GIT_CHECK_FAILED')) {
        throw error;
      }
      console.warn(`[SystemUpdate] Source repository check failed: ${error.message}`);
      return invalidRepo(error.message);
    }

    if (!branch || !headCommit) {
      return invalidRepo(`Source repository ${repoRoot} returned incomplete git revision metadata.`);
    }

    // Any commit difference — upgrading, rolling back to an older commit, or
    // bootstrapping a runtime without `dist/build-info.json` (`builtCommit === null`)
    // — makes the source repository deployable.
    const hasDifferentCommit = builtCommit !== headCommit;

    // What the deploy would bring, newest first (capped), for the update
    // dialog. A `builtCommit` absent from the source repository's history
    // (re-clone, registry build) fails the range and degrades to an empty
    // list; a rollback (the running build ahead of the checkout) lists nothing.
    let behind = 0;
    let commits: SystemUpdateCommit[] = [];
    let compareUrl: string | null = null;
    if (hasDifferentCommit && builtCommit) {
      try {
        const count = await git(['rev-list', '--count', `${builtCommit}..HEAD`], repoRoot);
        behind = count ? Number(count) : 0;
        commits = behind > 0
          ? parseCommitLog((await git(['log', '--format=%h%x09%s', `-n${MAX_LISTED_COMMITS}`, `${builtCommit}..HEAD`], repoRoot)) ?? '')
          : [];
        compareUrl = behind > 0 ? await githubCompareUrl(builtCommit, headCommit, repoRoot) : null;
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'GIT_CHECK_FAILED')) throw error;
        console.warn(`[SystemUpdate] Cannot list incoming deploy commits: ${error.message}`);
      }
    }

    const reason: SystemUpdateUnsupportedReason | null = dependencies.pm2AppName ? null : 'not-pm2';
    return finalizeStatus({
      supported: reason === null,
      reason,
      installStrategy: 'fixed-runtime',
      versionSource: hasDifferentCommit ? 'local-head' : null,
      statusError: null,
      branch,
      upstream: null,
      headCommit,
      remoteCommit: null,
      builtCommit,
      behind,
      ahead: 0,
      commits,
      dirtyFiles,
      availableMode: hasDifferentCommit ? 'deploy' : null,
      diverged: false,
      lastFetchedAt: null,
      fetchError: null,
      deployConfigured: true,
      repoVersion: packageMetadata.version,
      ...(compareUrl ? { compareUrl } : {}),
    });
  }

  /** Tracked files with uncommitted changes; untracked files never block or matter. */
  async function listDirtyFiles(cwd = dependencies.appRoot): Promise<SystemUpdateStatus['dirtyFiles']> {
    return ((await git(['status', '--porcelain', '--untracked-files=no'], cwd)) ?? '')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3))
      .slice(0, MAX_LISTED_DIRTY_FILES);
  }

  /**
   * GitHub compare URL for a range in a repository, or null when its origin is
   * not GitHub. Reads the remote with `runGit` so a missing origin stays null
   * instead of failing the status.
   */
  async function githubCompareUrl(from: string, to: string, cwd: string): Promise<string | null> {
    const result = await dependencies.runGit(['remote', 'get-url', 'origin'], cwd);
    const match = result.exitCode === 0 ? result.stdout.trim().match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/) : null;
    return match
      ? `https://github.com/${match[1]}/${match[2]}/compare/${from.slice(0, 7)}...${to.slice(0, 7)}`
      : null;
  }

  /**
   * Parses and validates the source repository's `package.json` during status
   * probing so a corrupt or unreadable manifest blocks deploying up front with
   * `repo-invalid` instead of crashing the detached runner after start.
   */
  function readRepoPackageMetadata(
    repoRoot: string,
  ): { ok: true; version: string | null } | { ok: false; error: string } {
    const packageJsonPath = path.join(repoRoot, 'package.json');
    const raw = dependencies.readTextFile(packageJsonPath);
    if (raw === null) {
      return { ok: false, error: `Cannot read ${packageJsonPath}.` };
    }
    try {
      const record = parseUpdateManifest(raw);
      const version = typeof record.version === 'string' && record.version.trim()
        ? record.version.trim()
        : null;
      return { ok: true, version };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[SystemUpdate] Invalid source repository package.json (${packageJsonPath}): ${detail}`);
      return { ok: false, error: `Invalid package.json in ${repoRoot}: ${detail}` };
    }
  }

  function refuse(code: SystemUpdateRefusal, message: string): never {
    throw new AppError(message, { code, statusCode: 409 });
  }

  async function startUpdate(expectedTarget?: string): Promise<{
    jobId: string;
    mode: SystemUpdateMode;
    installStrategy: SystemUpdateInstallStrategy;
  }> {
    // A job whose updater never started still holds the claim until it is read.
    currentJob();
    // Claimed before anything is awaited: two requests that both looked at the
    // recorded job first would both find none and start two updaters.
    if (!dependencies.claimUpdateLock()) {
      refuse('already-running', 'An update is already running.');
    }
    try {
      return await launchClaimedUpdate(expectedTarget);
    } catch (error) {
      dependencies.releaseUpdateLock();
      throw error;
    }
  }

  async function launchClaimedUpdate(expectedTarget?: string): Promise<{
    jobId: string;
    mode: SystemUpdateMode;
    installStrategy: SystemUpdateInstallStrategy;
  }> {
    const status = await getStatus({ refresh: true });
    if (status.blockReason) {
      refuse(status.blockReason, refusalMessageFor(status, status.blockReason));
    }
    const target = status.availableMode === 'npm' ? status.npmVersion
      : status.availableMode === 'pull' ? status.remoteCommit : status.headCommit;
    if ((expectedTarget !== undefined || status.availableMode === 'npm') && expectedTarget !== target) {
      refuse('target-changed', 'The update target changed. Check again before confirming.');
    }
    if (!status.canStart || !status.availableMode || !status.installStrategy || !target) {
      refuse('up-to-date', 'Already up to date.');
    }

    const startedAt = dependencies.now();
    // A fixed-runtime install is currently running `builtCommit` and deploying
    // `status.headCommit` from the source checkout; a git-checkout update
    // starts from its own checkout HEAD and resolves targetCommit after fetch/build.
    const fromCommit = status.installStrategy !== 'git-checkout'
      ? (status.builtCommit ?? 'unknown')
      : status.headCommit ?? 'unknown';
    const targetCommit = status.installStrategy === 'fixed-runtime' ? status.headCommit : null;

    const job: PersistedJob = {
      id: `${startedAt.getTime()}`,
      mode: status.availableMode,
      installStrategy: status.installStrategy,
      state: 'running',
      step: 'queued',
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      fromCommit,
      targetCommit,
      ...(status.availableMode === 'npm' ? { targetVersion: target } : {}),
      error: null,
      pid: null,
    };
    // Written before launching so a status poll right after this request
    // already sees the job, and a second click is refused.
    writeJob(job);
    dependencies.writeTextFile(dependencies.logPath, '');
    try {
      dependencies.launchUpdater(job.mode, status.installStrategy, target);
    } catch (error) {
      failJob(job, `Could not start the updater: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    return { jobId: job.id, mode: job.mode, installStrategy: status.installStrategy };
  }

  return { getStatus, startUpdate };
}

/** Answer for installs that cannot update themselves; legacy web clients expect a printable error string. */
export const SYSTEM_UPDATE_DISABLED = {
  success: false,
  error: 'Web updates are disabled. Update CloudCLI on the server.',
} as const;
