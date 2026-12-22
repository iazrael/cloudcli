import { randomUUID } from 'node:crypto';

import { botsDb } from '@/modules/database/index.js';
import type {
  BotMemoryAdapter,
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryLedgerRecord,
  BotMemoryRecallHit,
  BotMemoryTier,
} from '@/shared/types.js';
import { AppError, normalizeMemoryFactBody } from '@/shared/utils.js';

import {
  appendLedgerRecord,
  getLedgerSize,
  readCommittedLedgerFromOffset,
  removeBotStorageDir,
} from './bot-ledger.store.js';
import type { LedgerAppendFileHandle } from './bot-ledger.store.js';
import { assertSafeBotId, setBeforeInMemorySandboxCleanupHook } from './bot-storage-paths.js';
import { botWorkspaceStore } from './bot-workspace.store.js';
import type {
  BotExternalMemoryProvider,
  BotWorkspaceMarkdownIndex,
} from './markdown-hybrid-index.service.js';
import {
  createEnvEmbeddingProvider,
  createEnvExternalMemoryProvider,
  createWorkspaceMarkdownIndex,
} from './markdown-hybrid-index.service.js';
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
  /** Used by the consolidator to recover the committed prefix even if its checkpoint was lost. */
  readCommittedBatch(botId: string, sessionId: string, baseOpKey: string): Promise<{
    episode: BotMemoryLedgerRecord;
    facts: BotMemoryLedgerRecord[];
  } | null>;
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
    workspaceChunkCount?: number;
  }>;
  /**
   * Idempotently exports active `semantic` records from `ledger.jsonl` into `<workspace>/MEMORY.md`
   * with `<!-- mem:<recordId> -->` anchors so workspace backups contain all long-term memories.
   */
  exportSemanticMemoriesToWorkspace(botId: string): Promise<number>;
  registerExternalProvider(provider: BotExternalMemoryProvider): void;
  unregisterExternalProvider(providerId: string): boolean;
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

