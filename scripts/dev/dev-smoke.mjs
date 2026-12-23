#!/usr/bin/env node
// One-shot dev-server API smoke test with self-contained auth.
//
// A bare dev server always 401s for agents: it connects to the shared
// ~/.cloudcli/auth.db (load-env.ts default) where a user already exists, so
// neither login (no credentials) nor register (single-user system, 403) can
// produce a token. This script sidesteps both by pointing DATABASE_PATH at a
// throwaway database: an empty db makes /api/auth/status report needsSetup and
// /api/auth/register hand out a real JWT. No auth code is changed — only the
// existing DATABASE_PATH override and the existing register-on-empty-db flow.
//
// Usage:
//   node scripts/dev/dev-smoke.mjs [--port 3730]        # start server, run checks, exit
//   node scripts/dev/dev-smoke.mjs --client             # also start vite and stay alive,
//                                                       # printing a token to inject via
//                                                       # localStorage for browser UI tests
//
// The temp database is deleted and the children killed on exit; the one-off
// credentials never outlive the process.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const port = Number.parseInt(argValue('--port', '3730'), 10);
const vitePort = port + 1;
const withClient = args.includes('--client');
const base = `http://127.0.0.1:${port}`;

function fail(message) {
  throw new Error(`[smoke] FAIL: ${message}`);
}

// ---------------------------------------------------------------------------
// Child processes (real server via tsx, optional vite) and their cleanup.
// ---------------------------------------------------------------------------

const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-dev-smoke-'));
const tempDb = path.join(tempDir, 'auth.db');
const children = new Set();
const logTail = new Map(); // child name -> last lines, printed on failure

function spawnChild(name, command, commandArgs, extraEnv, stdinMode = 'ignore') {
  const child = spawn(command, commandArgs, {
    cwd: repoRoot,
    env: { ...process.env, HOST: '127.0.0.1', ...extraEnv },
    // vite reads stdin for keyboard shortcuts and quits on EOF, and agent
    // sessions have no TTY (stdin is /dev/null) — hold its stdin open with a
    // never-written pipe so the dev server stays up.
    stdio: [stdinMode, 'pipe', 'pipe'],
  });
  children.add(child);
  const tail = [];
  const collect = (stream) => {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      tail.push(...chunk.split('\n'));
      if (tail.length > 40) tail.splice(0, tail.length - 40);
    });
  };
  collect(child.stdout);
  collect(child.stderr);
  logTail.set(name, tail);
  return child;
}

let cleanedUp = false;
async function cleanup(exitHint = '') {
  if (cleanedUp) return;
  cleanedUp = true;
  for (const child of children) {
    if (child.exitCode === null) child.kill('SIGTERM');
  }
  // Give the processes a moment to release the database files before rm.
  await Promise.race([
    Promise.all([...children].map((child) => (
      child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve))
    ))),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  for (const child of children) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  await rm(tempDir, { recursive: true, force: true });
  if (exitHint) console.log(`[smoke] ${exitHint}`);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void cleanup(`caught ${signal}, shutting down`).then(() => process.exit(130));
  });
}

function dumpChildLogs() {
  for (const [name, tail] of logTail) {
    console.error(`[smoke] --- ${name} (last lines) ---`);
    console.error(tail.join('\n'));
  }
}

// ---------------------------------------------------------------------------
// Readiness probing and minimal REST helpers.
// ---------------------------------------------------------------------------

function assertPortFree(portToCheck, label) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`${label} port ${portToCheck} is already in use`)));
    probe.once('listening', () => probe.close(() => resolve()));
    probe.listen(portToCheck, '127.0.0.1');
  });
}

async function api(method, urlPath, { token, body } = {}) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

