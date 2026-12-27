import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { AppError } from '@/shared/utils.js';

import { createSystemUpdateService } from '../system.service.js';

type SystemUpdateDependencies = Parameters<typeof createSystemUpdateService>[0];

const APP_ROOT = '/app/cloudcli';
const STATE_PATH = '/home/u/.cloudcli/update-state.json';
const LOG_PATH = '/home/u/.cloudcli/update.log';
const BUILD_INFO_PATH = path.join(APP_ROOT, 'dist', 'build-info.json');
const REPO_ROOT = '/home/u/workspaces/cloudcli';
const REPO_PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');

type Harness = {
  dependencies: SystemUpdateDependencies;
  files: Map<string, string>;
  /** Paths `pathExists` answers true for (directories and scripts of the source repository). */
  paths: Set<string>;
  gitCalls: string[];
  /** The cwd of the last git call; deploy status reads the source repository. */
  gitState: { lastCwd: string | undefined };
  launched: string[];
  lock: { held: boolean };
};

/**
 * A checkout on `main` tracking `myfork/main`, answering git from a table keyed
 * by the joined arguments. Anything missing from the table exits non-zero.
 */
function createHarness({
  git = {},
  files = {},
  overrides = {},
}: {
  git?: Record<string, string | null>;
  files?: Record<string, string>;
  overrides?: Partial<SystemUpdateDependencies>;
} = {}): Harness {
  const gitTable: Record<string, string | null> = {
    'rev-parse --abbrev-ref HEAD': 'main',
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': 'myfork/main',
    'fetch --quiet': '',
    'rev-parse HEAD': 'aaaa',
    'rev-parse @{u}': 'aaaa',
    'rev-list --left-right --count HEAD...@{u}': '0\t0',
    'status --porcelain --untracked-files=no': '',
    ...git,
  };
  const fileMap = new Map(Object.entries({
    [BUILD_INFO_PATH]: JSON.stringify({ commit: 'aaaa', dirty: false }),
    [REPO_PACKAGE_JSON]: JSON.stringify({ version: '2.40.0' }),
    ...files,
  }));
  const paths = new Set([
    path.join(REPO_ROOT, '.git'),
    REPO_PACKAGE_JSON,
  ]);
  const gitCalls: string[] = [];
  const gitState = { lastCwd: undefined as string | undefined };
  const launched: string[] = [];
  const lock = { held: false };

  const dependencies: SystemUpdateDependencies = {
    appRoot: APP_ROOT,
    installMode: 'git',
    isPlatform: false,
    pm2AppName: 'cloudcli',
    statePath: STATE_PATH,
    logPath: LOG_PATH,
    repoRoot: null,
    pathExists: (filePath) => paths.has(filePath) || fileMap.has(filePath),
    runGit: async (args, cwd) => {
      const key = args.join(' ');
      gitCalls.push(key);
      gitState.lastCwd = cwd;
      const stdout = gitTable[key];
      return stdout === undefined || stdout === null
        ? { exitCode: 1, stdout: '', stderr: `no answer for git ${key}` }
        : { exitCode: 0, stdout, stderr: '' };
    },
    readTextFile: (filePath) => fileMap.get(filePath) ?? null,
    writeTextFile: (filePath, content) => {
      fileMap.set(filePath, content);
    },
    isProcessAlive: () => true,
    claimUpdateLock: () => {
      const claimed = !lock.held;
      lock.held = true;
      return claimed;
    },
    releaseUpdateLock: () => {
      lock.held = false;
    },
    launchUpdater: (mode, installStrategy) => {
      launched.push(`${mode}:${installStrategy}`);
    },
    now: () => new Date('2026-09-24T12:00:00Z'),
    ...overrides,
  };

  return { dependencies, files: fileMap, paths, gitCalls, gitState, launched, lock };
}

function readState(harness: Harness) {
  return JSON.parse(harness.files.get(STATE_PATH) ?? 'null');
}

async function assertRefused(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, 409);
    return true;
  });
}

