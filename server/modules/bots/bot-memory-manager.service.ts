import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { botsDb, hasConnection } from '@/modules/database/index.js';
import type {
  BotExternalDocumentReadResult,
  BotExternalMemoryProvider,
  BotExternalMemoryStatusView,
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryLedgerRecord,
  BotMemoryNegativeExample,
  BotMemoryRecallHit,
  BotMemorySourceType,
  BotMemoryTier,
  BotMemoryTrustLevel,
  BotStatus,
  BotWorkspaceMarkdownIndex,
  TestBotExternalMemoryResult,
  UndoBotMemoryOpResult,
} from '@/shared/types.js';
import { AppError, extractFirstMarkdownHeading, isExistingDirectory, isValidKnowledgeNoteSlug, normalizeMemoryFactBody } from '@/shared/utils.js';

import { appendBotActivity } from './bot-activity.store.js';
import {
  resolveBotEmbeddingMinCosine,
  resolveBotEmbeddingProvider,
} from './bot-embedding-settings.service.js';
import {
  appendLedgerRecord,
  getLedgerSize,
  readCommittedLedgerFromOffset,
} from './bot-ledger.store.js';
import type { LedgerAppendFileHandle } from './bot-ledger.store.js';
import {
  isBotMemoryExpired,
  parseValidatedBotMemoryLifecycleInput,
} from './bot-memory-gate.js';
import {
  botWorkspaceStore,
  getBotMemoryFilePath,
} from './bot-workspace.store.js';
import {
  flushMemoryUsageStats,
  readMemoryUsageStats,
  recordMemoryRecallHits,
} from './bot-memory-stats.store.js';
import { recordBotMetric } from './bot-telemetry.service.js';
import {
  createWorkspaceMarkdownIndex,
  getBotKnowledgeDirPath,
} from './markdown-hybrid-index.service.js';
import {
  createEnvQmdExternalMemoryProvider,
  readEnvQmdExternalMemoryConfig,
} from './qmd-external-memory.provider.js';

function resolveUndoTelemetryKey(sourceType: BotMemorySourceType | undefined) {
  if (sourceType === 'auto_consolidator') return 'memory.undo.auto_consolidator' as const;
  if (sourceType === 'dream') return 'memory.undo.dream' as const;
  if (sourceType === 'mcp_agent') return 'memory.undo.mcp_agent' as const;
  return 'memory.undo.other' as const;
}

// Neutral default external recall sub-budget (< 1200ms interactive auto-recall cap).
const DEFAULT_EXTERNAL_RECALL_TIMEOUT_MS = 600;

const MAX_MEMORY_CONTENT_CHARS = 4096;
const MAX_MEMORY_TAGS = 16;
const MAX_TAG_CHARS = 64;
const MAX_META_NOTE_CHARS = 512;
const DAY_MS = 24 * 60 * 60 * 1000;
const MEMORY_COMPACT_HIGH_WATERMARK_ITEMS = 28;
const MEMORY_COMPACT_HIGH_WATERMARK_CHARS = 3_200;
const MEMORY_COMPACT_LOW_WATERMARK_ITEMS = 20;
const MEMORY_COMPACT_LOW_WATERMARK_CHARS = 2_200;
const MEMORY_COMPACT_MAX_PROTECTED_IMP5 = 12;
const MEMORY_COMPACT_HARD_OVERFLOW_ITEMS = 40;

const VALID_TIERS = new Set<BotMemoryTier>(['episodic', 'semantic']);
const VALID_CATEGORIES = new Set<BotMemoryCategory>([
  'observation',
  'experience',
  'decision',
  'preference',
]);

function assertNonEmptyBotId(botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed) {
    throw new AppError('botId is required.', {
      code: 'INVALID_BOT_ID',
      statusCode: 400,
    });
  }
  return trimmed;
}

/**
 * Replays committed ledger events in memory to derive the active (non-invalidated)
 * `semantic` records so `MEMORY.md` can be brought into sync prior to an atomic
 * `.bot/index.db` rebuild.
 */
function foldActiveSemanticRecords(
  records: readonly BotMemoryLedgerRecord[],
): BotMemoryLedgerRecord[] {
  const seenOpIds = new Set<string>();
  const invalidatedIds = new Set<string>();
  const byRecordId = new Map<string, BotMemoryLedgerRecord>();

  for (const record of records) {
    if (seenOpIds.has(record.opId)) {
      continue;
    }
    seenOpIds.add(record.opId);
    if (record.op === 'invalidate') {
      invalidatedIds.add(record.targetRecordId ?? record.recordId);
      continue;
    }
    if (record.supersedesRecordId) {
      invalidatedIds.add(record.supersedesRecordId);
    }
    byRecordId.set(record.recordId, record);
  }

  return Array.from(byRecordId.values()).filter(
    (record) => record.tier === 'semantic' && !invalidatedIds.has(record.recordId),
  );
}

function foldAllSemanticInspectRecords(
  records: readonly BotMemoryLedgerRecord[],
): BotMemoryInspectRecord[] {
  const seenOpIds = new Set<string>();
  const invalidatedAtById = new Map<string, number>();
  const byRecordId = new Map<string, BotMemoryLedgerRecord>();

  for (const record of records) {
    if (seenOpIds.has(record.opId)) {
      continue;
    }
    seenOpIds.add(record.opId);
    if (record.op === 'invalidate') {
      const targetId = record.targetRecordId ?? record.recordId;
      if (!invalidatedAtById.has(targetId)) {
        invalidatedAtById.set(targetId, record.recordedAtMs);
      }
      continue;
    }
    if (record.supersedesRecordId && !invalidatedAtById.has(record.supersedesRecordId)) {
      invalidatedAtById.set(record.supersedesRecordId, record.recordedAtMs);
    }
    byRecordId.set(record.recordId, record);
  }

  return Array.from(byRecordId.values())
    .filter((record) => record.tier === 'semantic')
    .map((record) => {
      const invalidatedAtMs = invalidatedAtById.get(record.recordId);
      return {
        recordId: record.recordId,
        botId: record.botId,
        tier: record.tier,
        category: record.category,
        content: record.content,
        importance: record.importance,
        tags: [...record.tags],
        ...(record.sourceSessionId ? { sourceSessionId: record.sourceSessionId } : {}),
        ...(record.whenCondition ? { whenCondition: record.whenCondition } : {}),
        ...(record.evidenceNote ? { evidenceNote: record.evidenceNote } : {}),
        ...(record.slotKey ? { slotKey: record.slotKey } : {}),
        ...(record.validUntilMs !== undefined ? { validUntilMs: record.validUntilMs } : {}),
        ...(record.opId ? { lastOpId: record.opId } : {}),
        ...(record.sourceType ? { sourceType: record.sourceType } : {}),
        ...(record.principal ? { principal: record.principal } : {}),
        ...(record.trustLevel ? { trustLevel: record.trustLevel } : {}),
        ...(record.supersedesRecordId ? { supersedesRecordId: record.supersedesRecordId } : {}),
        invalidated: invalidatedAtMs !== undefined,
        ...(invalidatedAtMs !== undefined ? { invalidatedAtMs } : {}),
        recordedAtMs: record.recordedAtMs,
      };
    });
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
  /** Dream cancellation applies until the ledger append starts. */
  signal?: AbortSignal;
  botId: string;
  tier?: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance?: number;
  tags?: string[];
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  /** Optional normalized single-value slot key (e.g. `pref:language`) for deterministic superseding. */
  slotKey?: string;
  /** Optional epoch ms or ISO-8601 date/datetime string after which this memory expires automatically. */
  validUntilMs?: number | string;
  sourceType?: BotMemorySourceType;
  principal?: string;
  trustLevel?: BotMemoryTrustLevel;
  supersedesRecordId?: string;
  opId?: string;
  recordId?: string;
  nowMs?: number;
  /** Enforces strict long-term memory deduplication against active semantic memories and persona text. */
  rejectNearDuplicates?: boolean;
  /** Optional record IDs excluded from near-duplicate checks during multi-record merges (in addition to `supersedesRecordId`). */
  ignoreDuplicateRecordIds?: string[];
  /** Optional current Bot persona (`AGENTS.md` / `soulPrompt`) used when `rejectNearDuplicates` is enabled. */
  personaText?: string;
};

/**
 * Input for `BotMemoryManager.invalidate`.
 */
export type InvalidateBotMemoryInput = {
  /** Dream cancellation applies until the ledger append starts. */
  signal?: AbortSignal;
  botId: string;
  targetRecordId: string;
  sourceSessionId?: string;
  sourceType?: BotMemorySourceType;
  principal?: string;
  trustLevel?: BotMemoryTrustLevel;
  evidenceNote?: string;
  opId?: string;
  nowMs?: number;
};

/** Input for `BotMemoryManager.undoOp` (append-only compensating event by `opId`). */
export type UndoBotMemoryOpInput = {
  botId: string;
  targetOpId: string;
  undoOpId?: string;
  principal?: string;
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
  signal?: AbortSignal;
  /** Restricts recall strictly to `.bot/ledger.jsonl` indexed records (skipping `md_chunks` and external HTTP providers). */
  ledgerOnly?: boolean;
  /** Whether returned ledger hits should increment `.bot/memory-stats.json` recall counters (defaults to `true`). */
  trackUsage?: boolean;
};

/**
 * Input for `BotMemoryManager.readExternalDocument`.
 */
type ReadBotExternalDocumentInput = {
  botId: string;
  uri: string;
  fromLine?: number;
  maxLines?: number;
  maxChars?: number;
  signal?: AbortSignal;
};

type BotMemoryReconcileResult = {
  changed: boolean;
  retainedCount: number;
  supersededCount: number;
  invalidatedCount: number;
  anchorsRewritten: boolean;
};

/**
 * Public service contract for per-Bot append-only ledger persistence, cursor-driven
 * FTS5 synchronization, idempotent retries, bidirectional `MEMORY.md` reconciliation,
 * and atomic full rebuilds.
 * Consumed by `bots.service.ts`, `/mcp/bots`, `/api/bots` routes, and unit tests.
 */
export type BotMemoryManager = {
  /** Used by the consolidator to recover the committed prefix even if its checkpoint was lost. */
  readCommittedBatch(botId: string, sessionId: string, baseOpKey: string): Promise<{
    episode: BotMemoryLedgerRecord | null;
    facts: BotMemoryLedgerRecord[];
    invalidations: BotMemoryLedgerRecord[];
  } | null>;
  /**
   * Reconciles direct user/CLI edits in `<workspace>/MEMORY.md` (untagged new lines, edited
   * anchored lines, and deleted lines) back into `.bot/ledger.jsonl` and `.bot/index.db`,
   * backfilling `<!-- mem:<recordId> -->` anchors in-place while suppressing self-write echoes.
   */
  reconcileWorkspaceMemoryFile(
    botId: string,
    options?: { consumeNotification?: boolean },
  ): Promise<BotMemoryReconcileResult>;
  retain(input: RetainBotMemoryInput): Promise<{
    record: BotMemoryLedgerRecord;
    deduplicated: boolean;
  }>;
  invalidate(input: InvalidateBotMemoryInput): Promise<{
    opId: string;
    targetRecordId: string;
    deduplicated: boolean;
  }>;
  /** Appends an idempotent compensating ledger event reversing a committed `opId`. */
  undoOp(input: UndoBotMemoryOpInput): Promise<UndoBotMemoryOpResult>;
  recall(input: RecallBotMemoryInput): Promise<BotMemoryRecallHit[]>;
  readExternalDocument(input: ReadBotExternalDocumentInput): Promise<BotExternalDocumentReadResult | null>;
  listRecords(
    botId: string,
    options?: {
      query?: string;
      includeInvalidated?: boolean;
      includeExpired?: boolean;
      tiers?: BotMemoryTier[];
      categories?: BotMemoryCategory[];
      limit?: number;
      offset?: number;
    },
  ): Promise<{ records: BotMemoryInspectRecord[]; total: number }>;
  /** Returns record IDs among `candidateIds` whose `validUntilMs` has elapsed at `nowMs`. */
  getExpiredRecordIds?(
    botId: string,
    candidateIds: readonly string[],
    nowMs?: number,
  ): Promise<Set<string>>;
  /** Lists recent memories manually invalidated or undone by the user for negative-example feedback. */
  listRecentUserNegativeExamples(botId: string, limit?: number): Promise<BotMemoryNegativeExample[]>;
  syncFromCursor(botId: string): Promise<{
    appliedCount: number;
    skippedDuplicateCount: number;
    appliedOffset: number;
    rebuilt: boolean;
  }>;
  /** Explicitly refreshes the workspace Markdown hybrid index (`.bot/knowledge/`, `MEMORY.md`, `episodes/`). */
  syncWorkspaceIndex(botId: string): Promise<void>;
  rebuildFromLedger(botId: string): Promise<{
    indexedCount: number;
    appliedOffset: number;
    workspaceChunkCount?: number;
  }>;
  /**
   * Acquires exclusive serialized access to `projectPath`'s workspace memory queue while
   * fencing out queued and newly arriving mutations/rebuilds (used by `botsService.deleteBot`
   * so in-flight writes can never recreate `.bot/ledger.jsonl` after deletion).
   */
  runWorkspaceExclusive<T>(projectPath: string, task: () => Promise<T> | T): Promise<T>;
  registerExternalProvider(provider: BotExternalMemoryProvider): void;
  unregisterExternalProvider(providerId: string): boolean;
  close(botId?: string, projectPath?: string): void;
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
    slotKey?: string;
    validUntilMs?: number;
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
    && (existing.slotKey ?? undefined) === candidate.slotKey
    && (existing.validUntilMs ?? undefined) === candidate.validUntilMs
    && (existing.supersedesRecordId ?? undefined) === candidate.supersedesRecordId
  );
}

