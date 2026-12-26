import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

/**
 * Drives the real scripts/self-update.mjs through an update of a throwaway
 * repository. npm and pm2 are stubs on PATH, so no real process list is
 * touched, and a local HTTP server plays the restarted CloudCLI.
 */

const APP_ROOT = findApplicationRoot(getModuleDirectory(import.meta.url));
const SCRIPT_PATH = path.join(APP_ROOT, 'scripts', 'self-update.mjs');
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
  /** Runs the deploy branch against a stub scripts/deploy.mjs exiting with this code. */
  deployExitCode?: number;
  /** Deploy scenario whose source repository has no scripts/deploy.mjs. */
  deployMissingScript?: boolean;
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
  if (args.includes('install')) write('node_modules/dependency/index.js', 'new');
  if (args.includes('build:server')) {
    write('dist-server.next/server/index.js', 'new');
    spawnSync(process.execPath, [process.env.STUB_PROMOTE], { stdio: 'inherit' });
  }
  process.exit(scenario.failingCommand && args.includes(scenario.failingCommand) ? 1 : 0);
}
fs.appendFileSync(process.env.STUB_PM2_CALLS, args[0] + '\\n');
if (process.env.CLOUDCLI_KEEP_PREVIOUS_BUILD) process.exit(1);
const restarted = fs.readFileSync(process.env.STUB_PM2_CALLS, 'utf8').includes('restart');
if (args[0] === 'stop' && restarted && scenario.stopAfterRestart === 'exits with an error') process.exit(1);
process.exit(args[0] === 'save' ? scenario.saveExitCode ?? 0 : 0);
`;

// Stands in for a source repository's scripts/deploy.mjs: records the
// environment the runner handed it and exits with the scripted code.
const DEPLOY_STUB = `
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(process.env.DEPLOY_STUB_OUT, JSON.stringify({
  pnpmHome: process.env.PNPM_HOME ?? null,
  pathHead: (process.env.PATH ?? '').split(path.delimiter)[0],
  pmId: process.env.pm_id ?? null,
  pmName: process.env.name ?? null,
}));
process.exit(Number(process.env.DEPLOY_STUB_EXIT ?? 0));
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
  writeFileSync(statePath, JSON.stringify({ id: JOB_ID, state: 'running', error: null }));
  // The server that launched the runner holds the claim.
  writeFileSync(updateLockPath, JSON.stringify({ pid: process.pid }));
  if (scenario.deploying) writeFileSync(deployLockPath, JSON.stringify({ pid: process.pid }));

  // The deploy branch runs the source repository's own deploy.mjs instead of
  // the checkout update; the stub records the environment it was handed.
  const deploying = scenario.deployExitCode !== undefined || scenario.deployMissingScript === true;
  const sourceRepo = path.join(base, 'source');
  const deployRecordPath = path.join(base, 'deploy-record.json');
  mkdirSync(path.join(sourceRepo, 'scripts'), { recursive: true });
  if (!scenario.deployMissingScript) writeFileSync(path.join(sourceRepo, 'scripts', 'deploy.mjs'), DEPLOY_STUB);

  // Windows spells the variable "Path"; two spellings would race each other.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  const child = spawn(process.execPath, [
    SCRIPT_PATH, 'run', '--root', root, '--mode', deploying ? 'deploy' : scenario.pull ? 'pull' : 'rebuild', '--app', 'test-app',
    '--state', statePath, '--log', logPath, '--deploy-lock', deployLockPath,
    ...(deploying ? ['--repo', sourceRepo] : []),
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
      ...(deploying ? {
        // The runner must strip the supervisor's own keys before spawning.
        pm_id: '42', name: 'cloudcli',
        DEPLOY_STUB_OUT: deployRecordPath,
        DEPLOY_STUB_EXIT: String(scenario.deployExitCode ?? 0),
      } : {}),
    },
    stdio: 'inherit',
    windowsHide: true,
  });
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });

  assert.equal(exitCode, 0);
  assert.equal(existsSync(updateLockPath), false, 'the update lock is released');
  assert.equal(existsSync(deployLockPath), scenario.deploying === true, 'only the own deployment lock is released');
  return {
    pm2Calls: pm2Calls(),
    state: JSON.parse(readFileSync(statePath, 'utf8')) as { id: string; state: string; error: string | null; step?: string | null; pid?: number | null },
    log: readFileSync(logPath, 'utf8'),
    healthRequests,
    deployRecord: deploying && existsSync(deployRecordPath)
      ? JSON.parse(readFileSync(deployRecordPath, 'utf8')) as Record<string, string | null>
      : null,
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

test('a deploy hands the work to the source repository and records success', async (context) => {
  const result = await runUpdate(context, { deployExitCode: 0 });
  assert.equal(result.state.state, 'succeeded');
  assert.equal(result.state.error, null);
  assert.equal(result.state.step, null);
  assert.equal(typeof result.state.pid, 'number', 'the runner takes the job state over');
  assert.match(result.log, /--- deploy/);
  assert.match(result.log, /deploy succeeded/);
  assert.deepEqual(result.pm2Calls, [], 'the runner itself touches no pm2');

  const expectedPnpmHome = process.env.PNPM_HOME || path.join(os.homedir(), 'Library', 'pnpm');
  assert.equal(result.deployRecord?.pnpmHome, expectedPnpmHome);
  assert.equal(result.deployRecord?.pathHead, expectedPnpmHome, 'the pnpm home leads PATH');
  assert.equal(result.deployRecord?.pmId, null, 'the supervisor pid key is stripped');
  assert.equal(result.deployRecord?.pmName, null, 'the supervisor name key is stripped');
});

test('a failing deploy.mjs records the failure without any rollback', async (context) => {
  const result = await runUpdate(context, { deployExitCode: 3 });
  assert.equal(result.state.state, 'failed');
  assert.equal(result.state.step, null);
  assert.match(result.state.error ?? '', /exited with code 3/);
  assert.doesNotMatch(result.log, /rollback/i, 'nothing was rebuilt, so there is nothing to put back');
});

test('a source repository without deploy.mjs fails the deploy before starting', async (context) => {
  const result = await runUpdate(context, { deployMissingScript: true });
  assert.equal(result.state.state, 'failed');
  assert.match(result.state.error ?? '', /deploy\.mjs is missing/);
});
