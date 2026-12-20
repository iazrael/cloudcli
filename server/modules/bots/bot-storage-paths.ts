import os from 'node:os';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Resolves the root directory where per-Bot ledgers and derived FTS indexes live.
 *
 * Defaults to `~/.cloudcli/bots`, and respects `CLOUDCLI_BOTS_DIR` or an explicit
 * override so tests remain isolated from host user data.
 * Consumed by `bot-ledger.store.ts` and `sqlite-fts-memory.adapter.ts`.
 */
export function resolveBotsRootDir(baseDir?: string): string {
  const configured = baseDir?.trim() || process.env.CLOUDCLI_BOTS_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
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
