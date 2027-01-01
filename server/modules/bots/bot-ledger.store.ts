import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { BotMemoryLedgerRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { BOT_MEMORY_SLOT_KEY_PATTERN } from './bot-memory-gate.js';
import { ensureGitExcludeForBotDir, getBotLedgerPath } from './bot-workspace.store.js';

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
  /** Abort a queued Dream write before its first byte. Finish any started JSONL record. */
  signal?: AbortSignal;
  /** Optional append-handle opener for deterministic short-write / I/O fault injection in tests. */
  openAppendFile?: (filePath: string) => Promise<LedgerAppendFileHandle>;
};

type CommittedLedgerBatch = {
  records: BotMemoryLedgerRecord[];
  nextByteOffset: number;
  truncatedTailBytes: number;
};

const VALID_SOURCE_TYPES = new Set([
  'user_direct',
  'mcp_agent',
  'auto_consolidator',
  'dream',
  'workspace_edit',
  'agenda_resolution',
  'candidate_promotion',
  'undo',
]);

const VALID_TRUST_LEVELS = new Set([
  'verified',
  'inferred',
  'untrusted_fallback',
]);

function isValidLedgerRecord(value: unknown): value is BotMemoryLedgerRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.sourceType !== undefined && (typeof candidate.sourceType !== 'string' || !VALID_SOURCE_TYPES.has(candidate.sourceType))) {
    return false;
  }
  if (candidate.principal !== undefined && typeof candidate.principal !== 'string') {
    return false;
  }
  if (candidate.trustLevel !== undefined && (typeof candidate.trustLevel !== 'string' || !VALID_TRUST_LEVELS.has(candidate.trustLevel))) {
    return false;
  }
  if (
    candidate.slotKey !== undefined
    && (typeof candidate.slotKey !== 'string' || !BOT_MEMORY_SLOT_KEY_PATTERN.test(candidate.slotKey))
  ) {
    return false;
  }
  if (
    candidate.validUntilMs !== undefined
    && (typeof candidate.validUntilMs !== 'number' || !Number.isFinite(candidate.validUntilMs) || candidate.validUntilMs <= 0)
  ) {
    return false;
  }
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
 * Returns the byte size of a workspace's `.bot/ledger.jsonl`, or `0` when the file does not exist yet.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function getLedgerSize(projectPath: string): Promise<number> {
  const ledgerPath = getBotLedgerPath(projectPath);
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
 * Appends a single JSONL event to `<projectPath>/.bot/ledger.jsonl` and calls
 * `fsync` only after all bytes are written so partial/short writes never commit silently.
 *
 * If any write chunk makes zero progress (`bytesWritten <= 0`) or throws mid-line, the
 * file is best-effort truncated back to `offsetBefore` before rethrowing.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function appendLedgerRecord(
  projectPath: string,
  record: BotMemoryLedgerRecord,
  options: LedgerStoreOptions = {},
): Promise<{ byteOffsetAfter: number }> {
  const ledgerPath = getBotLedgerPath(projectPath);
  ensureGitExcludeForBotDir(projectPath);
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true });

  const payload = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  const openAppend = options.openAppendFile ?? ((targetPath: string) => fs.open(targetPath, 'a+'));
  const handle = await openAppend(ledgerPath);
  let offsetBefore = 0;
  let totalWritten = 0;
  try {
    offsetBefore = (await handle.stat()).size;
    options.signal?.throwIfAborted();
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
 * Reads all complete newline-terminated JSONL records from `<projectPath>/.bot/ledger.jsonl`
 * starting at `fromByteOffset` to EOF.
 *
 * Ledgers are workspace-scoped so recreating a Bot in the same workspace (with a new `botId`)
 * inherits existing memories seamlessly without rejecting prior `botId` entries.
 *
 * If an earlier crash left a partial (non-newline-terminated) tail line at EOF,
 * the partial tail is ignored and optionally truncated back to the last clean
 * newline so future appends never concatenate onto broken JSON.
 * Consumed by `bot-memory-manager.service.ts`.
 */
export async function readCommittedLedgerFromOffset(
  projectPath: string,
  fromByteOffset: number,
  options: { truncateCorruptTail?: boolean } = {},
): Promise<CommittedLedgerBatch> {
  const ledgerPath = getBotLedgerPath(projectPath);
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

    const records: BotMemoryLedgerRecord[] = [];
    let cursor = 0;
    let entryIndex = 0;
    while (cursor < completeEnd) {
      const newlineIdx = slice.indexOf(0x0a, cursor);
      const lineEnd = newlineIdx === -1 || newlineIdx >= completeEnd ? completeEnd : newlineIdx;
      const lineByteOffset = safeOffset + cursor;
      entryIndex += 1;
      const rawLine = slice.subarray(cursor, lineEnd).toString('utf8');
      cursor = lineEnd + 1;

      const line = rawLine.trim();
      if (!line) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new AppError(
          `Corrupted Bot memory ledger line in "${projectPath}" at byte offset ${lineByteOffset} (entry #${entryIndex}): invalid JSON.`,
          {
            code: 'BOT_LEDGER_CORRUPTED',
            statusCode: 500,
            details: {
              projectPath,
              byteOffset: lineByteOffset,
              entryIndex,
              reason: error instanceof Error ? error.message : String(error),
              excerpt: line.slice(0, 120),
            },
          },
        );
      }

      if (!isValidLedgerRecord(parsed)) {
        throw new AppError(
          `Corrupted Bot memory ledger line in "${projectPath}" at byte offset ${lineByteOffset} (entry #${entryIndex}): invalid record shape.`,
          {
            code: 'BOT_LEDGER_CORRUPTED',
            statusCode: 500,
            details: {
              projectPath,
              byteOffset: lineByteOffset,
              entryIndex,
              reason: 'Invalid BotMemoryLedgerRecord schema',
              excerpt: line.slice(0, 120),
            },
          },
        );
      }

      records.push(parsed);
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