test('a checkout behind its upstream offers a pull and lists the incoming commits', async () => {
  const harness = createHarness({
    git: {
      'rev-parse @{u}': 'cccc',
      'rev-list --left-right --count HEAD...@{u}': '0\t2',
      'log --format=%h%x09%s -n30 HEAD..@{u}': 'cccc\tfeat: second\nbbbb\tfix: first',
    },
  });
  const service = createSystemUpdateService(harness.dependencies);

  const status = await service.getStatus();

  assert.equal(status.supported, true);
  assert.equal(status.installStrategy, 'git-checkout');
  assert.equal(status.versionSource, 'upstream');
  assert.equal(status.canStart, true);
  assert.equal(status.blockReason, null);
  assert.equal(status.upstream, 'myfork/main');
  assert.equal(status.behind, 2);
  assert.equal(status.availableMode, 'pull');
  assert.deepEqual(status.commits, [
    { hash: 'cccc', subject: 'feat: second' },
    { hash: 'bbbb', subject: 'fix: first' },
  ]);
});

test('a checkout whose HEAD moved past the running build offers a rebuild', async () => {
  // The machine the commits were made on: nothing to pull, but the server
  // still runs the build from before them.
  const harness = createHarness({
    git: { 'rev-parse HEAD': 'dddd', 'rev-parse @{u}': 'dddd' },
  });
  const service = createSystemUpdateService(harness.dependencies);

  const status = await service.getStatus();

  assert.equal(status.builtCommit, 'aaaa');
  assert.equal(status.availableMode, 'rebuild');
});

test('an up-to-date checkout running its own HEAD offers nothing', async () => {
  const service = createSystemUpdateService(createHarness().dependencies);

  const status = await service.getStatus();

  assert.equal(status.availableMode, null);
});

test('a build without build-info never claims a rebuild is needed', async () => {
  const harness = createHarness({ git: { 'rev-parse HEAD': 'dddd', 'rev-parse @{u}': 'dddd' } });
  harness.files.delete(BUILD_INFO_PATH);
  const service = createSystemUpdateService(harness.dependencies);

  assert.equal((await service.getStatus()).availableMode, null);
});

test('diverged history offers nothing and is reported as such', async () => {
  const harness = createHarness({
    git: {
      'rev-parse @{u}': 'cccc',
      'rev-list --left-right --count HEAD...@{u}': '1\t2',
      'log --format=%h%x09%s -n30 HEAD..@{u}': 'cccc\tx',
    },
  });
  const status = await createSystemUpdateService(harness.dependencies).getStatus();

  assert.equal(status.diverged, true);
  assert.equal(status.availableMode, null);
});

test('installs that cannot update themselves say why', async () => {
  const npm = await createSystemUpdateService(
    createHarness({ overrides: { installMode: 'npm' } }).dependencies,
  ).getStatus();
  assert.equal(npm.supported, false);
  assert.equal(npm.reason, 'not-configured');
  assert.equal(npm.deployConfigured, false);

  const platform = await createSystemUpdateService(
    createHarness({ overrides: { isPlatform: true } }).dependencies,
  ).getStatus();
  assert.equal(platform.reason, 'platform');

  const noUpstream = await createSystemUpdateService(
    createHarness({ git: { 'rev-parse --abbrev-ref --symbolic-full-name @{u}': null } }).dependencies,
  ).getStatus();
  assert.equal(noUpstream.reason, 'no-upstream');
  assert.equal(noUpstream.branch, 'main');

  // Without PM2 nothing could bring the server back, but the status is still shown.
  const unsupervised = await createSystemUpdateService(
    createHarness({ overrides: { pm2AppName: null } }).dependencies,
  ).getStatus();
  assert.equal(unsupervised.supported, false);
  assert.equal(unsupervised.reason, 'not-pm2');
  assert.equal(unsupervised.upstream, 'myfork/main');
});

test('fetches are throttled unless a refresh is forced', async () => {
  const harness = createHarness();
  const service = createSystemUpdateService(harness.dependencies);

  await service.getStatus();
  await service.getStatus();
  await service.getStatus({ refresh: true });

  assert.equal(harness.gitCalls.filter((call) => call === 'fetch --quiet').length, 2);
});

