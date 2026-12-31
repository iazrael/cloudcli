/**
 * Isolated SQLite persistence and runtime-lock owner for `im.db`.
 *
 * Keeps all IM channel state physically isolated from `auth.db`:
 * - File mode uses `IM_DATABASE_PATH` or `<dirname(DATABASE_PATH)>/im.db` with WAL,
 *   `busy_timeout = 5000`, and an independent `<imDbPath>.runtime.lock` lock.
 * - In-memory mode (`isInMemoryDatabasePath(getDatabasePath())`) opens `:memory:`
 *   and registers an `onConnectionClosed` cleanup listener so tests stay isolated.
 * - Fail-Closed: never deletes or recreates an existing corrupt/locked `im.db`.
 *
 * Consumers: `server/modules/im-channels/` services and tests.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import {
  acquireDatabaseRuntimeLock,
  getDatabasePath,
  isInMemoryDatabasePath,
  onConnectionClosed,
} from '@/modules/database/index.js';
import type {
  BotCoordinatorProvider,
  ImConnectionModelMode,
  ImConnectionRow,
  ImConnectionStatus,
  ImConnectionSummary,
  ImConversationKind,
  ImConversationRecord,
  ImConversationStatus,
  ImGroupMode,
  ImIdentityBindingRecord,
  ImIdentityScope,
  ImInboxQueueSnapshot,
  ImInboxRow,
  ImMetricsHourlyDelta,
  ImOutboxQueueSnapshot,
  ImOutboxStatus,
  ImPlatform,
  ImRemotePermissionMode,
} from '@/shared/types.js';
import { collectImInboxSourceKeys, normalizeOptionalCoordinatorProvider } from '@/shared/utils.js';

import {
  getImPlatformDriver,
  listImPlatformsWithCapability,
} from './im-platform-registry.service.js';

function canCoalesceCandidate(
  lead: Pick<ImInboxRow, 'coalesce_barrier' | 'principal_user_id' | 'config_version_at_accept' | 'expires_at'>,
  candidate: Pick<ImInboxRow, 'coalesce_barrier' | 'principal_user_id' | 'config_version_at_accept' | 'expires_at' | 'prompt_text'>,
  currentMessages: number,
  currentChars: number,
  maxMessages: number,
  maxChars: number,
  now: number,
): boolean {
  if (lead.coalesce_barrier !== 0 || lead.expires_at <= now) {
    return false;
  }
  if (
    candidate.coalesce_barrier === 1
    || candidate.principal_user_id !== lead.principal_user_id
    || candidate.config_version_at_accept !== lead.config_version_at_accept
    || candidate.expires_at <= now
  ) {
    return false;
  }
  if (currentMessages >= maxMessages) {
    return false;
  }
  const candidateLen = (candidate.prompt_text ?? '').length;
  const sepLen = candidateLen > 0 && currentChars > 0 ? 1 : 0;
  return currentChars + sepLen + candidateLen <= maxChars;
}

function shiftImAttachmentPlaceholders(
  promptText: string | null,
  attachmentCount: number,
  offset: number,
): string {
  const raw = promptText ?? '';
  if (!raw || offset <= 0 || attachmentCount <= 0) {
    return raw;
  }
  return raw.replace(/^\[(图片|文件) (\d+)\]$/gm, (full, kind: string, digits: string) => {
    const index = Number(digits);
    if (!Number.isInteger(index) || index < 1 || index > attachmentCount) {
      return full;
    }
    return `[${kind} ${offset + index}]`;
  });
}

function combineImInboxPrompts(
  rows: ReadonlyArray<{ prompt_text: string | null; attachment_count: number }>,
): { combinedPrompt: string; totalAttachments: number } {
  const parts: string[] = [];
  let totalAttachments = 0;
  for (const row of rows) {
    const count = Math.max(0, row.attachment_count ?? 0);
    const shifted = shiftImAttachmentPlaceholders(row.prompt_text, count, totalAttachments);
    if (shifted.trim()) {
      parts.push(shifted);
    }
    totalAttachments += count;
  }
  return {
    combinedPrompt: parts.join('\n'),
    totalAttachments,
  };
}

function protectSqliteFilePermissions(filePath: string): void {
  fs.chmodSync(filePath, 0o600);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      fs.chmodSync(filePath + suffix, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

type ImIdentityBindingRow = {
  binding_id: string;
  connection_id: string;
  workspace_id: string;
  external_user_id: string;
  principal_user_id: number;
  scope: ImIdentityScope;
  enabled: number;
  created_at: string;
  updated_at: string;
};

type ImConversationRow = {
  conversation_id: string;
  connection_id: string;
  workspace_id: string;
  channel_id: string;
  conversation_kind: ImConversationKind;
  canonical_thread_key: string;
  bot_id: string;
  session_id: string;
  status: ImConversationStatus;
  created_at: string;
  updated_at: string;
};

type ImOutboxRow = {
  outbox_id: string;
  inbox_id: string;
  connection_id: string;
  run_id: string | null;
  segment_key: string;
  channel_id: string;
  thread_ts: string | null;
  target_message_ts: string | null;
  external_user_id: string | null;
  principal_user_id: number | null;
  content_markdown: string;
  status: ImOutboxStatus;
  attempt_count: number;
  next_retry_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type ImSessionIntentRow = {
  session_id: string;
  connection_id: string;
  canonical_thread_key: string;
  bot_id: string;
  inbox_id: string | null;
  status: 'creating';
  created_at: number;
};

export type ImDatabaseOptions = {
  /** Explicit `im.db` path override (primarily for isolated tests). */
  imDatabasePath?: string;
  /** Skip runtime lock acquisition in unit tests sharing a temp path intentionally. */
  skipRuntimeLock?: boolean;
};

const IM_SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS im_schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS im_connections (
  connection_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  display_name TEXT NOT NULL,
  external_installation_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'disconnected',
  last_error TEXT,
  credential_ref TEXT NOT NULL,
  credential_mask TEXT NOT NULL,
  group_mode TEXT NOT NULL DEFAULT 'disabled',
  allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]',
  remote_permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
  model_mode TEXT NOT NULL DEFAULT 'bot_default',
  custom_provider TEXT,
  custom_model TEXT,
  custom_effort TEXT,
  approval_timeout_ms INTEGER NOT NULL DEFAULT 600000,
  max_queue_depth INTEGER NOT NULL DEFAULT 5,
  inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000,
  config_version INTEGER NOT NULL DEFAULT 1,
  last_connected_at TEXT,
  last_disconnected_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (platform, external_installation_id)
);

CREATE TABLE IF NOT EXISTS im_identity_bindings (
  binding_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  principal_user_id INTEGER NOT NULL,
  scope TEXT NOT NULL DEFAULT 'dm_only',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, workspace_id, external_user_id)
);

CREATE TABLE IF NOT EXISTS im_conversations (
  conversation_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL,
  canonical_thread_key TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, canonical_thread_key)
);

