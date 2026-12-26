#!/usr/bin/env node
// Self-update runner behind the UI's "update and restart" button. For a git
// checkout supervised by PM2 it pulls (`pull`) or rebuilds (`rebuild`); an npm
// runtime install with a configured source repository hands the work to that
// checkout's scripts/deploy.mjs (`deploy`). The server writes the initial job
// state and spawns `launch`; everything else happens here, outside the server
// process.
//
// Why two phases: PM2 restarts with tree-kill, which walks parent/child
// process links from the server's pid. `launch` spawns the real `run` phase
// detached and exits at once, so `run` has no living ancestor inside the
// server's tree and survives the `pm2 stop` / `pm2 restart` it issues itself.
//
// Failure policy: the running installation must never be left broken. The
// commit, the dependencies and both builds the update replaces are kept until
// the restarted server has proven itself on the new build. Any failure before
// that, a restart that cannot be verified included, puts them back. A `deploy`
// delegates the same policy to scripts/deploy.mjs, which keeps the previous
// runtime around and restores it when its own health check fails.
//
// Only this runner records the outcome. The server claims the installation's
// `update.lock` before it launches the runner, which takes the lock over, and
// `deploy.lock` keeps a pull/rebuild update and `scripts/deploy.mjs` apart (a
// deploy lets deploy.mjs hold that lock instead).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getConnectableHost } from '../shared/networkHosts.js';
import { claimProcessLock, releaseProcessLock, takeOverProcessLock } from '../shared/processLock.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
// A stalled install or build must fail the update, not leave it "running"
// forever. The default is generous for a cold npm install on Windows; tests
// and unusual hosts can override it with SELF_UPDATE_COMMAND_TIMEOUT_MS.
const COMMAND_TIMEOUT_MS = durationFromEnv('SELF_UPDATE_COMMAND_TIMEOUT_MS', 30 * 60 * 1000);
// How long the restarted server may take to prove itself before the update is
// rolled back, and how often it is asked.
const VERIFY_TIMEOUT_MS = durationFromEnv('SELF_UPDATE_VERIFY_TIMEOUT_MS', 3 * 60 * 1000);
const VERIFY_INTERVAL_MS = durationFromEnv('SELF_UPDATE_VERIFY_INTERVAL_MS', 2000);
// One answer is not enough: a server in a crash loop also answers briefly.
const VERIFY_HEALTHY_CHECKS = 3;
const STOP_ATTEMPTS = 3;
// How long the server that runs before the update may take to prove itself. It
// has been up for a while, so it gets less time than one that just started.
const LEFTOVER_CHECK_TIMEOUT_MS = Math.min(VERIFY_TIMEOUT_MS, 30 * 1000);
// What an update replaces; the previous one waits under `<name>.old`.
const REPLACED_DIRECTORIES = ['node_modules', 'dist-server', 'dist'];
const [phase, ...rawOptions] = process.argv.slice(2);
const options = parseOptions(rawOptions);

for (const required of ['root', 'mode', 'app', 'state', 'log']) {
  if (!options[required]) {
    console.error(`self-update: missing --${required}`);
    process.exit(64);
  }
}

// A deploy runs the source checkout's deploy.mjs, so the checkout must be named.
if (options.mode === 'deploy' && !options.repo) {
  console.error('self-update: deploy mode requires --repo');
  process.exit(64);
}