type ResolvedWorkspaceTarget = {
  botId: string;
  projectPath: string;
  name: string;
  status: BotStatus;
};

function resolveWorkspaceTargetSafely(
  metaResolver: (botId: string) => { projectPath: string; name: string; status?: BotStatus } | null,
  botId: string,
): ResolvedWorkspaceTarget | null {
  try {
    const resolved = metaResolver(botId);
    const projectPath = resolved?.projectPath?.trim() || '';
    if (!projectPath) {
      return null;
    }
    return {
      botId,
      projectPath,
      name: resolved?.name?.trim() || 'Bot',
      status: resolved?.status ?? 'active',
    };
  } catch (error) {
    console.warn('[BotMemoryManager] Failed to resolve Bot workspace target:', {
      botId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function normalizeCompactDedupeText(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[-*]\s+/gm, '')
    .toLowerCase()
    .replace(/[\s\p{P}`~]/gu, '');
}

function computeBigramDiceSimilarity(leftCompact: string, rightCompact: string): number {
  if (leftCompact.length < 2 || rightCompact.length < 2) {
    return leftCompact === rightCompact ? 1 : 0;
  }
  const leftBigrams = new Map<string, number>();
  for (let i = 0; i + 1 < leftCompact.length; i++) {
    const bg = leftCompact.slice(i, i + 2);
    leftBigrams.set(bg, (leftBigrams.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i + 1 < rightCompact.length; i++) {
    const bg = rightCompact.slice(i, i + 2);
    const count = leftBigrams.get(bg) ?? 0;
    if (count > 0) {
      overlap += 1;
      leftBigrams.set(bg, count - 1);
    }
  }
  return (2 * overlap) / ((leftCompact.length - 1) + (rightCompact.length - 1));
}

/**
 * Strips leading diary-style timestamps (e.g. `"2026-12-24 决定："`, `"实测 (2026-12-24)："`,
 * `"[2026-12-24] ..."`, `"用户 2026-12-24 指定..."`, `"2026-12-24 用户..."`)
 * while leaving meaningful dates inside statements (like `"2020-05-12 是孩子的生日"`) intact.
 * Consumed by `bot-memory-manager.service.ts`, `bots-mcp.routes.ts`, and `bot-agent-extractor.service.ts`.
 */
export function stripLeadingMemoryDiaryDate(raw: string): string {
  let cleaned = raw.trim();
  // 1. "用户(于/在)? 2026-12-24 (定了|决定|指定|确认|要求|提出|设置|说明|表示|提到|反馈)..." -> "用户<动作>..."
  cleaned = cleaned.replace(
    /^(用户)\s*(?:[于在]\s*)?[（([\]]?\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?[)）\]]?\s*(?=(?:定了|决定|指定|确认|要求|提出|设置|说明|表示|提到|反馈))/u,
    '$1',
  );
  // 2. "[2026-12-24] ..." / "(2026-12-24) ..." / "实测 (2026-12-24)：..." / "2026-12-24 决定：..."
  cleaned = cleaned.replace(
    /^(?:实测\s*)?(?:[（([]\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?[)）\]]\s*(?:(?:遇到过|决定|定了|确认|记录)\s*)?[:：\-—]?\s*|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s*(?:(?:遇到过|决定|定了|确认|记录)\s*[:：]|[:：])\s*)/u,
    '',
  );
  // 3. "2026-12-24 用户..." -> "用户..."
  cleaned = cleaned.replace(
    /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s+(?=用户)/u,
    '',
  );
  return cleaned.trim();
}

/**
 * Checks whether a candidate long-term semantic fact duplicates `AGENTS.md` persona/rules
 * or an existing active semantic record (when `supersedesRecordId` is not supplied).
 * Consumed by `bot-memory-manager.service.ts` and `bot-auto-consolidator.service.ts`.
 */
export function findSemanticMemoryDuplicateReason(
  candidateContent: string,
  context: {
    personaText?: string | null;
    activeRecords: ReadonlyArray<{ recordId: string; content: string }>;
  },
):
  | { kind: 'persona' }
  | { kind: 'fact'; existing: { recordId: string; content: string } }
  | null {
  const candidateCompact = normalizeCompactDedupeText(stripLeadingMemoryDiaryDate(candidateContent));
  if (!candidateCompact) {
    return null;
  }
  const personaCompact = context.personaText ? normalizeCompactDedupeText(context.personaText) : '';
  if (candidateCompact.length >= 12 && personaCompact && personaCompact.includes(candidateCompact)) {
    return { kind: 'persona' };
  }
  if (candidateCompact.length >= 6) {
    const duplicate = context.activeRecords.find((rec) => {
      const recCompact = normalizeCompactDedupeText(stripLeadingMemoryDiaryDate(rec.content));
      if (!recCompact) {
        return false;
      }
      if (candidateCompact === recCompact) {
        return true;
      }
      const shorterLen = Math.min(candidateCompact.length, recCompact.length);
      if (shorterLen >= 14 && (candidateCompact.includes(recCompact) || recCompact.includes(candidateCompact))) {
        return true;
      }
      return shorterLen >= 10 && computeBigramDiceSimilarity(candidateCompact, recCompact) >= 0.78;
    });
    if (duplicate) {
      return { kind: 'fact', existing: duplicate };
    }
  }
  return null;
}

function normalizeHitFingerprint(content: string): string {
  return content
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isDerivedMemoryMirrorChunkId(recordId: string): boolean {
  return (
    recordId.startsWith('md:.bot/MEMORY.md#')
    || recordId.startsWith('md:MEMORY.md#')
    || recordId.startsWith('md:.bot/knowledge/memory-archive.md#')
  );
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Memory recall aborted'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Memory recall aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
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
      const candidateIsDerivedMirror = isDerivedMemoryMirrorChunkId(hit.recordId);
      if (candidateIsDerivedMirror) {
        // `MEMORY.md` and `.bot/knowledge/memory-archive.md` chunks concatenate multiple bullets
        // under one section heading. When any structured ledger hit in `byFingerprint` already
        // covers a bullet inside this mirror chunk, boost the clean single-fact ledger hit
        // instead of emitting the redundant multi-bullet chunk dump.
        const chunkLineKeys = hit.content
          .split(/\r?\n/)
          .map((line) => normalizeHitFingerprint(line).slice(0, 240))
          .filter(Boolean);
        let matchedStructured = false;
        for (const lineKey of chunkLineKeys) {
          const existingLineHit = byFingerprint.get(lineKey);
          if (existingLineHit && !existingLineHit.recordId.startsWith('md:')) {
            matchedStructured = true;
            if (hit.score > existingLineHit.score) {
              byFingerprint.set(lineKey, { ...existingLineHit, score: hit.score });
            }
          }
        }
        if (matchedStructured) {
          continue;
        }
      }

      const key = normalized.slice(0, 240);
      const existing = byFingerprint.get(key);
      if (!existing) {
        byFingerprint.set(key, hit);
        continue;
      }
      const existingIsStructured = !existing.recordId.startsWith('md:');
      const existingIsDerivedMirror = isDerivedMemoryMirrorChunkId(existing.recordId);
      if (existingIsStructured && candidateIsDerivedMirror) {
        if (hit.score > existing.score) {
          byFingerprint.set(key, { ...existing, score: hit.score });
        }
        continue;
      }
      if (existingIsDerivedMirror && !hit.recordId.startsWith('md:')) {
        byFingerprint.set(key, { ...hit, score: Math.max(hit.score, existing.score) });
        continue;
      }
      if (hit.score > existing.score) {
        byFingerprint.set(key, hit);
      }
    }
  }
  return Array.from(byFingerprint.values())
    .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
    .slice(0, limit);
}

/**
 * Creates the Bot memory manager coordinating `<workspace>/.bot/ledger.jsonl`, the single
 * derived `<workspace>/.bot/index.db` (ledger FTS5 + Markdown hybrid index), `<workspace>/MEMORY.md`,
 * and optional fail-open external memory providers.
 *
 * Every mutation, cursor catch-up, recall, and full rebuild for the same workspace directory is
 * serialized on a per-workspace async queue so concurrent rebuilds and appends never race.
 * Consumed by `bots.service.ts`, `/mcp/bots`, `/api/bots` routes, and unit tests.
 */
export function createBotMemoryManager(options: {
  workspaceIndex?: BotWorkspaceMarkdownIndex;
  resolveProjectPath?: (botId: string) => string | null;
  resolveBotMeta?: (botId: string) => { projectPath: string; name: string; status?: BotStatus } | null;
  externalProviders?: BotExternalMemoryProvider[];
  externalRecallTimeoutMs?: number;
  openAppendFile?: (filePath: string) => Promise<LedgerAppendFileHandle>;
} = {}): BotMemoryManager {
  const workspaceIndex = options.workspaceIndex
    ?? createWorkspaceMarkdownIndex({
      embeddingProvider: resolveBotEmbeddingProvider,
      minVectorCosine: resolveBotEmbeddingMinCosine,
    });
  const botMetaResolver = options.resolveBotMeta
    ?? ((botId: string) => {
      if (options.resolveProjectPath) {
        const customPath = options.resolveProjectPath(botId)?.trim() || '';
        if (!customPath) {
          return null;
        }
        return { projectPath: customPath, name: 'Bot', status: 'active' as BotStatus };
      }
      // Skip lookup when no DB connection is open so delayed fire-and-forget
      // memory reconciles after shutdown/test teardown never spin up auth.db.
      if (!hasConnection()) {
        return null;
      }
      const row = botsDb.getById(botId);
      if (!row?.project_path) {
        return null;
      }
      return { projectPath: row.project_path, name: row.name, status: row.status };
    });
  const externalProviders = new Map<string, BotExternalMemoryProvider>();
  for (const provider of options.externalProviders ?? []) {
    externalProviders.set(provider.id, provider);
  }
  if (options.externalProviders === undefined) {
    const qmdProvider = createEnvQmdExternalMemoryProvider();
    if (qmdProvider) {
      externalProviders.set(qmdProvider.id, qmdProvider);
    }
  }
  const explicitExternalRecallTimeoutMs = options.externalRecallTimeoutMs !== undefined
    && Number.isFinite(options.externalRecallTimeoutMs)
    && options.externalRecallTimeoutMs > 0
    ? Math.max(50, Math.round(options.externalRecallTimeoutMs))
    : undefined;
  const defaultExternalRecallTimeoutMs = DEFAULT_EXTERNAL_RECALL_TIMEOUT_MS;
  const lastExternalRecallWarnAtByProvider = new Map<string, number>();
  const queues = new Map<string, Promise<void>>();
  const deletingWorkspaces = new Map<string, number>();
  const indexReadyByWorkspace = new Map<string, Promise<void>>();
  const lastBgReconcileByBotId = new Map<string, number>();
  const bgReconcileGenByBotId = new Map<string, number>();
  let disposed = false;
  const closedBotIds = new Set<string>();
  const lastKnownProjectPathByBotId = new Map<string, string>();
  const mirroredExternalOpsByBot = new Map<string, Set<string>>();
  const pendingExternalSyncNotificationByWorkspace = new Set<string>();

      const resolveTarget = (botId: string): ResolvedWorkspaceTarget | null => {
    const resolved = resolveWorkspaceTargetSafely(botMetaResolver, botId);
    if (resolved) {
      closedBotIds.delete(botId);
      lastKnownProjectPathByBotId.set(botId, resolved.projectPath);
    }
    return resolved;
  };

  const isWorkspaceDeleting = (workspaceKey: string): boolean => (deletingWorkspaces.get(workspaceKey) ?? 0) > 0;

  const assertWorkspaceTargetAvailable = (
    botId: string,
    optionsCheck: { requireActive: boolean; expectedWorkspaceKey?: string },
  ): ResolvedWorkspaceTarget => {
    if (optionsCheck.expectedWorkspaceKey && isWorkspaceDeleting(optionsCheck.expectedWorkspaceKey)) {
      throw new AppError(`Bot workspace for "${botId}" is being deleted.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }
    const target = resolveTarget(botId);
    if (!target) {
      throw new AppError(`Bot workspace could not be resolved for "${botId}".`, {
        code: 'BOT_WORKSPACE_UNAVAILABLE',
        statusCode: 404,
      });
    }
    const targetKey = path.resolve(target.projectPath);
    if (isWorkspaceDeleting(targetKey)) {
      throw new AppError(`Bot workspace "${target.projectPath}" is being deleted.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }
    if (optionsCheck.expectedWorkspaceKey && targetKey !== optionsCheck.expectedWorkspaceKey) {
      throw new AppError(`Bot "${botId}" workspace binding changed before operation executed.`, {
        code: 'BOT_WORKSPACE_UNAVAILABLE',
        statusCode: 409,
      });
    }
    if (optionsCheck.requireActive && target.status !== 'active') {
      throw new AppError(`Bot "${target.name}" is ${target.status} and memory records are read-only.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }
    if (!isExistingDirectory(target.projectPath)) {
      throw new AppError(`Bot workspace directory does not exist: ${target.projectPath}`, {
        code: 'BOT_WORKSPACE_UNAVAILABLE',
        statusCode: 500,
      });
    }
    return target;
  };

  const enqueueForWorkspace = <T>(projectPath: string, task: () => Promise<T>): Promise<T> => {
    const key = path.resolve(projectPath);
    const previous = queues.get(key) ?? Promise.resolve();
    const resultPromise = previous.catch(() => undefined).then(task);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, tail);
    void tail.finally(() => {
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    });
    return resultPromise;
  };

  const withOptionalWorkspaceQueue = async <T>(
    botId: string,
    fallback: T,
    task: (workspaceTarget: ResolvedWorkspaceTarget) => Promise<T>,
  ): Promise<T> => {
    const safeId = assertNonEmptyBotId(botId);
    const workspaceTarget = resolveTarget(safeId);
    if (!workspaceTarget || !isExistingDirectory(workspaceTarget.projectPath)) {
      return fallback;
    }
    const workspaceKey = path.resolve(workspaceTarget.projectPath);
    if (isWorkspaceDeleting(workspaceKey)) {
      return fallback;
    }
    return enqueueForWorkspace(workspaceTarget.projectPath, async () => {
      if (isWorkspaceDeleting(workspaceKey)) {
        return fallback;
      }
      const currentTarget = resolveTarget(safeId);
      if (
        !currentTarget
        || path.resolve(currentTarget.projectPath) !== workspaceKey
        || !isExistingDirectory(currentTarget.projectPath)
      ) {
        return fallback;
      }
      return task(currentTarget);
    });
  };

  const withRequiredWorkspaceQueue = async <T>(
    botId: string,
    requireActive: boolean,
    task: (workspaceTarget: ResolvedWorkspaceTarget) => Promise<T>,
  ): Promise<T> => {
    const safeId = assertNonEmptyBotId(botId);
    const initialTarget = assertWorkspaceTargetAvailable(safeId, { requireActive });
    const workspaceKey = path.resolve(initialTarget.projectPath);
    return enqueueForWorkspace(initialTarget.projectPath, async () => {
      // Re-verify Bot ownership, active status, and workspace deletion fence after acquiring
      // the workspace queue so writes queued before archive/delete can never resurrect `.bot/`.
      const workspaceTarget = assertWorkspaceTargetAvailable(safeId, {
        requireActive,
        expectedWorkspaceKey: workspaceKey,
      });
      return task(workspaceTarget);
    });
  };

  const listAllRecordsUnlocked = async (
    projectPath: string,
    filter: {
      includeInvalidated: boolean;
      tiers?: BotMemoryTier[];
    },
  ): Promise<BotMemoryInspectRecord[]> => {
    const pageSize = 200;
    const all: BotMemoryInspectRecord[] = [];
    let offset = 0;
    while (true) {
      const page = await workspaceIndex.listLedgerRecords(projectPath, {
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

  const stampMemoryFileBaselineUnlocked = async (
    projectPath: string,
    activeSemanticOverride?: ReadonlyArray<{ recordId: string; content: string }>,
    docOverride?: ReturnType<typeof botWorkspaceStore.parseMemoryDocument>,
  ): Promise<void> => {
    const doc = docOverride ?? botWorkspaceStore.parseMemoryDocument(projectPath);
    if (!doc) {
      return;
    }
    const anchoredIds = new Set<string>();
    const presentNormalizedBodies = new Set<string>();
    for (const bullet of doc.bullets) {
      if (bullet.recordId) {
        anchoredIds.add(bullet.recordId);
      }
      if (bullet.normalizedBody) {
        presentNormalizedBodies.add(bullet.normalizedBody);
      }
    }
    const activeRecords = activeSemanticOverride
      ?? await listAllRecordsUnlocked(projectPath, {
        includeInvalidated: false,
        tiers: ['semantic'],
      });
    const mirroredIds = new Set<string>(anchoredIds);
    for (const rec of activeRecords) {
      if (anchoredIds.has(rec.recordId)) {
        mirroredIds.add(rec.recordId);
        continue;
      }
      const norm = normalizeMemoryFactBody(rec.content);
      if (norm && presentNormalizedBodies.has(norm)) {
        mirroredIds.add(rec.recordId);
      }
    }
    await workspaceIndex.setReconciledMemorySha256(projectPath, doc.sha256);
    await workspaceIndex.setReconciledMemoryIds(projectPath, Array.from(mirroredIds));
  };

  const compactWorkspaceMemoryFileUnlocked = (
    workspaceTarget: { botId?: string; projectPath: string; name: string },
    recordsMeta?: ReadonlyArray<{
      recordId: string;
      importance: number;
      category: BotMemoryCategory;
      recordedAtMs: number;
    }>,
    nowMs = Date.now(),
  ): boolean => {
    const { projectPath, name } = workspaceTarget;
    const doc = botWorkspaceStore.parseMemoryDocument(projectPath);
    if (!doc || doc.bullets.length === 0) {
      return false;
    }

    const anchoredBullets = doc.bullets.filter(
      (bullet): bullet is (typeof doc.bullets)[number] & { recordId: string } => Boolean(bullet.recordId),
    );
    const totalItems = anchoredBullets.length;
    const totalChars = anchoredBullets.reduce((sum, bullet) => sum + bullet.body.length, 0);
    if (
      totalItems <= MEMORY_COMPACT_HIGH_WATERMARK_ITEMS
      && totalChars <= MEMORY_COMPACT_HIGH_WATERMARK_CHARS
    ) {
      return false;
    }

    const metaById = new Map(
      (recordsMeta ?? []).map((rec) => [rec.recordId, rec]),
    );

    const imp5Bullets = anchoredBullets
      .filter((bullet) => (metaById.get(bullet.recordId)?.importance ?? 4) >= 5)
      .sort((left, right) => {
        const leftTs = metaById.get(left.recordId)?.recordedAtMs ?? 0;
        const rightTs = metaById.get(right.recordId)?.recordedAtMs ?? 0;
        return rightTs - leftTs || right.lineIndex - left.lineIndex;
      });
    const protectedIds = new Set(
      imp5Bullets.slice(0, MEMORY_COMPACT_MAX_PROTECTED_IMP5).map((bullet) => bullet.recordId),
    );

    const hardOverflow = totalItems > MEMORY_COMPACT_HARD_OVERFLOW_ITEMS;
    const evictionCandidates = anchoredBullets
      .filter((bullet) => !protectedIds.has(bullet.recordId))
      .map((bullet) => {
        const meta = metaById.get(bullet.recordId);
        const importance = meta?.importance ?? 4;
        const category = meta?.category ?? bullet.category;
        const recordedAtMs = meta?.recordedAtMs ?? 0;
        const ageMs = recordedAtMs > 0 ? Math.max(0, nowMs - recordedAtMs) : DAY_MS * 30;
        const isRecent24h = recordedAtMs > 0 && ageMs < DAY_MS;
        const categoryBonus = category === 'preference' ? 35 : category === 'decision' ? 15 : 0;
        const recencyBonus = recordedAtMs > 0
          ? Math.round(30 * Math.exp(-ageMs / (14 * DAY_MS)))
          : 0;
        const keepScore = importance * 100 + categoryBonus + recencyBonus;
        return {
          bullet,
          recordedAtMs,
          isRecent24h,
          keepScore,
        };
      })
      .filter((candidate) => hardOverflow || !candidate.isRecent24h)
      .sort((left, right) => (
        left.keepScore - right.keepScore
        || left.recordedAtMs - right.recordedAtMs
        || left.bullet.lineIndex - right.bullet.lineIndex
      ));

    let remainingItems = totalItems;
    let remainingChars = totalChars;
    const toArchiveIds = new Set<string>();
    for (const candidate of evictionCandidates) {
      if (
        remainingItems <= MEMORY_COMPACT_LOW_WATERMARK_ITEMS
        && remainingChars <= MEMORY_COMPACT_LOW_WATERMARK_CHARS
      ) {
        break;
      }
      toArchiveIds.add(candidate.bullet.recordId);
      remainingItems -= 1;
      remainingChars -= candidate.bullet.body.length;
    }

    if (toArchiveIds.size === 0) {
      return false;
    }

    const archived = botWorkspaceStore.archiveMemoryBulletsToKnowledge(
      projectPath,
      name,
      toArchiveIds,
    );
    if (archived.archivedCount > 0) {
      appendBotActivity(projectPath, {
        botId: workspaceTarget.botId ?? '',
        type: 'archive',
        status: 'completed',
        trigger: 'watermark',
        atMs: nowMs,
        summary: `核心记忆超水位，已将 ${archived.archivedCount} 条旧记忆冷归档至 memory-archive.md`,
        details: {
          archivedCount: archived.archivedCount,
          totalItemsBefore: totalItems,
          totalCharsBefore: totalChars,
        },
      });
    }
    return archived.archivedCount > 0;
  };

  const rebuildFromLedgerUnlocked = async (
    workspaceTarget: { botId?: string; projectPath: string; name: string },
    rebuildOptions: { restoreMemoryFile?: boolean; stampReconciledSha?: boolean } = {},
  ): Promise<{ indexedCount: number; appliedOffset: number; workspaceChunkCount: number }> => {
    const { projectPath, name } = workspaceTarget;
    const shouldRestoreMemoryFile = rebuildOptions.restoreMemoryFile ?? true;
    const batch = await readCommittedLedgerFromOffset(projectPath, 0, {
      truncateCorruptTail: true,
    });
    try {
      const activeSemantic = foldActiveSemanticRecords(batch.records);
      if (shouldRestoreMemoryFile && activeSemantic.length > 0) {
        const archivedIds = botWorkspaceStore.readArchivedMemoryRecordIds(projectPath);
        const hotToRestore = activeSemantic.filter((rec) => !archivedIds.has(rec.recordId));
        if (hotToRestore.length > 0) {
          botWorkspaceStore.appendMemoryFacts(
            projectPath,
            name,
            hotToRestore.map((rec) => ({
              content: rec.content,
              category: rec.category,
              recordId: rec.recordId,
              supersedesRecordId: rec.supersedesRecordId,
            })),
          );
          compactWorkspaceMemoryFileUnlocked(workspaceTarget, activeSemantic);
        }
      }
      const rebuilt = await workspaceIndex.rebuildWorkspace(projectPath, {
        records: batch.records,
        finalByteOffset: batch.nextByteOffset,
      });
      if (rebuildOptions.stampReconciledSha) {
        await stampMemoryFileBaselineUnlocked(projectPath, activeSemantic);
      } else if (!shouldRestoreMemoryFile && activeSemantic.length > 0) {
        await workspaceIndex.setReconciledMemoryIds(
          projectPath,
          activeSemantic.map((rec) => rec.recordId),
        );
        await workspaceIndex.setReconciledMemorySha256(projectPath, 'rebuilt-pending-reconcile');
      }
      return {
        indexedCount: rebuilt.indexedLedgerCount,
        appliedOffset: batch.nextByteOffset,
        workspaceChunkCount: rebuilt.totalChunks,
      };
    } catch (error) {
      if (error instanceof AppError && error.code === 'BOT_LEDGER_CORRUPTED') {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotMemoryManager] Failed to rebuild workspace Markdown/index:', {
        projectPath,
        error: message,
      });
      throw new AppError(`Failed to rebuild Bot workspace memory index: ${message}`, {
        code: 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
        statusCode: 500,
      });
    }
  };

  const syncFromCursorUnlocked = async (
    workspaceTarget: { projectPath: string; name: string },
  ): Promise<{
    appliedCount: number;
    skippedDuplicateCount: number;
    appliedOffset: number;
    rebuilt: boolean;
  }> => {
    const { projectPath } = workspaceTarget;
    const rebuild = async () => {
      // Ensure any legacy root MEMORY.md is migrated into `.bot/MEMORY.md` before
      // checking whether the workspace memory file is missing, so schema upgrades or
      // archived Bot reads never clobber unsynced manual edits from the old root file.
      botWorkspaceStore.migrateLegacyRootFiles(projectPath, workspaceTarget.name);
      // Only a missing file permits restoration. Surface I/O failures to the caller.
      const restoreMissingMemory = fs.statSync(getBotMemoryFilePath(projectPath), { throwIfNoEntry: false }) === undefined;
      const rebuilt = await rebuildFromLedgerUnlocked(workspaceTarget, {
        restoreMemoryFile: restoreMissingMemory,
        stampReconciledSha: restoreMissingMemory,
      });
      return {
        appliedCount: rebuilt.indexedCount,
        skippedDuplicateCount: 0,
        appliedOffset: rebuilt.appliedOffset,
        rebuilt: true,
      };
    };
    if (await workspaceIndex.needsRebuild(projectPath)) return rebuild();

    const appliedOffset = await workspaceIndex.getAppliedOffset(projectPath);
    const ledgerSize = await getLedgerSize(projectPath);
    if (ledgerSize < appliedOffset) return rebuild();

    if (ledgerSize === appliedOffset) {
      return {
        appliedCount: 0,
        skippedDuplicateCount: 0,
        appliedOffset,
        rebuilt: false,
      };
    }

    const batch = await readCommittedLedgerFromOffset(projectPath, appliedOffset, {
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

    const applied = await workspaceIndex.applyCommittedBatch(
      projectPath,
      batch.records,
      batch.nextByteOffset,
    );
    return {
      appliedCount: applied.appliedCount,
      skippedDuplicateCount: applied.skippedDuplicateCount,
      appliedOffset: batch.nextByteOffset,
      rebuilt: false,
    };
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

  // Never mark pending user edits as reconciled. A new workspace may already
  // contain the empty MEMORY.md template before its first ledger write.
  const syncMemoryBaselineUnlocked = async (projectPath: string, write: (canCompact: boolean) => void) => {
    const baseline = await workspaceIndex.getReconciledMemorySha256(projectPath);
    const before = botWorkspaceStore.parseMemoryDocument(projectPath);
    const clean = baseline ? baseline === before?.sha256 : !before?.bullets.length;
    write(clean);
    const snapshot = clean ? botWorkspaceStore.parseMemoryDocument(projectPath) : null;
    await workspaceIndex.syncWorkspace(projectPath);
    if (snapshot && snapshot.sha256 === botWorkspaceStore.readMemoryFileSha256(projectPath)) {
      await stampMemoryFileBaselineUnlocked(projectPath, undefined, snapshot);
    }
  };

  const syncRetainedSemanticToWorkspaceUnlocked = async (
    botId: string,
    workspaceTarget: { botId?: string; projectPath: string; name: string },
    committed: BotMemoryLedgerRecord,
  ): Promise<void> => {
    if (committed.tier !== 'semantic') {
      return;
    }
    try {
      const allRecords = await listAllRecordsUnlocked(workspaceTarget.projectPath, {
        includeInvalidated: true,
      });
      const currentInspect = allRecords.find((rec) => rec.recordId === committed.recordId);
      if (currentInspect?.invalidated) {
        return;
      }
      await syncMemoryBaselineUnlocked(workspaceTarget.projectPath, (canCompact) => {
        if (committed.supersedesRecordId) {
          removeRecordAndRebindInWorkspace(allRecords, workspaceTarget, committed.supersedesRecordId);
        }
        botWorkspaceStore.appendMemoryFacts(workspaceTarget.projectPath, workspaceTarget.name, [{
          content: committed.content,
          category: committed.category,
          recordId: committed.recordId,
          supersedesRecordId: committed.supersedesRecordId,
        }]);
        // Reconciliation will compact pending edits after importing their text.
        if (canCompact) {
          const activeSemantic = allRecords.filter((rec) => !rec.invalidated && rec.tier === 'semantic');
          compactWorkspaceMemoryFileUnlocked(workspaceTarget, activeSemantic, committed.recordedAtMs);
        }
      });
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
    workspaceTarget: { projectPath: string; name: string },
    targetRecordId: string,
  ): Promise<void> => {
    try {
      const allRecords = await listAllRecordsUnlocked(workspaceTarget.projectPath, {
        includeInvalidated: true,
      });
      await syncMemoryBaselineUnlocked(workspaceTarget.projectPath, () => {
        removeRecordAndRebindInWorkspace(allRecords, workspaceTarget, targetRecordId);
      });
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
    projectPath: string,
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

  const mirrorInvalidatedToExternalProvidersUnlocked = async (
    botId: string,
    projectPath: string,
    targetRecordId: string,
    opId: string,
  ): Promise<void> => {
    if (externalProviders.size === 0 || !targetRecordId.trim()) {
      return;
    }
    let mirroredSet = mirroredExternalOpsByBot.get(botId);
    if (!mirroredSet) {
      mirroredSet = new Set<string>();
      mirroredExternalOpsByBot.set(botId, mirroredSet);
    }
    for (const provider of externalProviders.values()) {
      if (!provider.invalidate) {
        continue;
      }
      const mirrorKey = `${provider.id}:inv:${opId}:${targetRecordId}`;
      if (mirroredSet.has(mirrorKey)) {
        continue;
      }
      try {
        await provider.invalidate({ botId, projectPath, targetRecordId, opId });
        mirroredSet.add(mirrorKey);
        if (mirroredSet.size > 2000) {
          const oldest = mirroredSet.values().next().value;
          if (oldest !== undefined) {
            mirroredSet.delete(oldest);
          }
        }
      } catch (error) {
        console.warn('[BotMemoryManager] External memory invalidate mirror failed (local tombstone preserved):', {
          providerId: provider.id,
          botId,
          targetRecordId,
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
  const isRecordInvalidatedUnlocked = async (
    projectPath: string,
    recordId: string,
  ): Promise<boolean> => {
    const allRecords = await listAllRecordsUnlocked(projectPath, { includeInvalidated: true });
    return allRecords.find((rec) => rec.recordId === recordId)?.invalidated === true;
  };

  const reconcileWorkspaceMemoryFileUnlocked = async (
    botId: string,
    workspaceTarget: ResolvedWorkspaceTarget,
    reconcileOptions: {
      skipCursorSync?: boolean;
      consumeNotification?: boolean;
      skipWorkspaceSync?: boolean;
    } = {},
  ): Promise<BotMemoryReconcileResult> => {
    const noChange: BotMemoryReconcileResult = {
      changed: false,
      retainedCount: 0,
      supersededCount: 0,
      invalidatedCount: 0,
      anchorsRewritten: false,
    };
    if (workspaceTarget.status !== 'active') {
      return noChange;
    }

    const { projectPath, name } = workspaceTarget;
    const workspaceKey = path.resolve(projectPath);
    const indexNeedsRebuild = await workspaceIndex.needsRebuild(projectPath);
    if (!indexNeedsRebuild && !reconcileOptions.skipCursorSync) {
      await syncFromCursorUnlocked(workspaceTarget);
    }

    const doc = botWorkspaceStore.parseMemoryDocument(projectPath);
    if (!doc) {
      if (indexNeedsRebuild && !reconcileOptions.skipWorkspaceSync) {
        await syncFromCursorUnlocked(workspaceTarget);
      }
      return noChange;
    }

    let storedSha: string | null = null;
    let previouslyMirroredIds: Set<string>;
    let allSemantic: BotMemoryInspectRecord[];
    let archivedRecordIds: Set<string>;

    if (!indexNeedsRebuild) {
      storedSha = await workspaceIndex.getReconciledMemorySha256(projectPath);
      if (storedSha && storedSha === doc.sha256) {
        const hadPendingNotify = reconcileOptions.consumeNotification === true
          && pendingExternalSyncNotificationByWorkspace.delete(workspaceKey);
        return hadPendingNotify ? { ...noChange, changed: true } : noChange;
      }
      archivedRecordIds = botWorkspaceStore.readArchivedMemoryRecordIds(projectPath);
      const storedMirroredIds = await workspaceIndex.getReconciledMemoryIds(projectPath);
      previouslyMirroredIds = new Set(storedMirroredIds ?? []);
      allSemantic = await listAllRecordsUnlocked(projectPath, {
        includeInvalidated: true,
        tiers: ['semantic'],
      });
    } else {
      archivedRecordIds = botWorkspaceStore.readArchivedMemoryRecordIds(projectPath);
      const ledgerBatch = await readCommittedLedgerFromOffset(projectPath, 0, {
        truncateCorruptTail: true,
      });
      storedSha = ledgerBatch.records.length > 0 ? 'rebuilt-pending-reconcile' : null;
      allSemantic = foldAllSemanticInspectRecords(ledgerBatch.records);
      previouslyMirroredIds = new Set(
        allSemantic
          .filter((rec) => !rec.invalidated && !archivedRecordIds.has(rec.recordId))
          .map((rec) => rec.recordId),
      );
    }
    const allSemanticById = new Map(allSemantic.map((rec) => [rec.recordId, rec]));
    const activeSemantic = allSemantic.filter((rec) => !rec.invalidated);
    const activeById = new Map(activeSemantic.map((rec) => [rec.recordId, rec]));

    // Identify lines whose anchor AND body still match an active record exactly so copy-pasting
    // an anchored line above or below never steals the original record's identity.
    const exactAnchoredLineByRecordId = new Map<string, number>();
    const anchoredActiveIdsInDoc = new Set<string>();
    for (const bullet of doc.bullets) {
      if (!bullet.recordId) {
        continue;
      }
      const active = activeById.get(bullet.recordId);
      if (!active) {
        continue;
      }
      anchoredActiveIdsInDoc.add(bullet.recordId);
      if (
        !exactAnchoredLineByRecordId.has(bullet.recordId)
        && normalizeMemoryFactBody(active.content) === bullet.normalizedBody
      ) {
        exactAnchoredLineByRecordId.set(bullet.recordId, bullet.lineIndex);
      }
    }

    const unclaimedActiveByBody = new Map<string, BotMemoryInspectRecord[]>();
    for (const rec of activeSemantic) {
      if (anchoredActiveIdsInDoc.has(rec.recordId)) {
        continue;
      }
      const norm = normalizeMemoryFactBody(rec.content);
      if (!norm) {
        continue;
      }
      const bucket = unclaimedActiveByBody.get(norm) ?? [];
      bucket.push(rec);
      unclaimedActiveByBody.set(norm, bucket);
    }

    const claimedActiveIds = new Set<string>();
    const handledAnchorIds = new Set<string>();
    const presentNormalizedBodies = new Set<string>();
    const assignedIdByNormalizedBody = new Map<string, string>();
    const linePatches = new Map<number, { body: string; recordId: string | null }>();
    const ledgerAppends: BotMemoryLedgerRecord[] = [];
    let retainedCount = 0;
    let supersededCount = 0;
    let invalidatedCount = 0;
    const nowBaseMs = Date.now();
    let opSeq = 0;

    // A split, restore or hand-entered fact starts fresh; only an edit inherits old tags, importance, slotKey and validUntilMs.
    const queueMarkdownUpsert = (
      bullet: (typeof doc.bullets)[number],
      kind: 'retain' | 'restore' | 'split' | 'supersede',
      previous: BotMemoryInspectRecord | null = null,
    ) => {
      const recordId = randomUUID();
      assignedIdByNormalizedBody.set(bullet.normalizedBody, recordId);
      ledgerAppends.push({
        opId: `md-sync:${doc.sha256.slice(0, 16)}:${kind}:${opSeq++}:${recordId}`,
        recordId,
        botId,
        op: 'upsert',
        tier: 'semantic',
        category: bullet.category,
        content: bullet.body.slice(0, MAX_MEMORY_CONTENT_CHARS),
        importance: previous && previous.importance >= 1 && previous.importance <= 5
          ? previous.importance as BotMemoryLedgerRecord['importance'] : 4,
        tags: previous ? normalizeTags([...(previous.tags ?? []), 'workspace-md-sync']) : ['workspace-md-sync'],
        ...(previous?.slotKey ? { slotKey: previous.slotKey } : {}),
        ...(previous?.validUntilMs !== undefined ? { validUntilMs: previous.validUntilMs } : {}),
        sourceType: 'workspace_edit',
        principal: 'workspace:md',
        trustLevel: 'verified',
        ...(previous ? { supersedesRecordId: previous.recordId } : {}),
        recordedAtMs: nowBaseMs + opSeq,
      });
      linePatches.set(bullet.lineIndex, { body: bullet.body, recordId });
      if (previous) supersededCount += 1;
      else retainedCount += 1;
    };

    for (const bullet of doc.bullets) {
      presentNormalizedBodies.add(bullet.normalizedBody);

      if (bullet.recordId) {
        const knownRecord = allSemanticById.get(bullet.recordId);
        if (!knownRecord) {
          // Foreign/orphan anchor from a wiped `.bot/` ledger (e.g. cleanWorkspaceMeta=true):
          // keep file untouched and never resurrect foreign records into the new ledger.
          continue;
        }

        if (!knownRecord.invalidated) {
          const exactOwnerLine = exactAnchoredLineByRecordId.get(bullet.recordId);
          if (exactOwnerLine === bullet.lineIndex) {
            claimedActiveIds.add(bullet.recordId);
            handledAnchorIds.add(bullet.recordId);
            assignedIdByNormalizedBody.set(bullet.normalizedBody, bullet.recordId);
            continue;
          }

          if (exactOwnerLine === undefined && !handledAnchorIds.has(bullet.recordId)) {
            // The anchored record's text was edited in-place -> atomic supersede!
            claimedActiveIds.add(bullet.recordId);
            handledAnchorIds.add(bullet.recordId);
            queueMarkdownUpsert(bullet, 'supersede', knownRecord);
            continue;
          }

          // Another line in the document already owns `bullet.recordId` (copy-pasted anchor):
          if (normalizeMemoryFactBody(knownRecord.content) === bullet.normalizedBody) {
            continue;
          }
          queueMarkdownUpsert(bullet, 'split');
          continue;
        }

        // Known invalidated record re-added to MEMORY.md after baseline (e.g. git restore / undo):
        if (storedSha !== null) {
          queueMarkdownUpsert(bullet, 'restore');
        }
        continue;
      }

      // Untagged hand-written bullet (`bullet.recordId === null`):
      const duplicateInSameDocId = assignedIdByNormalizedBody.get(bullet.normalizedBody);
      if (duplicateInSameDocId) {
        linePatches.set(bullet.lineIndex, { body: bullet.body, recordId: duplicateInSameDocId });
        continue;
      }

      const matchingBucket = unclaimedActiveByBody.get(bullet.normalizedBody);
      const matchedActive = matchingBucket?.shift();
      if (matchedActive) {
        claimedActiveIds.add(matchedActive.recordId);
        assignedIdByNormalizedBody.set(bullet.normalizedBody, matchedActive.recordId);
        linePatches.set(bullet.lineIndex, { body: bullet.body, recordId: matchedActive.recordId });
        continue;
      }

      queueMarkdownUpsert(bullet, 'retain');
    }

    // Distinguish user-deleted lines (was in `previouslyMirroredIds`), cold-archived entries
    // (living in `.bot/knowledge/memory-archive.md`), and unmirrored ledger commits.
    const restoredFromArchiveIds = new Set<string>();
    for (const claimedId of claimedActiveIds) {
      if (archivedRecordIds.has(claimedId)) {
        restoredFromArchiveIds.add(claimedId);
      }
    }
    const unmirroredActiveRecords: BotMemoryInspectRecord[] = [];
    for (const activeRec of activeSemantic) {
      if (claimedActiveIds.has(activeRec.recordId) || archivedRecordIds.has(activeRec.recordId)) {
        continue;
      }
      const norm = normalizeMemoryFactBody(activeRec.content);
      if (norm && presentNormalizedBodies.has(norm)) {
        continue;
      }
      if (previouslyMirroredIds.has(activeRec.recordId)) {
        ledgerAppends.push({
          opId: `md-sync:${doc.sha256.slice(0, 16)}:invalidate:${opSeq++}:${activeRec.recordId}`,
          recordId: randomUUID(),
          botId,
          op: 'invalidate',
          tier: 'episodic',
          category: 'observation',
          content: '',
          importance: 1,
          tags: [],
          sourceType: 'workspace_edit',
          principal: 'workspace:md',
          trustLevel: 'verified',
          targetRecordId: activeRec.recordId,
          recordedAtMs: nowBaseMs + opSeq,
        });
        invalidatedCount += 1;
      } else {
        unmirroredActiveRecords.push(activeRec);
      }
    }

    // Complete local MEMORY.md CAS BEFORE appending to ledger or invoking async HTTP embeddings
    // so slow embedding/external providers never widen the concurrent-edit window or double-embed MEMORY.md.
    if (botWorkspaceStore.readMemoryFileSha256(projectPath) !== doc.sha256) {
      return { ...noChange, changed: true };
    }

    for (const record of ledgerAppends) {
      await appendLedgerRecord(projectPath, record, {
        openAppendFile: options.openAppendFile,
      });
    }

    if (restoredFromArchiveIds.size > 0) {
      botWorkspaceStore.removeArchivedMemoryFacts(projectPath, restoredFromArchiveIds);
    }

    let anchorsRewritten = false;
    let expectedDiskSha = doc.sha256;
    if (linePatches.size > 0) {
      const rewriteResult = botWorkspaceStore.rewriteMemoryDocumentAnchors(
        projectPath,
        expectedDiskSha,
        linePatches,
      );
      if (!rewriteResult.written && rewriteResult.sha256 !== expectedDiskSha) {
        return { ...noChange, changed: true };
      }
      anchorsRewritten = rewriteResult.written;
      if (rewriteResult.written && rewriteResult.sha256) {
        expectedDiskSha = rewriteResult.sha256;
      }
    }

    let healedUnmirroredCount = 0;
    if (unmirroredActiveRecords.length > 0) {
      if (botWorkspaceStore.readMemoryFileSha256(projectPath) !== expectedDiskSha) {
        if (!anchorsRewritten) {
          return { ...noChange, changed: true };
        }
      } else {
        healedUnmirroredCount = botWorkspaceStore.appendMemoryFacts(
          projectPath,
          name,
          unmirroredActiveRecords.map((rec) => ({
            content: rec.content,
            category: rec.category,
            recordId: rec.recordId,
            supersedesRecordId: rec.supersedesRecordId,
          })),
        );
        expectedDiskSha = botWorkspaceStore.readMemoryFileSha256(projectPath) ?? expectedDiskSha;
      }
    }

    if (
      !reconcileOptions.skipWorkspaceSync
      && botWorkspaceStore.readMemoryFileSha256(projectPath) === expectedDiskSha
    ) {
      const combinedMeta = [
        ...activeSemantic,
        ...ledgerAppends.filter((rec) => rec.op === 'upsert'),
      ];
      if (compactWorkspaceMemoryFileUnlocked(workspaceTarget, combinedMeta, nowBaseMs)) {
        expectedDiskSha = botWorkspaceStore.readMemoryFileSha256(projectPath) ?? expectedDiskSha;
      }
    }

    const reconciledSnapshotDoc = botWorkspaceStore.parseMemoryDocument(projectPath);

    if (!reconcileOptions.skipWorkspaceSync) {
      if (indexNeedsRebuild) {
        await rebuildFromLedgerUnlocked(workspaceTarget, {
          restoreMemoryFile: false,
          stampReconciledSha: false,
        });
      } else {
        if (ledgerAppends.length > 0) {
          await syncFromCursorUnlocked(workspaceTarget);
        }
        await workspaceIndex.syncWorkspace(projectPath);
      }
      if (reconciledSnapshotDoc && reconciledSnapshotDoc.sha256 === expectedDiskSha) {
        await stampMemoryFileBaselineUnlocked(projectPath, undefined, reconciledSnapshotDoc);
      }
    }

    const hadMutations = retainedCount > 0
      || supersededCount > 0
      || invalidatedCount > 0
      || anchorsRewritten
      || healedUnmirroredCount > 0;
    const hadExternalDiff = (storedSha !== null && storedSha !== 'rebuilt-pending-reconcile') || hadMutations;

    if (hadExternalDiff) {
      if (reconcileOptions.consumeNotification === true) {
        pendingExternalSyncNotificationByWorkspace.delete(workspaceKey);
      } else {
        pendingExternalSyncNotificationByWorkspace.add(workspaceKey);
      }
    }

    if (ledgerAppends.length > 0) {
      for (const record of ledgerAppends) {
        if (record.op === 'upsert') {
          await mirrorRetainedToExternalProvidersUnlocked(botId, projectPath, record);
          if (record.supersedesRecordId) {
            await mirrorInvalidatedToExternalProvidersUnlocked(
              botId,
              projectPath,
              record.supersedesRecordId,
              `${record.opId}:supersede`,
            );
          }
        } else if (record.op === 'invalidate' && record.targetRecordId) {
          await mirrorInvalidatedToExternalProvidersUnlocked(
            botId,
            projectPath,
            record.targetRecordId,
            record.opId,
          );
        }
      }
    }

    return {
      changed: hadExternalDiff,
      retainedCount,
      supersededCount,
      invalidatedCount,
      anchorsRewritten,
    };
  };

  return {
    readCommittedBatch(botId, sessionId, baseOpKey) {
      const safeId = assertNonEmptyBotId(botId);
      return withOptionalWorkspaceQueue(safeId, null, async (currentTarget) => {
        await syncFromCursorUnlocked(currentTarget);
        // Caller-supplied opIds are also accepted by MCP. Never adopt a different
        // session's operation or an invalidation as a consolidation upsert retry.
        const readUpsertSlot = async (suffix: string, tier: BotMemoryTier) => {
          const opId = `${baseOpKey}:${suffix}`;
          const record = await workspaceIndex.getAppliedOp(currentTarget.projectPath, opId);
          if (record && (
            record.botId !== safeId || record.sourceSessionId !== sessionId
            || record.op !== 'upsert' || record.tier !== tier || record.opId !== opId
          )) {
            throw new AppError(`Conflicting consolidation operation "${opId}".`, {
              code: 'BOT_MEMORY_OP_CONFLICT',
              statusCode: 409,
            });
          }
          return record;
        };
        const readInvalidateSlot = async (index: number) => {
          const opId = `${baseOpKey}:invalidate:${index}`;
          const record = await workspaceIndex.getAppliedOp(currentTarget.projectPath, opId);
          if (record && (
            record.botId !== safeId || record.sourceSessionId !== sessionId
            || record.op !== 'invalidate' || record.opId !== opId
          )) {
            throw new AppError(`Conflicting consolidation operation "${opId}".`, {
              code: 'BOT_MEMORY_OP_CONFLICT',
              statusCode: 409,
            });
          }
          return record;
        };
        const episode = await readUpsertSlot('episodic-ledger', 'episodic');
        // The consolidator writes facts and invalidations serially and stops at the first failure.
        const facts: BotMemoryLedgerRecord[] = [];
        for (let index = 0; ; index++) {
          const fact = await readUpsertSlot(`fact:${index}`, 'semantic');
          if (!fact) {
            break;
          }
          facts.push(fact);
        }
        const invalidations: BotMemoryLedgerRecord[] = [];
        for (let index = 0; ; index++) {
          const inv = await readInvalidateSlot(index);
          if (!inv) {
            break;
          }
          invalidations.push(inv);
        }
        if (!episode && facts.length === 0 && invalidations.length === 0) {
          return null;
        }
        return { episode, facts, invalidations };
      });
    },

    reconcileWorkspaceMemoryFile(botId: string, reconcileOptions?: { consumeNotification?: boolean }) {
      const safeId = assertNonEmptyBotId(botId);
      const empty = {
        changed: false,
        retainedCount: 0,
        supersededCount: 0,
        invalidatedCount: 0,
        anchorsRewritten: false,
      };
      if (disposed || closedBotIds.has(safeId)) {
        return Promise.resolve(empty);
      }
      return withOptionalWorkspaceQueue(
        safeId,
        empty,
        async (currentTarget) => {
          if (disposed || closedBotIds.has(safeId)) {
            return empty;
          }
          return reconcileWorkspaceMemoryFileUnlocked(safeId, currentTarget, reconcileOptions);
        },
      );
    },

    async retain(input: RetainBotMemoryInput) {
      const botId = assertNonEmptyBotId(input.botId);
      const effectiveTier: BotMemoryTier = input.tier ?? 'semantic';
      if (!VALID_TIERS.has(effectiveTier)) {
        throw new AppError(`Invalid memory tier: ${String(effectiveTier)}`, {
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

      return withRequiredWorkspaceQueue(botId, true, async (workspaceTarget) => {

        const opId = input.opId?.trim() || randomUUID();
        const explicitRecordId = input.recordId?.trim() || undefined;
        let supersedesRecordId = input.supersedesRecordId?.trim() || undefined;
        const importance = normalizeImportance(input.importance);
        const tags = normalizeTags(input.tags);
        const sourceSessionId = input.sourceSessionId?.trim() || undefined;
        const whenCondition = normalizeOptionalNote(input.whenCondition);
        const evidenceNote = normalizeOptionalNote(input.evidenceNote);
        const nowMs = input.nowMs ?? Date.now();
        const { slotKey, validUntilMs } = parseValidatedBotMemoryLifecycleInput({
          slotKey: input.slotKey,
          validUntilMs: input.validUntilMs,
        });

        // Catch up any previously appended-but-unindexed ledger events first so
        // idempotent retries return the original committed record (including its real recordId)
        // and reject mismatched payloads for the same opId with 409 conflict.
        await syncFromCursorUnlocked(workspaceTarget);
        const existingOp = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, opId);
        if (existingOp) {
          const matches = retainPayloadMatchesExisting(existingOp, {
            botId,
            tier: effectiveTier,
            category: input.category,
            content,
            importance,
            tags,
            sourceSessionId,
            whenCondition,
            evidenceNote,
            slotKey,
            validUntilMs,
            supersedesRecordId: supersedesRecordId ?? existingOp.supersedesRecordId,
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
          await syncRetainedSemanticToWorkspaceUnlocked(botId, workspaceTarget, existingOp);
          if (
            externalProviders.size > 0
            && await isRecordInvalidatedUnlocked(workspaceTarget.projectPath, existingOp.recordId)
          ) {
            console.info('[BotMemoryManager] Skipped external retain mirror for a memory invalidated after commit:', {
              botId,
              recordId: existingOp.recordId,
              opId,
            });
            return { record: existingOp, deduplicated: true };
          }
          await mirrorRetainedToExternalProvidersUnlocked(botId, workspaceTarget.projectPath, existingOp);
          if (existingOp.supersedesRecordId) {
            await mirrorInvalidatedToExternalProvidersUnlocked(
              botId,
              workspaceTarget.projectPath,
              existingOp.supersedesRecordId,
              `${existingOp.opId}:supersede`,
            );
          }
          return { record: existingOp, deduplicated: true };
        }

        if (isBotMemoryExpired(validUntilMs, nowMs)) {
          throw new AppError('validUntilMs must be in the future.', {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }

        // Deterministic single-value slot replacement: when writing a semantic memory with `slotKey`
        // and no explicit `supersedesRecordId`, check if an active record already occupies that slot.
        if (
          effectiveTier === 'semantic'
          && slotKey
          && !supersedesRecordId
          && workspaceIndex.findActiveRecordBySlotKey
        ) {
          const existingSlot = await workspaceIndex.findActiveRecordBySlotKey(
            workspaceTarget.projectPath,
            slotKey,
            nowMs,
          );
          if (existingSlot) {
            const sameContent =
              normalizeCompactDedupeText(stripLeadingMemoryDiaryDate(existingSlot.content))
              === normalizeCompactDedupeText(stripLeadingMemoryDiaryDate(content));
            if (
              sameContent
              && existingSlot.category === input.category
              && (existingSlot.validUntilMs ?? undefined) === validUntilMs
              && existingSlot.lastOpId
            ) {
              const existingSlotOp = await workspaceIndex.getAppliedOp(
                workspaceTarget.projectPath,
                existingSlot.lastOpId,
              );
              if (existingSlotOp) {
                return { record: existingSlotOp, deduplicated: true };
              }
            }
            supersedesRecordId = existingSlot.recordId;
          }
        }

        if (input.rejectNearDuplicates && effectiveTier === 'semantic') {
          const activeSemantic = await listAllRecordsUnlocked(workspaceTarget.projectPath, {
            includeInvalidated: false,
            tiers: ['semantic'],
          });
          const excludedIds = new Set<string>();
          if (supersedesRecordId) {
            excludedIds.add(supersedesRecordId);
          }
          for (const extraId of input.ignoreDuplicateRecordIds ?? []) {
            const trimmed = extraId.trim();
            if (trimmed) {
              excludedIds.add(trimmed);
            }
          }
          const candidateActive = excludedIds.size > 0
            ? activeSemantic.filter((rec) => !excludedIds.has(rec.recordId))
            : activeSemantic;
          const dupReason = findSemanticMemoryDuplicateReason(content, {
            personaText: input.personaText,
            activeRecords: candidateActive,
          });
          if (dupReason?.kind === 'persona') {
            throw new AppError(
              '该内容已包含在 AGENTS.md 角色人设与工作规范中，无需重复写入长期记忆。',
              {
                code: 'BOT_MEMORY_DUPLICATES_PERSONA',
                statusCode: 409,
              },
            );
          }
          if (dupReason?.kind === 'fact') {
            const duplicate = dupReason.existing;
            throw new AppError(
              `已存在相同或高度相似的长期记忆 [id=${duplicate.recordId}]：「${duplicate.content}」。若无需变更请跳过；若需更新旧事实或旧规则，请传入 supersedesRecordId="${duplicate.recordId}" 原地替换。`,
              {
                code: 'BOT_MEMORY_DUPLICATE_FACT',
                statusCode: 409,
                details: {
                  existingRecordId: duplicate.recordId,
                  existingContent: duplicate.content,
                },
              },
            );
          }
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
          tier: effectiveTier,
          category: input.category,
          content,
          importance,
          tags,
          ...(sourceSessionId ? { sourceSessionId } : {}),
          ...(whenCondition ? { whenCondition } : {}),
          ...(evidenceNote ? { evidenceNote } : {}),
          ...(slotKey ? { slotKey } : {}),
          ...(validUntilMs !== undefined ? { validUntilMs } : {}),
          ...(input.sourceType ? { sourceType: input.sourceType } : {}),
          ...(input.principal ? { principal: input.principal } : {}),
          ...(input.trustLevel ? { trustLevel: input.trustLevel } : {}),
          ...(supersedesRecordId ? { supersedesRecordId } : {}),
          recordedAtMs: nowMs,
        };

        await appendLedgerRecord(workspaceTarget.projectPath, record, {
          signal: input.signal,
          openAppendFile: options.openAppendFile,
        });
        await syncFromCursorUnlocked(workspaceTarget);

        const committed = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, opId);
        if (!committed) {
          throw new AppError(
            `Memory retain opId "${opId}" could not be verified in the index after append.`,
            {
              code: 'BOT_MEMORY_COMMIT_UNVERIFIED',
              statusCode: 500,
            },
          );
        }

        await syncRetainedSemanticToWorkspaceUnlocked(botId, workspaceTarget, committed);
        await mirrorRetainedToExternalProvidersUnlocked(botId, workspaceTarget.projectPath, committed);
        if (committed.supersedesRecordId) {
          await mirrorInvalidatedToExternalProvidersUnlocked(
            botId,
            workspaceTarget.projectPath,
            committed.supersedesRecordId,
            `${committed.opId}:supersede`,
          );
        }
        return { record: committed, deduplicated: false };
      });
    },

    async invalidate(input: InvalidateBotMemoryInput) {
      const botId = assertNonEmptyBotId(input.botId);
      const targetRecordId = input.targetRecordId.trim();
      if (!targetRecordId) {
        throw new AppError('targetRecordId is required.', {
          code: 'INVALID_BOT_MEMORY_INPUT',
          statusCode: 400,
        });
      }

      return withRequiredWorkspaceQueue(botId, true, async (workspaceTarget) => {
        const opId = input.opId?.trim() || randomUUID();
        const sourceSessionId = input.sourceSessionId?.trim() || undefined;

        await syncFromCursorUnlocked(workspaceTarget);
        const existingOp = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, opId);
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
          await syncInvalidatedToWorkspaceUnlocked(botId, workspaceTarget, existingTarget);
          await mirrorInvalidatedToExternalProvidersUnlocked(
            botId,
            workspaceTarget.projectPath,
            existingTarget,
            existingOp.opId,
          );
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
          ...(input.sourceType ? { sourceType: input.sourceType } : {}),
          ...(input.principal ? { principal: input.principal } : {}),
          ...(input.trustLevel ? { trustLevel: input.trustLevel } : {}),
          ...(input.evidenceNote ? { evidenceNote: normalizeOptionalNote(input.evidenceNote) } : {}),
          targetRecordId,
          recordedAtMs: input.nowMs ?? Date.now(),
        };

        await appendLedgerRecord(workspaceTarget.projectPath, record, {
          signal: input.signal,
          openAppendFile: options.openAppendFile,
        });
        await syncFromCursorUnlocked(workspaceTarget);

        const committed = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, opId);
        if (!committed) {
          throw new AppError(
            `Memory invalidate opId "${opId}" could not be verified in the index after append.`,
            {
              code: 'BOT_MEMORY_COMMIT_UNVERIFIED',
              statusCode: 500,
            },
          );
        }

        await syncInvalidatedToWorkspaceUnlocked(botId, workspaceTarget, targetRecordId);
        await mirrorInvalidatedToExternalProvidersUnlocked(
          botId,
          workspaceTarget.projectPath,
          targetRecordId,
          opId,
        );

        return { opId, targetRecordId, deduplicated: false };
      });
    },

    async undoOp(input: UndoBotMemoryOpInput): Promise<UndoBotMemoryOpResult> {
      const botId = assertNonEmptyBotId(input.botId);
      const targetOpId = input.targetOpId.trim();
      if (!targetOpId) {
        throw new AppError('targetOpId is required.', {
          code: 'INVALID_BOT_MEMORY_INPUT',
          statusCode: 400,
        });
      }
      const undoOpId = input.undoOpId?.trim() || `undo:${targetOpId}`;
      const principal = input.principal?.trim() || 'user:unknown';
      const nowMs = input.nowMs ?? Date.now();

      return withRequiredWorkspaceQueue(botId, true, async (workspaceTarget) => {
        await syncFromCursorUnlocked(workspaceTarget);

        const existingUndo = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, undoOpId);
        if (existingUndo) {
          if (existingUndo.op === 'invalidate') {
            return {
              undoOpId: existingUndo.opId,
              targetOpId,
              action: 'invalidated_upsert',
              invalidatedRecordId: existingUndo.targetRecordId ?? existingUndo.recordId,
              deduplicated: true,
            };
          }
          return {
            undoOpId: existingUndo.opId,
            targetOpId,
            action: existingUndo.supersedesRecordId ? 'reverted_supersede' : 'restored_invalidated',
            restoredRecordId: existingUndo.recordId,
            ...(existingUndo.supersedesRecordId ? { invalidatedRecordId: existingUndo.supersedesRecordId } : {}),
            deduplicated: true,
          };
        }

        const targetOp = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, targetOpId);
        if (!targetOp) {
          throw new AppError(`Memory operation not found: ${targetOpId}`, {
            code: 'BOT_MEMORY_OP_NOT_FOUND',
            statusCode: 404,
          });
        }

        if (targetOp.op === 'upsert' && !targetOp.supersedesRecordId) {
          const compensation: BotMemoryLedgerRecord = {
            opId: undoOpId,
            recordId: randomUUID(),
            botId,
            op: 'invalidate',
            tier: 'episodic',
            category: 'observation',
            content: '',
            importance: 1,
            tags: [],
            sourceType: 'undo',
            principal,
            trustLevel: 'verified',
            evidenceNote: `撤销操作 ${targetOpId}`,
            targetRecordId: targetOp.recordId,
            recordedAtMs: nowMs,
          };
          await appendLedgerRecord(workspaceTarget.projectPath, compensation, {
            openAppendFile: options.openAppendFile,
          });
          await syncFromCursorUnlocked(workspaceTarget);
          await syncInvalidatedToWorkspaceUnlocked(botId, workspaceTarget, targetOp.recordId);
          await mirrorInvalidatedToExternalProvidersUnlocked(
            botId,
            workspaceTarget.projectPath,
            targetOp.recordId,
            undoOpId,
          );
          recordBotMetric(resolveUndoTelemetryKey(targetOp.sourceType), { botId });
          return {
            undoOpId,
            targetOpId,
            action: 'invalidated_upsert',
            invalidatedRecordId: targetOp.recordId,
            deduplicated: false,
          };
        }

        const prevId = targetOp.op === 'upsert'
          ? targetOp.supersedesRecordId!
          : (targetOp.targetRecordId ?? targetOp.recordId);
        const prevRecord = workspaceIndex.getRecordById
          ? await workspaceIndex.getRecordById(workspaceTarget.projectPath, prevId)
          : null;
        if (!prevRecord) {
          throw new AppError(
            `Cannot undo memory operation "${targetOpId}": previous record "${prevId}" is unavailable.`,
            {
              code: 'BOT_MEMORY_UNDO_CONFLICT',
              statusCode: 409,
            },
          );
        }

        const restoredRecordId = randomUUID();
        const isSupersedeRevert = targetOp.op === 'upsert' && Boolean(targetOp.supersedesRecordId);
        const prevExpired = isBotMemoryExpired(prevRecord.validUntilMs, nowMs);
        const compensation: BotMemoryLedgerRecord = {
          opId: undoOpId,
          recordId: restoredRecordId,
          botId,
          op: 'upsert',
          tier: prevRecord.tier,
          category: prevRecord.category,
          content: prevRecord.content,
          importance: Math.min(5, Math.max(1, Math.round(prevRecord.importance))) as 1 | 2 | 3 | 4 | 5,
          tags: [...prevRecord.tags],
          ...(prevRecord.sourceSessionId ? { sourceSessionId: prevRecord.sourceSessionId } : {}),
          ...(prevRecord.whenCondition ? { whenCondition: prevRecord.whenCondition } : {}),
          ...(prevRecord.slotKey ? { slotKey: prevRecord.slotKey } : {}),
          ...(prevRecord.validUntilMs !== undefined ? { validUntilMs: prevRecord.validUntilMs } : {}),
          evidenceNote: `撤销操作 ${targetOpId}`,
          sourceType: 'undo',
          principal,
          trustLevel: 'verified',
          ...(isSupersedeRevert ? { supersedesRecordId: targetOp.recordId } : {}),
          recordedAtMs: nowMs,
        };
        await appendLedgerRecord(workspaceTarget.projectPath, compensation, {
          openAppendFile: options.openAppendFile,
        });
        await syncFromCursorUnlocked(workspaceTarget);
        const committed = await workspaceIndex.getAppliedOp(workspaceTarget.projectPath, undoOpId);
        if (committed) {
          if (prevExpired) {
            if (isSupersedeRevert) {
              await syncInvalidatedToWorkspaceUnlocked(botId, workspaceTarget, targetOp.recordId);
              await mirrorInvalidatedToExternalProvidersUnlocked(
                botId,
                workspaceTarget.projectPath,
                targetOp.recordId,
                `${undoOpId}:supersede`,
              );
            }
          } else {
            await syncRetainedSemanticToWorkspaceUnlocked(botId, workspaceTarget, committed);
            await mirrorRetainedToExternalProvidersUnlocked(botId, workspaceTarget.projectPath, committed);
            if (isSupersedeRevert) {
              await mirrorInvalidatedToExternalProvidersUnlocked(
                botId,
                workspaceTarget.projectPath,
                targetOp.recordId,
                `${undoOpId}:supersede`,
              );
            }
          }
        }
        recordBotMetric(resolveUndoTelemetryKey(targetOp.sourceType), { botId });
        return {
          undoOpId,
          targetOpId,
          action: isSupersedeRevert ? 'reverted_supersede' : 'restored_invalidated',
          restoredRecordId,
          ...(isSupersedeRevert ? { invalidatedRecordId: targetOp.recordId } : {}),
          deduplicated: false,
        };
      });
    },

    async recall(input: RecallBotMemoryInput) {
      const botId = assertNonEmptyBotId(input.botId);
      if (input.signal?.aborted) {
        return [];
      }
      const currentTarget = resolveTarget(botId);
      if (!currentTarget) {
        return [];
      }
      const workspaceKey = path.resolve(currentTarget.projectPath);
      if (isWorkspaceDeleting(workspaceKey) || !isExistingDirectory(currentTarget.projectPath)) {
        return [];
      }

      const nowMs = input.nowMs ?? Date.now();
      const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 8)));
      const { projectPath } = currentTarget;

      // Read-only hot path deliberately bypasses the serialized write queue so background
      // consolidation or slow remote embeddings never block interactive recall. SQLite WAL
      // handles concurrent readers safely; only first-time cold rebuilds wait on a single-flight init.
      try {
        if (await workspaceIndex.needsRebuild(projectPath)) {
          let initPromise = indexReadyByWorkspace.get(workspaceKey);
          if (!initPromise) {
            initPromise = withOptionalWorkspaceQueue(botId, undefined, async (target) => {
              if (target.status === 'active') {
                await reconcileWorkspaceMemoryFileUnlocked(botId, target);
              } else {
                await syncFromCursorUnlocked(target);
              }
            }).finally(() => {
              if (indexReadyByWorkspace.get(workspaceKey) === initPromise) {
                indexReadyByWorkspace.delete(workspaceKey);
              }
            });
            indexReadyByWorkspace.set(workspaceKey, initPromise);
          }
          await withAbortSignal(initPromise, input.signal);
        } else {
          // Fast lock-free ledger integrity check: catches corrupted complete lines immediately
          // without waiting on the serialized write queue or slow remote embeddings.
          const appliedOffset = await workspaceIndex.getAppliedOffset(projectPath);
          const ledgerSize = await getLedgerSize(projectPath);
          if (ledgerSize > appliedOffset) {
            await readCommittedLedgerFromOffset(projectPath, appliedOffset, { truncateCorruptTail: false });
          }

          if (currentTarget.status === 'active' && !disposed && !closedBotIds.has(botId)) {
            const lastBg = lastBgReconcileByBotId.get(botId) ?? 0;
            if (nowMs - lastBg >= 5_000) {
              lastBgReconcileByBotId.set(botId, nowMs);
              const bgGen = bgReconcileGenByBotId.get(botId) ?? 0;
              // Fire-and-forget best-effort reconciliation without stalling the reader.
              void withOptionalWorkspaceQueue(botId, undefined, async (target) => {
                if (
                  disposed
                  || closedBotIds.has(botId)
                  || isWorkspaceDeleting(workspaceKey)
                  || (bgReconcileGenByBotId.get(botId) ?? 0) !== bgGen
                ) {
                  return;
                }
                if (target.status === 'active') {
                  await syncFromCursorUnlocked(target);
                }
              }).catch((error: unknown) => {
                if (disposed || closedBotIds.has(botId) || isWorkspaceDeleting(workspaceKey)) {
                  return;
                }
                console.warn('[BotMemoryManager] Background reconcile triggered from recall failed:', {
                  botId,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
            }
          }
        }
      } catch (error) {
        if (error instanceof AppError && error.code === 'BOT_LEDGER_CORRUPTED') {
          throw error;
        }
        if (input.signal?.aborted || isWorkspaceDeleting(workspaceKey)) {
          return [];
        }
        console.warn('[BotMemoryManager] Failed to prepare workspace index for recall (fail-open):', {
          botId,
          projectPath,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }

      if (input.signal?.aborted || isWorkspaceDeleting(workspaceKey)) {
        return [];
      }

      try {

        // Fan out external memory providers in parallel with local embedding/index lookup.
        // Each provider gets its own independent sub-timeout controller so a slow provider
        // degrades cleanly to [] without aborting sibling external providers or starving
        // fast local ledger + workspace Markdown hits.
        const externalRecallPromise: Promise<BotMemoryRecallHit[][]> =
          !input.ledgerOnly && externalProviders.size > 0
          ? Promise.all(
            Array.from(externalProviders.values()).map(async (provider) => {
              const providerTimeoutMs = explicitExternalRecallTimeoutMs
                ?? (typeof provider.recallTimeoutMs === 'number'
                  && Number.isFinite(provider.recallTimeoutMs)
                  && provider.recallTimeoutMs > 0
                  ? Math.max(50, Math.round(provider.recallTimeoutMs))
                  : defaultExternalRecallTimeoutMs);
              const providerController = new AbortController();
              const providerTimer = setTimeout(() => {
                providerController.abort(
                  new Error(`External memory recall timed out after ${providerTimeoutMs}ms`),
                );
              }, providerTimeoutMs);
              providerTimer.unref?.();
              const onParentAbort = () => providerController.abort(input.signal?.reason);
              if (input.signal) {
                if (input.signal.aborted) {
                  providerController.abort(input.signal.reason);
                } else {
                  input.signal.addEventListener('abort', onParentAbort, { once: true });
                }
              }

              const extStartedAtMs = Date.now();
              try {
                const extHits = await withAbortSignal(
                  provider.recall(
                    {
                      botId,
                      projectPath,
                      query: input.query,
                      tiers: input.tiers,
                      categories: input.categories,
                      limit,
                      nowMs,
                    },
                    providerController.signal,
                  ),
                  providerController.signal,
                );
                recordBotMetric('external_memory.http.recall', {
                  botId,
                  durationMs: Math.max(0, Date.now() - extStartedAtMs),
                });
                return extHits;
              } catch (error) {
                recordBotMetric('external_memory.http.degraded', {
                  botId,
                  durationMs: Math.max(0, Date.now() - extStartedAtMs),
                });
                if (!input.signal?.aborted) {
                  const warnNow = Date.now();
                  const prevWarn = lastExternalRecallWarnAtByProvider.get(provider.id) ?? 0;
                  if (warnNow - prevWarn >= 30_000) {
                    lastExternalRecallWarnAtByProvider.set(provider.id, warnNow);
                    console.warn('[BotMemoryManager] External memory provider recall failed or timed out (fail-open):', {
                      providerId: provider.id,
                      botId,
                      timeoutMs: providerTimeoutMs,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                }
                return [];
              } finally {
                clearTimeout(providerTimer);
                input.signal?.removeEventListener('abort', onParentAbort);
              }
            }),
          )
          : Promise.resolve([]);

        const precomputedQueryVector = input.query.trim() && workspaceIndex.embedQuery
          ? await withAbortSignal(workspaceIndex.embedQuery(input.query), input.signal).catch(() => null)
          : undefined;
        if (input.signal?.aborted) {
          return [];
        }
        const ledgerHits = await workspaceIndex.recallLedger({
          projectPath,
          query: input.query,
          tiers: input.tiers,
          categories: input.categories,
          limit,
          nowMs,
          ...(precomputedQueryVector !== undefined ? { precomputedQueryVector } : {}),
        });
        if (input.ledgerOnly) {
          if (input.trackUsage !== false && ledgerHits.length > 0) {
            recordMemoryRecallHits(projectPath, ledgerHits.map((hit) => hit.recordId), nowMs);
          }
          return ledgerHits;
        }

        const hitGroups: BotMemoryRecallHit[][] = [ledgerHits];

        try {
          const workspaceHits = await workspaceIndex.recallWorkspace({
            projectPath,
            query: input.query,
            tiers: input.tiers,
            categories: input.categories,
            limit,
            nowMs,
            ...(precomputedQueryVector !== undefined ? { precomputedQueryVector } : {}),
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

        const externalGroups = await externalRecallPromise;
        if (input.signal?.aborted) {
          return [];
        }
        if (externalGroups.length > 0) {
          const extCandidateIds = externalGroups.flatMap((group) => group.map((hit) => hit.recordId));
          const [locallyInvalidated, locallyExpired] = await Promise.all([
            workspaceIndex.getInvalidatedRecordIds
              ? workspaceIndex.getInvalidatedRecordIds(projectPath, extCandidateIds)
              : Promise.resolve(new Set<string>()),
            workspaceIndex.getExpiredRecordIds
              ? workspaceIndex.getExpiredRecordIds(projectPath, extCandidateIds, nowMs)
              : Promise.resolve(new Set<string>()),
          ]);
          for (const extHits of externalGroups) {
            const aliveExtHits = extHits.filter(
              (hit) =>
                !locallyInvalidated.has(hit.recordId)
                && !locallyExpired.has(hit.recordId)
                && !isBotMemoryExpired(hit.validUntilMs, nowMs),
            );
            if (aliveExtHits.length > 0) {
              hitGroups.push(aliveExtHits);
            }
          }
        }

        const finalHits = hitGroups.length === 1
          ? ledgerHits
          : mergeRecallHits(hitGroups, limit);
        if (input.trackUsage !== false && finalHits.length > 0) {
          recordMemoryRecallHits(projectPath, finalHits.map((hit) => hit.recordId), nowMs);
        }
        return finalHits;
      } catch (error) {
        if (input.signal?.aborted || isWorkspaceDeleting(workspaceKey)) {
          return [];
        }
        console.warn('[BotMemoryManager] Read-only recall failed (fail-open):', {
          botId,
          projectPath,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    },

    async readExternalDocument(input: ReadBotExternalDocumentInput) {
      const botId = assertNonEmptyBotId(input.botId);
      const uri = input.uri.trim();
      if (!uri) {
        throw new AppError('uri is required.', {
          code: 'INVALID_BOT_MEMORY_INPUT',
          statusCode: 400,
        });
      }

      const target = resolveTarget(botId);
      const projectPath = target?.projectPath ?? null;

      // Support reading the Bot's own `.bot/MEMORY.md` and `.bot/knowledge/<slug>.md` (or `memory-archive.md`)
      // directly without requiring an external QMD server.
      const normalizedLocal = uri.replace(/^bot:\/\//i, '').replace(/^\.\//, '');
      const isLocalMemoryUri = normalizedLocal === '.bot/MEMORY.md' || normalizedLocal === 'MEMORY.md';
      const looksLikeLocalBotMemory = /^bot:\/\//i.test(uri)
        || isLocalMemoryUri
        || normalizedLocal.startsWith('.bot/knowledge/')
        || normalizedLocal.startsWith('knowledge/');
      const localKnowledgeMatch = /^(?:\.bot\/)?knowledge\/([a-z0-9][a-z0-9-]{0,47})\.md$/.exec(normalizedLocal);
      if (looksLikeLocalBotMemory && !isLocalMemoryUri && !localKnowledgeMatch) {
        throw new AppError('Invalid workspace memory path.', {
          code: 'INVALID_BOT_MEMORY_INPUT',
          statusCode: 400,
        });
      }
      if (isLocalMemoryUri || localKnowledgeMatch) {
        if (!projectPath || !isExistingDirectory(projectPath)) {
          return null;
        }
        let targetFilePath: string | null = null;
        let canonicalUri = uri;
        if (isLocalMemoryUri) {
          targetFilePath = getBotMemoryFilePath(projectPath);
          canonicalUri = '.bot/MEMORY.md';
        } else if (localKnowledgeMatch?.[1]) {
          const slug = localKnowledgeMatch[1];
          if (slug !== 'memory-archive' && !isValidKnowledgeNoteSlug(slug)) {
            return null;
          }
          const knowledgeRoot = path.resolve(getBotKnowledgeDirPath(projectPath));
          const candidate = path.resolve(knowledgeRoot, `${slug}.md`);
          if (!candidate.startsWith(`${knowledgeRoot}${path.sep}`)) {
            return null;
          }
          targetFilePath = candidate;
          canonicalUri = `.bot/knowledge/${slug}.md`;
        }
        if (!targetFilePath || !fs.existsSync(targetFilePath)) {
          return null;
        }
        const stat = fs.lstatSync(targetFilePath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw new AppError('Invalid workspace memory path.', {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }
        const realProjectRoot = fs.realpathSync(projectPath);
        const realTargetPath = fs.realpathSync(targetFilePath);
        if (
          realTargetPath !== realProjectRoot
          && !realTargetPath.startsWith(`${realProjectRoot}${path.sep}`)
        ) {
          throw new AppError('Invalid workspace memory path.', {
            code: 'INVALID_BOT_MEMORY_INPUT',
            statusCode: 400,
          });
        }
        const raw = fs.readFileSync(realTargetPath, 'utf8');
        const allLines = raw.split(/\r?\n/);
        const fromLine = Math.max(1, Math.floor(input.fromLine ?? 1));
        const maxLines = Math.max(1, Math.min(300, Math.floor(input.maxLines ?? 200)));
        const maxChars = Math.max(256, Math.min(32_000, Math.floor(input.maxChars ?? 12_000)));
        const startIdx = fromLine - 1;
        if (startIdx >= allLines.length) {
          return {
            uri: canonicalUri,
            content: '',
            fromLine,
            returnedLines: 0,
            truncated: false,
          };
        }
        const selectedLines: string[] = [];
        let usedChars = 0;
        let truncated = false;
        for (let idx = startIdx; idx < allLines.length; idx += 1) {
          if (selectedLines.length >= maxLines) {
            truncated = true;
            break;
          }
          const line = allLines[idx] ?? '';
          const nextCost = usedChars + (selectedLines.length > 0 ? 1 : 0) + line.length;
          if (selectedLines.length === 0 && line.length > maxChars) {
            selectedLines.push(`${line.slice(0, maxChars - 1)}…`);
            truncated = true;
            break;
          }
          if (selectedLines.length > 0 && nextCost > maxChars) {
            truncated = true;
            break;
          }
          selectedLines.push(line);
          usedChars = nextCost;
        }
        return {
          uri: canonicalUri,
          title: extractFirstMarkdownHeading(raw),
          content: selectedLines.join('\n'),
          fromLine,
          returnedLines: selectedLines.length,
          truncated,
        };
      }

      const readableProviders = Array.from(externalProviders.values()).filter(
        (provider): provider is BotExternalMemoryProvider & Required<Pick<BotExternalMemoryProvider, 'readDocument'>> =>
          typeof provider.readDocument === 'function',
      );
      for (const provider of readableProviders) {
        const doc = await provider.readDocument(
          {
            uri,
            projectPath,
            fromLine: input.fromLine,
            maxLines: input.maxLines,
            maxChars: input.maxChars,
          },
          input.signal,
        );
        if (doc) {
          return doc;
        }
      }
      return null;
    },

    listRecords(botId, listOptions) {
      return withOptionalWorkspaceQueue(botId, { records: [], total: 0 }, async (currentTarget) => {
        if (currentTarget.status === 'active') {
          await reconcileWorkspaceMemoryFileUnlocked(botId, currentTarget);
        } else {
          await syncFromCursorUnlocked(currentTarget);
        }
        const listed = await workspaceIndex.listLedgerRecords(currentTarget.projectPath, listOptions);
        const stats = readMemoryUsageStats(currentTarget.projectPath);
        return {
          total: listed.total,
          records: listed.records.map((record) => {
            const stat = stats[record.recordId];
            return stat
              ? { ...record, recallCount: stat.recallCount, lastRecalledAtMs: stat.lastRecalledAtMs }
              : record;
          }),
        };
      });
    },

    async getExpiredRecordIds(
      botId: string,
      candidateIds: readonly string[],
      nowMs: number = Date.now(),
    ): Promise<Set<string>> {
      const safeId = assertNonEmptyBotId(botId);
      const target = resolveTarget(safeId);
      if (
        !target
        || !workspaceIndex.getExpiredRecordIds
        || candidateIds.length === 0
        || !isExistingDirectory(target.projectPath)
      ) {
        return new Set<string>();
      }
      try {
        if (await workspaceIndex.needsRebuild(target.projectPath)) {
          return new Set<string>();
        }
        return await workspaceIndex.getExpiredRecordIds(target.projectPath, candidateIds, nowMs);
      } catch (error) {
        console.warn('[BotMemoryManager] Failed to inspect expired memory IDs (fail-open):', {
          botId: safeId,
          error: error instanceof Error ? error.message : String(error),
        });
        return new Set<string>();
      }
    },

    async listRecentUserNegativeExamples(botId: string, limit = 8) {
      const safeId = assertNonEmptyBotId(botId);
      const target = resolveTarget(safeId);
      if (!target || !isExistingDirectory(target.projectPath)) {
        return [];
      }
      const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
      try {
        const batch = await readCommittedLedgerFromOffset(target.projectPath, 0, {
          truncateCorruptTail: false,
        });
        const activeNormalizedContents = new Set(
          foldActiveSemanticRecords(batch.records)
            .map((rec) => normalizeCompactDedupeText(stripLeadingMemoryDiaryDate(rec.content)))
            .filter(Boolean),
        );
        const upsertByRecordId = new Map<string, BotMemoryLedgerRecord>();
        const rejectedEvents: Array<{ targetId: string; rejectedAtMs: number }> = [];
        for (const rec of batch.records) {
          if (rec.op === 'upsert') {
            upsertByRecordId.set(rec.recordId, rec);
          } else if (
            rec.op === 'invalidate'
            && (rec.sourceType === 'user_direct' || rec.sourceType === 'undo')
          ) {
            const targetId = rec.targetRecordId ?? rec.recordId;
            if (targetId) {
              rejectedEvents.push({ targetId, rejectedAtMs: rec.recordedAtMs });
            }
          }
        }
        rejectedEvents.sort((left, right) => right.rejectedAtMs - left.rejectedAtMs);
        const examples: BotMemoryNegativeExample[] = [];
        const seenContent = new Set<string>();
        for (const evt of rejectedEvents) {
          const original = upsertByRecordId.get(evt.targetId);
          if (!original || original.tier !== 'semantic') {
            continue;
          }
          const content = original.content.trim();
          const compactKey = normalizeCompactDedupeText(stripLeadingMemoryDiaryDate(content));
          // Skip records whose content was subsequently restored/re-added as an active memory.
          if (!compactKey || activeNormalizedContents.has(compactKey)) {
            continue;
          }
          if (seenContent.has(compactKey)) {
            continue;
          }
          seenContent.add(compactKey);
          examples.push({
            content: content.slice(0, 200),
            category: original.category,
            ...(original.sourceType ? { sourceType: original.sourceType } : {}),
            rejectedAtMs: evt.rejectedAtMs,
          });
          if (examples.length >= safeLimit) {
            break;
          }
        }
        return examples;
      } catch (error) {
        console.warn('[BotMemoryManager] Unable to read recent user negative examples:', {
          botId: safeId,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    },

    syncFromCursor(botId: string) {
      return withOptionalWorkspaceQueue(
        botId,
        { appliedCount: 0, skippedDuplicateCount: 0, appliedOffset: 0, rebuilt: false },
        (currentTarget) => syncFromCursorUnlocked(currentTarget),
      );
    },

    syncWorkspaceIndex(botId: string) {
      return withOptionalWorkspaceQueue(botId, undefined, async (currentTarget) => {
        // When the derived index is missing or on a legacy schema, rebuild both ledger
        // records and Markdown chunks atomically instead of stamping an empty-ledger v5 DB.
        if (await workspaceIndex.needsRebuild(currentTarget.projectPath)) {
          await syncFromCursorUnlocked(currentTarget);
          return;
        }
        await workspaceIndex.syncWorkspace(currentTarget.projectPath);
      });
    },

    rebuildFromLedger(botId: string) {
      const safeId = assertNonEmptyBotId(botId);
      // Cancel any queued fire-and-forget reconcile triggered by an earlier read-only recall()
      // so it cannot invalidate ledger records from an intentionally wiped MEMORY.md.
      bgReconcileGenByBotId.set(safeId, (bgReconcileGenByBotId.get(safeId) ?? 0) + 1);
      return withRequiredWorkspaceQueue(safeId, false, async (workspaceTarget) => {
        const existingDoc = botWorkspaceStore.parseMemoryDocument(workspaceTarget.projectPath);
        if (existingDoc && existingDoc.bullets.length > 0 && workspaceTarget.status === 'active') {
          await reconcileWorkspaceMemoryFileUnlocked(safeId, workspaceTarget, {
            skipWorkspaceSync: true,
          });
        }
        return rebuildFromLedgerUnlocked(workspaceTarget, {
          restoreMemoryFile: true,
          stampReconciledSha: true,
        });
      });
    },

    runWorkspaceExclusive<T>(projectPath: string, task: () => Promise<T> | T): Promise<T> {
      const workspaceKey = path.resolve(projectPath);
      deletingWorkspaces.set(workspaceKey, (deletingWorkspaces.get(workspaceKey) ?? 0) + 1);
      return enqueueForWorkspace(workspaceKey, async () => {
        try {
          return await task();
        } finally {
          const remaining = (deletingWorkspaces.get(workspaceKey) ?? 1) - 1;
          if (remaining <= 0) {
            deletingWorkspaces.delete(workspaceKey);
          } else {
            deletingWorkspaces.set(workspaceKey, remaining);
          }
        }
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

    close(botId?: string, projectPath?: string): void {
      if (botId || projectPath) {
        const resolvedPath = projectPath?.trim()
          || (botId ? resolveWorkspaceTargetSafely(botMetaResolver, botId)?.projectPath : undefined)
          || (botId ? lastKnownProjectPathByBotId.get(botId) : undefined);
        if (botId) {
          closedBotIds.add(botId);
          mirroredExternalOpsByBot.delete(botId);
          lastKnownProjectPathByBotId.delete(botId);
          for (const provider of externalProviders.values()) {
            provider.close?.(botId);
          }
        }
        if (resolvedPath) {
          flushMemoryUsageStats(resolvedPath);
          pendingExternalSyncNotificationByWorkspace.delete(path.resolve(resolvedPath));
          workspaceIndex.close(resolvedPath);
        }
        return;
      }
      disposed = true;
      flushMemoryUsageStats();
      mirroredExternalOpsByBot.clear();
      lastKnownProjectPathByBotId.clear();
      pendingExternalSyncNotificationByWorkspace.clear();
      workspaceIndex.close();
      for (const provider of externalProviders.values()) {
        provider.close?.();
      }
    },
  };
}

/**
 * Default singleton Bot memory manager backed by each workspace's `.bot/` directory.
 * Consumed by `bots.service.ts`, `bots.routes.ts`, `bots-mcp.routes.ts`, and `bots-runtime.service.ts`.
 */
export const botMemoryManager: BotMemoryManager = createBotMemoryManager();

function sanitizeExternalUrlForDisplay(rawUrl: string | null): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return rawUrl.replace(/\/\/[^/@]+@/, '//').replace(/[?#].*$/, '');
  }
}

/**
 * Returns a secret-masked read-only overview of the QMD provider configured via `CLOUDCLI_BOT_QMD_*`.
 * Consumed by `bots.routes.ts` and tests.
 */
export function getBotExternalMemoryStatus(): BotExternalMemoryStatusView {
  const qmdConfig = readEnvQmdExternalMemoryConfig();

  return {
    qmd: {
      configured: Boolean(qmdConfig.baseUrl),
      url: sanitizeExternalUrlForDisplay(qmdConfig.baseUrl),
      collections: qmdConfig.collections,
      searchMode: qmdConfig.searchMode,
      timeoutMs: qmdConfig.timeoutMs,
      hasApiKey: qmdConfig.hasApiKey,
    },
  };
}

/**
 * Runs a lightweight live connectivity probe against the configured QMD provider.
 * Consumed by `bots.routes.ts` and tests.
 */
export async function testBotExternalMemoryConnection(): Promise<TestBotExternalMemoryResult> {
  const startedAt = Date.now();
  const qmdProvider = createEnvQmdExternalMemoryProvider({ throwOnError: true });
  if (qmdProvider) {
    try {
      const hits = await qmdProvider.recall({
        botId: '__health_probe__',
        projectPath: process.cwd(),
        query: 'health check',
        tiers: ['semantic'],
        limit: 1,
        nowMs: startedAt,
      });
      return {
        ok: true,
        provider: 'qmd',
        latencyMs: Math.max(0, Date.now() - startedAt),
        hitsCount: hits.length,
      };
    } catch (error) {
      return {
        ok: false,
        provider: 'qmd',
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      qmdProvider.close?.();
    }
  }

  return {
    ok: false,
    provider: 'none',
    latencyMs: 0,
    error: '未配置 QMD（CLOUDCLI_BOT_QMD_URL 为空）。',
  };
}
