#!/usr/bin/env node
// Unified update runner behind both Web updates (`POST /api/system/update`) and
// CLI deployments (`scripts/deploy.mjs`).
//
// Architecture: one runner lifecycle, two installation strategies:
// - `git-checkout`: pulls (`pull`) or rebuilds (`rebuild`) a git checkout in
//   place, keeping `*.old` backups of `node_modules`, `dist-server`, and `dist`.
// - `fixed-runtime`: builds and packs a source checkout (`--repo`), installs
//   production dependencies into an isolated `runtime-next-<pid>` staging tree,
//   and atomically swaps `~/.cloudcli/runtime` while keeping `runtime-previous`.
//
// Both strategies share the same lock coordination (`update.lock` +
// `deploy.lock`), job state file (`state.json`), log stream, process-group
// command timeouts, PM2 restart, 3-consecutive `/health` target-commit checks,
// automatic rollback on failure, and post-verification `pm2 save`.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getConnectableHost } from '../shared/networkHosts.js';
import {
  claimProcessLock,
  isProcessAlive,
  releaseProcessLock,
  takeOverProcessLock,
} from '../shared/processLock.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
// A stalled install or build must fail the update, not leave it "running"
// forever. Every child runs in its own process group so timeouts reap
// grandchildren too. Override via SELF_UPDATE_COMMAND_TIMEOUT_MS in tests.
const COMMAND_TIMEOUT_MS = durationFromEnv('SELF_UPDATE_COMMAND_TIMEOUT_MS', 30 * 60 * 1000);
// How long the restarted server may take to prove itself before the update is
// rolled back, and how often `/health` is polled.
const VERIFY_TIMEOUT_MS = durationFromEnv('SELF_UPDATE_VERIFY_TIMEOUT_MS', 3 * 60 * 1000);
const VERIFY_INTERVAL_MS = durationFromEnv('SELF_UPDATE_VERIFY_INTERVAL_MS', 2000);
// One answer is not enough: a server in a crash loop also answers briefly.
const VERIFY_HEALTHY_CHECKS = 3;
const STOP_ATTEMPTS = 3;
const LEFTOVER_CHECK_TIMEOUT_MS = Math.min(VERIFY_TIMEOUT_MS, 30 * 1000);
const REPLACED_DIRECTORIES = ['node_modules', 'dist-server', 'dist'];
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org';
const PROXY_ENV_KEYS = [
  'http_proxy', 'https_proxy', 'all_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'npm_config_proxy', 'npm_config_https_proxy',
];

const [phase, ...rawOptions] = process.argv.slice(2);
const options = parseOptions(rawOptions);

for (const required of ['root', 'mode', 'app', 'state', 'log']) {
  if (!options[required]) {
    console.error(`self-update: missing --${required}`);
    process.exit(64);
  }
}

const strategyName = options.strategy || (options.mode === 'deploy' ? 'fixed-runtime' : 'git-checkout');
if (strategyName !== 'git-checkout' && strategyName !== 'fixed-runtime') {
  console.error(`self-update: unknown --strategy "${strategyName}" (expected "git-checkout" or "fixed-runtime")`);
  process.exit(64);
}
if (strategyName === 'fixed-runtime' && !options.repo) {
  console.error('self-update: fixed-runtime strategy requires --repo');
  process.exit(64);
}

const cloudcliHome = path.resolve(
  options['runtime-home'] || process.env.CLOUDCLI_RUNTIME_HOME || path.join(os.homedir(), '.cloudcli'),
);
// A fixed-runtime update renames `~/.cloudcli/runtime` during cutover, so the
// runner process itself must never hold its working directory inside `options.root`.
const launchCwd = strategyName === 'fixed-runtime'
  ? os.tmpdir()
  : (fs.existsSync(options.root) ? path.resolve(options.root) : path.dirname(SCRIPT_PATH));

