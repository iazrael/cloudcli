import { randomUUID } from 'node:crypto';

import type {
  BotMemoryAdapter,
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryLedgerRecord,
  BotMemoryRecallHit,
  BotMemoryTier,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import {
  appendLedgerRecord,
  getLedgerSize,
  readCommittedLedgerFromOffset,
  removeBotStorageDir,
} from './bot-ledger.store.js';
import type { LedgerAppendFileHandle } from './bot-ledger.store.js';
import { assertSafeBotId, setBeforeInMemorySandboxCleanupHook } from './bot-storage-paths.js';
import { createSqliteFtsMemoryAdapter } from './sqlite-fts-memory.adapter.js';

const MAX_MEMORY_CONTENT_CHARS = 4096;
const MAX_MEMORY_TAGS = 16;
const MAX_TAG_CHARS = 64;
const MAX_META_NOTE_CHARS = 512;

const VALID_TIERS = new Set<BotMemoryTier>(['episodic', 'semantic']);
const VALID_CATEGORIES = new Set<BotMemoryCategory>([
  'observation',
  'experience',
  'decision',
  'preference',
]);

async function* iterateRecords(
  records: BotMemoryLedgerRecord[],
): AsyncIterable<BotMemoryLedgerRecord> {
  for (const record of records) {
    yield record;
  }
}

function normalizeImportance(value: number | undefined): 1 | 2 | 3 | 4 | 5 {
  const candidate = value ?? 3;
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > 5) {
    throw new AppError('Memory importance must be an integer between 1 and 5.', {
      code: 'INVALID_BOT_MEMORY_INPUT',
      statusCode: 400,
    });
  }
  return candidate as 1 | 2 | 3 | 4 | 5;
}

function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) {
    return [];
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const clipped = trimmed.slice(0, MAX_TAG_CHARS);
    if (!seen.has(clipped)) {
      seen.add(clipped);
      normalized.push(clipped);
    }
    if (normalized.length >= MAX_MEMORY_TAGS) {
      break;
    }
  }
  return normalized;
}

function normalizeOptionalNote(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.slice(0, MAX_META_NOTE_CHARS);
}

/**
 * Input for `BotMemoryManager.retain`, supporting idempotent retries via `opId`
 * and single-event atomic replacement via `supersedesRecordId`.
 */
export type RetainBotMemoryInput = {
  botId: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance?: number;
  tags?: string[];
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  supersedesRecordId?: string;
  opId?: string;
  recordId?: string;
  nowMs?: number;
};

/**
 * Input for `BotMemoryManager.invalidate`.
 */
export type InvalidateBotMemoryInput = {
  botId: string;
  targetRecordId: string;
  sourceSessionId?: string;
  opId?: string;
  nowMs?: number;
};

/**
 * Input for `BotMemoryManager.recall`.
 */
export type RecallBotMemoryInput = {
  botId: string;
  query: string;
  tiers?: BotMemoryTier[];
  categories?: BotMemoryCategory[];
  limit?: number;
  nowMs?: number;
};

/**
 * Public service contract for per-Bot append-only ledger persistence, cursor-driven
 * FTS5 synchronization, idempotent retries, and atomic full rebuilds.
 */
export type BotMemoryManager = {
  retain(input: RetainBotMemoryInput): Promise<{
    record: BotMemoryLedgerRecord;
    deduplicated: boolean;
  }>;
  invalidate(input: InvalidateBotMemoryInput): Promise<{
    opId: string;
    targetRecordId: string;
    deduplicated: boolean;
  }>;
  recall(input: RecallBotMemoryInput): Promise<BotMemoryRecallHit[]>;
  listRecords(
    botId: string,
    options?: {
      query?: string;
      includeInvalidated?: boolean;
      tiers?: BotMemoryTier[];
      categories?: BotMemoryCategory[];
      limit?: number;
      offset?: number;
    },
  ): Promise<{ records: BotMemoryInspectRecord[]; total: number }>;
  syncFromCursor(botId: string): Promise<{
    appliedCount: number;
    skippedDuplicateCount: number;
    appliedOffset: number;
    rebuilt: boolean;
  }>;
  rebuildFromLedger(botId: string): Promise<{
    indexedCount: number;
    appliedOffset: number;
  }>;
  purgeBotMemory(botId: string): Promise<void>;
  close(botId?: string): void;
};

function tagsEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((tag, index) => tag === right[index]);
}

function retainPayloadMatchesExisting(
  existing: BotMemoryLedgerRecord,
  candidate: {
    botId: string;
    tier: BotMemoryTier;
    category: BotMemoryCategory;
    content: string;
    importance: 1 | 2 | 3 | 4 | 5;
    tags: string[];
    sourceSessionId?: string;
    whenCondition?: string;
    evidenceNote?: string;
    supersedesRecordId?: string;
    explicitRecordId?: string;
  },
): boolean {
  if (existing.op !== 'upsert' || existing.botId !== candidate.botId) {
    return false;
  }
  if (candidate.explicitRecordId && existing.recordId !== candidate.explicitRecordId) {
    return false;
  }
  return (
    existing.tier === candidate.tier
    && existing.category === candidate.category
    && existing.content === candidate.content
    && existing.importance === candidate.importance
    && tagsEqual(existing.tags, candidate.tags)
    && (existing.sourceSessionId ?? undefined) === candidate.sourceSessionId
    && (existing.whenCondition ?? undefined) === candidate.whenCondition
    && (existing.evidenceNote ?? undefined) === candidate.evidenceNote
    && (existing.supersedesRecordId ?? undefined) === candidate.supersedesRecordId
  );
}

/**
 * Creates the Bot memory manager coordinating `ledger.jsonl` and a pluggable `BotMemoryAdapter`.
 *
 * Every mutation, cursor catch-up, recall, and full rebuild for the same `botId` is
 * serialized on a per-Bot async queue so concurrent rebuilds and appends never race.
 * Consumed by `bots.service.ts`, future `/mcp/bots` & `/api/bots` routes, and unit tests.
 */
