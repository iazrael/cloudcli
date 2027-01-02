/**
 * Workspace-scoped staging pool (`<workspace>/.bot/memory-candidates.json`) for incoming
 * Bot memory candidates awaiting cross-session rehearsal (`seenCount >= 2`), dreaming review,
 * or explicit user promotion.
 *
 * Keeps `.bot/MEMORY.md` and `.bot/ledger.jsonl` free of unverified single-turn noise while
 * preserving workspace self-containment and atomic persistence.
 *
 * Consumers: `bot-memory-manager.service.ts`, `bots-mcp.routes.ts`,
 * `bot-auto-consolidator.service.ts`, `bot-memory-dream.service.ts`, `bots.service.ts`, and tests.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteUtf8 } from '@/shared/index.js';
import type {
  BotMemoryCandidateRecord,
  BotMemoryCategory,
  BotMemorySourceType,
} from '@/shared/types.js';
import { getErrorCode } from '@/shared/utils.js';

import {
  isBotMemoryExpired,
  normalizeBotMemorySlotKey,
  parseBotMemoryValidUntilMs,
} from './bot-memory-gate.js';
import { ensureGitExcludeForBotDir } from './bot-workspace.store.js';

const BOT_DIR_NAME = '.bot';
const CANDIDATES_FILENAME = 'memory-candidates.json';
const MAX_CANDIDATES_PER_BOT = 50;
const MAX_CANDIDATE_CONTENT_CHARS = 600;
const MAX_CANDIDATE_TAGS = 12;
const MAX_CANDIDATE_SESSION_IDS = 12;
const SIMILARITY_MERGE_THRESHOLD = 0.72;

/**
 * Default retention TTL (14 days) for unpromoted memory candidates.
 * Consumed by `bot-memory-candidates.store.ts` and `bot-memory-gate-and-dream.test.ts`.
 */
export const DEFAULT_MEMORY_CANDIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const MEMORY_CANDIDATE_AUTO_PROMOTE_SESSIONS = 2;

type PersistedCandidatesPayload = {
  version: 1;
  candidates: BotMemoryCandidateRecord[];
};

const VALID_CATEGORIES = new Set<BotMemoryCategory>([
  'observation',
  'experience',
  'decision',
  'preference',
]);

const VALID_SOURCE_TYPES = new Set<BotMemorySourceType>([
  'user_direct',
  'mcp_agent',
  'auto_consolidator',
  'dream',
  'workspace_edit',
  'agenda_resolution',
  'candidate_promotion',
  'undo',
]);

function getBotMemoryCandidatesPath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, CANDIDATES_FILENAME);
}

