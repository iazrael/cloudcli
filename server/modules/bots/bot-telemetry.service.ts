/**
 * Local-only, zero-exfiltration Bot feature usage telemetry collector.
 *
 * Hot paths perform O(1) in-memory map accumulation with zero synchronous SQLite I/O.
 * Deltas flush transactionally into `auth.db` (`bot_telemetry_daily`) every 5s (unref'd timer),
 * when 50 mutations accumulate, before `GET /api/bots/metrics`, and on runtime shutdown.
 * All DB errors fail open with throttled warnings so telemetry never breaks Bot workflows.
 *
 * Consumers: Bot services (`dream`, `agenda`, `context`, `memory-manager`, `auto-consolidator`,
 * `markdown-hybrid-index`, `bots.service`, `bots-mcp.routes`, `bots-runtime.service`, `bots.routes`).
 */

import { botTelemetryDb, hasConnection } from '@/modules/database/index.js';
import type {
  BotMetricsResponse,
  BotMetricsWindowDays,
  BotTelemetryAggregateRow,
  BotTelemetryDelta,
  BotTelemetryMetricKey,
} from '@/shared/types.js';

const RETENTION_DAYS = 90 as const;
const FLUSH_INTERVAL_MS = 5_000;
const FLUSH_MUTATION_THRESHOLD = 50;
const WARN_THROTTLE_MS = 60_000;
const GLOBAL_BOT_ID = '__global__';

const pendingDeltas = new Map<string, BotTelemetryDelta>();
let pendingMutations = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let lastPurgeDayUtc: string | null = null;
let lastWarnAtMs = 0;

function formatDayUtc(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function getSinceDayUtc(windowDays: number, nowMs: number): string {
  const startMs = nowMs - (Math.max(1, windowDays) - 1) * 24 * 60 * 60 * 1000;
  return formatDayUtc(startMs);
}

function warnThrottled(message: string, error: unknown): void {
  const nowMs = Date.now();
  if (nowMs - lastWarnAtMs < WARN_THROTTLE_MS) {
    return;
  }
  lastWarnAtMs = nowMs;
  console.warn(`[BotTelemetry] ${message}:`, error instanceof Error ? error.message : String(error));
}

function scheduleFlush(): void {
  if (flushTimer) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushBotTelemetry();
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Number((numerator / denominator).toFixed(4));
}

function avgDuration(sumMs: number, count: number): number | null {
  if (count <= 0) {
    return null;
  }
  return Math.round(sumMs / count);
}

/**
 * Records one Bot feature telemetry event in memory (sync, O(1), never throws).
 * Consumed across `server/modules/bots/`.
 */
export function recordBotMetric(
  metricKey: BotTelemetryMetricKey,
  options: { botId?: string | null; count?: number; durationMs?: number; nowMs?: number } = {},
): void {
  const rawCount = options.count ?? 1;
  if (!Number.isFinite(rawCount) || rawCount <= 0) {
    return;
  }
  const count = Math.round(rawCount);
  const nowMs = options.nowMs ?? Date.now();
  const dayUtc = formatDayUtc(nowMs);
  const botId = options.botId?.trim() || GLOBAL_BOT_ID;
  const durationMs = typeof options.durationMs === 'number' && Number.isFinite(options.durationMs) && options.durationMs >= 0
    ? Math.round(options.durationMs)
    : 0;
  const key = `${dayUtc}\0${botId}\0${metricKey}`;
  const existing = pendingDeltas.get(key);
  if (existing) {
    existing.count += count;
    existing.durationSumMs += durationMs;
    if (durationMs > existing.durationMaxMs) {
      existing.durationMaxMs = durationMs;
    }
  } else {
    pendingDeltas.set(key, {
      dayUtc,
      botId,
      metricKey,
      count,
      durationSumMs: durationMs,
      durationMaxMs: durationMs,
    });
  }
  pendingMutations += 1;
  if (pendingMutations >= FLUSH_MUTATION_THRESHOLD) {
    flushBotTelemetry(nowMs);
  } else {
    scheduleFlush();
  }
}

/**
 * Flushes buffered daily deltas to `auth.db` and runs once-per-day 90-day retention cleanup.
 * Fails open when `auth.db` is unavailable or throws.
 * Consumed by `bots.routes.ts`, `bots-runtime.service.ts`, and tests.
 */
export function flushBotTelemetry(nowMs = Date.now()): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!hasConnection()) {
    pendingDeltas.clear();
    pendingMutations = 0;
    return;
  }
  const batch = Array.from(pendingDeltas.values());
  pendingDeltas.clear();
  pendingMutations = 0;

  try {
    if (batch.length > 0) {
      botTelemetryDb.upsertDeltas(batch, nowMs);
    }
    const todayUtc = formatDayUtc(nowMs);
    if (lastPurgeDayUtc !== todayUtc) {
      const cutoffDayUtc = getSinceDayUtc(RETENTION_DAYS, nowMs);
      botTelemetryDb.purgeOlderThan(cutoffDayUtc);
      lastPurgeDayUtc = todayUtc;
    }
  } catch (error) {
    warnThrottled('Failed to flush bot telemetry (dropped batch fail-open)', error);
  }
}

