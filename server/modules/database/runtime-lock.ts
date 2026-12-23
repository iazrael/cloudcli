/**
 * Single-instance runtime lock keyed by `DATABASE_PATH`.
 *
 * Ensures at most one CloudCLI server process owns a given SQLite database file
 * at a time so a second instance (for example a worktree dev server pointed at
 * `~/.cloudcli/auth.db`) cannot open SQLite, trigger `recoverAfterRestart()`, or
 * run parallel schedulers/callback dispatchers against a live production instance.
 *
 * Consumers: `server/bootstrap-runtime-lock.ts` via `@/modules/database/index.js`,
 * and unit tests under `server/modules/database/tests/`.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getDatabasePath, isInMemoryDatabasePath } from '@/modules/database/connection.js';
import { getErrorCode } from '@/shared/utils.js';

const MAX_ACQUIRE_ATTEMPTS = 8;
const MAX_EMPTY_READ_RETRIES = 3;
const CONTENTION_BACKOFF_MS = 25;

type DatabaseRuntimeLockOwner = {
  pid: number;
  token: string;
  port: number | null;
  appRoot: string | null;
  startedAt: string;
};

type AcquireDatabaseRuntimeLockOptions = {
  /** Explicit database path override; defaults to `getDatabasePath()`. */
  databasePath?: string;
  /** Configured server port recorded in lock metadata for operator diagnostics. */
  port?: number;
  /** Application root recorded in lock metadata for operator diagnostics. */
  appRoot?: string;
  /** Injectable liveness probe used by unit tests to simulate live/dead owners deterministically. */
  isProcessAlive?: (pid: number) => boolean;
};

type DatabaseRuntimeLockHandle = {
  databasePath: string;
  lockPath: string | null;
  owner: DatabaseRuntimeLockOwner | null;
  release: () => void;
};

/**
 * Thrown when another live CloudCLI instance already holds `<databasePath>.runtime.lock`
 * or when an unreadable lock file blocks safe acquisition.
 *
 * Consumers: `server/bootstrap-runtime-lock.ts` (startup fail-fast handling) and database lock tests.
 */
export class DatabaseRuntimeLockError extends Error {
  readonly code = 'DATABASE_RUNTIME_LOCKED';
  readonly databasePath: string;
  readonly lockPath: string;
  readonly owner: DatabaseRuntimeLockOwner | null;

  constructor(
    message: string,
    details: {
      databasePath: string;
      lockPath: string;
      owner: DatabaseRuntimeLockOwner | null;
    },
  ) {
    super(message);
    this.name = 'DatabaseRuntimeLockError';
    this.databasePath = details.databasePath;
    this.lockPath = details.lockPath;
    this.owner = details.owner;
  }
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user; ESRCH means it is gone.
    return getErrorCode(error) === 'EPERM';
  }
}

function parseLockOwner(raw: string): DatabaseRuntimeLockOwner | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const pid = parsed.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      return null;
    }
    return {
      pid,
      token: typeof parsed.token === 'string' ? parsed.token : '',
      port: typeof parsed.port === 'number' && Number.isFinite(parsed.port) ? parsed.port : null,
      appRoot: typeof parsed.appRoot === 'string' && parsed.appRoot.length > 0 ? parsed.appRoot : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    };
  } catch {
    return null;
  }
}

function writeLockAtomically(lockPath: string, payload: string, token: string): boolean {
  const tempPath = `${lockPath}.tmp.${process.pid}.${token}`;
  try {
    fs.writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    // Hard-link creation is atomic on POSIX/NTFS and ensures readers never observe
    // a newly created 0-byte or partially written lock file.
    fs.linkSync(tempPath, lockPath);
    return true;
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'EEXIST') {
      return false;
    }
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
      return writeLockExclusiveFallback(lockPath, payload);
    }
    throw error;
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      if (getErrorCode(cleanupError) !== 'ENOENT') {
        console.warn('[DatabaseLock] Failed to clean temporary lock file:', tempPath, cleanupError);
      }
    }
  }
}

