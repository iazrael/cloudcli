import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claimProcessLock, releaseProcessLock, takeOverProcessLock } from '../../../shared/processLock.js';

test('a lock has one living owner, and a dead owner loses it', (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'process-lock-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, 'nested', 'update.lock');
  const writeOwner = (pid: number) => writeFileSync(lockPath, JSON.stringify({ pid }));

  assert.equal(claimProcessLock(lockPath), true);
  assert.equal(claimProcessLock(lockPath), false, 'not even for the process that holds it');
  releaseProcessLock(lockPath);
  assert.equal(existsSync(lockPath), false);

  writeOwner(process.ppid);
  assert.equal(claimProcessLock(lockPath), false);
  releaseProcessLock(lockPath);
  assert.equal(existsSync(lockPath), true, 'only the owner releases it');
  takeOverProcessLock(lockPath);
  releaseProcessLock(lockPath);
  assert.equal(existsSync(lockPath), false);

  writeOwner(spawnSync(process.execPath, ['--version']).pid);
  assert.equal(claimProcessLock(lockPath), true);

  // Its owner may still be writing it, unless it has been empty for long.
  writeFileSync(lockPath, '');
  assert.equal(claimProcessLock(lockPath), false);
  const longAgo = new Date(Date.now() - 5 * 60_000);
  utimesSync(lockPath, longAgo, longAgo);
  assert.equal(claimProcessLock(lockPath), true);
});
