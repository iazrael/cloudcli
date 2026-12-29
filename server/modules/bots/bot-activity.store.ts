/**
 * Unified workspace activity log store (`<projectPath>/.bot/activity.jsonl`) for Bot
 * background behaviors (dreaming, incremental consolidation, autonomous agenda checks,
 * cold memory archiving) merged with bound `scheduled_job_runs` when queried by the UI.
 *
 * Consumers: `bot-memory-dream.service.ts`, `bot-auto-consolidator.service.ts`,
 * `bot-agenda.service.ts`, `bot-memory-manager.service.ts`, `bots.routes.ts`, and tests.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { scheduledJobsDb } from '@/modules/database/index.js';
import type {
  BotActivityEntry,
  BotActivityListResponse,
  BotActivityStatus,
  BotActivitySummary,
  BotActivityType,
  BotActivityUsage,
} from '@/shared/types.js';
import { atomicWriteUtf8 } from '@/shared/index.js';
import { AppError, isExistingDirectory } from '@/shared/utils.js';

import { ensureGitExcludeForBotDir } from './bot-workspace.store.js';
import { botsService } from './bots.service.js';

const ACTIVITY_FILENAME = 'activity.jsonl';
const MAX_STORED_ACTIVITY_ENTRIES = 200;

const STRING_ARRAY_DETAIL_KEYS = new Set([
  'upsertedNotes',
  'cleanedEpisodes',
  'upsertedFacts',
  'deletedNotes',
  'items',
]);

const VALID_TYPES: ReadonlySet<string> = new Set([
  'dream',
  'consolidation',
  'agenda_check',
  'title_generation',
  'archive',
  'scheduled_job',
]);

const SUMMARY_WINDOW_DAYS = 7;

function readNonNegativeFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function sanitizeActivityUsage(raw: unknown): BotActivityUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const inputTokens = readNonNegativeFinite(source.inputTokens);
  const outputTokens = readNonNegativeFinite(source.outputTokens);
  const cacheReadTokens = readNonNegativeFinite(source.cacheReadTokens);
  const totalTokens = readNonNegativeFinite(source.totalTokens);
  const costUsd = readNonNegativeFinite(source.costUsd);
  if (
    inputTokens === null
    && outputTokens === null
    && cacheReadTokens === null
    && totalTokens === null
    && costUsd === null
  ) {
    return null;
  }
  return {
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
    ...(totalTokens !== null ? { totalTokens } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
  };
}

function buildActivitySummary(entries: BotActivityEntry[], nowMs = Date.now()): BotActivitySummary {
  const cutoffMs = nowMs - SUMMARY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const byType: BotActivitySummary['byType'] = {};
  let totalRuns = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  for (const entry of entries) {
    if (entry.atMs < cutoffMs) {
      continue;
    }
    const tokens = readNonNegativeFinite(entry.usage?.totalTokens) ?? 0;
    const cost = readNonNegativeFinite(entry.usage?.costUsd) ?? 0;
    totalRuns += 1;
    totalTokens += tokens;
    totalCostUsd += cost;
    const bucket = byType[entry.type] ?? { runs: 0, totalTokens: 0, costUsd: 0 };
    bucket.runs += 1;
    bucket.totalTokens += tokens;
    bucket.costUsd += cost;
    byType[entry.type] = bucket;
  }
  return {
    windowDays: SUMMARY_WINDOW_DAYS,
    totalRuns,
    totalTokens,
    totalCostUsd,
    byType,
  };
}

const VALID_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'completed',
  'skipped',
  'preempted',
  'failed',
]);

function assertSafeActivityFilePath(projectPath: string): string {
  const botDir = path.join(projectPath, '.bot');
  if (fs.lstatSync(botDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link in Bot activity path: ${botDir}`);
  }
  const filePath = path.join(botDir, ACTIVITY_FILENAME);
  if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link in Bot activity path: ${filePath}`);
  }
  return filePath;
}

function sanitizeActivityDetails(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (STRING_ARRAY_DETAIL_KEYS.has(key)) {
      if (Array.isArray(value)) {
        cleaned[key] = value.filter((item): item is string => typeof item === 'string');
      }
      continue;
    }
    if (key === 'backupDir') {
      if (typeof value === 'string' || value === null) {
        cleaned[key] = value;
      }
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

function parseActivityLine(line: string): BotActivityEntry | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.id !== 'string'
      || typeof parsed.botId !== 'string'
      || typeof parsed.type !== 'string'
      || !VALID_TYPES.has(parsed.type)
      || typeof parsed.status !== 'string'
      || !VALID_STATUSES.has(parsed.status)
      || typeof parsed.trigger !== 'string'
      || typeof parsed.atMs !== 'number'
      || typeof parsed.summary !== 'string'
    ) {
      return null;
    }
    return {
      id: parsed.id,
      botId: parsed.botId,
      type: parsed.type as BotActivityType,
      status: parsed.status as BotActivityStatus,
      trigger: parsed.trigger,
      atMs: parsed.atMs,
      durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : null,
      provider: typeof parsed.provider === 'string' ? parsed.provider : null,
      model: typeof parsed.model === 'string' ? parsed.model : null,
      summary: parsed.summary,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
      error: typeof parsed.error === 'string' ? parsed.error : null,
      usage: sanitizeActivityUsage(parsed.usage),
      details: sanitizeActivityDetails(parsed.details),
    };
  } catch {
    return null;
  }
}

function readWorkspaceBotActivitiesStrict(projectPath: string): BotActivityEntry[] {
  const filePath = assertSafeActivityFilePath(projectPath);
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    return [];
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Bot activity path is not a regular file: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const entries: BotActivityEntry[] = [];
  let corruptedLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const parsed = parseActivityLine(line);
    if (parsed) {
      entries.push(parsed);
    } else {
      corruptedLines += 1;
    }
  }
  if (corruptedLines > 0) {
    console.warn('[BotActivity] Encountered malformed lines while reading activity log:', {
      filePath,
      corruptedLines,
    });
  }
  entries.sort((a, b) => b.atMs - a.atMs);
  return entries;
}

function readWorkspaceBotActivities(projectPath: string): BotActivityEntry[] {
  if (!isExistingDirectory(projectPath)) {
    return [];
  }
  try {
    return readWorkspaceBotActivitiesStrict(projectPath);
  } catch (error) {
    console.warn('[BotActivity] Failed to read activity log:', {
      projectPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Appends a background activity entry into `<projectPath>/.bot/activity.jsonl`, pruning older
 * entries beyond `MAX_STORED_ACTIVITY_ENTRIES` (200). Failures are logged and swallowed so
 * observability never aborts primary memory or agenda mutations.
 * Consumed by `bot-memory-dream.service.ts`, `bot-auto-consolidator.service.ts`,
 * `bot-agenda.service.ts`, `bot-memory-manager.service.ts`, and tests.
 */
