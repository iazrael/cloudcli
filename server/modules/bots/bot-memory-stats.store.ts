/**
 * Workspace-scoped recall activity store (`<workspace>/.bot/memory-stats.json`).
 *
 * Tracks per-record `recallCount` and `lastRecalledAtMs` independently of the derived
 * `.bot/index.db` so rebuilding the SQLite index never erases memory usage telemetry.
 * Writes are micro-batched in memory with a short debounce so interactive recall stays
 * non-blocking.
 *
 * Consumers: `bot-memory-manager.service.ts`, `bot-memory-dream.service.ts`, and tests.
 */

import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteUtf8 } from '@/shared/index.js';
import { getErrorCode, isExistingDirectory } from '@/shared/utils.js';

import { ensureGitExcludeForBotDir } from './bot-workspace.store.js';

const BOT_DIR_NAME = '.bot';
const STATS_FILENAME = 'memory-stats.json';
const MAX_TRACKED_RECORDS = 2_000;
const FLUSH_DEBOUNCE_MS = 500;

type BotMemoryUsageStat = {
  recallCount: number;
  lastRecalledAtMs: number;
};

type PersistedStatsPayload = {
  version: 1;
  records: Record<string, BotMemoryUsageStat>;
};

type PendingWorkspaceStats = {
  projectPath: string;
  deltas: Map<string, { count: number; lastRecalledAtMs: number }>;
  timer: ReturnType<typeof setTimeout> | null;
};

const pendingByWorkspaceKey = new Map<string, PendingWorkspaceStats>();

function getBotMemoryStatsPath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, STATS_FILENAME);
}

function isTrackableLedgerRecordId(recordId: string): boolean {
  const trimmed = recordId.trim();
  if (!trimmed) {
    return false;
  }
  return !trimmed.startsWith('md:') && !trimmed.startsWith('qmd:') && !trimmed.startsWith('ext:');
}