if (phase === 'launch') {
  const runner = spawn(process.execPath, [SCRIPT_PATH, 'run', ...rawOptions], {
    cwd: options.root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  runner.unref();
  process.exit(0);
}

if (phase !== 'run') {
  console.error(`self-update: unknown phase "${phase}" (expected "launch" or "run").`);
  process.exit(64);
}

const root = options.root;
const appName = options.app;
const logFd = fs.openSync(options.log, 'a');

// PM2 flattens its process description into the server's environment. Handing
// that to the pm2 CLI makes it think it runs inside a managed process, so the
// supervisor's own keys are dropped; PM2_HOME stays so the CLI finds the daemon.
const childEnvironment = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
for (const key of Object.keys(childEnvironment)) {
  if ((/^pm_/i.test(key) || /^PM2_/.test(key)) && key !== 'PM2_HOME') {
    delete childEnvironment[key];
  }
}
for (const key of ['name', 'namespace', 'NODE_APP_INSTANCE']) {
  delete childEnvironment[key];
}

const updateLockPath = path.join(path.dirname(options.state), 'update.lock');
const deployLockPath = options['deploy-lock'] || path.join(os.homedir(), '.cloudcli', 'deploy.lock');
takeOverProcessLock(updateLockPath);
process.on('exit', () => {
  releaseProcessLock(updateLockPath);
  releaseProcessLock(deployLockPath);
});

const progress = {
  merged: false,
  depsChanged: false,
  /** Whether the server is down right now, as far as this run is concerned. */
  stopped: false,
  /** Whether a restart was attempted, so the new version may be running. */
  restarted: false,
  /** Names from REPLACED_DIRECTORIES whose `.old` copy this run made. */
  replaced: [],
};
let fromCommit = null;

writeState({ pid: process.pid, state: 'running', step: 'start' });
log(`self-update ${options.mode} started (pid ${process.pid}) in ${root}`);

try {
  if (options.mode === 'deploy') {
    await deployFromSourceRepository();
  } else {
    await updateFromCheckout();
  }
} catch (error) {
  let message = error instanceof Error ? error.message : String(error);
  log(`FAILED: ${message}`);
  if (fromCommit) {
    writeState({ state: 'running', step: 'rollback' });
    const problem = await rollBack();
    if (problem) message += ` Rolling back failed too: ${problem}`;
  }
  writeState({ state: 'failed', step: null, error: message, finishedAt: new Date().toISOString() });
}

// The outcome is recorded; nothing below may change it. A deploy already
// saved the pm2 list and kept its rollback copy inside deploy.mjs.
if (readState().state === 'succeeded' && options.mode !== 'deploy') {
  await attempt('save the pm2 process list', async () => {
    await runShell('pm2 save');
    log('pm2 process list saved');
  });
  await attempt('remove the previous version', removePreviousVersion);
}
fs.closeSync(logFd);

// The pull/rebuild path: bring a git checkout to what it should run, rebuild
// it, and let PM2 restart the server on it.
async function updateFromCheckout() {
  if (!claimProcessLock(deployLockPath)) {
    throw new Error(`a deployment or another update is running (${deployLockPath})`);
  }
  await clearLeftoverVersion();
  fromCommit = capture('git', ['rev-parse', 'HEAD']);

  if (options.mode === 'pull') {
    step('fetch');
    run('git', ['fetch', '--quiet']);
    step('merge');
    run('git', ['merge', '--ff-only', '@{u}']);
    progress.merged = capture('git', ['rev-parse', 'HEAD']) !== fromCommit;
    progress.depsChanged = progress.merged
      && capture('git', ['diff', '--name-only', fromCommit, 'HEAD', '--', 'package.json', 'package-lock.json']) !== '';
  }

  if (progress.depsChanged) {
    // Taken while the server still runs, so it does not add to the downtime.
    step('backup-dependencies');
    await linkTree(path.join(root, 'node_modules'), path.join(root, 'node_modules.old'));
    // Windows keeps a running server's native modules locked, so dependencies
    // are only reinstalled with the server stopped. Dev dependencies are
    // forced in: the build needs vite and tsc even when PM2 sets NODE_ENV.
    step('stop');
    // Set first: a stop that only half worked needs the restart as well.
    progress.stopped = true;
    await stopServer();
    step('install');
    progress.replaced.push('node_modules');
    await runShell('npm install --include=dev');
  }

  step('build-client');
  fs.rmSync(path.join(root, 'dist.next'), { recursive: true, force: true });
  await runShell('npm run build:client -- --outDir dist.next --emptyOutDir');

  step('build-server');
  // Read by scripts/promote-dist-server.mjs. Only for this command: the restart
  // below hands its environment to the server.
  await runShell('npm run build:server', { CLOUDCLI_KEEP_PREVIOUS_BUILD: '1' });
  progress.replaced.push('dist-server');

  step('promote-client');
  promoteClientBuild();
  progress.replaced.push('dist');

  const targetCommit = capture('git', ['rev-parse', 'HEAD']);
  writeState({ state: 'restarting', step: 'restart', targetCommit });
  log(`build ready at ${targetCommit}; restarting ${appName}`);
  progress.restarted = true;
  progress.stopped = false;
  await runShell(pm2RestartCommand());
  log('restart issued');
  const problem = await findRestartProblem(targetCommit);
  if (problem) throw new Error(problem);

  writeState({ state: 'succeeded', step: null, finishedAt: new Date().toISOString() });
  log('update succeeded');
}

// Deploys the running installation from the configured source repository by
// handing the work to that checkout's scripts/deploy.mjs, which owns the
// pack/install/cutover pipeline, its health check, the rollback to
// `runtime-previous` and ~/.cloudcli/deploy.lock. Its output reaches this
// log through the foreground phase's `tail` relay, so the UI's log tail
// shows the deploy progress.
async function deployFromSourceRepository() {
  const deployScript = path.join(options.repo, 'scripts', 'deploy.mjs');
  if (!fs.existsSync(deployScript)) {
    throw new Error(`scripts/deploy.mjs is missing in ${options.repo}`);
  }
  step('deploy');
  // PM2 daemons are rarely started from a login shell, so pnpm is often off
  // the inherited PATH; the default home matches this project's install layout.
  const pnpmHome = process.env.PNPM_HOME || path.join(os.homedir(), 'Library', 'pnpm');
  await runShell(`"${process.execPath}" "${deployScript}"`, {
    PNPM_HOME: pnpmHome,
    PATH: `${pnpmHome}${path.delimiter}${pnpmHome}/bin${path.delimiter}${childEnvironment.PATH ?? ''}`,
  });
  writeState({ state: 'succeeded', step: null, finishedAt: new Date().toISOString() });
  log('deploy succeeded');
}

// Returns null once the restarted server answers from the expected build and
// keeps doing so, else why it does not. Without a commit any healthy answer
// counts: a build from before `/health` named its commit cannot say more.
async function findRestartProblem(expectedCommit, timeoutMs = VERIFY_TIMEOUT_MS) {
  const healthUrl = restartedServerHealthUrl();
  const deadline = Date.now() + timeoutMs;
  log(`waiting for the server at ${healthUrl}`);
  let healthyChecks = 0;
  let otherCommit = null;
  while (Date.now() < deadline) {
    const answer = await readHealth(healthUrl);
    const expected = answer && (!expectedCommit || answer.commit === expectedCommit);
    otherCommit = answer && !expected ? answer.commit ?? 'an unknown build' : null;
    healthyChecks = expected ? healthyChecks + 1 : 0;
    if (healthyChecks >= VERIFY_HEALTHY_CHECKS) return null;
    await new Promise((resolve) => setTimeout(resolve, VERIFY_INTERVAL_MS));
  }
  return otherCommit
    ? `The server restarted on ${otherCommit} instead of ${expectedCommit}.`
    : `The server was not healthy within ${formatDuration(VERIFY_TIMEOUT_MS)} after the restart.`;
}

/** What `/health` answers, or null while the server is down or unhealthy. */
async function readHealth(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    return response.ok ? body : null;
  } catch (error) {
    log(`Health check unavailable: ${error.code ?? error.name}`);
    // Not listening yet, or not our server.
    return null;
  }
}

// The restart may have applied an edited ecosystem env, so that one wins over
// the environment inherited from the old server.
function restartedServerHealthUrl() {
  const environment = { ...childEnvironment, ...findEcosystemApp()?.app.env };
  const host = getConnectableHost(environment.HOST);
  return `http://${host.includes(':') ? `[${host}]` : host}:${environment.SERVER_PORT || 3001}/health`;
}

// Stops the server and makes sure of it: pm2 can report success for a process it
// could not kill. Throws when the server may still be running.
async function stopServer() {
  const healthUrl = restartedServerHealthUrl();
  let problem = null;
  for (let attemptIndex = 0; attemptIndex < STOP_ATTEMPTS; attemptIndex += 1) {
    if (attemptIndex > 0) await new Promise((resolve) => setTimeout(resolve, VERIFY_INTERVAL_MS));
    try {
      await runShell(`pm2 stop ${appName}`);
      if (!(await isAnswering(healthUrl))) return;
      problem = 'it still answers requests';
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    log(`${appName} is not stopped: ${problem}`);
  }
  throw new Error(`Could not stop ${appName}: ${problem}.`);
}

/** Whether anything answers there, healthy or not. */
async function isAnswering(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(5000) });
    return true;
  } catch (error) {
    // A process that accepts the request and stays silent is still running.
    return error instanceof Error && error.name === 'TimeoutError';
  }
}