export function appendBotActivity(
  projectPath: string,
  input: Omit<BotActivityEntry, 'id' | 'atMs'> & { id?: string; atMs?: number },
): BotActivityEntry | null {
  if (!isExistingDirectory(projectPath)) {
    return null;
  }
  const entry: BotActivityEntry = {
    id: input.id?.trim() || randomUUID(),
    botId: input.botId,
    type: input.type,
    status: input.status,
    trigger: input.trigger,
    atMs: typeof input.atMs === 'number' && Number.isFinite(input.atMs) ? Math.round(input.atMs) : Date.now(),
    durationMs: typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : null,
    provider: input.provider ?? null,
    model: input.model ?? null,
    summary: input.summary.trim().slice(0, 400),
    sessionId: input.sessionId ?? null,
    error: input.error ? input.error.trim().slice(0, 400) : null,
    usage: sanitizeActivityUsage(input.usage),
    details: input.details ?? null,
  };

  try {
    ensureGitExcludeForBotDir(projectPath);
    const filePath = assertSafeActivityFilePath(projectPath);
    const existing = readWorkspaceBotActivitiesStrict(projectPath);
    const combined = [entry, ...existing]
      .sort((a, b) => b.atMs - a.atMs)
      .slice(0, MAX_STORED_ACTIVITY_ENTRIES);
    const lines = combined
      .slice()
      .reverse()
      .map((item) => JSON.stringify(item))
      .join('\n');
    atomicWriteUtf8(filePath, `${lines}\n`);
    return entry;
  } catch (error) {
    console.warn('[BotActivity] Failed to persist activity entry:', {
      projectPath,
      type: entry.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function mapScheduledRunStatus(status: string): BotActivityStatus {
  if (status === 'running') {
    return 'running';
  }
  if (status === 'succeeded' || status === 'completed') {
    return 'completed';
  }
  if (status === 'failed' || status === 'error') {
    return 'failed';
  }
  if (status === 'skipped' || status === 'missed' || status === 'cancelled') {
    return 'skipped';
  }
  return 'completed';
}

function parseIsoMs(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readBoundScheduledJobActivities(botId: string): BotActivityEntry[] {
  const runs = scheduledJobsDb.listRunsByBotId(botId);
  if (runs.length === 0) {
    return [];
  }
  const items: BotActivityEntry[] = [];
  for (const run of runs) {
    const startedMs = parseIsoMs(run.started_at);
    const finishedMs = parseIsoMs(run.finished_at);
    const durationMs = startedMs > 0 && finishedMs >= startedMs ? finishedMs - startedMs : null;
    const status = mapScheduledRunStatus(run.status);
    const statusLabel = run.status === 'running'
      ? '运行中'
      : status === 'completed'
        ? '执行完成'
        : status === 'failed'
          ? '执行失败'
          : `已跳过 (${run.status})`;
    items.push({
      id: `job-run:${run.id}`,
      botId,
      type: 'scheduled_job',
      status,
      trigger: run.trigger,
      atMs: finishedMs > 0 ? finishedMs : startedMs,
      durationMs,
      provider: run.job_provider,
      model: null,
      summary: `定时任务「${run.job_name}」${statusLabel}`,
      sessionId: run.session_id,
      error: run.error,
      details: {
        jobId: run.job_id,
        jobName: run.job_name,
        cronExpression: run.job_cron_expression,
        rawStatus: run.status,
      },
    });
  }
  return items;
}

/**
 * Lists unified Bot background activity records (workspace `.bot/activity.jsonl` merged with
 * bound `scheduled_job_runs`), newest first, with optional type filtering and pagination.
 * Consumed by `bots.routes.ts` and tests.
 */
export function listBotActivities(
  botId: string,
  options: {
    types?: BotActivityType[];
    limit?: number;
    offset?: number;
  } = {},
): BotActivityListResponse {
  const bot = botsService.getBotById(botId);
  if (!bot) {
    throw new AppError('Bot not found.', { code: 'BOT_NOT_FOUND', statusCode: 404 });
  }

  const typeFilter = options.types && options.types.length > 0 ? new Set(options.types) : null;
  const includeWorkspace = !typeFilter
    || typeFilter.has('dream')
    || typeFilter.has('consolidation')
    || typeFilter.has('agenda_check')
    || typeFilter.has('title_generation')
    || typeFilter.has('archive');
  const includeScheduled = !typeFilter || typeFilter.has('scheduled_job');

  const workspaceEntries = readWorkspaceBotActivities(bot.projectPath);
  const merged: BotActivityEntry[] = [];
  if (includeWorkspace) {
    merged.push(...workspaceEntries);
  }
  if (includeScheduled) {
    merged.push(...readBoundScheduledJobActivities(botId));
  }

  const filtered = typeFilter
    ? merged.filter((entry) => typeFilter.has(entry.type))
    : merged;

  filtered.sort((a, b) => b.atMs - a.atMs || b.id.localeCompare(a.id));

  const limit = Math.max(1, Math.min(100, options.limit ?? 30));
  const offset = Math.max(0, options.offset ?? 0);
  const entries = filtered.slice(offset, offset + limit);
  return {
    entries,
    total: filtered.length,
    hasMore: offset + entries.length < filtered.length,
    summary: buildActivitySummary(workspaceEntries),
  };
}
