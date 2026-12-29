/**
 * Repository for the unified execution & multi-agent orchestration tables:
 * `execution_batches`, `execution_tasks`, `execution_runs`,
 * `execution_cancellation_tombstones`, and `execution_callbacks`.
 *
 * Consumers: `server/modules/execution` via the database module barrel.
 */

import { getConnection } from '@/modules/database/connection.js';
import type {
  ExecutionCallbackRow,
  ExecutionCallbackStatus,
  ExecutionRunRow,
  ExecutionTaskRow,
  ExecutionTaskState,
} from '@/shared/types.js';

type ExecutionBatchRow = {
  batch_id: string;
  principal_key: string;
  coordinator_session_id: string | null;
  expected_count: number | null;
  sealed: number;
  callback_emitted: number;
  created_at: string;
  sealed_at: string | null;
};

// A queued/leased event can outlive an upgrade. Leave historical rows on
// disk but do not claim, coalesce or recover them into new agent turns.
const RUNNABLE_CALLBACK = `NOT EXISTS (
  SELECT 1 FROM sessions s WHERE s.session_id = execution_callbacks.coordinator_session_id AND s.provider = 'cursor'
) AND NOT EXISTS (
  SELECT 1 FROM execution_tasks t
  WHERE t.task_id = execution_callbacks.task_id AND (
    t.provider = 'cursor' OR EXISTS (
      SELECT 1 FROM sessions s WHERE s.provider = 'cursor'
        AND s.session_id IN (t.worker_session_id, t.coordinator_session_id)
    )
  )
) AND (
  execution_callbacks.task_id IS NOT NULL OR execution_callbacks.batch_id IS NULL OR (
    -- Preserve a historical mixed aggregate as a whole, rather than editing its
    -- immutable contents or automatically introducing Cursor results to a live turn.
    NOT EXISTS (
      SELECT 1
      FROM json_each(CASE WHEN json_valid(execution_callbacks.payload_json)
                           THEN execution_callbacks.payload_json ELSE '{}' END, '$.tasks') item
      LEFT JOIN execution_tasks t ON t.task_id = (CASE WHEN item.type = 'object' THEN item.value ELSE '{}' END) ->> '$.taskId'
      WHERE (CASE WHEN item.type = 'object' THEN item.value ELSE '{}' END) ->> '$.provider' = 'cursor' OR t.provider = 'cursor' OR EXISTS (
        SELECT 1 FROM sessions s WHERE s.provider = 'cursor'
          AND s.session_id IN (t.worker_session_id, t.coordinator_session_id)
      )
    ) AND NOT EXISTS (
      SELECT 1 FROM execution_batches b
      JOIN execution_tasks t ON t.batch_id = b.batch_id AND t.principal_key = b.principal_key
      WHERE b.batch_id = execution_callbacks.batch_id AND t.provider = 'cursor'
        AND NOT EXISTS (
          SELECT 1 FROM execution_tasks active
          WHERE active.batch_id = b.batch_id AND active.principal_key = b.principal_key AND active.provider != 'cursor'
        )
    )
  )
)`;

const TERMINAL_STATES = new Set<ExecutionTaskState>(['succeeded', 'failed', 'cancelled', 'interrupted']);

export function isExecutionTerminalState(state: ExecutionTaskState): boolean {
  return TERMINAL_STATES.has(state);
}

