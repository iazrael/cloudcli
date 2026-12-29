/**
 * Local-only, zero-external-telemetry operational metrics collector for IM channels.
 *
 * Tracks:
 * - Exact 1-hour sliding counters via a 60-slot per-minute ring buffer keyed by
 *   `(connectionId, botId)`.
 * - Durable 24-hour counters by throttled batch flushing into `im_metrics_hourly`
 *   (every 15s via an `.unref()` timer, before snapshot queries, and on `stop()`).
 * - Bounded in-memory latency samples (`queueWaitMs`, `turnDurationMs`: max 512
 *   samples for 1h and 1024 samples for 24h) for p50/p95/max summaries.
 *
 * Fail-open guarantee: recording is synchronous O(1) memory mutation that never
 * throws into dispatcher/router hot paths; DB flush failures log a throttled warn.
 *
 * Consumers: `server/modules/im-channels/` services, routes, and module tests.
 */

import type {
  ImConnectionRow,
  ImInboxQueueSnapshot,
  ImLatencySummary,
  ImMetricsCounters,
  ImMetricsHourlyDelta,
  ImOpsBotSnapshot,
  ImOpsConnectionSnapshot,
  ImOpsMetricsSnapshot,
  ImOutboxQueueSnapshot,
  ImWindowMetrics,
} from '@/shared/types.js';

import type { ImDatabaseService } from './im-database.service.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_SLOTS = 60;
const LATENCY_CAP_1H = 512;
const LATENCY_CAP_24H = 1024;
const FLUSH_INTERVAL_MS = 15_000;
const FLUSH_WARN_THROTTLE_MS = 60_000;
const HOURLY_RETENTION_DAYS = 7;
const MAX_PENDING_HOURLY_KEYS = 1000;
const MAX_MINUTE_BUCKET_KEYS = 500;

type LatencySample = {
  ts: number;
  ms: number;
  connectionId: string;
};

type MinuteSlot = {
  minuteEpoch: number;
  buckets: Map<string, ImMetricsCounters>;
};

type CounterKey = keyof ImMetricsCounters;

const COUNTER_KEYS: ReadonlyArray<CounterKey> = [
  'inboxAccepted',
  'inboxMerged',
  'turnsStarted',
  'turnsCompleted',
  'turnsFailed',
  'supersededTerminal',
  'supersededRequeued',
  'coalesceBounced',
  'fairnessSkipped',
  'outboxAttempts',
  'outboxSent',
  'outboxRateLimited',
  'outboxRetries',
  'outboxFailedPermanent',
  'outboxUncertain',
];

function createEmptyCounters(): ImMetricsCounters {
  return {
    inboxAccepted: 0,
    inboxMerged: 0,
    turnsStarted: 0,
    turnsCompleted: 0,
    turnsFailed: 0,
    supersededTerminal: 0,
    supersededRequeued: 0,
    coalesceBounced: 0,
    fairnessSkipped: 0,
    outboxAttempts: 0,
    outboxSent: 0,
    outboxRateLimited: 0,
    outboxRetries: 0,
    outboxFailedPermanent: 0,
    outboxUncertain: 0,
  };
}

function createEmptyInboxSnapshot(): ImInboxQueueSnapshot {
  return {
    queued: 0,
    awaitingInstruction: 0,
    dispatching: 0,
    running: 0,
    needsReconciliation: 0,
  };
}

function createEmptyOutboxSnapshot(): ImOutboxQueueSnapshot {
  return {
    pending: 0,
    sending: 0,
    uncertain: 0,
    failedPermanent: 0,
  };
}

function addCounters(target: ImMetricsCounters, source: ImMetricsCounters): void {
  for (const key of COUNTER_KEYS) {
    target[key] += source[key];
  }
}

function addInboxSnapshot(target: ImInboxQueueSnapshot, source: ImInboxQueueSnapshot): void {
  target.queued += source.queued;
  target.awaitingInstruction += source.awaitingInstruction;
  target.dispatching += source.dispatching;
  target.running += source.running;
  target.needsReconciliation += source.needsReconciliation;
}

function addOutboxSnapshot(target: ImOutboxQueueSnapshot, source: ImOutboxQueueSnapshot): void {
  target.pending += source.pending;
  target.sending += source.sending;
  target.uncertain += source.uncertain;
  target.failedPermanent += source.failedPermanent;
}

function formatHourUtc(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

function bucketKey(connectionId: string, botId: string): string {
  return `${connectionId}\0${botId}`;
}

function parseBucketKey(key: string): { connectionId: string; botId: string } {
  const sep = key.indexOf('\0');
  if (sep < 0) {
    return { connectionId: key, botId: 'unknown' };
  }
  return { connectionId: key.slice(0, sep), botId: key.slice(sep + 1) };
}

function computeRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return numerator / denominator;
}

