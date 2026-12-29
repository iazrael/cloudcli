import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

/** How a job reaches a session: a bound conversation or a fresh one per run. */
export type ScheduledJobSessionMode = 'reuse' | 'new';

/** How a job's last finished run ended. */
export type ScheduledJobStatus = 'succeeded' | 'failed' | 'skipped' | 'missed';

/** A run in flight is `running`; everything else is a finished outcome. */
export type ScheduledJobRunStatus = 'running' | ScheduledJobStatus;

export type ScheduledJobRunTrigger = 'schedule' | 'manual';

export type ScheduledJobRow = {
  id: string;
  user_id: number;
  name: string;
  provider: string;
  project_path: string;
  session_id: string | null;
  session_mode: ScheduledJobSessionMode;
  /** `reuse` only: rebind to a fresh session once the bound one is this many days old; NULL never rotates. */
  rotate_after_days: number | null;
  prompt: string;
  options: string;
  cron_expression: string;
  timezone: string;
  /** UTC instant of a one-off task; NULL for a recurring job. */
  run_at: string | null;
  enabled: number;
  next_run_at: string;
  last_run_at: string | null;
  last_status: ScheduledJobStatus | null;
  /** Bound Bot id when this job drives a project Bot; NULL for plain scheduled jobs. */
  bot_id: string | null;
  created_at: string;
  updated_at: string;
};

export type ScheduledJobRunRow = {
  id: string;
  job_id: string;
  session_id: string | null;
  trigger: ScheduledJobRunTrigger;
  status: ScheduledJobRunStatus;
  error: string | null;
  started_at: string;
  launched_at: string | null;
  finished_at: string | null;
};

/** One due occurrence handed to the dispatcher, with the run row recording it. */
export type ClaimedScheduledJob = {
  job: ScheduledJobRow;
  runId: string;
  /** True when the occurrence was too old to run and was recorded as missed. */
  missed: boolean;
};

export type ScheduledJobUpdate = {
  name?: string;
  prompt?: string;
  options?: unknown;
  cronExpression?: string;
  timezone?: string;
  runAt?: Date | null;
  provider?: string;
  projectPath?: string;
  sessionMode?: ScheduledJobSessionMode;
  sessionId?: string | null;
  rotateAfterDays?: number | null;
  nextRunAt?: Date;
  enabled?: boolean;
  botId?: string | null;
};

const JOB_COLUMNS =
  'id, user_id, name, provider, project_path, session_id, session_mode, rotate_after_days, prompt, options, '
  + 'cron_expression, timezone, run_at, enabled, next_run_at, last_run_at, last_status, bot_id, created_at, updated_at';

const RUN_COLUMNS = 'id, job_id, session_id, trigger, status, error, started_at, launched_at, finished_at';

