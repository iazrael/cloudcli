import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { ScheduledMessageRow, ScheduledMessageWithContextRow } from '@/shared/types.js';

const COLUMNS =
  'id, user_id, session_id, content, options, scheduled_for, status, failure_reason, created_at, updated_at';

// Skip retired sessions before claiming: their original time, content and pending state
// must survive restarts. A missing session still follows the normal failure path.
const NOT_RETIRED_SESSION = `NOT EXISTS (
  SELECT 1 FROM sessions s WHERE s.session_id = scheduled_messages.session_id AND s.provider = 'cursor'
)`;

/**
 * Persistence operations for `scheduled_messages`.
 *
 * Consumer: scheduled-messages service, dispatcher, and tests via `@/modules/database/index.js`.
 */
export const scheduledMessagesDb = {
  create(input: {
    userId: number;
    sessionId: string;
    content: string;
    options: unknown;
    scheduledFor: Date;
  }): ScheduledMessageRow {
    const db = getConnection();
    const id = randomUUID();

    db.prepare(
      `INSERT INTO scheduled_messages (id, user_id, session_id, content, options, scheduled_for, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`
    ).run(
      id,
      input.userId,
      input.sessionId,
      input.content,
      JSON.stringify(input.options ?? {}),
      input.scheduledFor.toISOString(),
    );

    return db.prepare(`SELECT ${COLUMNS} FROM scheduled_messages WHERE id = ?`).get(id) as ScheduledMessageRow;
  },

  /** Everything still to come or recently resolved, newest schedule first. */
  listForSession(userId: number, sessionId: string): ScheduledMessageRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM scheduled_messages
         WHERE user_id = ? AND session_id = ?
         ORDER BY scheduled_for ASC`
      )
      .all(userId, sessionId) as ScheduledMessageRow[];
  },

  /** Lists every session with a message still waiting to be sent, for any user. */
  listSessionIdsWithPending(): string[] {
    const rows = getConnection()
      .prepare(`SELECT DISTINCT session_id FROM scheduled_messages WHERE status = 'pending'`)
      .all() as { session_id: string }[];
    return rows.map((row) => row.session_id);
  },

  /** Every pending message for a user, joined with session context for the tasks hub. */
  listPendingForUser(userId: number): ScheduledMessageWithContextRow[] {
    return getConnection()
      .prepare(
        `SELECT sm.id, sm.user_id, sm.session_id, sm.content, sm.options, sm.scheduled_for,
                sm.status, sm.failure_reason, sm.created_at, sm.updated_at,
                s.project_path, s.provider, s.custom_name AS session_title
         FROM scheduled_messages sm
         LEFT JOIN sessions s ON s.session_id = sm.session_id
         WHERE sm.user_id = ? AND sm.status = 'pending'
         ORDER BY sm.scheduled_for ASC`
      )
      .all(userId) as ScheduledMessageWithContextRow[];
  },

  /**
   * Claims the earliest due message for each session that is not already
   * running a scheduled turn, marking only those claimed rows in the same
   * transaction that selects them.
   *
   * Leaving later due messages for the same session as `pending` until the
   * earlier turn finishes keeps them visible, cancellable, and recoverable
   * across a server restart.
   */
  claimDue(now: Date, busySessionIds: ReadonlySet<string> = new Set()): ScheduledMessageRow[] {
    const db = getConnection();
    const nowIso = now.toISOString();

    return db.transaction(() => {
      // First select only the ordering/ownership keys. Complete prompt payloads
      // are needed only for the earliest eligible row in each non-busy session.
      const due = db.prepare(
        `SELECT CAST(rowid AS TEXT) AS row_key, session_id FROM scheduled_messages
         WHERE status = 'pending' AND scheduled_for <= ? AND ${NOT_RETIRED_SESSION}
         ORDER BY scheduled_for ASC, rowid ASC`,
      ).all(nowIso) as { row_key: string; session_id: string }[];
      const seenSessions = new Set<string>(busySessionIds);
      const keys = due.filter(row => {
        if (seenSessions.has(row.session_id)) return false;
        seenSessions.add(row.session_id);
        return true;
      }).map(row => row.row_key);
      if (keys.length === 0) return [];

      // Decimal rowids remain exact even for SQLite's full signed 64-bit range.
      const claimed = db.prepare(
        `SELECT ${COLUMNS} FROM scheduled_messages
         WHERE rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
         ORDER BY scheduled_for ASC, rowid ASC`,
      ).all(JSON.stringify(keys)) as ScheduledMessageRow[];

      const markSent = db.prepare(
        `UPDATE scheduled_messages SET status = 'sent', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      );
      for (const row of claimed) markSent.run(row.id);
      return claimed;
    })();
  },

  /**
   * Claims the next due pending message for one session, or returns null when
   * that session has nothing else due yet.
   */
  claimNextDueForSession(sessionId: string, now: Date): ScheduledMessageRow | null {
    const db = getConnection();
    const nowIso = now.toISOString();

    return db.transaction(() => {
      const row = db
        .prepare(
          `SELECT ${COLUMNS} FROM scheduled_messages
           WHERE session_id = ? AND status = 'pending' AND scheduled_for <= ? AND ${NOT_RETIRED_SESSION}
           ORDER BY scheduled_for ASC, rowid ASC
           LIMIT 1`
        )
        .get(sessionId, nowIso) as ScheduledMessageRow | undefined;

      if (!row) {
        return null;
      }

      db.prepare(
        `UPDATE scheduled_messages SET status = 'sent', updated_at = CURRENT_TIMESTAMP WHERE id = ?`
      ).run(row.id);

      return row;
    })();
  },

  markFailed(id: string, reason: string): void {
    getConnection()
      .prepare(
        `UPDATE scheduled_messages
         SET status = 'failed', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(reason.slice(0, 500), id);
  },

  /**
   * Puts a claimed message back to `pending` without recording a failure.
   *
   * Used when the engine deferred the turn because background work is still
   * running: nothing was sent, so the message stays visible, cancellable, and
   * due again on the next poll pass. The `sent` guard means only a row this
   * pass actually claimed can be released.
   */
  releaseClaimed(id: string): void {
    getConnection()
      .prepare(
        `UPDATE scheduled_messages
         SET status = 'pending', failure_reason = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'sent'`
      )
      .run(id);
  },

  /**
   * Cancels a pending message, or dismisses a failed one so its banner goes
   * away. Returns false when it had already fired successfully.
   */
  cancel(userId: number, id: string): boolean {
    const result = getConnection()
      .prepare(
        `UPDATE scheduled_messages
         SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ? AND status IN ('pending', 'failed')`
      )
      .run(id, userId);

    return result.changes > 0;
  },
};
