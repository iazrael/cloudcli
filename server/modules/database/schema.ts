const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

/**
 * Recurring scheduled jobs: a prompt that runs on a cron schedule, into a
 * bound session (`reuse`) or into a fresh session per occurrence (`new`).
 *
 * Unlike `scheduled_messages`, a job is not tied to an existing conversation:
 * it belongs to a workspace and a provider, survives the session it was
 * created from, and keeps firing until it is paused or deleted. `session_id`
 * deliberately carries no foreign key — deleting a conversation must not
 * silently delete the user's recurring task; the job records a failed run
 * instead and waits to be rebound or removed.
 *
 * A job with `run_at` set is a one-off: it fires once at that instant and the
 * claim disables it, so it reads as completed rather than as a yearly repeat.
 */
export const SCHEDULED_JOBS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_jobs (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    project_path TEXT NOT NULL,
    -- Bound session for 'reuse' jobs; NULL for 'new' jobs.
    session_id TEXT,
    -- reuse | new
    session_mode TEXT NOT NULL DEFAULT 'reuse',
    -- 'reuse' only: once the bound session is this many days old, the next run
    -- moves to a fresh session and archives the old one. NULL never rotates.
    rotate_after_days INTEGER,
    prompt TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode) as they were when
    -- the job was created, so each occurrence runs the way the user set it up.
    options TEXT NOT NULL DEFAULT '{}',
    -- Standard 5-field cron expression, evaluated in the job's timezone. For a
    -- one-off it is derived from run_at so the column stays a valid cron.
    cron_expression TEXT NOT NULL,
    -- IANA zone captured from the client that created the job, so "09:00"
    -- means 09:00 for the user rather than for the server's locale.
    timezone TEXT NOT NULL,
    -- UTC instant of a one-off task; NULL for a recurring job. Claiming a
    -- one-off disables it, so it can never fire a second time.
    run_at DATETIME,
    enabled BOOLEAN NOT NULL DEFAULT 1,
    -- UTC instant of the next occurrence. Advanced inside the claim
    -- transaction, so a claimed job can never fire twice for one occurrence.
    next_run_at DATETIME NOT NULL,
    last_run_at DATETIME,
    -- Status of the last finished run: succeeded | failed | skipped | missed.
    last_status TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * One attempt of one scheduled job, kept so the UI can show what happened
 * while the user was away. `session_id` is the session the occurrence ran in:
 * the bound one for `reuse` jobs, a freshly created one for `new` jobs.
 */
export const SCHEDULED_JOB_RUNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_job_runs (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    session_id TEXT,
    -- schedule | manual
    trigger TEXT NOT NULL DEFAULT 'schedule',
    -- running | succeeded | failed | skipped | missed
    status TEXT NOT NULL,
    error TEXT,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    -- NULL while claimed/preparing; stamped atomically when the provider engine takes over.
    launched_at DATETIME,
    finished_at DATETIME,
    FOREIGN KEY (job_id) REFERENCES scheduled_jobs(id) ON DELETE CASCADE
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    -- Canonical owner of custom_name:
    -- 'placeholder' < 'content' < 'engine' < 'ai' < 'engine_user' < 'user'.
    -- Single arbiter for whether an incoming title write may overwrite custom_name.
    title_source TEXT DEFAULT NULL,
    -- 1 when the user renamed the session in the app: kept in sync with
    -- title_source = 'user' for backward compatibility.
    name_locked INTEGER DEFAULT 0,
    -- Lifecycle state of CloudCLI's local automatic title generation:
    -- NULL (not yet attempted), 'generated' (applied), 'failed' (do not retry;
    -- allow engine-native title fallback), or 'legacy' (pre-existing session).
    auto_title_status TEXT DEFAULT NULL,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    -- Git worktree the session actually runs in, when an engine rebound it
    -- out of the owning project's main checkout (OpenCode's worktree feature).
    -- The session stays keyed under the main project; these columns feed the
    -- workspace header's branch label. NULL for main-checkout sessions.
    worktree_path TEXT,
    worktree_branch TEXT,
    isArchived BOOLEAN DEFAULT 0,
    -- 1 when the user pinned the session: every sidebar list (project
    -- sessions and the cross-project conversations feed) orders pinned rows
    -- first, then by activity.
    isPinned BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 *
 * `effort_values` (JSON array of level ids) and `effort_default` hold the
 * reasoning-effort levels the user declared for the model; both stay NULL when
 * none were declared. They sit after the timestamps so fresh installs match the
 * column order that `runMigrations` produces on upgraded databases.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode', 'zcode', 'antigravity')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    effort_values TEXT DEFAULT NULL,
    effort_default TEXT DEFAULT NULL,
    UNIQUE(provider, model_id)
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

