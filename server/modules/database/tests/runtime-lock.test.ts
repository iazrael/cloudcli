import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import {
  acquireDatabaseRuntimeLock,
  closeConnection,
  DatabaseRuntimeLockError,
  initializeDatabase,
} from '@/modules/database/index.js';

import { resolveDatabaseRuntimeLockPath } from '../runtime-lock.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const require = createRequire(import.meta.url);
const tsxCliPath = path.join(path.dirname(require.resolve('tsx/package.json')), 'dist', 'cli.mjs');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('database runtime lock', () => {
  it('acquires, writes owner metadata, and idempotently releases lock file', () => {
    const dir = createTempDir('cloudcli-db-lock-');
    const dbPath = path.join(dir, 'nested', 'auth.db');

    const handle = acquireDatabaseRuntimeLock({
      databasePath: dbPath,
      port: 3030,
      appRoot: '/tmp/cloudcli-app',
    });

    const canonicalDir = fs.realpathSync(dir);
    assert.equal(handle.lockPath, `${path.join(canonicalDir, 'nested', 'auth.db')}.runtime.lock`);
    assert.ok(handle.lockPath && fs.existsSync(handle.lockPath));
    assert.equal(handle.owner?.pid, process.pid);
    assert.equal(handle.owner?.port, 3030);
    assert.equal(handle.owner?.appRoot, '/tmp/cloudcli-app');

    const onDisk = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8'));
    assert.equal(onDisk.pid, process.pid);
    assert.equal(onDisk.token, handle.owner?.token);
    assert.equal(onDisk.port, 3030);

    handle.release();
    assert.equal(fs.existsSync(handle.lockPath), false);

    // Calling release again is a safe no-op.
    handle.release();
  });

  it('rejects concurrent acquisition when another live process owns the database', () => {
    const dir = createTempDir('cloudcli-db-lock-conflict-');
    const dbPath = path.join(dir, 'auth.db');
    const lockPath = resolveDatabaseRuntimeLockPath(dbPath);
    assert.ok(lockPath);

    const liveOwner = {
      pid: 424242,
      token: 'live-owner-token',
      port: 3030,
      appRoot: '/opt/cloudcli',
      startedAt: '2026-12-23T02:00:00.000Z',
    };
    fs.writeFileSync(lockPath, `${JSON.stringify(liveOwner)}\n`, 'utf8');

    assert.throws(
      () => acquireDatabaseRuntimeLock({
        databasePath: dbPath,
        port: 3001,
        isProcessAlive: (pid) => pid === liveOwner.pid,
      }),
      (error: unknown) => {
        assert.ok(error instanceof DatabaseRuntimeLockError);
        assert.equal(error.code, 'DATABASE_RUNTIME_LOCKED');
        assert.equal(error.lockPath, lockPath);
        assert.equal(error.owner?.pid, liveOwner.pid);
        assert.equal(error.owner?.port, 3030);
        assert.match(error.message, /PID 424242/);
        assert.match(error.message, /DATABASE_PATH/);
        return true;
      },
    );

    // Original owner lock remains intact.
    const untouched = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(untouched.token, liveOwner.token);
  });

  it('reclaims a stale lock left behind by a dead process', () => {
    const dir = createTempDir('cloudcli-db-lock-stale-');
    const dbPath = path.join(dir, 'auth.db');
    const lockPath = resolveDatabaseRuntimeLockPath(dbPath);
    assert.ok(lockPath);

    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({
        pid: 999999,
        token: 'dead-token',
        port: 3030,
        appRoot: '/old/root',
        startedAt: '2026-12-22T00:00:00.000Z',
      })}\n`,
      'utf8',
    );

    const handle = acquireDatabaseRuntimeLock({
      databasePath: dbPath,
      port: 3031,
      isProcessAlive: () => false,
    });

    try {
      assert.equal(handle.owner?.pid, process.pid);
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.equal(current.pid, process.pid);
      assert.equal(current.token, handle.owner?.token);
    } finally {
      handle.release();
    }
  });

  it('serializes concurrent stale-lock reclamation across processes without unlinking the winner', async () => {
    const dir = createTempDir('cloudcli-db-lock-race-');
    const dbPath = path.join(dir, 'auth.db');
    const lockPath = resolveDatabaseRuntimeLockPath(dbPath);
    assert.ok(lockPath);

    // Seed a stale lock pointing to a guaranteed-dead PID.
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({
        pid: 999999,
        token: 'dead-race-token',
        port: 3030,
        appRoot: '/dead/root',
        startedAt: '2026-12-22T00:00:00.000Z',
      })}\n`,
      'utf8',
    );

    const workerScriptPath = path.join(dir, 'race-contender.mts');
    const databaseIndexUrl = path.join(repoRoot, 'server/modules/database/index.ts');
    fs.writeFileSync(
      workerScriptPath,
      `
import { acquireDatabaseRuntimeLock, DatabaseRuntimeLockError } from ${JSON.stringify(databaseIndexUrl)};
const dbPath = process.env.TEST_RACE_DB!;
try {
  const handle = acquireDatabaseRuntimeLock({ databasePath: dbPath, port: 3099 });
  console.log('WINNER:' + process.pid + ':' + handle.owner?.token);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  handle.release();
  process.exit(0);
} catch (err) {
  if (err instanceof DatabaseRuntimeLockError) {
    console.log('BLOCKED:' + (err.owner?.pid ?? 'none'));
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
}
`,
      'utf8',
    );

    const runContender = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [tsxCliPath, '--tsconfig', 'server/tsconfig.json', workerScriptPath], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TEST_RACE_DB: dbPath },
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Contender timed out: stdout=${stdout} stderr=${stderr}`));
      }, 30_000);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });

    const results = await Promise.all([runContender(), runContender(), runContender()]);
    const winners = results.filter((r) => r.code === 0);
    const blocked = results.filter((r) => r.code === 2);

    assert.equal(winners.length, 1, `Expected exactly 1 winner, got: ${JSON.stringify(results)}`);
    assert.equal(blocked.length, 2, `Expected 2 blocked contenders, got: ${JSON.stringify(results)}`);
    assert.match(winners[0].stdout, /^WINNER:\d+:/);
    const winnerPid = winners[0].stdout.split(':')[1];
    for (const loser of blocked) {
      assert.equal(loser.stdout, `BLOCKED:${winnerPid}`);
    }
    assert.equal(fs.existsSync(lockPath), false, 'Winner must release lock on clean exit');
    assert.equal(fs.existsSync(`${lockPath}.reclaim.lock`), false, 'Reclaim guard must not be left behind');
  });

  it('fails closed without deleting an unreadable or persistently empty lock file', () => {
    const dir = createTempDir('cloudcli-db-lock-corrupt-');
    const dbPath = path.join(dir, 'auth.db');
    const lockPath = resolveDatabaseRuntimeLockPath(dbPath);
    assert.ok(lockPath);

    fs.writeFileSync(lockPath, '{not-valid-json', 'utf8');

    assert.throws(
      () => acquireDatabaseRuntimeLock({ databasePath: dbPath }),
      (error: unknown) => {
        assert.ok(error instanceof DatabaseRuntimeLockError);
        assert.equal(error.owner, null);
        assert.equal(error.lockPath, lockPath);
        return true;
      },
    );
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '{not-valid-json');

    // Empty file also fails closed after bounded retries (handles wx mid-write window).
    fs.writeFileSync(lockPath, '', 'utf8');
    assert.throws(
      () => acquireDatabaseRuntimeLock({ databasePath: dbPath }),
      (error: unknown) => {
        assert.ok(error instanceof DatabaseRuntimeLockError);
        assert.equal(error.owner, null);
        return true;
      },
    );
    assert.equal(fs.readFileSync(lockPath, 'utf8'), '');
  });

  it('does not unlink a lock file taken over by another owner', () => {
    const dir = createTempDir('cloudcli-db-lock-token-');
    const dbPath = path.join(dir, 'auth.db');
    const handle = acquireDatabaseRuntimeLock({ databasePath: dbPath });
    assert.ok(handle.lockPath);

    const replacement = {
      pid: process.pid,
      token: 'replacement-token',
      port: 3040,
      appRoot: null,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(handle.lockPath, `${JSON.stringify(replacement)}\n`, 'utf8');

    handle.release();
    assert.equal(fs.existsSync(handle.lockPath), true);
    const remaining = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8'));
    assert.equal(remaining.token, 'replacement-token');
  });

  it('skips filesystem locking for in-memory databases and isolates distinct file paths', () => {
    for (const memPath of [':memory:', '', 'file::memory:?cache=shared', 'file:test?mode=memory']) {
      assert.equal(resolveDatabaseRuntimeLockPath(memPath), null);
      const memHandle = acquireDatabaseRuntimeLock({ databasePath: memPath });
      assert.equal(memHandle.lockPath, null);
      memHandle.release();
    }

    const dir = createTempDir('cloudcli-db-lock-distinct-');
    const lockA = acquireDatabaseRuntimeLock({ databasePath: path.join(dir, 'a.db') });
    const lockB = acquireDatabaseRuntimeLock({ databasePath: path.join(dir, 'b.db') });
    try {
      assert.ok(lockA.lockPath && fs.existsSync(lockA.lockPath));
      assert.ok(lockB.lockPath && fs.existsSync(lockB.lockPath));
      assert.notEqual(lockA.lockPath, lockB.lockPath);
    } finally {
      lockA.release();
      lockB.release();
    }
  });

  it('blocks a second server/index.ts instance before auth import touches SQLite or crash recovery runs', async () => {
    const tempHome = createTempDir('cloudcli-server-lock-e2e-');
    const dbPath = path.join(tempHome, 'auth.db');
    const lockPath = resolveDatabaseRuntimeLockPath(dbPath);
    assert.ok(lockPath);

    // Verify zero SQLite touch when lock is held for a not-yet-created DB file.
    const untouchedDbPath = path.join(tempHome, 'untouched.db');
    const heldLock = acquireDatabaseRuntimeLock({ databasePath: untouchedDbPath, port: 3030 });
    try {
      const envWithoutJwt = { ...process.env };
      delete envWithoutJwt.JWT_SECRET;
      const blockedOutput: string[] = [];
      const blockedProc = spawn(process.execPath, [tsxCliPath, '--tsconfig', 'server/tsconfig.json', 'server/index.ts'], {
        cwd: repoRoot,
        env: {
          ...envWithoutJwt,
          HOME: tempHome,
          HOST: '127.0.0.1',
          SERVER_PORT: '0',
          DATABASE_PATH: untouchedDbPath,
          CLOUDCLI_SYNC_MANAGED_MCP: 'false',
        },
      });
      blockedProc.stdout?.on('data', (chunk: Buffer) => blockedOutput.push(chunk.toString()));
      blockedProc.stderr?.on('data', (chunk: Buffer) => blockedOutput.push(chunk.toString()));
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => {
          blockedProc.kill('SIGKILL');
          reject(new Error(`Blocked server timed out:\n${blockedOutput.join('')}`));
        }, 30_000);
        blockedProc.once('exit', (code) => {
          clearTimeout(timeout);
          resolve(code);
        });
      });
      assert.equal(exitCode, 1);
      assert.equal(fs.existsSync(untouchedDbPath), false, 'Blocked server must exit before auth.middleware opens SQLite');
    } finally {
      heldLock.release();
    }

    // Pre-initialize schema and seed a sentinel running task so we can observe
    // deterministically when primary finishes its own startup crash recovery.
    const previousDatabasePath = process.env.DATABASE_PATH;
    process.env.DATABASE_PATH = dbPath;
    try {
      await initializeDatabase();
      const seedDb = new Database(dbPath);
      const now = new Date().toISOString();
      try {
        seedDb.prepare(
          `INSERT INTO execution_tasks (
            task_id, principal_key, request_id, request_fingerprint, caller_type,
            project_path, workspace_mode, cwd, provider, model, permission_mode,
            notify_mode, state, stop_confirmed, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'task-pre-boot',
          'session:coord-0',
          'req-0',
          'fp-0',
          'session',
          tempHome,
          'shared',
          tempHome,
          'claude',
          'sonnet',
          'default',
          'each',
          'running',
          0,
          now,
          now,
        );
      } finally {
        seedDb.close();
      }
    } finally {
      closeConnection();
      if (previousDatabasePath === undefined) {
        delete process.env.DATABASE_PATH;
      } else {
        process.env.DATABASE_PATH = previousDatabasePath;
      }
    }

    const baseEnv = { ...process.env };
    // Omit JWT_SECRET to exercise the real default auth.middleware import path.
    delete baseEnv.JWT_SECRET;
    const serverEnv = {
      ...baseEnv,
      HOME: tempHome,
      HOST: '127.0.0.1',
      SERVER_PORT: '0',
      DATABASE_PATH: dbPath,
      CLOUDCLI_SYNC_MANAGED_MCP: 'false',
    };

    const primaryOutput: string[] = [];
    const primary = spawn(process.execPath, [tsxCliPath, '--tsconfig', 'server/tsconfig.json', 'server/index.ts'], {
      cwd: repoRoot,
      env: serverEnv,
    });
    primary.stdout?.on('data', (chunk: Buffer) => primaryOutput.push(chunk.toString()));
    primary.stderr?.on('data', (chunk: Buffer) => primaryOutput.push(chunk.toString()));

    const waitForPrimaryReady = async () => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if (primary.exitCode !== null) {
          throw new Error(`Primary server exited early (${primary.exitCode}):\n${primaryOutput.join('')}`);
        }
        const text = primaryOutput.join('');
        if (/Server listening on bound port \d+/.test(text) && text.includes('[ExecutionKernel] Recovery complete')) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      throw new Error(`Primary server did not become ready:\n${primaryOutput.join('')}`);
    };

    let primaryServerPid: number | null = null;
    try {
      await waitForPrimaryReady();

      assert.equal(fs.existsSync(lockPath), true);
      const primaryLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      // tsx spawns a child node process for server/index.ts, so the lock holds the real server PID.
      assert.equal(typeof primaryLock.pid, 'number');
      assert.ok(Number.isInteger(primaryLock.pid) && primaryLock.pid > 0);
      assert.doesNotThrow(() => process.kill(primaryLock.pid, 0));
      primaryServerPid = primaryLock.pid;

      // Seed an active execution task in the shared DB. If the second server were allowed
      // to reach executionModule.start(), recoverAfterRestart() would mark it `interrupted`.
      const inspectDb = new Database(dbPath);
      const now = new Date().toISOString();
      try {
        inspectDb.prepare(
          `INSERT INTO execution_tasks (
            task_id, principal_key, request_id, request_fingerprint, caller_type,
            project_path, workspace_mode, cwd, provider, model, permission_mode,
            notify_mode, state, stop_confirmed, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'task-live-1',
          'session:coord-1',
          'req-1',
          'fp-1',
          'session',
          tempHome,
          'shared',
          tempHome,
          'claude',
          'sonnet',
          'default',
          'each',
          'running',
          0,
          now,
          now,
        );
      } finally {
        inspectDb.close();
      }

      const secondaryOutput: string[] = [];
      const secondary = spawn(process.execPath, [tsxCliPath, '--tsconfig', 'server/tsconfig.json', 'server/index.ts'], {
        cwd: repoRoot,
        env: serverEnv,
      });
      secondary.stdout?.on('data', (chunk: Buffer) => secondaryOutput.push(chunk.toString()));
      secondary.stderr?.on('data', (chunk: Buffer) => secondaryOutput.push(chunk.toString()));

      const secondaryExitCode = await new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => {
          secondary.kill('SIGKILL');
          reject(new Error(`Secondary server did not exit on lock conflict:\n${secondaryOutput.join('')}`));
        }, 30_000);
        secondary.once('exit', (code) => {
          clearTimeout(timeout);
          resolve(code);
        });
      });

      const combinedSecondaryOutput = secondaryOutput.join('');
      assert.equal(secondaryExitCode, 1, `Expected exit code 1, got ${secondaryExitCode}:\n${combinedSecondaryOutput}`);
      assert.match(combinedSecondaryOutput, new RegExp(`PID ${primaryLock.pid}`));
      assert.match(combinedSecondaryOutput, /DATABASE_PATH/);

      // Primary lock and running execution task must remain untouched.
      const lockAfterConflict = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.equal(lockAfterConflict.pid, primaryLock.pid);
      assert.equal(lockAfterConflict.token, primaryLock.token);

      const verifyDb = new Database(dbPath, { readonly: true });
      try {
        const taskRow = verifyDb.prepare('SELECT state FROM execution_tasks WHERE task_id = ?').get('task-live-1') as { state: string };
        assert.equal(taskRow.state, 'running');
      } finally {
        verifyDb.close();
      }
    } finally {
      if (primary.exitCode === null) {
        primary.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(() => {
            if (primaryServerPid !== null) {
              try {
                process.kill(primaryServerPid, 'SIGKILL');
              } catch {
                // Already exited.
              }
            }
            primary.kill('SIGKILL');
            resolve();
          }, 10_000);
          primary.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      }
    }

    assert.equal(fs.existsSync(lockPath), false, 'Primary shutdown must release the runtime lock file');
  });
});