// Puts back everything this run replaced. Returns null, or why the previous
// version is not running again.
async function rollBack() {
  const problems = [];
  const restore = async (label, action) => {
    try {
      await action();
    } catch (error) {
      const message = `${label}: ${error instanceof Error ? error.message : String(error)}`;
      log(`rollback step failed: ${message}`);
      problems.push(message);
    }
  };

  if (progress.restarted) {
    // The new version may be running, or crash-looping, on the files that are
    // about to be replaced, and Windows locks the ones it has loaded.
    try {
      await stopServer();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`rollback abandoned: ${message}`);
      return `${message} Nothing was put back; the previous version is kept in the ".old" directories.`;
    }
    progress.stopped = true;
  }
  fs.rmSync(path.join(root, 'dist.next'), { recursive: true, force: true });
  if (progress.merged) {
    await restore('reset the checkout', () => {
      // npm may have rewritten the lockfile, which would block the reset.
      if (progress.depsChanged) run('git', ['checkout', 'HEAD', '--', 'package.json', 'package-lock.json']);
      run('git', ['reset', '--keep', fromCommit]);
    });
  }
  for (const name of progress.replaced) {
    await restore(`restore ${name}`, async () => {
      try {
        swapInPrevious(name);
      } catch (error) {
        log(`cannot move ${name}.old back, rebuilding it: ${error instanceof Error ? error.message : String(error)}`);
        const rebuild = { node_modules: 'npm install --include=dev', 'dist-server': 'npm run build:server', dist: 'npm run build:client' };
        await runShell(rebuild[name]);
      }
    });
  }
  if (progress.stopped) {
    await restore(`restart ${appName}`, async () => {
      await runShell(pm2RestartCommand());
      const problem = await findRestartProblem(null);
      if (problem) throw new Error(problem);
    });
  }
  return problems.length > 0 ? problems.join(' ') : null;
}