function readDiskStats(projectPath: string): Record<string, BotMemoryUsageStat> {
  const filePath = getBotMemoryStatsPath(projectPath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return {};
    }
    console.warn('[BotMemoryStats] Failed to read stats file:', {
      projectPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    console.warn('[BotMemoryStats] Corrupted stats JSON; resetting view:', { projectPath });
    return {};
  }

  const rawRecords = (parsed as { records?: unknown })?.records;
  if (!rawRecords || typeof rawRecords !== 'object' || Array.isArray(rawRecords)) {
    return {};
  }
  const result: Record<string, BotMemoryUsageStat> = {};
  for (const [recordId, rawEntry] of Object.entries(rawRecords as Record<string, unknown>)) {
    if (!isTrackableLedgerRecordId(recordId) || !rawEntry || typeof rawEntry !== 'object') {
      continue;
    }
    const obj = rawEntry as Record<string, unknown>;
    const recallCount = typeof obj.recallCount === 'number' && Number.isFinite(obj.recallCount) && obj.recallCount > 0
      ? Math.floor(obj.recallCount)
      : 0;
    const lastRecalledAtMs = typeof obj.lastRecalledAtMs === 'number' && Number.isFinite(obj.lastRecalledAtMs) && obj.lastRecalledAtMs > 0
      ? Math.floor(obj.lastRecalledAtMs)
      : 0;
    if (recallCount > 0) {
      result[recordId] = { recallCount, lastRecalledAtMs };
    }
  }
  return result;
}

function pruneStatsMap(records: Record<string, BotMemoryUsageStat>): Record<string, BotMemoryUsageStat> {
  const entries = Object.entries(records);
  if (entries.length <= MAX_TRACKED_RECORDS) {
    return records;
  }
  entries.sort((left, right) => right[1].lastRecalledAtMs - left[1].lastRecalledAtMs);
  return Object.fromEntries(entries.slice(0, MAX_TRACKED_RECORDS));
}

function flushWorkspacePending(workspaceKey: string): void {
  const entry = pendingByWorkspaceKey.get(workspaceKey);
  if (!entry) {
    return;
  }
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  pendingByWorkspaceKey.delete(workspaceKey);

  if (entry.deltas.size === 0 || !isExistingDirectory(entry.projectPath)) {
    return;
  }
  try {
    const merged = readDiskStats(entry.projectPath);
    for (const [recordId, delta] of entry.deltas.entries()) {
      const existing = merged[recordId];
      merged[recordId] = {
        recallCount: (existing?.recallCount ?? 0) + delta.count,
        lastRecalledAtMs: Math.max(existing?.lastRecalledAtMs ?? 0, delta.lastRecalledAtMs),
      };
    }
    const payload: PersistedStatsPayload = {
      version: 1,
      records: pruneStatsMap(merged),
    };
    ensureGitExcludeForBotDir(entry.projectPath);
    atomicWriteUtf8(getBotMemoryStatsPath(entry.projectPath), `${JSON.stringify(payload, null, 2)}\n`);
  } catch (error) {
    console.warn('[BotMemoryStats] Failed to flush recall stats (fail-open):', {
      projectPath: entry.projectPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Reads merged (disk + pending in-memory) recall usage stats for a Bot workspace.
 * Consumed by `bot-memory-manager.service.ts`, `bot-memory-dream.service.ts`,
 * `markdown-hybrid-index.service.ts`, and tests.
 */
export function readMemoryUsageStats(projectPath: string): Record<string, BotMemoryUsageStat> {
  const merged = readDiskStats(projectPath);
  const key = path.resolve(projectPath);
  const pending = pendingByWorkspaceKey.get(key);
  if (pending) {
    for (const [recordId, delta] of pending.deltas.entries()) {
      const existing = merged[recordId];
      merged[recordId] = {
        recallCount: (existing?.recallCount ?? 0) + delta.count,
        lastRecalledAtMs: Math.max(existing?.lastRecalledAtMs ?? 0, delta.lastRecalledAtMs),
      };
    }
  }
  return merged;
}

/**
 * Queues non-blocking recall hit increments for the given ledger `recordId`s.
 * Derived Markdown (`md:`) and external (`qmd:` / `ext:`) IDs are ignored.
 * Consumed by `bot-memory-manager.service.ts` and tests.
 */
export function recordMemoryRecallHits(
  projectPath: string,
  recordIds: readonly string[],
  nowMs: number = Date.now(),
): void {
  const uniqueIds = Array.from(
    new Set(recordIds.map((id) => id.trim()).filter(isTrackableLedgerRecordId)),
  );
  if (uniqueIds.length === 0) {
    return;
  }
  const key = path.resolve(projectPath);
  let entry = pendingByWorkspaceKey.get(key);
  if (!entry) {
    entry = {
      projectPath,
      deltas: new Map(),
      timer: null,
    };
    pendingByWorkspaceKey.set(key, entry);
  }
  for (const recordId of uniqueIds) {
    const prev = entry.deltas.get(recordId);
    entry.deltas.set(recordId, {
      count: (prev?.count ?? 0) + 1,
      lastRecalledAtMs: Math.max(prev?.lastRecalledAtMs ?? 0, nowMs),
    });
  }
  if (!entry.timer) {
    entry.timer = setTimeout(() => {
      flushWorkspacePending(key);
    }, FLUSH_DEBOUNCE_MS);
    entry.timer.unref?.();
  }
}

/**
 * Immediately flushes pending recall stats to disk for one workspace or all workspaces.
 * Consumed by `bot-memory-manager.service.ts` (close/shutdown) and tests.
 */
export function flushMemoryUsageStats(projectPath?: string): void {
  if (projectPath) {
    flushWorkspacePending(path.resolve(projectPath));
    return;
  }
  for (const key of Array.from(pendingByWorkspaceKey.keys())) {
    flushWorkspacePending(key);
  }
}
