import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { BotMemoryLedgerRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { getBotDirPath, getBotLedgerPath } from './bot-storage-paths.js';

/**
 * Minimal file-handle surface required for ledger append writes (injectable in fault-injection tests).
 * Consumed by `bot-ledger.store.ts` and `bot-memory-manager.service.ts`.
 */
export type LedgerAppendFileHandle = {
  stat(): Promise<{ size: number }>;
  write(
    buffer: Buffer,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<{ bytesWritten: number }>;
  truncate(len?: number): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
};

type LedgerStoreOptions = {
  baseDir?: string;
  /** Optional append-handle opener for deterministic short-write / I/O fault injection in tests. */
  openAppendFile?: (filePath: string) => Promise<LedgerAppendFileHandle>;
};

type CommittedLedgerBatch = {
  records: BotMemoryLedgerRecord[];
  nextByteOffset: number;
  truncatedTailBytes: number;
};

function isValidLedgerRecord(value: unknown): value is BotMemoryLedgerRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.opId === 'string'
    && candidate.opId.length > 0
    && typeof candidate.recordId === 'string'
    && candidate.recordId.length > 0
    && typeof candidate.botId === 'string'
    && candidate.botId.length > 0
    && (candidate.op === 'upsert' || candidate.op === 'invalidate')
    && (candidate.tier === 'episodic' || candidate.tier === 'semantic')
    && (
      candidate.category === 'observation'
      || candidate.category === 'experience'
      || candidate.category === 'decision'
      || candidate.category === 'preference'
    )
    && typeof candidate.content === 'string'
    && typeof candidate.importance === 'number'
    && Array.isArray(candidate.tags)
    && typeof candidate.recordedAtMs === 'number'
  );
}

/**
 * Returns the byte size of a Bot's `ledger.jsonl`, or `0` when the file does not exist yet.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function getLedgerSize(botId: string, options: LedgerStoreOptions = {}): Promise<number> {
  const ledgerPath = getBotLedgerPath(botId, options.baseDir);
  try {
    const stats = await fs.stat(ledgerPath);
    return stats.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw error;
  }
}

/**
 * Appends a single JSONL event to `~/.cloudcli/bots/<botId>/ledger.jsonl` and calls
 * `fsync` only after all bytes are written so partial/short writes never commit silently.
 *
 * If any write chunk makes zero progress (`bytesWritten <= 0`) or throws mid-line, the
 * file is best-effort truncated back to `offsetBefore` before rethrowing.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function appendLedgerRecord(
  botId: string,
  record: BotMemoryLedgerRecord,
  options: LedgerStoreOptions = {},
): Promise<{ byteOffsetAfter: number }> {
  const ledgerPath = getBotLedgerPath(botId, options.baseDir);
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true });

  const payload = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  const openAppend = options.openAppendFile ?? ((targetPath: string) => fs.open(targetPath, 'a+'));
  const handle = await openAppend(ledgerPath);
  let offsetBefore = 0;
  let totalWritten = 0;
  try {
    offsetBefore = (await handle.stat()).size;
    while (totalWritten < payload.length) {
      const { bytesWritten } = await handle.write(
        payload,
        totalWritten,
        payload.length - totalWritten,
        null,
      );
      if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
        throw new AppError(
          `Short write while appending Bot memory ledger (${totalWritten}/${payload.length} bytes written).`,
          {
            code: 'BOT_LEDGER_SHORT_WRITE',
            statusCode: 500,
          },
        );
      }
      totalWritten += bytesWritten;
    }

    if (totalWritten !== payload.length) {
      throw new AppError(
        `Incomplete write while appending Bot memory ledger (${totalWritten}/${payload.length} bytes written).`,
        {
          code: 'BOT_LEDGER_SHORT_WRITE',
          statusCode: 500,
        },
      );
    }

    await handle.sync();
    const stats = await handle.stat();
    return { byteOffsetAfter: stats.size };
  } catch (error) {
    if (totalWritten > 0 && totalWritten < payload.length) {
      try {
        await handle.truncate(offsetBefore);
        await handle.sync();
      } catch {
        // Tail recovery will still truncate any residual partial line on next read.
      }
    }
    throw error;
  } finally {
    await handle.close();
  }
}

/**
 * Reads all complete newline-terminated JSONL records from `fromByteOffset` to EOF.
 *
 * If an earlier crash left a partial (non-newline-terminated) tail line at EOF,
 * the partial tail is ignored and optionally truncated back to the last clean
 * newline so future appends never concatenate onto broken JSON.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function readCommittedLedgerFromOffset(
  botId: string,
  fromByteOffset: number,
  options: LedgerStoreOptions & { truncateCorruptTail?: boolean } = {},
): Promise<CommittedLedgerBatch> {
  const ledgerPath = getBotLedgerPath(botId, options.baseDir);
  const safeOffset = Math.max(0, Math.floor(fromByteOffset));

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(ledgerPath, 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { records: [], nextByteOffset: 0, truncatedTailBytes: 0 };
    }
    throw error;
  }

  try {
    const stats = await handle.stat();
    if (stats.size === 0 || safeOffset >= stats.size) {
      return {
        records: [],
        nextByteOffset: Math.min(safeOffset, stats.size),
        truncatedTailBytes: 0,
      };
    }

    const bytesToRead = stats.size - safeOffset;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, totalRead, bytesToRead - totalRead, safeOffset + totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    const slice = buffer.subarray(0, totalRead);
    const lastNewlineIndex = slice.lastIndexOf(0x0a);
    let truncatedTailBytes = 0;

    if (lastNewlineIndex === -1) {
      // Everything after safeOffset is an incomplete tail line from a crash.
      truncatedTailBytes = slice.length;
      if (options.truncateCorruptTail !== false && truncatedTailBytes > 0) {
        await handle.truncate(safeOffset);
        await handle.sync();
      }
      return {
        records: [],
        nextByteOffset: safeOffset,
        truncatedTailBytes,
      };
    }

    const completeEnd = lastNewlineIndex + 1;
    const nextByteOffset = safeOffset + completeEnd;
    if (completeEnd < slice.length) {
      truncatedTailBytes = slice.length - completeEnd;
      if (options.truncateCorruptTail !== false) {
        await handle.truncate(nextByteOffset);
        await handle.sync();
      }
    }

    const text = slice.subarray(0, completeEnd).toString('utf8');
    const records: BotMemoryLedgerRecord[] = [];
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (isValidLedgerRecord(parsed)) {
          records.push(parsed);
        } else {
          console.warn('[BotLedger] Skipping ledger line with unexpected shape', { botId });
        }
      } catch (error) {
        console.warn('[BotLedger] Skipping malformed JSONL line', {
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      records,
      nextByteOffset,
      truncatedTailBytes,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Deletes the entire `~/.cloudcli/bots/<botId>/` directory (ledger and derived indexes).
 * Only called on project force-delete (`force = true`); Bot pause/archive never calls this.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function removeBotStorageDir(
  botId: string,
  options: LedgerStoreOptions = {},
): Promise<void> {
  const dirPath = getBotDirPath(botId, options.baseDir);
  await fs.rm(dirPath, { recursive: true, force: true });
}
