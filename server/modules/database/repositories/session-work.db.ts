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

/** A session with work in progress. Consumer: the providers module's session work tracker. */
export type SessionWork = {
  sessionId: string;
  /** False when the work can have ended without its record being closed yet. */
  certain: boolean;
};

export type SessionInterruption = {
  id: number;
  /** ISO instant of the server start that found the work unfinished. */
  interruptedAt: string;
  /** False when the work may have ended just before the server did. */
  certain: boolean;
};

export const sessionWorkDb = {
  /** Makes `work` the sessions with work in progress. */
  setOpenWork(work: SessionWork[]): void {
    const db = getConnection();
    const open = db.prepare(
      'SELECT session_id, certain FROM session_work WHERE interrupted_at IS NULL',
    ).all() as Array<{ session_id: string; certain: number }>;
    const known = new Map(open.map((row) => [row.session_id, row.certain === 1]));
    const current = new Set(work.map(({ sessionId }) => sessionId));
    // Selecting from `sessions` skips a run whose session row does not exist.
    const insert = db.prepare(
      'INSERT INTO session_work (session_id, certain) SELECT session_id, ? FROM sessions WHERE session_id = ?',
    );
    const update = db.prepare(
      'UPDATE session_work SET certain = ? WHERE session_id = ? AND interrupted_at IS NULL',
    );
    const remove = db.prepare(
      'DELETE FROM session_work WHERE session_id = ? AND interrupted_at IS NULL',
    );
    db.transaction(() => {
      for (const { sessionId, certain } of work) {
        if (!known.has(sessionId)) insert.run(Number(certain), sessionId);
        else if (known.get(sessionId) !== certain) update.run(Number(certain), sessionId);
      }
      for (const sessionId of known.keys()) {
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
    const rows = getConnection().prepare(`
      SELECT id, interrupted_at AS interruptedAt, certain FROM session_work
      WHERE session_id = ? AND interrupted_at IS NOT NULL
      ORDER BY interrupted_at
    `).all(sessionId) as Array<{ id: number; interruptedAt: string; certain: number }>;
    return rows.map((row) => ({ ...row, certain: row.certain === 1 }));
  },
};
