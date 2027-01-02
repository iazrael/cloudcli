import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Database } from 'better-sqlite3';

import { APP_CONFIG_TABLE_SCHEMA_SQL, ASYNC_TASKS_TABLE_SCHEMA_SQL, BOTS_TABLE_SCHEMA_SQL, BOT_AGENDA_SCHEMA_SQL, BOT_TELEMETRY_TABLE_SCHEMA_SQL, EXECUTION_BATCHES_TABLE_SCHEMA_SQL, EXECUTION_CALLBACKS_TABLE_SCHEMA_SQL, EXECUTION_CANCELLATION_TOMBSTONES_TABLE_SCHEMA_SQL, EXECUTION_INDEXES_SQL, EXECUTION_RUNS_TABLE_SCHEMA_SQL, EXECUTION_TASKS_TABLE_SCHEMA_SQL, LAST_SCANNED_AT_SQL, NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL, PROJECTS_TABLE_SCHEMA_SQL, PROVIDER_MODELS_TABLE_SCHEMA_SQL, PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL, SESSION_DRAFTS_TABLE_SCHEMA_SQL, SESSION_TURN_FAILURES_TABLE_SCHEMA_SQL, SESSION_WORK_TABLE_SCHEMA_SQL, SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL, SCHEDULED_JOBS_TABLE_SCHEMA_SQL, SCHEDULED_JOB_RUNS_TABLE_SCHEMA_SQL, SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL, SESSIONS_TABLE_SCHEMA_SQL, TASK_CONTINUATION_EVENTS_TABLE_SCHEMA_SQL, TASK_CONTINUATION_MANUAL_ACTIONS_TABLE_SCHEMA_SQL, USER_PREFERENCES_TABLE_SCHEMA_SQL, USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL, VAPID_KEYS_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';

const SQLITE_UUID_SQL = `
lower(hex(randomblob(4))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(6)))
`;

type TableInfoRow = {
  name: string;
  pk: number;
};

const addColumnToTableIfNotExists = (
  db: Database,
  tableName: string,
  columnNames: string[],
  columnName: string,
  columnType: string
) => {
  if (!columnNames.includes(columnName)) {
    console.log(`Running migration: Adding ${columnName} column to ${tableName} table`);
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`);
  }
};

const tableExists = (db: Database, tableName: string): boolean =>
  Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );

const getTableInfo = (db: Database, tableName: string): TableInfoRow[] =>
  db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];

const migrateLegacySessionNames = (db: Database): void => {
  const hasLegacySessionNamesTable = tableExists(db, 'session_names');
  const hasSessionsTable = tableExists(db, 'sessions');

  if (!hasLegacySessionNamesTable) {
    return;
  }

  if (hasSessionsTable) {
    console.log('Running migration: Merging session_names into sessions');
    db.exec(`
      INSERT INTO sessions (session_id, provider, custom_name, created_at, updated_at)
      SELECT
        session_id,
        COALESCE(provider, 'claude'),
        custom_name,
        COALESCE(created_at, CURRENT_TIMESTAMP),
        COALESCE(updated_at, CURRENT_TIMESTAMP)
      FROM session_names
      WHERE true
      ON CONFLICT(session_id) DO UPDATE SET
        provider = excluded.provider,
        custom_name = COALESCE(excluded.custom_name, sessions.custom_name),
        created_at = COALESCE(sessions.created_at, excluded.created_at),
        updated_at = COALESCE(excluded.updated_at, sessions.updated_at)
    `);
    db.exec('DROP TABLE session_names');
    return;
  }

  console.log('Running migration: Renaming session_names table to sessions');
  db.exec('ALTER TABLE session_names RENAME TO sessions');
};

const migrateLegacyWorkspaceTableIntoProjects = (db: Database): void => {
  db.exec(PROJECTS_TABLE_SCHEMA_SQL);

  if (!tableExists(db, 'workspace_original_paths')) {
    return;
  }

  console.log('Running migration: Migrating workspace_original_paths data into projects');
  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      CASE
        WHEN workspace_id IS NULL OR trim(workspace_id) = ''
        THEN ${SQLITE_UUID_SQL}
        ELSE workspace_id
      END,
      workspace_path,
      custom_workspace_name,
      COALESCE(isStarred, 0),
      0
    FROM workspace_original_paths
    WHERE workspace_path IS NOT NULL AND trim(workspace_path) <> ''
    ON CONFLICT(project_path) DO UPDATE SET
      custom_project_name = COALESCE(projects.custom_project_name, excluded.custom_project_name),
      isStarred = COALESCE(projects.isStarred, excluded.isStarred)
  `);
};

const rebuildProjectsTableWithPrimaryKeySchema = (db: Database): void => {
  const hasProjectsTable = tableExists(db, 'projects');
  if (!hasProjectsTable) {
    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    return;
  }

  const projectsTableInfo = getTableInfo(db, 'projects');
  const columnNames = projectsTableInfo.map((column) => column.name);
  const hasProjectIdPrimaryKey = projectsTableInfo.some(
    (column) => column.name === 'project_id' && column.pk === 1,
  );

  if (hasProjectIdPrimaryKey) {
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'custom_project_name', 'TEXT DEFAULT NULL');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isStarred', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    db.exec(`
      UPDATE projects
      SET project_id = ${SQLITE_UUID_SQL}
      WHERE project_id IS NULL OR trim(project_id) = ''
    `);
    return;
  }

  console.log('Running migration: Rebuilding projects table to enforce project_id primary key');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const customProjectNameExpression = columnNames.includes('custom_project_name')
    ? 'custom_project_name'
    : columnNames.includes('custom_workspace_name')
      ? 'custom_workspace_name'
      : 'NULL';

  const isStarredExpression = columnNames.includes('isStarred') ? 'COALESCE(isStarred, 0)' : '0';

  const isArchivedExpression = columnNames.includes('isArchived') ? 'COALESCE(isArchived, 0)' : '0';

  const projectIdExpression = columnNames.includes('project_id')
    ? `CASE
         WHEN project_id IS NULL OR trim(project_id) = ''
         THEN ${SQLITE_UUID_SQL}
         ELSE project_id
       END`
    : SQLITE_UUID_SQL;

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS projects__new');
    db.exec(`
      CREATE TABLE projects__new (
        project_id TEXT PRIMARY KEY NOT NULL,
        project_path TEXT NOT NULL UNIQUE,
        custom_project_name TEXT DEFAULT NULL,
        isStarred BOOLEAN DEFAULT 0,
        isArchived BOOLEAN DEFAULT 0
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          ${projectPathExpression} AS project_path,
          ${customProjectNameExpression} AS custom_project_name,
          ${isStarredExpression} AS isStarred,
          ${isArchivedExpression} AS isArchived,
          ${projectIdExpression} AS candidate_project_id,
          rowid AS source_rowid
        FROM projects
        WHERE ${projectPathExpression} IS NOT NULL AND trim(${projectPathExpression}) <> ''
      ),
      deduped_paths AS (
        SELECT
          project_path,
          custom_project_name,
          isStarred,
          isArchived,
          candidate_project_id,
          source_rowid,
          ROW_NUMBER() OVER (PARTITION BY project_path ORDER BY source_rowid) AS project_path_rank
        FROM source_rows
      ),
      prepared_rows AS (
        SELECT
          CASE
            WHEN ROW_NUMBER() OVER (PARTITION BY candidate_project_id ORDER BY source_rowid) = 1
            THEN candidate_project_id
            ELSE ${SQLITE_UUID_SQL}
          END AS project_id,
          project_path,
          custom_project_name,
          isStarred,
          isArchived
        FROM deduped_paths
        WHERE project_path_rank = 1
      )
      INSERT INTO projects__new (
        project_id,
        project_path,
        custom_project_name,
        isStarred,
        isArchived
      )
      SELECT
        project_id,
        project_path,
        custom_project_name,
        isStarred,
        isArchived
      FROM prepared_rows
    `);
    db.exec('DROP TABLE projects');
    db.exec('ALTER TABLE projects__new RENAME TO projects');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

const rebuildSessionsTableWithProjectSchema = (db: Database): void => {
  const hasSessions = tableExists(db, 'sessions');
  if (!hasSessions) {
    db.exec(SESSIONS_TABLE_SCHEMA_SQL);
    return;
  }

  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);
  const primaryKeyColumns = sessionsTableInfo
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);

  const shouldRebuild =
    !columnNames.includes('project_path') ||
    primaryKeyColumns.length !== 1 ||
    primaryKeyColumns[0] !== 'session_id' ||
    !columnNames.includes('provider');

  if (!shouldRebuild) {
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'jsonl_path', 'TEXT');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'created_at', 'DATETIME');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'updated_at', 'DATETIME');
    db.exec('UPDATE sessions SET isArchived = COALESCE(isArchived, 0)');
    db.exec('UPDATE sessions SET created_at = COALESCE(created_at, CURRENT_TIMESTAMP)');
    db.exec('UPDATE sessions SET updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)');
    return;
  }

  console.log('Running migration: Rebuilding sessions table to project-based schema');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const providerExpression = columnNames.includes('provider')
    ? "COALESCE(provider, 'claude')"
    : "'claude'";

  const customNameExpression = columnNames.includes('custom_name')
    ? 'custom_name'
    : 'NULL';

  const jsonlPathExpression = columnNames.includes('jsonl_path')
    ? 'jsonl_path'
    : 'NULL';

  const isArchivedExpression = columnNames.includes('isArchived')
    ? 'COALESCE(isArchived, 0)'
    : '0';

  const createdAtExpression = columnNames.includes('created_at')
    ? 'COALESCE(created_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  const updatedAtExpression = columnNames.includes('updated_at')
    ? 'COALESCE(updated_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS sessions__new');
    db.exec(`
      CREATE TABLE sessions__new (
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'claude',
        custom_name TEXT,
        project_path TEXT,
        jsonl_path TEXT,
        isArchived BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id),
        FOREIGN KEY (project_path) REFERENCES projects(project_path)
        ON DELETE SET NULL
        ON UPDATE CASCADE
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          session_id,
          ${providerExpression} AS provider,
          ${customNameExpression} AS custom_name,
          ${projectPathExpression} AS project_path,
          ${jsonlPathExpression} AS jsonl_path,
          ${isArchivedExpression} AS isArchived,
          ${createdAtExpression} AS created_at,
          ${updatedAtExpression} AS updated_at,
          rowid AS source_rowid
        FROM sessions
        WHERE session_id IS NOT NULL AND trim(session_id) <> ''
      ),
      ranked_rows AS (
        SELECT
          session_id,
          provider,
          custom_name,
          project_path,
          jsonl_path,
          isArchived,
          created_at,
          updated_at,
          ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, source_rowid DESC
          ) AS session_rank
        FROM source_rows
      )
      INSERT INTO sessions__new (
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      )
      SELECT
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      FROM ranked_rows
      WHERE session_rank = 1
    `);
    db.exec('DROP TABLE sessions');
    db.exec('ALTER TABLE sessions__new RENAME TO sessions');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

/**
 * Adds the `provider_session_id` mapping column used by the session gateway.
 *
 * Rows that existed before this migration were always keyed directly by the
 * provider-native session id, so backfilling `provider_session_id` with
 * `session_id` keeps every legacy row resolvable through the new mapping.
 */
const addProviderSessionIdMapping = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  // Once the column exists, NULL means an app draft has never acquired a
  // native transcript. It is not a migration marker.
  if (columnNames.includes('provider_session_id')) return;
  db.transaction(() => {
    db.exec('ALTER TABLE sessions ADD COLUMN provider_session_id TEXT');
    db.exec('UPDATE sessions SET provider_session_id = session_id');
  })();
};

/**
 * Adds the `forked_from_session_id` column recording where a branched session
 * came from.
 *
 * Nothing is backfilled: a session that predates forking was not forked.
 */
/**
 * Adds the transcript path to the superseded-session record.
 *
 * Only rows written before this column existed lack it, and there is nothing
 * to backfill from — the session stopped pointing at that file when the row
 * was created — so they keep a NULL and the delete path skips them.
 */
const addSupersededTranscriptPathColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'jsonl_path', 'TEXT');
};

/**
 * Adds the reason a session left a provider session behind.
 *
 * Every row written before clearing context existed came from an edit, which
 * is what the column defaults to.
 */
const addSupersededReasonColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'reason', "TEXT NOT NULL DEFAULT 'edit'");
};

const addForkedFromSessionIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'forked_from_session_id', 'TEXT');
};

/**
 * Adds the `model` column that records which model each session runs with.
 *
 * Left NULL for pre-existing rows on purpose: the model resolver falls back to
 * the provider-native lookup for sessions the app has never sent on, so a
 * backfilled guess would only mask the real value.
 */
const addSessionModelColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'model', 'TEXT');
};

/**
 * Adds the `effort` column that records a session's reasoning-effort choice.
 *
 * Existing rows stay NULL so clients can continue falling back to their
 * per-provider preference until the user selects an effort or sends a turn.
 */
const addSessionEffortColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'effort', 'TEXT');
};

/**
 * Adds the worktree columns that record where a session actually runs when an
 * engine rebound it into a git worktree of its owning project.
 *
 * Existing rows stay NULL — correct by default, since only sessions whose
 * synchronizer resolves a worktree placement ever write these columns, and
 * each synchronizer scan refreshes them from engine state.
 */
const addSessionWorktreeColumns = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'worktree_path', 'TEXT');
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'worktree_branch', 'TEXT');
};

/**
 * Adds the `name_locked` flag that marks sessions the user renamed in the app.
 *
 * Existing rows default to 0 (follow the engine) on purpose: names synced from
 * engine storage before this column existed were engine-derived, and pre-existing
 * first-sentence names should still be able to grow into engine titles.
 */
const addSessionNameLockedColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'name_locked', 'INTEGER DEFAULT 0');
};

/**
 * Adds the `isPinned` flag the sidebar orders pinned sessions by.
 *
 * Existing rows default to 0: nothing was pinned before the column existed.
 */
const addSessionPinnedColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'isPinned', 'BOOLEAN DEFAULT 0');
};

/**
 * Adds the `permission_mode` column that records a session's permission mode.
 *
 * Existing rows stay NULL; the composer then falls back to the mode it kept in
 * browser storage for that session before this column existed.
 */
const addSessionPermissionModeColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'permission_mode', 'TEXT');
};

/**
 * Adds the reasoning-effort metadata columns to the custom-model library.
 *
 * Existing rows stay NULL on purpose: no effort levels were ever declared for
 * them, and a guessed list could offer levels the model rejects. Those models
 * keep hiding the composer's Reasoning section until the user declares levels.
 */
const addProviderModelEffortColumns = (db: Database): void => {
  const columnNames = getTableInfo(db, 'provider_models').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'provider_models', columnNames, 'effort_values', 'TEXT DEFAULT NULL');
  addColumnToTableIfNotExists(db, 'provider_models', columnNames, 'effort_default', 'TEXT DEFAULT NULL');
};

/**
 * Adds the `run_at` column that marks a job as a one-off.
 *
 * Existing rows stay NULL, which is exactly their meaning: every job created
 * before this column existed was a recurring cron job.
 */
const addScheduledJobRunAtColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'scheduled_jobs').map((column) => column.name);

  addColumnToTableIfNotExists(db, 'scheduled_jobs', columnNames, 'run_at', 'DATETIME');
};

/**
 * Adds the `rotate_after_days` column that lets a `reuse` job roll over to a
 * fresh session. Existing rows stay NULL: they keep reusing one session.
 */
const addScheduledJobRotateAfterDaysColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'scheduled_jobs').map((column) => column.name);

  addColumnToTableIfNotExists(db, 'scheduled_jobs', columnNames, 'rotate_after_days', 'INTEGER');
};

/**
 * Adds the `bot_id` column binding a session to one project-scoped Bot.
 * Existing rows stay NULL (plain non-Bot sessions).
 */
const addSessionBotIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'bot_id', 'TEXT DEFAULT NULL');
};

/**
 * Adds the `bot_l0_snapshot` column freezing the first-turn L0 Bot system prompt
 * per session for native-instruction engines (Claude/Codex). Cleared on `/clear`
 * or first-prompt detach so edits to a Bot's L0 only affect new or cleared sessions.
 */
const addSessionBotL0SnapshotColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'bot_l0_snapshot', 'TEXT DEFAULT NULL');
};

/**
 * Adds the `auto_title_status` column persisting one-shot local automatic title
 * outcomes ('generated' | 'failed' | 'legacy') across restarts. Pre-existing
 * Antigravity sessions with a non-placeholder name are marked 'legacy' once so
 * subsequent turns do not overwrite historical titles.
 */
const addSessionAutoTitleStatusColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  if (columnNames.includes('auto_title_status')) {
    return;
  }
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'auto_title_status', 'TEXT DEFAULT NULL');
  db.exec(`
    UPDATE sessions
    SET auto_title_status = 'legacy'
    WHERE provider = 'antigravity'
      AND provider_session_id IS NOT NULL
      AND auto_title_status IS NULL
      AND custom_name IS NOT NULL
      AND trim(custom_name) NOT IN (
        '',
        'New Session',
        'Untitled Session',
        'Untitled Antigravity Session',
        'Antigravity Session'
      )
  `);
};

/**
 * Adds the `title_source` column recording the canonical owner of `custom_name`
 * ('placeholder' | 'content' | 'engine' | 'ai' | 'engine_user' | 'user') and
 * backfills existing rows once without altering legacy `name_locked` or
 * `auto_title_status` columns.
 */
const addSessionTitleSourceColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  if (columnNames.includes('title_source')) {
    return;
  }
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'title_source', 'TEXT DEFAULT NULL');
  db.exec(`
    UPDATE sessions
    SET title_source = CASE
      WHEN name_locked = 1 THEN 'user'
      WHEN custom_name IS NULL OR trim(custom_name) IN (
        '',
        'New Session',
        'Untitled Session',
        'Untitled Claude Session',
        'Untitled Codex Session',
        'Untitled Cursor Session',
        'Untitled OpenCode Session',
        'Untitled ZCode Session',
        'Untitled Antigravity Session',
        'Antigravity Session'
      ) THEN 'placeholder'
      WHEN auto_title_status IN ('generated', 'legacy') THEN 'ai'
      WHEN bot_id IS NOT NULL THEN 'ai'
      ELSE 'engine'
    END
    WHERE title_source IS NULL
  `);
};

/**
 * Adds the `bot_id` column binding a recurring scheduled job to one Bot.
 * Existing rows stay NULL (plain non-Bot scheduled jobs).
 */
const addScheduledJobBotIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'scheduled_jobs').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'scheduled_jobs', columnNames, 'bot_id', 'TEXT DEFAULT NULL');
};

/**
 * Adds the `launched_at` column distinguishing claimed-but-unstarted runs (`NULL`)
 * from runs already handed off to a provider engine (non-NULL).
 */
const addScheduledJobRunLaunchedAtColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'scheduled_job_runs').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'scheduled_job_runs', columnNames, 'launched_at', 'DATETIME');
};

const ensureProjectsForSessionPaths = (db: Database): void => {
  if (!tableExists(db, 'sessions')) {
    return;
  }

  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      ${SQLITE_UUID_SQL},
      project_path,
      NULL,
      0,
      0
    FROM (
      SELECT DISTINCT project_path
      FROM sessions
      WHERE project_path IS NOT NULL AND trim(project_path) <> ''
    ) AS session_paths
    WHERE NOT EXISTS (
      SELECT 1 FROM projects WHERE projects.project_path = session_paths.project_path
    )
    ON CONFLICT(project_path) DO NOTHING
  `);
};

