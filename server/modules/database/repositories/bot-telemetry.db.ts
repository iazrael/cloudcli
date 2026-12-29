import { getConnection } from '@/modules/database/connection.js';
import type { BotTelemetryAggregateRow, BotTelemetryDelta } from '@/shared/types.js';

/**
 * Local-only daily aggregate repository for `bot_telemetry_daily` in `auth.db`.
 * Consumed by `server/modules/bots/bot-telemetry.service.ts` via `server/modules/database/index.ts`.
 */
export const botTelemetryDb = {
  /** Atomically merges buffered daily telemetry deltas into `bot_telemetry_daily`. */
  upsertDeltas(deltas: readonly BotTelemetryDelta[], nowMs = Date.now()): void {
    if (deltas.length === 0) {
      return;
    }
    const db = getConnection();
    const stmt = db.prepare(`
      INSERT INTO bot_telemetry_daily (
        day_utc, bot_id, metric_key, count, duration_sum_ms, duration_max_ms, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (day_utc, bot_id, metric_key) DO UPDATE SET
        count = count + excluded.count,
        duration_sum_ms = duration_sum_ms + excluded.duration_sum_ms,
        duration_max_ms = MAX(duration_max_ms, excluded.duration_max_ms),
        updated_at = excluded.updated_at
    `);
    db.transaction(() => {
      for (const delta of deltas) {
        stmt.run(
          delta.dayUtc,
          delta.botId,
          delta.metricKey,
          delta.count,
          delta.durationSumMs,
          delta.durationMaxMs,
          nowMs,
        );
      }
    })();
  },

  /** Sums daily counters from `sinceDayUtc` (inclusive), optionally scoped to one `botId`. */
  queryAggregatesSince(sinceDayUtc: string, botId?: string): BotTelemetryAggregateRow[] {
    const db = getConnection();
    const normalizedBotId = botId?.trim();
    if (normalizedBotId) {
      return db
        .prepare(`
          SELECT
            metric_key AS metricKey,
            SUM(count) AS count,
            SUM(duration_sum_ms) AS durationSumMs,
            MAX(duration_max_ms) AS durationMaxMs
          FROM bot_telemetry_daily
          WHERE day_utc >= ? AND bot_id = ?
          GROUP BY metric_key
        `)
        .all(sinceDayUtc, normalizedBotId) as BotTelemetryAggregateRow[];
    }
    return db
      .prepare(`
        SELECT
          metric_key AS metricKey,
          SUM(count) AS count,
          SUM(duration_sum_ms) AS durationSumMs,
          MAX(duration_max_ms) AS durationMaxMs
        FROM bot_telemetry_daily
        WHERE day_utc >= ?
        GROUP BY metric_key
      `)
      .all(sinceDayUtc) as BotTelemetryAggregateRow[];
  },

  /** Deletes daily aggregate rows strictly older than `cutoffDayUtc`. */
  purgeOlderThan(cutoffDayUtc: string): number {
    const db = getConnection();
    const result = db.prepare('DELETE FROM bot_telemetry_daily WHERE day_utc < ?').run(cutoffDayUtc);
    return result.changes;
  },

  /** Returns live adoption counts across active Bots and their agenda/dream enable flags. */
  queryAdoptionSnapshot(botId?: string): {
    activeBots: number;
    dreamEnabledBots: number;
    agendaEnabledBots: number;
  } {
    const db = getConnection();
    const normalizedBotId = botId?.trim();
    const sql = normalizedBotId
      ? `
        SELECT
          COUNT(*) AS activeBots,
          COALESCE(SUM(CASE WHEN s.dream_enabled = 1 THEN 1 ELSE 0 END), 0) AS dreamEnabledBots,
          COALESCE(SUM(CASE WHEN s.enabled = 1 THEN 1 ELSE 0 END), 0) AS agendaEnabledBots
        FROM bots b
        LEFT JOIN bot_agenda_settings s ON s.bot_id = b.bot_id
        WHERE b.status = 'active' AND b.bot_id = ?
      `
      : `
        SELECT
          COUNT(*) AS activeBots,
          COALESCE(SUM(CASE WHEN s.dream_enabled = 1 THEN 1 ELSE 0 END), 0) AS dreamEnabledBots,
          COALESCE(SUM(CASE WHEN s.enabled = 1 THEN 1 ELSE 0 END), 0) AS agendaEnabledBots
        FROM bots b
        LEFT JOIN bot_agenda_settings s ON s.bot_id = b.bot_id
        WHERE b.status = 'active'
      `;
    const row = (normalizedBotId
      ? db.prepare(sql).get(normalizedBotId)
      : db.prepare(sql).get()) as {
      activeBots: number;
      dreamEnabledBots: number;
      agendaEnabledBots: number;
    } | undefined;
    return {
      activeBots: Number(row?.activeBots ?? 0),
      dreamEnabledBots: Number(row?.dreamEnabledBots ?? 0),
      agendaEnabledBots: Number(row?.agendaEnabledBots ?? 0),
    };
  },
};