export function createBotMemoryManager(options: {
  baseDir?: string;
  adapter?: BotMemoryAdapter;
  openAppendFile?: (filePath: string) => Promise<LedgerAppendFileHandle>;
} = {}): BotMemoryManager {
  const adapter = options.adapter ?? createSqliteFtsMemoryAdapter({ baseDir: options.baseDir });
  const queues = new Map<string, Promise<void>>();

  const enqueueForBot = <T>(botId: string, task: () => Promise<T>): Promise<T> => {
    const safeId = assertSafeBotId(botId);
    const previous = queues.get(safeId) ?? Promise.resolve();
    const resultPromise = previous.catch(() => undefined).then(task);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    queues.set(safeId, tail);
    void tail.finally(() => {
      if (queues.get(safeId) === tail) {
        queues.delete(safeId);
      }
    });
    return resultPromise;
  };

  const rebuildFromLedgerUnlocked = async (
    botId: string,
  ): Promise<{ indexedCount: number; appliedOffset: number }> => {
    const batch = await readCommittedLedgerFromOffset(botId, 0, {
      baseDir: options.baseDir,
      truncateCorruptTail: true,
    });
    const { indexedCount } = await adapter.rebuildFromLedger(
      botId,
      iterateRecords(batch.records),
      batch.nextByteOffset,
    );
    return { indexedCount, appliedOffset: batch.nextByteOffset };
  };

  const syncFromCursorUnlocked = async (
    botId: string,
  ): Promise<{
    appliedCount: number;
    skippedDuplicateCount: number;
    appliedOffset: number;
    rebuilt: boolean;
  }> => {
    if (await adapter.needsRebuild?.(botId)) {
      const rebuilt = await rebuildFromLedgerUnlocked(botId);
      return {
        appliedCount: rebuilt.indexedCount,
        skippedDuplicateCount: 0,
        appliedOffset: rebuilt.appliedOffset,
        rebuilt: true,
      };
    }

    const appliedOffset = await adapter.getAppliedOffset(botId);
    const ledgerSize = await getLedgerSize(botId, { baseDir: options.baseDir });

    if (ledgerSize < appliedOffset) {
      const rebuilt = await rebuildFromLedgerUnlocked(botId);
      return {
        appliedCount: rebuilt.indexedCount,
        skippedDuplicateCount: 0,
        appliedOffset: rebuilt.appliedOffset,
        rebuilt: true,
      };
    }

    if (ledgerSize === appliedOffset) {
      return {
        appliedCount: 0,
        skippedDuplicateCount: 0,
        appliedOffset,
        rebuilt: false,
      };
    }

    const batch = await readCommittedLedgerFromOffset(botId, appliedOffset, {
      baseDir: options.baseDir,
      truncateCorruptTail: true,
    });

    if (batch.records.length === 0 && batch.nextByteOffset === appliedOffset) {
      return {
        appliedCount: 0,
        skippedDuplicateCount: 0,
        appliedOffset,
        rebuilt: false,
      };
    }

    const applied = await adapter.applyCommittedBatch(botId, batch.records, batch.nextByteOffset);
    return {
      appliedCount: applied.appliedCount,
      skippedDuplicateCount: applied.skippedDuplicateCount,
      appliedOffset: batch.nextByteOffset,
      rebuilt: false,
    };
  };

  return {
    retain(input: RetainBotMemoryInput) {
      return enqueueForBot(input.botId, async () => {
        const botId = assertSafeBotId(input.botId);
        if (!VALID_TIERS.has(input.tier)) {
          throw new AppError(`Invalid memory tier: ${String(input.tier)}`, {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }
        if (!VALID_CATEGORIES.has(input.category)) {
          throw new AppError(`Invalid memory category: ${String(input.category)}`, {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }
        const content = input.content.trim();
        if (!content || content.length > MAX_MEMORY_CONTENT_CHARS) {
          throw new AppError(`Memory content must be 1..${MAX_MEMORY_CONTENT_CHARS} characters.`, {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }

        const opId = input.opId?.trim() || randomUUID();
        const explicitRecordId = input.recordId?.trim() || undefined;
        const supersedesRecordId = input.supersedesRecordId?.trim() || undefined;
        const importance = normalizeImportance(input.importance);
        const tags = normalizeTags(input.tags);
        const sourceSessionId = input.sourceSessionId?.trim() || undefined;
        const whenCondition = normalizeOptionalNote(input.whenCondition);
        const evidenceNote = normalizeOptionalNote(input.evidenceNote);

        // Catch up any previously appended-but-unindexed ledger events first so
        // idempotent retries return the original committed record (including its real recordId)
        // and reject mismatched payloads for the same opId with 409 conflict.
        await syncFromCursorUnlocked(botId);
        const existingOp = await adapter.getAppliedOp(botId, opId);
        if (existingOp) {
          const matches = retainPayloadMatchesExisting(existingOp, {
            botId,
            tier: input.tier,
            category: input.category,
            content,
            importance,
            tags,
            sourceSessionId,
            whenCondition,
            evidenceNote,
            supersedesRecordId,
            explicitRecordId,
          });
          if (!matches) {
            throw new AppError(
              `Conflicting payload for already-committed memory opId "${opId}".`,
              {
                code: 'BOT_MEMORY_OP_CONFLICT',
                statusCode: 409,
              },
            );
          }
          return { record: existingOp, deduplicated: true };
        }

        const recordId = explicitRecordId || randomUUID();
        if (supersedesRecordId && supersedesRecordId === recordId) {
          throw new AppError('supersedesRecordId cannot equal recordId.', {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }

        const record: BotMemoryLedgerRecord = {
          opId,
          recordId,
          botId,
          op: 'upsert',
          tier: input.tier,
          category: input.category,
          content,
          importance,
          tags,
          ...(sourceSessionId ? { sourceSessionId } : {}),
          ...(whenCondition ? { whenCondition } : {}),
          ...(evidenceNote ? { evidenceNote } : {}),
          ...(supersedesRecordId ? { supersedesRecordId } : {}),
          recordedAtMs: input.nowMs ?? Date.now(),
        };

        await appendLedgerRecord(botId, record, {
          baseDir: options.baseDir,
          openAppendFile: options.openAppendFile,
        });
        await syncFromCursorUnlocked(botId);

        const committed = await adapter.getAppliedOp(botId, opId);
        if (!committed) {
          throw new AppError(
            `Memory retain opId "${opId}" could not be verified in the index after append.`,
            {
              code: 'BOT_MEMORY_COMMIT_UNVERIFIED',
              statusCode: 500,
            },
          );
        }
        return { record: committed, deduplicated: false };
      });
    },

    invalidate(input: InvalidateBotMemoryInput) {
      return enqueueForBot(input.botId, async () => {
        const botId = assertSafeBotId(input.botId);
        const targetRecordId = input.targetRecordId.trim();
        if (!targetRecordId) {
          throw new AppError('targetRecordId is required.', {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }

        const opId = input.opId?.trim() || randomUUID();
        const sourceSessionId = input.sourceSessionId?.trim() || undefined;

        await syncFromCursorUnlocked(botId);
        const existingOp = await adapter.getAppliedOp(botId, opId);
        if (existingOp) {
          const existingTarget = existingOp.targetRecordId ?? existingOp.recordId;
          if (
            existingOp.op !== 'invalidate'
            || existingOp.botId !== botId
            || existingTarget !== targetRecordId
            || (existingOp.sourceSessionId ?? undefined) !== sourceSessionId
          ) {
            throw new AppError(
              `Conflicting payload for already-committed memory opId "${opId}".`,
              {
                code: 'BOT_MEMORY_OP_CONFLICT',
                statusCode: 409,
              },
            );
          }
          return { opId: existingOp.opId, targetRecordId: existingTarget, deduplicated: true };
        }

        const record: BotMemoryLedgerRecord = {
          opId,
          recordId: randomUUID(),
          botId,
          op: 'invalidate',
          tier: 'episodic',
          category: 'observation',
          content: '',
          importance: 1,
          tags: [],
          ...(sourceSessionId ? { sourceSessionId } : {}),
          targetRecordId,
          recordedAtMs: input.nowMs ?? Date.now(),
        };

        await appendLedgerRecord(botId, record, {
          baseDir: options.baseDir,
          openAppendFile: options.openAppendFile,
        });
        await syncFromCursorUnlocked(botId);

        const committed = await adapter.getAppliedOp(botId, opId);
        if (!committed) {
          throw new AppError(
            `Memory invalidate opId "${opId}" could not be verified in the index after append.`,
            {
              code: 'BOT_MEMORY_COMMIT_UNVERIFIED',
              statusCode: 500,
            },
          );
        }
        return { opId, targetRecordId, deduplicated: false };
      });
    },

    recall(input: RecallBotMemoryInput) {
      return enqueueForBot(input.botId, async () => {
        const botId = assertSafeBotId(input.botId);
        await syncFromCursorUnlocked(botId);
        return adapter.recall({
          botId,
          query: input.query,
          tiers: input.tiers,
          categories: input.categories,
          limit: input.limit,
          nowMs: input.nowMs ?? Date.now(),
        });
      });
    },

    listRecords(botId, listOptions) {
      return enqueueForBot(botId, async () => {
        const safeId = assertSafeBotId(botId);
        await syncFromCursorUnlocked(safeId);
        return adapter.listRecords(safeId, listOptions);
      });
    },

    syncFromCursor(botId: string) {
      return enqueueForBot(botId, () => syncFromCursorUnlocked(assertSafeBotId(botId)));
    },

    rebuildFromLedger(botId: string) {
      return enqueueForBot(botId, () => rebuildFromLedgerUnlocked(assertSafeBotId(botId)));
    },

    purgeBotMemory(botId: string) {
      return enqueueForBot(botId, async () => {
        const safeId = assertSafeBotId(botId);
        adapter.close?.(safeId);
        await removeBotStorageDir(safeId, { baseDir: options.baseDir });
      });
    },

    close(botId?: string): void {
      adapter.close?.(botId);
    },
  };
}

/**
 * Default singleton Bot memory manager backed by `~/.cloudcli/bots`.
 * Consumed by `bots.service.ts` and `server/modules/bots/index.ts`.
 */
export const botMemoryManager: BotMemoryManager = createBotMemoryManager();

setBeforeInMemorySandboxCleanupHook(() => {
  botMemoryManager.close();
});