CREATE TABLE IF NOT EXISTS im_inbox (
  inbox_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  reply_thread_ts TEXT,
  source_message_ts TEXT,
  external_user_id TEXT NOT NULL,
  principal_user_id INTEGER NOT NULL,
  canonical_thread_key TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  prompt_text TEXT,
  allow_slash_passthrough INTEGER NOT NULL DEFAULT 0,
  coalesce_barrier INTEGER NOT NULL DEFAULT 0,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  config_version_at_accept INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  engine_launched INTEGER NOT NULL DEFAULT 0,
  dispatch_after INTEGER NOT NULL DEFAULT 0,
  merged_into_inbox_id TEXT,
  merged_source_keys_json TEXT,
  error_code TEXT,
  error_message TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_im_inbox_bot_queue ON im_inbox (bot_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_im_inbox_active_snapshot
  ON im_inbox (connection_id, bot_id, status)
  WHERE status IN ('queued', 'awaiting_instruction', 'dispatching', 'running', 'needs_reconciliation');

CREATE TABLE IF NOT EXISTS im_outbox (
  outbox_id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  run_id TEXT,
  segment_key TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_ts TEXT,
  target_message_ts TEXT,
  external_user_id TEXT,
  principal_user_id INTEGER,
  content_markdown TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (inbox_id, segment_key)
);
CREATE INDEX IF NOT EXISTS idx_im_outbox_pending ON im_outbox (status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_im_outbox_conn_pending ON im_outbox (connection_id, status, next_retry_at);

CREATE TABLE IF NOT EXISTS im_session_intents (
  session_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  canonical_thread_key TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  inbox_id TEXT,
  status TEXT NOT NULL DEFAULT 'creating',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS im_sdk_state (
  namespace TEXT NOT NULL,
  state_key TEXT NOT NULL,
  state_value TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, state_key)
);

CREATE TABLE IF NOT EXISTS im_metrics_hourly (
  hour_utc TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  inbox_accepted INTEGER NOT NULL DEFAULT 0,
  inbox_merged INTEGER NOT NULL DEFAULT 0,
  turns_started INTEGER NOT NULL DEFAULT 0,
  turns_completed INTEGER NOT NULL DEFAULT 0,
  turns_failed INTEGER NOT NULL DEFAULT 0,
  superseded_terminal INTEGER NOT NULL DEFAULT 0,
  superseded_requeued INTEGER NOT NULL DEFAULT 0,
  coalesce_bounced INTEGER NOT NULL DEFAULT 0,
  fairness_skipped INTEGER NOT NULL DEFAULT 0,
  outbox_attempts INTEGER NOT NULL DEFAULT 0,
  outbox_sent INTEGER NOT NULL DEFAULT 0,
  outbox_rate_limited INTEGER NOT NULL DEFAULT 0,
  outbox_retries INTEGER NOT NULL DEFAULT 0,
  outbox_failed_permanent INTEGER NOT NULL DEFAULT 0,
  outbox_uncertain INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (hour_utc, connection_id, bot_id)
);
CREATE INDEX IF NOT EXISTS idx_im_metrics_hourly_hour ON im_metrics_hourly (hour_utc);
`;

function parseAllowedChannelIds(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    console.warn('[IM] Malformed channel allowlist, denying channel access.');
  }
  return [];
}

function normalizeImModelMode(raw: unknown): ImConnectionModelMode {
  return raw === 'custom' ? 'custom' : 'bot_default';
}

/** Converts a raw `im_connections` SQLite row into the safe public summary. */
export function mapImConnectionRow(row: ImConnectionRow): ImConnectionSummary {
  return {
    connectionId: row.connection_id,
    platform: row.platform,
    displayName: row.display_name,
    externalInstallationId: row.external_installation_id,
    workspaceId: row.workspace_id,
    botId: row.bot_id,
    enabled: row.enabled === 1,
    status: row.status,
    lastError: row.last_error,
    credentialRef: row.credential_ref,
    credentialMask: row.credential_mask,
    groupMode: row.group_mode,
    allowedChannelIds: parseAllowedChannelIds(row.allowed_channel_ids_json),
    remotePermissionMode: row.remote_permission_mode,
    modelMode: normalizeImModelMode(row.model_mode),
    customProvider: normalizeOptionalCoordinatorProvider(row.custom_provider),
    customModel: row.custom_model?.trim() || null,
    customEffort: row.custom_effort?.trim() || null,
    approvalTimeoutMs: row.approval_timeout_ms,
    maxQueueDepth: row.max_queue_depth,
    inboxTtlMs: row.inbox_ttl_ms,
    configVersion: row.config_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Converts a raw `im_identity_bindings` row into its public record shape. */
export function mapImIdentityBindingRow(row: ImIdentityBindingRow): ImIdentityBindingRecord {
  return {
    bindingId: row.binding_id,
    connectionId: row.connection_id,
    workspaceId: row.workspace_id,
    externalUserId: row.external_user_id,
    principalUserId: row.principal_user_id,
    scope: row.scope,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Converts a raw `im_conversations` row into its public record shape. */
export function mapImConversationRow(row: ImConversationRow): ImConversationRecord {
  return {
    conversationId: row.conversation_id,
    connectionId: row.connection_id,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    conversationKind: row.conversation_kind,
    canonicalThreadKey: row.canonical_thread_key,
    botId: row.bot_id,
    sessionId: row.session_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Resolves the effective `im.db` path following `DATABASE_PATH` unless overridden.
 * Consumers: `im-database.service.ts` and `im-credentials.service.ts`.
 */
export function resolveImDatabasePath(overridePath?: string): string {
  if (overridePath && overridePath.trim()) {
    return overridePath.trim();
  }
  const envOverride = process.env.IM_DATABASE_PATH?.trim();
  if (envOverride) {
    return envOverride;
  }
  const authDbPath = getDatabasePath();
  if (isInMemoryDatabasePath(authDbPath)) {
    return ':memory:';
  }
  return path.join(path.dirname(authDbPath), 'im.db');
}

/**
 * Creates the isolated `im.db` database service instance.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImDatabaseService(options: ImDatabaseOptions = {}) {
  let db: Database.Database | null = null;
  let runtimeLock: { release: () => void } | null = null;
  let unsubscribeAuthClose: (() => void) | null = null;
  let initError: string | null = null;
  let resolvedPath = resolveImDatabasePath(options.imDatabasePath);

  const ensureOpen = (): Database.Database => {
    if (db) {
      return db;
    }
    if (initError) {
      throw new Error(`IM database is disabled due to initialization error: ${initError}`);
    }
    initialize();
    if (!db) {
      throw new Error(`IM database is unavailable: ${initError ?? 'not initialized'}`);
    }
    return db;
  };

  const initialize = (): { ok: true } | { ok: false; error: string } => {
    if (db) {
      return { ok: true };
    }
    resolvedPath = resolveImDatabasePath(options.imDatabasePath);
    const inMemory = isInMemoryDatabasePath(resolvedPath);

    try {
      if (!inMemory) {
        const dir = path.dirname(resolvedPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        if (!options.skipRuntimeLock) {
          runtimeLock = acquireDatabaseRuntimeLock({ databasePath: resolvedPath });
        }
      }

      const connection = new Database(resolvedPath);
      if (!inMemory) {
        try {
          connection.pragma('journal_mode = WAL');
        } catch (walError) {
          console.warn('[ImDatabase] Could not enable WAL mode:', walError);
        }
        if (process.platform !== 'win32') {
          try {
            protectSqliteFilePermissions(resolvedPath);
          } catch (permError) {
            console.warn('[ImDatabase] Could not restrict im.db permissions:', permError);
          }
        }
      }
      connection.pragma('busy_timeout = 5000');
      // Fail-closed corruption check on existing database files before applying schema.
      const quickCheck = connection.pragma('quick_check', { simple: true });
      if (quickCheck !== 'ok') {
        connection.close();
        throw new Error(`SQLite quick_check failed: ${String(quickCheck)}`);
      }

      connection.exec(IM_SCHEMA_V1_SQL);
      const existingVersion = connection
        .prepare('SELECT MAX(version) as v FROM im_schema_migrations')
        .get() as { v: number | null };
      if (!existingVersion?.v || existingVersion.v < 1) {
        connection
          .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (1, ?)')
          .run(new Date().toISOString());
      }
      if (!existingVersion?.v || existingVersion.v < 2) {
        const inboxCols = connection.pragma('table_info(im_inbox)') as Array<{ name: string }>;
        if (!inboxCols.some((col) => col.name === 'source_message_ts')) {
          connection.exec('ALTER TABLE im_inbox ADD COLUMN source_message_ts TEXT');
        }
        connection
          .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (2, ?)')
          .run(new Date().toISOString());
      }
      if (!existingVersion?.v || existingVersion.v < 3) {
        const outboxCols = connection.pragma('table_info(im_outbox)') as Array<{ name: string }>;
        if (!outboxCols.some((col) => col.name === 'external_user_id')) {
          connection.exec('ALTER TABLE im_outbox ADD COLUMN external_user_id TEXT');
        }
        if (!outboxCols.some((col) => col.name === 'principal_user_id')) {
          connection.exec('ALTER TABLE im_outbox ADD COLUMN principal_user_id INTEGER');
        }
        connection.exec(`
          CREATE TABLE IF NOT EXISTS im_session_intents (
            session_id TEXT PRIMARY KEY,
            connection_id TEXT NOT NULL,
            canonical_thread_key TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            inbox_id TEXT,
            status TEXT NOT NULL DEFAULT 'creating',
            created_at INTEGER NOT NULL
          );
        `);
        connection
          .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (3, ?)')
          .run(new Date().toISOString());
      }
      if (!existingVersion?.v || existingVersion.v < 4) {
        const connCols = connection.pragma('table_info(im_connections)') as Array<{ name: string }>;
        if (!connCols.some((col) => col.name === 'model_mode')) {
          connection.exec("ALTER TABLE im_connections ADD COLUMN model_mode TEXT NOT NULL DEFAULT 'bot_default'");
        }
        if (!connCols.some((col) => col.name === 'custom_provider')) {
          connection.exec('ALTER TABLE im_connections ADD COLUMN custom_provider TEXT');
        }
        if (!connCols.some((col) => col.name === 'custom_model')) {
          connection.exec('ALTER TABLE im_connections ADD COLUMN custom_model TEXT');
        }
        if (!connCols.some((col) => col.name === 'custom_effort')) {
          connection.exec('ALTER TABLE im_connections ADD COLUMN custom_effort TEXT');
        }
        connection
          .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (4, ?)')
          .run(new Date().toISOString());
      }
      if (!existingVersion?.v || existingVersion.v < 5) {
        const inboxCols = connection.pragma('table_info(im_inbox)') as Array<{ name: string }>;
        if (!inboxCols.some((col) => col.name === 'dispatch_after')) {
          connection.exec('ALTER TABLE im_inbox ADD COLUMN dispatch_after INTEGER NOT NULL DEFAULT 0');
        }
        if (!inboxCols.some((col) => col.name === 'merged_into_inbox_id')) {
          connection.exec('ALTER TABLE im_inbox ADD COLUMN merged_into_inbox_id TEXT');
        }
        if (!inboxCols.some((col) => col.name === 'merged_source_keys_json')) {
          connection.exec('ALTER TABLE im_inbox ADD COLUMN merged_source_keys_json TEXT');
        }
        connection
          .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (5, ?)')
          .run(new Date().toISOString());
      }
      if (!existingVersion?.v || existingVersion.v < 6) {
        const migrateToV6 = connection.transaction(() => {
          const inboxCols = connection.pragma('table_info(im_inbox)') as Array<{ name: string }>;
          if (!inboxCols.some((col) => col.name === 'coalesce_barrier')) {
            connection.exec('ALTER TABLE im_inbox ADD COLUMN coalesce_barrier INTEGER NOT NULL DEFAULT 0');
          }
          connection.exec(
            'UPDATE im_inbox SET coalesce_barrier = 1 WHERE allow_slash_passthrough = 1 AND coalesce_barrier = 0',
          );
          connection
            .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (6, ?)')
            .run(new Date().toISOString());
        });
        migrateToV6();
      }
      // Startup-only idempotent repair for unsettled passthrough commands written while downgraded to v5
      // (where the column defaulted to 0). Never alters barrier=2 or non-passthrough rows.
      connection.exec(
        `UPDATE im_inbox
         SET coalesce_barrier = 1
         WHERE status IN ('queued', 'dispatching', 'running')
           AND allow_slash_passthrough = 1
           AND coalesce_barrier = 0`,
      );
      if (!existingVersion?.v || existingVersion.v < 7) {
        const migrateToV7 = connection.transaction(() => {
          const inboxCols = connection.pragma('table_info(im_inbox)') as Array<{ name: string }>;
          if (!inboxCols.some((col) => col.name === 'attachment_count')) {
            connection.exec('ALTER TABLE im_inbox ADD COLUMN attachment_count INTEGER NOT NULL DEFAULT 0');
          }
          // Historical v1-v6 Weixin inbound media/pending state keys are migrated once into
          // platform-neutral `in-media` snapshots; `wx-pending` is superseded by `im_inbox`.
          connection
            .prepare(
              `UPDATE OR REPLACE im_sdk_state
               SET namespace = substr(namespace, 1, length(namespace) - 5) || 'in-media'
               WHERE namespace GLOB 'conn:*:wx-in'`,
            )
            .run();
          connection
            .prepare(`DELETE FROM im_sdk_state WHERE namespace GLOB 'conn:*:wx-pending*'`)
            .run();
          connection
            .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (7, ?)')
            .run(new Date().toISOString());
        });
        migrateToV7();
      }
      if (!existingVersion?.v || existingVersion.v < 8) {
        const migrateToV8 = connection.transaction(() => {
          // Existing connections held the unused legacy placeholder 'default'; promote once
          // without bumping config_version so in-flight queues survive the upgrade.
          connection
            .prepare("UPDATE im_connections SET remote_permission_mode = 'acceptEdits' WHERE remote_permission_mode <> 'acceptEdits'")
            .run();
          connection
            .prepare("UPDATE im_inbox SET status = 'queued' WHERE status = 'received'")
            .run();
          connection.exec(
            'CREATE INDEX IF NOT EXISTS idx_im_inbox_merged_into ON im_inbox (merged_into_inbox_id) WHERE merged_into_inbox_id IS NOT NULL',
          );
          connection.exec(
            'CREATE INDEX IF NOT EXISTS idx_im_outbox_conn_pending ON im_outbox (connection_id, status, next_retry_at)',
          );
          connection
            .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (8, ?)')
            .run(new Date().toISOString());
        });
        migrateToV8();
      }
      if (!existingVersion?.v || existingVersion.v < 9) {
        const migrateToV9 = connection.transaction(() => {
          const connCols = connection.pragma('table_info(im_connections)') as Array<{ name: string }>;
          if (!connCols.some((col) => col.name === 'last_connected_at')) {
            connection.exec('ALTER TABLE im_connections ADD COLUMN last_connected_at TEXT');
          }
          if (!connCols.some((col) => col.name === 'last_disconnected_at')) {
            connection.exec('ALTER TABLE im_connections ADD COLUMN last_disconnected_at TEXT');
          }
          connection.exec(`
            CREATE INDEX IF NOT EXISTS idx_im_inbox_active_snapshot
              ON im_inbox (connection_id, bot_id, status)
              WHERE status IN ('queued', 'awaiting_instruction', 'dispatching', 'running', 'needs_reconciliation');
            CREATE TABLE IF NOT EXISTS im_metrics_hourly (
              hour_utc TEXT NOT NULL,
              connection_id TEXT NOT NULL,
              bot_id TEXT NOT NULL,
              inbox_accepted INTEGER NOT NULL DEFAULT 0,
              inbox_merged INTEGER NOT NULL DEFAULT 0,
              turns_started INTEGER NOT NULL DEFAULT 0,
              turns_completed INTEGER NOT NULL DEFAULT 0,
              turns_failed INTEGER NOT NULL DEFAULT 0,
              superseded_terminal INTEGER NOT NULL DEFAULT 0,
              superseded_requeued INTEGER NOT NULL DEFAULT 0,
              coalesce_bounced INTEGER NOT NULL DEFAULT 0,
              fairness_skipped INTEGER NOT NULL DEFAULT 0,
              outbox_attempts INTEGER NOT NULL DEFAULT 0,
              outbox_sent INTEGER NOT NULL DEFAULT 0,
              outbox_rate_limited INTEGER NOT NULL DEFAULT 0,
              outbox_retries INTEGER NOT NULL DEFAULT 0,
              outbox_failed_permanent INTEGER NOT NULL DEFAULT 0,
              outbox_uncertain INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (hour_utc, connection_id, bot_id)
            );
            CREATE INDEX IF NOT EXISTS idx_im_metrics_hourly_hour ON im_metrics_hourly (hour_utc);
          `);
          connection
            .prepare('INSERT OR REPLACE INTO im_schema_migrations (version, applied_at) VALUES (9, ?)')
            .run(new Date().toISOString());
        });
        migrateToV9();
      }

      // Only after gaining exclusive ownership of this physical DB, before any transport starts.
      // A process which crashed cannot release its SDK lease. Do not reset replay/cursor data or other platform locks.
      if (runtimeLock) {
        const lockPlatforms = listImPlatformsWithCapability('releaseSdkLockOnStartup');
        if (lockPlatforms.length > 0) {
          const placeholders = lockPlatforms.map(() => '?').join(', ');
          connection.prepare(`DELETE FROM im_sdk_state WHERE namespace IN (
            SELECT 'conn:' || connection_id || ':lock' FROM im_connections WHERE platform IN (${placeholders})
          )`).run(...lockPlatforms);
        }
      }
      db = connection;
      initError = null;

      if (inMemory && !unsubscribeAuthClose) {
        unsubscribeAuthClose = onConnectionClosed(() => {
          close();
        });
      }

      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      initError = message;
      if (runtimeLock) {
        try {
          runtimeLock.release();
        } catch {
          console.warn('[IM] Runtime lock release failed during database initialization cleanup.');
        }
        runtimeLock = null;
      }
      console.error('[ImDatabase] Failed to open or migrate im.db (fail-closed):', {
        path: resolvedPath,
        error: message,
      });
      return { ok: false, error: message };
    }
  };

  const close = (): void => {
    if (unsubscribeAuthClose) {
      unsubscribeAuthClose();
      unsubscribeAuthClose = null;
    }
    if (db) {
      try {
        db.close();
      } catch (error) {
        console.warn('[ImDatabase] Error closing im.db:', error);
      }
      db = null;
    }
    if (runtimeLock) {
      try {
        runtimeLock.release();
      } catch (error) {
        console.warn('[ImDatabase] Error releasing im.db runtime lock:', error);
      }
      runtimeLock = null;
    }
  };

  return {
    initialize,
    close,
    getDatabasePath(): string {
      return resolvedPath;
    },
    isHealthy(): boolean {
      return db !== null && initError === null;
    },
    getInitError(): string | null {
      return initError;
    },

    /** Separate SQLite store owned by a platform batch adapter, scoped to one connection. */
    resolveConnectionSidecarDbPath(platform: ImPlatform, connectionId: string): string {
      if (isInMemoryDatabasePath(resolvedPath)) return ':memory:';
      if (!/^[a-z0-9_-]+$/.test(platform) || !/^[a-zA-Z0-9_-]+$/.test(connectionId)) {
        throw new Error('Invalid IM connection sidecar identifier');
      }
      return path.join(`${resolvedPath}.${platform}`, `${connectionId}.sqlite`);
    },

    // --- Connections ---
    listConnectionsByBotId(botId: string): ImConnectionRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_connections WHERE bot_id = ? ORDER BY created_at ASC')
        .all(botId) as ImConnectionRow[];
    },

    listAllConnections(): ImConnectionRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_connections ORDER BY created_at ASC')
        .all() as ImConnectionRow[];
    },

    getConnectionById(connectionId: string): ImConnectionRow | null {
      const row = ensureOpen()
        .prepare('SELECT * FROM im_connections WHERE connection_id = ?')
        .get(connectionId) as ImConnectionRow | undefined;
      return row ?? null;
    },

    createConnection(input: {
      connectionId?: string;
      platform: ImPlatform;
      displayName: string;
      externalInstallationId: string;
      workspaceId: string;
      botId: string;
      enabled?: boolean;
      credentialRef: string;
      credentialMask: string;
      groupMode?: ImGroupMode;
      allowedChannelIds?: string[];
      remotePermissionMode?: ImRemotePermissionMode;
      modelMode?: ImConnectionModelMode;
      customProvider?: BotCoordinatorProvider | null;
      customModel?: string | null;
      customEffort?: string | null;
      approvalTimeoutMs?: number;
      maxQueueDepth?: number;
      inboxTtlMs?: number;
    }): ImConnectionRow {
      const conn = ensureOpen();
      const now = new Date().toISOString();
      const connectionId = input.connectionId ?? randomUUID();
      conn
        .prepare(
          `INSERT INTO im_connections (
            connection_id, platform, display_name, external_installation_id, workspace_id,
            bot_id, enabled, status, last_error, credential_ref, credential_mask,
            group_mode, allowed_channel_ids_json, remote_permission_mode,
            model_mode, custom_provider, custom_model, custom_effort,
            approval_timeout_ms, max_queue_depth, inbox_ttl_ms, config_version,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'disconnected', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          connectionId,
          input.platform,
          input.displayName,
          input.externalInstallationId,
          input.workspaceId,
          input.botId,
          input.enabled === false ? 0 : 1,
          input.credentialRef,
          input.credentialMask,
          input.groupMode ?? 'disabled',
          JSON.stringify(input.allowedChannelIds ?? []),
          input.remotePermissionMode ?? 'acceptEdits',
          normalizeImModelMode(input.modelMode),
          normalizeOptionalCoordinatorProvider(input.customProvider),
          input.customModel?.trim() || null,
          input.customEffort?.trim() || null,
          input.approvalTimeoutMs ?? 600_000,
          input.maxQueueDepth ?? 5,
          input.inboxTtlMs ?? 900_000,
          now,
          now,
        );
      return this.getConnectionById(connectionId)!;
    },

    /** Protocol state may include short-lived reply tokens. Protect existing SQLite sidecars too. */
    ensurePrivateDatabasePermissions(): void {
      const file = this.getDatabasePath();
      if (!file || isInMemoryDatabasePath(file)) return;
      if (process.platform === 'win32') throw new Error('Private IM state storage unavailable.');
      protectSqliteFilePermissions(file);
    },

    /** Create a verified single-owner DM connection and its identity binding atomically. */
    createVerifiedOwnerConnection(input: {
      platform: ImPlatform;
      botId: string;
      displayName: string;
      workspaceId: string;
      externalInstallationId?: string;
      externalUserId: string;
      principalUserId: number;
      credentialRef: string;
      credentialMask: string;
    }): ImConnectionRow {
      return ensureOpen().transaction(() => {
        const row = this.createConnection({
          platform: input.platform,
          botId: input.botId,
          displayName: input.displayName,
          workspaceId: input.workspaceId,
          externalInstallationId: input.externalInstallationId ?? input.workspaceId,
          enabled: true,
          credentialRef: input.credentialRef,
          credentialMask: input.credentialMask,
          remotePermissionMode: 'acceptEdits',
        });
        this.createBinding({
          connectionId: row.connection_id,
          workspaceId: input.workspaceId,
          externalUserId: input.externalUserId,
          principalUserId: input.principalUserId,
          scope: 'dm_only',
        });
        return row;
      })();
    },

    updateConnection(
      connectionId: string,
      patch: {
        displayName?: string;
        externalInstallationId?: string;
        workspaceId?: string;
        enabled?: boolean;
        credentialRef?: string;
        credentialMask?: string;
        remotePermissionMode?: ImRemotePermissionMode;
        modelMode?: ImConnectionModelMode;
        customProvider?: BotCoordinatorProvider | null;
        customModel?: string | null;
        customEffort?: string | null;
        approvalTimeoutMs?: number;
        maxQueueDepth?: number;
        inboxTtlMs?: number;
        bumpConfigVersion?: boolean;
      },
    ): ImConnectionRow | null {
      const existing = this.getConnectionById(connectionId);
      if (!existing) {
        return null;
      }
      const nextVersion = patch.bumpConfigVersion ? existing.config_version + 1 : existing.config_version;
      const now = new Date().toISOString();
      const nextModelMode = patch.modelMode !== undefined
        ? normalizeImModelMode(patch.modelMode)
        : normalizeImModelMode(existing.model_mode);
      const nextCustomProvider = patch.customProvider !== undefined
        ? normalizeOptionalCoordinatorProvider(patch.customProvider)
        : normalizeOptionalCoordinatorProvider(existing.custom_provider);
      const nextCustomModel = patch.customModel !== undefined
        ? (patch.customModel?.trim() || null)
        : (existing.custom_model?.trim() || null);
      const nextCustomEffort = patch.customEffort !== undefined
        ? (patch.customEffort?.trim() || null)
        : (existing.custom_effort?.trim() || null);
      ensureOpen()
        .prepare(
          `UPDATE im_connections
           SET display_name = ?, external_installation_id = ?, workspace_id = ?,
               enabled = ?, credential_ref = ?, credential_mask = ?,
               remote_permission_mode = ?, model_mode = ?, custom_provider = ?,
               custom_model = ?, custom_effort = ?, approval_timeout_ms = ?,
               max_queue_depth = ?, inbox_ttl_ms = ?, config_version = ?, updated_at = ?
           WHERE connection_id = ?`,
        )
        .run(
          patch.displayName ?? existing.display_name,
          patch.externalInstallationId ?? existing.external_installation_id,
          patch.workspaceId ?? existing.workspace_id,
          patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
          patch.credentialRef ?? existing.credential_ref,
          patch.credentialMask ?? existing.credential_mask,
          patch.remotePermissionMode ?? existing.remote_permission_mode,
          nextModelMode,
          nextCustomProvider,
          nextCustomModel,
          nextCustomEffort,
          patch.approvalTimeoutMs ?? existing.approval_timeout_ms,
          patch.maxQueueDepth ?? existing.max_queue_depth,
          patch.inboxTtlMs ?? existing.inbox_ttl_ms,
          nextVersion,
          now,
          connectionId,
        );
      return this.getConnectionById(connectionId);
    },

    setConnectionStatus(connectionId: string, status: ImConnectionStatus, lastError: string | null = null): void {
      const now = new Date().toISOString();
      ensureOpen()
        .prepare(
          `UPDATE im_connections
           SET status = ?,
               last_error = ?,
               last_connected_at = CASE
                 WHEN ? = 'connected' AND status <> 'connected' THEN ?
                 ELSE last_connected_at
               END,
               last_disconnected_at = CASE
                 WHEN status IN ('connected', 'connecting') AND ? IN ('disconnected', 'error') THEN ?
                 ELSE last_disconnected_at
               END,
               updated_at = ?
           WHERE connection_id = ?`,
        )
        .run(status, lastError, status, now, status, now, now, connectionId);
    },

    disableConnectionsByBotId(botId: string, reason: string): ImConnectionRow[] {
      const conn = ensureOpen();
      const rows = this.listConnectionsByBotId(botId);
      const now = new Date().toISOString();
      conn
        .prepare(
          `UPDATE im_connections
           SET enabled = 0, status = 'disabled', last_error = ?, config_version = config_version + 1, updated_at = ?
           WHERE bot_id = ?`,
        )
        .run(reason, now, botId);
      return rows;
    },

    deleteConnection(connectionId: string): boolean {
      const conn = ensureOpen();
      const existing = this.getConnectionById(connectionId);
      const tx = conn.transaction((id: string) => {
        const ns = `conn:${id}:`;
        conn.prepare('DELETE FROM im_sdk_state WHERE substr(namespace, 1, length(?)) = ?').run(ns, ns);
        conn.prepare('DELETE FROM im_identity_bindings WHERE connection_id = ?').run(id);
        conn.prepare('DELETE FROM im_conversations WHERE connection_id = ?').run(id);
        conn.prepare('DELETE FROM im_outbox WHERE connection_id = ?').run(id);
        conn.prepare('DELETE FROM im_inbox WHERE connection_id = ?').run(id);
        const result = conn.prepare('DELETE FROM im_connections WHERE connection_id = ?').run(id);
        return result.changes > 0;
      });
      const removed = tx(connectionId);
      if (removed && existing) {
        getImPlatformDriver(existing.platform)?.cleanupConnectionStorage?.(this, connectionId);
      }
      return removed;
    },

    // --- Identity Bindings ---
    listBindingsByConnectionId(connectionId: string): ImIdentityBindingRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_identity_bindings WHERE connection_id = ? ORDER BY created_at ASC')
        .all(connectionId) as ImIdentityBindingRow[];
    },

    findActiveBinding(
      connectionId: string,
      workspaceId: string,
      externalUserId: string,
    ): ImIdentityBindingRow | null {
      const row = ensureOpen()
        .prepare(
          `SELECT * FROM im_identity_bindings
           WHERE connection_id = ? AND workspace_id = ? AND external_user_id = ? AND enabled = 1`,
        )
        .get(connectionId, workspaceId, externalUserId) as ImIdentityBindingRow | undefined;
      return row ?? null;
    },

    createBinding(input: {
      connectionId: string;
      workspaceId: string;
      externalUserId: string;
      principalUserId: number;
      scope?: ImIdentityScope;
    }): ImIdentityBindingRow {
      const conn = ensureOpen();
      const bindingId = randomUUID();
      const now = new Date().toISOString();
      conn
        .prepare(
          `INSERT INTO im_identity_bindings (
            binding_id, connection_id, workspace_id, external_user_id,
            principal_user_id, scope, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          bindingId,
          input.connectionId,
          input.workspaceId,
          input.externalUserId,
          input.principalUserId,
          input.scope ?? 'dm_only',
          now,
          now,
        );
      return conn
        .prepare('SELECT * FROM im_identity_bindings WHERE binding_id = ?')
        .get(bindingId) as ImIdentityBindingRow;
    },

    deleteBinding(connectionId: string, bindingId: string): boolean {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        const existing = conn
          .prepare('SELECT external_user_id FROM im_identity_bindings WHERE connection_id = ? AND binding_id = ?')
          .get(connectionId, bindingId) as { external_user_id: string } | undefined;
        if (!existing) {
          return false;
        }
        const result = conn
          .prepare('DELETE FROM im_identity_bindings WHERE connection_id = ? AND binding_id = ?')
          .run(connectionId, bindingId);
        if (result.changes > 0) {
          const nowIso = new Date().toISOString();
          const nowMs = Date.now();
          conn
            .prepare('UPDATE im_connections SET config_version = config_version + 1, updated_at = ? WHERE connection_id = ?')
            .run(nowIso, connectionId);
          // Cancel unlaunched inbox items and pending outbox deliveries for this revoked external user.
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'cancelled', dispatch_after = 0, error_code = 'USER_UNBOUND',
                   error_message = 'External user authorization was revoked.', updated_at = ?
               WHERE connection_id = ? AND external_user_id = ?
                 AND engine_launched = 0 AND status IN ('queued', 'dispatching', 'running', 'awaiting_instruction')`,
            )
            .run(nowMs, connectionId, existing.external_user_id);
          conn
            .prepare(
              `UPDATE im_outbox
               SET status = 'cancelled', last_error = 'External user authorization was revoked.', updated_at = ?
               WHERE connection_id = ? AND status IN ('pending', 'sending')
                 AND (
                   external_user_id = ?
                   OR inbox_id IN (
                     SELECT inbox_id FROM im_inbox
                     WHERE connection_id = ? AND external_user_id = ?
                   )
                 )`,
            )
            .run(nowMs, connectionId, existing.external_user_id, connectionId, existing.external_user_id);
        }
        return result.changes > 0;
      });
      return tx();
    },

    // --- Conversations ---
    listConversationsByConnectionId(connectionId: string): ImConversationRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_conversations WHERE connection_id = ? ORDER BY updated_at DESC')
        .all(connectionId) as ImConversationRow[];
    },

    getConversationById(conversationId: string): ImConversationRow | null {
      const row = ensureOpen()
        .prepare('SELECT * FROM im_conversations WHERE conversation_id = ?')
        .get(conversationId) as ImConversationRow | undefined;
      return row ?? null;
    },

    getConversationByKey(connectionId: string, canonicalThreadKey: string): ImConversationRow | null {
      const row = ensureOpen()
        .prepare('SELECT * FROM im_conversations WHERE connection_id = ? AND canonical_thread_key = ?')
        .get(connectionId, canonicalThreadKey) as ImConversationRow | undefined;
      return row ?? null;
    },

    /**
     * Resolves the IM platform each given session is bound to through an
     * active IM conversation (`im_conversations × im_connections`). Sessions
     * without an active conversation are absent from the result. Never
     * throws: callers run on every session list request, so an unavailable
     * `im.db` degrades to "no platform label" instead of failing the list.
     */
    getActiveSessionPlatforms(sessionIds: string[]): Map<string, ImPlatform> {
      const platforms = new Map<string, ImPlatform>();
      if (sessionIds.length === 0) {
        return platforms;
      }
      try {
        const placeholders = sessionIds.map(() => '?').join(',');
        const rows = ensureOpen()
          .prepare(
            `SELECT c.session_id AS session_id, conn.platform AS platform
             FROM im_conversations c
             JOIN im_connections conn ON conn.connection_id = c.connection_id
             WHERE c.status = 'active' AND c.session_id IN (${placeholders})`,
          )
          .all(...sessionIds) as Array<{ session_id: string; platform: ImPlatform }>;
        for (const row of rows) {
          platforms.set(row.session_id, row.platform);
        }
      } catch (err) {
        console.warn('[ImDatabase] Active session platform lookup failed:', err);
      }
      return platforms;
    },

    createConversation(input: {
      connectionId: string;
      workspaceId: string;
      channelId: string;
      conversationKind: ImConversationKind;
      canonicalThreadKey: string;
      botId: string;
      sessionId: string;
    }): ImConversationRow {
      const conn = ensureOpen();
      const conversationId = randomUUID();
      const now = new Date().toISOString();
      conn
        .prepare(
          `INSERT INTO im_conversations (
            conversation_id, connection_id, workspace_id, channel_id,
            conversation_kind, canonical_thread_key, bot_id, session_id,
            status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          conversationId,
          input.connectionId,
          input.workspaceId,
          input.channelId,
          input.conversationKind,
          input.canonicalThreadKey,
          input.botId,
          input.sessionId,
          now,
          now,
        );
      return this.getConversationById(conversationId)!;
    },

    rebindConversationSession(
      connectionId: string,
      canonicalThreadKey: string,
      newSessionId: string,
    ): ImConversationRow | null {
      const now = new Date().toISOString();
      ensureOpen()
        .prepare(
          `UPDATE im_conversations
           SET session_id = ?, status = 'active', updated_at = ?
           WHERE connection_id = ? AND canonical_thread_key = ?`,
        )
        .run(newSessionId, now, connectionId, canonicalThreadKey);
      return this.getConversationByKey(connectionId, canonicalThreadKey);
    },

    invalidateConversationById(conversationId: string): boolean {
      const conn = ensureOpen();
      return conn.transaction(() => {
        const existing = this.getConversationById(conversationId);
        const result = conn
          .prepare(`UPDATE im_conversations SET status = 'invalidated', updated_at = ? WHERE conversation_id = ?`)
          .run(new Date().toISOString(), conversationId);
        if (result.changes > 0 && existing) {
          this.resetConversationInboundState(
            existing.connection_id,
            existing.canonical_thread_key,
            'Conversation was invalidated.',
          );
        }
        return result.changes > 0;
      })();
    },

    invalidateConversationsBySessionId(sessionId: string): number {
      const conn = ensureOpen();
      return conn.transaction(() => {
        const rows = conn
          .prepare('SELECT connection_id, canonical_thread_key FROM im_conversations WHERE session_id = ?')
          .all(sessionId) as Array<{ connection_id: string; canonical_thread_key: string }>;
        const result = conn
          .prepare(`UPDATE im_conversations SET status = 'invalidated', updated_at = ? WHERE session_id = ?`)
          .run(new Date().toISOString(), sessionId);
        for (const row of rows) {
          this.resetConversationInboundState(
            row.connection_id,
            row.canonical_thread_key,
            'Session was archived or deleted.',
          );
        }
        return result.changes;
      })();
    },

    invalidateConversationsByBotId(botId: string): number {
      const conn = ensureOpen();
      return conn.transaction(() => {
        const rows = conn
          .prepare('SELECT connection_id, canonical_thread_key FROM im_conversations WHERE bot_id = ?')
          .all(botId) as Array<{ connection_id: string; canonical_thread_key: string }>;
        const result = conn
          .prepare(`UPDATE im_conversations SET status = 'invalidated', updated_at = ? WHERE bot_id = ?`)
          .run(new Date().toISOString(), botId);
        for (const row of rows) {
          this.resetConversationInboundState(
            row.connection_id,
            row.canonical_thread_key,
            'Bot was deactivated.',
          );
        }
        return result.changes;
      })();
    },

    // --- Inbound Media Snapshots & Reset Epochs ---
    saveInboundMediaSnapshot(connectionId: string, sourceKey: string, payloadJson: string): void {
      this.sdkStateSet(`conn:${connectionId}:in-media`, sourceKey, payloadJson, null);
    },

    getInboundMediaSnapshot(connectionId: string, sourceKey: string): string | null {
      return this.sdkStateGet(`conn:${connectionId}:in-media`, sourceKey);
    },

    deleteInboundMediaSnapshot(connectionId: string, sourceKey: string): void {
      this.sdkStateDelete(`conn:${connectionId}:in-media`, sourceKey);
    },

    loadInboundAttachments(
      connectionId: string,
      sourceKeys: readonly string[],
      maxAttachments: number,
    ): unknown[] {
      const attachments: unknown[] = [];
      for (const sourceKey of sourceKeys) {
        const mediaRaw = this.getInboundMediaSnapshot(connectionId, sourceKey);
        if (!mediaRaw) continue;
        try {
          const parsed = JSON.parse(mediaRaw) as { attachments?: unknown[] };
          if (Array.isArray(parsed.attachments)) {
            for (const item of parsed.attachments) {
              if (attachments.length >= maxAttachments) {
                console.warn('[ImDatabase] Inbound attachment batch cap reached; truncating extras.', {
                  connectionId,
                  cap: maxAttachments,
                });
                return attachments;
              }
              attachments.push(item);
            }
          }
        } catch {
          console.warn('[ImDatabase] Malformed inbound media snapshot; skipping.', { sourceKey });
        }
      }
      return attachments;
    },

    getInboundResetEpoch(connectionId: string, canonicalThreadKey: string): string {
      return this.sdkStateGet(`conn:${connectionId}:in-epoch`, canonicalThreadKey) ?? '0';
    },

    resetConversationInboundState(
      connectionId: string,
      canonicalThreadKey: string,
      reason = 'Conversation inbound state reset.',
    ): number {
      const conn = ensureOpen();
      return conn.transaction(() => {
        const epochSpace = `conn:${connectionId}:in-epoch`;
        const currentEpoch = Number(this.sdkStateGet(epochSpace, canonicalThreadKey) ?? '0');
        const nextEpoch = String((Number.isFinite(currentEpoch) ? currentEpoch : 0) + 1);
        this.sdkStateSet(epochSpace, canonicalThreadKey, nextEpoch, null);
        const cancelled = conn
          .prepare(
            `UPDATE im_inbox
             SET status = 'cancelled', dispatch_after = 0, lease_expires_at = NULL,
                 error_code = 'CANCELLED_ON_RESET', error_message = ?, updated_at = ?
             WHERE connection_id = ? AND canonical_thread_key = ?
               AND status = 'awaiting_instruction'`,
          )
          .run(reason, Date.now(), connectionId, canonicalThreadKey);
        return cancelled.changes;
      })();
    },

    // --- Inbox ---
    hasActiveAwaitingInstruction(
      connectionId: string,
      canonicalThreadKey: string,
      principalUserId: number,
      configVersion: number,
      boundSessionId: string | null,
      now = Date.now(),
    ): boolean {
      const row = ensureOpen()
        .prepare(
          `SELECT 1 AS ok FROM im_inbox
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status = 'awaiting_instruction'
             AND principal_user_id = ?
             AND config_version_at_accept = ?
             AND COALESCE(session_id, '') = COALESCE(?, '')
             AND expires_at > ?
           LIMIT 1`,
        )
        .get(
          connectionId,
          canonicalThreadKey,
          principalUserId,
          configVersion,
          boundSessionId,
          now,
        ) as { ok: number } | undefined;
      return Boolean(row);
    },

    countAwaitingInstructionForConversation(
      connectionId: string,
      canonicalThreadKey: string,
      now = Date.now(),
    ): number {
      const row = ensureOpen()
        .prepare(
          `SELECT COUNT(*) AS c FROM im_inbox
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status = 'awaiting_instruction'
             AND expires_at > ?`,
        )
        .get(connectionId, canonicalThreadKey, now) as { c: number };
      return row.c;
    },

    insertAwaitingInstructionIdempotent(input: {
      inboxId?: string;
      connectionId: string;
      idempotencyKey: string;
      workspaceId: string;
      channelId: string;
      replyThreadTs: string | null;
      sourceMessageTs?: string | null;
      externalUserId: string;
      principalUserId: number;
      canonicalThreadKey: string;
      botId: string;
      boundSessionId: string | null;
      promptText: string;
      attachmentCount: number;
      configVersionAtAccept: number;
      expiresAt: number;
      reminderDelayMs?: number;
    }): { inserted: boolean; row: ImInboxRow } {
      const conn = ensureOpen();
      const inboxId = input.inboxId ?? randomUUID();
      const reminderDelayMs = Math.max(0, input.reminderDelayMs ?? 5 * 60_000);
      const attachmentCount = Math.max(0, input.attachmentCount);
      const tx = conn.transaction(() => {
        const existing = conn
          .prepare('SELECT * FROM im_inbox WHERE connection_id = ? AND idempotency_key = ?')
          .get(input.connectionId, input.idempotencyKey) as ImInboxRow | undefined;
        if (existing) {
          return { inserted: false, row: existing };
        }
        const now = Date.now();
        // Cancel any expired or mismatched-ownership awaiting rows before appending to this thread.
        conn
          .prepare(
            `UPDATE im_inbox
             SET status = 'cancelled', dispatch_after = 0,
                 error_code = 'AWAITING_INSTRUCTION_STALE',
                 error_message = 'Discarded stale uninstructed attachment batch.',
                 updated_at = ?
             WHERE connection_id = ? AND canonical_thread_key = ?
               AND status = 'awaiting_instruction'
               AND (
                 expires_at <= ?
                 OR principal_user_id <> ?
                 OR config_version_at_accept <> ?
                 OR COALESCE(session_id, '') <> COALESCE(?, '')
               )`,
          )
          .run(
            now,
            input.connectionId,
            input.canonicalThreadKey,
            now,
            input.principalUserId,
            input.configVersionAtAccept,
            input.boundSessionId,
          );
        // Anchor reminder timer and retention expiry to the latest attachment batch in this conversation.
        conn
          .prepare(
            `UPDATE im_inbox
             SET dispatch_after = 0, expires_at = ?, updated_at = ?
             WHERE connection_id = ? AND canonical_thread_key = ?
               AND status = 'awaiting_instruction'`,
          )
          .run(input.expiresAt, now, input.connectionId, input.canonicalThreadKey);
        const dispatchAfter = reminderDelayMs > 0 ? now + reminderDelayMs : 0;
        conn
          .prepare(
            `INSERT INTO im_inbox (
              inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
              reply_thread_ts, source_message_ts, external_user_id, principal_user_id, canonical_thread_key,
              bot_id, session_id, run_id, prompt_text, allow_slash_passthrough, coalesce_barrier,
              attachment_count, status, config_version_at_accept, attempt_count, lease_expires_at,
              engine_launched, dispatch_after, merged_into_inbox_id, merged_source_keys_json,
              error_code, error_message, expires_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0, ?, 'awaiting_instruction', ?, 0, NULL, 0, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            inboxId,
            input.connectionId,
            input.idempotencyKey,
            input.workspaceId,
            input.channelId,
            input.replyThreadTs,
            input.sourceMessageTs ?? null,
            input.externalUserId,
            input.principalUserId,
            input.canonicalThreadKey,
            input.botId,
            input.boundSessionId,
            input.promptText,
            attachmentCount,
            input.configVersionAtAccept,
            dispatchAfter,
            input.expiresAt,
            now,
            now,
          );
        const row = conn
          .prepare('SELECT * FROM im_inbox WHERE inbox_id = ?')
          .get(inboxId) as ImInboxRow;
        return { inserted: true, row };
      });
      return tx();
    },

    claimDueAwaitingInstructionReminders(
      activeConnectionIds: readonly string[],
      now = Date.now(),
    ): ImInboxRow[] {
      if (activeConnectionIds.length === 0) {
        return [];
      }
      const conn = ensureOpen();
      const placeholders = activeConnectionIds.map(() => '?').join(', ');
      return conn.transaction(() => {
        const due = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE status = 'awaiting_instruction'
               AND dispatch_after > 0
               AND dispatch_after <= ?
               AND expires_at > ?
               AND connection_id IN (${placeholders})
             ORDER BY created_at DESC, rowid DESC`,
          )
          .all(now, now, ...activeConnectionIds) as ImInboxRow[];
        if (due.length === 0) {
          return [];
        }
        const seenConversations = new Set<string>();
        const claimed: ImInboxRow[] = [];
        const clearStmt = conn.prepare(
          `UPDATE im_inbox
           SET dispatch_after = 0, updated_at = ?
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status = 'awaiting_instruction' AND dispatch_after > 0`,
        );
        for (const row of due) {
          const convKey = `${row.connection_id}:${row.canonical_thread_key}`;
          if (seenConversations.has(convKey)) {
            continue;
          }
          seenConversations.add(convKey);
          clearStmt.run(now, row.connection_id, row.canonical_thread_key);
          claimed.push({ ...row, dispatch_after: 0 });
        }
        return claimed;
      })();
    },

    insertInboxIdempotent(input: {
      inboxId?: string;
      connectionId: string;
      idempotencyKey: string;
      workspaceId: string;
      channelId: string;
      replyThreadTs: string | null;
      sourceMessageTs?: string | null;
      externalUserId: string;
      principalUserId: number;
      canonicalThreadKey: string;
      botId: string;
      sessionId?: string | null;
      boundSessionId?: string | null;
      promptText: string;
      attachmentCount?: number;
      absorbAwaitingInstructions?: boolean;
      allowSlashPassthrough?: boolean;
      coalesceBarrier?: boolean;
      configVersionAtAccept: number;
      expiresAt: number;
      debounceMs?: number;
      maxWaitMs?: number;
    }): { inserted: boolean; row: ImInboxRow; absorbedAwaitingCount: number } {
      const conn = ensureOpen();
      const inboxId = input.inboxId ?? randomUUID();
      const allowSlash = Boolean(input.allowSlashPassthrough);
      const isBarrier = Boolean(input.coalesceBarrier ?? allowSlash);
      const debounceMs = !isBarrier && (input.debounceMs ?? 0) > 0 ? input.debounceMs! : 0;
      const maxWaitMs = Math.max(debounceMs, input.maxWaitMs ?? 8000);
      const tx = conn.transaction(() => {
        const existing = conn
          .prepare('SELECT * FROM im_inbox WHERE connection_id = ? AND idempotency_key = ?')
          .get(input.connectionId, input.idempotencyKey) as ImInboxRow | undefined;
        if (existing) {
          return { inserted: false, row: existing, absorbedAwaitingCount: 0 };
        }
        const now = Date.now();
        let effectivePromptText = input.promptText;
        let effectiveAttachmentCount = Math.max(0, input.attachmentCount ?? 0);
        let mergedSourceKeysJson: string | null = null;
        const absorbedAwaiting: ImInboxRow[] = [];

        if (input.absorbAwaitingInstructions && !isBarrier) {
          const awaitingRows = conn
            .prepare(
              `SELECT * FROM im_inbox
               WHERE connection_id = ? AND canonical_thread_key = ?
                 AND status = 'awaiting_instruction'
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(input.connectionId, input.canonicalThreadKey) as ImInboxRow[];
          const expectedBoundSession = input.boundSessionId !== undefined
            ? input.boundSessionId
            : (input.sessionId ?? null);
          const cancelStaleStmt = conn.prepare(
            `UPDATE im_inbox
             SET status = 'cancelled', dispatch_after = 0,
                 error_code = 'AWAITING_INSTRUCTION_STALE',
                 error_message = 'Discarded stale uninstructed attachment batch.',
                 updated_at = ?
             WHERE inbox_id = ?`,
          );
          for (const candidate of awaitingRows) {
            if (
              candidate.expires_at > now
              && candidate.principal_user_id === input.principalUserId
              && candidate.config_version_at_accept === input.configVersionAtAccept
              && (
                (candidate.session_id ?? null) === expectedBoundSession
                || (candidate.session_id === null && expectedBoundSession !== null)
              )
            ) {
              absorbedAwaiting.push(candidate);
            } else {
              cancelStaleStmt.run(now, candidate.inbox_id);
            }
          }
          if (absorbedAwaiting.length > 0) {
            const combined = combineImInboxPrompts([
              ...absorbedAwaiting,
              { prompt_text: input.promptText, attachment_count: effectiveAttachmentCount },
            ]);
            effectivePromptText = combined.combinedPrompt;
            effectiveAttachmentCount = combined.totalAttachments;
            const orderedKeys = Array.from(new Set([
              ...absorbedAwaiting.flatMap((row) => collectImInboxSourceKeys(row, '[ImDatabase]')),
              ...(input.sourceMessageTs ? [input.sourceMessageTs] : []),
            ]));
            mergedSourceKeysJson = orderedKeys.length > 0 ? JSON.stringify(orderedKeys) : null;
          }
        }

        let dispatchAfter = 0;
        let trailingIds: string[] = [];
        if (debounceMs > 0) {
          const queued = conn
            .prepare(
              `SELECT inbox_id, principal_user_id, config_version_at_accept,
                      coalesce_barrier, expires_at, created_at, dispatch_after
               FROM im_inbox
               WHERE connection_id = ? AND canonical_thread_key = ?
                 AND status = 'queued'
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(input.connectionId, input.canonicalThreadKey) as Array<{
              inbox_id: string;
              principal_user_id: number;
              config_version_at_accept: number;
              coalesce_barrier: number;
              expires_at: number;
              created_at: number;
              dispatch_after: number;
            }>;
          const trailing: typeof queued = [];
          for (let i = queued.length - 1; i >= 0; i -= 1) {
            const candidate = queued[i]!;
            if (
              candidate.coalesce_barrier !== 0
              || candidate.principal_user_id !== input.principalUserId
              || candidate.config_version_at_accept !== input.configVersionAtAccept
              || candidate.expires_at <= now
              || candidate.dispatch_after <= now
            ) {
              break;
            }
            trailing.unshift(candidate);
          }
          if (trailing.length > 0) {
            const firstAt = trailing[0]!.created_at;
            const due = Math.min(firstAt + maxWaitMs, now + debounceMs);
            dispatchAfter = due > now ? due : 0;
            trailingIds = trailing.map((item) => item.inbox_id);
          } else {
            dispatchAfter = now + debounceMs;
          }
        }
        conn
          .prepare(
            `INSERT INTO im_inbox (
              inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
              reply_thread_ts, source_message_ts, external_user_id, principal_user_id, canonical_thread_key,
              bot_id, session_id, run_id, prompt_text, allow_slash_passthrough, coalesce_barrier,
              attachment_count, status, config_version_at_accept, attempt_count, lease_expires_at,
              engine_launched, dispatch_after, merged_into_inbox_id, merged_source_keys_json,
              error_code, error_message, expires_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'queued', ?, 0, NULL, 0, ?, NULL, ?, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            inboxId,
            input.connectionId,
            input.idempotencyKey,
            input.workspaceId,
            input.channelId,
            input.replyThreadTs,
            input.sourceMessageTs ?? null,
            input.externalUserId,
            input.principalUserId,
            input.canonicalThreadKey,
            input.botId,
            input.sessionId ?? null,
            effectivePromptText,
            allowSlash ? 1 : 0,
            isBarrier ? 1 : 0,
            effectiveAttachmentCount,
            input.configVersionAtAccept,
            dispatchAfter,
            mergedSourceKeysJson,
            input.expiresAt,
            now,
            now,
          );
        if (absorbedAwaiting.length > 0) {
          const mergeAwaitingStmt = conn.prepare(
            `UPDATE im_inbox
             SET status = 'merged', merged_into_inbox_id = ?, dispatch_after = 0,
                 lease_expires_at = NULL, updated_at = ?
             WHERE inbox_id = ?`,
          );
          const repointChildrenStmt = conn.prepare(
            `UPDATE im_inbox
             SET merged_into_inbox_id = ?, updated_at = ?
             WHERE merged_into_inbox_id = ?`,
          );
          for (const absorbed of absorbedAwaiting) {
            mergeAwaitingStmt.run(inboxId, now, absorbed.inbox_id);
            repointChildrenStmt.run(inboxId, now, absorbed.inbox_id);
          }
        }
        if (trailingIds.length > 0) {
          const placeholders = trailingIds.map(() => '?').join(', ');
          conn
            .prepare(
              `UPDATE im_inbox
               SET dispatch_after = ?, updated_at = ?
               WHERE inbox_id IN (${placeholders}) AND status = 'queued'`,
            )
            .run(dispatchAfter, now, ...trailingIds);
        }
        const row = conn
          .prepare('SELECT * FROM im_inbox WHERE inbox_id = ?')
          .get(inboxId) as ImInboxRow;
        return { inserted: true, row, absorbedAwaitingCount: absorbedAwaiting.length };
      });
      return tx();
    },

    clearPendingDispatchAfter(connectionId: string, canonicalThreadKey: string): number {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET dispatch_after = 0, updated_at = ?
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status = 'queued' AND dispatch_after > 0`,
        )
        .run(Date.now(), connectionId, canonicalThreadKey);
      return result.changes;
    },

    /**
     * Seals the current tail of unsettled plain messages in a conversation so a
     * synchronous control/barrier command (e.g. `/status`) prevents subsequent
     * plain messages from coalescing with or auto-interrupting earlier turns,
     * while immediately flushing any pending debounce timers on earlier rows.
     */
    sealConversationCoalesceBarrier(connectionId: string, canonicalThreadKey: string): number {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        const now = Date.now();
        const tail = conn
          .prepare(
            `SELECT inbox_id, coalesce_barrier FROM im_inbox
             WHERE connection_id = ? AND canonical_thread_key = ?
               AND status IN ('queued', 'dispatching', 'running')
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(connectionId, canonicalThreadKey) as { inbox_id: string; coalesce_barrier: number } | undefined;
        if (tail && tail.coalesce_barrier === 0) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET coalesce_barrier = 2, updated_at = ?
               WHERE inbox_id = ? AND coalesce_barrier = 0`,
            )
            .run(now, tail.inbox_id);
        }
        const flushed = conn
          .prepare(
            `UPDATE im_inbox
             SET dispatch_after = 0, updated_at = ?
             WHERE connection_id = ? AND canonical_thread_key = ?
               AND status = 'queued' AND dispatch_after > 0`,
          )
          .run(now, connectionId, canonicalThreadKey);
        return flushed.changes;
      });
      return tx();
    },

    hasLaterQueuedPlainMessage(
      connectionId: string,
      canonicalThreadKey: string,
      excludeInboxId: string,
      principalUserId: number,
      configVersion: number,
      now = Date.now(),
      options: { forBatchCoalesce?: boolean; maxMessages?: number; maxChars?: number } = {},
    ): ImInboxRow | null {
      const conn = ensureOpen();
      const refRow = conn
        .prepare(
          `SELECT rowid AS _rowid, created_at, prompt_text, coalesce_barrier, expires_at,
                  principal_user_id, config_version_at_accept
           FROM im_inbox WHERE inbox_id = ?`,
        )
        .get(excludeInboxId) as {
          _rowid: number;
          created_at: number;
          prompt_text: string | null;
          coalesce_barrier: number;
          expires_at: number;
          principal_user_id: number;
          config_version_at_accept: number;
        } | undefined;
      if (!refRow || refRow.coalesce_barrier !== 0) {
        return null;
      }
      // Inspect only the immediately following queued row so command, user,
      // config_version, and expiry barriers block both pre-launch coalescing
      // and automatic interruption across a barrier.
      const next = conn
        .prepare(
          `SELECT * FROM im_inbox
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status = 'queued'
             AND (created_at > ? OR (created_at = ? AND rowid > ?))
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(connectionId, canonicalThreadKey, refRow.created_at, refRow.created_at, refRow._rowid) as ImInboxRow | undefined;
      if (!next) {
        return null;
      }
      if (
        next.coalesce_barrier === 1
        || next.principal_user_id !== principalUserId
        || next.config_version_at_accept !== configVersion
        || next.expires_at <= now
      ) {
        return null;
      }
      if (options.forBatchCoalesce) {
        const mergedCountRow = conn
          .prepare('SELECT COUNT(*) AS c FROM im_inbox WHERE merged_into_inbox_id = ?')
          .get(excludeInboxId) as { c: number };
        const currentMessages = 1 + mergedCountRow.c;
        const currentChars = (refRow.prompt_text ?? '').length;
        const maxMessages = Math.max(1, options.maxMessages ?? 10);
        const maxChars = Math.max(1, options.maxChars ?? 16_000);
        if (
          !canCoalesceCandidate(
            refRow,
            next,
            currentMessages,
            currentChars,
            maxMessages,
            maxChars,
            now,
          )
        ) {
          return null;
        }
      }
      return next;
    },

    getNextPendingDispatchAfter(now = Date.now()): number | null {
      const row = ensureOpen()
        .prepare(
          `SELECT MIN(dispatch_after) AS next_at FROM im_inbox
           WHERE status IN ('queued', 'awaiting_instruction') AND dispatch_after > ?`,
        )
        .get(now) as { next_at: number | null };
      return row?.next_at ?? null;
    },

    getInboxByEvent(connectionId: string, key: string): {inbox_id:string} | undefined {
      return ensureOpen().prepare('SELECT inbox_id FROM im_inbox WHERE connection_id=? AND idempotency_key=?')
        .get(connectionId,key) as {inbox_id:string} | undefined;
    },

    getInboxById(inboxId: string): ImInboxRow | null {
      const row = ensureOpen()
        .prepare('SELECT * FROM im_inbox WHERE inbox_id = ?')
        .get(inboxId) as ImInboxRow | undefined;
      return row ?? null;
    },

    countPendingInboxForBot(botId: string): number {
      const row = ensureOpen()
        .prepare(`SELECT COUNT(*) as c FROM im_inbox WHERE bot_id = ? AND status = 'queued'`)
        .get(botId) as { c: number };
      return row.c;
    },

    listBotIdsWithQueuedInbox(now = Date.now()): string[] {
      const rows = ensureOpen()
        .prepare(
          `SELECT DISTINCT bot_id FROM im_inbox
           WHERE status = 'queued' AND dispatch_after <= ?`,
        )
        .all(now) as Array<{ bot_id: string }>;
      return rows.map((r) => r.bot_id);
    },

    claimNextQueuedInboxBatchForBot(
      botId: string,
      options: {
        leaseMs?: number;
        now?: number;
        maxMessages?: number;
        maxChars?: number;
        excludeConversations?: ReadonlyArray<{ connectionId: string; canonicalThreadKey: string }>;
        onMerged?: (mergedCount: number, lead: ImInboxRow) => void;
      } = {},
    ): ImInboxRow | null {
      const leaseMs = options.leaseMs ?? 60_000;
      const now = options.now ?? Date.now();
      const maxMessages = Math.max(1, options.maxMessages ?? 10);
      const maxChars = Math.max(1, options.maxChars ?? 16_000);
      const excluded = (options.excludeConversations ?? []).slice(0, 32);
      const excludeClause = excluded.length > 0
        ? `AND NOT (${excluded.map(() => '(connection_id = ? AND canonical_thread_key = ?)').join(' OR ')})`
        : '';
      const excludeParams = excluded.flatMap((c) => [c.connectionId, c.canonicalThreadKey]);
      let mergedCount = 0;
      const conn = ensureOpen();
      const tx = conn.transaction((targetBotId: string) => {
        const lead = conn
          .prepare(
            `SELECT rowid AS _rowid, * FROM im_inbox
             WHERE bot_id = ? AND status = 'queued' AND dispatch_after <= ?
             ${excludeClause}
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`,
          )
          .get(targetBotId, now, ...excludeParams) as (ImInboxRow & { _rowid: number }) | undefined;
        if (!lead) {
          return null;
        }

        const merged: ImInboxRow[] = [];
        let sealedAfterMerge = lead.coalesce_barrier;
        if (maxMessages > 1 && lead.coalesce_barrier === 0 && lead.expires_at > now) {
          const existingMergedRow = conn
            .prepare('SELECT COUNT(*) AS c FROM im_inbox WHERE merged_into_inbox_id = ?')
            .get(lead.inbox_id) as { c: number };
          const candidates = conn
            .prepare(
              `SELECT * FROM im_inbox
               WHERE bot_id = ? AND connection_id = ? AND canonical_thread_key = ?
                 AND status = 'queued' AND inbox_id <> ?
                 AND (created_at > ? OR (created_at = ? AND rowid > ?))
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(
              targetBotId,
              lead.connection_id,
              lead.canonical_thread_key,
              lead.inbox_id,
              lead.created_at,
              lead.created_at,
              lead._rowid,
            ) as ImInboxRow[];
          let totalChars = (lead.prompt_text ?? '').length;
          let currentMessages = 1 + existingMergedRow.c;
          for (const candidate of candidates) {
            if (
              !canCoalesceCandidate(
                lead,
                candidate,
                currentMessages,
                totalChars,
                maxMessages,
                maxChars,
                now,
              )
            ) {
              break;
            }
            const candidateLen = (candidate.prompt_text ?? '').length;
            const sepLen = candidateLen > 0 && totalChars > 0 ? 1 : 0;
            totalChars += sepLen + candidateLen;
            currentMessages += 1;
            merged.push(candidate);
            if (candidate.coalesce_barrier === 2) {
              sealedAfterMerge = 2;
              break;
            }
          }
        }

        if (merged.length === 0) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'dispatching', attempt_count = attempt_count + 1,
                   dispatch_after = 0, lease_expires_at = ?, updated_at = ?
               WHERE inbox_id = ?`,
            )
            .run(now + leaseMs, now, lead.inbox_id);
        } else {
          const sourceKeys = Array.from(new Set([
            ...collectImInboxSourceKeys(lead, '[ImDatabase]'),
            ...merged.flatMap((row) => collectImInboxSourceKeys(row, '[ImDatabase]')),
          ]));
          const { combinedPrompt, totalAttachments } = combineImInboxPrompts([lead, ...merged]);
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'dispatching', attempt_count = attempt_count + 1,
                   dispatch_after = 0, lease_expires_at = ?, prompt_text = ?,
                   attachment_count = ?, coalesce_barrier = ?, merged_source_keys_json = ?, updated_at = ?
               WHERE inbox_id = ?`,
            )
            .run(
              now + leaseMs,
              combinedPrompt,
              totalAttachments,
              sealedAfterMerge,
              sourceKeys.length > 0 ? JSON.stringify(sourceKeys) : null,
              now,
              lead.inbox_id,
            );
          const mergeStmt = conn.prepare(
            `UPDATE im_inbox
             SET status = 'merged', merged_into_inbox_id = ?, dispatch_after = 0,
                 lease_expires_at = NULL, updated_at = ?
             WHERE inbox_id = ?`,
          );
          const repointChildrenStmt = conn.prepare(
            `UPDATE im_inbox
             SET merged_into_inbox_id = ?, updated_at = ?
             WHERE merged_into_inbox_id = ?`,
          );
          for (const child of merged) {
            mergeStmt.run(lead.inbox_id, now, child.inbox_id);
            repointChildrenStmt.run(lead.inbox_id, now, child.inbox_id);
          }
          mergedCount = merged.length;
        }
        return conn
          .prepare('SELECT * FROM im_inbox WHERE inbox_id = ?')
          .get(lead.inbox_id) as ImInboxRow;
      });
      const result = tx(botId);
      if (result && mergedCount > 0) {
        options.onMerged?.(mergedCount, result);
      }
      return result;
    },

    claimNextQueuedInboxForBot(botId: string, leaseMs = 60_000): ImInboxRow | null {
      return this.claimNextQueuedInboxBatchForBot(botId, { leaseMs, maxMessages: 1 });
    },

    requeueInbox(inboxId: string, options: { restoreAttemptCount?: boolean } = {}): boolean {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET status = 'queued',
               run_id = NULL,
               dispatch_after = 0,
               lease_expires_at = NULL,
               attempt_count = CASE WHEN ? = 1 THEN MAX(0, attempt_count - 1) ELSE attempt_count END,
               updated_at = ?
           WHERE inbox_id = ? AND status IN ('dispatching', 'running') AND engine_launched = 0`,
        )
        .run(options.restoreAttemptCount ? 1 : 0, Date.now(), inboxId);
      return result.changes > 0;
    },

    requeueSupersededInbox(
      inboxId: string,
      options: { sealBarrier?: boolean; minRemainingTtlMs?: number } = {},
    ): boolean {
      const now = Date.now();
      const minExpiresAt = now + Math.max(0, options.minRemainingTtlMs ?? 60_000);
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET status = 'queued',
               engine_launched = 0,
               run_id = NULL,
               dispatch_after = 0,
               lease_expires_at = NULL,
               coalesce_barrier = CASE WHEN ? = 1 AND coalesce_barrier = 0 THEN 2 ELSE coalesce_barrier END,
               expires_at = CASE WHEN expires_at < ? THEN ? ELSE expires_at END,
               updated_at = ?
           WHERE inbox_id = ? AND status IN ('dispatching', 'running')`,
        )
        .run(options.sealBarrier ? 1 : 0, minExpiresAt, minExpiresAt, now, inboxId);
      return result.changes > 0;
    },

    setInboxSessionId(inboxId: string, sessionId: string): boolean {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET session_id = ?, updated_at = ?
           WHERE inbox_id = ? AND status IN ('dispatching', 'running')`,
        )
        .run(sessionId, Date.now(), inboxId);
      return result.changes > 0;
    },

    setInboxRunId(inboxId: string, runId: string): boolean {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET run_id = ?, status = 'running', updated_at = ?
           WHERE inbox_id = ? AND status = 'dispatching' AND engine_launched = 0`,
        )
        .run(runId, Date.now(), inboxId);
      return result.changes > 0;
    },

    markInboxEngineLaunched(inboxId: string): boolean {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET engine_launched = 1, status = 'running', updated_at = ?
           WHERE inbox_id = ? AND status IN ('dispatching', 'running') AND engine_launched = 0`,
        )
        .run(Date.now(), inboxId);
      return result.changes > 0;
    },

    markInboxTerminal(
      inboxId: string,
      status: 'completed' | 'failed' | 'cancelled' | 'superseded' | 'needs_reconciliation',
      errorCode: string | null = null,
      errorMessage: string | null = null,
    ): boolean {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET status = ?, dispatch_after = 0, lease_expires_at = NULL, error_code = ?, error_message = ?, updated_at = ?
           WHERE inbox_id = ? AND status IN ('awaiting_instruction', 'queued', 'dispatching', 'running')`,
        )
        .run(status, errorCode, errorMessage, Date.now(), inboxId);
      return result.changes > 0;
    },

    findActiveRunningInbox(connectionId: string, canonicalThreadKey: string): ImInboxRow | null {
      const row = ensureOpen()
        .prepare(
          `SELECT * FROM im_inbox
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status IN ('dispatching', 'running')
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(connectionId, canonicalThreadKey) as ImInboxRow | undefined;
      return row ?? null;
    },

    hasUnsettledInboxForConversation(
      connectionId: string,
      canonicalThreadKey: string,
      now = Date.now(),
    ): boolean {
      const row = ensureOpen()
        .prepare(
          `SELECT 1 AS ok FROM im_inbox
           WHERE connection_id = ? AND canonical_thread_key = ?
             AND status IN ('queued', 'dispatching', 'running')
             AND (engine_launched = 1 OR expires_at > ?)
           LIMIT 1`,
        )
        .get(connectionId, canonicalThreadKey, now) as { ok: number } | undefined;
      return Boolean(row);
    },

    cancelQueuedInboxForConversation(
      connectionId: string,
      canonicalThreadKey: string,
      reason: string,
    ): ImInboxRow[] {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        const rows = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE connection_id = ? AND canonical_thread_key = ?
               AND status = 'queued'`,
          )
          .all(connectionId, canonicalThreadKey) as ImInboxRow[];
        if (rows.length > 0) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'cancelled', error_code = 'CANCELLED_BY_STOP', error_message = ?, updated_at = ?
               WHERE connection_id = ? AND canonical_thread_key = ?
                 AND status = 'queued'`,
            )
            .run(reason, Date.now(), connectionId, canonicalThreadKey);
        }
        return rows;
      });
      return tx();
    },

    cancelUnlaunchedInboxByBotId(botId: string, reason: string): number {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET status = 'cancelled', dispatch_after = 0, error_code = 'BOT_DEACTIVATED', error_message = ?, updated_at = ?
           WHERE bot_id = ? AND engine_launched = 0 AND status IN ('queued', 'dispatching', 'running', 'awaiting_instruction')`,
        )
        .run(reason, Date.now(), botId);
      return result.changes;
    },

    listRecentInboxByConnection(connectionId: string, limit = 50): ImInboxRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_inbox WHERE connection_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(connectionId, limit) as ImInboxRow[];
    },

    recoverAfterRestart(now = Date.now()): {
      requeued: ImInboxRow[];
      expiredCancelled: ImInboxRow[];
      needsReconciliation: ImInboxRow[];
    } {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        conn
          .prepare(
            `UPDATE im_inbox
             SET status = 'cancelled', dispatch_after = 0, lease_expires_at = NULL,
                 error_code = 'INBOX_EXPIRED', error_message = 'Uninstructed attachment batch expired after restart.',
                 updated_at = ?
             WHERE status = 'awaiting_instruction' AND expires_at <= ?`,
          )
          .run(now, now);
        const expired = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE status IN ('queued', 'dispatching', 'running')
               AND engine_launched = 0 AND expires_at <= ?`,
          )
          .all(now) as ImInboxRow[];
        for (const row of expired) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'cancelled', dispatch_after = 0, run_id = NULL, lease_expires_at = NULL,
                   error_code = 'INBOX_EXPIRED', error_message = 'Message expired before execution after restart.',
                   updated_at = ?
               WHERE inbox_id = ?`,
            )
            .run(now, row.inbox_id);
        }

        const requeued = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE status IN ('dispatching', 'running') AND engine_launched = 0 AND expires_at > ?`,
          )
          .all(now) as ImInboxRow[];
        for (const row of requeued) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'queued', run_id = NULL, dispatch_after = 0, lease_expires_at = NULL, updated_at = ?
               WHERE inbox_id = ?`,
            )
            .run(now, row.inbox_id);
        }

        const needsReconciliation = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE status IN ('dispatching', 'running') AND engine_launched = 1`,
          )
          .all() as ImInboxRow[];
        for (const row of needsReconciliation) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'needs_reconciliation', lease_expires_at = NULL,
                   error_code = 'PROCESS_RESTARTED_MID_RUN',
                   error_message = 'CloudCLI restarted while this turn was in progress; verify outcome in CloudCLI before retrying.',
                   updated_at = ?
               WHERE inbox_id = ?`,
            )
            .run(now, row.inbox_id);
        }

        // Platforms whose mid-send crashes cannot safely replay move to `uncertain` instead of `pending`.
        const uncertainPlatforms = listImPlatformsWithCapability('uncertainOnMidSendCrash');
        if (uncertainPlatforms.length > 0) {
          const placeholders = uncertainPlatforms.map(() => '?').join(', ');
          conn.prepare(`UPDATE im_outbox SET status='uncertain', last_error='发送时进程退出，需核对。', updated_at=?
            WHERE status='sending' AND (segment_key LIKE 'tool:file:%' OR connection_id IN (SELECT connection_id FROM im_connections WHERE platform IN (${placeholders})))`).run(now, ...uncertainPlatforms);
        } else {
          conn.prepare(`UPDATE im_outbox SET status='uncertain', last_error='发送时进程退出，需核对。', updated_at=?
            WHERE status='sending' AND segment_key LIKE 'tool:file:%'`).run(now);
        }
        // Preserve retry policy for remaining in-flight sends.
        conn
          .prepare(`UPDATE im_outbox SET status = 'pending', updated_at = ? WHERE status = 'sending'`)
          .run(now);

        return { requeued, expiredCancelled: expired, needsReconciliation };
      });
      return tx();
    },

    // --- Outbox ---
    /** Store the private bytes and their delivery together, without exposing file paths in the outbox. */
    enqueueToolDelivery(inbox: ImInboxRow, runId: string, markdown: string, snapshot?: string): void {
      const id = randomUUID();
      ensureOpen().transaction(() => {
        if (snapshot) this.sdkStateSet('conn:' + inbox.connection_id + ':im-out', id, snapshot, null);
        this.enqueueOutboxIdempotent({
          outboxId: id,
          inboxId: inbox.inbox_id,
          connectionId: inbox.connection_id,
          runId,
          segmentKey: (snapshot ? 'tool:file:' : 'tool:text:') + id,
          channelId: inbox.channel_id,
          threadTs: inbox.reply_thread_ts,
          externalUserId: inbox.external_user_id,
          principalUserId: inbox.principal_user_id,
          contentMarkdown: markdown,
        });
      })();
    },


    getOutboxById(outboxId: string): ImOutboxRow | null {
      const row = ensureOpen()
        .prepare('SELECT * FROM im_outbox WHERE outbox_id = ?')
        .get(outboxId) as ImOutboxRow | undefined;
      return row ?? null;
    },

    enqueueOutboxIdempotent(input: {
      outboxId?: string;
      nextRetryAt?: number;
      inboxId: string;
      connectionId: string;
      runId?: string | null;
      segmentKey: string;
      channelId: string;
      threadTs: string | null;
      targetMessageTs?: string | null;
      externalUserId?: string | null;
      principalUserId?: number | null;
      contentMarkdown: string;
    }): { inserted: boolean; row: ImOutboxRow } {
      const conn = ensureOpen();
      const outboxId = input.outboxId ?? randomUUID();
      const now = Date.now();
      const result = conn
        .prepare(
          `INSERT OR IGNORE INTO im_outbox (
            outbox_id, inbox_id, connection_id, run_id, segment_key,
            channel_id, thread_ts, target_message_ts, external_user_id, principal_user_id,
            content_markdown, status, attempt_count, next_retry_at, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)`,
        )
        .run(
          outboxId,
          input.inboxId,
          input.connectionId,
          input.runId ?? null,
          input.segmentKey,
          input.channelId,
          input.threadTs,
          input.targetMessageTs ?? null,
          input.externalUserId ?? null,
          input.principalUserId ?? null,
          input.contentMarkdown,
          input.nextRetryAt ?? 0,
          now,
          now,
        );
      const row = conn
        .prepare('SELECT * FROM im_outbox WHERE inbox_id = ? AND segment_key = ?')
        .get(input.inboxId, input.segmentKey) as ImOutboxRow;
      return { inserted: result.changes > 0, row };
    },

    /**
     * Atomically marks an `im_inbox` row terminal AND inserts all final `im_outbox`
     * segments in one SQLite transaction so a crash cannot leave a completed turn
     * without its queued reply segments (P2-1).
     */
    completeInboxWithOutbox(input: {
      inboxId: string;
      status: 'completed' | 'failed' | 'cancelled' | 'needs_reconciliation';
      errorCode?: string | null;
      errorMessage?: string | null;
      outboxItems: Array<{
        outboxId?: string;
        connectionId: string;
        runId?: string | null;
        segmentKey: string;
        channelId: string;
        threadTs: string | null;
        targetMessageTs?: string | null;
        externalUserId?: string | null;
        principalUserId?: number | null;
        contentMarkdown: string;
      }>;
    }): boolean {
      const conn = ensureOpen();
      const now = Date.now();
      const tx = conn.transaction(() => {
        const updated = conn
          .prepare(
            `UPDATE im_inbox
             SET status = ?, dispatch_after = 0, lease_expires_at = NULL, error_code = ?, error_message = ?, updated_at = ?
             WHERE inbox_id = ? AND status IN ('queued', 'dispatching', 'running')`,
          )
          .run(input.status, input.errorCode ?? null, input.errorMessage ?? null, now, input.inboxId);
        if (updated.changes === 0) {
          return false;
        }

        const insertStmt = conn.prepare(
          `INSERT OR IGNORE INTO im_outbox (
            outbox_id, inbox_id, connection_id, run_id, segment_key,
            channel_id, thread_ts, target_message_ts, external_user_id, principal_user_id,
            content_markdown, status, attempt_count, next_retry_at, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, NULL, ?, ?)`,
        );

        for (const item of input.outboxItems) {
          insertStmt.run(
            item.outboxId ?? randomUUID(),
            input.inboxId,
            item.connectionId,
            item.runId ?? null,
            item.segmentKey,
            item.channelId,
            item.threadTs,
            item.targetMessageTs ?? null,
            item.externalUserId ?? null,
            item.principalUserId ?? null,
            item.contentMarkdown,
            now,
            now,
          );
        }
        return true;
      });
      return tx();
    },

    listConnectionIdsWithDueOutbox(now = Date.now()): string[] {
      const rows = ensureOpen()
        .prepare(
          `SELECT DISTINCT o.connection_id FROM im_outbox o
           WHERE o.status = 'pending'
             AND o.next_retry_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM im_outbox prev
               WHERE prev.inbox_id = o.inbox_id
                 AND prev.rowid < o.rowid
                 AND (
                   prev.status IN ('pending', 'sending', 'uncertain')
                   OR (o.segment_key LIKE 'final:%' AND prev.segment_key LIKE 'final:%' AND prev.status = 'failed_permanent')
                 )
             )
           ORDER BY o.created_at ASC, o.rowid ASC`,
        )
        .all(now) as Array<{ connection_id: string }>;
      return rows.map((row) => row.connection_id);
    },

    claimDueOutbox(limit = 10, now = Date.now(), connectionId?: string): ImOutboxRow[] {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        // Enforce strict per-inbox head-of-line ordering (P2-3): never claim a later
        // segment while an earlier segment for the same `inbox_id` is still pending/sending,
        // and never claim a later `final:*` segment after an earlier `final:*` failed permanently.
        const connectionClause = connectionId ? 'AND o.connection_id = ?' : '';
        const params = connectionId ? [now, connectionId, limit] : [now, limit];
        const candidates = conn
          .prepare(
            `SELECT o.* FROM im_outbox o
             WHERE o.status = 'pending'
               AND o.next_retry_at <= ?
               ${connectionClause}
               AND NOT EXISTS (
                 SELECT 1 FROM im_outbox prev
                 WHERE prev.inbox_id = o.inbox_id
                   AND prev.rowid < o.rowid
                   AND (
                     prev.status IN ('pending', 'sending', 'uncertain')
                     OR (o.segment_key LIKE 'final:%' AND prev.segment_key LIKE 'final:%' AND prev.status = 'failed_permanent')
                   )
               )
             ORDER BY o.created_at ASC, o.rowid ASC
             LIMIT ?`,
          )
          .all(...params) as ImOutboxRow[];

        const claimed: ImOutboxRow[] = [];
        const seenInboxIds = new Set<string>();
        for (const row of candidates) {
          if (seenInboxIds.has(row.inbox_id)) {
            continue;
          }
          seenInboxIds.add(row.inbox_id);
          conn
            .prepare(
              `UPDATE im_outbox
               SET status = 'sending', attempt_count = attempt_count + 1, updated_at = ?
               WHERE outbox_id = ?`,
            )
            .run(now, row.outbox_id);
          claimed.push({ ...row, status: 'sending' as const, attempt_count: row.attempt_count + 1 });
        }
        return claimed;
      });
      return tx();
    },

    cancelOutboxItem(outboxId: string, reason: string): void {
      ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'cancelled', last_error = ?, updated_at = ?
           WHERE outbox_id = ?`,
        )
        .run(reason, Date.now(), outboxId);
    },

    markOutboxSent(outboxId: string, sentMessageTs?: string | null): void {
      ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'sent', target_message_ts = COALESCE(?, target_message_ts),
               last_error = NULL, updated_at = ?
           WHERE outbox_id = ?`,
        )
        .run(sentMessageTs ?? null, Date.now(), outboxId);
    },

    scheduleOutboxRetry(
      outboxId: string,
      nextRetryAt: number,
      lastError: string,
      clearTargetMessageTs = false,
      options: { decrementAttemptCount?: boolean } = {},
    ): void {
      ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'pending', next_retry_at = ?, last_error = ?,
               target_message_ts = CASE WHEN ? = 1 THEN NULL ELSE target_message_ts END,
               attempt_count = CASE WHEN ? = 1 THEN MAX(0, attempt_count - 1) ELSE attempt_count END,
               updated_at = ?
           WHERE outbox_id = ?`,
        )
        .run(
          nextRetryAt,
          lastError,
          clearTargetMessageTs ? 1 : 0,
          options.decrementAttemptCount ? 1 : 0,
          Date.now(),
          outboxId,
        );
    },

    markOutboxUncertain(outboxId: string, reason: string): void {
      ensureOpen().prepare("UPDATE im_outbox SET status='uncertain',last_error=?,updated_at=? WHERE outbox_id=? AND status='sending'")
        .run(reason, Date.now(), outboxId);
    },

    markOutboxFailedPermanent(
      outboxId: string,
      lastError: string,
    ): { cancelledRemainingCount: number; segmentKey: string | null } {
      const conn = ensureOpen();
      const now = Date.now();
      const tx = conn.transaction(() => {
        const failed = conn
          .prepare(
            `SELECT rowid AS _rowid, inbox_id, segment_key FROM im_outbox
             WHERE outbox_id = ? AND status IN ('pending', 'sending')`,
          )
          .get(outboxId) as { _rowid: number; inbox_id: string; segment_key: string } | undefined;
        if (!failed) {
          return { cancelledRemainingCount: 0, segmentKey: null };
        }
        conn
          .prepare(
            `UPDATE im_outbox
             SET status = 'failed_permanent', last_error = ?, updated_at = ?
             WHERE outbox_id = ? AND status IN ('pending', 'sending')`,
          )
          .run(lastError, now, outboxId);
        let cancelledRemainingCount = 0;
        if (failed.segment_key.startsWith('final:')) {
          const cascaded = conn
            .prepare(
              `UPDATE im_outbox
               SET status = 'cancelled', last_error = 'Earlier reply segment failed permanently.', updated_at = ?
               WHERE inbox_id = ? AND rowid > ? AND segment_key LIKE 'final:%' AND status = 'pending'`,
            )
            .run(now, failed.inbox_id, failed._rowid);
          cancelledRemainingCount = cascaded.changes;
        }
        return { cancelledRemainingCount, segmentKey: failed.segment_key };
      });
      return tx();
    },

    cancelPendingOutboxByConnectionIds(connectionIds: string[], reason: string): number {
      if (connectionIds.length === 0) {
        return 0;
      }
      const placeholders = connectionIds.map(() => '?').join(', ');
      const result = ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'cancelled', last_error = ?, updated_at = ?
           WHERE connection_id IN (${placeholders}) AND status IN ('pending', 'sending')`,
        )
        .run(reason, Date.now(), ...connectionIds);
      return result.changes;
    },

    listOutboxByInboxId(inboxId: string): ImOutboxRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_outbox WHERE inbox_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(inboxId) as ImOutboxRow[];
    },

    // --- V1b Reconciliation, Failed Outbox Review & Retention Cleanup ---
    listIssuesByConnectionId(
      connectionId: string,
      limit = 30,
    ): { reconciliationInbox: ImInboxRow[]; failedOutbox: ImOutboxRow[] } {
      const conn = ensureOpen();
      const reconciliationInbox = conn
        .prepare(
          `SELECT * FROM im_inbox
           WHERE connection_id = ? AND status = 'needs_reconciliation'
           ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(connectionId, limit) as ImInboxRow[];
      const failedOutbox = conn
        .prepare(
          `SELECT * FROM im_outbox
           WHERE connection_id = ? AND status IN ('failed_permanent','uncertain')
           ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(connectionId, limit) as ImOutboxRow[];
      return { reconciliationInbox, failedOutbox };
    },

    acknowledgeReconciliationInbox(connectionId: string, inboxId: string): ImInboxRow | null {
      const conn = ensureOpen();
      const now = Date.now();
      const result = conn
        .prepare(
          `UPDATE im_inbox
           SET status = 'cancelled', error_code = 'RECONCILED_BY_ADMIN',
               error_message = COALESCE(error_message, 'Acknowledged and archived by administrator.'),
               updated_at = ?
           WHERE connection_id = ? AND inbox_id = ? AND status = 'needs_reconciliation'`,
        )
        .run(now, connectionId, inboxId);
      if (result.changes === 0) {
        return null;
      }
      return this.getInboxById(inboxId);
    },

    acknowledgeFailedOutbox(connectionId: string, outboxId: string): boolean {
      // Acknowledging means discard the ambiguous reply, never release the remainder of a fragmented answer.
      const db = ensureOpen();
      const now = Date.now();
      const tx = db.transaction(() => {
        const uncertain = db.prepare("SELECT inbox_id FROM im_outbox WHERE connection_id=? AND outbox_id=? AND status='uncertain'")
          .get(connectionId, outboxId) as { inbox_id: string } | undefined;
        if (uncertain) {
          db.prepare("UPDATE im_outbox SET status='cancelled',updated_at=? WHERE connection_id=? AND inbox_id=? AND status IN ('pending','uncertain')")
            .run(now, connectionId, uncertain.inbox_id);
          return true;
        }
        const failed = db
          .prepare(
            `SELECT rowid AS _rowid, inbox_id, segment_key FROM im_outbox
             WHERE connection_id = ? AND outbox_id = ? AND status = 'failed_permanent'`,
          )
          .get(connectionId, outboxId) as { _rowid: number; inbox_id: string; segment_key: string } | undefined;
        if (!failed) {
          return false;
        }
        db.prepare(
          `UPDATE im_outbox
           SET status = 'cancelled', updated_at = ?
           WHERE connection_id = ? AND outbox_id = ? AND status = 'failed_permanent'`,
        ).run(now, connectionId, outboxId);
        if (failed.segment_key.startsWith('final:')) {
          db.prepare(
            `UPDATE im_outbox
             SET status = 'cancelled', last_error = 'Earlier reply segment failed permanently.', updated_at = ?
             WHERE connection_id = ? AND inbox_id = ? AND rowid > ? AND segment_key LIKE 'final:%' AND status = 'pending'`,
          ).run(now, connectionId, failed.inbox_id, failed._rowid);
        }
        return true;
      });
      return tx();
    },

    purgeRetentionData(
      now = Date.now(),
      options: { contentRetentionMs?: number; metadataRetentionMs?: number } = {},
    ): {
      redactedInboxCount: number;
      redactedOutboxCount: number;
      deletedInboxCount: number;
      deletedOutboxCount: number;
    } {
      const contentRetentionMs = options.contentRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
      const metadataRetentionMs = options.metadataRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
      const contentCutoff = now - contentRetentionMs;
      const metadataCutoff = now - metadataRetentionMs;
      const conn = ensureOpen();

      const tx = conn.transaction(() => {
        // Drop derived attachment references and private outbound snapshots only after delivery.
        // Merged child rows keep their original `source_message_ts`, so protect them while their parent is still live.
        conn.prepare(`DELETE FROM im_sdk_state AS s WHERE updated_at <= ? AND (
          (namespace GLOB 'conn:*:in-media' AND NOT EXISTS (
            SELECT 1 FROM im_inbox i
            LEFT JOIN im_inbox p ON p.inbox_id = i.merged_into_inbox_id
            WHERE 'conn:' || i.connection_id || ':in-media' = s.namespace
              AND i.source_message_ts = s.state_key
              AND (
                i.status NOT IN ('completed','failed','cancelled','superseded','merged')
                OR (i.status = 'merged' AND p.inbox_id IS NOT NULL AND p.status NOT IN ('completed','failed','cancelled','superseded','merged'))
              )))
          OR (namespace GLOB 'conn:*:im-out' AND NOT EXISTS (
            SELECT 1 FROM im_outbox o WHERE o.outbox_id = s.state_key AND o.status NOT IN ('sent','cancelled')))
        )`).run(contentCutoff);
        const redactedInbox = conn
          .prepare(
            `UPDATE im_inbox
             SET prompt_text = NULL
             WHERE (
               status IN ('completed', 'failed', 'cancelled', 'superseded')
               OR (status = 'merged' AND NOT EXISTS (
                 SELECT 1 FROM im_inbox p
                 WHERE p.inbox_id = im_inbox.merged_into_inbox_id
                   AND p.status NOT IN ('completed', 'failed', 'cancelled', 'superseded')
               ))
             )
               AND prompt_text IS NOT NULL
               AND updated_at <= ?`,
          )
          .run(contentCutoff);

        const redactedOutbox = conn
          .prepare(
            `UPDATE im_outbox
             SET content_markdown = ''
             WHERE status IN ('sent', 'cancelled')
               AND content_markdown <> ''
               AND updated_at <= ?`,
          )
          .run(contentCutoff);

        const deletedOutbox = conn
          .prepare(
            `DELETE FROM im_outbox
             WHERE status IN ('sent', 'cancelled')
               AND updated_at <= ?`,
          )
          .run(metadataCutoff);

        const deletedInbox = conn
          .prepare(
            `DELETE FROM im_inbox
             WHERE (
               status IN ('completed', 'failed', 'cancelled', 'superseded')
               OR (status = 'merged' AND NOT EXISTS (
                 SELECT 1 FROM im_inbox p
                 WHERE p.inbox_id = im_inbox.merged_into_inbox_id
                   AND p.status NOT IN ('completed', 'failed', 'cancelled', 'superseded')
               ))
             )
               AND updated_at <= ?`,
          )
          .run(metadataCutoff);

        return {
          redactedInboxCount: redactedInbox.changes,
          redactedOutboxCount: redactedOutbox.changes,
          deletedInboxCount: deletedInbox.changes,
          deletedOutboxCount: deletedOutbox.changes,
        };
      });
      return tx();
    },

    // --- Operational Metrics Snapshots & Hourly Counters ---
    getActiveQueueSnapshots(connectionIds?: ReadonlyArray<string>): {
      inboxByPair: Map<string, ImInboxQueueSnapshot>;
      outboxByConnection: Map<string, ImOutboxQueueSnapshot>;
    } {
      const inboxByPair = new Map<string, ImInboxQueueSnapshot>();
      const outboxByConnection = new Map<string, ImOutboxQueueSnapshot>();
      if (connectionIds && connectionIds.length === 0) {
        return { inboxByPair, outboxByConnection };
      }
      const conn = ensureOpen();
      const hasFilter = Boolean(connectionIds && connectionIds.length > 0);
      const placeholders = hasFilter ? connectionIds!.map(() => '?').join(', ') : '';
      const filterArgs = hasFilter ? [...connectionIds!] : [];
      const inboxRows = conn
        .prepare(
          `SELECT connection_id, bot_id, status, COUNT(*) AS c
           FROM im_inbox
           WHERE status IN ('queued', 'awaiting_instruction', 'dispatching', 'running', 'needs_reconciliation')
             ${hasFilter ? `AND connection_id IN (${placeholders})` : ''}
           GROUP BY connection_id, bot_id, status`,
        )
        .all(...filterArgs) as Array<{ connection_id: string; bot_id: string; status: string; c: number }>;

      for (const row of inboxRows) {
        const key = `${row.connection_id}\0${row.bot_id}`;
        let snap = inboxByPair.get(key);
        if (!snap) {
          snap = { queued: 0, awaitingInstruction: 0, dispatching: 0, running: 0, needsReconciliation: 0 };
          inboxByPair.set(key, snap);
        }
        if (row.status === 'queued') snap.queued += row.c;
        else if (row.status === 'awaiting_instruction') snap.awaitingInstruction += row.c;
        else if (row.status === 'dispatching') snap.dispatching += row.c;
        else if (row.status === 'running') snap.running += row.c;
        else if (row.status === 'needs_reconciliation') snap.needsReconciliation += row.c;
      }

      const outboxRows = conn
        .prepare(
          `SELECT connection_id, status, COUNT(*) AS c
           FROM im_outbox
           WHERE status IN ('pending', 'sending', 'uncertain', 'failed_permanent')
             ${hasFilter ? `AND connection_id IN (${placeholders})` : ''}
           GROUP BY connection_id, status`,
        )
        .all(...filterArgs) as Array<{ connection_id: string; status: string; c: number }>;

      for (const row of outboxRows) {
        let snap = outboxByConnection.get(row.connection_id);
        if (!snap) {
          snap = { pending: 0, sending: 0, uncertain: 0, failedPermanent: 0 };
          outboxByConnection.set(row.connection_id, snap);
        }
        if (row.status === 'pending') snap.pending += row.c;
        else if (row.status === 'sending') snap.sending += row.c;
        else if (row.status === 'uncertain') snap.uncertain += row.c;
        else if (row.status === 'failed_permanent') snap.failedPermanent += row.c;
      }

      return { inboxByPair, outboxByConnection };
    },

    upsertMetricsHourlyDeltas(deltas: ReadonlyArray<ImMetricsHourlyDelta>, now = Date.now()): void {
      if (deltas.length === 0) {
        return;
      }
      const conn = ensureOpen();
      const stmt = conn.prepare(
        `INSERT INTO im_metrics_hourly (
          hour_utc, connection_id, bot_id,
          inbox_accepted, inbox_merged, turns_started, turns_completed, turns_failed,
          superseded_terminal, superseded_requeued, coalesce_bounced, fairness_skipped,
          outbox_attempts, outbox_sent, outbox_rate_limited, outbox_retries,
          outbox_failed_permanent, outbox_uncertain, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(hour_utc, connection_id, bot_id) DO UPDATE SET
          inbox_accepted = inbox_accepted + excluded.inbox_accepted,
          inbox_merged = inbox_merged + excluded.inbox_merged,
          turns_started = turns_started + excluded.turns_started,
          turns_completed = turns_completed + excluded.turns_completed,
          turns_failed = turns_failed + excluded.turns_failed,
          superseded_terminal = superseded_terminal + excluded.superseded_terminal,
          superseded_requeued = superseded_requeued + excluded.superseded_requeued,
          coalesce_bounced = coalesce_bounced + excluded.coalesce_bounced,
          fairness_skipped = fairness_skipped + excluded.fairness_skipped,
          outbox_attempts = outbox_attempts + excluded.outbox_attempts,
          outbox_sent = outbox_sent + excluded.outbox_sent,
          outbox_rate_limited = outbox_rate_limited + excluded.outbox_rate_limited,
          outbox_retries = outbox_retries + excluded.outbox_retries,
          outbox_failed_permanent = outbox_failed_permanent + excluded.outbox_failed_permanent,
          outbox_uncertain = outbox_uncertain + excluded.outbox_uncertain,
          updated_at = excluded.updated_at`,
      );
      const tx = conn.transaction(() => {
        for (const delta of deltas) {
          stmt.run(
            delta.hourUtc,
            delta.connectionId,
            delta.botId,
            delta.inboxAccepted,
            delta.inboxMerged,
            delta.turnsStarted,
            delta.turnsCompleted,
            delta.turnsFailed,
            delta.supersededTerminal,
            delta.supersededRequeued,
            delta.coalesceBounced,
            delta.fairnessSkipped,
            delta.outboxAttempts,
            delta.outboxSent,
            delta.outboxRateLimited,
            delta.outboxRetries,
            delta.outboxFailedPermanent,
            delta.outboxUncertain,
            now,
          );
        }
      });
      tx();
    },

    queryMetricsHourlySince(cutoffHourUtc: string, connectionIds?: ReadonlyArray<string>): ImMetricsHourlyDelta[] {
      if (connectionIds && connectionIds.length === 0) {
        return [];
      }
      const conn = ensureOpen();
      const hasFilter = Boolean(connectionIds && connectionIds.length > 0);
      const placeholders = hasFilter ? connectionIds!.map(() => '?').join(', ') : '';
      const rows = conn
        .prepare(
          `SELECT hour_utc, connection_id, bot_id,
                  inbox_accepted, inbox_merged, turns_started, turns_completed, turns_failed,
                  superseded_terminal, superseded_requeued, coalesce_bounced, fairness_skipped,
                  outbox_attempts, outbox_sent, outbox_rate_limited, outbox_retries,
                  outbox_failed_permanent, outbox_uncertain
           FROM im_metrics_hourly
           WHERE hour_utc >= ?
             ${hasFilter ? `AND connection_id IN (${placeholders})` : ''}`,
        )
        .all(cutoffHourUtc, ...(hasFilter ? connectionIds! : [])) as Array<{
          hour_utc: string;
          connection_id: string;
          bot_id: string;
          inbox_accepted: number;
          inbox_merged: number;
          turns_started: number;
          turns_completed: number;
          turns_failed: number;
          superseded_terminal: number;
          superseded_requeued: number;
          coalesce_bounced: number;
          fairness_skipped: number;
          outbox_attempts: number;
          outbox_sent: number;
          outbox_rate_limited: number;
          outbox_retries: number;
          outbox_failed_permanent: number;
          outbox_uncertain: number;
        }>;
      return rows.map((row) => ({
        hourUtc: row.hour_utc,
        connectionId: row.connection_id,
        botId: row.bot_id,
        inboxAccepted: row.inbox_accepted,
        inboxMerged: row.inbox_merged,
        turnsStarted: row.turns_started,
        turnsCompleted: row.turns_completed,
        turnsFailed: row.turns_failed,
        supersededTerminal: row.superseded_terminal,
        supersededRequeued: row.superseded_requeued,
        coalesceBounced: row.coalesce_bounced,
        fairnessSkipped: row.fairness_skipped,
        outboxAttempts: row.outbox_attempts,
        outboxSent: row.outbox_sent,
        outboxRateLimited: row.outbox_rate_limited,
        outboxRetries: row.outbox_retries,
        outboxFailedPermanent: row.outbox_failed_permanent,
        outboxUncertain: row.outbox_uncertain,
      }));
    },

    purgeMetricsHourlyBefore(cutoffHourUtc: string): number {
      return ensureOpen()
        .prepare('DELETE FROM im_metrics_hourly WHERE hour_utc < ?')
        .run(cutoffHourUtc).changes;
    },

    // --- SDK State (`im_sdk_state`) ---
    sdkStateGet(namespace: string, key: string, now = Date.now()): string | null {
      const conn = ensureOpen();
      const row = conn
        .prepare('SELECT state_value, expires_at FROM im_sdk_state WHERE namespace = ? AND state_key = ?')
        .get(namespace, key) as { state_value: string; expires_at: number | null } | undefined;
      if (!row) {
        return null;
      }
      if (row.expires_at !== null && row.expires_at <= now) {
        conn
          .prepare('DELETE FROM im_sdk_state WHERE namespace = ? AND state_key = ?')
          .run(namespace, key);
        return null;
      }
      return row.state_value;
    },

    sdkStateSet(namespace: string, key: string, value: string, expiresAt: number | null): void {
      ensureOpen()
        .prepare(
          `INSERT INTO im_sdk_state (namespace, state_key, state_value, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(namespace, state_key) DO UPDATE SET
             state_value = excluded.state_value,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        )
        .run(namespace, key, value, expiresAt, Date.now());
    },

    sdkStateSetIfNotExists(
      namespace: string,
      key: string,
      value: string,
      expiresAt: number | null,
      now = Date.now(),
    ): boolean {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        const existing = conn
          .prepare('SELECT expires_at FROM im_sdk_state WHERE namespace = ? AND state_key = ?')
          .get(namespace, key) as { expires_at: number | null } | undefined;
        if (existing && (existing.expires_at === null || existing.expires_at > now)) {
          return false;
        }
        conn
          .prepare(
            `INSERT OR REPLACE INTO im_sdk_state (namespace, state_key, state_value, expires_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(namespace, key, value, expiresAt, now);
        return true;
      });
      return tx();
    },

    sdkStateDelete(namespace: string, key: string): void {
      ensureOpen()
        .prepare('DELETE FROM im_sdk_state WHERE namespace = ? AND state_key = ?')
        .run(namespace, key);
    },

    sdkStateDeleteNamespace(namespace: string): number {
      return ensureOpen()
        .prepare('DELETE FROM im_sdk_state WHERE namespace = ?')
        .run(namespace).changes;
    },

    // --- Control Command Idempotency (P2-2) ---
    claimControlIdempotency(
      connectionId: string,
      idempotencyKey: string,
      ttlMs = 30 * 24 * 60 * 60 * 1000,
    ): boolean {
      const now = Date.now();
      return this.sdkStateSetIfNotExists(
        `control_dedupe:${connectionId}`,
        idempotencyKey,
        '1',
        now + ttlMs,
        now,
      );
    },

    // --- Durable Session Creation Intents (P2-4) ---
    createSessionIntent(input: {
      sessionId: string;
      connectionId: string;
      canonicalThreadKey: string;
      botId: string;
      inboxId?: string | null;
    }): void {
      ensureOpen()
        .prepare(
          `INSERT OR REPLACE INTO im_session_intents (
            session_id, connection_id, canonical_thread_key, bot_id, inbox_id, status, created_at
          ) VALUES (?, ?, ?, ?, ?, 'creating', ?)`,
        )
        .run(
          input.sessionId,
          input.connectionId,
          input.canonicalThreadKey,
          input.botId,
          input.inboxId ?? null,
          Date.now(),
        );
    },

    commitSessionIntentWithConversation(input: {
      sessionId: string;
      connectionId: string;
      workspaceId: string;
      channelId: string;
      conversationKind: ImConversationKind;
      canonicalThreadKey: string;
      botId: string;
      existingConversation: boolean;
    }): void {
      const conn = ensureOpen();
      const nowIso = new Date().toISOString();
      const tx = conn.transaction(() => {
        if (input.existingConversation) {
          conn
            .prepare(
              `UPDATE im_conversations
               SET session_id = ?, status = 'active', updated_at = ?
               WHERE connection_id = ? AND canonical_thread_key = ?`,
            )
            .run(input.sessionId, nowIso, input.connectionId, input.canonicalThreadKey);
        } else {
          conn
            .prepare(
              `INSERT INTO im_conversations (
                conversation_id, connection_id, workspace_id, channel_id,
                conversation_kind, canonical_thread_key, bot_id, session_id,
                status, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
            )
            .run(
              randomUUID(),
              input.connectionId,
              input.workspaceId,
              input.channelId,
              input.conversationKind,
              input.canonicalThreadKey,
              input.botId,
              input.sessionId,
              nowIso,
              nowIso,
            );
        }
        conn.prepare('DELETE FROM im_session_intents WHERE session_id = ?').run(input.sessionId);
      });
      tx();
    },

    deleteSessionIntent(sessionId: string): void {
      ensureOpen()
        .prepare('DELETE FROM im_session_intents WHERE session_id = ?')
        .run(sessionId);
    },

    listPendingSessionIntents(): ImSessionIntentRow[] {
      return ensureOpen()
        .prepare('SELECT * FROM im_session_intents ORDER BY created_at ASC')
        .all() as ImSessionIntentRow[];
    },

    isSessionReferencedByActiveConversation(sessionId: string): boolean {
      const row = ensureOpen()
        .prepare(`SELECT 1 as ok FROM im_conversations WHERE session_id = ? AND status = 'active' LIMIT 1`)
        .get(sessionId) as { ok: number } | undefined;
      return Boolean(row);
    },
  };
}

export type ImDatabaseService = ReturnType<typeof createImDatabaseService>;
