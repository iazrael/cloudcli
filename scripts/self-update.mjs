#!/usr/bin/env node
// Unified update runner behind both Web updates (`POST /api/system/update`) and
// CLI deployments (`scripts/deploy.mjs`).
//
// Architecture: one runner lifecycle, three installation strategies:
// - `git-checkout`: pulls (`pull`) or rebuilds (`rebuild`) a git checkout in
//   place, keeping `*.old` backups of `node_modules`, `dist-server`, and `dist`.
// - `fixed-runtime`: builds and packs a source checkout (`--repo`), installs
//   production dependencies into an isolated `runtime-next-<pid>` staging tree,
//   and atomically swaps `~/.cloudcli/runtime` while keeping `runtime-previous`.
//
// - npm-global: replace one self-contained published package.
// All strategies share the same lock coordination (`update.lock` +
// `deploy.lock`), job state file (`state.json`), log stream, process-group
// command timeouts, PM2 restart, 3-consecutive `/health` target-commit checks,
// automatic rollback on failure, and post-verification `pm2 save`.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runtimeHome, stableVersion } from '../shared/updatePackage.js';
import { createGitCheckoutStrategy } from './update/git-checkout.mjs';
import { createFixedRuntimeStrategy } from './update/fixed-runtime.mjs';
import { createNpmGlobalStrategy } from './update/npm-global.mjs';
import { createCommands } from './update/process.mjs';
import { createServiceControl } from './update/pm2.mjs';
import {
  claimProcessLock,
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
const [phase, ...rawOptions] = process.argv.slice(2);
const options = parseOptions(rawOptions);

for (const required of ['root', 'mode', 'app', 'state', 'log']) {
  if (!options[required]) {
    console.error(`self-update: missing --${required}`);
    process.exit(64);
  }
}

const strategyName = options.strategy || (options.mode === 'deploy' ? 'fixed-runtime' : 'git-checkout');
const factories = new Map([
  ['git-checkout', createGitCheckoutStrategy],
  ['fixed-runtime', createFixedRuntimeStrategy],
  ['npm-global', createNpmGlobalStrategy],
]);
if (!factories.has(strategyName)) {
  console.error(`self-update: unknown --strategy "${strategyName}"`);
  process.exit(64);
}
if (options.mode === 'npm' && (!stableVersion(options.version) || strategyName === 'git-checkout')) {
  throw new Error('Invalid npm update plan');
}
if (strategyName === 'fixed-runtime' && !options.repo && options.mode !== 'npm') {
  console.error('self-update: fixed-runtime strategy requires --repo');
  process.exit(64);
}

const cloudcliHome = runtimeHome(options['runtime-home']);
// A fixed-runtime update renames `~/.cloudcli/runtime` during cutover, so the
// runner process itself must never hold its working directory inside `options.root`.
const launchCwd = strategyName !== 'git-checkout'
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
const defaultCommandCwd = strategyName !== 'git-checkout' ? cloudcliHome : root;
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


const commands = createCommands({
  defaultCommandCwd, childEnvironment, logFd, log, formatError, signalInterruptMessage,
  activeCommandAborters, interrupted: () => !recoveryProtected && pendingTerminationSignal,
  commandTimeout: COMMAND_TIMEOUT_MS,
});
const control = createServiceControl({
  root, appName, childEnvironment, supervised: options.supervised, runShell: commands.runShell, sleep, log,
  verifyTimeout: VERIFY_TIMEOUT_MS, verifyInterval: VERIFY_INTERVAL_MS,
});
function protectCutover() {
  markEnvironmentModified();
  recoveryProtected = true;
}
const context = {
  options, root, cloudcliHome, appName, cleanupCallbacks, childEnvironment, log, formatError,
  attempt, step, readInstalledCommit, throwIfSignaled, protectCutover, markEnvironmentModified,
  verifyTimeout: VERIFY_TIMEOUT_MS, ...commands, ...control,
};
let strategy;
let finalState = 'failed';
writeState({ pid: process.pid, installStrategy: strategyName, state: 'running', step: 'start' });
log(`self-update ${options.mode} (${strategyName}) started (pid ${process.pid}) in ${root}`);

try {
  if (!claimProcessLock(deployLockPath)) {
    throw new Error(`a deployment or another update is running (${deployLockPath})`);
  }
  strategy = factories.get(strategyName)(context);
  const { targetCommit, targetAppRoot } = await strategy.prepareAndCutOver();
  recoveryProtected = true;
  writeState({ state: 'restarting', step: 'restart', targetCommit });
  log(`build ready at ${targetCommit}; restarting ${appName}`);
  await strategy.restart();
  log('restart issued');
  const problem = await control.findRestartProblem(targetCommit, targetAppRoot, undefined, options.version);
  if (problem) throw new Error(problem);

  finalState = 'succeeded';
  recordOutcome({ state: finalState, step: null, finishedAt: new Date().toISOString() });
  log('update succeeded');
} catch (error) {
  recoveryProtected = true;
  let message = formatError(error);
  log(`FAILED: ${message}`);
  if (strategy?.canRollBack()) {
    log('--- rollback');
    recordOutcome({ state: 'running', step: 'rollback' });
    try {
      const problem = await strategy.rollBack();
      if (problem) message += ` Rolling back failed too: ${problem}`;
    } catch (rollbackError) {
      message += ` Rollback aborted: ${formatError(rollbackError)}`;
      log(message);
    }
  }
  recordOutcome({ state: 'failed', step: null, error: message, finishedAt: new Date().toISOString() });
}

// The outcome is recorded; nothing below may overturn a verified server.
if (finalState === 'succeeded') {
  if (!options.supervised) {
    await attempt('save the pm2 process list', async () => {
      await commands.runShell('pm2 save');
      log('pm2 process list saved');
    });
  }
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
function readInstalledCommit(appDirectory = root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDirectory, 'dist', 'build-info.json'), 'utf8')).commit ?? null;
  } catch (error) {
    log(`Cannot read build metadata in ${appDirectory}: ${error.code ?? error.name}`);
    return null;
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

function log(line) {
  const formatted = `[${new Date().toISOString()}] ${line}\n`;
  if (!logClosed) {
    try {
      fs.writeSync(logFd, formatted);
    } catch (error) {
      process.stderr.write(`Log write failed: ${formatError(error)}: ${formatted}`);
    }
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


// Disk errors must never prevent recovery or undo a verified installation.
function recordOutcome(patch) {
  try {
    writeState(patch);
  } catch (error) {
    log(`Cannot record update state: ${formatError(error)}`);
  }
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