export const ASYNC_TASKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS async_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    run_id TEXT,
    provider_thread_id TEXT,
    session_project_path TEXT,
    working_directory TEXT,
    sandbox_policy_type TEXT,
    network_access BOOLEAN,
    approval_policy TEXT,
    title TEXT NOT NULL,
    command TEXT,
    registration_key TEXT,
    auto_notify BOOLEAN DEFAULT 0,
    notification_cancelled_at DATETIME,
    notification_cancelled_reason TEXT,
    status TEXT NOT NULL DEFAULT 'registered',
    exit_code INTEGER,
    result_digest TEXT,
    result_path TEXT,
    result_summary TEXT,
    result_json TEXT,
    last_error TEXT,
    token_hash TEXT NOT NULL,
    token_expires_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const TASK_CONTINUATION_EVENTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_continuation_events (
    event_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER DEFAULT 0,
    lease_owner TEXT,
    lease_expires_at DATETIME,
    lease_expires_at_ms INTEGER,
    last_attempt_at DATETIME,
    engine_turn_id TEXT,
    host_run_id TEXT,
    last_error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (task_id) REFERENCES async_tasks(task_id) ON DELETE CASCADE
);
`;

export const TASK_CONTINUATION_MANUAL_ACTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_continuation_manual_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    reason TEXT NOT NULL,
    previous_receipt_json TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (event_id) REFERENCES task_continuation_events(event_id) ON DELETE CASCADE,
    FOREIGN KEY (task_id) REFERENCES async_tasks(task_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * The final error of each session's latest failed run.
 *
 * Engine transcripts do not always keep a turn's terminal failure (antigravity
 * writes per-attempt retry rows but never the final message), so the
 * notification orchestrator records it here as data — independent of the push
 * preference switches — and history readers overlay it onto reloaded
 * timelines. One row per session (latest failure wins); keyed by the stable
 * app session id, with `failed_at` an explicit ISO instant so readers can
 * order it against engine row timestamps without timezone guessing.
 */
export const SESSION_TURN_FAILURES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_turn_failures (
    session_id TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL,
    error_text TEXT NOT NULL,
    failed_at TEXT NOT NULL
);
`;

/**
 * Sessions with a reply or background work in progress. A row left open by a
 * server that was killed gets `interrupted_at` on the next start and stays as
 * the record behind the notice in the session's history. `certain` is 0 for work
 * that can end without its row being deleted at once.
 */
export const SESSION_WORK_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_work (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    interrupted_at TEXT,
    certain INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_session_work_session ON session_work(session_id);
`;

export const EXECUTION_BATCHES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_batches (
    batch_id TEXT PRIMARY KEY NOT NULL,
    principal_key TEXT NOT NULL,
    coordinator_session_id TEXT,
    expected_count INTEGER,
    sealed INTEGER NOT NULL DEFAULT 0,
    callback_emitted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    sealed_at TEXT,
    UNIQUE(principal_key, batch_id)
);
`;

export const EXECUTION_TASKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    principal_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    user_id INTEGER,
    caller_type TEXT NOT NULL,
    coordinator_session_id TEXT,
    parent_task_id TEXT,
    batch_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    project_path TEXT NOT NULL,
    workspace_mode TEXT NOT NULL,
    cwd TEXT NOT NULL,
    worktree_path TEXT,
    worktree_branch TEXT,
    base_branch TEXT,
    base_commit_sha TEXT,
    worktree_created INTEGER NOT NULL DEFAULT 0,
    worktree_cleaned_at TEXT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    effort TEXT,
    permission_mode TEXT NOT NULL,
    worker_session_id TEXT,
    notify_mode TEXT NOT NULL DEFAULT 'none',
    timeout_sec INTEGER,
    state TEXT NOT NULL,
    stop_confirmed INTEGER NOT NULL DEFAULT 0,
    current_run_id TEXT,
    last_head_commit_sha TEXT,
    summary_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(principal_key, request_id)
);
`;

export const EXECUTION_RUNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    principal_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    trigger TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    stop_confirmed INTEGER NOT NULL DEFAULT 0,
    response_preview TEXT NOT NULL DEFAULT '',
    events_path TEXT NOT NULL,
    error TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    UNIQUE(principal_key, request_id),
    FOREIGN KEY (task_id) REFERENCES execution_tasks(task_id) ON DELETE CASCADE
);
`;

export const EXECUTION_CANCELLATION_TOMBSTONES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_cancellation_tombstones (
    principal_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    user_id INTEGER,
    reason TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (principal_key, request_id)
);
`;

export const EXECUTION_CALLBACKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_callbacks (
    callback_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT,
    run_id TEXT,
    batch_id TEXT,
    coordinator_session_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT,
    lease_expires_at_ms INTEGER,
    coalesced_into_id TEXT,
    host_run_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (task_id) REFERENCES execution_tasks(task_id) ON DELETE SET NULL,
    FOREIGN KEY (run_id) REFERENCES execution_runs(run_id) ON DELETE SET NULL
);
`;

