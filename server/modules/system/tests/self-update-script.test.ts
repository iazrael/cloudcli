import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

import { conflictingDataSetting } from '../../../../shared/updatePackage.js';
import { isProcessAlive } from '../../../../shared/processLock.js';

/**
 * Drives the real `scripts/self-update.mjs` and `scripts/deploy.mjs` across
 * both `git-checkout` and `fixed-runtime` strategies in throwaway directories.
 * npm, pnpm, and pm2 are stubs on PATH/PNPM_HOME, so no real PM2 daemon is
 * touched, and a local HTTP server plays the restarted CloudCLI `/health`.
 */

const APP_ROOT = findApplicationRoot(getModuleDirectory(import.meta.url));
const SCRIPT_PATH = path.join(APP_ROOT, 'scripts', 'self-update.mjs');
const DEPLOY_CLI_PATH = path.join(APP_ROOT, 'scripts', 'deploy.mjs');
const JOB_ID = 'job-1';

type Scenario = {
  /** Pulls one commit that changes the dependencies instead of rebuilding HEAD. */
  pull?: boolean;
  /** HTTP status for each /health request after the update's restart; the last one repeats. */
  healthStatuses?: number[];
  /** The commit /health names after the update's restart; the target when omitted. */
  bootedCommit?: string;
  saveExitCode?: number;
  /** How `pm2 stop` fails once the update has restarted the server. */
  stopAfterRestart?: 'exits with an error' | 'leaves the server running';
  /** The npm command that fails. */
  failingCommand?: string;
  /** The port only the ecosystem file knows, as after an edited env block. */
  portFromEcosystem?: boolean;
  /** Leaves `.old` directories of an earlier run, with the server on this build. */
  leftoversWithServerOn?: 'the installed build' | 'the installed build, crash-looping' | 'another build' | 'no build';
  /** Holds the deployment lock with this process's pid. */
  deploying?: boolean;
  failStateWrite?: boolean;
  signalOnRestart?: boolean;
  /** Sends a termination signal to the runner while the server is stopped inside `npm install`. */
  signalDuringInstall?: NodeJS.Signals;
  expectedExitCode?: number;
};

type FixedRuntimeScenario = {
  embeddedDatabase?: boolean;
  dataLocation?: 'dotenv' | 'staging';
  registry?: boolean;
  wrongVersion?: boolean;
  healthStatuses?: number[];
  bootedCommit?: string;
  /** Fails the first direct staging install so the runner must fall back to the official registry. */
  failDirectInstall?: boolean;
  /** Removes package.json from the source checkout to verify pre-flight failure. */
  missingPackageJson?: boolean;
  /** Spawns a grandchild inside `pnpm build` that sleeps forever, testing process-group timeout reaping. */
  hangInBuild?: boolean;
  commandTimeoutMs?: number;
};

const STUB = `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const [tool, ...args] = process.argv.slice(2);
const scenario = JSON.parse(process.env.STUB_SCENARIO);
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, content);
};
if (tool === 'npm') {
  if (args.includes('build:client')) write('dist.next/index.html', 'new');
  if (args.includes('install')) {
    if (scenario.signalDuringInstall) {
      write('node_modules/dependency/index.js', 'partial-install');
      fs.writeFileSync(process.env.STUB_INSTALL_READY, '1');
      setInterval(() => {}, 1000);
      return;
    }
    write('node_modules/dependency/index.js', 'new');
  }
  if (args.includes('build:server')) {
    write('dist-server.next/server/index.js', 'new');
    spawnSync(process.execPath, [process.env.STUB_PROMOTE], { stdio: 'inherit' });
    if (scenario.failStateWrite) {
      const file = path.resolve('../state.json');
      fs.mkdirSync(file + '.' + JSON.parse(fs.readFileSync(file)).pid + '.tmp');
      process.exit(1);
    }
  }
  process.exit(scenario.failingCommand && args.includes(scenario.failingCommand) ? 1 : 0);
}
fs.appendFileSync(process.env.STUB_PM2_CALLS, args[0] + '\\n');
if (scenario.signalOnRestart && args[0] === 'restart') process.kill(JSON.parse(fs.readFileSync('../state.json')).pid, 'SIGTERM');
if (process.env.CLOUDCLI_KEEP_PREVIOUS_BUILD) process.exit(1);
const restarted = fs.readFileSync(process.env.STUB_PM2_CALLS, 'utf8').includes('restart');
if (args[0] === 'stop' && restarted && scenario.stopAfterRestart === 'exits with an error') process.exit(1);
process.exit(args[0] === 'save' ? scenario.saveExitCode ?? 0 : 0);
`;