// Why two phases for Web updates: PM2 restarts with tree-kill, which walks
// parent/child links from the server's pid. `launch` spawns `run` detached and
// exits immediately so `run` has no living ancestor in the server's tree.
if (phase === 'launch') {
  const runner = spawn(process.execPath, [SCRIPT_PATH, 'run', ...rawOptions], {
    cwd: launchCwd,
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

const root = path.resolve(options.root);
const appName = options.app;
const exitOnFailure = Boolean(options['exit-on-failure']);
fs.mkdirSync(cloudcliHome, { recursive: true });
fs.mkdirSync(path.dirname(options.log), { recursive: true });
fs.mkdirSync(path.dirname(options.state), { recursive: true });
const defaultCommandCwd = strategyName === 'fixed-runtime' ? cloudcliHome : root;
const logFd = fs.openSync(options.log, 'a');
let logClosed = false;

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

if (strategyName === 'fixed-runtime') {
  // Non-login PM2 daemons rarely load `.zshrc`, and system-wide shims (e.g.
  // Homebrew/Corepack) must not shadow the user's global pnpm home (`pnpm bin -g`).
  const pnpmHome = process.env.PNPM_HOME || path.join(os.homedir(), 'Library', 'pnpm');
  childEnvironment.PNPM_HOME = pnpmHome;
  childEnvironment.PATH = `${pnpmHome}${path.delimiter}${path.join(pnpmHome, 'bin')}${path.delimiter}${childEnvironment.PATH ?? ''}`;
}

const updateLockPath = path.join(path.dirname(options.state), 'update.lock');
const deployLockPath = options['deploy-lock'] || path.join(cloudcliHome, 'deploy.lock');
// True once the live checkout, running PM2 process, or build directories are
// touched; signals after this point must run `strategy.rollBack()` instead of
// exiting cold and leaving the server stopped or half-updated.
let environmentModified = false;
// True during fixed-runtime cutover, post-cutover restart/health verification,
// and active rollback, so termination signals cannot kill recovery mid-flight.
let recoveryProtected = false;
let pendingTerminationSignal = null;
const activeCommandAborters = new Set();
const activeSleepAborters = new Set();
const cleanupCallbacks = [];

function markEnvironmentModified() {
  environmentModified = true;
}

function signalExitCode(signal) {
  return signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143;
}

function signalInterruptMessage(signal, stepLabel = null) {
  const suffix = stepLabel ? ` (during: ${stepLabel})` : '';
  return environmentModified
    ? `Interrupted by ${signal}; rolling back changes to restore the service.${suffix}`
    : `Interrupted by ${signal} before modifying the running installation.${suffix}`;
}

function throwIfSignaled(stepLabel = null) {
  if (pendingTerminationSignal && !recoveryProtected) {
    throw new Error(signalInterruptMessage(pendingTerminationSignal, stepLabel));
  }
}

takeOverProcessLock(updateLockPath);
process.on('exit', () => {
  for (const callback of cleanupCallbacks) {
    try {
      callback();
    } catch (error) {
      log(`exit cleanup failed: ${formatError(error)}`);
    }
  }
  releaseProcessLock(updateLockPath);
  releaseProcessLock(deployLockPath);
});

function handleTerminationSignal(signal) {
  if (recoveryProtected) {
    log(`received ${signal} during cutover/verification or rollback; finishing recovery before exiting`);
    if (!pendingTerminationSignal) pendingTerminationSignal = signal;
    return;
  }
  if (pendingTerminationSignal) {
    log(`received additional ${signal} while handling ${pendingTerminationSignal}; waiting for cleanup/rollback`);
    return;
  }
  pendingTerminationSignal = signal;
  if (environmentModified) {
    log(`received ${signal} after live environment modification; aborting current step to roll back`);
  } else {
    log(`received ${signal} before live environment modification; aborting current step`);
  }
  for (const abortCommand of [...activeCommandAborters]) {
    abortCommand(signal);
  }
  for (const wakeSleep of [...activeSleepAborters]) {
    wakeSleep(signal);
  }
}
process.on('SIGINT', () => handleTerminationSignal('SIGINT'));
process.on('SIGTERM', () => handleTerminationSignal('SIGTERM'));
process.on('SIGHUP', () => handleTerminationSignal('SIGHUP'));

const strategy = strategyName === 'fixed-runtime'
  ? createFixedRuntimeStrategy()
  : createGitCheckoutStrategy();

writeState({ pid: process.pid, installStrategy: strategyName, state: 'running', step: 'start' });
log(`self-update ${options.mode} (${strategyName}) started (pid ${process.pid}) in ${root}`);

try {
  if (!claimProcessLock(deployLockPath)) {
    throw new Error(`a deployment or another update is running (${deployLockPath})`);
  }
  const { targetCommit, targetAppRoot } = await strategy.prepareAndCutOver();
  recoveryProtected = true;
  writeState({ state: 'restarting', step: 'restart', targetCommit });
  log(`build ready at ${targetCommit}; restarting ${appName}`);
  await strategy.restart();
  log('restart issued');
  const problem = await findRestartProblem(targetCommit, targetAppRoot);
  if (problem) throw new Error(problem);

  recoveryProtected = false;
  writeState({ state: 'succeeded', step: null, finishedAt: new Date().toISOString() });
  log('update succeeded');
} catch (error) {
  recoveryProtected = true;
  let message = formatError(error);
  log(`FAILED: ${message}`);
  if (strategy.canRollBack()) {
    writeState({ state: 'running', step: 'rollback' });
    const problem = await strategy.rollBack();
    if (problem) message += ` Rolling back failed too: ${problem}`;
  }
  recoveryProtected = false;
  writeState({ state: 'failed', step: null, error: message, finishedAt: new Date().toISOString() });
}

// The outcome is recorded; nothing below may overturn a verified server.
const finalState = readState().state;
if (finalState === 'succeeded') {
  await attempt('save the pm2 process list', async () => {
    await runShell('pm2 save');
    log('pm2 process list saved');
  });
  await attempt('clean up previous build artifacts', () => strategy.cleanup());
}
logClosed = true;
fs.closeSync(logFd);
if (pendingTerminationSignal && finalState !== 'succeeded') {
  process.exit(signalExitCode(pendingTerminationSignal));
}
if (exitOnFailure && finalState !== 'succeeded') {
  process.exit(1);
}

// ── Strategy 1: In-place Git Checkout (`pull` / `rebuild`) ──────────────────

function createGitCheckoutStrategy() {
  const progress = {
    mergeStarted: false,
    merged: false,
    depsChanged: false,
    stopped: false,
    restarted: false,
    replaced: [],
  };
  let fromCommit = null;

  cleanupCallbacks.push(() => {
    fs.rmSync(path.join(root, 'dist.next'), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'dist-server.next'), { recursive: true, force: true });
  });

  return {
    canRollBack: () => environmentModified && fromCommit !== null,

    async prepareAndCutOver() {
      await clearLeftoverVersion();
      fromCommit = await captureCommand('git', ['rev-parse', 'HEAD']);

      if (options.mode === 'pull') {
        step('fetch');
        await execCommand('git', ['fetch', '--quiet']);
        markEnvironmentModified();
        progress.mergeStarted = true;
        step('merge');
        await execCommand('git', ['merge', '--ff-only', '@{u}']);
        progress.merged = (await captureCommand('git', ['rev-parse', 'HEAD'])) !== fromCommit;
        progress.depsChanged = progress.merged
          && (await captureCommand('git', ['diff', '--name-only', fromCommit, 'HEAD', '--', 'package.json', 'package-lock.json'])) !== '';
      }

      if (progress.depsChanged) {
        markEnvironmentModified();
        // Taken while the server still runs, so it does not add to the downtime.
        step('backup-dependencies');
        await linkTree(path.join(root, 'node_modules'), path.join(root, 'node_modules.old'));
        // Windows keeps a running server's native modules locked, so dependencies
        // are reinstalled with the server stopped. Dev dependencies are forced in
        // because vite and tsc are required even when PM2 sets NODE_ENV=production.
        step('stop');
        progress.stopped = true;
        await stopServer(root);
        step('install');
        progress.replaced.push('node_modules');
        await runShell('npm install --include=dev');
      }

      step('build-client');
      fs.rmSync(path.join(root, 'dist.next'), { recursive: true, force: true });
      await runShell('npm run build:client -- --outDir dist.next --emptyOutDir');

      // `postbuild:server` promotes `dist-server.next` over live `dist-server`
      // while preserving `dist-server.old`, so live files change from here on.
      markEnvironmentModified();
      step('build-server');
      try {
        // Read by scripts/promote-dist-server.mjs. Scoped to this command only.
        await runShell('npm run build:server', { env: { CLOUDCLI_KEEP_PREVIOUS_BUILD: '1' } });
        progress.replaced.push('dist-server');
      } catch (error) {
        if (fs.existsSync(path.join(root, 'dist-server.old')) && !progress.replaced.includes('dist-server')) {
          progress.replaced.push('dist-server');
        }
        throw error;
      }

      throwIfSignaled('promote-client');
      step('promote-client');
      promoteClientBuild();
      progress.replaced.push('dist');

      const targetCommit = await captureCommand('git', ['rev-parse', 'HEAD']);
      return { targetCommit, targetAppRoot: root };
    },

    async restart() {
      progress.restarted = true;
      progress.stopped = false;
      await runShell(pm2RestartCommand(root));
    },

    async rollBack() {
      const problems = [];
      const restore = async (label, action) => {
        try {
          await action();
        } catch (error) {
          const message = `${label}: ${formatError(error)}`;
          log(`rollback step failed: ${message}`);
          problems.push(message);
        }
      };

      if (progress.restarted) {
        try {
          await stopServer(root);
        } catch (error) {
          const message = formatError(error);
          log(`rollback abandoned: ${message}`);
          return `${message} Nothing was put back; the previous version is kept in the ".old" directories.`;
        }
        progress.stopped = true;
      }
      fs.rmSync(path.join(root, 'dist.next'), { recursive: true, force: true });
      fs.rmSync(path.join(root, 'dist-server.next'), { recursive: true, force: true });
      if (
        !progress.replaced.includes('node_modules')
        && fs.existsSync(path.join(root, 'node_modules.old'))
        && fs.existsSync(path.join(root, 'node_modules'))
      ) {
        await restore('remove unused node_modules.old', () => (
          fs.promises.rm(path.join(root, 'node_modules.old'), { recursive: true, force: true, maxRetries: 3 })
        ));
      }
      if (progress.merged || progress.mergeStarted) {
        await restore('reset the checkout', async () => {
          if (progress.depsChanged) {
            await execCommand('git', ['checkout', 'HEAD', '--', 'package.json', 'package-lock.json']);
          }
          await execCommand('git', ['reset', '--keep', fromCommit]);
        });
      }
      for (const name of progress.replaced) {
        await restore(`restore ${name}`, async () => {
          try {
            swapInPrevious(name);
          } catch (error) {
            log(`cannot move ${name}.old back, rebuilding it: ${formatError(error)}`);
            const rebuild = {
              node_modules: 'npm install --include=dev',
              'dist-server': 'npm run build:server',
              dist: 'npm run build:client',
            };
            await runShell(rebuild[name]);
          }
        });
      }
      if (progress.stopped) {
        await restore(`restart ${appName}`, async () => {
          await runShell(pm2RestartCommand(root));
          const problem = await findRestartProblem(null, root);
          if (problem) throw new Error(problem);
        });
      }
      return problems.length > 0 ? problems.join(' ') : null;
    },

    async cleanup() {
      await removePreviousVersion();
    },
  };
}

// ── Strategy 2: Fixed Runtime Package Install (`deploy`) ────────────────────

function createFixedRuntimeStrategy() {
  const repoRoot = path.resolve(options.repo);
  const shouldBump = Boolean(options.bump);
  const runtimeDir = path.join(cloudcliHome, 'runtime');
  const nextRuntimeDir = path.join(cloudcliHome, `runtime-next-${process.pid}`);
  const previousRuntimeDir = path.join(cloudcliHome, 'runtime-previous');
  const deployDir = path.join(cloudcliHome, 'deploy');

  cleanupCallbacks.push(() => {
    fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
  });

  const progress = {
    cutOver: false,
    previousCommit: null,
    pkgName: appName,
    expectedRuntimePath: root,
    expectedServerEntry: '',
    ecosystemPath: '',
  };

  function assertFixedEcosystem() {
    const pm2Home = childEnvironment.PM2_HOME || path.join(os.homedir(), '.pm2');
    const ecosystemPath = path.join(pm2Home, 'ecosystem.config.cjs');
    if (!fs.existsSync(ecosystemPath)) {
      throw new Error(`PM2 ecosystem config does not exist: ${ecosystemPath}`);
    }
    let configuredApp;
    try {
      const requireFromRunner = createRequire(import.meta.url);
      delete requireFromRunner.cache[requireFromRunner.resolve(ecosystemPath)];
      const ecosystemConfig = requireFromRunner(ecosystemPath);
      configuredApp = ecosystemConfig?.apps?.find((entry) => entry?.name === appName);
    } catch (error) {
      throw new Error(`Cannot read PM2 ecosystem config (${ecosystemPath}): ${error instanceof Error ? error.message : String(error)}`);
    }
    if (
      !configuredApp?.script
      || !configuredApp?.cwd
      || comparablePath(configuredApp.script) !== comparablePath(progress.expectedServerEntry)
      || comparablePath(configuredApp.cwd) !== comparablePath(progress.expectedRuntimePath)
    ) {
      throw new Error(`PM2 app "${appName}" in ${ecosystemPath} must point at fixed runtime ${progress.expectedRuntimePath}`);
    }
    progress.ecosystemPath = ecosystemPath;
  }

  async function getRegisteredPm2App() {
    const raw = await captureCommand('pm2', ['jlist']);
    const matches = JSON.parse(raw).filter((entry) => entry?.name === appName);
    if (matches.length > 1) {
      throw new Error(`PM2 has ${matches.length} "${appName}" entries; refusing automatic cutover.`);
    }
    return matches[0] ?? null;
  }

  async function startOrRestartFixedRuntime() {
    const registered = await getRegisteredPm2App();
    if (!registered) {
      await runShell(`pm2 start "${progress.ecosystemPath}" --only ${appName}`);
    } else {
      const execPath = registered.pm2_env?.pm_exec_path;
      const pmCwd = registered.pm2_env?.pm_cwd;
      const alreadyFixed = execPath && pmCwd
        && comparablePath(execPath) === comparablePath(progress.expectedServerEntry)
        && comparablePath(pmCwd) === comparablePath(progress.expectedRuntimePath);
      if (alreadyFixed) {
        await runShell(`pm2 restart "${progress.ecosystemPath}" --only ${appName} --update-env`);
      } else {
        log(`PM2 entry still points at ${execPath ?? 'unknown'}; recreating fixed runtime process entry`);
        await runShell(`pm2 delete ${String(registered.pm_id)}`);
        await runShell(`pm2 start "${progress.ecosystemPath}" --only ${appName}`);
      }
    }

    const verified = await getRegisteredPm2App();
    if (
      !verified?.pm2_env?.pm_exec_path
      || !verified?.pm2_env?.pm_cwd
      || comparablePath(verified.pm2_env.pm_exec_path) !== comparablePath(progress.expectedServerEntry)
      || comparablePath(verified.pm2_env.pm_cwd) !== comparablePath(progress.expectedRuntimePath)
    ) {
      throw new Error(`PM2 app "${appName}" is still not running from ${progress.expectedRuntimePath}`);
    }
  }

  function restorePreviousRuntime() {
    if (!fs.existsSync(previousRuntimeDir)) return false;
    fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
    if (fs.existsSync(runtimeDir)) fs.renameSync(runtimeDir, nextRuntimeDir);
    try {
      fs.renameSync(previousRuntimeDir, runtimeDir);
    } catch (error) {
      if (!fs.existsSync(runtimeDir) && fs.existsSync(nextRuntimeDir)) {
        fs.renameSync(nextRuntimeDir, runtimeDir);
      }
      throw error;
    }
    fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
    return true;
  }

  async function ensureNativeDependencies(stagedPkgDir) {
    const requireFromRunner = createRequire(import.meta.url);
    const realStagedDir = fs.realpathSync(stagedPkgDir);
    let sqliteProbe;
    try {
      const sqliteManifest = requireFromRunner.resolve('better-sqlite3/package.json', { paths: [realStagedDir] });
      sqliteProbe = fs.realpathSync(path.dirname(sqliteManifest));
    } catch (error) {
      throw new Error(`Cannot resolve better-sqlite3 in staged runtime (${stagedPkgDir}): ${formatError(error)}`);
    }
    const sqliteBinary = path.join(sqliteProbe, 'build', 'Release', 'better_sqlite3.node');
    if (!fs.existsSync(sqliteBinary)) {
      log('better-sqlite3 native binary missing after pnpm install; running fallback npm install script');
      await runShell('npm run install', { cwd: sqliteProbe });
      if (!fs.existsSync(sqliteBinary)) {
        throw new Error(`better-sqlite3 native binary is still missing: ${sqliteBinary}`);
      }
    }

    let ptyProbe = null;
    try {
      const ptyManifest = requireFromRunner.resolve('node-pty/package.json', { paths: [realStagedDir] });
      ptyProbe = fs.realpathSync(path.dirname(ptyManifest));
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null;
      if (code !== 'MODULE_NOT_FOUND') {
        throw new Error(`Cannot inspect node-pty in staged runtime (${stagedPkgDir}): ${formatError(error)}`);
      }
      log('node-pty is not present in staged runtime; skipping spawn-helper permission check');
    }
    if (ptyProbe) {
      const prebuilds = path.join(ptyProbe, 'prebuilds');
      let fixedCount = 0;
      if (fs.existsSync(prebuilds)) {
        for (const entry of fs.readdirSync(prebuilds)) {
          const helper = path.join(prebuilds, entry, 'spawn-helper');
          if (fs.existsSync(helper) && (fs.statSync(helper).mode & 0o111) === 0) {
            fs.chmodSync(helper, 0o755);
            fixedCount += 1;
          }
        }
      }
      if (fixedCount > 0) log(`restored execute permission on ${fixedCount} node-pty spawn-helper binary(s)`);
    }
  }

  async function updateGlobalCliLink() {
    let globalBinDir = null;
    try {
      globalBinDir = await captureCommand('pnpm', ['bin', '-g'], { cwd: repoRoot });
    } catch (error) {
      log(`pnpm global bin directory unavailable (${formatError(error)}); skipping global CLI symlink update`);
      return;
    }
    if (!globalBinDir) {
      log('pnpm global bin directory returned empty path; skipping global CLI symlink update');
      return;
    }
    fs.mkdirSync(globalBinDir, { recursive: true });
    const cliEntry = path.join(progress.expectedRuntimePath, 'dist-server', 'server', 'modules', 'cli', 'cli.js');
    const cliLink = path.join(globalBinDir, appName);
    const nextCliLink = path.join(globalBinDir, `.${appName}-next-${process.pid}`);
    try {
      fs.rmSync(nextCliLink, { force: true });
      fs.symlinkSync(cliEntry, nextCliLink);

      let globalRoot = null;
      try {
        globalRoot = await captureCommand('pnpm', ['root', '-g'], { cwd: repoRoot });
      } catch (error) {
        log(`pnpm global root unavailable (${formatError(error)}); skipping legacy global package check`);
      }
      const globalManifest = globalRoot ? path.join(path.dirname(globalRoot), 'package.json') : null;
      if (globalManifest && fs.existsSync(globalManifest)) {
        const manifest = JSON.parse(fs.readFileSync(globalManifest, 'utf8'));
        for (const legacyPkg of new Set([appName, progress.pkgName])) {
          if (manifest.dependencies?.[legacyPkg]) {
            await attempt(`remove legacy global ${legacyPkg}`, () => (
              runShell(`pnpm remove -g "${legacyPkg}"`, { cwd: repoRoot })
            ));
          }
        }
      }

      fs.renameSync(nextCliLink, cliLink);
      log(`global CLI link updated: ${cliLink} -> ${cliEntry}`);
    } catch (error) {
      fs.rmSync(nextCliLink, { force: true });
      throw error;
    }
  }

  function pruneDeployTarballs(keepCount = 2) {
    if (!fs.existsSync(deployDir)) return;
    const tarballs = fs.readdirSync(deployDir)
      .filter((file) => file.endsWith('.tgz'))
      .map((file) => ({ name: file, mtimeMs: fs.statSync(path.join(deployDir, file)).mtimeMs }))
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const old of tarballs.slice(keepCount)) {
      fs.rmSync(path.join(deployDir, old.name), { force: true });
    }
    if (tarballs.length > keepCount) {
      log(`pruned ${tarballs.length - keepCount} old deploy tarball(s)`);
    }
  }

  return {
    canRollBack: () => progress.cutOver,

    async prepareAndCutOver() {
      const pkgJsonPath = path.join(repoRoot, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) {
        throw new Error(`package.json is missing in ${repoRoot}`);
      }
      const pkgData = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      progress.pkgName = pkgData.name || appName;
      const pkgSegments = progress.pkgName.split('/');
      progress.expectedRuntimePath = path.join(runtimeDir, 'node_modules', ...pkgSegments);
      progress.expectedServerEntry = path.join(progress.expectedRuntimePath, 'dist-server', 'server', 'index.js');

      // Validate PM2 ecosystem contract up front before running an expensive build.
      assertFixedEcosystem();

      // Mirror fixed-runtime logs to `<cloudcliHome>/deploy.log` via hard link
      // once `deploy.lock` is held, so SSH operators watching `~/.cloudcli/deploy.log`
      // see Web-triggered deploys too without disturbing any active run.
      const deployLogPath = path.join(cloudcliHome, 'deploy.log');
      if (!sameInode(options.log, deployLogPath)) {
        const tempLink = `${deployLogPath}.${process.pid}.tmp`;
        try {
          fs.rmSync(tempLink, { force: true });
          fs.linkSync(options.log, tempLink);
          fs.renameSync(tempLink, deployLogPath);
        } catch (error) {
          fs.rmSync(tempLink, { force: true });
          log(`could not mirror update log to ${deployLogPath}: ${formatError(error)}`);
        }
      }

      fs.mkdirSync(cloudcliHome, { recursive: true });
      for (const entry of fs.readdirSync(cloudcliHome, { withFileTypes: true })) {
        const orphanPid = /^runtime-next-(\d+)$/.exec(entry.name)?.[1];
        if (entry.isDirectory() && orphanPid && !isProcessAlive(Number(orphanPid))) {
          fs.rmSync(path.join(cloudcliHome, entry.name), { recursive: true, force: true });
          log(`removed stale staging directory ${entry.name}`);
        }
      }

      progress.previousCommit = readInstalledCommit(progress.expectedRuntimePath);

      if (shouldBump) {
        const parts = String(pkgData.version || '1.0.0').split('.');
        if (parts.length >= 3) {
          parts[2] = String(Number.parseInt(parts[2], 10) + 1);
          pkgData.version = parts.join('.');
        } else {
          pkgData.version = `${pkgData.version || '1.0'}.1`;
        }
        fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkgData, null, 2)}\n`);
        log(`bumped version to v${pkgData.version}`);
        try {
          await captureCommand('git', [
            'commit', '--no-verify', '-m', `chore(release): v${pkgData.version}`, '--', pkgJsonPath,
          ], { cwd: repoRoot });
        } catch (error) {
          log(`warning: could not commit bumped package.json (${formatError(error)}); build fingerprint may carry -dirty`);
        }
      }

      step('build');
      await runShell('pnpm build', { cwd: repoRoot });
      const targetCommit = readInstalledCommit(repoRoot)
        || (await captureCommand('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }));

      step('pack');
      fs.mkdirSync(deployDir, { recursive: true });
      const packOutput = await captureCommand('pnpm', ['pack', '--pack-destination', deployDir], { cwd: repoRoot });
      const packLine = packOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
      if (!packLine) {
        throw new Error('pnpm pack did not output a tarball path');
      }
      const tarball = path.isAbsolute(packLine) ? packLine : path.join(deployDir, path.basename(packLine));
      if (!fs.existsSync(tarball)) {
        throw new Error(`packed tarball does not exist: ${tarball}`);
      }

      step('stage-install');
      const buildAllowlist = [progress.pkgName, 'better-sqlite3'];
      fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
      fs.mkdirSync(nextRuntimeDir, { recursive: true });
      fs.writeFileSync(path.join(nextRuntimeDir, 'package.json'), `${JSON.stringify({
        private: true,
        dependencies: { [progress.pkgName]: `file:${tarball}` },
      }, null, 2)}\n`);
      fs.writeFileSync(
        path.join(nextRuntimeDir, 'pnpm-workspace.yaml'),
        `allowBuilds:\n${buildAllowlist.map((name) => `  ${JSON.stringify(name)}: true`).join('\n')}\nstrictDepBuilds: false\n`,
      );

      const directEnv = {};
      for (const key of PROXY_ENV_KEYS) directEnv[key] = undefined;
      const installAttempts = [
        { label: 'direct registry (proxy stripped)', env: directEnv },
        { label: `official registry (${OFFICIAL_NPM_REGISTRY})`, env: { npm_config_registry: OFFICIAL_NPM_REGISTRY } },
      ];
      let installed = false;
      let lastInstallError = null;
      for (const attemptSpec of installAttempts) {
        log(`staging install: ${attemptSpec.label}`);
        try {
          await runShell('pnpm install --prod --config.node-linker=hoisted', {
            cwd: nextRuntimeDir,
            env: attemptSpec.env,
          });
          installed = true;
          break;
        } catch (error) {
          lastInstallError = error;
          log(`staging install attempt "${attemptSpec.label}" failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!installed) {
        throw new Error(`staging install failed in ${nextRuntimeDir}: ${lastInstallError instanceof Error ? lastInstallError.message : 'all attempts failed'}`);
      }

      const stagedPkgDir = path.join(nextRuntimeDir, 'node_modules', ...pkgSegments);
      const stagedEntry = path.join(stagedPkgDir, 'dist-server', 'server', 'index.js');
      if (!fs.existsSync(stagedEntry)) {
        throw new Error(`staged runtime is missing server entrypoint: ${stagedEntry}`);
      }
      await ensureNativeDependencies(stagedPkgDir);

      throwIfSignaled('cutover');
      step('cutover');
      assertFixedEcosystem();
      markEnvironmentModified();
      recoveryProtected = true;
      try {
        fs.rmSync(previousRuntimeDir, { recursive: true, force: true });
        if (fs.existsSync(runtimeDir)) fs.renameSync(runtimeDir, previousRuntimeDir);
        fs.renameSync(nextRuntimeDir, runtimeDir);
        progress.cutOver = true;
      } catch (error) {
        if (!fs.existsSync(runtimeDir) && fs.existsSync(previousRuntimeDir)) {
          fs.renameSync(previousRuntimeDir, runtimeDir);
        }
        throw new Error(`Failed to cut over fixed runtime: ${error instanceof Error ? error.message : String(error)}`);
      }
      log(`cut over fixed runtime to ${progress.expectedRuntimePath}`);
      return { targetCommit, targetAppRoot: progress.expectedRuntimePath };
    },

    async restart() {
      await startOrRestartFixedRuntime();
    },

    async rollBack() {
      try {
        if (!restorePreviousRuntime()) {
          return 'no previous runtime exists in runtime-previous to restore.';
        }
        await startOrRestartFixedRuntime();
        const problem = await findRestartProblem(progress.previousCommit, progress.expectedRuntimePath);
        if (problem) throw new Error(problem);
        await attempt('save rolled-back pm2 process list', () => runShell('pm2 save'));
        return null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`fixed-runtime rollback failed: ${message}`);
        return message;
      }
    },

    async cleanup() {
      await updateGlobalCliLink();
      pruneDeployTarballs(2);
    },
  };
}