function writeLockExclusiveFallback(lockPath: string, payload: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') {
      return false;
    }
    if (fd !== null) {
      try {
        fs.unlinkSync(lockPath);
      } catch (cleanupError) {
        if (getErrorCode(cleanupError) !== 'ENOENT') {
          console.warn('[DatabaseLock] Failed to remove partial lock file:', lockPath, cleanupError);
        }
      }
    }
    throw error;
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

function releaseOwnedLockFile(lockPath: string, pid: number, token: string): void {
  try {
    const currentRaw = fs.readFileSync(lockPath, 'utf8');
    const currentOwner = parseLockOwner(currentRaw);
    if (!currentOwner || currentOwner.pid !== pid || currentOwner.token !== token) {
      return;
    }
    fs.unlinkSync(lockPath);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      console.warn('[DatabaseLock] Failed to release runtime lock:', lockPath, error);
    }
  }
}

function createLockHandle(
  databasePath: string,
  lockPath: string,
  record: DatabaseRuntimeLockOwner,
): DatabaseRuntimeLockHandle {
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    releaseOwnedLockFile(lockPath, record.pid, record.token);
  };

  return {
    databasePath,
    lockPath,
    owner: record,
    release,
  };
}

function formatConflictMessage(
  databasePath: string,
  lockPath: string,
  owner: DatabaseRuntimeLockOwner,
): string {
  const detailParts = [`PID ${owner.pid}`];
  if (owner.port !== null) {
    detailParts.push(`端口 ${owner.port}`);
  }
  if (owner.startedAt) {
    detailParts.push(`启动于 ${owner.startedAt}`);
  }
  return [
    `数据库 ${databasePath} 已被另一个 CloudCLI 实例占用（${detailParts.join('，')}，锁文件 ${lockPath}）。`,
    '同一数据库文件仅允许运行一个服务实例；如需启动开发或测试实例，请设置独立的 DATABASE_PATH。',
  ].join('');
}

function formatCorruptLockMessage(databasePath: string, lockPath: string): string {
  return [
    `数据库 ${databasePath} 的运行时锁文件无法解析（${lockPath}）。`,
    '请确认没有其他 CloudCLI 实例正在使用该数据库后，手工删除锁文件再重试。',
  ].join('');
}

/**
 * Returns the runtime lock file path associated with `databasePath`, or `null`
 * for in-memory SQLite databases.
 *
 * Consumers: `acquireDatabaseRuntimeLock` and `server/modules/database/tests/runtime-lock.test.ts`.
 */
function resolveCanonicalDatabasePath(databasePath: string): string {
  const resolved = path.resolve(databasePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    let current = resolved;
    const tail: string[] = [];
    while (current !== path.dirname(current)) {
      if (fs.existsSync(current)) {
        try {
          return path.join(fs.realpathSync(current), ...tail.reverse());
        } catch {
          return resolved;
        }
      }
      tail.push(path.basename(current));
      current = path.dirname(current);
    }
    return resolved;
  }
}

export function resolveDatabaseRuntimeLockPath(databasePath = getDatabasePath()): string | null {
  if (isInMemoryDatabasePath(databasePath)) {
    return null;
  }
  return `${resolveCanonicalDatabasePath(databasePath)}.runtime.lock`;
}

/**
 * Acquires the exclusive single-instance runtime lock for `DATABASE_PATH`.
 *
 * In-memory databases skip file locking and return a no-op release handle.
 * When an existing lock points to a dead PID, reclamation is serialized through
 * an atomic sibling `.reclaim.lock` so concurrent contenders cannot unlink a
 * newly acquired live lock. When an existing lock belongs to a live process or
 * is unreadable, throws `DatabaseRuntimeLockError` (fail-closed).
 *
 * Consumers: `server/bootstrap-runtime-lock.ts` (startup guard) and database lock unit tests.
 */
