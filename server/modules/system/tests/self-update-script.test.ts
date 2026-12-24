import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

/**
 * Drives the real scripts/self-update.mjs through a rebuild of a throwaway
 * repository. npm and pm2 are stubs on PATH, so no real process list is
 * touched; the pm2 stub also plays the restarted server by settling the job.
 */

const SCRIPT_PATH = path.join(
  findApplicationRoot(getModuleDirectory(import.meta.url)),
  'scripts',
  'self-update.mjs',
);
const JOB_ID = 'job-1';

type Scenario = {
  /** State fields the restarted server writes; null when it never boots. */
  settled: Record<string, unknown> | null;
  /** HTTP status for each /health request; the last one repeats. */
  healthStatuses?: number[];
  saveExitCode?: number;
  /** The port only the ecosystem file knows, as after an edited env block. */
  portFromEcosystem?: boolean;
};

const STUB = `
const fs = require('node:fs');
const [tool, ...args] = process.argv.slice(2);
const scenario = JSON.parse(process.env.STUB_SCENARIO);
if (tool === 'npm') {
  if (args.includes('build:client')) {
    fs.mkdirSync('dist.next', { recursive: true });
    fs.writeFileSync('dist.next/index.html', 'new build');
  }
  process.exit(0);
}
fs.appendFileSync(process.env.STUB_PM2_CALLS, args[0] + '\\n');
if (args[0] === 'restart' && scenario.settled) {
  const state = JSON.parse(fs.readFileSync(process.env.STUB_STATE, 'utf8'));
  fs.writeFileSync(process.env.STUB_STATE, JSON.stringify({ ...state, ...scenario.settled }));
}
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
  ], { cwd: root, stdio: 'pipe' });
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'initial');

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

  let healthRequests = 0;
  const statuses = scenario.healthStatuses ?? [200];
  const server = createServer((request, response) => {
    assert.equal(request.url, '/health');
    response.statusCode = statuses[Math.min(healthRequests, statuses.length - 1)];
    healthRequests += 1;
    response.end('{}');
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
  const callsPath = path.join(base, 'pm2-calls.txt');
  writeFileSync(statePath, JSON.stringify({ id: JOB_ID, state: 'running', error: null }));
  writeFileSync(callsPath, '');

  // Windows spells the variable "Path"; two spellings would race each other.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  const child = spawn(process.execPath, [
    SCRIPT_PATH, 'run', '--root', root, '--mode', 'rebuild', '--app', 'test-app', '--state', statePath, '--log', logPath,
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
      STUB_STATE: statePath,
      STUB_PM2_CALLS: callsPath,
    },
    stdio: 'inherit',
    windowsHide: true,
  });
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });

  assert.equal(exitCode, 0);
  assert.equal(readFileSync(path.join(root, 'dist', 'index.html'), 'utf8'), 'new build');
  return {
    pm2Calls: readFileSync(callsPath, 'utf8').split('\n').filter(Boolean),
    state: JSON.parse(readFileSync(statePath, 'utf8')) as { id: string; state: string; error: string | null },
    log: readFileSync(logPath, 'utf8'),
    healthRequests,
  };
}

test('saves the process list once the new server stays healthy on the target build', async (context) => {
  const result = await runUpdate(context, { settled: { state: 'succeeded' }, healthStatuses: [200, 503, 200] });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
  assert.equal(result.healthRequests, 5, 'an unhealthy answer restarts the count of three');
  assert.equal(result.state.state, 'succeeded');
  assert.match(result.log, /pm2 process list saved/);
});

test('checks the port from the ecosystem file the restart applied', async (context) => {
  const result = await runUpdate(context, { settled: { state: 'succeeded' }, portFromEcosystem: true });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
});

test('keeps the previous dump when the server booted another build', async (context) => {
  const result = await runUpdate(context, { settled: { state: 'failed', error: 'wrong build' } });
  assert.deepEqual(result.pm2Calls, ['restart']);
  assert.match(result.log, /NOT saved.*wrong build/);
});

test('keeps the previous dump when the new server never becomes healthy', async (context) => {
  const result = await runUpdate(context, { settled: { state: 'succeeded' }, healthStatuses: [503] });
  assert.deepEqual(result.pm2Calls, ['restart']);
  assert.match(result.log, /NOT saved.*not confirmed healthy/);
  assert.equal(result.state.state, 'succeeded', 'the recorded outcome is left alone');
});

test('keeps the previous dump when the new server never settles the job', async (context) => {
  const result = await runUpdate(context, { settled: null });
  assert.deepEqual(result.pm2Calls, ['restart']);
  assert.equal(result.state.state, 'restarting');
});

test('stops waiting when another update takes over', async (context) => {
  const result = await runUpdate(context, { settled: { id: 'job-2', state: 'running' } });
  assert.deepEqual(result.pm2Calls, ['restart']);
  assert.match(result.log, /NOT saved.*another update/);
  assert.equal(result.state.id, 'job-2');
});

test('a failing save neither fails nor rolls back the update', async (context) => {
  const result = await runUpdate(context, { settled: { state: 'succeeded' }, saveExitCode: 1 });
  assert.deepEqual(result.pm2Calls, ['restart', 'save']);
  assert.equal(result.state.state, 'succeeded');
  assert.equal(result.state.error, null);
  assert.match(result.log, /pm2 save failed/);
});