export const scheduledJobsDb = {
  create(input: {
    userId: number;
    name: string;
    provider: string;
    projectPath: string;
    sessionId: string | null;
    sessionMode: ScheduledJobSessionMode;
    rotateAfterDays: number | null;
    prompt: string;
    options: unknown;
    cronExpression: string;
    timezone: string;
    /** Set for a one-off task; the caller has already checked it is in the future. */
    runAt: Date | null;
    nextRunAt: Date;
    botId?: string | null;
  }): ScheduledJobRow {
    const db = getConnection();
    const id = randomUUID();

    db.prepare(
      `INSERT INTO scheduled_jobs
         (id, user_id, name, provider, project_path, session_id, session_mode, rotate_after_days,
          prompt, options, cron_expression, timezone, run_at, enabled, next_run_at, bot_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      id,
      input.userId,
      input.name,
      input.provider,
      input.projectPath,
      input.sessionId,
      input.sessionMode,
      input.rotateAfterDays,
      input.prompt,
      JSON.stringify(input.options ?? {}),
      input.cronExpression,
      input.timezone,
      input.runAt ? input.runAt.toISOString() : null,
      input.nextRunAt.toISOString(),
      input.botId ?? null,
    );

    return db.prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs WHERE id = ?`).get(id) as ScheduledJobRow;
  },

  /** A user's jobs, soonest occurrence first; optionally scoped to one project, session, or Bot. */
  listForUser(userId: number, filter: { projectPath?: string; sessionId?: string; botId?: string } = {}): ScheduledJobRow[] {
    const conditions = ['user_id = ?'];
    const values: Array<string | number> = [userId];

    if (filter.projectPath) {
      conditions.push('project_path = ?');
      values.push(filter.projectPath);
    }
    if (filter.sessionId) {
      conditions.push('session_id = ?');
      values.push(filter.sessionId);
    }
    if (filter.botId) {
      conditions.push('bot_id = ?');
      values.push(filter.botId);
    }

    return getConnection()
      .prepare(
        `SELECT ${JOB_COLUMNS} FROM scheduled_jobs
         WHERE ${conditions.join(' AND ')}
         ORDER BY next_run_at ASC`
      )
      .all(...values) as ScheduledJobRow[];
  },

  /** Looks up one job by id regardless of user ownership (for dispatcher & Bot lifecycle checks). */
  getByIdUnsafe(id: string): ScheduledJobRow | null {
    const row = getConnection()
      .prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs WHERE id = ?`)
      .get(id) as ScheduledJobRow | undefined;
    return row ?? null;
  },

  /** Lists all scheduled jobs bound to a specific Bot. */
  listByBotId(botId: string): ScheduledJobRow[] {
    return getConnection()
      .prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs WHERE bot_id = ? ORDER BY next_run_at ASC`)
      .all(botId) as ScheduledJobRow[];
  },

  /** Disables all enabled scheduled jobs bound to one Bot. Returns how many rows changed. */
  disableByBotId(botId: string): number {
    const result = getConnection()
      .prepare(
        `UPDATE scheduled_jobs
         SET enabled = 0, updated_at = CURRENT_TIMESTAMP
         WHERE bot_id = ? AND enabled = 1`,
      )
      .run(botId);
    return result.changes;
  },

  /** Deletes all scheduled jobs bound to a list of Bots (used on project force-delete). */
  deleteByBotIds(botIds: string[]): number {
    if (botIds.length === 0) {
      return 0;
    }
    const placeholders = botIds.map(() => '?').join(', ');
    const result = getConnection()
      .prepare(`DELETE FROM scheduled_jobs WHERE bot_id IN (${placeholders})`)
      .run(...botIds);
    return result.changes;
  },

  getById(userId: number, id: string): ScheduledJobRow | null {
    const row = getConnection()
      .prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs WHERE id = ? AND user_id = ?`)
      .get(id, userId) as ScheduledJobRow | undefined;
    return row ?? null;
  },

  /** Applies a partial edit. Returns the updated row, or null when not owned. */
  update(userId: number, id: string, patch: ScheduledJobUpdate): ScheduledJobRow | null {
    const db = getConnection();
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];

    const push = (column: string, value: string | number | null) => {
      assignments.push(`${column} = ?`);
      values.push(value);
    };

    if (patch.name !== undefined) push('name', patch.name);
    if (patch.prompt !== undefined) push('prompt', patch.prompt);
    if (patch.options !== undefined) push('options', JSON.stringify(patch.options ?? {}));
    if (patch.cronExpression !== undefined) push('cron_expression', patch.cronExpression);
    if (patch.timezone !== undefined) push('timezone', patch.timezone);
    if (patch.runAt !== undefined) push('run_at', patch.runAt ? patch.runAt.toISOString() : null);
    if (patch.provider !== undefined) push('provider', patch.provider);
    if (patch.projectPath !== undefined) push('project_path', patch.projectPath);
    if (patch.sessionMode !== undefined) push('session_mode', patch.sessionMode);
    if (patch.sessionId !== undefined) push('session_id', patch.sessionId);
    if (patch.rotateAfterDays !== undefined) push('rotate_after_days', patch.rotateAfterDays);
    if (patch.nextRunAt !== undefined) push('next_run_at', patch.nextRunAt.toISOString());
    if (patch.enabled !== undefined) push('enabled', patch.enabled ? 1 : 0);
    if (patch.botId !== undefined) push('bot_id', patch.botId);

    if (assignments.length === 0) {
      return this.getById(userId, id);
    }

    values.push(id, userId);
    db.prepare(
      `UPDATE scheduled_jobs
       SET ${assignments.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND user_id = ?`
    ).run(...values);

    return this.getById(userId, id);
  },

  delete(userId: number, id: string): boolean {
    const result = getConnection()
      .prepare('DELETE FROM scheduled_jobs WHERE id = ? AND user_id = ?')
      .run(id, userId);
    return result.changes > 0;
  },

  /**
   * Claims every enabled job whose occurrence has arrived, in one transaction.
   *
   * Claiming does three things atomically: advances `next_run_at` (so a second
   * poll cannot fire the same occurrence), records the attempt as a run row,
   * and decides whether the occurrence is still fresh enough to run. An
   * occurrence older than `graceMs` is recorded as `missed` and skipped — a
   * recurring job has a next occurrence coming, so firing a stale one hours
   * late is worse than saying it was missed.
   *
   * `nextRunAtFor` computes the next occurrence from the current clock; it is
   * called inside the transaction so the persisted schedule and the claimed
   * row can never disagree. A one-off (`run_at` set) skips it entirely and is
   * disabled in the same transaction: its claim is its whole lifecycle.
   */
  claimDue(
    now: Date,
    options: {
      graceMs: number;
      nextRunAtFor: (job: ScheduledJobRow) => Date;
      /**
       * Optional predicate to defer claiming a job without advancing `next_run_at`,
       * disabling one-off `run_at` jobs, or inserting a run row (e.g. while the
       * owning project is undergoing force-delete).
       */
      shouldSkipJob?: (job: ScheduledJobRow) => boolean;
    },
  ): ClaimedScheduledJob[] {
    const db = getConnection();
    const nowIso = now.toISOString();

    return db.transaction(() => {
      const due = db
        .prepare(
          `SELECT ${JOB_COLUMNS} FROM scheduled_jobs
           WHERE enabled = 1 AND next_run_at <= ?
           ORDER BY next_run_at ASC`
        )
        .all(nowIso) as ScheduledJobRow[];

      const claimed: ClaimedScheduledJob[] = [];

      for (const job of due) {
        if (options.shouldSkipJob?.(job)) {
          continue;
        }
        const missed = now.getTime() - new Date(job.next_run_at).getTime() > options.graceMs;
        // A one-off has no next occurrence: claiming it consumes the only one,
        // so the job is disabled here whatever the run's outcome, and it can
        // never be mistaken for a yearly repeat.
        const once = job.run_at !== null;
        const nextRunAt = once ? new Date(job.next_run_at) : options.nextRunAtFor(job);

        db.prepare(
          once
            ? `UPDATE scheduled_jobs
               SET next_run_at = ?, enabled = 0, updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`
            : `UPDATE scheduled_jobs
               SET next_run_at = ?, updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`
        ).run(nextRunAt.toISOString(), job.id);

        const runId = randomUUID();
        db.prepare(
          `INSERT INTO scheduled_job_runs
             (id, job_id, session_id, trigger, status, error, started_at, finished_at)
           VALUES (?, ?, ?, 'schedule', ?, ?, ?, ?)`
        ).run(
          runId,
          job.id,
          // `new` jobs learn their session only when the occurrence starts.
          job.session_mode === 'reuse' ? job.session_id : null,
          missed ? 'missed' : 'running',
          missed ? 'The server was down when this occurrence was due.' : null,
          nowIso,
          missed ? nowIso : null,
        );

        if (missed) {
          db.prepare(
            `UPDATE scheduled_jobs
             SET last_run_at = ?, last_status = 'missed', updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`
          ).run(nowIso, job.id);
        }

        claimed.push({ job, runId, missed });
      }

      return claimed;
    })();
  },

  insertRun(input: {
    jobId: string;
    sessionId: string | null;
    trigger: ScheduledJobRunTrigger;
    status: ScheduledJobRunStatus;
    startedAt?: Date;
  }): ScheduledJobRunRow {
    const db = getConnection();
    const id = randomUUID();
    const startedAtIso = (input.startedAt ?? new Date()).toISOString();

    db.prepare(
      `INSERT INTO scheduled_job_runs (id, job_id, session_id, trigger, status, started_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, input.jobId, input.sessionId, input.trigger, input.status, startedAtIso);

    return db.prepare(`SELECT ${RUN_COLUMNS} FROM scheduled_job_runs WHERE id = ?`).get(id) as ScheduledJobRunRow;
  },

  /** Looks up one run row by id so the dispatcher can verify pre-run authorization (AC-3). */
  getRunById(runId: string): ScheduledJobRunRow | null {
    const row = getConnection()
      .prepare(`SELECT ${RUN_COLUMNS} FROM scheduled_job_runs WHERE id = ?`)
      .get(runId) as ScheduledJobRunRow | undefined;
    return row ?? null;
  },

  /**
   * Resolves the owning scheduled job id for each given session: the bound
   * session of a `reuse` job (`scheduled_jobs.session_id`) and every session
   * an occurrence ran in, including the fresh sessions `new` jobs create
   * (`scheduled_job_runs.session_id`). Absent keys mean the session is not
   * tied to a scheduled job. Run rows are read after job rows so a recorded
   * occurrence wins over a still-bound session.
   */
  getScheduledJobSessionIds(sessionIds: string[]): Map<string, string> {
    const map = new Map<string, string>();
    if (sessionIds.length === 0) {
      return map;
    }
    const placeholders = sessionIds.map(() => '?').join(',');
    const db = getConnection();
    const boundRows = db
      .prepare(`SELECT id, session_id FROM scheduled_jobs WHERE session_id IN (${placeholders})`)
      .all(...sessionIds) as Array<{ id: string; session_id: string | null }>;
    for (const row of boundRows) {
      if (row.session_id) {
        map.set(row.session_id, row.id);
      }
    }
    const runRows = db
      .prepare(`SELECT job_id, session_id FROM scheduled_job_runs WHERE session_id IN (${placeholders})`)
      .all(...sessionIds) as Array<{ job_id: string; session_id: string | null }>;
    for (const row of runRows) {
      if (row.session_id) {
        map.set(row.session_id, row.job_id);
      }
    }
    return map;
  },

  /**
   * Marks any claimed-but-unstarted (`status = 'running' AND launched_at IS NULL`)
   * run rows for `jobId` as `skipped` inside a single transaction (e.g. when a
   * one-off or recurring job is manually disabled after `claimDue` but before its
   * provider engine launch).
   */
  cancelRunningRunsByJobId(jobId: string, reason: string): number {
    const db = getConnection();
    const nowIso = new Date().toISOString();
    const clippedReason = reason.slice(0, 500);

    return db.transaction(() => {
      const updated = db
        .prepare(
          `UPDATE scheduled_job_runs
           SET status = 'skipped', error = ?, finished_at = ?
           WHERE job_id = ? AND status = 'running' AND launched_at IS NULL`,
        )
        .run(clippedReason, nowIso, jobId);

      if (updated.changes > 0) {
        db.prepare(
          `UPDATE scheduled_jobs
           SET last_run_at = ?, last_status = 'skipped', updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        ).run(nowIso, jobId);
      }

      return updated.changes;
    })();
  },

  /**
   * Atomically consumes the revocable launch permit for a claimed-but-unstarted run
   * right before the provider engine takes over.
   *
   * Rejects (and settles as `skipped` if still `running`) when the job was removed,
   * a recurring scheduled job was disabled, or `verifyAuthorized` rejects (e.g. Bot
   * paused/archived or project archived). Once `launched_at` is stamped, subsequent
   * pre-launch cancellations cannot retroactively flip this run to `skipped`.
   */
  consumeLaunchPermit(
    runId: string,
    verifyAuthorized?: (
      job: ScheduledJobRow,
      run: ScheduledJobRunRow,
    ) => { allowed: true } | { allowed: false; reason: string },
  ): { allowed: true } | { allowed: false; alreadySettled: boolean; reason: string } {
    const db = getConnection();
    const nowIso = new Date().toISOString();

    return db.transaction(() => {
      const runRow = db
        .prepare(`SELECT ${RUN_COLUMNS} FROM scheduled_job_runs WHERE id = ?`)
        .get(runId) as ScheduledJobRunRow | undefined;
      if (!runRow) {
        return {
          allowed: false as const,
          alreadySettled: false,
          reason: 'Scheduled job run record no longer exists.',
        };
      }
      if (runRow.status !== 'running') {
        return {
          allowed: false as const,
          alreadySettled: true,
          reason: runRow.error ?? 'Scheduled job run was cancelled before execution started.',
        };
      }
      if (runRow.launched_at !== null) {
        return {
          allowed: false as const,
          alreadySettled: false,
          reason: 'Scheduled job run launch permit was already consumed.',
        };
      }

      const settleSkipped = (jobId: string | null, reason: string) => {
        const clippedReason = reason.slice(0, 500);
        const updated = db
          .prepare(
            `UPDATE scheduled_job_runs
             SET status = 'skipped', error = ?, finished_at = ?
             WHERE id = ? AND status = 'running' AND launched_at IS NULL`,
          )
          .run(clippedReason, nowIso, runId);
        if (updated.changes > 0 && jobId) {
          db.prepare(
            `UPDATE scheduled_jobs
             SET last_run_at = ?, last_status = 'skipped', updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
          ).run(nowIso, jobId);
        }
      };

      const latestJob = db
        .prepare(`SELECT ${JOB_COLUMNS} FROM scheduled_jobs WHERE id = ?`)
        .get(runRow.job_id) as ScheduledJobRow | undefined;
      if (!latestJob) {
        const reason = 'Scheduled job no longer exists.';
        settleSkipped(null, reason);
        return { allowed: false as const, alreadySettled: true, reason };
      }

      if (runRow.trigger === 'schedule' && latestJob.run_at === null && latestJob.enabled !== 1) {
        const reason = 'Scheduled job was disabled before execution started.';
        settleSkipped(latestJob.id, reason);
        return { allowed: false as const, alreadySettled: true, reason };
      }

      if (verifyAuthorized) {
        const auth = verifyAuthorized(latestJob, runRow);
        if (!auth.allowed) {
          settleSkipped(latestJob.id, auth.reason);
          return { allowed: false as const, alreadySettled: true, reason: auth.reason };
        }
      }

      const consumed = db
        .prepare(
          `UPDATE scheduled_job_runs
           SET launched_at = ?
           WHERE id = ? AND status = 'running' AND launched_at IS NULL`,
        )
        .run(nowIso, runId);
      if (consumed.changes === 0) {
        return {
          allowed: false as const,
          alreadySettled: true,
          reason: 'Scheduled job run was cancelled before execution started.',
        };
      }

      return { allowed: true as const };
    })();
  },

  /** Fills in the session a run actually happened in (created late for `new` jobs). */
  setRunSession(runId: string, sessionId: string): void {
    getConnection()
      .prepare('UPDATE scheduled_job_runs SET session_id = ? WHERE id = ?')
      .run(sessionId, runId);
  },

  finishRun(
    runId: string,
    status: ScheduledJobStatus,
    error: string | null,
    finishedAt: Date = new Date(),
  ): void {
    getConnection()
      .prepare(
        `UPDATE scheduled_job_runs
         SET status = ?, error = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(status, error ? error.slice(0, 500) : null, finishedAt.toISOString(), runId);
  },

  /**
   * Atomically settles a run and mirrors its terminal outcome onto `scheduled_jobs`
   * ONLY while the run is still in `running` state. Returns `false` if the run was
   * already settled (e.g. marked `skipped` before launch), preventing overwrites.
   */
  finishRunIfRunning(
    runId: string,
    jobId: string,
    status: ScheduledJobStatus,
    error: string | null,
    finishedAt: Date = new Date(),
  ): boolean {
    const db = getConnection();
    const nowIso = finishedAt.toISOString();

    return db.transaction(() => {
      const updated = db
        .prepare(
          `UPDATE scheduled_job_runs
           SET status = ?, error = ?, finished_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(status, error ? error.slice(0, 500) : null, nowIso, runId);

      if (updated.changes === 0) {
        return false;
      }

      db.prepare(
        `UPDATE scheduled_jobs
         SET last_run_at = ?, last_status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      ).run(nowIso, status, jobId);

      return true;
    })();
  },

  /** Mirrors a finished run onto the job so the list can show it without a join. */
  recordJobOutcome(jobId: string, status: ScheduledJobStatus, finishedAt: Date = new Date()): void {
    getConnection()
      .prepare(
        `UPDATE scheduled_jobs
         SET last_run_at = ?, last_status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(finishedAt.toISOString(), status, jobId);
  },

  listRuns(jobId: string, limit: number): ScheduledJobRunRow[] {
    return getConnection()
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM scheduled_job_runs
         WHERE job_id = ?
         ORDER BY started_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(jobId, limit) as ScheduledJobRunRow[];
  },

  /**
   * Lists all retained runs across every scheduled job bound to `botId` in a single JOIN query,
   * eliminating per-job N+1 lookups and avoiding premature per-job truncation in the Bot Activity feed.
   */
  listRunsByBotId(botId: string): Array<ScheduledJobRunRow & {
    job_name: string;
    job_provider: string;
    job_cron_expression: string;
  }> {
    return getConnection()
      .prepare(
        `SELECT r.id, r.job_id, r.session_id, r.trigger, r.status, r.error,
                r.started_at, r.launched_at, r.finished_at,
                j.name AS job_name, j.provider AS job_provider, j.cron_expression AS job_cron_expression
         FROM scheduled_job_runs r
         INNER JOIN scheduled_jobs j ON j.id = r.job_id
         WHERE j.bot_id = ?
         ORDER BY COALESCE(r.finished_at, r.started_at) DESC, r.rowid DESC`
      )
      .all(botId) as Array<ScheduledJobRunRow & {
      job_name: string;
      job_provider: string;
      job_cron_expression: string;
    }>;
  },

  /** Bounds one job's history so a per-minute job cannot grow the DB forever. */
  pruneRuns(jobId: string, keep: number): void {
    getConnection()
      .prepare(
        `DELETE FROM scheduled_job_runs
         WHERE job_id = ? AND id NOT IN (
           SELECT id FROM scheduled_job_runs
           WHERE job_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?
         )`
      )
      .run(jobId, jobId, keep);
  },

  /**
   * Marks runs left `running` by a crash or restart as failed.
   *
   * A run row outlives the process that created it; without this sweep it
   * would show as running forever after the server came back.
   */
  sweepRunningRuns(reason: string): number {
    const db = getConnection();
    const nowIso = new Date().toISOString();

    return db.transaction(() => {
      const stranded = db
        .prepare(`SELECT r.id, r.job_id FROM scheduled_job_runs r
                  WHERE r.status = 'running' AND NOT EXISTS (
                    SELECT 1 FROM scheduled_jobs j WHERE j.id = r.job_id AND j.provider = 'cursor'
                  )`)
        .all() as Array<{ id: string; job_id: string }>;

      for (const run of stranded) {
        db.prepare(
          `UPDATE scheduled_job_runs
           SET status = 'failed', error = ?, finished_at = ?
           WHERE id = ?`
        ).run(reason.slice(0, 500), nowIso, run.id);
        db.prepare(
          `UPDATE scheduled_jobs
           SET last_run_at = ?, last_status = 'failed', updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(nowIso, run.job_id);
      }

      return stranded.length;
    })();
  },
};