export function acquireDatabaseRuntimeLock(
  options: AcquireDatabaseRuntimeLockOptions = {},
): DatabaseRuntimeLockHandle {
  const rawDbPath = options.databasePath ?? getDatabasePath();
  const lockPath = resolveDatabaseRuntimeLockPath(rawDbPath);
  if (lockPath === null) {
    return {
      databasePath: rawDbPath,
      lockPath: null,
      owner: null,
      release: () => {},
    };
  }

  const databasePath = resolveCanonicalDatabasePath(rawDbPath);
  const reclaimLockPath = `${lockPath}.reclaim.lock`;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const record: DatabaseRuntimeLockOwner = {
    pid: process.pid,
    token: randomUUID(),
    port: typeof options.port === 'number' && Number.isFinite(options.port) ? options.port : null,
    appRoot: options.appRoot ?? null,
    startedAt: new Date().toISOString(),
  };
  const payload = `${JSON.stringify(record)}\n`;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  let emptyReadRetries = 0;

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    if (writeLockAtomically(lockPath, payload, record.token)) {
      return createLockHandle(databasePath, lockPath, record);
    }

    let existingRaw: string;
    try {
      existingRaw = fs.readFileSync(lockPath, 'utf8');
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        continue;
      }
      throw error;
    }

    const existingOwner = parseLockOwner(existingRaw);
    if (!existingOwner) {
      // On filesystems using the wx fallback, a concurrent writer can briefly expose
      // an empty file before writing its payload; allow a bounded retry before failing closed.
      if (existingRaw.length === 0 && emptyReadRetries < MAX_EMPTY_READ_RETRIES) {
        emptyReadRetries += 1;
        sleepSync(CONTENTION_BACKOFF_MS);
        continue;
      }
      throw new DatabaseRuntimeLockError(formatCorruptLockMessage(databasePath, lockPath), {
        databasePath,
        lockPath,
        owner: null,
      });
    }

    if (isProcessAlive(existingOwner.pid)) {
      throw new DatabaseRuntimeLockError(formatConflictMessage(databasePath, lockPath, existingOwner), {
        databasePath,
        lockPath,
        owner: existingOwner,
      });
    }

    // Serialize stale-lock reclamation with an atomic sibling lock so only one
    // contender can unlink the dead lock and install its own live lock before releasing.
    const reclaimToken = `${record.token}.reclaim`;
    const reclaimPayload = `${JSON.stringify({ ...record, token: reclaimToken })}\n`;
    if (!writeLockAtomically(reclaimLockPath, reclaimPayload, reclaimToken)) {
      try {
        const reclaimRaw = fs.readFileSync(reclaimLockPath, 'utf8');
        const reclaimOwner = parseLockOwner(reclaimRaw);
        if (reclaimOwner && !isProcessAlive(reclaimOwner.pid)) {
          releaseOwnedLockFile(reclaimLockPath, reclaimOwner.pid, reclaimOwner.token);
        } else {
          sleepSync(CONTENTION_BACKOFF_MS);
        }
      } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
          throw error;
        }
      }
      continue;
    }

    try {
      let currentRaw: string | null = null;
      try {
        currentRaw = fs.readFileSync(lockPath, 'utf8');
      } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
          throw error;
        }
      }

      if (currentRaw !== null) {
        const currentOwner = parseLockOwner(currentRaw);
        if (!currentOwner) {
          throw new DatabaseRuntimeLockError(formatCorruptLockMessage(databasePath, lockPath), {
            databasePath,
            lockPath,
            owner: null,
          });
        }
        if (isProcessAlive(currentOwner.pid)) {
          throw new DatabaseRuntimeLockError(formatConflictMessage(databasePath, lockPath, currentOwner), {
            databasePath,
            lockPath,
            owner: currentOwner,
          });
        }
        try {
          fs.unlinkSync(lockPath);
        } catch (error) {
          if (getErrorCode(error) !== 'ENOENT') {
            throw error;
          }
        }
      }

      if (writeLockAtomically(lockPath, payload, record.token)) {
        return createLockHandle(databasePath, lockPath, record);
      }
    } finally {
      releaseOwnedLockFile(reclaimLockPath, record.pid, reclaimToken);
    }
  }

  throw new DatabaseRuntimeLockError(
    `无法获取数据库 ${databasePath} 的运行时锁（${lockPath}），并发竞争重试次数已耗尽。`,
    {
      databasePath,
      lockPath,
      owner: null,
    },
  );
}