async function runUpdate(context: TestContext, scenario: Scenario) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'self-update-'));
  context.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const root = path.join(base, 'repo');
  const bin = path.join(base, 'bin');
  const pm2Home = path.join(base, 'pm2');
  for (const directory of [root, bin, pm2Home]) mkdirSync(directory);

  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim();
  const commitManifest = (version: string) => {
    for (const file of ['package.json', 'package-lock.json']) writeFileSync(path.join(root, file), JSON.stringify({ version }));
    git('add', '.');
    git('commit', '--quiet', '-m', version);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch', 'main');
  writeFileSync(path.join(root, '.gitignore'), 'dist*\nnode_modules*\n');
  const fromCommit = commitManifest('1.0.0');
  let targetCommit = fromCommit;
  if (scenario.pull) {
    targetCommit = commitManifest('2.0.0');
    git('clone', '--quiet', '--bare', root, path.join(base, 'remote.git'));
    git('remote', 'add', 'origin', path.join(base, 'remote.git'));
    git('fetch', '--quiet', 'origin');
    git('reset', '--quiet', '--hard', fromCommit);
    git('branch', '--quiet', '--set-upstream-to', 'origin/main');
  }
  const installed = {
    client: path.join(root, 'dist', 'index.html'),
    server: path.join(root, 'dist-server', 'server', 'index.js'),
    dependency: path.join(root, 'node_modules', 'dependency', 'index.js'),
  };
  for (const file of Object.values(installed)) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'old');
  }
  if (scenario.leftoversWithServerOn) {
    writeFileSync(path.join(root, 'dist', 'build-info.json'), JSON.stringify({ commit: fromCommit }));
    for (const name of ['dist.old', 'dist-server.old', 'node_modules.old']) mkdirSync(path.join(root, name));
  }

  const stubPath = path.join(base, 'stub.cjs');
  writeFileSync(stubPath, STUB);
  for (const tool of ['npm', 'pm2']) {
    if (process.platform === 'win32') {
      writeFileSync(path.join(bin, `${tool}.cmd`), `@"${process.execPath}" "${stubPath}" ${tool} %*\r\n`);
    } else {
      writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${stubPath}" ${tool} "$@"\n`);
      chmodSync(path.join(bin, tool), 0o755);
    }
  }

  const callsPath = path.join(base, 'pm2-calls.txt');
  writeFileSync(callsPath, '');
  const pm2Calls = () => readFileSync(callsPath, 'utf8').split('\n').filter(Boolean);
  let healthRequests = 0;
  let leftoverChecks = 0;
  const statuses = scenario.healthStatuses ?? [200];
  const server = createServer((request, response) => {
    assert.equal(request.url, '/health');
    const calls = pm2Calls();
    if (calls.length === 0 && scenario.leftoversWithServerOn) {
      // A crash-looping server answers now and then, but never three times in a row.
      const isDown = scenario.leftoversWithServerOn === 'no build'
        || (scenario.leftoversWithServerOn === 'the installed build, crash-looping' && leftoverChecks % 3 === 2);
      leftoverChecks += 1;
      response.statusCode = isDown ? 503 : 200;
      response.end(JSON.stringify({ commit: scenario.leftoversWithServerOn === 'another build' ? 'ffff' : fromCommit }));
      return;
    }
    if (calls.at(-1) === 'stop' && !(scenario.stopAfterRestart && calls.includes('restart'))) {
      // A stopped server does not answer.
      request.socket.destroy();
      return;
    }
    // The restart that follows a rollback brings the previous server back.
    const rolledBack = readFileSync(installed.server, 'utf8') === 'old';
    response.statusCode = rolledBack ? 200 : statuses[Math.min(healthRequests, statuses.length - 1)];
    healthRequests += 1;
    response.end(JSON.stringify({ commit: rolledBack ? fromCommit : scenario.bootedCommit ?? targetCommit }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = String((server.address() as AddressInfo).port);
  if (scenario.portFromEcosystem) {
    const app = { name: 'test-app', cwd: root, env: { SERVER_PORT: port } };
    writeFileSync(path.join(pm2Home, 'ecosystem.config.cjs'), `module.exports = ${JSON.stringify({ apps: [app] })};`);
  }

  const statePath = path.join(base, 'state.json');
  const logPath = path.join(base, 'update.log');
  const updateLockPath = path.join(base, 'update.lock');
  const deployLockPath = path.join(base, 'deploy.lock');
  const installReadyPath = path.join(base, 'install-ready');
  writeFileSync(statePath, JSON.stringify({ id: JOB_ID, state: 'running', error: null }));
  // The server that launched the runner holds the claim.
  writeFileSync(updateLockPath, JSON.stringify({ pid: process.pid }));
  const staged = ['dist.next', 'dist-server.next'].map((name) => path.join(root, name));
  if (scenario.deploying) staged.forEach((dir) => mkdirSync(dir));
  if (scenario.deploying) writeFileSync(deployLockPath, JSON.stringify({ pid: process.pid }));

  // Windows spells the variable "Path"; two spellings would race each other.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  const child = spawn(process.execPath, [
    SCRIPT_PATH, 'run', '--root', root, '--mode', scenario.pull ? 'pull' : 'rebuild', '--app', 'test-app',
    '--state', statePath, '--log', logPath, '--deploy-lock', deployLockPath,
  ], {
    cwd: root,
    env: {
      ...environment,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      PM2_HOME: pm2Home,
      HOST: '127.0.0.1',
      SERVER_PORT: scenario.portFromEcosystem ? '1' : port,
      SELF_UPDATE_VERIFY_TIMEOUT_MS: '3000',
      SELF_UPDATE_VERIFY_INTERVAL_MS: '20',
      STUB_SCENARIO: JSON.stringify(scenario),
      STUB_PROMOTE: path.join(APP_ROOT, 'scripts', 'promote-dist-server.mjs'),
      STUB_PM2_CALLS: callsPath,
      STUB_INSTALL_READY: installReadyPath,
    },
    stdio: 'inherit',
    windowsHide: true,
  });
  const closedPromise = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (scenario.signalDuringInstall) {
    const deadline = Date.now() + 5000;
    while (!existsSync(installReadyPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(existsSync(installReadyPath), true, 'npm install started with the server stopped');
    child.kill(scenario.signalDuringInstall);
  }
  const exitCode = await closedPromise;
  if (scenario.deploying) assert.ok(staged.every((dir) => existsSync(dir)), 'leave other builds intact');

  assert.equal(exitCode, scenario.expectedExitCode ?? 0);
  assert.equal(existsSync(updateLockPath), false, 'the update lock is released');
  assert.equal(existsSync(deployLockPath), scenario.deploying === true, 'only the own deployment lock is released');
  return {
    pm2Calls: pm2Calls(),
    state: JSON.parse(readFileSync(statePath, 'utf8')) as { id: string; state: string; error: string | null; step?: string | null; pid?: number | null },
    log: readFileSync(logPath, 'utf8'),
    healthRequests,
    installed: Object.fromEntries(Object.entries(installed).map(([name, file]) => [name, readFileSync(file, 'utf8')])),
    commit: git('rev-parse', 'HEAD') === fromCommit ? 'old' : 'new',
    dirty: git('status', '--porcelain'),
    leftovers: ['dist.old', 'dist-server.old', 'node_modules.old'].filter((name) => existsSync(path.join(root, name))),
  };
}

test('succeeds once the new server stays healthy on the target build', async (context) => {
  const result = await runUpdate(context, { healthStatuses: [200, 503, 200] });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
  assert.equal(result.healthRequests, 5, 'an unhealthy answer restarts the count of three');
  assert.equal(result.state.state, 'succeeded');
  assert.deepEqual(result.installed, { client: 'new', server: 'new', dependency: 'old' });
  assert.deepEqual(result.leftovers, []);
  assert.match(result.log, /pm2 process list saved/);
});

test('checks the port from the ecosystem file the restart applied', async (context) => {
  const result = await runUpdate(context, { portFromEcosystem: true });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
});

test('installs changed dependencies with the server stopped', async (context) => {
  const result = await runUpdate(context, { pull: true });
  assert.deepEqual(result.pm2Calls, ['stop', 'restart', 'save']);
  assert.equal(result.commit, 'new');
  assert.deepEqual(result.installed, { client: 'new', server: 'new', dependency: 'new' });
  assert.deepEqual(result.leftovers, []);
});

for (const { name, scenario, error } of [
  { name: 'never becomes healthy', scenario: { healthStatuses: [503] }, error: /not healthy within/ },
  { name: 'boots another build', scenario: { bootedCommit: 'ffff' }, error: /restarted on ffff instead of/ },
]) {
  test(`puts everything back when the new server ${name}`, async (context) => {
    const result = await runUpdate(context, { pull: true, ...scenario });
    assert.deepEqual(result.pm2Calls, ['stop', 'restart', 'stop', 'restart'], 'the new server is down while its files are replaced');
    assert.equal(result.state.state, 'failed');
    assert.match(result.state.error ?? '', error);
    assert.doesNotMatch(result.state.error ?? '', /Rolling back failed/);
    assert.equal(result.commit, 'old');
    assert.equal(result.dirty, '');
    assert.deepEqual(result.installed, { client: 'old', server: 'old', dependency: 'old' });
    assert.deepEqual(result.leftovers, []);
  });
}

test('stops a crash-looping server before it puts a rebuilt version back', async (context) => {
  const result = await runUpdate(context, { healthStatuses: [503] });
  assert.deepEqual(result.pm2Calls, ['restart', 'stop', 'restart']);
  assert.deepEqual(result.installed, { client: 'old', server: 'old', dependency: 'old' });
});

test('replaces nothing under a new server that cannot be stopped', async (context) => {
  for (const stopAfterRestart of ['exits with an error', 'leaves the server running'] as const) {
    const result = await runUpdate(context, { pull: true, healthStatuses: [503], stopAfterRestart });
    assert.deepEqual(result.pm2Calls, ['stop', 'restart', 'stop', 'stop', 'stop'], stopAfterRestart);
    assert.equal(result.state.state, 'failed');
    assert.match(result.state.error ?? '', /not healthy within.*Rolling back failed too: Could not stop test-app/);
    assert.equal(result.commit, 'new');
    assert.deepEqual(result.installed, { client: 'new', server: 'new', dependency: 'new' });
    assert.deepEqual(result.leftovers, ['dist.old', 'dist-server.old', 'node_modules.old'], 'the previous version stays available');
  }
});

test('keeps what an earlier rollback left behind until the installed build is proven', async (context) => {
  for (const leftoversWithServerOn of ['another build', 'no build', 'the installed build, crash-looping'] as const) {
    const result = await runUpdate(context, { pull: true, leftoversWithServerOn });
    assert.deepEqual(result.pm2Calls, [], leftoversWithServerOn);
    assert.equal(result.state.state, 'failed');
    assert.match(result.state.error ?? '', /left the previous version in node_modules\.old, dist-server\.old, dist\.old/);
    assert.equal(result.commit, 'old');
    assert.deepEqual(result.leftovers, ['dist.old', 'dist-server.old', 'node_modules.old']);
  }

  const proven = await runUpdate(context, { pull: true, leftoversWithServerOn: 'the installed build' });
  assert.equal(proven.state.state, 'succeeded');
  assert.deepEqual(proven.leftovers, []);
});

test('a failed install or build puts the previous version back', async (context) => {
  for (const failingCommand of ['install', 'build:server']) {
    const result = await runUpdate(context, { pull: true, failingCommand });
    assert.deepEqual(result.pm2Calls, ['stop', 'restart'], failingCommand);
    assert.equal(result.state.state, 'failed');
    assert.equal(result.commit, 'old');
    assert.equal(result.installed.dependency, 'old');
    assert.equal(result.installed.client, 'old');
  }
});

test('SIGTERM during stopped dependency installation aborts npm install, rolls back checkout and node_modules, and restarts the server', async (context) => {
  const result = await runUpdate(context, {
    pull: true,
    signalDuringInstall: 'SIGTERM',
    expectedExitCode: 143,
  });
  assert.deepEqual(result.pm2Calls, ['stop', 'restart'], 'the stopped server is brought back up during rollback');
  assert.equal(result.state.state, 'failed');
  assert.equal(result.state.step, null);
  assert.match(result.state.error ?? '', /Interrupted by SIGTERM; rolling back changes to restore the service/);
  assert.doesNotMatch(result.state.error ?? '', /Rolling back failed/);
  assert.doesNotMatch(result.state.error ?? '', /before modifying/);
  assert.equal(result.commit, 'old');
  assert.equal(result.dirty, '');
  assert.deepEqual(result.installed, { client: 'old', server: 'old', dependency: 'old' });
  assert.deepEqual(result.leftovers, []);
});

test('waits for no one while a deployment runs and touches nothing', async (context) => {
  const result = await runUpdate(context, { pull: true, deploying: true });
  assert.deepEqual(result.pm2Calls, []);
  assert.equal(result.state.state, 'failed');
  assert.match(result.state.error ?? '', /deployment/);
  assert.deepEqual(result.installed, { client: 'old', server: 'old', dependency: 'old' });
});

test('a failing save neither fails nor rolls back the update', async (context) => {
  const result = await runUpdate(context, { saveExitCode: 1 });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
  assert.equal(result.state.state, 'succeeded');
  assert.equal(result.state.error, null);
  assert.match(result.log, /could not save the pm2 process list/);
});

const FIXED_RUNTIME_STUB = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const [tool, ...args] = process.argv.slice(2);
const cfg = JSON.parse(process.env.FIXED_STUB_CFG);
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

if (tool === 'npm') {
  if (!args.includes('@azrael/cloudcli@2.40.0')) process.exit(1);
  const root = path.join(process.cwd(), 'node_modules/@azrael/cloudcli');
  const cli = 'dist-server/server/modules/cli/cli.js';
  write(path.join(root, 'package.json'), JSON.stringify({ name: '@azrael/cloudcli', version: '2.40.0', bin: {cloudcli:cli} }));
  write(path.join(root, 'dist/build-info.json'), JSON.stringify({commit:cfg.targetCommit}));
  write(path.join(root, 'dist/index.html'), 'new-client');
  write(path.join(root, 'dist-server/server/index.js'), 'new-server');
  write(path.join(root, 'scripts/self-update.mjs'), '');
  write(path.join(root, cli), '');
  fs.chmodSync(path.join(root, cli), 0o755);
  write(path.join(root, 'node_modules/better-sqlite3/index.js'), 'module.exports = class { close() {} }');
  write(path.join(root, 'node_modules/node-pty/index.js'), '');
  process.exit(0);
}
if (tool === 'pnpm') {
  fs.appendFileSync(cfg.recordPath, JSON.stringify({
    cmd: args[0],
    pnpmHome: process.env.PNPM_HOME ?? null,
    pmId: process.env.pm_id ?? null,
    pmName: process.env.name ?? null,
    httpProxy: process.env.http_proxy ?? null,
    registry: process.env.npm_config_registry ?? null,
  }) + '\\n');

  if (args[0] === 'build') {
    if (cfg.hangInBuild) {
      const sleeper = process.platform === 'win32'
        ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
        : spawn('sleep', ['60'], { stdio: 'ignore' });
      fs.writeFileSync(cfg.grandchildPidPath, String(sleeper.pid));
      setInterval(() => {}, 1000);
      return;
    }
    write(path.join(cfg.sourceRepo, 'dist', 'build-info.json'), JSON.stringify({ commit: cfg.targetCommit }));
    write(path.join(cfg.sourceRepo, 'dist', 'index.html'), 'new-client');
    write(path.join(cfg.sourceRepo, 'dist-server', 'server', 'index.js'), 'new-server');
    write(path.join(cfg.sourceRepo, 'dist-server', 'server', 'modules', 'cli', 'cli.js'), '#!/usr/bin/env node\\n');
    process.exit(0);
  }
  if (args[0] === 'pack') {
    const destIdx = args.indexOf('--pack-destination');
    const destDir = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
    const tgz = path.join(destDir, 'cloudcli-new.tgz');
    write(tgz, 'tarball-bytes');
    console.log(tgz);
    process.exit(0);
  }
  if (args[0] === 'install') {
    // npm test can set npm_config_registry for both attempts. Only the first strips the fixture proxy.
    if (cfg.failDirectInstall && !process.env.http_proxy) {
      console.error('simulated direct registry failure');
      process.exit(1);
    }
    const pkgDir = path.join(process.cwd(), 'node_modules', '@azrael', 'cloudcli');
    write(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@azrael/cloudcli', version: '2.40.0' }));
    write(path.join(pkgDir, 'dist', 'build-info.json'), JSON.stringify({ commit: cfg.targetCommit }));
    write(path.join(pkgDir, 'dist', 'index.html'), 'new-client');
    write(path.join(pkgDir, 'dist-server', 'server', 'index.js'), 'new-server');
    write(path.join(pkgDir, 'dist-server', 'server', 'modules', 'cli', 'cli.js'), '#!/usr/bin/env node\\n');

    const sqliteDir = path.join(process.cwd(), 'node_modules', 'better-sqlite3');
    write(path.join(sqliteDir, 'package.json'), JSON.stringify({ name: 'better-sqlite3', version: '12.0.0' }));
    write(path.join(sqliteDir, 'build', 'Release', 'better_sqlite3.node'), 'binary');

    const ptyDir = path.join(process.cwd(), 'node_modules', 'node-pty');
    write(path.join(ptyDir, 'package.json'), JSON.stringify({ name: 'node-pty', version: '1.2.0' }));
    const helper = path.join(ptyDir, 'prebuilds', 'darwin-arm64', 'spawn-helper');
    write(helper, 'helper');
    fs.chmodSync(helper, 0o644);
    process.exit(0);
  }
  if (args[0] === 'bin' && args[1] === '-g') {
    console.log(cfg.globalBinDir);
    process.exit(0);
  }
  if (args[0] === 'root' && args[1] === '-g') {
    console.log(path.join(cfg.globalBinDir, 'node_modules'));
    process.exit(0);
  }
  process.exit(0);
}

if (tool === 'pm2') {
  if (args[0] === 'jlist') {
    const state = fs.existsSync(cfg.pm2StatePath)
      ? JSON.parse(fs.readFileSync(cfg.pm2StatePath, 'utf8'))
      : [];
    console.log(JSON.stringify(state));
    process.exit(0);
  }
  fs.appendFileSync(cfg.pm2CallsPath, args[0] + '\\n');
  if (args[0] === 'delete') {
    fs.writeFileSync(cfg.pm2StatePath, '[]');
  } else if (args[0] === 'start' || args[0] === 'restart') {
    fs.writeFileSync(cfg.pm2StatePath, JSON.stringify([{
      name: 'test-app',
      pm_id: 1,
      pm2_env: { pm_exec_path: cfg.expectedServerEntry, pm_cwd: cfg.expectedRuntimePath },
    }]));
  }
  process.exit(0);
}
`;

async function runFixedRuntimeDeploy(context: TestContext, scenario: FixedRuntimeScenario = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'fixed-runtime-update-'));
  context.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  const runtimeHome = path.join(base, 'cloudcli-home');
  const sourceRepo = path.join(base, 'source-repo');
  const bin = path.join(base, 'bin');
  const pnpmHome = path.join(base, 'pnpm-home');
  const globalBinDir = path.join(base, 'global-bin');
  const pm2Home = path.join(base, 'pm2');
  for (const dir of [runtimeHome, sourceRepo, bin, pnpmHome, globalBinDir, pm2Home]) {
    mkdirSync(dir, { recursive: true });
  }

  // Initialize source git repo with a new commit (`targetCommit`).
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: sourceRepo, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch', 'main');
  writeFileSync(path.join(sourceRepo, 'package.json'), JSON.stringify({ name: '@azrael/cloudcli', version: '2.39.0' }));
  git('add', '.');
  git('commit', '--quiet', '-m', 'base');
  const fromCommit = git('rev-parse', 'HEAD');
  writeFileSync(path.join(sourceRepo, 'package.json'), JSON.stringify({ name: '@azrael/cloudcli', version: '2.40.0' }));
  git('add', '.');
  git('commit', '--quiet', '-m', 'next');
  const targetCommit = git('rev-parse', 'HEAD');
  if (scenario.missingPackageJson) {
    rmSync(path.join(sourceRepo, 'package.json'));
  }

  // Seed existing live runtime (`old-server` at `fromCommit`), a dead orphan staging dir, and 2 old tarballs.
  const expectedRuntimePath = path.join(runtimeHome, 'runtime', 'node_modules', '@azrael', 'cloudcli');
  const expectedServerEntry = path.join(expectedRuntimePath, 'dist-server', 'server', 'index.js');
  mkdirSync(path.join(expectedRuntimePath, 'dist'), { recursive: true });
  mkdirSync(path.dirname(expectedServerEntry), { recursive: true });
  writeFileSync(path.join(expectedRuntimePath, 'dist', 'build-info.json'), JSON.stringify({ commit: fromCommit }));
  writeFileSync(path.join(expectedRuntimePath, 'dist', 'index.html'), 'old-client');
  writeFileSync(expectedServerEntry, 'old-server');
  writeFileSync(path.join(expectedRuntimePath, 'package.json'), JSON.stringify({ version: '2.39.0' }));

  if (scenario.dataLocation === 'dotenv') {
    writeFileSync(path.join(expectedRuntimePath, '.env'), 'DATABASE_PATH=./auth.db');
  }
  const orphanStaging = path.join(runtimeHome, 'runtime-next-999999');
  mkdirSync(orphanStaging, { recursive: true });
  const deployDir = path.join(runtimeHome, 'deploy');
  mkdirSync(deployDir, { recursive: true });
  for (const [idx, oldName] of ['old-1.tgz', 'old-2.tgz'].entries()) {
    const tgzPath = path.join(deployDir, oldName);
    writeFileSync(tgzPath, 'old');
    const past = new Date(Date.now() - (10_000 - idx * 1000));
    utimesSync(tgzPath, past, past);
  }

  // Local `/health` server reflects whichever build currently occupies `expectedRuntimePath`.
  const statuses = scenario.healthStatuses ?? [200];
  let healthRequests = 0;
  const server = createServer((request, response) => {
    assert.equal(request.url, '/health');
    const liveServerCode = existsSync(expectedServerEntry) ? readFileSync(expectedServerEntry, 'utf8') : 'missing';
    const isOldBuild = liveServerCode === 'old-server';
    response.statusCode = isOldBuild ? 200 : statuses[Math.min(healthRequests, statuses.length - 1)];
    if (!isOldBuild) healthRequests += 1;
    response.end(JSON.stringify({
      version: isOldBuild || scenario.wrongVersion ? '2.39.0' : '2.40.0',
      commit: isOldBuild ? fromCommit : (scenario.bootedCommit ?? targetCommit),
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = String((server.address() as AddressInfo).port);

  writeFileSync(
    path.join(pm2Home, 'ecosystem.config.cjs'),
    `module.exports = ${JSON.stringify({
      apps: [{
        name: 'test-app',
        cwd: expectedRuntimePath,
        script: expectedServerEntry,
        env: {
          SERVER_PORT: port, HOST: '127.0.0.1',
          DATABASE_PATH: scenario.dataLocation === 'dotenv' ? undefined
            : path.join(runtimeHome, scenario.embeddedDatabase ? 'runtime' : 'runtime-data', 'auth.db'),
          CLOUDCLI_DATA_DIR: scenario.dataLocation === 'staging' ? orphanStaging : undefined,
        },
      }],
    })};`,
  );

  const stubPath = path.join(base, 'fixed-stub.cjs');
  const recordPath = path.join(base, 'pnpm-records.jsonl');
  const pm2CallsPath = path.join(base, 'pm2-calls.txt');
  const pm2StatePath = path.join(base, 'pm2-jlist.json');
  const grandchildPidPath = path.join(base, 'grandchild.pid');
  writeFileSync(stubPath, FIXED_RUNTIME_STUB);
  writeFileSync(recordPath, '');
  writeFileSync(pm2CallsPath, '');
  // Seed PM2 with a legacy path first so the strategy exercises delete + start migration on cutover.
  writeFileSync(pm2StatePath, JSON.stringify([{
    name: 'test-app',
    pm_id: 7,
    pm2_env: { pm_exec_path: '/legacy/index.js', pm_cwd: '/legacy' },
  }]));

  const installStub = (directory: string, tool: string) => {
    if (process.platform === 'win32') {
      writeFileSync(path.join(directory, `${tool}.cmd`), `@"${process.execPath}" "${stubPath}" ${tool} %*\r\n`);
    } else {
      const target = path.join(directory, tool);
      writeFileSync(target, `#!/bin/sh\nexec "${process.execPath}" "${stubPath}" ${tool} "$@"\n`);
      chmodSync(target, 0o755);
    }
  };
  // Place `pm2` on PATH, and `pnpm` ONLY inside `pnpmHome` (off PATH) to prove PNPM_HOME injection.
  installStub(bin, 'pm2');
  installStub(bin, 'npm');
  installStub(pnpmHome, 'pnpm');

  const statePath = path.join(base, 'updates', 'state.json');
  const logPath = path.join(base, 'updates', 'update.log');
  const updateLockPath = path.join(base, 'updates', 'update.lock');
  const deployLockPath = path.join(runtimeHome, 'deploy.lock');
  mkdirSync(path.dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ id: JOB_ID, mode: 'deploy', state: 'running', error: null }));
  writeFileSync(updateLockPath, JSON.stringify({ pid: process.pid }));

  // Filter any real pnpm directory out of inherited PATH so only `pnpmHome` provides `pnpm`.
  const filteredSystemPath = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => entry && !entry.toLowerCase().includes('pnpm'))
    .join(path.delimiter);
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));

  const child = spawn(process.execPath, [
    SCRIPT_PATH, 'run',
    '--root', expectedRuntimePath,
    '--strategy', 'fixed-runtime',
    ...(scenario.registry ? ['--mode', 'npm', '--version', '2.40.0'] : ['--mode', 'deploy', '--repo', sourceRepo]),
    '--app', 'test-app',
    '--state', statePath,
    '--log', logPath,
    '--deploy-lock', deployLockPath,
    '--runtime-home', runtimeHome,
  ], {
    cwd: os.tmpdir(),
    env: {
      ...environment,
      PATH: `${bin}${path.delimiter}${filteredSystemPath}`,
      PNPM_HOME: pnpmHome,
      PM2_HOME: pm2Home,
      pm_id: '42',
      name: 'cloudcli',
      http_proxy: 'http://127.0.0.1:7890',
      SELF_UPDATE_VERIFY_TIMEOUT_MS: '1500',
      SELF_UPDATE_VERIFY_INTERVAL_MS: '20',
      ...(scenario.commandTimeoutMs ? { SELF_UPDATE_COMMAND_TIMEOUT_MS: String(scenario.commandTimeoutMs) } : {}),
      FIXED_STUB_CFG: JSON.stringify({
        sourceRepo,
        targetCommit,
        recordPath,
        pm2CallsPath,
        pm2StatePath,
        globalBinDir,
        expectedRuntimePath,
        expectedServerEntry,
        failDirectInstall: Boolean(scenario.failDirectInstall),
        hangInBuild: Boolean(scenario.hangInBuild),
        grandchildPidPath,
      }),
    },
    stdio: 'inherit',
    windowsHide: true,
  });

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });

  assert.equal(exitCode, 0);
  assert.equal(existsSync(updateLockPath), false, 'update.lock is released');
  assert.equal(existsSync(deployLockPath), false, 'deploy.lock is released');

  const pnpmRecords = readFileSync(recordPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, string | null>);

  return {
    state: JSON.parse(readFileSync(statePath, 'utf8')) as {
      id: string;
      state: string;
      installStrategy?: string;
      targetCommit?: string;
      error: string | null;
      step: string | null;
    },
    log: readFileSync(logPath, 'utf8'),
    pm2Calls: readFileSync(pm2CallsPath, 'utf8').split('\n').filter(Boolean),
    pnpmRecords,
    liveServer: readFileSync(expectedServerEntry, 'utf8'),
    liveClient: readFileSync(path.join(expectedRuntimePath, 'dist', 'index.html'), 'utf8'),
    orphanExists: existsSync(orphanStaging),
    previousExists: existsSync(path.join(runtimeHome, 'runtime-previous')),
    spawnHelperMode: existsSync(path.join(runtimeHome, 'runtime', 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'))
      ? statSync(path.join(runtimeHome, 'runtime', 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper')).mode & 0o111
      : 0,
    cliSymlinkTarget: existsSync(path.join(globalBinDir, 'test-app')) && lstatSync(path.join(globalBinDir, 'test-app')).isSymbolicLink()
      ? readlinkSync(path.join(globalBinDir, 'test-app'))
      : null,
    expectedCliEntry: path.join(expectedRuntimePath, 'dist-server', 'server', 'modules', 'cli', 'cli.js'),
    remainingTarballs: readdirSync(deployDir).filter((file) => file.endsWith('.tgz')),
    grandchildPid: existsSync(grandchildPidPath) ? Number(readFileSync(grandchildPidPath, 'utf8').trim()) : null,
    targetCommit,
    fromCommit,
  };
}

test('fixed-runtime strategy builds, stages with registry fallback, cuts over, verifies /health target commit, and updates CLI symlink', async (context) => {
  const result = await runFixedRuntimeDeploy(context, {
    failDirectInstall: true,
    healthStatuses: [200, 503, 200],
  });

  assert.equal(result.state.state, 'succeeded');
  assert.equal(result.state.installStrategy, 'fixed-runtime');
  assert.equal(result.state.targetCommit, result.targetCommit);
  assert.equal(result.state.error, null);
  assert.equal(result.liveServer, 'new-server');
  assert.equal(result.liveClient, 'new-client');
  assert.equal(result.orphanExists, false, 'stale runtime-next-<deadPid> directory was cleaned');
  assert.equal(result.previousExists, true, 'previous runtime is retained in runtime-previous');
  assert.notEqual(result.spawnHelperMode, 0, 'node-pty spawn-helper execute bit was restored');
  assert.equal(result.cliSymlinkTarget, result.expectedCliEntry);
  assert.equal(result.remainingTarballs.length, 2, 'tarballs were pruned to the newest 2');
  assert.deepEqual(result.pm2Calls, ['delete', 'start', 'save']);

  // Verify PM2 env stripping, PNPM_HOME injection, and two-tier install proxy handling.
  const installCalls = result.pnpmRecords.filter((rec) => rec.cmd === 'install');
  assert.equal(installCalls.length, 2);
  assert.equal(installCalls[0].pmId, null);
  assert.equal(installCalls[0].pmName, null);
  assert.equal(installCalls[0].httpProxy, null, 'first install attempt strips proxy variables');
  assert.equal(installCalls[1].httpProxy, 'http://127.0.0.1:7890', 'fallback attempt restores proxy for official registry');
  assert.equal(installCalls[1].registry, 'https://registry.npmjs.org');
});

for (const { name, scenario, expectedError } of [
  { name: 'stays unhealthy', scenario: { healthStatuses: [503] }, expectedError: /not healthy within/ },
  { name: 'boots the wrong commit', scenario: { bootedCommit: 'ffff' }, expectedError: /restarted on ffff instead of/ },
]) {
  test(`fixed-runtime strategy automatically rolls back to runtime-previous when the new server ${name}`, async (context) => {
    const result = await runFixedRuntimeDeploy(context, scenario);
    assert.equal(result.state.state, 'failed');
    assert.match(result.state.error ?? '', expectedError);
    assert.doesNotMatch(result.state.error ?? '', /Rolling back failed/);
    assert.equal(result.liveServer, 'old-server', 'previous runtime was restored');
    assert.equal(result.liveClient, 'old-client');
    assert.deepEqual(result.pm2Calls, ['delete', 'start', 'restart', 'save']);
  });
}

test('fixed-runtime strategy kills the entire child process group on command timeout without leaving orphan grandchildren', async (context) => {
  const result = await runFixedRuntimeDeploy(context, {
    hangInBuild: true,
    commandTimeoutMs: 2000,
  });

  assert.equal(result.state.state, 'failed');
  assert.match(result.state.error ?? '', /timed out after 2000ms/);
  assert.equal(result.liveServer, 'old-server', 'cutover never ran');
  assert.ok(result.grandchildPid && result.grandchildPid > 0, 'grandchild pid was recorded before timeout');

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isProcessAlive(result.grandchildPid)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(isProcessAlive(result.grandchildPid), false, 'grandchild in the timed-out process group was reaped');
});

test('fixed-runtime strategy fails before building when source package.json is missing', async (context) => {
  const result = await runFixedRuntimeDeploy(context, { missingPackageJson: true });
  assert.equal(result.state.state, 'failed');
  assert.match(result.state.error ?? '', /package\.json is missing/);
  assert.equal(result.pnpmRecords.length, 0);
  assert.equal(result.liveServer, 'old-server');
});

test('scripts/deploy.mjs refuses immediately when deploy.lock is held without truncating deploy.log', (context) => {
  const tempHome = mkdtempSync(path.join(os.tmpdir(), 'deploy-cli-lock-'));
  context.after(() => rmSync(tempHome, { recursive: true, force: true }));
  writeFileSync(path.join(tempHome, 'deploy.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  writeFileSync(path.join(tempHome, 'deploy.log'), 'active deploy output\n');

  const outcome = spawnSync(process.execPath, [DEPLOY_CLI_PATH], {
    cwd: APP_ROOT,
    env: { ...process.env, CLOUDCLI_RUNTIME_HOME: tempHome },
    encoding: 'utf8',
  });

  assert.equal(outcome.status, 1);
  assert.match(outcome.stderr, /已有部署或升级正在运行/);
  assert.equal(readFileSync(path.join(tempHome, 'deploy.log'), 'utf8'), 'active deploy output\n');
});

test('rolls back even when the state file becomes unwritable', async (context) => {
  const result = await runUpdate(context, { failStateWrite: true });
  assert.equal(result.installed.server, 'old');
  assert.match(result.log, /state/i);
});

test('a signal during verification still lets pm2 save finish', async (context) => {
  const result = await runUpdate(context, { signalOnRestart: true });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
});

test('fixed runtime installs a pinned registry version without a source build', async (context) => {
  const result = await runFixedRuntimeDeploy(context, { registry: true });
  assert.equal(result.state.state, 'succeeded', result.log);
  assert.equal(result.liveServer, 'new-server');
  assert.deepEqual(result.pnpmRecords, []);
});

test('fixed runtime rejects a matching commit with the wrong npm version', async (context) => {
  const result = await runFixedRuntimeDeploy(context, { registry: true, wrongVersion: true });
  assert.equal(result.state.state, 'failed');
  assert.equal(result.liveServer, 'old-server');
  assert.match(result.log, /rollback/);
});

for (const registry of [true, false]) {
  test(`protects runtime database before ${registry ? 'npm update' : 'source deploy'}`, async (context) => {
    const result = await runFixedRuntimeDeploy(context, { registry, embeddedDatabase: true });
    assert.equal(result.state.state, 'failed');
    assert.match(result.state.error ?? '', /DATABASE_PATH/);
    assert.equal(result.liveServer, 'old-server');
    assert.equal(result.previousExists, false);
    assert.deepEqual(result.pm2Calls, []);
  });
}

test('data checks follow aliases and keep adjacent directories eligible', (context) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'runtime-path-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const runtime = path.join(base, 'runtime');
  mkdirSync(runtime);
  symlinkSync(runtime, path.join(base, 'alias'), 'dir');
  assert.equal(conflictingDataSetting([runtime], { DATABASE_PATH: 'alias/new/auth.db' }, base), 'DATABASE_PATH');
  assert.equal(conflictingDataSetting([runtime], { CLOUDCLI_DATA_DIR: '.' }, runtime), 'CLOUDCLI_DATA_DIR');
  assert.equal(conflictingDataSetting([runtime], { DATABASE_PATH: 'runtime-data/auth.db' }, base), null);
  assert.equal(conflictingDataSetting([runtime], {}, base), null);
});

for (const dataLocation of ['dotenv', 'staging'] as const) {
  test(`preserves configured data before cleanup (${dataLocation})`, async (context) => {
    const result = await runFixedRuntimeDeploy(context, { dataLocation });
    assert.equal(result.state.state, 'failed');
    assert.match(result.state.error ?? '', /DATABASE_PATH|CLOUDCLI_DATA_DIR/);
    assert.equal(result.orphanExists, true);
    assert.deepEqual(result.pm2Calls, []);
  });
}