test('a failed fetch is surfaced without failing the status', async () => {
  const harness = createHarness({ git: { 'fetch --quiet': null } });
  const status = await createSystemUpdateService(harness.dependencies).getStatus();

  assert.match(status.fetchError ?? '', /no answer for git fetch/);
  assert.equal(status.supported, true);
});

test('starting an update records the job before launching the runner', async () => {
  const harness = createHarness({
    git: {
      'rev-parse @{u}': 'cccc',
      'rev-list --left-right --count HEAD...@{u}': '0\t1',
      'log --format=%h%x09%s -n30 HEAD..@{u}': 'cccc\tfeat: x',
    },
    files: { [LOG_PATH]: 'old run\n' },
  });
  const service = createSystemUpdateService(harness.dependencies);

  const result = await service.startUpdate();

  assert.equal(result.mode, 'pull');
  assert.equal(result.installStrategy, 'git-checkout');
  assert.deepEqual(harness.launched, ['pull:git-checkout']);
  const state = readState(harness);
  assert.equal(state.state, 'running');
  assert.equal(state.installStrategy, 'git-checkout');
  assert.equal(state.fromCommit, 'aaaa');
  assert.equal(state.pid, null);
  assert.equal(harness.files.get(LOG_PATH), '');

  // The recorded job refuses a second click while the runner works.
  await assertRefused(service.startUpdate(), 'already-running');
});

test('two requests at once start one update', async () => {
  const harness = createHarness({ git: { 'rev-parse HEAD': 'dddd', 'rev-parse @{u}': 'dddd' } });
  const service = createSystemUpdateService(harness.dependencies);

  const results = await Promise.allSettled([service.startUpdate(), service.startUpdate()]);

  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.deepEqual(harness.launched, ['rebuild:git-checkout']);
  assert.equal(harness.lock.held, true, 'the updater takes the claim over');
});

test('a refused or failed start gives the claim back', async () => {
  const upToDate = createHarness();
  await assertRefused(createSystemUpdateService(upToDate.dependencies).startUpdate(), 'up-to-date');
  assert.equal(upToDate.lock.held, false);

  // An updater that never started cannot give it back itself.
  const lost = createHarness({
    git: { 'rev-parse HEAD': 'dddd', 'rev-parse @{u}': 'dddd' },
    files: { [STATE_PATH]: JSON.stringify({ id: '1', mode: 'rebuild', state: 'running', pid: null, startedAt: '2026-09-24T11:50:00Z' }) },
  });
  lost.lock.held = true;
  await createSystemUpdateService(lost.dependencies).startUpdate();
  assert.deepEqual(lost.launched, ['rebuild:git-checkout']);
});

test('a dirty checkout, diverged history or nothing to do refuse to start', async () => {
  await assertRefused(
    createSystemUpdateService(createHarness({
      git: {
        'rev-parse HEAD': 'dddd',
        'status --porcelain --untracked-files=no': ' M server/index.ts',
      },
    }).dependencies).startUpdate(),
    'dirty',
  );

  await assertRefused(
    createSystemUpdateService(createHarness({
      git: {
        'rev-list --left-right --count HEAD...@{u}': '1\t1',
        'log --format=%h%x09%s -n30 HEAD..@{u}': 'cccc\tx',
      },
    }).dependencies).startUpdate(),
    'diverged',
  );

  await assertRefused(createSystemUpdateService(createHarness().dependencies).startUpdate(), 'up-to-date');

  await assertRefused(
    createSystemUpdateService(createHarness({ overrides: { pm2AppName: null } }).dependencies).startUpdate(),
    'not-pm2',
  );
});

test('a launcher that cannot spawn fails the job instead of leaving it running', async () => {
  const harness = createHarness({
    git: { 'rev-parse HEAD': 'dddd', 'rev-parse @{u}': 'dddd' },
    overrides: {
      launchUpdater: () => {
        throw new Error('spawn ENOENT');
      },
    },
  });

  await assert.rejects(createSystemUpdateService(harness.dependencies).startUpdate(), /spawn ENOENT/);
  assert.equal(readState(harness).state, 'failed');
  assert.equal(harness.lock.held, false);
});