/** Persistent CRUD layer for execution tasks, runs, batches, tombstones, and callback outbox rows. */
export const executionsDb = {
  // ---------------- Batches ----------------
  ensureBatch(input: {
    batchId: string;
    principalKey: string;
    coordinatorSessionId?: string | null;
    expectedCount?: number | null;
    sealed?: boolean;
  }): ExecutionBatchRow {
    const db = getConnection();
    const now = new Date().toISOString();
    const existing = db.prepare(
      'SELECT * FROM execution_batches WHERE batch_id = ?',
    ).get(input.batchId) as ExecutionBatchRow | undefined;
    if (existing) {
      if (existing.principal_key !== input.principalKey) {
        throw new Error('batchId belongs to another principal');
      }
      if (typeof input.expectedCount === 'number' && existing.expected_count === null) {
        db.prepare('UPDATE execution_batches SET expected_count = ? WHERE batch_id = ?')
          .run(input.expectedCount, input.batchId);
      }
      if (input.sealed && !existing.sealed) {
        db.prepare('UPDATE execution_batches SET sealed = 1, sealed_at = ? WHERE batch_id = ?')
          .run(now, input.batchId);
      }
      return this.getBatchById(input.batchId)!;
    }
    db.prepare(
      `INSERT INTO execution_batches (
        batch_id, principal_key, coordinator_session_id, expected_count, sealed, callback_emitted, created_at, sealed_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      input.batchId,
      input.principalKey,
      input.coordinatorSessionId ?? null,
      input.expectedCount ?? null,
      input.sealed ? 1 : 0,
      now,
      input.sealed ? now : null,
    );
    return this.getBatchById(input.batchId)!;
  },

  getBatchById(batchId: string): ExecutionBatchRow | null {
    const db = getConnection();
    return (db.prepare('SELECT * FROM execution_batches WHERE batch_id = ?').get(batchId) as ExecutionBatchRow | undefined) ?? null;
  },

  sealBatch(principalKey: string, batchId: string): ExecutionBatchRow | null {
    const db = getConnection();
    const existing = this.getBatchById(batchId);
    if (!existing || existing.principal_key !== principalKey) {
      return null;
    }
    if (!existing.sealed) {
      db.prepare('UPDATE execution_batches SET sealed = 1, sealed_at = ? WHERE batch_id = ?')
        .run(new Date().toISOString(), batchId);
    }
    return this.getBatchById(batchId);
  },

  listUnsentBatches(): ExecutionBatchRow[] {
    return getConnection().prepare(
      'SELECT * FROM execution_batches WHERE callback_emitted = 0 AND (sealed = 1 OR expected_count IS NOT NULL)',
    ).all() as ExecutionBatchRow[];
  },

  markBatchCallbackEmitted(batchId: string): boolean {
    const db = getConnection();
    const result = db.prepare(
      'UPDATE execution_batches SET callback_emitted = 1 WHERE batch_id = ? AND callback_emitted = 0',
    ).run(batchId);
    return result.changes > 0;
  },

  // ---------------- Tasks ----------------
  createTaskWithRun(input: {
    task: Omit<ExecutionTaskRow, 'created_at' | 'updated_at'>;
    run: ExecutionRunRow;
  }): { task: ExecutionTaskRow; run: ExecutionRunRow } {
    const db = getConnection();
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO execution_tasks (
          task_id, principal_key, request_id, request_fingerprint, user_id, caller_type,
          coordinator_session_id, parent_task_id, batch_id, depth,
          project_path, workspace_mode, cwd, worktree_path, worktree_branch, base_branch, base_commit_sha,
          worktree_created, worktree_cleaned_at,
          provider, model, effort, permission_mode, worker_session_id, notify_mode, timeout_sec,
          state, stop_confirmed, current_run_id, last_head_commit_sha, summary_json, error,
          created_at, started_at, ended_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )`,
      ).run(
        input.task.task_id,
        input.task.principal_key,
        input.task.request_id,
        input.task.request_fingerprint,
        input.task.user_id,
        input.task.caller_type,
        input.task.coordinator_session_id,
        input.task.parent_task_id,
        input.task.batch_id,
        input.task.depth,
        input.task.project_path,
        input.task.workspace_mode,
        input.task.cwd,
        input.task.worktree_path,
        input.task.worktree_branch,
        input.task.base_branch,
        input.task.base_commit_sha,
        input.task.worktree_created,
        input.task.worktree_cleaned_at,
        input.task.provider,
        input.task.model,
        input.task.effort,
        input.task.permission_mode,
        input.task.worker_session_id,
        input.task.notify_mode,
        input.task.timeout_sec,
        input.task.state,
        input.task.stop_confirmed,
        input.task.current_run_id,
        input.task.last_head_commit_sha,
        input.task.summary_json,
        input.task.error,
        now,
        input.task.started_at,
        input.task.ended_at,
        now,
      );
      db.prepare(
        `INSERT INTO execution_runs (
          run_id, task_id, principal_key, request_id, request_fingerprint, trigger,
          attempt_no, prompt, state, stop_confirmed, response_preview, events_path, error, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.run.run_id,
        input.run.task_id,
        input.run.principal_key,
        input.run.request_id,
        input.run.request_fingerprint,
        input.run.trigger,
        input.run.attempt_no,
        input.run.prompt,
        input.run.state,
        input.run.stop_confirmed,
        input.run.response_preview,
        input.run.events_path,
        input.run.error,
        input.run.started_at,
        input.run.ended_at,
      );
    });
    tx();
    return {
      task: this.getTaskById(input.task.task_id)!,
      run: this.getRunById(input.run.run_id)!,
    };
  },

  insertRun(run: ExecutionRunRow): ExecutionRunRow {
    const db = getConnection();
    db.prepare(
      `INSERT INTO execution_runs (
        run_id, task_id, principal_key, request_id, request_fingerprint, trigger,
        attempt_no, prompt, state, stop_confirmed, response_preview, events_path, error, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.run_id,
      run.task_id,
      run.principal_key,
      run.request_id,
      run.request_fingerprint,
      run.trigger,
      run.attempt_no,
      run.prompt,
      run.state,
      run.stop_confirmed,
      run.response_preview,
      run.events_path,
      run.error,
      run.started_at,
      run.ended_at,
    );
    return this.getRunById(run.run_id)!;
  },

  getTaskById(taskId: string): ExecutionTaskRow | null {
    const db = getConnection();
    return (db.prepare('SELECT t.*, substr(r.prompt, 1, 200) AS prompt_preview FROM execution_tasks t LEFT JOIN execution_runs r ON r.run_id = t.current_run_id WHERE t.task_id = ?').get(taskId) as ExecutionTaskRow | undefined) ?? null;
  },

  getTaskByPrincipalRequest(principalKey: string, requestId: string): ExecutionTaskRow | null {
    const db = getConnection();
    return (db.prepare(
      'SELECT * FROM execution_tasks WHERE principal_key = ? AND request_id = ?',
    ).get(principalKey, requestId) as ExecutionTaskRow | undefined) ?? null;
  },

  getTaskByWorkerSessionId(workerSessionId: string): ExecutionTaskRow | null {
    const db = getConnection();
    return (db.prepare(
      'SELECT * FROM execution_tasks WHERE worker_session_id = ?',
    ).get(workerSessionId) as ExecutionTaskRow | undefined) ?? null;
  },

  /**
   * Resolves the same globally unique worker-to-coordinator relation as
   * getTaskByWorkerSessionId, but only for the supplied sidebar page ids.
   * Missing entries and null coordinator ids both mean no parent.
   * Consumer: projects-with-sessions-fetch.service.ts.
   */
  getCoordinatorSessionIdsByWorkerIds(workerSessionIds: string[]): Map<string, string | null> {
    const parents = new Map<string, string | null>();
    if (workerSessionIds.length === 0) return parents;
    const db = getConnection();
    // Archived projects return all their sessions, not just a 200-row page.
    for (let offset = 0; offset < workerSessionIds.length; offset += 500) {
      const batch = workerSessionIds.slice(offset, offset + 500);
      const placeholders = batch.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT worker_session_id, coordinator_session_id FROM execution_tasks WHERE worker_session_id IN (${placeholders})`,
      ).all(...batch) as Array<{ worker_session_id: string; coordinator_session_id: string | null }>;
      for (const row of rows) parents.set(row.worker_session_id, row.coordinator_session_id);
    }
    return parents;
  },

  listTasks(filters: {
    principalKey?: string;
    userId?: number;
    projectPath?: string;
    coordinatorSessionId?: string;
    batchId?: string;
    states?: ExecutionTaskState[];
    approvalIds?: string[];
    limit?: number;
  } = {}): ExecutionTaskRow[] {
    const db = getConnection();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.principalKey !== undefined) {
      clauses.push('principal_key = ?');
      params.push(filters.principalKey);
    }
    if (filters.userId !== undefined) {
      clauses.push('user_id = ?');
      params.push(filters.userId);
    }
    if (filters.projectPath !== undefined) {
      clauses.push('project_path = ?');
      params.push(filters.projectPath);
    }
    if (filters.coordinatorSessionId !== undefined) {
      clauses.push('coordinator_session_id = ?');
      params.push(filters.coordinatorSessionId);
    }
    if (filters.batchId !== undefined) {
      clauses.push('batch_id = ?');
      params.push(filters.batchId);
    }
    if (filters.states && filters.states.length > 0) {
      clauses.push(`state IN (${filters.states.map(() => '?').join(', ')})`);
      params.push(...filters.states);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(filters.limit ?? 100, 500));
    // UI history limits must never hide an active turn or an outstanding approval.
    const pinned = filters.approvalIds;
    const pending = pinned?.length ? ` OR task_id IN (${pinned.map(() => '?').join(',')})` : '';
    const extra = pinned ? `UNION SELECT * FROM execution_tasks ${where || 'WHERE 1'}
      AND (state IN ('queued','preparing','running','waiting_approval')${pending})` : '';
    const values = pinned ? [...params, limit, ...params, ...pinned] : [...params, limit];
    return db.prepare(
      `SELECT t.*, substr(r.prompt, 1, 200) AS prompt_preview
       FROM (SELECT * FROM (SELECT * FROM execution_tasks ${where} ORDER BY created_at DESC LIMIT ?) ${extra}) t
       LEFT JOIN execution_runs r ON r.run_id = t.current_run_id ORDER BY t.created_at DESC`,
    ).all(...values) as ExecutionTaskRow[];
  },

  listChildSessionsByProject(projectPath: string): Array<{ worker_session_id: string; coordinator_session_id: string }> {
    const db = getConnection();
    return db.prepare(
      `SELECT worker_session_id, coordinator_session_id
       FROM execution_tasks
       WHERE project_path = ? AND worker_session_id IS NOT NULL AND coordinator_session_id IS NOT NULL`,
    ).all(projectPath) as Array<{ worker_session_id: string; coordinator_session_id: string }>;
  },

  listTasksByBatch(principalKey: string, batchId: string): ExecutionTaskRow[] {
    const db = getConnection();
    return db.prepare(
      'SELECT * FROM execution_tasks WHERE principal_key = ? AND batch_id = ? ORDER BY created_at ASC',
    ).all(principalKey, batchId) as ExecutionTaskRow[];
  },

  /** Callback rows still holding an undecided outcome for one task; such tasks must not have their records removed. */
  listActiveCallbacksByTaskId(taskId: string): ExecutionCallbackRow[] {
    const db = getConnection();
    return db.prepare(
      `SELECT * FROM execution_callbacks
       WHERE task_id = ? AND status IN ('pending', 'claimed', 'sending', 'needs_review')`,
    ).all(taskId) as ExecutionCallbackRow[];
  },

  /**
   * Removes one task's bookkeeping rows (runs, callbacks, the task row) in one
   * transaction. Cancellation tombstones and batch rows are kept on purpose:
   * the tombstone preserves requestId idempotency after the record is gone.
   * Callers must clear on-disk run directories themselves before/after.
   */
  deleteTaskCascade(taskId: string): void {
    const db = getConnection();
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM execution_runs WHERE task_id = ?').run(taskId);
      db.prepare('DELETE FROM execution_callbacks WHERE task_id = ?').run(taskId);
      db.prepare('DELETE FROM execution_tasks WHERE task_id = ?').run(taskId);
    });
    tx();
  },

  updateTask(taskId: string, patch: Partial<Omit<ExecutionTaskRow, 'task_id' | 'principal_key' | 'request_id' | 'created_at'>>): ExecutionTaskRow | null {
    const db = getConnection();
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return this.getTaskById(taskId);
    const sets = keys.map((key) => `${key} = ?`);
    const values = keys.map((key) => patch[key] ?? null);
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(taskId);
    db.prepare(`UPDATE execution_tasks SET ${sets.join(', ')} WHERE task_id = ?`).run(...values);
    return this.getTaskById(taskId);
  },

  // ---------------- Runs ----------------
  getRunById(runId: string): ExecutionRunRow | null {
    const db = getConnection();
    return (db.prepare('SELECT * FROM execution_runs WHERE run_id = ?').get(runId) as ExecutionRunRow | undefined) ?? null;
  },

  getRunByPrincipalRequest(principalKey: string, requestId: string): ExecutionRunRow | null {
    const db = getConnection();
    return (db.prepare(
      'SELECT * FROM execution_runs WHERE principal_key = ? AND request_id = ?',
    ).get(principalKey, requestId) as ExecutionRunRow | undefined) ?? null;
  },

  listRunsByTaskId(taskId: string): ExecutionRunRow[] {
    const db = getConnection();
    return db.prepare(
      'SELECT * FROM execution_runs WHERE task_id = ? ORDER BY attempt_no ASC',
    ).all(taskId) as ExecutionRunRow[];
  },

  getNextAttemptNo(taskId: string): number {
    const db = getConnection();
    const row = db.prepare(
      'SELECT COALESCE(MAX(attempt_no), 0) AS max_attempt FROM execution_runs WHERE task_id = ?',
    ).get(taskId) as { max_attempt: number };
    return (row?.max_attempt ?? 0) + 1;
  },

  updateRun(runId: string, patch: Partial<Omit<ExecutionRunRow, 'run_id' | 'task_id' | 'principal_key' | 'request_id'>>): ExecutionRunRow | null {
    const db = getConnection();
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return this.getRunById(runId);
    const sets = keys.map((key) => `${key} = ?`);
    const values = keys.map((key) => patch[key] ?? null);
    values.push(runId);
    db.prepare(`UPDATE execution_runs SET ${sets.join(', ')} WHERE run_id = ?`).run(...values);
    return this.getRunById(runId);
  },

  // ---------------- Cancellation Tombstones ----------------
  hasCancellationTombstone(principalKey: string, requestId: string): boolean {
    const db = getConnection();
    const row = db.prepare(
      'SELECT 1 FROM execution_cancellation_tombstones WHERE principal_key = ? AND request_id = ?',
    ).get(principalKey, requestId);
    return Boolean(row);
  },

  putCancellationTombstone(input: {
    principalKey: string;
    requestId: string;
    userId?: number | null;
    reason?: string | null;
    createdAt?: string;
  }): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO execution_cancellation_tombstones (principal_key, request_id, user_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(principal_key, request_id) DO NOTHING`,
    ).run(
      input.principalKey,
      input.requestId,
      input.userId ?? null,
      input.reason ?? null,
      input.createdAt ?? new Date().toISOString(),
    );
  },

  // ---------------- Callbacks Outbox ----------------
  insertCallback(callback: Omit<ExecutionCallbackRow, 'created_at' | 'updated_at'>): ExecutionCallbackRow {
    const db = getConnection();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO execution_callbacks (
        callback_id, task_id, run_id, batch_id, coordinator_session_id, payload_json,
        status, attempts, lease_owner, lease_expires_at_ms, coalesced_into_id, host_run_id, last_error,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      callback.callback_id,
      callback.task_id,
      callback.run_id,
      callback.batch_id,
      callback.coordinator_session_id,
      callback.payload_json,
      callback.status,
      callback.attempts,
      callback.lease_owner,
      callback.lease_expires_at_ms,
      callback.coalesced_into_id,
      callback.host_run_id,
      callback.last_error,
      now,
      now,
    );
    return this.getCallbackById(callback.callback_id)!;
  },

  /** Runs consumed before the batch was sealed. Rework gets a different run id. */
  acknowledgedBatchRuns(batchId: string): Set<string> {
    const rows = getConnection().prepare(
      "SELECT run_id FROM execution_callbacks WHERE batch_id = ? AND status = 'acknowledged' AND run_id IS NOT NULL",
    ).all(batchId) as Array<{ run_id: string }>;
    return new Set(rows.map(row => row.run_id));
  },

  /** Never retract a claimed or sending notification. Claiming and consuming compete for pending rows. */
  acknowledgeResult(task: ExecutionTaskRow, runId: string): boolean {
    const db = getConnection();
    const now = new Date().toISOString();
    const direct = db.prepare(
      `UPDATE execution_callbacks SET status = 'acknowledged', updated_at = ?
       WHERE task_id = ? AND run_id = ? AND status = 'pending' AND ${RUNNABLE_CALLBACK}`,
    ).run(now, task.task_id, runId);
    // A per-run notification and a sealed batch may both reference the same result.
    const changed = direct.changes > 0;
    if (!task.batch_id || !task.coordinator_session_id) return changed;

    const batch = this.getBatchById(task.batch_id);
    if (!batch) return changed;
    if (!batch.callback_emitted) {
      // Before sealing there is no aggregate to trim. Persist a terminal receipt in the same outbox.
      if (changed || task.notify_mode !== 'batch' || task.current_run_id !== runId) return changed;
      return db.prepare(
        `INSERT INTO execution_callbacks
           (callback_id, task_id, run_id, batch_id, coordinator_session_id, payload_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'acknowledged', ?, ?) ON CONFLICT(callback_id) DO NOTHING`,
      ).run(`ack-${runId}`, task.task_id, runId, task.batch_id, task.coordinator_session_id, now, now).changes > 0;
    }

    const row = db.prepare(
      `SELECT callback_id, payload_json FROM execution_callbacks
       WHERE batch_id = ? AND coordinator_session_id = ? AND task_id IS NULL AND status = 'pending' AND ${RUNNABLE_CALLBACK}`,
    ).get(task.batch_id, task.coordinator_session_id) as Pick<ExecutionCallbackRow, 'callback_id' | 'payload_json'> | undefined;
    if (!row) return changed;
    const payload = JSON.parse(row.payload_json) as { tasks: { taskId: string; runId: string }[] };
    const tasks = payload.tasks.filter(item => item.taskId !== task.task_id || item.runId !== runId);
    if (tasks.length === payload.tasks.length) return changed;
    const trimmed = db.prepare(
      `UPDATE execution_callbacks SET status = ?, payload_json = ?, updated_at = ?
       WHERE callback_id = ? AND status = 'pending'`,
    ).run(tasks.length ? 'pending' : 'acknowledged', JSON.stringify({ ...payload, tasks, totalTasks: tasks.length }),
      now, row.callback_id);
    return changed || trimmed.changes > 0;
  },

  getCallbackById(callbackId: string): ExecutionCallbackRow | null {
    const db = getConnection();
    return (db.prepare('SELECT * FROM execution_callbacks WHERE callback_id = ?').get(callbackId) as ExecutionCallbackRow | undefined) ?? null;
  },

  isRunnableCallback(callbackId: string): boolean {
    return Boolean(getConnection().prepare(
      `SELECT 1 FROM execution_callbacks WHERE callback_id = ? AND ${RUNNABLE_CALLBACK}`
    ).get(callbackId));
  },

  listCallbacks(filters: {
    callbackId?: string;
    status?: ExecutionCallbackStatus;
    coordinatorSessionId?: string;
    userId?: number;
    limit?: number;
  } = {}): ExecutionCallbackRow[] {
    const db = getConnection();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.callbackId) {
      clauses.push('c.callback_id = ?');
      params.push(filters.callbackId);
    }
    if (filters.status) {
      clauses.push('c.status = ?');
      params.push(filters.status);
    }
    if (filters.coordinatorSessionId) {
      clauses.push('c.coordinator_session_id = ?');
      params.push(filters.coordinatorSessionId);
    }
    if (filters.userId !== undefined) {
      clauses.push(`EXISTS (
        SELECT 1 FROM execution_tasks t
        WHERE (t.task_id = c.task_id OR (c.task_id IS NULL AND t.batch_id = c.batch_id))
          AND t.coordinator_session_id = c.coordinator_session_id AND t.user_id = ?
      ) AND NOT EXISTS (
        SELECT 1 FROM execution_tasks other
        WHERE c.task_id IS NULL AND other.batch_id = c.batch_id AND other.user_id IS NOT ?
      )`);
      params.push(filters.userId);
      params.push(filters.userId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(filters.limit ?? 100, 500));
    params.push(limit);
    return db.prepare(
      `SELECT c.* FROM execution_callbacks c
       ${where}
       ORDER BY c.created_at DESC
       LIMIT ?`,
    ).all(...params) as ExecutionCallbackRow[];
  },

  listPendingCallbacksReady(nowMs: number, debounceCutoffIso: string): ExecutionCallbackRow[] {
    const db = getConnection();
    return db.prepare(
      `SELECT * FROM execution_callbacks
       WHERE ${RUNNABLE_CALLBACK} AND ((status = 'pending' AND created_at <= ?)
          OR (status = 'claimed' AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?))
       ORDER BY created_at ASC`,
    ).all(debounceCutoffIso, nowMs) as ExecutionCallbackRow[];
  },

  claimPendingCallbacksForCoordinator(
    coordinatorSessionId: string,
    leaseOwner: string,
    leaseExpiresAtMs: number,
  ): ExecutionCallbackRow[] {
    const db = getConnection();
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      const rows = db.prepare(
        `SELECT * FROM execution_callbacks
         WHERE coordinator_session_id = ? AND status = 'pending' AND ${RUNNABLE_CALLBACK}
         ORDER BY created_at ASC`,
      ).all(coordinatorSessionId) as ExecutionCallbackRow[];
      if (rows.length === 0) return [];
      const update = db.prepare(
        `UPDATE execution_callbacks
         SET status = 'claimed', attempts = attempts + 1, lease_owner = ?, lease_expires_at_ms = ?, updated_at = ?
         WHERE callback_id = ? AND status = 'pending'`,
      );
      const claimed: ExecutionCallbackRow[] = [];
      for (const row of rows) {
        if (update.run(leaseOwner, leaseExpiresAtMs, now, row.callback_id).changes > 0) {
          claimed.push(this.getCallbackById(row.callback_id)!);
        }
      }
      return claimed;
    });
    return tx();
  },

  updateCallbackStatus(
    callbackIds: string[],
    status: ExecutionCallbackStatus,
    extra: {
      leaseOwner?: string | null;
      leaseExpiresAtMs?: number | null;
      coalescedIntoId?: string | null;
      hostRunId?: string | null;
      lastError?: string | null;
    } = {},
    expectedStatus?: ExecutionCallbackStatus,
  ): number {
    if (callbackIds.length === 0) return 0;
    const db = getConnection();
    const now = new Date().toISOString();
    const stmt = db.prepare(
      `UPDATE execution_callbacks
       SET status = ?,
           lease_owner = ?,
           lease_expires_at_ms = ?,
           coalesced_into_id = COALESCE(?, coalesced_into_id),
           host_run_id = COALESCE(?, host_run_id),
           last_error = ?,
           updated_at = ?
       WHERE callback_id = ? AND ${RUNNABLE_CALLBACK} ${expectedStatus === undefined ? '' : 'AND status = ?'}`,
    );
    const tx = db.transaction(() => {
      let updated = 0;
      for (const id of callbackIds) {
        updated += stmt.run(
          status,
          extra.leaseOwner ?? null,
          extra.leaseExpiresAtMs ?? null,
          extra.coalescedIntoId ?? null,
          extra.hostRunId ?? null,
          extra.lastError ?? null,
          now,
          id,
          ...(expectedStatus === undefined ? [] : [expectedStatus]),
        ).changes;
      }
      return updated;
    });
    return tx();
  },

  // ---------------- Startup Crash Recovery ----------------
  recoverAfterRestart(createCallbackId: () => string): {
    cancelledQueued: number;
    interruptedTasks: number;
    callbacksMarkedNeedsReview: number;
    callbacksRequeued: number;
  } {
    const db = getConnection();
    const now = new Date().toISOString();
    let cancelledQueued = 0;
    let interruptedTasks = 0;
    let callbacksMarkedNeedsReview = 0;
    let callbacksRequeued = 0;
    const retiredCoordinator = db.prepare("SELECT 1 FROM sessions WHERE session_id = ? AND provider = 'cursor'");


    const tx = db.transaction(() => {
      const queuedTasks = db.prepare("SELECT * FROM execution_tasks WHERE state = 'queued' AND provider != 'cursor'").all() as ExecutionTaskRow[];
      for (const task of queuedTasks) {
        db.prepare(
          `UPDATE execution_tasks
           SET state = 'cancelled', stop_confirmed = 1, error = '执行服务重启，排队任务已取消', ended_at = ?, updated_at = ?
           WHERE task_id = ?`,
        ).run(now, now, task.task_id);
        if (task.current_run_id) {
          db.prepare(
            `UPDATE execution_runs
             SET state = 'cancelled', stop_confirmed = 1, error = '执行服务重启，排队任务已取消', ended_at = ?
             WHERE run_id = ?`,
          ).run(now, task.current_run_id);
        }
        if (task.coordinator_session_id && task.notify_mode === 'each' && !retiredCoordinator.get(task.coordinator_session_id)) {
          this.insertCallback({
            callback_id: createCallbackId(),
            task_id: task.task_id,
            run_id: task.current_run_id,
            batch_id: task.batch_id,
            coordinator_session_id: task.coordinator_session_id,
            payload_json: JSON.stringify({
              type: 'task_cancelled',
              taskId: task.task_id,
              runId: task.current_run_id,
              state: 'cancelled',
              stopConfirmed: true,
              reason: 'server_restart',
            }),
            status: 'pending',
            attempts: 0,
            lease_owner: null,
            lease_expires_at_ms: null,
            coalesced_into_id: null,
            host_run_id: null,
            last_error: null,
          });
        }
        cancelledQueued += 1;
      }

      const activeTasks = db.prepare(
        "SELECT * FROM execution_tasks WHERE state IN ('preparing', 'running', 'waiting_approval') AND provider != 'cursor'",
      ).all() as ExecutionTaskRow[];
      for (const task of activeTasks) {
        const message = '执行服务重启，无法确认原执行已停止；请核对引擎与工作树现场';
        db.prepare(
          `UPDATE execution_tasks
           SET state = 'interrupted', stop_confirmed = 0, error = ?, ended_at = ?, updated_at = ?
           WHERE task_id = ?`,
        ).run(message, now, now, task.task_id);
        if (task.current_run_id) {
          db.prepare(
            `UPDATE execution_runs
             SET state = 'interrupted', stop_confirmed = 0, error = ?, ended_at = ?
             WHERE run_id = ?`,
          ).run(message, now, task.current_run_id);
        }
        if (task.coordinator_session_id && task.notify_mode === 'each' && !retiredCoordinator.get(task.coordinator_session_id)) {
          this.insertCallback({
            callback_id: createCallbackId(),
            task_id: task.task_id,
            run_id: task.current_run_id,
            batch_id: task.batch_id,
            coordinator_session_id: task.coordinator_session_id,
            payload_json: JSON.stringify({
              type: 'task_interrupted',
              taskId: task.task_id,
              runId: task.current_run_id,
              state: 'interrupted',
              stopConfirmed: false,
              reason: 'server_restart',
            }),
            status: 'pending',
            attempts: 0,
            lease_owner: null,
            lease_expires_at_ms: null,
            coalesced_into_id: null,
            host_run_id: null,
            last_error: null,
          });
        }
        interruptedTasks += 1;
      }

      callbacksMarkedNeedsReview = db.prepare(
        `UPDATE execution_callbacks
         SET status = 'needs_review', lease_owner = NULL, lease_expires_at_ms = NULL,
             last_error = '执行服务在投递过程中重启，请人工核对总控会话后决定重投或忽略', updated_at = ?
         WHERE status = 'sending' AND ${RUNNABLE_CALLBACK}`,
      ).run(now).changes;

      callbacksRequeued = db.prepare(
        `UPDATE execution_callbacks
         SET status = 'pending', lease_owner = NULL, lease_expires_at_ms = NULL, updated_at = ?
         WHERE status = 'claimed' AND ${RUNNABLE_CALLBACK}`,
      ).run(now).changes;
    });

    tx();
    return { cancelledQueued, interruptedTasks, callbacksMarkedNeedsReview, callbacksRequeued };
  },
};