function swapInPrevious(name) {
  const live = path.join(root, name);
  const old = path.join(root, `${name}.old`);
  const failed = path.join(root, `${name}.next`);
  if (!fs.existsSync(old)) throw new Error(`${name}.old is missing`);
  fs.rmSync(failed, { recursive: true, force: true });
  if (fs.existsSync(live)) renameWithRetry(live, failed);
  try {
    renameWithRetry(old, live);
  } catch (error) {
    if (!fs.existsSync(live) && fs.existsSync(failed)) renameWithRetry(failed, live);
    throw error;
  }
  fs.rmSync(failed, { recursive: true, force: true });
}

// An earlier run leaves `.old` directories behind when it could not roll back
// or died. They may be the only version that works, so they are only removed
// once the installed build is proven to run, by the same measure as after an
// update: a crash-looping server can answer once.
async function clearLeftoverVersion() {
  const leftovers = REPLACED_DIRECTORIES.map((name) => `${name}.old`).filter((name) => fs.existsSync(path.join(root, name)));
  if (leftovers.length === 0) return;
  const installedCommit = readInstalledCommit();
  if (!installedCommit || await findRestartProblem(installedCommit, LEFTOVER_CHECK_TIMEOUT_MS)) {
    throw new Error(`An earlier update left the previous version in ${leftovers.join(', ')}, and the installed one is not confirmed to work. `
      + 'Put these directories back, or delete them if they are not needed, before updating again.');
  }
  await removePreviousVersion();
}