function normalizeCompactForMatch(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[-*]\s+/gm, '')
    .toLowerCase()
    .replace(/[\s\p{P}`~]/gu, '');
}

function computeBigramDice(left: string, right: string): number {
  if (left.length < 2 || right.length < 2) {
    return left === right ? 1 : 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i + 1 < left.length; i += 1) {
    const bg = left.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i + 1 < right.length; i += 1) {
    const bg = right.slice(i, i + 2);
    const current = counts.get(bg) ?? 0;
    if (current > 0) {
      overlap += 1;
      counts.set(bg, current - 1);
    }
  }
  return (2 * overlap) / ((left.length - 1) + (right.length - 1));
}

function isNearDuplicateCandidate(leftContent: string, rightContent: string): boolean {
  const left = normalizeCompactForMatch(leftContent);
  const right = normalizeCompactForMatch(rightContent);
  if (!left || !right) {
    return false;
  }
  if (left === right) {
    return true;
  }
  const shorter = Math.min(left.length, right.length);
  if (shorter >= 14 && (left.includes(right) || right.includes(left))) {
    return true;
  }
  return shorter >= 8 && computeBigramDice(left, right) >= SIMILARITY_MERGE_THRESHOLD;
}

function sanitizeCandidate(raw: unknown): BotMemoryCandidateRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const content = typeof obj.content === 'string' ? obj.content.trim().slice(0, MAX_CANDIDATE_CONTENT_CHARS) : '';
  const category = typeof obj.category === 'string' && VALID_CATEGORIES.has(obj.category as BotMemoryCategory)
    ? (obj.category as BotMemoryCategory)
    : null;
  const sourceType = typeof obj.sourceType === 'string' && VALID_SOURCE_TYPES.has(obj.sourceType as BotMemorySourceType)
    ? (obj.sourceType as BotMemorySourceType)
    : 'auto_consolidator';
  if (!id || !content || !category) {
    return null;
  }
  const rawImp = typeof obj.importance === 'number' && Number.isInteger(obj.importance) ? obj.importance : 4;
  const importance = Math.max(1, Math.min(5, rawImp)) as 1 | 2 | 3 | 4 | 5;
  const tags = Array.isArray(obj.tags)
    ? obj.tags
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().slice(0, 64))
      .slice(0, MAX_CANDIDATE_TAGS)
    : [];
  const sessionIds = Array.isArray(obj.sessionIds)
    ? Array.from(
      new Set(
        obj.sessionIds
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim()),
      ),
    ).slice(0, MAX_CANDIDATE_SESSION_IDS)
    : [];
  const sourceSessionId = typeof obj.sourceSessionId === 'string' && obj.sourceSessionId.trim()
    ? obj.sourceSessionId.trim()
    : undefined;
  const evidenceNote = typeof obj.evidenceNote === 'string' && obj.evidenceNote.trim()
    ? obj.evidenceNote.trim().slice(0, 512)
    : undefined;
  const parsedSlotKey = normalizeBotMemorySlotKey(obj.slotKey);
  const slotKey = typeof parsedSlotKey === 'string' ? parsedSlotKey : undefined;
  const parsedValidUntilMs = parseBotMemoryValidUntilMs(obj.validUntilMs);
  const validUntilMs = typeof parsedValidUntilMs === 'number' ? parsedValidUntilMs : undefined;
  const firstSeenAtMs = typeof obj.firstSeenAtMs === 'number' && Number.isFinite(obj.firstSeenAtMs)
    ? obj.firstSeenAtMs
    : Date.now();
  const lastSeenAtMs = typeof obj.lastSeenAtMs === 'number' && Number.isFinite(obj.lastSeenAtMs)
    ? obj.lastSeenAtMs
    : firstSeenAtMs;
  const expiresAtMs = typeof obj.expiresAtMs === 'number' && Number.isFinite(obj.expiresAtMs)
    ? obj.expiresAtMs
    : lastSeenAtMs + DEFAULT_MEMORY_CANDIDATE_TTL_MS;
  const seenCount = typeof obj.seenCount === 'number' && Number.isInteger(obj.seenCount) && obj.seenCount >= 1
    ? obj.seenCount
    : Math.max(1, sessionIds.length);

  return {
    id,
    content,
    category,
    importance,
    tags,
    sourceType,
    ...(sourceSessionId ? { sourceSessionId } : {}),
    sessionIds,
    ...(evidenceNote ? { evidenceNote } : {}),
    ...(slotKey ? { slotKey } : {}),
    ...(validUntilMs !== undefined ? { validUntilMs } : {}),
    seenCount,
    firstSeenAtMs,
    lastSeenAtMs,
    expiresAtMs,
  };
}

function readRawCandidates(projectPath: string, nowMs: number): {
  active: BotMemoryCandidateRecord[];
  prunedExpired: boolean;
} {
  const filePath = getBotMemoryCandidatesPath(projectPath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return { active: [], prunedExpired: false };
    }
    console.warn('[BotMemoryCandidates] Failed to read candidates file:', {
      projectPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { active: [], prunedExpired: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    console.warn('[BotMemoryCandidates] Corrupted candidates JSON; treating as empty:', { projectPath });
    return { active: [], prunedExpired: false };
  }

  const rawList = Array.isArray((parsed as { candidates?: unknown })?.candidates)
    ? ((parsed as { candidates: unknown[] }).candidates)
    : [];

  const active: BotMemoryCandidateRecord[] = [];
  let prunedExpired = false;
  for (const item of rawList) {
    const clean = sanitizeCandidate(item);
    if (!clean) {
      prunedExpired = true;
      continue;
    }
    if (clean.expiresAtMs <= nowMs || isBotMemoryExpired(clean.validUntilMs, nowMs)) {
      prunedExpired = true;
      continue;
    }
    active.push(clean);
  }
  return { active, prunedExpired };
}

function writeCandidates(projectPath: string, candidates: BotMemoryCandidateRecord[]): void {
  const filePath = getBotMemoryCandidatesPath(projectPath);
  ensureGitExcludeForBotDir(projectPath);
  const payload: PersistedCandidatesPayload = {
    version: 1,
    candidates,
  };
  atomicWriteUtf8(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

function sortCandidatesForDisplay(list: BotMemoryCandidateRecord[]): BotMemoryCandidateRecord[] {
  return [...list].sort(
    (left, right) => right.seenCount - left.seenCount || right.lastSeenAtMs - left.lastSeenAtMs,
  );
}

/**
 * Lists active (non-expired) memory candidates for a workspace, lazily pruning expired entries.
 * Consumed by `bot-memory-dream.service.ts`, `bots.service.ts`, and tests.
 */
export function listMemoryCandidates(
  projectPath: string,
  nowMs: number = Date.now(),
): BotMemoryCandidateRecord[] {
  const { active, prunedExpired } = readRawCandidates(projectPath, nowMs);
  if (prunedExpired) {
    try {
      writeCandidates(projectPath, active);
    } catch (error) {
      console.warn('[BotMemoryCandidates] Failed to prune expired candidates:', {
        projectPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return sortCandidatesForDisplay(active);
}

/**
 * Looks up a single active memory candidate by ID.
 * Consumed by `bots.service.ts` and tests.
 */
export function getMemoryCandidateById(
  projectPath: string,
  candidateId: string,
  nowMs: number = Date.now(),
): BotMemoryCandidateRecord | null {
  const trimmed = candidateId.trim();
  if (!trimmed) {
    return null;
  }
  const list = listMemoryCandidates(projectPath, nowMs);
  return list.find((entry) => entry.id === trimmed) ?? null;
}

/**
 * Records a new observation in the candidate staging pool or merges it into a matching existing
 * candidate. When the same candidate has been observed across at least
 * `MEMORY_CANDIDATE_AUTO_PROMOTE_SESSIONS` distinct sessions, returns `shouldAutoPromote: true`
 * so the caller can promote it into `.bot/ledger.jsonl` and remove it from staging.
 *
 * Consumed by `bots-mcp.routes.ts`, `bot-auto-consolidator.service.ts`, and tests.
 */
export function observeMemoryCandidate(
  projectPath: string,
  input: {
    content: string;
    category: BotMemoryCategory;
    importance?: number;
    tags?: string[];
    sourceType: BotMemorySourceType;
    sourceSessionId?: string;
    evidenceNote?: string;
    slotKey?: string;
    validUntilMs?: number;
    ttlMs?: number;
  },
  nowMs: number = Date.now(),
): {
  candidate: BotMemoryCandidateRecord;
  merged: boolean;
  shouldAutoPromote: boolean;
} | null {
  const content = input.content.trim().slice(0, MAX_CANDIDATE_CONTENT_CHARS);
  const ttlMs = Math.max(60_000, input.ttlMs ?? DEFAULT_MEMORY_CANDIDATE_TTL_MS);
  const sessionId = input.sourceSessionId?.trim() || undefined;
  const importance = Math.max(1, Math.min(5, Math.round(input.importance ?? 4))) as 1 | 2 | 3 | 4 | 5;
  const incomingTags = Array.from(
    new Set(
      (input.tags ?? [])
        .map((tag) => tag.trim().slice(0, 64))
        .filter(Boolean),
    ),
  ).slice(0, MAX_CANDIDATE_TAGS);

  const normalizedSlotKey = normalizeBotMemorySlotKey(input.slotKey);
  const slotKey = typeof normalizedSlotKey === 'string' ? normalizedSlotKey : undefined;
  const parsedValidUntilMs = parseBotMemoryValidUntilMs(input.validUntilMs);
  if (typeof parsedValidUntilMs === 'number' && isBotMemoryExpired(parsedValidUntilMs, nowMs)) {
    return null;
  }
  const validUntilMs = typeof parsedValidUntilMs === 'number' ? parsedValidUntilMs : undefined;

  const effectiveExpiresAtMs = validUntilMs !== undefined
    ? Math.min(nowMs + ttlMs, validUntilMs)
    : nowMs + ttlMs;

  const { active } = readRawCandidates(projectPath, nowMs);
  const matchIdx = active.findIndex(
    (entry) => (slotKey && entry.slotKey === slotKey) || isNearDuplicateCandidate(entry.content, content),
  );

  if (matchIdx !== -1) {
    const existing = active[matchIdx]!;
    const isSlotValueChange = Boolean(
      slotKey
      && existing.slotKey === slotKey
      && !isNearDuplicateCandidate(existing.content, content),
    );
    if (isSlotValueChange) {
      const replaced: BotMemoryCandidateRecord = {
        id: existing.id,
        content,
        category: input.category,
        importance,
        tags: incomingTags,
        sourceType: input.sourceType,
        ...(sessionId ? { sourceSessionId: sessionId } : {}),
        sessionIds: sessionId ? [sessionId] : [],
        ...(input.evidenceNote?.trim()
          ? { evidenceNote: input.evidenceNote.trim().slice(0, 512) }
          : {}),
        slotKey,
        ...(validUntilMs !== undefined ? { validUntilMs } : {}),
        seenCount: 1,
        firstSeenAtMs: nowMs,
        lastSeenAtMs: nowMs,
        expiresAtMs: effectiveExpiresAtMs,
      };
      active[matchIdx] = replaced;
      writeCandidates(projectPath, active);
      return {
        candidate: replaced,
        merged: true,
        shouldAutoPromote: false,
      };
    }

    const nextSessionIds = [...existing.sessionIds];
    let addedDistinctSession = false;
    if (sessionId && !nextSessionIds.includes(sessionId)) {
      nextSessionIds.push(sessionId);
      addedDistinctSession = true;
    }
    const mergedTags = Array.from(new Set([...existing.tags, ...incomingTags])).slice(0, MAX_CANDIDATE_TAGS);
    const mergedValidUntilMs = validUntilMs ?? existing.validUntilMs;
    const mergedExpiresAtMs = mergedValidUntilMs !== undefined
      ? Math.min(nowMs + ttlMs, mergedValidUntilMs)
      : nowMs + ttlMs;
    const updated: BotMemoryCandidateRecord = {
      ...existing,
      // Prefer the richer/newer phrasing when lengths are comparable or longer.
      content: content.length >= existing.content.length ? content : existing.content,
      importance: Math.max(existing.importance, importance) as 1 | 2 | 3 | 4 | 5,
      tags: mergedTags,
      ...(sessionId ? { sourceSessionId: sessionId } : {}),
      sessionIds: nextSessionIds.slice(-MAX_CANDIDATE_SESSION_IDS),
      ...(input.evidenceNote?.trim()
        ? { evidenceNote: input.evidenceNote.trim().slice(0, 512) }
        : {}),
      ...(slotKey ? { slotKey } : {}),
      ...(mergedValidUntilMs !== undefined ? { validUntilMs: mergedValidUntilMs } : {}),
      seenCount: addedDistinctSession ? existing.seenCount + 1 : existing.seenCount,
      lastSeenAtMs: nowMs,
      expiresAtMs: mergedExpiresAtMs,
    };
    active[matchIdx] = updated;
    writeCandidates(projectPath, active);
    const shouldAutoPromote = updated.sessionIds.length >= MEMORY_CANDIDATE_AUTO_PROMOTE_SESSIONS;
    return {
      candidate: updated,
      merged: true,
      shouldAutoPromote,
    };
  }

  const created: BotMemoryCandidateRecord = {
    id: `cand_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    content,
    category: input.category,
    importance,
    tags: incomingTags,
    sourceType: input.sourceType,
    ...(sessionId ? { sourceSessionId: sessionId } : {}),
    sessionIds: sessionId ? [sessionId] : [],
    ...(input.evidenceNote?.trim() ? { evidenceNote: input.evidenceNote.trim().slice(0, 512) } : {}),
    ...(slotKey ? { slotKey } : {}),
    ...(validUntilMs !== undefined ? { validUntilMs } : {}),
    seenCount: 1,
    firstSeenAtMs: nowMs,
    lastSeenAtMs: nowMs,
    expiresAtMs: effectiveExpiresAtMs,
  };

  active.push(created);
  if (active.length > MAX_CANDIDATES_PER_BOT) {
    // Evict lowest-rehearsal oldest candidates first.
    active.sort((left, right) => left.seenCount - right.seenCount || left.lastSeenAtMs - right.lastSeenAtMs);
    active.splice(0, active.length - MAX_CANDIDATES_PER_BOT);
  }
  writeCandidates(projectPath, active);
  return {
    candidate: created,
    merged: false,
    shouldAutoPromote: false,
  };
}

/**
 * Removes one or more candidate records by ID (after promotion, dismissal, or dreaming review).
 * Returns the number of actually removed entries.
 * Consumed by `bots.service.ts`, `bots-mcp.routes.ts`, `bot-auto-consolidator.service.ts`,
 * `bot-memory-dream.service.ts`, and tests.
 */
export function removeMemoryCandidates(
  projectPath: string,
  candidateIds: readonly string[],
  nowMs: number = Date.now(),
): number {
  const targetSet = new Set(candidateIds.map((id) => id.trim()).filter(Boolean));
  if (targetSet.size === 0) {
    return 0;
  }
  const { active } = readRawCandidates(projectPath, nowMs);
  const remaining = active.filter((entry) => !targetSet.has(entry.id));
  const removed = active.length - remaining.length;
  if (removed > 0) {
    writeCandidates(projectPath, remaining);
  }
  return removed;
}