const migrateProviderModelsSchema = (db: Database): void => {
  if (!tableExists(db, 'provider_models')) {
    return;
  }
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_models'")
    .get() as { sql: string } | undefined;
  if (!row || !row.sql) return;

  if (row.sql.includes('CHECK') && (!row.sql.includes('zcode') || !row.sql.includes('antigravity'))) {
    console.log('Running migration: Updating provider_models table schema to support zcode and antigravity');
    db.exec(`
      CREATE TABLE provider_models_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode', 'zcode', 'antigravity')),
        model_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(provider, model_id)
      );

      INSERT INTO provider_models_new (id, provider, model_id, model_name, sort_order, created_at, updated_at)
      SELECT id, provider, model_id, model_name, sort_order, created_at, updated_at FROM provider_models;

      DROP TABLE provider_models;
      ALTER TABLE provider_models_new RENAME TO provider_models;

      CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
      ON provider_models(provider, sort_order, id);
    `);
  }
};

const RETIRED_WORKBENCH_LINE_PATTERN = /^(?:已定[、，:：\s]|不再跟(?:进|踪)?[、，:：\s])/i;

function normalizeAgendaTitleKey(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

const BOT_AGENDA_MIGRATION_MARKER_KEY = 'bot_agenda_migrated_v1';

function extractCompactGoalSubject(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^(?:待[^:：]{0,8}确认[:：]?|请|跟进|核对|确认|检查|复查)/g, '')
    .replace(/是不是(?:你|他|她)的|是否|有没有/g, '')
    .replace(/[\s\p{P}`~]/gu, '');
}

function isLineCoveredByClosedFollowups(line: string, closedSubjects: readonly string[]): boolean {
  if (closedSubjects.length === 0) {
    return false;
  }
  // Keep multi-part compound goals unless every segment matches a closed subject.
  const segments = line.split(/[；;、]/).map((s) => s.trim()).filter(Boolean);
  const targets = segments.length > 1 ? segments : [line];
  return targets.every((seg) => {
    const compactSeg = extractCompactGoalSubject(seg);
    if (compactSeg.length < 3) {
      return false;
    }
    return closedSubjects.some(
      (closed) => closed.length >= 3 && (compactSeg.includes(closed) || closed.includes(compactSeg)),
    );
  });
}

function migrateLegacyFollowupsAndWorkbenchToAgenda(db: Database): void {
  const hasLegacyTables = tableExists(db, 'bot_followup_settings') || tableExists(db, 'bot_followups');
  const alreadyMigrated = Boolean(
    db.prepare('SELECT 1 FROM app_config WHERE key = ?').get(BOT_AGENDA_MIGRATION_MARKER_KEY),
  );
  if (!hasLegacyTables && alreadyMigrated) {
    return;
  }

  const now = Date.now();
  db.exec(`
    DROP TRIGGER IF EXISTS queue_changed_workbench;
    DROP TRIGGER IF EXISTS suspend_bot_planning;
    DROP TRIGGER IF EXISTS suspend_project_followups;
    DROP TRIGGER IF EXISTS suspend_user_followups;
    DROP TRIGGER IF EXISTS suspend_bot_followups;
    DROP TRIGGER IF EXISTS pause_bot_followups;
  `);

  const closedSubjectsByBot = new Map<string, string[]>();

  if (tableExists(db, 'bot_followup_settings')) {
    const hasPlans = tableExists(db, 'bot_followup_plans');
    const legacySettings = hasPlans
      ? (db.prepare(`
          SELECT s.bot AS botId, s.owner AS ownerId, s.enabled AS enabled,
                 COALESCE(p.zone, '') AS zone, p.last_run AS lastRun
          FROM bot_followup_settings s
          LEFT JOIN bot_followup_plans p ON p.bot = s.bot AND p.owner = s.owner
          JOIN bots b ON b.bot_id = s.bot
          ORDER BY s.enabled DESC, s.owner ASC
        `).all() as Array<{ botId: string; ownerId: number; enabled: number; zone: string; lastRun: number | null }>)
      : (db.prepare(`
          SELECT s.bot AS botId, s.owner AS ownerId, s.enabled AS enabled,
                 '' AS zone, NULL AS lastRun
          FROM bot_followup_settings s
          JOIN bots b ON b.bot_id = s.bot
          ORDER BY s.enabled DESC, s.owner ASC
        `).all() as Array<{ botId: string; ownerId: number; enabled: number; zone: string; lastRun: number | null }>);

    const seenBots = new Set<string>();
    const upsertSetting = db.prepare(`
      INSERT OR IGNORE INTO bot_agenda_settings(bot_id, enabled, timezone, notify_user_id, last_check_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const row of legacySettings) {
      if (seenBots.has(row.botId)) continue;
      seenBots.add(row.botId);
      const userExists = db.prepare('SELECT 1 FROM users WHERE id = ?').get(row.ownerId);
      upsertSetting.run(
        row.botId,
        row.enabled ? 1 : 0,
        row.zone || '',
        userExists ? row.ownerId : null,
        row.lastRun ?? null,
        now,
      );
    }
  }

  if (tableExists(db, 'bot_followups')) {
    const legacyItems = db.prepare(`
      SELECT i.id, i.bot AS botId, i.source AS sourceSessionId, i.goal AS title,
             i.due AS nextCheckAt, i.stop AS stopAt, i.minutes AS minutes,
             i.state AS state, i.reason AS reason
      FROM bot_followups i
      JOIN bots b ON b.bot_id = i.bot
    `).all() as Array<{
      id: string;
      botId: string;
      sourceSessionId: string | null;
      title: string;
      nextCheckAt: number | null;
      stopAt: number | null;
      minutes: number;
      state: string;
      reason: string | null;
    }>;

    const insertItem = db.prepare(`
      INSERT OR IGNORE INTO bot_agenda_items(
        id, bot_id, title, status, detail, next_check_at, check_interval_minutes,
        stop_at, resolution_note, source_session_id, last_error, created_at, updated_at, resolved_at
      ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEvent = db.prepare(`
      INSERT INTO bot_agenda_events(item_id, bot_id, version, at, kind, summary, next_check_at, session_id)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    `);

    for (const item of legacyItems) {
      const title = item.title.trim();
      if (!title || RETIRED_WORKBENCH_LINE_PATTERN.test(title)) continue;
      const isClosed = item.state === 'cancelled' || item.state === 'done';
      if (isClosed) {
        const subject = extractCompactGoalSubject(title);
        if (subject.length >= 3) {
          const list = closedSubjectsByBot.get(item.botId) ?? [];
          list.push(subject);
          closedSubjectsByBot.set(item.botId, list);
        }
      }
      const status = item.state === 'waiting'
        ? 'waiting_user'
        : item.state === 'cancelled'
          ? 'dropped'
          : item.state === 'done'
            ? 'completed'
            : 'active';
      const resolutionNote = status === 'dropped'
        ? '不再跟进（自旧版跟进迁移）'
        : status === 'completed'
          ? '已完成（自旧版跟进迁移）'
          : '';
      const nextCheckAt = status === 'active' && item.state === 'active' ? item.nextCheckAt : null;
      const resolvedAt = isClosed ? now : null;
      const res = insertItem.run(
        item.id,
        item.botId,
        title.slice(0, 160),
        status,
        nextCheckAt,
        Math.max(30, item.minutes || 120),
        item.stopAt ?? null,
        resolutionNote,
        item.sourceSessionId ?? null,
        isClosed ? '' : (item.reason ?? ''),
        now,
        now,
        resolvedAt,
      );
      if (res.changes > 0) {
        insertEvent.run(
          item.id,
          item.botId,
          now,
          status === 'dropped' ? 'dropped' : status === 'completed' ? 'completed' : 'created',
          resolutionNote || '从旧版主动跟进迁移',
          nextCheckAt,
          item.sourceSessionId ?? null,
        );
      }
    }
  }

  if (hasLegacyTables) {
    db.exec(`
      DROP TABLE IF EXISTS bot_followup_events;
      DROP TABLE IF EXISTS bot_followup_plans;
      DROP TABLE IF EXISTS bot_followups;
      DROP TABLE IF EXISTS bot_followup_settings;
    `);
  }

  // One-time seed of open agenda items from existing bots.working_state_json, filtering out
  // retired "已定/不再跟" lines and items already cancelled/completed in legacy followups.
  const bots = db.prepare(
    'SELECT bot_id AS botId, name AS botName, project_path AS projectPath, working_state_json AS workingStateJson FROM bots',
  ).all() as Array<{
    botId: string;
    botName: string;
    projectPath: string;
    workingStateJson: string;
  }>;
  const selectExistingTitles = db.prepare(
    "SELECT title FROM bot_agenda_items WHERE bot_id = ? AND status IN ('active', 'waiting_user')",
  );
  const insertSeeded = db.prepare(`
    INSERT INTO bot_agenda_items(
      id, bot_id, title, status, detail, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSeededEvent = db.prepare(`
    INSERT INTO bot_agenda_events(item_id, bot_id, version, at, kind, summary)
    VALUES (?, ?, 1, ?, 'created', '从短期工作台同步')
  `);

  for (const bot of bots) {
    let parsed: { activeGoals?: unknown; blockers?: unknown; nextWakeupNote?: unknown } | null = null;
    try {
      parsed = JSON.parse(bot.workingStateJson) as {
        activeGoals?: unknown;
        blockers?: unknown;
        nextWakeupNote?: unknown;
      };
    } catch {
      parsed = null;
    }
    if (!parsed) continue;
    const closedSubjects = closedSubjectsByBot.get(bot.botId) ?? [];
    const existingKeys = new Set(
      (selectExistingTitles.all(bot.botId) as Array<{ title: string }>).map((row) => normalizeAgendaTitleKey(row.title)),
    );
    const wakeupNote = typeof parsed.nextWakeupNote === 'string' ? parsed.nextWakeupNote.trim() : '';
    const blockers = Array.isArray(parsed.blockers)
      ? parsed.blockers
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => Boolean(v) && !RETIRED_WORKBENCH_LINE_PATTERN.test(v) && !isLineCoveredByClosedFollowups(v, closedSubjects))
      : [];
    const goals = Array.isArray(parsed.activeGoals)
      ? parsed.activeGoals
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => Boolean(v) && !RETIRED_WORKBENCH_LINE_PATTERN.test(v) && !isLineCoveredByClosedFollowups(v, closedSubjects))
      : [];

    for (const blocker of blockers) {
      const cleanTitle = blocker.slice(0, 160);
      const key = normalizeAgendaTitleKey(cleanTitle);
      if (!key || existingKeys.has(key)) continue;
      existingKeys.add(key);
      const id = randomUUID();
      insertSeeded.run(id, bot.botId, cleanTitle, 'waiting_user', '', now, now);
      insertSeededEvent.run(id, bot.botId, now);
    }

    let attachedWakeup = false;
    for (const goal of goals) {
      const cleanTitle = goal.slice(0, 160);
      const key = normalizeAgendaTitleKey(cleanTitle);
      if (!key || existingKeys.has(key)) continue;
      existingKeys.add(key);
      const id = randomUUID();
      const detail: string = !attachedWakeup && wakeupNote && !isLineCoveredByClosedFollowups(wakeupNote, closedSubjects)
        ? wakeupNote
        : '';
      if (detail) {
        attachedWakeup = true;
      }
      insertSeeded.run(id, bot.botId, cleanTitle, 'active', detail, now, now);
      insertSeededEvent.run(id, bot.botId, now);
    }

    // Rewrite bots.working_state_json AND .bot/STATE.md (when present on disk) so stale
    // retired/cancelled lines never resurrect via hydrateBotFromWorkspace on the next read.
    const cleanOpen = db.prepare(
      `SELECT title, status FROM bot_agenda_items
       WHERE bot_id = ? AND status IN ('waiting_user', 'active')
       ORDER BY created_at ASC`,
    ).all(bot.botId) as Array<{ title: string; status: string }>;
    const cleanActiveGoals = cleanOpen.filter((r) => r.status === 'active').map((r) => r.title).slice(0, 10);
    const cleanBlockers = cleanOpen.filter((r) => r.status === 'waiting_user').map((r) => r.title).slice(0, 6);
    const cleanWakeup = attachedWakeup ? wakeupNote.slice(0, 200) : '';
    const cleanWorkingState = JSON.stringify({
      activeGoals: cleanActiveGoals,
      blockers: cleanBlockers,
      nextWakeupNote: cleanWakeup,
    });
    if (Buffer.byteLength(cleanWorkingState, 'utf8') <= 2048) {
      db.prepare('UPDATE bots SET working_state_json = ? WHERE bot_id = ?').run(cleanWorkingState, bot.botId);
      const stateFilePath = path.join(bot.projectPath, '.bot', 'STATE.md');
      try {
        if (fs.existsSync(stateFilePath)) {
          const md = [
            `# Workbench State — ${bot.botName.trim() || 'Bot'}`,
            '',
            '> Short-term working state auto-maintained by the Bot.',
            '',
            '## Active Goals',
            cleanActiveGoals.length > 0
              ? cleanActiveGoals.map((g) => `- [ ] ${g.replace(/\r?\n+/g, ' ').trim()}`).join('\n')
              : '<!-- none -->',
            '',
            '## Blockers',
            cleanBlockers.length > 0
              ? cleanBlockers.map((b) => `- ${b.replace(/\r?\n+/g, ' ').trim()}`).join('\n')
              : '<!-- none -->',
            '',
            '## Next Wakeup Note',
            cleanWakeup.trim() || '<!-- none -->',
            '',
          ].join('\n');
          const tmpPath = `${stateFilePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
          fs.writeFileSync(tmpPath, md, 'utf8');
          fs.renameSync(tmpPath, stateFilePath);
        }
      } catch {
        // Non-fatal if workspace directory is offline/read-only during DB migration.
      }
    }
  }

  db.prepare(
    'INSERT INTO app_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(BOT_AGENDA_MIGRATION_MARKER_KEY, '1');
}

export const runMigrations = (db: Database) => {
  try {
    const usersTableInfo = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    const userColumnNames = usersTableInfo.map((column) => column.name);

    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_name', 'TEXT');
    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_email', 'TEXT');
    addColumnToTableIfNotExists(
      db,
      'users',
      userColumnNames,
      'has_completed_onboarding',
      'BOOLEAN DEFAULT 0'
    );

    db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
    db.exec(USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(VAPID_KEYS_TABLE_SCHEMA_SQL);
    db.exec(PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id)');
    db.exec(NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled)');
    db.exec(PROVIDER_MODELS_TABLE_SCHEMA_SQL);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
      ON provider_models(provider, sort_order, id)
    `);
    migrateProviderModelsSchema(db);
    addProviderModelEffortColumns(db);
    db.exec(USER_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(SESSION_DRAFTS_TABLE_SCHEMA_SQL);
    db.exec(SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL);
    db.exec(SESSION_TURN_FAILURES_TABLE_SCHEMA_SQL);
    db.exec(SESSION_WORK_TABLE_SCHEMA_SQL);
    addSupersededTranscriptPathColumn(db);
    addSupersededReasonColumn(db);

    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    rebuildProjectsTableWithPrimaryKeySchema(db);

    migrateLegacyWorkspaceTableIntoProjects(db);
    rebuildSessionsTableWithProjectSchema(db);
    migrateLegacySessionNames(db);
    addProviderSessionIdMapping(db);
    addSessionModelColumn(db);
    addSessionEffortColumn(db);
    addSessionPermissionModeColumn(db);
    addForkedFromSessionIdColumn(db);
    addSessionWorktreeColumns(db);
    addSessionNameLockedColumn(db);
    addSessionPinnedColumn(db);
    addSessionBotIdColumn(db);
    addSessionBotL0SnapshotColumn(db);
    addSessionAutoTitleStatusColumn(db);
    addSessionTitleSourceColumn(db);
    ensureProjectsForSessionPaths(db);
    db.exec(BOTS_TABLE_SCHEMA_SQL);
    db.exec(BOT_AGENDA_SCHEMA_SQL);
    const agendaSettingsCols = getTableInfo(db, 'bot_agenda_settings').map(({ name }) => name);
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'quiet_start', "TEXT NOT NULL DEFAULT '22:00'");
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'quiet_end', "TEXT NOT NULL DEFAULT '08:00'");
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'max_daily_checks', 'INTEGER NOT NULL DEFAULT 12');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_enabled', 'INTEGER NOT NULL DEFAULT 0');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_window_start', "TEXT NOT NULL DEFAULT '04:00'");
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_window_end', "TEXT NOT NULL DEFAULT '06:00'");
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_model_mode', "TEXT NOT NULL DEFAULT 'follow_consolidation'");
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_provider', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_model', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'dream_effort', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'agenda_model_mode', "TEXT NOT NULL DEFAULT 'follow_global'");
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'agenda_provider', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'agenda_model', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'agenda_effort', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'action_enabled', 'INTEGER NOT NULL DEFAULT 1');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'max_daily_actions', 'INTEGER NOT NULL DEFAULT 6');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'daily_action_runs', 'INTEGER NOT NULL DEFAULT 0');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'notify_enabled', 'INTEGER NOT NULL DEFAULT 1');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'notify_im', 'INTEGER NOT NULL DEFAULT 1');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'waiting_remind_interval_hours', 'INTEGER NOT NULL DEFAULT 8');
    addColumnToTableIfNotExists(db, 'bot_agenda_settings', agendaSettingsCols, 'waiting_max_reminders', 'INTEGER NOT NULL DEFAULT 2');
    const agendaItemCols = getTableInfo(db, 'bot_agenda_items').map(({ name }) => name);
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'remind_count', 'INTEGER NOT NULL DEFAULT 0');
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'last_reminded_at', 'INTEGER');
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'action_count', 'INTEGER NOT NULL DEFAULT 0');
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'max_actions', 'INTEGER NOT NULL DEFAULT 3');
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'active_action_session_id', 'TEXT');
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'last_action_at', 'INTEGER');
    addColumnToTableIfNotExists(db, 'bot_agenda_items', agendaItemCols, 'pending_action_json', 'TEXT');
    db.exec(`
      DROP INDEX IF EXISTS idx_bot_agenda_items_due;
      CREATE INDEX IF NOT EXISTS idx_bot_agenda_items_due
        ON bot_agenda_items(next_check_at)
        WHERE status IN ('active', 'waiting_user') AND next_check_at IS NOT NULL;
      DROP TRIGGER IF EXISTS suspend_project_agenda;
      DROP TRIGGER IF EXISTS suspend_bot_agenda;
      DROP TRIGGER IF EXISTS pause_disabled_bot_agenda;
      CREATE TRIGGER IF NOT EXISTS suspend_project_agenda AFTER UPDATE OF isArchived ON projects
      WHEN NEW.isArchived = 1 BEGIN
        UPDATE bot_agenda_settings SET enabled = 0, dream_enabled = 0
          WHERE bot_id IN (SELECT bot_id FROM bots WHERE project_path = NEW.project_path);
      END;
      CREATE TRIGGER IF NOT EXISTS suspend_bot_agenda AFTER UPDATE OF status ON bots
      WHEN NEW.status <> 'active' BEGIN
        UPDATE bot_agenda_settings SET enabled = 0, dream_enabled = 0 WHERE bot_id = NEW.bot_id;
      END;
      CREATE TRIGGER IF NOT EXISTS pause_disabled_bot_agenda AFTER UPDATE OF enabled ON bot_agenda_settings
      WHEN NEW.enabled = 0 BEGIN
        UPDATE bot_agenda_items SET lease_until = 0, pending_action_json = NULL WHERE bot_id = NEW.bot_id;
        UPDATE bot_agenda_events SET retry_at = NULL, delivery = 'cancelled'
          WHERE bot_id = NEW.bot_id AND retry_at IS NOT NULL;
      END;
    `);
    migrateLegacyFollowupsAndWorkbenchToAgenda(db);
    db.exec(SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(SCHEDULED_JOBS_TABLE_SCHEMA_SQL);
    db.exec(SCHEDULED_JOB_RUNS_TABLE_SCHEMA_SQL);
    addScheduledJobRunLaunchedAtColumn(db);
    addScheduledJobRunAtColumn(db);
    addScheduledJobRotateAfterDaysColumn(db);
    addScheduledJobBotIdColumn(db);

    db.exec('CREATE INDEX IF NOT EXISTS idx_bots_project_status ON bots(project_path, status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions(bot_id, updated_at) WHERE bot_id IS NOT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_bot ON scheduled_jobs(bot_id) WHERE bot_id IS NOT NULL');

    db.exec('CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_provider_session_id ON sessions(provider_session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project_path ON sessions(project_path)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id)');
    // The due-message poll runs on a timer; without this it table-scans.
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due ON scheduled_messages(status, scheduled_for)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_session ON scheduled_messages(session_id)');
    // The due-job poll runs on a timer; without this it table-scans.
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_due ON scheduled_jobs(enabled, next_run_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_project ON scheduled_jobs(user_id, project_path)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_job_runs_job ON scheduled_job_runs(job_id, started_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_is_archived ON sessions(isArchived)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_starred ON projects(isStarred)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_archived ON projects(isArchived)');

    db.exec('DROP INDEX IF EXISTS idx_session_names_lookup');
    db.exec('DROP INDEX IF EXISTS idx_sessions_workspace_path');
    db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_is_starred');
    db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_workspace_id');

    if (tableExists(db, 'workspace_original_paths')) {
      console.log('Running migration: Dropping legacy workspace_original_paths table');
      db.exec('DROP TABLE workspace_original_paths');
    }

    db.exec(LAST_SCANNED_AT_SQL);

    db.exec(ASYNC_TASKS_TABLE_SCHEMA_SQL);
    const asyncTaskColumns = getTableInfo(db, 'async_tasks').map(({ name }) => name);
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'last_error', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'registration_key', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'provider_thread_id', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'session_project_path', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'working_directory', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'sandbox_policy_type', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'network_access', 'BOOLEAN');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'approval_policy', 'TEXT');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'notification_cancelled_at', 'DATETIME');
    addColumnToTableIfNotExists(db, 'async_tasks', asyncTaskColumns, 'notification_cancelled_reason', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_async_tasks_session_id ON async_tasks(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_async_tasks_status ON async_tasks(status)');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_async_tasks_registration_key
      ON async_tasks(registration_key) WHERE registration_key IS NOT NULL`);

    db.exec(TASK_CONTINUATION_EVENTS_TABLE_SCHEMA_SQL);
    db.exec(TASK_CONTINUATION_MANUAL_ACTIONS_TABLE_SCHEMA_SQL);
    const manualActionColumns = getTableInfo(db, 'task_continuation_manual_actions').map(({ name }) => name);
    addColumnToTableIfNotExists(
      db,
      'task_continuation_manual_actions',
      manualActionColumns,
      'previous_receipt_json',
      'TEXT',
    );
    const continuationEventColumns = getTableInfo(db, 'task_continuation_events').map(({ name }) => name);
    addColumnToTableIfNotExists(
      db,
      'task_continuation_events',
      continuationEventColumns,
      'lease_expires_at_ms',
      'INTEGER',
    );
    db.exec(`
      UPDATE task_continuation_events
      SET lease_expires_at_ms = CASE
        WHEN julianday(lease_expires_at) IS NULL THEN 0
        ELSE CAST((julianday(lease_expires_at) - 2440587.5) * 86400000 AS INTEGER)
      END
      WHERE lease_expires_at_ms IS NULL AND lease_expires_at IS NOT NULL
    `);
    db.exec('CREATE INDEX IF NOT EXISTS idx_continuation_events_status_lease ON task_continuation_events(status, lease_expires_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_continuation_events_status_lease_ms ON task_continuation_events(status, lease_expires_at_ms)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_continuation_events_session ON task_continuation_events(session_id)');

    db.exec(BOT_TELEMETRY_TABLE_SCHEMA_SQL);
    db.exec(EXECUTION_BATCHES_TABLE_SCHEMA_SQL);
    db.exec(EXECUTION_TASKS_TABLE_SCHEMA_SQL);
    db.exec(EXECUTION_RUNS_TABLE_SCHEMA_SQL);
    db.exec(EXECUTION_CANCELLATION_TOMBSTONES_TABLE_SCHEMA_SQL);
    db.exec(EXECUTION_CALLBACKS_TABLE_SCHEMA_SQL);
    db.exec(EXECUTION_INDEXES_SQL);

    console.log('Database migrations completed successfully');
  } catch (error: any) {
    console.error('Error running migrations:', error.message);
    throw error;
  }
};