export const EXECUTION_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_execution_tasks_state_created ON execution_tasks(state, created_at);
CREATE INDEX IF NOT EXISTS idx_execution_tasks_coord_state ON execution_tasks(coordinator_session_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_execution_tasks_worker_session ON execution_tasks(worker_session_id) WHERE worker_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_execution_tasks_principal_batch ON execution_tasks(principal_key, batch_id);
CREATE INDEX IF NOT EXISTS idx_execution_tasks_project_created ON execution_tasks(project_path, created_at);
CREATE INDEX IF NOT EXISTS idx_execution_runs_task_attempt ON execution_runs(task_id, attempt_no);
CREATE INDEX IF NOT EXISTS idx_execution_callbacks_status_lease ON execution_callbacks(status, lease_expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_execution_callbacks_coord_status ON execution_callbacks(coordinator_session_id, status);
`;

/**
 * Exclusive workspace-scoped Bot control-plane definitions (`1 workspace ↔ 0..1 Bot`).
 *
 * Scoped to `project_path` (like `sessions`) rather than `user_id` so credential resets
 * never cascade-delete project Bots. `permission_mode` defaults to `'acceptEdits'` so Bots
 * auto-accept file edits out of the box while keeping command approvals active unless elevated.
 * `soul_prompt` and `working_state_json` mirror the workspace's `AGENTS.md` and `.bot/STATE.md`.
 */
export const BOTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bots (
    bot_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar TEXT,
    -- active | archived
    status TEXT NOT NULL DEFAULT 'active',
    default_provider TEXT NOT NULL DEFAULT 'zcode',
    default_model TEXT,
    default_effort TEXT,
    -- Defaults to auto-accepting file edits ('acceptEdits'); unattended elevated permission modes must be
    -- explicitly granted per Bot and validated against ProviderCapabilities.permissionModes.
    permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
    -- Mirror of workspace AGENTS.md persona block (max 8192 characters)
    soul_prompt TEXT NOT NULL DEFAULT '',
    -- Mirror of workspace .bot/STATE.md short-term workbench JSON (strictly capped at 2048 UTF-8 bytes)
    working_state_json TEXT NOT NULL DEFAULT '{"activeGoals":[],"blockers":[],"nextWakeupNote":""}',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_path) REFERENCES projects(project_path) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS bot_profile_proposals (
    seq INTEGER PRIMARY KEY,
    proposal_id TEXT NOT NULL UNIQUE,
    bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    persona_hash TEXT NOT NULL,
    applied_at TEXT,
    notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bot_profile_proposals_bot ON bot_profile_proposals(bot_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_bot_profile_proposals_pending_notice
  ON bot_profile_proposals(bot_id, session_id) WHERE applied_at IS NOT NULL AND notified = 0;
`;

/** Unified single-source-of-truth workbench agenda & autonomous check schema for Bots. */
export const BOT_AGENDA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_agenda_settings (
  bot_id TEXT PRIMARY KEY REFERENCES bots(bot_id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT '',
  notify_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  check_session_id TEXT,
  daily_day TEXT NOT NULL DEFAULT '',
  daily_runs INTEGER NOT NULL DEFAULT 0,
  last_check_at INTEGER,
  quiet_start TEXT NOT NULL DEFAULT '22:00',
  quiet_end TEXT NOT NULL DEFAULT '08:00',
  max_daily_checks INTEGER NOT NULL DEFAULT 12,
  action_enabled INTEGER NOT NULL DEFAULT 1,
  max_daily_actions INTEGER NOT NULL DEFAULT 6,
  daily_action_runs INTEGER NOT NULL DEFAULT 0,
  notify_enabled INTEGER NOT NULL DEFAULT 1,
  notify_im INTEGER NOT NULL DEFAULT 1,
  waiting_remind_interval_hours INTEGER NOT NULL DEFAULT 8,
  waiting_max_reminders INTEGER NOT NULL DEFAULT 2,
  dream_enabled INTEGER NOT NULL DEFAULT 0,
  dream_window_start TEXT NOT NULL DEFAULT '04:00',
  dream_window_end TEXT NOT NULL DEFAULT '06:00',
  dream_model_mode TEXT NOT NULL DEFAULT 'follow_consolidation',
  dream_provider TEXT,
  dream_model TEXT,
  dream_effort TEXT,
  agenda_model_mode TEXT NOT NULL DEFAULT 'follow_global',
  agenda_provider TEXT,
  agenda_model TEXT,
  agenda_effort TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bot_agenda_items (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  check_criteria TEXT NOT NULL DEFAULT '',
  next_check_at INTEGER,
  check_interval_minutes INTEGER NOT NULL DEFAULT 120,
  stop_at INTEGER,
  resolution_note TEXT NOT NULL DEFAULT '',
  decision_memory_id TEXT,
  source_session_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  lease_until INTEGER NOT NULL DEFAULT 0,
  remind_count INTEGER NOT NULL DEFAULT 0,
  last_reminded_at INTEGER,
  action_count INTEGER NOT NULL DEFAULT 0,
  max_actions INTEGER NOT NULL DEFAULT 3,
  active_action_session_id TEXT,
  last_action_at INTEGER,
  pending_action_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bot_agenda_items_bot_status
  ON bot_agenda_items(bot_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_agenda_items_due
  ON bot_agenda_items(next_check_at)
  WHERE status IN ('active', 'waiting_user') AND next_check_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS bot_agenda_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL REFERENCES bot_agenda_items(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  next_check_at INTEGER,
  session_id TEXT,
  unread INTEGER NOT NULL DEFAULT 0,
  delivery TEXT NOT NULL DEFAULT 'local',
  retry_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bot_agenda_events_item
  ON bot_agenda_events(item_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_bot_agenda_events_retry
  ON bot_agenda_events(retry_at)
  WHERE retry_at IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS suspend_project_agenda AFTER UPDATE OF isArchived ON projects
WHEN NEW.isArchived = 1 BEGIN
  UPDATE bot_agenda_settings SET enabled = 0, dream_enabled = 0
    WHERE bot_id IN (SELECT bot_id FROM bots WHERE project_path = NEW.project_path);
END;
CREATE TRIGGER IF NOT EXISTS suspend_bot_agenda AFTER UPDATE OF status ON bots
WHEN NEW.status <> 'active' BEGIN
  UPDATE bot_agenda_settings SET enabled = 0, dream_enabled = 0 WHERE bot_id = NEW.bot_id;
END;
CREATE TRIGGER IF NOT EXISTS suspend_user_agenda AFTER UPDATE OF is_active ON users
WHEN NEW.is_active = 0 BEGIN
  UPDATE bot_agenda_settings SET enabled = 0 WHERE notify_user_id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS pause_disabled_bot_agenda AFTER UPDATE OF enabled ON bot_agenda_settings
WHEN NEW.enabled = 0 BEGIN
  UPDATE bot_agenda_items SET lease_until = 0, pending_action_json = NULL WHERE bot_id = NEW.bot_id;
  UPDATE bot_agenda_events SET retry_at = NULL, delivery = 'cancelled'
    WHERE bot_id = NEW.bot_id AND retry_at IS NOT NULL;
END;
`;

/** Local-only daily-aggregated Bot usage telemetry table (90-day rolling retention). */
export const BOT_TELEMETRY_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_telemetry_daily (
  day_utc TEXT NOT NULL,
  bot_id TEXT NOT NULL DEFAULT '__global__',
  metric_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  duration_sum_ms INTEGER NOT NULL DEFAULT 0,
  duration_max_ms INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day_utc, bot_id, metric_key)
);
CREATE INDEX IF NOT EXISTS idx_bot_telemetry_daily_day ON bot_telemetry_daily(day_utc);
`;

/** Short-lived voice request receipts only: never persist audio or transcripts. */
export const VOICE_TURN_RECEIPTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS voice_turn_receipts (
  user_id INTEGER NOT NULL,
  client_request_id TEXT NOT NULL,
  turn_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  run_id TEXT,
  code TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_voice_turn_receipts_created ON voice_turn_receipts(created_at);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${ASYNC_TASKS_TABLE_SCHEMA_SQL}

${TASK_CONTINUATION_EVENTS_TABLE_SCHEMA_SQL}
${TASK_CONTINUATION_MANUAL_ACTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_continuation_events_status_lease ON task_continuation_events(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_continuation_events_session ON task_continuation_events(session_id);

${VOICE_TURN_RECEIPTS_TABLE_SCHEMA_SQL}
${BOT_TELEMETRY_TABLE_SCHEMA_SQL}
${SESSION_TURN_FAILURES_TABLE_SCHEMA_SQL}
${SESSION_WORK_TABLE_SCHEMA_SQL}

${EXECUTION_BATCHES_TABLE_SCHEMA_SQL}
${EXECUTION_TASKS_TABLE_SCHEMA_SQL}
${EXECUTION_RUNS_TABLE_SCHEMA_SQL}
${EXECUTION_CANCELLATION_TOMBSTONES_TABLE_SCHEMA_SQL}
${EXECUTION_CALLBACKS_TABLE_SCHEMA_SQL}
${EXECUTION_INDEXES_SQL}
`;
