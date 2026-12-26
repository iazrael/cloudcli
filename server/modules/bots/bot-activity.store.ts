/**
 * Unified workspace activity log store (`<projectPath>/.bot/activity.jsonl`) for Bot
 * background behaviors (dreaming, incremental consolidation, autonomous agenda checks,
 * cold memory archiving) merged with bound `scheduled_job_runs` when queried by the UI.
 *
 * Consumers: `bot-memory-dream.service.ts`, `bot-auto-consolidator.service.ts`,
 * `bot-agenda.service.ts`, `bot-memory-manager.service.ts`, `bots.routes.ts`, and tests.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { scheduledJobsDb } from '@/modules/database/index.js';
import type {
  BotActivityEntry,
  BotActivityListResponse,
  BotActivityStatus,
  BotActivityType,
} from '@/shared/types.js';
import { AppError, isExistingDirectory } from '@/shared/utils.js';

import { ensureGitExcludeForBotDir } from './bot-workspace.store.js';
import { botsService } from './bots.service.js';

const ACTIVITY_FILENAME = 'activity.jsonl';
const MAX_STORED_ACTIVITY_ENTRIES = 200;
const MAX_SCHEDULED_RUNS_PER_JOB = 25;

const VALID_TYPES: ReadonlySet<string> = new Set([
  'dream',
  'consolidation',
  'agenda_check',
  'archive',
  'scheduled_job',
]);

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

function atomicWriteUtf8(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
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
      details: parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
        ? (parsed.details as Record<string, unknown>)
        : null,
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
  for (const line of raw.split(/\r?\n/)) {
    const parsed = parseActivityLine(line);
    if (parsed) {
      entries.push(parsed);
    }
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
  const jobs = scheduledJobsDb.listByBotId(botId);
  if (jobs.length === 0) {
    return [];
  }
  const items: BotActivityEntry[] = [];
  for (const job of jobs) {
    const runs = scheduledJobsDb.listRuns(job.id, MAX_SCHEDULED_RUNS_PER_JOB);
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
        provider: job.provider,
        model: null,
        summary: `定时任务「${job.name}」${statusLabel}`,
        sessionId: run.session_id,
        error: run.error,
        details: {
          jobId: job.id,
          jobName: job.name,
          cronExpression: job.cron_expression,
          rawStatus: run.status,
        },
      });
    }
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
    || typeFilter.has('archive');
  const includeScheduled = !typeFilter || typeFilter.has('scheduled_job');

  const merged: BotActivityEntry[] = [];
  if (includeWorkspace) {
    merged.push(...readWorkspaceBotActivities(bot.projectPath));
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
  };
}