test('a server that starts leaves the outcome of a restart to the updater', async () => {
  const job = { id: '1', state: 'restarting', targetCommit: 'aaaa', pid: 5, startedAt: '2026-09-24T11:59:00Z' };
  const harness = createHarness({ files: { [STATE_PATH]: JSON.stringify(job) } });

  const status = await createSystemUpdateService(harness.dependencies).getStatus();

  // The build matches, but nothing has confirmed yet that the server stays up.
  assert.equal(status.job?.state, 'restarting');
  assert.deepEqual(readState(harness), job);
});

test('an updater that died during the restart does not block the next update', async () => {
  const harness = createHarness({
    git: { 'rev-parse HEAD': 'dddd', 'rev-parse @{u}': 'dddd' },
    files: { [STATE_PATH]: JSON.stringify({ id: '1', state: 'restarting', targetCommit: 'aaaa', pid: 42, startedAt: '2026-09-24T11:59:00Z' }) },
    overrides: { isProcessAlive: () => false },
  });
  const service = createSystemUpdateService(harness.dependencies);

  const { job } = await service.getStatus();
  assert.equal(job?.state, 'failed', 'the matching build alone is no success');
  assert.match(job?.error ?? '', /before it could confirm.*aaaa/);

  await service.startUpdate();
  assert.deepEqual(harness.launched, ['rebuild:git-checkout']);
});

test('a runner that died mid-update no longer blocks the next one', async () => {
  const harness = createHarness({
    files: {
      [STATE_PATH]: JSON.stringify({ id: '1', state: 'running', pid: 42, startedAt: '2026-09-24T11:59:00Z' }),
      [LOG_PATH]: 'line one\nline two\n',
    },
    overrides: { isProcessAlive: () => false },
  });

  const status = await createSystemUpdateService(harness.dependencies).getStatus();

  assert.equal(status.job?.state, 'failed');
  assert.deepEqual(status.job?.logTail, ['line one', 'line two']);
  assert.equal('pid' in (status.job ?? {}), false);
});

test('a job the runner never picked up expires after the launch grace period', async () => {
  const fresh = createHarness({
    files: { [STATE_PATH]: JSON.stringify({ id: '1', state: 'running', pid: null, startedAt: '2026-09-24T11:59:30Z' }) },
  });
  assert.equal((await createSystemUpdateService(fresh.dependencies).getStatus()).job?.state, 'running');

  const lost = createHarness({
    files: { [STATE_PATH]: JSON.stringify({ id: '1', state: 'running', pid: null, startedAt: '2026-09-24T11:50:00Z' }) },
  });
  assert.equal((await createSystemUpdateService(lost.dependencies).getStatus()).job?.state, 'failed');
});

test('update preserves the first unstaged filename', async () => {
  const harness = createHarness({ git: { 'status --porcelain --untracked-files=no': ' M server/index.ts\n' } });
  assert.deepEqual((await createSystemUpdateService(harness.dependencies).getStatus()).dirtyFiles, ['server/index.ts']);
});

test('unverified git checks block the update before launching the runner', async () => {
  for (const check of ['status --porcelain --untracked-files=no', 'rev-list --left-right --count HEAD...@{u}']) {
    const harness = createHarness({ git: { 'rev-parse HEAD': 'dddd', [check]: null } });
    await assert.rejects(createSystemUpdateService(harness.dependencies).startUpdate(), /git check failed/i);
    assert.deepEqual(harness.launched, []);
  }
});