function resolveWorkspaceTargetSafely(
  metaResolver: (botId: string) => { projectPath: string; name: string } | null,
  botId: string,
): { projectPath: string; name: string } | null {
  try {
    const resolved = metaResolver(botId);
    const projectPath = resolved?.projectPath?.trim() || '';
    if (!projectPath) {
      return null;
    }
    return {
      projectPath,
      name: resolved?.name?.trim() || 'Bot',
    };
  } catch (error) {
    console.warn('[BotMemoryManager] Failed to resolve Bot workspace target:', {
      botId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function normalizeHitFingerprint(content: string): string {
  return content
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function mergeRecallHits(
  groups: BotMemoryRecallHit[][],
  limit: number,
): BotMemoryRecallHit[] {
  const byFingerprint = new Map<string, BotMemoryRecallHit>();
  for (const hits of groups) {
    for (const hit of hits) {
      const normalized = normalizeHitFingerprint(hit.content);
      if (!normalized) {
        continue;
      }
      const key = normalized.slice(0, 240);
      const existing = byFingerprint.get(key);
      if (!existing || hit.score > existing.score) {
        byFingerprint.set(key, hit);
      }
    }
  }
  return Array.from(byFingerprint.values())
    .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
    .slice(0, limit);
}

/**
 * Creates the Bot memory manager coordinating `ledger.jsonl`, a pluggable `BotMemoryAdapter`,
 * the workspace Markdown hybrid index (`.bot/index.db`), and optional external memory providers.
 *
 * Every mutation, cursor catch-up, recall, and full rebuild for the same `botId` is
 * serialized on a per-Bot async queue so concurrent rebuilds and appends never race.
 * Consumed by `bots.service.ts`, `/mcp/bots`, `/api/bots` routes, and unit tests.
 */
export function createBotMemoryManager(options: {
  baseDir?: string;
  adapter?: BotMemoryAdapter;
  workspaceIndex?: BotWorkspaceMarkdownIndex | null;
  resolveProjectPath?: (botId: string) => string | null;
  resolveBotMeta?: (botId: string) => { projectPath: string; name: string } | null;
  externalProviders?: BotExternalMemoryProvider[];
  openAppendFile?: (filePath: string) => Promise<LedgerAppendFileHandle>;
} = {}): BotMemoryManager {
  const adapter = options.adapter ?? createSqliteFtsMemoryAdapter({ baseDir: options.baseDir });
  const workspaceIndex = options.workspaceIndex === undefined
    ? createWorkspaceMarkdownIndex({ embeddingProvider: createEnvEmbeddingProvider() })
    : options.workspaceIndex;
  const botMetaResolver = options.resolveBotMeta
    ?? ((botId: string) => {
      if (options.resolveProjectPath) {
        const customPath = options.resolveProjectPath(botId)?.trim() || '';
        if (!customPath) {
          return null;
        }
        return { projectPath: customPath, name: 'Bot' };
      }
      const row = botsDb.getById(botId);
      if (!row?.project_path) {
        return null;
      }
      return { projectPath: row.project_path, name: row.name };
    });
  const externalProviders = new Map<string, BotExternalMemoryProvider>();
  for (const provider of options.externalProviders ?? []) {
    externalProviders.set(provider.id, provider);
  }
  if (options.externalProviders === undefined) {
    const envExternal = createEnvExternalMemoryProvider();
    if (envExternal) {
      externalProviders.set(envExternal.id, envExternal);
    }
  }
  const queues = new Map<string, Promise<void>>();
  const exportedLegacyBots = new Set<string>();
  const mirroredExternalOpsByBot = new Map<string, Set<string>>();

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

  const listAllRecordsUnlocked = async (
    botId: string,
    filter: {
      includeInvalidated: boolean;
      tiers?: BotMemoryTier[];
    },
  ): Promise<BotMemoryInspectRecord[]> => {
    const pageSize = 200;
    const all: BotMemoryInspectRecord[] = [];
    let offset = 0;
    while (true) {
      const page = await adapter.listRecords(botId, {
        includeInvalidated: filter.includeInvalidated,
        tiers: filter.tiers,
        limit: pageSize,
        offset,
      });
      all.push(...page.records);
      if (page.records.length === 0 || all.length >= page.total) {
        break;
      }
      offset += page.records.length;
    }
    return all;
  };

  const syncSemanticRecordsToMarkdownUnlocked = async (
    botId: string,
    workspaceTarget: { projectPath: string; name: string },
  ): Promise<{ activeCount: number; written: number }> => {
    const activeSemantic = await listAllRecordsUnlocked(botId, {
      tiers: ['semantic'],
      includeInvalidated: false,
    });
    if (activeSemantic.length === 0) {
      return { activeCount: 0, written: 0 };
    }
    const written = botWorkspaceStore.appendMemoryFacts(
      workspaceTarget.projectPath,
      workspaceTarget.name,
      activeSemantic.map((rec) => ({
        content: rec.content,
        category: rec.category,
        recordId: rec.recordId,
        supersedesRecordId: rec.supersedesRecordId,
      })),
    );
    return { activeCount: activeSemantic.length, written };
  };

  const rebuildFromLedgerUnlocked = async (
    botId: string,
  ): Promise<{ indexedCount: number; appliedOffset: number; workspaceChunkCount?: number }> => {
    const batch = await readCommittedLedgerFromOffset(botId, 0, {
      baseDir: options.baseDir,
      truncateCorruptTail: true,
    });
    const { indexedCount } = await adapter.rebuildFromLedger(
      botId,
      iterateRecords(batch.records),
      batch.nextByteOffset,
    );
    let workspaceChunkCount: number | undefined;
    const workspaceTarget = resolveWorkspaceTargetSafely(botMetaResolver, botId);
    if (workspaceTarget) {
      try {
        await syncSemanticRecordsToMarkdownUnlocked(botId, workspaceTarget);
        if (workspaceIndex) {
          const rebuiltWorkspace = await workspaceIndex.rebuildWorkspace(workspaceTarget.projectPath);
          workspaceChunkCount = rebuiltWorkspace.totalChunks;
        }
        exportedLegacyBots.add(botId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[BotMemoryManager] Failed to rebuild workspace Markdown/index:', {
          botId,
          projectPath: workspaceTarget.projectPath,
          error: message,
        });
        throw new AppError(`Failed to rebuild Bot workspace memory index: ${message}`, {
          code: 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
          statusCode: 500,
        });
      }
    }
    return {
      indexedCount,
      appliedOffset: batch.nextByteOffset,
      ...(workspaceChunkCount !== undefined ? { workspaceChunkCount } : {}),
    };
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

  const exportSemanticMemoriesUnlocked = async (
    botId: string,
    exportOptions: { force?: boolean; throwOnError?: boolean } = {},
  ): Promise<number> => {
    if (!exportOptions.force && exportedLegacyBots.has(botId)) {
      return 0;
    }
    const workspaceTarget = resolveWorkspaceTargetSafely(botMetaResolver, botId);
    if (!workspaceTarget) {
      return 0;
    }
    try {
      const { activeCount, written } = await syncSemanticRecordsToMarkdownUnlocked(botId, workspaceTarget);
      // Always sync `.bot/index.db` when active semantic records exist (even if `written === 0`),
      // so retrying after a prior Markdown-succeeded / index-failed run repairs the index.
      if (activeCount > 0 && workspaceIndex) {
        await workspaceIndex.syncWorkspace(workspaceTarget.projectPath);
      }
      // Only mark legacy export complete AFTER every page has been persisted & indexed cleanly.
      exportedLegacyBots.add(botId);
      return written;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotMemoryManager] Legacy semantic ledger export to MEMORY.md failed:', {
        botId,
        projectPath: workspaceTarget.projectPath,
        error: message,
      });
      if (exportOptions.throwOnError) {
        throw new AppError(`Failed to sync Bot memories to MEMORY.md: ${message}`, {
          code: 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
          statusCode: 500,
        });
      }
      return 0;
    }
  };

  const removeRecordAndRebindInWorkspace = (
    allRecords: BotMemoryInspectRecord[],
    workspaceTarget: { projectPath: string; name: string },
    removedRecordId: string,
  ): void => {
    const targetInspect = allRecords.find((rec) => rec.recordId === removedRecordId);
    const normalizedTarget = targetInspect?.content
      ? normalizeMemoryFactBody(targetInspect.content)
      : '';
    const survivor = normalizedTarget
      ? allRecords.find((rec) => (
        !rec.invalidated
        && rec.tier === 'semantic'
        && rec.recordId !== removedRecordId
        && normalizeMemoryFactBody(rec.content) === normalizedTarget
      ))
      : undefined;
    botWorkspaceStore.removeMemoryFact(workspaceTarget.projectPath, {
      recordId: removedRecordId,
      fallbackContent: targetInspect?.content,
      replacement: survivor ? { recordId: survivor.recordId, content: survivor.content } : undefined,
    });
  };

  const syncRetainedSemanticToWorkspaceUnlocked = async (
    botId: string,
    committed: BotMemoryLedgerRecord,
  ): Promise<void> => {
    if (committed.tier !== 'semantic') {
      return;
    }
    const workspaceTarget = resolveWorkspaceTargetSafely(botMetaResolver, botId);
    if (!workspaceTarget) {
      return;
    }
    try {
      await exportSemanticMemoriesUnlocked(botId, { throwOnError: true });
      const allRecords = await listAllRecordsUnlocked(botId, { includeInvalidated: true });
      const currentInspect = allRecords.find((rec) => rec.recordId === committed.recordId);
      if (currentInspect?.invalidated) {
        return;
      }
      if (committed.supersedesRecordId) {
        removeRecordAndRebindInWorkspace(allRecords, workspaceTarget, committed.supersedesRecordId);
      }
      botWorkspaceStore.appendMemoryFacts(workspaceTarget.projectPath, workspaceTarget.name, [{
        content: committed.content,
        category: committed.category,
        recordId: committed.recordId,
        supersedesRecordId: committed.supersedesRecordId,
      }]);
      if (workspaceIndex) {
        await workspaceIndex.syncWorkspace(workspaceTarget.projectPath);
      }
    } catch (error) {
      if (error instanceof AppError && error.code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED') {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotMemoryManager] Failed to mirror semantic memory retain to MEMORY.md:', {
        botId,
        recordId: committed.recordId,
        error: message,
      });
      throw new AppError(`Failed to sync retained memory to MEMORY.md: ${message}`, {
        code: 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
        statusCode: 500,
      });
    }
  };

  const syncInvalidatedToWorkspaceUnlocked = async (
    botId: string,
    targetRecordId: string,
  ): Promise<void> => {
    const workspaceTarget = resolveWorkspaceTargetSafely(botMetaResolver, botId);
    if (!workspaceTarget) {
      return;
    }
    try {
      const allRecords = await listAllRecordsUnlocked(botId, { includeInvalidated: true });
      removeRecordAndRebindInWorkspace(allRecords, workspaceTarget, targetRecordId);
      if (workspaceIndex) {
        await workspaceIndex.syncWorkspace(workspaceTarget.projectPath);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotMemoryManager] Failed to prune invalidated memory from MEMORY.md:', {
        botId,
        targetRecordId,
        error: message,
      });
      throw new AppError(`Failed to sync invalidated memory to MEMORY.md: ${message}`, {
        code: 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
        statusCode: 500,
      });
    }
  };

  const mirrorRetainedToExternalProvidersUnlocked = async (
    botId: string,
    committed: BotMemoryLedgerRecord,
  ): Promise<void> => {
    if (externalProviders.size === 0) {
      return;
    }
    let mirroredSet = mirroredExternalOpsByBot.get(botId);
    if (!mirroredSet) {
      mirroredSet = new Set<string>();
      mirroredExternalOpsByBot.set(botId, mirroredSet);
    }
    const projectPath = resolveWorkspaceTargetSafely(botMetaResolver, botId)?.projectPath ?? null;
    for (const provider of externalProviders.values()) {
      if (!provider.retain) {
        continue;
      }
      const mirrorKey = `${provider.id}:${committed.opId}`;
      if (mirroredSet.has(mirrorKey)) {
        continue;
      }
      try {
        await provider.retain({ botId, projectPath, record: committed });
        mirroredSet.add(mirrorKey);
        if (mirroredSet.size > 2000) {
          const oldest = mirroredSet.values().next().value;
          if (oldest !== undefined) {
            mirroredSet.delete(oldest);
          }
        }
      } catch (error) {
        console.warn('[BotMemoryManager] External memory retain mirror failed (local commit preserved):', {
          providerId: provider.id,
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  /**
   * True when the record was invalidated after its commit — directly, or by being superseded
   * (the index records a supersede as an invalidation of the old record). The "already mirrored"
   * set above is process-local, so an opId retry after a restart or `close()` relies on this
   * index lookup to keep dead records from being re-pushed to external providers.
   */
  const isRecordInvalidatedUnlocked = async (botId: string, recordId: string): Promise<boolean> => {
    const allRecords = await listAllRecordsUnlocked(botId, { includeInvalidated: true });
    return allRecords.find((rec) => rec.recordId === recordId)?.invalidated === true;
  };

  return {
    readCommittedBatch(botId, sessionId, baseOpKey) {
      return enqueueForBot(botId, async () => {
        await syncFromCursorUnlocked(botId);
        // Caller-supplied opIds are also accepted by MCP. Never adopt a different
        // session's operation or an invalidation as a consolidation retry.
        const readSlot = async (suffix: string, tier: BotMemoryTier) => {
          const opId = `${baseOpKey}:${suffix}`;
          const record = await adapter.getAppliedOp(botId, opId);
          if (record && (
            record.botId !== botId || record.sourceSessionId !== sessionId
            || record.op !== 'upsert' || record.tier !== tier || record.opId !== opId
          )) {
            throw new AppError(`Conflicting consolidation operation "${opId}".`, {
              code: 'BOT_MEMORY_OP_CONFLICT',
              statusCode: 409,
            });
          }
          return record;
        };
        const episode = await readSlot('episodic-ledger', 'episodic');
        if (!episode) {
          return null;
        }
        // The consolidator writes facts serially and stops at the first failure.
        const facts: BotMemoryLedgerRecord[] = [];
        for (let index = 0; ; index++) {
          const fact = await readSlot(`fact:${index}`, 'semantic');
          if (!fact) {
            return { episode, facts };
          }
          facts.push(fact);
        }
      });
    },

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
          // Re-run idempotent workspace sync & unmirrored external provider sync on retry so
          // a prior local Markdown/index failure heals cleanly end-to-end.
          await syncRetainedSemanticToWorkspaceUnlocked(botId, existingOp);
          if (
            externalProviders.size > 0
            && await isRecordInvalidatedUnlocked(botId, existingOp.recordId)
          ) {
            console.info('[BotMemoryManager] Skipped external retain mirror for a memory invalidated after commit:', {
              botId,
              recordId: existingOp.recordId,
              opId,
            });
            return { record: existingOp, deduplicated: true };
          }
          await mirrorRetainedToExternalProvidersUnlocked(botId, existingOp);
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

        await syncRetainedSemanticToWorkspaceUnlocked(botId, committed);
        await mirrorRetainedToExternalProvidersUnlocked(botId, committed);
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
          // Re-run idempotent workspace sync on retry so a prior MEMORY.md / index.db prune failure heals cleanly.
          await syncInvalidatedToWorkspaceUnlocked(botId, existingTarget);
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

        await syncInvalidatedToWorkspaceUnlocked(botId, targetRecordId);

        return { opId, targetRecordId, deduplicated: false };
      });
    },

    recall(input: RecallBotMemoryInput) {
      return enqueueForBot(input.botId, async () => {
        const botId = assertSafeBotId(input.botId);
        const nowMs = input.nowMs ?? Date.now();
        const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 8)));
        await syncFromCursorUnlocked(botId);
        await exportSemanticMemoriesUnlocked(botId);
        const ledgerHits = await adapter.recall({
          botId,
          query: input.query,
          tiers: input.tiers,
          categories: input.categories,
          limit,
          nowMs,
        });

        const workspaceTarget = resolveWorkspaceTargetSafely(botMetaResolver, botId);
        const projectPath = workspaceTarget?.projectPath ?? null;
        const hitGroups: BotMemoryRecallHit[][] = [ledgerHits];

        if (workspaceIndex && projectPath) {
          try {
            const workspaceHits = await workspaceIndex.recallWorkspace({
              projectPath,
              query: input.query,
              tiers: input.tiers,
              categories: input.categories,
              limit,
              nowMs,
            });
            if (workspaceHits.length > 0) {
              hitGroups.push(workspaceHits);
            }
          } catch (error) {
            console.warn('[BotMemoryManager] Workspace Markdown hybrid recall failed; falling back to ledger FTS5:', {
              botId,
              projectPath,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (externalProviders.size > 0) {
          for (const provider of externalProviders.values()) {
            try {
              const extHits = await provider.recall({
                botId,
                projectPath,
                query: input.query,
                tiers: input.tiers,
                categories: input.categories,
                limit,
                nowMs,
              });
              if (extHits.length > 0) {
                hitGroups.push(extHits);
              }
            } catch (error) {
              console.warn('[BotMemoryManager] External memory provider recall failed (fail-open):', {
                providerId: provider.id,
                botId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }

        return hitGroups.length === 1
          ? ledgerHits
          : mergeRecallHits(hitGroups, limit);
      });
    },

    listRecords(botId, listOptions) {
      return enqueueForBot(botId, async () => {
        const safeId = assertSafeBotId(botId);
        await syncFromCursorUnlocked(safeId);
        await exportSemanticMemoriesUnlocked(safeId);
        return adapter.listRecords(safeId, listOptions);
      });
    },

    syncFromCursor(botId: string) {
      return enqueueForBot(botId, () => syncFromCursorUnlocked(assertSafeBotId(botId)));
    },

    rebuildFromLedger(botId: string) {
      return enqueueForBot(botId, () => rebuildFromLedgerUnlocked(assertSafeBotId(botId)));
    },

    exportSemanticMemoriesToWorkspace(botId: string) {
      return enqueueForBot(botId, async () => {
        const safeId = assertSafeBotId(botId);
        await syncFromCursorUnlocked(safeId);
        return exportSemanticMemoriesUnlocked(safeId, { force: true, throwOnError: true });
      });
    },

    registerExternalProvider(provider: BotExternalMemoryProvider): void {
      externalProviders.set(provider.id, provider);
    },

    unregisterExternalProvider(providerId: string): boolean {
      const existing = externalProviders.get(providerId);
      if (!existing) {
        return false;
      }
      externalProviders.delete(providerId);
      try {
        existing.close?.();
      } catch (error) {
        console.warn('[BotMemoryManager] Error closing external memory provider:', {
          providerId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    },

    purgeBotMemory(botId: string) {
      return enqueueForBot(botId, async () => {
        const safeId = assertSafeBotId(botId);
        exportedLegacyBots.delete(safeId);
        mirroredExternalOpsByBot.delete(safeId);
        const projectPath = resolveWorkspaceTargetSafely(botMetaResolver, safeId)?.projectPath ?? null;
        if (workspaceIndex && projectPath) {
          workspaceIndex.close(projectPath);
        }
        adapter.close?.(safeId);
        await removeBotStorageDir(safeId, { baseDir: options.baseDir });
      });
    },

    close(botId?: string): void {
      if (botId) {
        exportedLegacyBots.delete(botId);
        mirroredExternalOpsByBot.delete(botId);
        const projectPath = resolveWorkspaceTargetSafely(botMetaResolver, botId)?.projectPath ?? null;
        if (workspaceIndex && projectPath) {
          workspaceIndex.close(projectPath);
        }
        for (const provider of externalProviders.values()) {
          provider.close?.(botId);
        }
      } else {
        exportedLegacyBots.clear();
        mirroredExternalOpsByBot.clear();
        workspaceIndex?.close();
        for (const provider of externalProviders.values()) {
          provider.close?.();
        }
      }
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