function createLatencyRing(capacity: number) {
  const buffer: Array<LatencySample | undefined> = new Array(capacity);
  let writeIdx = 0;
  let size = 0;

  return {
    push(sample: LatencySample): void {
      buffer[writeIdx] = sample;
      writeIdx = (writeIdx + 1) % capacity;
      if (size < capacity) {
        size += 1;
      }
    },

    summarize(cutoffMs: number, visibleConnectionIds: ReadonlySet<string>): ImLatencySummary {
      if (size === 0 || visibleConnectionIds.size === 0) {
        return { sampleCount: 0, p50Ms: null, p95Ms: null, maxMs: null };
      }
      const values: number[] = [];
      for (let i = 0; i < size; i += 1) {
        const entry = buffer[i];
        if (!entry || entry.ts < cutoffMs || !visibleConnectionIds.has(entry.connectionId)) {
          continue;
        }
        values.push(entry.ms);
      }
      if (values.length === 0) {
        return { sampleCount: 0, p50Ms: null, p95Ms: null, maxMs: null };
      }
      values.sort((a, b) => a - b);
      const pick = (p: number): number => {
        const idx = Math.max(0, Math.min(values.length - 1, Math.ceil(p * values.length) - 1));
        return values[idx]!;
      };
      return {
        sampleCount: values.length,
        p50Ms: pick(0.5),
        p95Ms: pick(0.95),
        maxMs: values[values.length - 1]!,
      };
    },
  };
}

/**
 * Creates the in-memory + hourly-persisted IM operational metrics service.
 * Consumers: `server/modules/im-channels/index.ts`, dispatcher, router, routes, and tests.
 */