test('an npm install with a deployable source repository offers a deploy', async () => {
  const harness = createHarness({
    git: {
      'rev-parse HEAD': 'eeee',
      'status --porcelain --untracked-files=no': ' M src/app.ts',
      'rev-list --count aaaa..HEAD': '2',
      'log --format=%h%x09%s -n30 aaaa..HEAD': 'eeee\tfix: newest\nbbbb\tfeat: older',
      'remote get-url origin': 'git@github.com:iazrael/cloudcli.git',
    },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const service = createSystemUpdateService(harness.dependencies);

  const status = await service.getStatus();

  assert.equal(status.supported, true);
  assert.equal(status.installStrategy, 'fixed-runtime');
  assert.equal(status.versionSource, 'local-head');
  assert.equal(status.canStart, true);
  assert.equal(status.blockReason, null);
  assert.equal(status.availableMode, 'deploy');
  assert.equal(status.deployConfigured, true);
  assert.equal(status.repoVersion, '2.40.0');
  assert.equal(status.headCommit, 'eeee');
  assert.equal(status.branch, 'main');
  assert.equal(status.upstream, null);
  assert.equal(status.behind, 2);
  assert.deepEqual(status.commits, [
    { hash: 'eeee', subject: 'fix: newest' },
    { hash: 'bbbb', subject: 'feat: older' },
  ]);
  assert.equal(status.compareUrl, 'https://github.com/iazrael/cloudcli/compare/aaaa...eeee');
  assert.deepEqual(status.dirtyFiles, ['src/app.ts']);
  assert.equal(harness.gitState.lastCwd, REPO_ROOT, 'git answers from the source repository');
});

test('a deployable source repository without a listable range stays deployable with an empty listing', async () => {
  // The running build is absent from the source repository's history
  // (re-clone, registry build): the range fails and the listing degrades.
  const unknown = createHarness({
    git: { 'rev-parse HEAD': 'eeee' },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const unknownStatus = await createSystemUpdateService(unknown.dependencies).getStatus();
  assert.equal(unknownStatus.availableMode, 'deploy');
  assert.equal(unknownStatus.canStart, true);
  assert.equal(unknownStatus.behind, 0);
  assert.deepEqual(unknownStatus.commits, []);

  // A rollback (the running build ahead of the checkout) lists nothing too.
  const rollback = createHarness({
    git: { 'rev-parse HEAD': 'eeee', 'rev-list --count aaaa..HEAD': '0' },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const rollbackStatus = await createSystemUpdateService(rollback.dependencies).getStatus();
  assert.equal(rollbackStatus.availableMode, 'deploy');
  assert.equal(rollbackStatus.behind, 0);
  assert.deepEqual(rollbackStatus.commits, []);
  assert.equal(rollbackStatus.compareUrl, undefined);

  // A non-GitHub origin gets a listing but no compare URL.
  const otherHost = createHarness({
    git: {
      'rev-parse HEAD': 'eeee',
      'rev-list --count aaaa..HEAD': '2',
      'log --format=%h%x09%s -n30 aaaa..HEAD': 'eeee\tfix: newest',
      'remote get-url origin': 'https://gitlab.example.com/x/y.git',
    },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const otherHostStatus = await createSystemUpdateService(otherHost.dependencies).getStatus();
  assert.equal(otherHostStatus.behind, 2);
  assert.equal(otherHostStatus.compareUrl, undefined);

  // A runtime without build-info has no range to ask for.
  const noBuildInfo = createHarness({
    files: { [BUILD_INFO_PATH]: null as unknown as string },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  noBuildInfo.files.delete(BUILD_INFO_PATH);
  const noBuildInfoStatus = await createSystemUpdateService(noBuildInfo.dependencies).getStatus();
  assert.equal(noBuildInfoStatus.availableMode, 'deploy');
  assert.deepEqual(noBuildInfoStatus.commits, []);
});

test('an npm install running the repository HEAD is reported as up-to-date even when the working tree is dirty', async () => {
  const harness = createHarness({
    git: { 'status --porcelain --untracked-files=no': ' M src/app.ts' },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const service = createSystemUpdateService(harness.dependencies);
  const status = await service.getStatus();

  assert.equal(status.supported, true);
  assert.equal(status.installStrategy, 'fixed-runtime');
  assert.equal(status.availableMode, null);
  assert.equal(status.canStart, false);
  assert.equal(status.blockReason, 'up-to-date');
  assert.equal(status.deployConfigured, true);
  assert.deepEqual(status.dirtyFiles, ['src/app.ts']);

  await assertRefused(service.startUpdate(), 'up-to-date');
});

test('a configured repository that cannot deploy stays visible with its reason and concrete diagnostic', async () => {
  const missing = createHarness({ overrides: { installMode: 'npm', repoRoot: REPO_ROOT } });
  missing.paths.delete(REPO_PACKAGE_JSON);
  missing.files.delete(REPO_PACKAGE_JSON);
  const missingStatus = await createSystemUpdateService(missing.dependencies).getStatus();
  assert.equal(missingStatus.supported, false);
  assert.equal(missingStatus.reason, 'repo-invalid');
  assert.equal(missingStatus.canStart, false);
  assert.equal(missingStatus.blockReason, 'repo-invalid');
  assert.equal(missingStatus.deployConfigured, true);
  assert.match(missingStatus.statusError ?? '', /missing package\.json/);

  // Corrupt, non-object, or empty-name package.json manifests fail status
  // probing with repo-invalid and refuse startUpdate before spawning a runner.
  for (const badManifest of ['{ invalid json', '[]', JSON.stringify({ name: '   ', version: '2.40.0' })]) {
    const corruptPkg = createHarness({
      git: { 'rev-parse HEAD': 'eeee' },
      files: { [REPO_PACKAGE_JSON]: badManifest },
      overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
    });
    const corruptService = createSystemUpdateService(corruptPkg.dependencies);
    const corruptStatus = await corruptService.getStatus();
    assert.equal(corruptStatus.supported, false);
    assert.equal(corruptStatus.reason, 'repo-invalid');
    assert.equal(corruptStatus.canStart, false);
    assert.equal(corruptStatus.blockReason, 'repo-invalid');
    assert.equal(corruptStatus.deployConfigured, true);
    assert.match(corruptStatus.statusError ?? '', /Invalid package\.json/);
    await assertRefused(corruptService.startUpdate(), 'repo-invalid');
    assert.deepEqual(corruptPkg.launched, []);
  }

  // A repository that exists but cannot answer git is a configuration problem
  // whose stderr cause is preserved in statusError.
  const broken = createHarness({
    git: { 'rev-parse HEAD': null },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const brokenStatus = await createSystemUpdateService(broken.dependencies).getStatus();
  assert.equal(brokenStatus.reason, 'repo-invalid');
  assert.equal(brokenStatus.supported, false);
  assert.equal(brokenStatus.canStart, false);
  assert.match(brokenStatus.statusError ?? '', /no answer for git rev-parse HEAD/);

  // Non-git programming/runtime errors are still rethrown rather than masked as repo-invalid.
  const buggy = createHarness({
    overrides: {
      installMode: 'npm',
      repoRoot: REPO_ROOT,
      runGit: async () => {
        throw new TypeError('unexpected adapter crash');
      },
    },
  });
  await assert.rejects(createSystemUpdateService(buggy.dependencies).getStatus(), /unexpected adapter crash/);

  const unsupervised = await createSystemUpdateService(
    createHarness({
      git: { 'rev-parse HEAD': 'eeee' },
      overrides: { installMode: 'npm', repoRoot: REPO_ROOT, pm2AppName: null },
    }).dependencies,
  ).getStatus();
  assert.equal(unsupervised.reason, 'not-pm2');
  assert.equal(unsupervised.supported, false);
  assert.equal(unsupervised.canStart, false);
  assert.equal(unsupervised.blockReason, 'not-pm2');
  assert.equal(unsupervised.deployConfigured, true);
});

test('a git install keeps its own status even with a source repository configured', async () => {
  const harness = createHarness({
    git: { 'rev-parse @{u}': 'cccc', 'rev-list --left-right --count HEAD...@{u}': '0\t1', 'log --format=%h%x09%s -n30 HEAD..@{u}': 'cccc\tx' },
    overrides: { repoRoot: REPO_ROOT },
  });

  const status = await createSystemUpdateService(harness.dependencies).getStatus();

  assert.equal(status.installStrategy, 'git-checkout');
  assert.equal(status.availableMode, 'pull');
  assert.equal(status.deployConfigured, false);
  assert.equal(status.repoVersion, null);
});

test('starting a deploy records builtCommit as fromCommit and repository HEAD as targetCommit', async () => {
  const harness = createHarness({
    git: { 'rev-parse HEAD': 'eeee', 'status --porcelain --untracked-files=no': ' M src/app.ts' },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  const service = createSystemUpdateService(harness.dependencies);

  const result = await service.startUpdate();

  assert.equal(result.mode, 'deploy');
  assert.equal(result.installStrategy, 'fixed-runtime');
  assert.deepEqual(harness.launched, ['deploy:fixed-runtime']);
  const state = readState(harness);
  assert.equal(state.installStrategy, 'fixed-runtime');
  assert.equal(state.fromCommit, 'aaaa', 'fromCommit tracks the running build being replaced');
  assert.equal(state.targetCommit, 'eeee', 'targetCommit tracks the source repository HEAD');

  await assertRefused(service.startUpdate(), 'already-running');
});

test('a fixed-runtime install without build-info still offers a deploy and records fromCommit as unknown', async () => {
  const harness = createHarness({
    git: { 'rev-parse HEAD': 'eeee' },
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT },
  });
  harness.files.delete(BUILD_INFO_PATH);
  const service = createSystemUpdateService(harness.dependencies);

  const status = await service.getStatus();

  assert.equal(status.supported, true);
  assert.equal(status.builtCommit, null);
  assert.equal(status.availableMode, 'deploy');
  assert.equal(status.versionSource, 'local-head');
  assert.equal(status.canStart, true);
  assert.equal(status.blockReason, null);

  const result = await service.startUpdate();
  assert.equal(result.mode, 'deploy');
  assert.equal(result.installStrategy, 'fixed-runtime');
  const state = readState(harness);
  assert.equal(state.fromCommit, 'unknown');
  assert.equal(state.targetCommit, 'eeee');
});

test('a deploy of the running build is refused as up to date', async () => {
  await assertRefused(
    createSystemUpdateService(
      createHarness({ overrides: { installMode: 'npm', repoRoot: REPO_ROOT } }).dependencies,
    ).startUpdate(),
    'up-to-date',
  );
});

test('npm plans pin the approved version and never use the git checkout', async () => {
  for (const strategy of ['npm-global', 'fixed-runtime'] as const) {
    let latest = '2.10.0';
    const harness = createHarness({ overrides: {
      installMode: 'npm',
      npm: { strategy, current: '2.9.0', latest: async () => latest },
    } });
    const service = createSystemUpdateService(harness.dependencies);
    const status = await service.getStatus();
    assert.equal(status.canStart, true);
    assert.equal(status.npmVersion, latest);
    await assertRefused(service.startUpdate(), 'target-changed');
    latest = '2.11.0';
    await assertRefused(service.startUpdate('2.10.0'), 'target-changed');
    assert.deepEqual(harness.launched, []);
    await service.startUpdate(latest);
    assert.deepEqual(harness.launched, [`npm:${strategy}`]);
    assert.deepEqual(harness.gitCalls, []);
  }
});

test('npm rejects prereleases, unavailable or older versions and supports manual npx', async () => {
  for (const version of ['2.11.0-beta', '2.9.0', '2.10.0', 'latest']) {
    const harness = createHarness({ overrides: {
      installMode: 'npm',
      npm: { strategy: 'npm-global', current: '2.10.0', latest: async () => version },
    } });
    assert.equal((await createSystemUpdateService(harness.dependencies).getStatus()).canStart, false);
  }
  const manual = createHarness({ overrides: { installMode: 'npm', manualInstall: 'npx' } });
  const status = await createSystemUpdateService(manual.dependencies).getStatus();
  assert.equal(status.manualInstall, 'npx');
  assert.equal(status.canStart, false);
});

test('a different source commit needs confirmation again', async () => {
  const harness = createHarness({ git: { 'rev-parse HEAD': 'eeee' }, overrides: { installMode: 'npm', repoRoot: REPO_ROOT } });
  await assertRefused(createSystemUpdateService(harness.dependencies).startUpdate('dddd'), 'target-changed');
  assert.deepEqual(harness.launched, []);
});

test('a configured source repository cannot bypass the runtime data check', async () => {
  const harness = createHarness({
    overrides: { installMode: 'npm', repoRoot: REPO_ROOT, dataConflict: 'DATABASE_PATH' },
  });
  const status = await createSystemUpdateService(harness.dependencies).getStatus();
  assert.equal(status.canStart, false);
  assert.match(status.statusError ?? '', /DATABASE_PATH/);
  assert.deepEqual(harness.gitCalls, []);
});
