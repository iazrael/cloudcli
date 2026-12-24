import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../scripts/ops/qmd-reindex.mjs',
);

function createFakeQmdScript(dir: string, logFile: string): string {
  const fakeQmd = path.join(dir, 'fake-qmd');
  fs.writeFileSync(
    fakeQmd,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');

if (args[0] === 'status') {
  console.log('\\x1b[1mDocuments\\x1b[0m');
  console.log('  Total:    18 files indexed');
  console.log('  Vectors:  18 embedded');
  if (process.env.FAKE_PENDING && process.env.FAKE_PENDING !== '0') {
    console.log('  \\x1b[33mPending:  ' + process.env.FAKE_PENDING + ' need embedding\\x1b[0m (run \\'qmd embed\\')');
  }
  process.exit(0);
}

if (process.env.FAKE_TRAP_SIGTERM_MS) {
  const readyFile = process.env.FAKE_READY_FILE;
  const exitFile = process.env.FAKE_CHILD_EXIT_FILE;
  const delayMs = Number(process.env.FAKE_TRAP_SIGTERM_MS);
  process.on('SIGTERM', () => {
    setTimeout(() => {
      if (exitFile) fs.writeFileSync(exitFile, 'graceful-sigterm');
      process.exit(0);
    }, delayMs);
  });
  if (readyFile) fs.writeFileSync(readyFile, String(process.pid));
  setTimeout(() => process.exit(0), 10_000);
} else if (args[0] === 'update' && process.env.FAKE_SLEEP_MS) {
  setTimeout(() => process.exit(0), Number(process.env.FAKE_SLEEP_MS));
}
`,
    { mode: 0o755 },
  );
  return fakeQmd;
}

test('qmd-reindex.mjs: parses qmd 2.9 status pending counts, enforces single-flight lock, and reclaims stale dead-PID locks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmd-reindex-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logFile = path.join(dir, 'calls.log');
  const lockDir = path.join(dir, 'qmd.lock');
  const fakeQmd = createFakeQmdScript(dir, logFile);

  // 1. qmd 2.9 format omitting Pending line -> skips `qmd embed` and releases lock.
  let res = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--qmd-bin', fakeQmd, '--lock-dir', lockDir, '--embed'],
    { env: { ...process.env, FAKE_PENDING: '0' }, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /skipping qmd embed/);
  assert.equal(fs.existsSync(lockDir), false);

  // 2. qmd 2.9 ANSI Pending: 5 need embedding -> runs `qmd embed` with batch caps.
  fs.rmSync(logFile, { force: true });
  res = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--qmd-bin',
      fakeQmd,
      '--lock-dir',
      lockDir,
      '--embed',
      '--max-docs-per-batch',
      '16',
      '--max-batch-mb',
      '4',
    ],
    { env: { ...process.env, FAKE_PENDING: '5' }, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['update', 'status', 'embed --max-docs-per-batch 16 --max-batch-mb 4']);
  assert.equal(fs.existsSync(lockDir), false);

  // 3. Stale lock owned by a dead PID is reclaimed automatically.
  fs.mkdirSync(lockDir);
  fs.writeFileSync(
    path.join(lockDir, 'owner.json'),
    JSON.stringify({ pid: 999_999, startedAt: '2026-01-01T00:00:00.000Z' }),
  );
  res = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--qmd-bin', fakeQmd, '--lock-dir', lockDir, '--no-embed'],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /reclaiming stale lock from dead pid 999999/);
  assert.equal(fs.existsSync(lockDir), false);

  // 4. Active lock skips cleanly with exit 0.
  const first = spawn(
    process.execPath,
    [SCRIPT_PATH, '--qmd-bin', fakeQmd, '--lock-dir', lockDir, '--no-embed'],
    { env: { ...process.env, FAKE_SLEEP_MS: '500' } },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--qmd-bin', fakeQmd, '--lock-dir', lockDir, '--no-embed'],
    { encoding: 'utf8' },
  );
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /skipping: another reindex is already running/);
  await new Promise((resolve) => first.on('close', resolve));
  assert.equal(fs.existsSync(lockDir), false);
});

test('qmd-reindex.mjs: on SIGTERM, forwards termination to active qmd child and holds lock until child exits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmd-reindex-sigterm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logFile = path.join(dir, 'calls.log');
  const lockDir = path.join(dir, 'qmd.lock');
  const readyFile = path.join(dir, 'child-ready');
  const exitFile = path.join(dir, 'child-exited');
  const fakeQmd = createFakeQmdScript(dir, logFile);

  const runner = spawn(
    process.execPath,
    [SCRIPT_PATH, '--qmd-bin', fakeQmd, '--lock-dir', lockDir, '--no-embed'],
    {
      env: {
        ...process.env,
        FAKE_TRAP_SIGTERM_MS: '250',
        FAKE_READY_FILE: readyFile,
        FAKE_CHILD_EXIT_FILE: exitFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  // Wait until the fake qmd child has started and installed its SIGTERM handler.
  const deadline = Date.now() + 3_000;
  while (!fs.existsSync(readyFile) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(readyFile), true, 'fake qmd child did not start in time');
  assert.equal(fs.existsSync(lockDir), true, 'lock must exist while qmd is active');

  runner.kill('SIGTERM');

  // Mid-shutdown (80ms < 250ms child wind-down): lock MUST STILL BE HELD so no second reindex starts!
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(
    fs.existsSync(lockDir),
    true,
    'lock must stay held until the active qmd child actually exits',
  );
  assert.equal(
    fs.existsSync(exitFile),
    false,
    'child should still be finishing its graceful wind-down',
  );

  const exitCode = await new Promise<number | null>((resolve) => {
    runner.on('close', (code) => resolve(code));
  });
  assert.equal(exitCode, 143, 'runner must exit with 143 after SIGTERM');
  assert.equal(
    fs.existsSync(exitFile),
    true,
    'active qmd child must receive SIGTERM and exit cleanly rather than becoming an orphan',
  );
  assert.equal(fs.existsSync(lockDir), false, 'lock must be released after child exits');
});
