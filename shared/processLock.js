import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lock files that name their owner's pid, so the lock of a process that died is
 * recognized and replaced. Used by the server's system module, which claims an
 * installation for an update, and by `scripts/self-update.mjs`, which takes that
 * claim over. The format is the one `scripts/deploy.mjs` writes to
 * `~/.cloudcli/deploy.lock`, which an update also holds.
 */

/** A lock without a readable owner is being written right now, unless it is older than this. */
const UNREADABLE_LOCK_GRACE_MS = 60_000;

/**
 * Whether a process with this pid exists.
 *
 * @param {unknown} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/** @param {string} lockPath @returns {number | null} */
function readLockOwner(lockPath) {
  try {
    const { pid } = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return typeof pid === 'number' ? pid : null;
  } catch (error) {
    if (error instanceof SyntaxError) console.warn('[ProcessLock] Invalid lock record.');
    else if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

/** @param {string} lockPath */
function isLockHeld(lockPath) {
  const owner = readLockOwner(lockPath);
  if (owner !== null) return isProcessAlive(owner);
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs < UNREADABLE_LOCK_GRACE_MS;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Released in the meantime.
    return false;
  }
}

const lockContent = () => `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;

/**
 * Creates the lock for this process. Synchronous, so nothing in this process
 * can run between the check and the claim.
 *
 * @param {string} lockPath
 * @returns {boolean} false when a living process holds it, this one included
 */
export function claimProcessLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, lockContent(), { flag: 'wx' });
      return true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      if (isLockHeld(lockPath)) return false;
      fs.rmSync(lockPath, { force: true });
    }
  }
  return false;
}

/**
 * Makes this process the owner of a lock the process that started it holds.
 *
 * @param {string} lockPath
 */
export function takeOverProcessLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, lockContent());
}

/**
 * Returns the live owner pid when a lock is currently held, `0` when an
 * unreadable lock file is still within its creation grace window, or `null`
 * when the lock is free. Does not modify the lock file.
 *
 * @param {string} lockPath
 * @returns {number | null}
 */
export function getHeldLockOwner(lockPath) {
  const owner = readLockOwner(lockPath);
  if (owner !== null) return isProcessAlive(owner) ? owner : null;
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs < UNREADABLE_LOCK_GRACE_MS ? 0 : null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

/**
 * Removes the lock if this process owns it.
 *
 * @param {string} lockPath
 */
export function releaseProcessLock(lockPath) {
  if (readLockOwner(lockPath) === process.pid) fs.rmSync(lockPath, { force: true });
}

/**
 * Where one installation keeps its update job (`state.json`), log (`update.log`)
 * and lock (`update.lock`). Shared by `server/modules/system/system.module.ts`
 * and `scripts/deploy.mjs` so Web updates and CLI deploys always address the
 * exact same directory.
 *
 * @param {string} cloudcliHome
 * @param {string} appRoot
 * @returns {string}
 */
export function resolveUpdateDirectory(cloudcliHome, appRoot) {
  const resolved = path.resolve(appRoot);
  const identity = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 12);
  return path.join(cloudcliHome, 'updates', `${path.basename(resolved)}-${hash}`);
}