/** The commit `dist` was built from, or null when it does not say. */
function readInstalledCommit() {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'dist', 'build-info.json'), 'utf8')).commit ?? null;
  } catch (error) {
    log(`Cannot read installed build metadata: ${error.code ?? error.name}`);
    return null;
  }
}

async function removePreviousVersion() {
  for (const name of REPLACED_DIRECTORIES) {
    // A missing live directory means the `.old` one is all there is.
    if (fs.existsSync(path.join(root, name))) {
      await fs.promises.rm(path.join(root, `${name}.old`), { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

// Mirrors a directory with hard links, which takes no space and no copying.
// npm replaces the files of a package instead of writing into them, so the
// links keep the content they had.
async function linkTree(from, to) {
  if (!fs.existsSync(from)) return;
  await fs.promises.mkdir(to);
  const entries = await fs.promises.readdir(from, { withFileTypes: true });
  await Promise.all(entries.filter((entry) => !entry.isDirectory()).map(async (entry) => {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.promises.symlink(await fs.promises.readlink(source), target);
      return;
    }
    // Not every file system has hard links.
    await fs.promises.link(source, target).catch(() => fs.promises.copyFile(source, target));
  }));
  for (const entry of entries) {
    if (entry.isDirectory()) await linkTree(path.join(from, entry.name), path.join(to, entry.name));
  }
}

// A plain `pm2 restart <name>` replays the env PM2 captured at first start, so
// edits to the ecosystem file's env block would never apply. When that file
// defines this app for this checkout, restart through it with --update-env;
// hosts without one (or whose entry points elsewhere) keep the plain restart.
function pm2RestartCommand() {
  const ecosystem = findEcosystemApp();
  return ecosystem
    ? `pm2 restart "${ecosystem.path}" --only ${appName} --update-env`
    : `pm2 restart ${appName}`;
}

function findEcosystemApp() {
  const pm2Home = process.env.PM2_HOME || path.join(os.homedir(), '.pm2');
  const ecosystemPath = path.join(pm2Home, 'ecosystem.config.cjs');
  try {
    if (fs.existsSync(ecosystemPath)) {
      const require = createRequire(import.meta.url);
      const app = require(ecosystemPath)?.apps?.find((entry) => entry?.name === appName);
      const comparable = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
      if (app?.cwd && comparable(app.cwd) === comparable(root)) {
        return { path: ecosystemPath, app };
      }
    }
  } catch (error) {
    log(`ecosystem file unreadable, ignoring it: ${error instanceof Error ? error.message : String(error)}`);
  }
  return null;
}

function promoteClientBuild() {
  const next = path.join(root, 'dist.next');
  const live = path.join(root, 'dist');
  const old = path.join(root, 'dist.old');
  if (!fs.existsSync(path.join(next, 'index.html'))) {
    throw new Error('dist.next/index.html is missing after the client build');
  }
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(live)) {
    renameWithRetry(live, old);
  }
  try {
    renameWithRetry(next, live);
  } catch (error) {
    if (fs.existsSync(old) && !fs.existsSync(live)) {
      renameWithRetry(old, live);
    }
    throw error;
  }
}

// A request being served from dist can briefly hold a handle on Windows.
function renameWithRetry(from, to) {
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null;
      if (attemptIndex >= 10 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }
}

async function attempt(label, action) {
  try {
    await action();
  } catch (error) {
    log(`could not ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function step(name) {
  log(`--- ${name}`);
  writeState({ step: name });
}

function run(command, args) {
  log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd: root,
    env: childEnvironment,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  throwIfTimedOut(result, `${command} ${args.join(' ')}`);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with code ${result.status}`);
}

// npm and pm2 are .cmd shims on Windows, which only a shell can launch.
// spawnSync cannot run a timer while it waits, so this uses async spawn. On
// timeout the whole tree must die: killing cmd.exe alone would orphan npm.
function runShell(commandLine, extraEnvironment = {}) {
  log(`$ ${commandLine}`);
  return new Promise((resolve, reject) => {
    const child = spawn(commandLine, {
      cwd: root,
      env: { ...childEnvironment, ...extraEnvironment },
      stdio: ['ignore', logFd, logFd],
      shell: true,
      windowsHide: true,
      // POSIX needs a dedicated process group so a timeout can kill children.
      detached: process.platform !== 'win32',
    });
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log(`TIMEOUT after ${formatDuration(COMMAND_TIMEOUT_MS)}: ${commandLine}`);
      killProcessTree(child.pid);
      // The tree kill should end the shell, but make sure `close` fires even
      // when taskkill is unavailable or the direct child already exited.
      try {
        child.kill('SIGKILL');
      } catch (error) {
        log(`Could not stop child process: ${error.code ?? error.name}`);
        // Already gone.
      }
    }, COMMAND_TIMEOUT_MS);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.on('error', (error) => {
      finish(timedOut ? new Error(`${commandLine} timed out after ${formatDuration(COMMAND_TIMEOUT_MS)}`) : error);
    });
    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(new Error(`${commandLine} timed out after ${formatDuration(COMMAND_TIMEOUT_MS)}`));
        return;
      }
      if (code !== 0) {
        finish(new Error(`${commandLine} exited with code ${code}${signal ? ` (signal ${signal})` : ''}`));
        return;
      }
      finish();
    });
  });
}