/**
 * Flushes remaining buffered metrics and cancels the background timer during server shutdown.
 * Consumed by `bots-runtime.service.ts`.
 */
export function shutdownBotTelemetry(): void {
  flushBotTelemetry();
}

/**
 * Resets in-memory buffer and timer state between isolated unit tests.
 * Consumed by `server/modules/bots/tests/bot-telemetry.test.ts`.
 */
export function resetBotTelemetryForTests(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingDeltas.clear();
  pendingMutations = 0;
  lastPurgeDayUtc = null;
  lastWarnAtMs = 0;
}

/**
 * Flushes pending deltas and aggregates the local-only `BotMetricsResponse` for `GET /api/bots/metrics`.
 * Consumed by `bots.routes.ts` and tests.
 */
export function getBotMetrics(options: {
  days?: BotMetricsWindowDays;
  botId?: string;
  nowMs?: number;
  embedding?: { enabled: boolean; model: string | null };
  externalMemoryConfigured?: boolean;
} = {}): BotMetricsResponse {
  const windowDays: BotMetricsWindowDays = options.days ?? 30;
  const nowMs = options.nowMs ?? Date.now();
  const normalizedBotId = options.botId?.trim() || undefined;

  flushBotTelemetry(nowMs);

  const sinceDayUtc = getSinceDayUtc(windowDays, nowMs);
  const rows: BotTelemetryAggregateRow[] = hasConnection()
    ? botTelemetryDb.queryAggregatesSince(sinceDayUtc, normalizedBotId)
    : [];
  const byKey = new Map<string, BotTelemetryAggregateRow>();
  for (const row of rows) {
    byKey.set(row.metricKey, {
      metricKey: row.metricKey,
      count: Number(row.count ?? 0),
      durationSumMs: Number(row.durationSumMs ?? 0),
      durationMaxMs: Number(row.durationMaxMs ?? 0),
    });
  }
  const c = (key: BotTelemetryMetricKey): number => byKey.get(key)?.count ?? 0;
  const sum = (key: BotTelemetryMetricKey): number => byKey.get(key)?.durationSumMs ?? 0;
  const max = (key: BotTelemetryMetricKey): number | null => {
    const row = byKey.get(key);
    return row && row.count > 0 ? row.durationMaxMs : null;
  };

  const adoption = hasConnection()
    ? botTelemetryDb.queryAdoptionSnapshot(normalizedBotId)
    : { activeBots: 0, dreamEnabledBots: 0, agendaEnabledBots: 0 };

  const findingWaitingUser = c('agenda.check_finding_waiting_user');
  const findingCompleted = c('agenda.check_finding_completed');
  const silentDefer = c('agenda.check_silent_defer');
  const checkOutcomeTotal = findingWaitingUser + findingCompleted + silentDefer;

  const warmTotal = c('memory.recall.warm.total');
  const warmHit = c('memory.recall.warm.hit');
  const warmTimeout = c('memory.recall.warm.timeout');
  const warmError = c('memory.recall.warm.error');

  const autoTotal = c('memory.recall.auto.total');
  const autoHit = c('memory.recall.auto.hit');
  const autoTimeout = c('memory.recall.auto.timeout');
  const autoError = c('memory.recall.auto.error');

  const mcpRecall = c('memory.mcp.recall');
  const mcpRecallHit = c('memory.mcp.recall_hit');
  const mcpRead = c('memory.mcp.read');
  const mcpReadFound = c('memory.mcp.read_found');
  const mcpRetain = c('memory.mcp.retain');
  const mcpInvalidate = c('memory.mcp.invalidate');

  const writeAuto = c('memory.write.auto_consolidator');
  const writeDream = c('memory.write.dream');

  const undoAuto = c('memory.undo.auto_consolidator');
  const undoDream = c('memory.undo.dream');
  const undoMcp = c('memory.undo.mcp_agent');
  const undoOther = c('memory.undo.other');

  const embQuery = c('embedding.query');
  const embQueryDegraded = c('embedding.query_degraded');
  const embBatch = c('embedding.batch');
  const embBatchDegraded = c('embedding.batch_degraded');
  const embQueryTotal = embQuery + embQueryDegraded;
  const embQuerySum = sum('embedding.query') + sum('embedding.query_degraded');
  const embQueryMax = embQueryTotal > 0
    ? Math.max(max('embedding.query') ?? 0, max('embedding.query_degraded') ?? 0)
    : null;

  // Keep stored metric keys so existing daily aggregates remain readable.
  const externalRecall = c('external_memory.http.recall');
  const externalRecallDegraded = c('external_memory.http.degraded');
  const externalRecallTotal = externalRecall + externalRecallDegraded;
  const externalRecallSum = sum('external_memory.http.recall') + sum('external_memory.http.degraded');
  const externalRecallMax = externalRecallTotal > 0
    ? Math.max(max('external_memory.http.recall') ?? 0, max('external_memory.http.degraded') ?? 0)
    : null;

  const embeddingEnabled = Boolean(options.embedding?.enabled);
  const embeddingModel = options.embedding?.model?.trim() || null;
  const externalMemoryConfigured = Boolean(options.externalMemoryConfigured);

  return {
    windowDays,
    retentionDays: RETENTION_DAYS,
    generatedAt: new Date(nowMs).toISOString(),
    storageScope: 'local_only',
    adoption: {
      activeBots: adoption.activeBots,
      dreamEnabledBots: adoption.dreamEnabledBots,
      dreamEnabledRate: ratio(adoption.dreamEnabledBots, adoption.activeBots) ?? 0,
      agendaEnabledBots: adoption.agendaEnabledBots,
      agendaEnabledRate: ratio(adoption.agendaEnabledBots, adoption.activeBots) ?? 0,
    },
    dream: {
      triggers: {
        scheduled: c('dream.trigger.scheduled'),
        manual: c('dream.trigger.manual'),
      },
      outcomes: {
        completed: c('dream.completed'),
        skipped: c('dream.skipped'),
        proposalCreated: c('dream.proposal_created'),
        proposalApplied: c('dream.proposal_applied'),
        proposalDismissed: c('dream.proposal_dismissed'),
        safetyBlocked: c('dream.safety_blocked'),
        failed: c('dream.failed'),
        preempted: c('dream.preempted'),
      },
    },
    agenda: {
      items: {
        created: c('agenda.item_created'),
        completed: c('agenda.item_completed'),
        dropped: c('agenda.item_dropped'),
      },
      checks: {
        runs: c('agenda.check_run'),
        findingWaitingUser,
        findingCompleted,
        silentDefer,
        error: c('agenda.check_error'),
        preempted: c('agenda.check_preempted'),
        effectiveFindingRate: ratio(findingWaitingUser + findingCompleted, checkOutcomeTotal),
        silentDeferRate: ratio(silentDefer, checkOutcomeTotal),
      },
    },
    memory: {
      recall: {
        warm: {
          total: warmTotal,
          hit: warmHit,
          timeout: warmTimeout,
          error: warmError,
          hitRate: ratio(warmHit, warmTotal),
          timeoutRate: ratio(warmTimeout, warmTotal),
        },
        auto: {
          total: autoTotal,
          hit: autoHit,
          timeout: autoTimeout,
          error: autoError,
          hitRate: ratio(autoHit, autoTotal),
          timeoutRate: ratio(autoTimeout, autoTotal),
        },
        mcp: {
          total: mcpRecall,
          hit: mcpRecallHit,
          hitRate: ratio(mcpRecallHit, mcpRecall),
        },
      },
      mcpTools: {
        recall: mcpRecall,
        read: mcpRead,
        readFound: mcpReadFound,
        retain: mcpRetain,
        invalidate: mcpInvalidate,
      },
      writes: {
        autoConsolidator: writeAuto,
        mcpAgent: mcpRetain,
        dream: writeDream,
      },
      undo: {
        total: undoAuto + undoDream + undoMcp + undoOther,
        bySource: {
          autoConsolidator: undoAuto,
          dream: undoDream,
          mcpAgent: undoMcp,
          other: undoOther,
        },
        autoConsolidatorUndoRate: ratio(undoAuto, writeAuto),
      },
      userManualInvalidates: c('memory.user_invalidate'),
    },
    retrieval: {
      embedding: {
        enabled: embeddingEnabled,
        model: embeddingModel,
        queryCount: embQueryTotal,
        queryDegradedCount: embQueryDegraded,
        queryDegradedRate: ratio(embQueryDegraded, embQueryTotal),
        queryAvgMs: avgDuration(embQuerySum, embQueryTotal),
        queryMaxMs: embQueryMax,
        batchCount: embBatch + embBatchDegraded,
        batchDegradedCount: embBatchDegraded,
      },
      externalMemory: {
        configured: externalMemoryConfigured,
        recall: {
          count: externalRecallTotal,
          degradedCount: externalRecallDegraded,
          degradedRate: ratio(externalRecallDegraded, externalRecallTotal),
          avgMs: avgDuration(externalRecallSum, externalRecallTotal),
          maxMs: externalRecallMax,
        },
      },
    },
  };
}
