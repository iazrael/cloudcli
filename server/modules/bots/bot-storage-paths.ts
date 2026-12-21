import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isInMemoryDatabasePath, onConnectionClosed } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

let activeInMemorySandboxDir: string | null = null;
let exitCleanupRegistered = false;
let beforeInMemorySandboxCleanupHook: (() => void) | null = null;

/**
 * Registers an optional hook invoked right before the ephemeral in-memory Bots
 * sandbox directory is deleted (used by `botMemoryManager` to close open FTS handles).
 */
export function setBeforeInMemorySandboxCleanupHook(hook: (() => void) | null): void {
  beforeInMemorySandboxCleanupHook = hook;
}

/**
 * Cleans up the ephemeral temporary directory used for Bot ledgers/indexes
 * when `DATABASE_PATH` points to an in-memory SQLite database.
 */
export function cleanupInMemoryBotsSandbox(): void {
  const dir = activeInMemorySandboxDir;
  if (!dir) {
    return;
  }
  activeInMemorySandboxDir = null;
  try {
    beforeInMemorySandboxCleanupHook?.();
  } catch {
    // Best-effort handle release before removing the ephemeral sandbox directory.
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of temp sandbox directory.
  }
}

function getOrCreateInMemoryBotsSandbox(): string {
  if (activeInMemorySandboxDir && fs.existsSync(activeInMemorySandboxDir)) {
    return activeInMemorySandboxDir;
  }
  activeInMemorySandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-bots-mem-'));
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once('exit', () => {
      cleanupInMemoryBotsSandbox();
    });
  }
  return activeInMemorySandboxDir;
}

onConnectionClosed(() => {
  cleanupInMemoryBotsSandbox();
});

/**
 * Resolves the root directory where per-Bot ledgers and derived FTS indexes live.
 *
 * Resolution priority (guarantees isolated DB instances never leak into host `~/.cloudcli/bots`):
 * 1. Explicit `baseDir` override (unit tests / custom instances)
 * 2. `CLOUDCLI_BOTS_DIR` environment variable (custom external storage)
 * 3. `DATABASE_PATH` co-location:
 *    - file-backed DB (e.g. `~/.cloudcli/auth.db` or `/tmp/exp/auth.db`) -> `<dirname(DATABASE_PATH)>/bots`
 *    - in-memory DB (`:memory:`, `file::memory:...`, `mode=memory`) -> ephemeral temp sandbox cleaned on `closeConnection()` / exit
 * 4. Default fallback: `~/.cloudcli/bots`
 *
 * Consumed by `bot-ledger.store.ts`, `sqlite-fts-memory.adapter.ts`, and tests.
 */
export function resolveBotsRootDir(baseDir?: string): string {
  const explicit = baseDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const configured = process.env.CLOUDCLI_BOTS_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  const databasePath = process.env.DATABASE_PATH?.trim();
  if (databasePath) {
    if (isInMemoryDatabasePath(databasePath)) {
      return getOrCreateInMemoryBotsSandbox();
    }
    return path.join(path.dirname(path.resolve(databasePath)), 'bots');
  }
  return path.join(os.homedir(), '.cloudcli', 'bots');
}

/**
 * Validates `botId` before joining it onto filesystem paths so crafted identifiers
 * cannot traverse outside `~/.cloudcli/bots`.
 * Consumed by `bot-ledger.store.ts` and `sqlite-fts-memory.adapter.ts`.
 */
export function assertSafeBotId(botId: string): string {
  const trimmed = botId.trim();
  if (!BOT_ID_PATTERN.test(trimmed)) {
    throw new AppError(`Invalid botId: ${botId}`, {
      code: 'INVALID_BOT_ID',
      statusCode: 400,
    });
  }
  return trimmed;
}

/**
 * Returns `~/.cloudcli/bots/<botId>`.
 * Consumed by `bot-ledger.store.ts` and `sqlite-fts-memory.adapter.ts`.
 */
export function getBotDirPath(botId: string, baseDir?: string): string {
  const safeId = assertSafeBotId(botId);
  return path.join(resolveBotsRootDir(baseDir), safeId);
}

/**
 * Returns `~/.cloudcli/bots/<botId>/ledger.jsonl` — the append-only source of truth.
 * Consumed by `bot-ledger.store.ts`.
 */
export function getBotLedgerPath(botId: string, baseDir?: string): string {
  return path.join(getBotDirPath(botId, baseDir), 'ledger.jsonl');
}

/**
 * Returns `~/.cloudcli/bots/<botId>/index-fts` for derived SQLite FTS index files.
 * Consumed by `sqlite-fts-memory.adapter.ts`.
 */
export function getBotFtsIndexDirPath(botId: string, baseDir?: string): string {
  return path.join(getBotDirPath(botId, baseDir), 'index-fts');
}

/**
 * Returns `~/.cloudcli/bots/<botId>/index-fts/memory.db`.
 * Consumed by `sqlite-fts-memory.adapter.ts`.
 */
export function getBotFtsDbPath(botId: string, baseDir?: string): string {
  return path.join(getBotFtsIndexDirPath(botId, baseDir), 'memory.db');
}
