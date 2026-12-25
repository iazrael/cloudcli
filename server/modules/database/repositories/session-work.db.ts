/**
 * Session work repository.
 *
 * Remembers which sessions have a reply or background work in progress, so a
 * server that was killed can tell on its next start which ones it cut off.
 * A row is open while the work runs and is deleted when it ends. One that is
 * still open when the server starts again gets `interrupted_at` and stays as
 * the record behind the notice in that session's history.
 *
 * Rows name no owner: the runtime lock lets one server at a time use a database.
 */

import { getConnection } from '@/modules/database/connection.js';

export type SessionInterruption = {
  id: number;
  /** ISO instant of the server start that found the work unfinished. */
  interruptedAt: string;
};

export const sessionWorkDb = {
  /** Makes `sessionIds` the sessions with work in progress. */
  setOpenWork(sessionIds: string[]): void {
    const db = getConnection();
    const open = db.prepare(
      'SELECT session_id FROM session_work WHERE interrupted_at IS NULL',
    ).all() as Array<{ session_id: string }>;
    const known = new Set(open.map((row) => row.session_id));
    const current = new Set(sessionIds);
    // Selecting from `sessions` skips a run whose session row does not exist.
    const insert = db.prepare(
      'INSERT INTO session_work (session_id) SELECT session_id FROM sessions WHERE session_id = ?',
    );
    const remove = db.prepare(
      'DELETE FROM session_work WHERE session_id = ? AND interrupted_at IS NULL',
    );
    db.transaction(() => {
      for (const sessionId of current) {
        if (!known.has(sessionId)) insert.run(sessionId);
      }
      for (const sessionId of known) {
        if (!current.has(sessionId)) remove.run(sessionId);
      }
    })();
  },

  /** Marks the work the previous server left open; returns how many sessions. */
  interruptOpenWork(interruptedAt: string): number {
    return getConnection().prepare(
      'UPDATE session_work SET interrupted_at = ? WHERE interrupted_at IS NULL',
    ).run(interruptedAt).changes;
  },

  /** Every time a server restart cut this session off, oldest first. */
  listInterruptions(sessionId: string): SessionInterruption[] {
    return getConnection().prepare(`
      SELECT id, interrupted_at AS interruptedAt FROM session_work
      WHERE session_id = ? AND interrupted_at IS NOT NULL
      ORDER BY interrupted_at
    `).all(sessionId) as SessionInterruption[];
  },
};
