import { createHash, randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import type {
  BotCoordinatorProvider,
  BotRecord,
  BotRow,
  BotStatus,
} from '@/shared/types.js';
import { AppError, normalizeProjectPath } from '@/shared/utils.js';

const BOT_COLUMNS =
  'bot_id, project_path, slug, name, avatar, status, default_provider, default_model, default_effort, '
  + 'permission_mode, soul_prompt, working_state_json, created_at, updated_at';

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function normalizeTimestamp(value: string): string {
  const normalizedValue = SQLITE_UTC_TIMESTAMP_REGEX.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const parsed = new Date(normalizedValue);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

function normalizeBotRow<T extends BotRow | null | undefined>(row: T): T {
  if (!row) {
    return row;
  }
  return {
    ...row,
    created_at: normalizeTimestamp(row.created_at),
    updated_at: normalizeTimestamp(row.updated_at),
  };
}

/**
 * Partial update payload for `botsDb.update`.
 */
export type BotDbUpdate = {
  slug?: string;
  name?: string;
  avatar?: string | null;
  status?: BotStatus;
  defaultProvider?: BotCoordinatorProvider;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  permissionMode?: string;
  soulPrompt?: string;
  workingStateJson?: string;
};

/**
 * SQLite repository for project-scoped Bot control-plane definitions (`bots` table).
 *
 * Consumed by `server/modules/bots/` through `@/modules/database/index.js`.
 */
export const botsDb = {
  create(input: {
    botId?: string;
    projectPath: string;
    slug: string;
    name: string;
    avatar?: string | null;
    status?: BotStatus;
    defaultProvider?: BotCoordinatorProvider;
    defaultModel?: string | null;
    defaultEffort?: string | null;
    permissionMode?: string;
    soulPrompt?: string;
    workingStateJson?: string;
  }): BotRow {
    const db = getConnection();
    const botId = input.botId ?? randomUUID();
    const normalizedProjectPath = normalizeProjectPath(input.projectPath);

    projectsDb.ensureProjectPath(normalizedProjectPath);

    db.prepare(
      `INSERT INTO bots (
         bot_id, project_path, slug, name, avatar, status,
         default_provider, default_model, default_effort, permission_mode,
         soul_prompt, working_state_json
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      botId,
      normalizedProjectPath,
      input.slug,
      input.name,
      input.avatar ?? null,
      input.status ?? 'active',
      input.defaultProvider ?? 'zcode',
      input.defaultModel ?? null,
      input.defaultEffort ?? null,
      input.permissionMode ?? 'acceptEdits',
      input.soulPrompt ?? '',
      input.workingStateJson ?? '{"activeGoals":[],"blockers":[],"nextWakeupNote":""}',
    );

    const created = db
      .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE bot_id = ?`)
      .get(botId) as BotRow;
    return normalizeBotRow(created);
  },

  getById(botId: string): BotRow | null {
    const row = getConnection()
      .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE bot_id = ?`)
      .get(botId) as BotRow | undefined;
    return normalizeBotRow(row ?? null);
  },

  /** Looks up the Bot required by Bot/agenda actions without changing its workspace or visibility. */
  requireById(botId: string): BotRow {
    const row = this.getById(botId);
    if (!row) throw new AppError(`Bot not found: ${botId}`, { code: 'BOT_NOT_FOUND', statusCode: 404 });
    return row;
  },

  getByProjectSlug(projectPath: string, slug: string): BotRow | null {
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const row = getConnection()
      .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE project_path = ? AND slug = ?`)
      .get(normalizedProjectPath, slug) as BotRow | undefined;
    return normalizeBotRow(row ?? null);
  },

  /**
   * Returns the Bot bound to `projectPath` (enforcing the 1-workspace ↔ 1-Bot invariant).
   */
  getByProjectPath(projectPath: string, options: { includeArchived?: boolean } = {}): BotRow | null {
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const whereStatus = options.includeArchived ? '' : "AND status <> 'archived'";
    const row = getConnection()
      .prepare(
        `SELECT ${BOT_COLUMNS}
         FROM bots
         WHERE project_path = ? ${whereStatus}`,
      )
      .get(normalizedProjectPath) as BotRow | undefined;
    return normalizeBotRow(row ?? null);
  },

  listByProjectPath(projectPath: string, options: { includeArchived?: boolean } = {}): BotRow[] {
    const bot = this.getByProjectPath(projectPath, options);
    return bot ? [bot] : [];
  },

  /** Creation must check aliases even when the Bot or its parent project is archived. */
  listBoundWorkspacePaths(): string[] {
    return getConnection().prepare('SELECT project_path FROM bots').pluck().all() as string[];
  },

  /**
   * Lists Bots across all non-archived projects for the global sidebar Bots view.
   */
  listAll(options: { includeArchived?: boolean } = {}): BotRow[] {
    const whereStatus = options.includeArchived ? '' : "AND b.status <> 'archived'";
    const qualifiedColumns = BOT_COLUMNS
      .split(',')
      .map((column) => `b.${column.trim()}`)
      .join(', ');
    const rows = getConnection()
      .prepare(
        `SELECT ${qualifiedColumns}
         FROM bots AS b
         JOIN projects AS p ON p.project_path = b.project_path
         WHERE p.isArchived = 0 ${whereStatus}
         ORDER BY b.project_path ASC, b.created_at ASC, b.rowid ASC`,
      )
      .all() as BotRow[];
    return rows.map((row) => normalizeBotRow(row));
  },

  /** Adds counters for exactly the Bots selected by bots.service, in input order and in one SQLite snapshot. */
  withActivitySummary<T extends { botId: string }>(bots: T[]) {
    if (!bots.length) return [];
    // The low-cardinality enabled/archive flags are common; prefer the owner-key index, not a full active-table scan per Bot.
    const rows = getConnection().prepare(`
      SELECT
        (SELECT COUNT(*) FROM scheduled_jobs WHERE bot_id = ids.value) AS scheduledJobCount,
        (SELECT COUNT(*) FROM scheduled_jobs WHERE bot_id = ids.value AND likely(enabled = 1)) AS enabledScheduledJobCount,
        (SELECT COUNT(*) FROM sessions WHERE bot_id = ids.value AND likely(isArchived = 0)) AS activeSessionCount,
        (SELECT session_id FROM sessions WHERE bot_id = ids.value AND likely(isArchived = 0)
           ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, rowid DESC LIMIT 1) AS latestSessionId
      FROM json_each(?) AS ids ORDER BY ids.key
    `).all(JSON.stringify(bots.map(bot => bot.botId))) as {
      scheduledJobCount: number; enabledScheduledJobCount: number; activeSessionCount: number; latestSessionId: string | null;
    }[];
    return bots.map((bot, i) => ({ ...bot, ...rows[i]! }));
  },

  // The Bots MCP records a receipt without storing a second copy of the persona.
  createProfileProposal(botId: string, sessionId: string, soulPrompt: string, proposalId: string = randomUUID()) {
    getConnection().prepare(`
      INSERT INTO bot_profile_proposals (proposal_id, bot_id, session_id, persona_hash)
      VALUES (?, ?, ?, ?)
    `).run(proposalId, botId, sessionId, createHash('sha256').update(soulPrompt).digest('hex'));
    return proposalId;
  },

  getProfileProposal(botId: string, proposalId?: string) {
    return getConnection().prepare(`
      SELECT proposal_id AS proposalId, applied_at AS appliedAt, persona_hash AS personaHash
      FROM bot_profile_proposals WHERE bot_id = ? AND (? IS NULL OR proposal_id = ?)
      ORDER BY seq DESC LIMIT 1
    `).get(botId, proposalId ?? null, proposalId ?? null) as
      { proposalId: string; appliedAt: string | null; personaHash: string } | undefined;
  },

  // Session history joins these receipts after paging, outside the provider transcript cache.
  appliedProfileProposals(botId: string, sessionId: string) {
    const rows = getConnection().prepare(`
      SELECT proposal_id, applied_at FROM bot_profile_proposals
      WHERE bot_id = ? AND session_id = ? AND applied_at IS NOT NULL
    `).all(botId, sessionId) as { proposal_id: string; applied_at: string }[];
    return new Map(rows.map(row => [row.proposal_id, row.applied_at]));
  },

  pendingProfileNotices(botId: string, sessionId: string) {
    return getConnection().prepare(`
      SELECT proposal_id AS proposalId FROM bot_profile_proposals
      WHERE bot_id = ? AND session_id = ? AND applied_at IS NOT NULL AND notified = 0
      ORDER BY applied_at, seq
    `).all(botId, sessionId) as { proposalId: string }[];
  },

  markProfileNotified(botId: string, proposalId: string) {
    getConnection().prepare('UPDATE bot_profile_proposals SET notified = 1 WHERE bot_id = ? AND proposal_id = ?')
      .run(botId, proposalId);
  },

  applyProfileProposal(botId: string, proposalId: string, save: () => BotRecord) {
    const db = getConnection();
    return db.transaction(() => {
      const result = db.prepare(`
        UPDATE bot_profile_proposals SET applied_at = ?
        WHERE bot_id = ? AND proposal_id = ? AND applied_at IS NULL
      `).run(new Date().toISOString(), botId, proposalId);
      if (!result.changes) throw new Error('Profile proposal is no longer pending.');
      return save();
    })();
  },

  update(botId: string, patch: BotDbUpdate): BotRow | null {
    const db = getConnection();
    const assignments: string[] = [];
    const values: Array<string | null> = [];

    const push = (column: string, value: string | null) => {
      assignments.push(`${column} = ?`);
      values.push(value);
    };

    if (patch.slug !== undefined) push('slug', patch.slug);
    if (patch.name !== undefined) push('name', patch.name);
    if (patch.avatar !== undefined) push('avatar', patch.avatar);
    if (patch.status !== undefined) push('status', patch.status);
    if (patch.defaultProvider !== undefined) push('default_provider', patch.defaultProvider);
    if (patch.defaultModel !== undefined) push('default_model', patch.defaultModel);
    if (patch.defaultEffort !== undefined) push('default_effort', patch.defaultEffort);
    if (patch.permissionMode !== undefined) push('permission_mode', patch.permissionMode);
    if (patch.soulPrompt !== undefined) push('soul_prompt', patch.soulPrompt);
    if (patch.workingStateJson !== undefined) push('working_state_json', patch.workingStateJson);

    if (assignments.length === 0) {
      return this.getById(botId);
    }

    values.push(botId);
    db.prepare(
      `UPDATE bots
       SET ${assignments.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE bot_id = ?`,
    ).run(...values);

    return this.getById(botId);
  },

  updateWorkingStateJson(botId: string, workingStateJson: string): BotRow | null {
    const db = getConnection();
    const result = db
      .prepare(
        `UPDATE bots
         SET working_state_json = ?, updated_at = CURRENT_TIMESTAMP
         WHERE bot_id = ?`,
      )
      .run(workingStateJson, botId);

    if (result.changes === 0) {
      return null;
    }
    return this.getById(botId);
  },

  /**
   * Conditionally updates `working_state_json` only when the persisted value still equals
   * `expectedWorkingStateJson` (compare-and-swap), preventing background consolidation from
   * clobbering concurrent foreground workbench edits.
   */
  compareAndSwapWorkingStateJson(
    botId: string,
    expectedWorkingStateJson: string,
    nextWorkingStateJson: string,
  ): BotRow | null {
    const db = getConnection();
    const result = db
      .prepare(
        `UPDATE bots
         SET working_state_json = ?, updated_at = CURRENT_TIMESTAMP
         WHERE bot_id = ? AND working_state_json = ?`,
      )
      .run(nextWorkingStateJson, botId, expectedWorkingStateJson);

    if (result.changes === 0) {
      return null;
    }
    return this.getById(botId);
  },

  /**
   * Deletes one `bots` row by `bot_id` (used to roll back failed `createBot` workspace initialization).
   */
  deleteById(botId: string): boolean {
    const result = getConnection()
      .prepare('DELETE FROM bots WHERE bot_id = ?')
      .run(botId);
    return result.changes > 0;
  },

  /**
   * Atomically deletes a single `archived` Bot in one SQLite transaction:
   * - Refuses active Bots (`status: 'not_archived'`) so deletion is strictly a two-step flow;
   * - Unbinds historical `sessions` (`bot_id = NULL, bot_l0_snapshot = NULL`) so chats remain intact;
   * - Deletes bound `scheduled_jobs` (cascading `scheduled_job_runs`) and removes the `bots` row
   *   so the workspace `project_path` is immediately freed for future Bots.
   */
  deleteArchivedBot(botId: string):
    | { status: 'not_found' }
    | { status: 'not_archived'; bot: BotRow }
    | { status: 'deleted'; bot: BotRow; unboundSessionIds: string[]; deletedJobCount: number } {
    const db = getConnection();

    return db.transaction(() => {
      const existing = db
        .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE bot_id = ?`)
        .get(botId) as BotRow | undefined;
      if (!existing) {
        return { status: 'not_found' as const };
      }
      const normalizedBot = normalizeBotRow(existing);
      if (normalizedBot.status !== 'archived') {
        return { status: 'not_archived' as const, bot: normalizedBot };
      }

      const boundSessions = db
        .prepare('SELECT session_id FROM sessions WHERE bot_id = ?')
        .all(botId) as Array<{ session_id: string }>;
      const unboundSessionIds = boundSessions.map((row) => row.session_id);

      db.prepare(
        `UPDATE sessions
         SET bot_id = NULL, bot_l0_snapshot = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE bot_id = ?`,
      ).run(botId);

      const deletedJobs = db
        .prepare('DELETE FROM scheduled_jobs WHERE bot_id = ?')
        .run(botId);

      db.prepare('DELETE FROM bots WHERE bot_id = ?').run(botId);

      return {
        status: 'deleted' as const,
        bot: normalizedBot,
        unboundSessionIds,
        deletedJobCount: deletedJobs.changes,
      };
    })();
  },

  /**
   * Atomically transitions a Bot to `archived` and disables all enabled
   * `scheduled_jobs` bound to it in a single SQLite transaction.
   * All historical sessions, scheduled job rows, and disk ledgers remain intact (read-only).
   */
  transitionStatusAndDisableScheduledJobs(
    botId: string,
    status: 'archived' = 'archived',
  ): { bot: BotRow; disabledJobCount: number } | null {
    const db = getConnection();

    return db.transaction(() => {
      const existing = db
        .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE bot_id = ?`)
        .get(botId) as BotRow | undefined;
      if (!existing) {
        return null;
      }

      db.prepare(
        `UPDATE bots
         SET status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE bot_id = ?`,
      ).run(status, botId);

      const disabled = db
        .prepare(
          `UPDATE scheduled_jobs
           SET enabled = 0, updated_at = CURRENT_TIMESTAMP
           WHERE bot_id = ? AND enabled = 1`,
        )
        .run(botId);

      // Revoke any claimed-but-unstarted `running` runs (covering both recurring
      // and one-off jobs whose `enabled` was already flipped to 0 by `claimDue`).
      const nowIso = new Date().toISOString();
      const cancelReason = 'Bot was archived before the scheduled run started.';
      const pendingJobRows = db
        .prepare(
          `SELECT DISTINCT r.job_id
           FROM scheduled_job_runs r
           JOIN scheduled_jobs j ON j.id = r.job_id
           WHERE j.bot_id = ? AND r.status = 'running' AND r.launched_at IS NULL`,
        )
        .all(botId) as Array<{ job_id: string }>;

      if (pendingJobRows.length > 0) {
        db.prepare(
          `UPDATE scheduled_job_runs
           SET status = 'skipped', error = ?, finished_at = ?
           WHERE status = 'running'
             AND launched_at IS NULL
             AND job_id IN (SELECT id FROM scheduled_jobs WHERE bot_id = ?)`,
        ).run(cancelReason, nowIso, botId);

        const jobPlaceholders = pendingJobRows.map(() => '?').join(', ');
        db.prepare(
          `UPDATE scheduled_jobs
           SET last_run_at = ?, last_status = 'skipped', updated_at = CURRENT_TIMESTAMP
           WHERE id IN (${jobPlaceholders})`,
        ).run(nowIso, ...pendingJobRows.map((row) => row.job_id));
      }

      const updated = db
        .prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE bot_id = ?`)
        .get(botId) as BotRow;

      return {
        bot: normalizeBotRow(updated),
        disabledJobCount: disabled.changes,
      };
    })();
  },

  /**
   * Disables all enabled scheduled jobs bound to any Bot under `projectPath`
   * (used when soft-archiving a project). Keeps all Bot rows and ledgers intact.
   */
  disableScheduledJobsByProjectPath(
    projectPath: string,
  ): { botIds: string[]; disabledJobCount: number } {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);

    return db.transaction(() => {
      const botRows = db
        .prepare('SELECT bot_id FROM bots WHERE project_path = ?')
        .all(normalizedProjectPath) as Array<{ bot_id: string }>;
      const botIds = botRows.map((row) => row.bot_id);
      if (botIds.length === 0) {
        return { botIds: [], disabledJobCount: 0 };
      }

      const placeholders = botIds.map(() => '?').join(', ');
      const disabled = db
        .prepare(
          `UPDATE scheduled_jobs
           SET enabled = 0, updated_at = CURRENT_TIMESTAMP
           WHERE bot_id IN (${placeholders}) AND enabled = 1`,
        )
        .run(...botIds);

      const nowIso = new Date().toISOString();
      const pendingJobRows = db
        .prepare(
          `SELECT DISTINCT r.job_id
           FROM scheduled_job_runs r
           JOIN scheduled_jobs j ON j.id = r.job_id
           WHERE j.bot_id IN (${placeholders}) AND r.status = 'running' AND r.launched_at IS NULL`,
        )
        .all(...botIds) as Array<{ job_id: string }>;

      if (pendingJobRows.length > 0) {
        db.prepare(
          `UPDATE scheduled_job_runs
           SET status = 'skipped', error = ?, finished_at = ?
           WHERE status = 'running'
             AND launched_at IS NULL
             AND job_id IN (SELECT id FROM scheduled_jobs WHERE bot_id IN (${placeholders}))`,
        ).run('Project was archived before the scheduled run started.', nowIso, ...botIds);

        const jobPlaceholders = pendingJobRows.map(() => '?').join(', ');
        db.prepare(
          `UPDATE scheduled_jobs
           SET last_run_at = ?, last_status = 'skipped', updated_at = CURRENT_TIMESTAMP
           WHERE id IN (${jobPlaceholders})`,
        ).run(nowIso, ...pendingJobRows.map((row) => row.job_id));
      }

      return { botIds, disabledJobCount: disabled.changes };
    })();
  },

  /**
   * Atomically prepares a project force-delete before the project row is removed
   * by deleting all `scheduled_jobs` bound to any Bot under `projectPath`.
   */
  prepareProjectForceDelete(
    projectPath: string,
  ): { botIds: string[]; deletedJobCount: number } {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);

    return db.transaction(() => {
      const botRows = db
        .prepare('SELECT bot_id FROM bots WHERE project_path = ?')
        .all(normalizedProjectPath) as Array<{ bot_id: string }>;
      const botIds = botRows.map((row) => row.bot_id);
      if (botIds.length === 0) {
        return { botIds: [], deletedJobCount: 0 };
      }

      const placeholders = botIds.map(() => '?').join(', ');
      const deleted = db
        .prepare(`DELETE FROM scheduled_jobs WHERE bot_id IN (${placeholders})`)
        .run(...botIds);

      return { botIds, deletedJobCount: deleted.changes };
    })();
  },
};