// ── Shared Verification, PM2 & Process Management ───────────────────────────

// Returns null once the restarted server answers `/health` from the expected
// build 3 times in a row, else why it does not. Without an expected commit
// (legacy rollback), any 3 consecutive healthy answers count.
async function findRestartProblem(expectedCommit, targetAppRoot = root, timeoutMs = VERIFY_TIMEOUT_MS) {
  const healthUrl = restartedServerHealthUrl(targetAppRoot);
  const deadline = Date.now() + timeoutMs;
  log(`waiting for the server at ${healthUrl}${expectedCommit ? ` (commit ${expectedCommit})` : ''}`);
  let healthyChecks = 0;
  let otherCommit = null;
  while (Date.now() < deadline) {
    const answer = await readHealth(healthUrl);
    const expected = answer && (!expectedCommit || answer.commit === expectedCommit);
    otherCommit = answer && !expected ? answer.commit ?? 'an unknown build' : null;
    healthyChecks = expected ? healthyChecks + 1 : 0;
    if (healthyChecks >= VERIFY_HEALTHY_CHECKS) return null;
    await sleep(VERIFY_INTERVAL_MS);
  }
  return otherCommit
    ? `The server restarted on ${otherCommit} instead of ${expectedCommit}.`
    : `The server was not healthy within ${formatDuration(timeoutMs)} after the restart.`;
}