export function createImMetricsService(dependencies: {
  db: ImDatabaseService;
  now?: () => number;
}) {
  const nowFn = dependencies.now ?? (() => Date.now());
  const minuteSlots: MinuteSlot[] = Array.from({ length: MINUTE_SLOTS }, () => ({
    minuteEpoch: -1,
    buckets: new Map<string, ImMetricsCounters>(),
  }));
  const pendingHourly = new Map<string, ImMetricsHourlyDelta>();
  const queueWait1h = createLatencyRing(LATENCY_CAP_1H);
  const queueWait24h = createLatencyRing(LATENCY_CAP_24H);
  const turnDuration1h = createLatencyRing(LATENCY_CAP_1H);
  const turnDuration24h = createLatencyRing(LATENCY_CAP_24H);

  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let lastFlushWarnAt = 0;
  let lastPurgeDayUtc: string | null = null;

  const warnFlushFailure = (message: string, error: unknown): void => {
    const now = nowFn();
    if (now - lastFlushWarnAt < FLUSH_WARN_THROTTLE_MS) {
      return;
    }
    lastFlushWarnAt = now;
    console.warn(`[ImMetrics] ${message}:`, error instanceof Error ? error.message : String(error));
  };

  const increment = (
    connectionId: string,
    botId: string,
    key: CounterKey,
    delta = 1,
    ts = nowFn(),
  ): void => {
    if (!Number.isFinite(delta) || delta <= 0) {
      return;
    }
    const safeConn = connectionId || 'unknown';
    const safeBot = botId || 'unknown';
    const minuteEpoch = Math.floor(ts / MINUTE_MS);
    const slot = minuteSlots[Math.abs(minuteEpoch) % MINUTE_SLOTS]!;
    if (slot.minuteEpoch !== minuteEpoch) {
      slot.minuteEpoch = minuteEpoch;
      slot.buckets.clear();
    }
    const pairKey = bucketKey(safeConn, safeBot);
    let minBucket = slot.buckets.get(pairKey);
    if (!minBucket) {
      if (slot.buckets.size >= MAX_MINUTE_BUCKET_KEYS) {
        return;
      }
      minBucket = createEmptyCounters();
      slot.buckets.set(pairKey, minBucket);
    }
    minBucket[key] += delta;

    const hourUtc = formatHourUtc(ts);
    const hourKey = `${hourUtc}\0${pairKey}`;
    let hourBucket = pendingHourly.get(hourKey);
    if (!hourBucket) {
      if (pendingHourly.size >= MAX_PENDING_HOURLY_KEYS) {
        const oldestKey = pendingHourly.keys().next().value;
        if (oldestKey !== undefined) {
          pendingHourly.delete(oldestKey);
        }
      }
      hourBucket = {
        hourUtc,
        connectionId: safeConn,
        botId: safeBot,
        ...createEmptyCounters(),
      };
      pendingHourly.set(hourKey, hourBucket);
    }
    hourBucket[key] += delta;
  };

  const recordLatency = (
    ring1h: ReturnType<typeof createLatencyRing>,
    ring24h: ReturnType<typeof createLatencyRing>,
    connectionId: string,
    durationMs: number,
    ts = nowFn(),
  ): void => {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return;
    }
    const sample: LatencySample = {
      ts,
      ms: Math.round(durationMs),
      connectionId: connectionId || 'unknown',
    };
    ring1h.push(sample);
    ring24h.push(sample);
  };

  const flush = (): void => {
    if (!dependencies.db.isHealthy()) {
      return;
    }
    const now = nowFn();
    const todayUtc = new Date(now).toISOString().slice(0, 10);
    if (lastPurgeDayUtc !== todayUtc) {
      try {
        const cutoffHour = formatHourUtc(now - HOURLY_RETENTION_DAYS * DAY_MS);
        dependencies.db.purgeMetricsHourlyBefore(cutoffHour);
        lastPurgeDayUtc = todayUtc;
      } catch (error) {
        warnFlushFailure('Failed to purge expired hourly metrics', error);
      }
    }
    if (pendingHourly.size === 0) {
      return;
    }
    const deltas = [...pendingHourly.values()];
    try {
      dependencies.db.upsertMetricsHourlyDeltas(deltas, now);
      pendingHourly.clear();
    } catch (error) {
      warnFlushFailure('Failed to flush hourly IM metrics', error);
    }
  };

  const buildWindowMetrics = (
    windowMinutes: 60 | 1440,
    counters: ImMetricsCounters,
    queueWaitLatency: ImLatencySummary,
    turnDurationLatency: ImLatencySummary,
  ): ImWindowMetrics => ({
    windowMinutes,
    ...counters,
    coalesceRate: computeRate(counters.inboxMerged, counters.inboxAccepted),
    outboxRateLimitRate: computeRate(counters.outboxRateLimited, counters.outboxAttempts),
    outboxRetryRate: computeRate(counters.outboxRetries, counters.outboxAttempts),
    queueWaitLatency,
    turnDurationLatency,
  });

  const sumMinuteWindow = (now: number, visibleConnectionIds: ReadonlySet<string>): ImMetricsCounters => {
    const totals = createEmptyCounters();
    if (visibleConnectionIds.size === 0) {
      return totals;
    }
    const currentMinute = Math.floor(now / MINUTE_MS);
    const minMinute = currentMinute - (MINUTE_SLOTS - 1);
    for (const slot of minuteSlots) {
      if (slot.minuteEpoch < minMinute || slot.minuteEpoch > currentMinute) {
        continue;
      }
      for (const [key, counters] of slot.buckets) {
        if (!visibleConnectionIds.has(parseBucketKey(key).connectionId)) {
          continue;
        }
        addCounters(totals, counters);
      }
    }
    return totals;
  };

  return {
    start(): void {
      if (flushTimer) {
        return;
      }
      flushTimer = setInterval(() => {
        flush();
      }, FLUSH_INTERVAL_MS);
      flushTimer.unref?.();
    },

    stop(): void {
      if (flushTimer) {
        clearInterval(flushTimer);
        flushTimer = null;
      }
      flush();
    },

    flush,

    recordInboxAccepted(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'inboxAccepted', count, ts);
    },

    recordInboxMerged(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'inboxMerged', count, ts);
    },

    recordTurnStarted(connectionId: string, botId: string, queueWaitMs: number, ts?: number): void {
      const stamp = ts ?? nowFn();
      increment(connectionId, botId, 'turnsStarted', 1, stamp);
      recordLatency(queueWait1h, queueWait24h, connectionId, queueWaitMs, stamp);
    },

    recordTurnCompleted(connectionId: string, botId: string, durationMs: number, ts?: number): void {
      const stamp = ts ?? nowFn();
      increment(connectionId, botId, 'turnsCompleted', 1, stamp);
      recordLatency(turnDuration1h, turnDuration24h, connectionId, durationMs, stamp);
    },

    recordTurnFailed(connectionId: string, botId: string, durationMs: number, ts?: number): void {
      const stamp = ts ?? nowFn();
      increment(connectionId, botId, 'turnsFailed', 1, stamp);
      recordLatency(turnDuration1h, turnDuration24h, connectionId, durationMs, stamp);
    },

    recordSupersededTerminal(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'supersededTerminal', count, ts);
    },

    recordSupersededRequeued(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'supersededRequeued', count, ts);
    },

    recordCoalesceBounced(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'coalesceBounced', count, ts);
    },

    recordFairnessSkipped(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'fairnessSkipped', count, ts);
    },

    recordOutboxAttempt(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'outboxAttempts', count, ts);
    },

    recordOutboxSent(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'outboxSent', count, ts);
    },

    recordOutboxRateLimited(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'outboxRateLimited', count, ts);
    },

    recordOutboxRetry(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'outboxRetries', count, ts);
    },

    recordOutboxFailedPermanent(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'outboxFailedPermanent', count, ts);
    },

    recordOutboxUncertain(connectionId: string, botId: string, count = 1, ts?: number): void {
      increment(connectionId, botId, 'outboxUncertain', count, ts);
    },

    getSnapshot(input: {
      visibleConnections: ReadonlyArray<ImConnectionRow>;
      isTransportActive: (connectionId: string) => boolean;
    }): ImOpsMetricsSnapshot | null {
      if (!dependencies.db.isHealthy()) {
        return null;
      }
      flush();
      const now = nowFn();
      const visibleIds = new Set(input.visibleConnections.map((c) => c.connection_id));

      const queueSnapshots = dependencies.db.getActiveQueueSnapshots([...visibleIds]);
      const inboxTotal = createEmptyInboxSnapshot();
      const outboxTotal = createEmptyOutboxSnapshot();
      const botMap = new Map<string, ImOpsBotSnapshot>();

      const getOrCreateBot = (botId: string): ImOpsBotSnapshot => {
        let entry = botMap.get(botId);
        if (!entry) {
          entry = {
            botId,
            inbox: createEmptyInboxSnapshot(),
            outbox: createEmptyOutboxSnapshot(),
          };
          botMap.set(botId, entry);
        }
        return entry;
      };

      const byConnection: ImOpsConnectionSnapshot[] = input.visibleConnections.map((conn) => {
        const pairKey = bucketKey(conn.connection_id, conn.bot_id);
        const inbox = queueSnapshots.inboxByPair.get(pairKey) ?? createEmptyInboxSnapshot();
        const outbox = queueSnapshots.outboxByConnection.get(conn.connection_id) ?? createEmptyOutboxSnapshot();
        addInboxSnapshot(inboxTotal, inbox);
        addOutboxSnapshot(outboxTotal, outbox);
        const botEntry = getOrCreateBot(conn.bot_id);
        addInboxSnapshot(botEntry.inbox, inbox);
        addOutboxSnapshot(botEntry.outbox, outbox);
        return {
          connectionId: conn.connection_id,
          botId: conn.bot_id,
          platform: conn.platform,
          displayName: conn.display_name,
          enabled: conn.enabled === 1,
          status: conn.status,
          transportActive: input.isTransportActive(conn.connection_id),
          lastConnectedAt: conn.last_connected_at ?? null,
          lastDisconnectedAt: conn.last_disconnected_at ?? null,
          lastError: conn.last_error ?? null,
          inbox,
          outbox,
        };
      });

      const counters1h = sumMinuteWindow(now, visibleIds);
      const counters24h = createEmptyCounters();
      if (visibleIds.size > 0) {
        const cutoffHour = formatHourUtc(now - 23 * HOUR_MS);
        try {
          const rows = dependencies.db.queryMetricsHourlySince(cutoffHour, [...visibleIds]);
          for (const row of rows) {
            addCounters(counters24h, row);
          }
        } catch (error) {
          warnFlushFailure('Failed to read hourly IM metrics', error);
        }
        // Include any unflushed in-memory deltas (e.g. if flush() just failed fail-open).
        for (const pending of pendingHourly.values()) {
          if (pending.hourUtc >= cutoffHour && visibleIds.has(pending.connectionId)) {
            addCounters(counters24h, pending);
          }
        }
      }

      const cutoff1h = now - HOUR_MS;
      const cutoff24h = now - DAY_MS;

      return {
        generatedAt: new Date(now).toISOString(),
        realtime: {
          inboxTotal,
          outboxTotal,
          byConnection,
          byBot: [...botMap.values()],
        },
        windows: {
          '1h': buildWindowMetrics(
            60,
            counters1h,
            queueWait1h.summarize(cutoff1h, visibleIds),
            turnDuration1h.summarize(cutoff1h, visibleIds),
          ),
          '24h': buildWindowMetrics(
            1440,
            counters24h,
            queueWait24h.summarize(cutoff24h, visibleIds),
            turnDuration24h.summarize(cutoff24h, visibleIds),
          ),
        },
      };
    },
  };
}

export type ImMetricsService = ReturnType<typeof createImMetricsService>;