function capture(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: childEnvironment,
    encoding: 'utf8',
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  throwIfTimedOut(result, `${command} ${args.join(' ')}`);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with code ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

function throwIfTimedOut(result, label) {
  if (result.error?.code === 'ETIMEDOUT') {
    throw new Error(`${label} timed out after ${formatDuration(COMMAND_TIMEOUT_MS)}`);
  }
}

function formatDuration(milliseconds) {
  return milliseconds >= 60000 ? `${Math.round(milliseconds / 60000)}m` : `${milliseconds}ms`;
}

// Windows' child.kill() only reaps cmd.exe; npm and pm2 run as grandchildren.
function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (result.error) log(`taskkill failed: ${result.error.message}`);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    log(`process-group kill failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function log(line) {
  fs.writeSync(logFd, `[${new Date().toISOString()}] ${line}\n`);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(options.state, 'utf8'));
  } catch (error) {
    log(`Cannot read update state: ${error.code ?? error.name}`);
    // Not written yet, or a corrupt file the next write replaces.
    return {};
  }
}

function writeState(patch) {
  const temporaryPath = `${options.state}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify({ ...readState(), ...patch }, null, 2));
  fs.renameSync(temporaryPath, options.state);
}

function durationFromEnv(name, fallback) {
  const override = Number(process.env[name]);
  return Number.isFinite(override) && override > 0 ? override : fallback;
}

function parseOptions(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key.startsWith('--')) {
      parsed[key.slice(2)] = argv[index + 1];
      index += 1;
    }
  }
  return parsed;
}