async function readHealth(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    return response.ok ? body : null;
  } catch (error) {
    log(`Health check unavailable: ${error.code ?? error.name}`);
    return null;
  }
}

function restartedServerHealthUrl(targetAppRoot = root) {
  const ecosystemApp = findEcosystemApp(targetAppRoot)?.app;
  const environment = {
    ...childEnvironment,
    ...ecosystemApp?.env_production,
    ...ecosystemApp?.env,
  };
  const host = getConnectableHost(environment.HOST);
  const port = environment.SERVER_PORT || environment.PORT || 3001;
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}/health`;
}

async function stopServer(targetAppRoot = root) {
  const healthUrl = restartedServerHealthUrl(targetAppRoot);
  let problem = null;
  for (let attemptIndex = 0; attemptIndex < STOP_ATTEMPTS; attemptIndex += 1) {
    if (attemptIndex > 0) await sleep(VERIFY_INTERVAL_MS);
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

async function isAnswering(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(5000) });
    return true;
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError';
  }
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

async function clearLeftoverVersion() {
  const leftovers = REPLACED_DIRECTORIES.map((name) => `${name}.old`).filter((name) => fs.existsSync(path.join(root, name)));
  if (leftovers.length === 0) return;
  const installedCommit = readInstalledCommit(root);
  if (!installedCommit || await findRestartProblem(installedCommit, root, LEFTOVER_CHECK_TIMEOUT_MS)) {
    throw new Error(`An earlier update left the previous version in ${leftovers.join(', ')}, and the installed one is not confirmed to work. `
      + 'Put these directories back, or delete them if they are not needed, before updating again.');
  }
  await removePreviousVersion();
}

function readInstalledCommit(appDirectory = root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDirectory, 'dist', 'build-info.json'), 'utf8')).commit ?? null;
  } catch (error) {
    log(`Cannot read build metadata in ${appDirectory}: ${error.code ?? error.name}`);
    return null;
  }
}

async function removePreviousVersion() {
  for (const name of REPLACED_DIRECTORIES) {
    if (fs.existsSync(path.join(root, name))) {
      await fs.promises.rm(path.join(root, `${name}.old`), { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

async function linkTree(from, to) {
  throwIfSignaled('backup-dependencies');
  if (!fs.existsSync(from)) return;
  await fs.promises.mkdir(to);
  const entries = await fs.promises.readdir(from, { withFileTypes: true });
  await Promise.all(entries.filter((entry) => !entry.isDirectory()).map(async (entry) => {
    throwIfSignaled('backup-dependencies');
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.promises.symlink(await fs.promises.readlink(source), target);
      return;
    }
    try {
      await fs.promises.link(source, target);
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null;
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EACCES' && code !== 'EMLINK') {
        throw error;
      }
      await fs.promises.copyFile(source, target);
    }
  }));
  for (const entry of entries) {
    if (entry.isDirectory()) await linkTree(path.join(from, entry.name), path.join(to, entry.name));
  }
}

function pm2RestartCommand(targetAppRoot = root) {
  const ecosystem = findEcosystemApp(targetAppRoot);
  return ecosystem
    ? `pm2 restart "${ecosystem.path}" --only ${appName} --update-env`
    : `pm2 restart ${appName}`;
}

function comparablePath(value) {
  return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
}

function sameInode(firstPath, secondPath) {
  try {
    const first = fs.statSync(firstPath);
    const second = fs.statSync(secondPath);
    return first.dev === second.dev && first.ino === second.ino;
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : null;
    if (code !== 'ENOENT') {
      log(`sameInode check failed (${firstPath}, ${secondPath}): ${formatError(error)}`);
    }
    return false;
  }
}

function findEcosystemApp(targetAppRoot = root) {
  const pm2Home = childEnvironment.PM2_HOME || path.join(os.homedir(), '.pm2');
  const ecosystemPath = path.join(pm2Home, 'ecosystem.config.cjs');
  try {
    if (fs.existsSync(ecosystemPath)) {
      const require = createRequire(import.meta.url);
      delete require.cache[require.resolve(ecosystemPath)];
      const app = require(ecosystemPath)?.apps?.find((entry) => entry?.name === appName);
      if (app?.cwd && comparablePath(app.cwd) === comparablePath(targetAppRoot)) {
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
  throwIfSignaled(name);
  log(`--- ${name}`);
  writeState({ step: name });
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(milliseconds) {
  throwIfSignaled();
  return new Promise((resolve, reject) => {
    const onAbort = (signal) => {
      if (recoveryProtected) return;
      clearTimeout(timer);
      activeSleepAborters.delete(onAbort);
      reject(new Error(signalInterruptMessage(signal)));
    };
    const timer = setTimeout(() => {
      activeSleepAborters.delete(onAbort);
      resolve();
    }, milliseconds);
    activeSleepAborters.add(onAbort);
  });
}

function mergeCommandEnv(extraEnvironment = {}) {
  const merged = { ...childEnvironment };
  for (const [key, value] of Object.entries(extraEnvironment)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

// Runs a direct executable without a shell in its own POSIX process group so
// timeouts kill grandchildren cleanly and paths with spaces need no escaping.
function execCommand(command, args, { cwd = defaultCommandCwd, env = {} } = {}) {
  const label = `${command} ${args.join(' ')}`;
  log(`$ ${label}`);
  return runChildProcess(
    () => spawn(command, args, {
      cwd: fs.existsSync(cwd) ? cwd : defaultCommandCwd,
      env: mergeCommandEnv(env),
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      detached: process.platform !== 'win32',
    }),
    label,
  );
}

// npm, pnpm, and pm2 are .cmd shims on Windows, which only a shell can launch.
// On timeout or termination signal the whole process group dies so grandchildren never outlive the job.
function runShell(commandLine, { cwd = defaultCommandCwd, env = {} } = {}) {
  log(`$ ${commandLine}`);
  return runChildProcess(
    () => spawn(commandLine, {
      cwd: fs.existsSync(cwd) ? cwd : defaultCommandCwd,
      env: mergeCommandEnv(env),
      stdio: ['ignore', logFd, logFd],
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
    }),
    commandLine,
  );
}

function captureCommand(command, args, { cwd = defaultCommandCwd, env = {} } = {}) {
  const label = `${command} ${args.join(' ')}`;
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    || (process.platform === 'win32' && ['npm', 'pnpm', 'pm2'].includes(command));
  return runChildProcess(
    () => spawn(command, args, {
      cwd: fs.existsSync(cwd) ? cwd : defaultCommandCwd,
      env: mergeCommandEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: useShell,
      windowsHide: true,
      detached: process.platform !== 'win32',
    }),
    label,
    { captureOutput: true },
  );
}

function runChildProcess(createChild, label, { captureOutput = false } = {}) {
  if (pendingTerminationSignal && !recoveryProtected) {
    return Promise.reject(new Error(signalInterruptMessage(pendingTerminationSignal, label)));
  }
  return new Promise((resolve, reject) => {
    const child = createChild();
    const stdoutChunks = [];
    const stderrChunks = [];
    if (captureOutput) {
      child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    }

    let settled = false;
    let timedOut = false;
    let abortedSignal = null;

    const terminateChild = (reason) => {
      killProcessTree(child.pid);
      try {
        child.kill('SIGKILL');
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : null;
        if (code !== 'ESRCH') {
          log(`Could not stop child process (${reason}): ${code ?? formatError(error)}`);
        }
      }
    };

    const abortFromSignal = (signal) => {
      if (settled || recoveryProtected) return;
      abortedSignal = signal;
      log(`Stopping active command due to ${signal}: ${label}`);
      terminateChild(signal);
    };
    activeCommandAborters.add(abortFromSignal);

    const timer = setTimeout(() => {
      timedOut = true;
      log(`TIMEOUT after ${formatDuration(COMMAND_TIMEOUT_MS)}: ${label}`);
      terminateChild('timeout');
    }, COMMAND_TIMEOUT_MS);

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeCommandAborters.delete(abortFromSignal);
      if (error) reject(error);
      else resolve(value);
    };

    child.on('error', (error) => {
      if (abortedSignal) {
        finish(new Error(signalInterruptMessage(abortedSignal, label)));
        return;
      }
      if (timedOut) {
        finish(new Error(`${label} timed out after ${formatDuration(COMMAND_TIMEOUT_MS)}`));
        return;
      }
      finish(error);
    });

    child.on('close', (code, signal) => {
      if (abortedSignal) {
        finish(new Error(signalInterruptMessage(abortedSignal, label)));
        return;
      }
      if (timedOut) {
        finish(new Error(`${label} timed out after ${formatDuration(COMMAND_TIMEOUT_MS)}`));
        return;
      }
      const stderr = captureOutput ? Buffer.concat(stderrChunks).toString('utf8').trim() : '';
      if (code !== 0) {
        finish(new Error(`${label} exited with code ${code}${signal ? ` (signal ${signal})` : ''}${stderr ? `: ${stderr}` : ''}`));
        return;
      }
      finish(null, captureOutput ? Buffer.concat(stdoutChunks).toString('utf8').trim() : undefined);
    });
  });
}

function formatDuration(milliseconds) {
  return milliseconds >= 60000 ? `${Math.round(milliseconds / 60000)}m` : `${milliseconds}ms`;
}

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
  const formatted = `[${new Date().toISOString()}] ${line}\n`;
  if (!logClosed) {
    fs.writeSync(logFd, formatted);
  } else {
    process.stderr.write(formatted);
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(options.state, 'utf8'));
  } catch (error) {
    log(`Cannot read update state: ${error.code ?? error.name}`);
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
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      parsed[key] = '1';
    } else {
      parsed[key] = next;
      index += 1;
    }
  }
  return parsed;
}