// Polls until any of the URLs answers 2xx. Both loopback spellings are tried
// for dev servers: node resolves 'localhost' to ::1 on darwin, so a server
// that binds 'localhost' may be reachable on IPv6 only, while fetch('127.0.0.1')
// only speaks IPv4.
async function waitForHttp(urls, { tries = 60, delayMs = 500 } = {}) {
  const candidates = Array.isArray(urls) ? urls : [urls];
  for (let attempt = 0; attempt < tries; attempt += 1) {
    for (const url of candidates) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return url;
      } catch {
        // Not up yet (ECONNREFUSED while tsx/vite boot) — retry until bounded.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`none of ${candidates.join(', ')} ready after ${tries} tries`);
}

// ---------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------

try {
  await assertPortFree(port, 'API server');
  if (withClient) await assertPortFree(vitePort, 'vite');

  const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
  const server = spawnChild('server', tsxBin, [
    '--tsconfig', path.join(repoRoot, 'server', 'tsconfig.json'),
    path.join(repoRoot, 'server', 'index.ts'),
  ], { DATABASE_PATH: tempDb, SERVER_PORT: String(port) });
  let serverExit = null;
  server.once('exit', (code) => { serverExit = code; });

  await waitForHttp(`${base}/api/auth/status`);
  if (serverExit !== null) {
    dumpChildLogs();
    fail(`server exited early with code ${serverExit}`);
  }

  // Empty db -> register the one-off user and capture the JWT.
  const statusResponse = await api('GET', '/api/auth/status');
  const status = await statusResponse.json();
  let token = null;
  if (status.needsSetup) {
    // Throwaway database: the password is random per run and dies with it.
    const registerResponse = await api('POST', '/api/auth/register', {
      body: { username: 'devsmoke', password: `smoke-${randomBytes(12).toString('hex')}` },
    });
    const registered = await registerResponse.json();
    if (!registerResponse.ok || !registered.token) {
      dumpChildLogs();
      fail(`register failed (${registerResponse.status}): ${JSON.stringify(registered)}`);
    }
    token = registered.token;
    console.log('[smoke] registered one-off user, token acquired');
  } else {
    // Platform mode (VITE_IS_PLATFORM=true) bypasses JWT auth server-side.
    console.log('[smoke] needsSetup=false; running checks without a token (platform mode?)');
  }

  const checks = [
    '/api/auth/user',
    '/api/projects',
    '/api/bots',
    '/api/user/onboarding-status',
    '/api/scheduled-jobs/settings',
  ];
  let failures = 0;
  for (const urlPath of checks) {
    const response = await api('GET', urlPath, { token });
    if (response.ok) {
      console.log(`[smoke]   ok  GET ${urlPath} -> ${response.status}`);
    } else {
      failures += 1;
      console.error(`[smoke]   RED GET ${urlPath} -> ${response.status}: ${await response.text().catch(() => '')}`);
    }
  }
  if (failures > 0) {
    dumpChildLogs();
    fail(`${failures}/${checks.length} checks failed`);
  }
  console.log(`[smoke] PASS: ${checks.length}/${checks.length} API checks green (server port ${port}, throwaway db ${tempDb})`);

  if (!withClient) {
    await cleanup();
    process.exit(0);
  }

  // --client: keep everything running for browser UI testing. The token is for
  // the throwaway db only; inject it before first load:
  //   localStorage.setItem('auth-token', '<token>'); location.reload();
  const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');
  spawnChild('vite', viteBin, [], { VITE_PORT: String(vitePort), SERVER_PORT: String(port) }, 'pipe');
  await waitForHttp([`http://localhost:${vitePort}`, `http://127.0.0.1:${vitePort}`]);
  console.log(`[smoke] UI ready: http://localhost:${vitePort} (API on ${port})`);
  console.log(`[smoke] auth-token: ${token}`);
  console.log('[smoke] staying alive; Ctrl-C (SIGTERM) stops server+vite and deletes the temp db');
} catch (caughtError) {
  dumpChildLogs();
  console.error(caughtError instanceof Error ? caughtError.message : String(caughtError));
  await cleanup();
  process.exitCode = 1;
}
  await cleanup();
  fail(caughtError?.stack ?? String(caughtError));
}
