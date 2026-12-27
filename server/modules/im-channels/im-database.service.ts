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
  BotRecord,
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
  ImInboxRow,
  ImOutboxStatus,
  ImPlatform,
  ImRemotePermissionMode,
} from '@/shared/types.js';

import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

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
  remote_permission_mode TEXT NOT NULL DEFAULT 'default',
  model_mode TEXT NOT NULL DEFAULT 'bot_default',
  custom_provider TEXT,
  custom_model TEXT,
  custom_effort TEXT,
  approval_timeout_ms INTEGER NOT NULL DEFAULT 600000,
  max_queue_depth INTEGER NOT NULL DEFAULT 5,
  inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000,
  config_version INTEGER NOT NULL DEFAULT 1,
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
  status TEXT NOT NULL,
  config_version_at_accept INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  engine_launched INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_im_inbox_bot_queue ON im_inbox (bot_id, status, created_at);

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

const COORDINATOR_PROVIDER_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

function normalizeImModelMode(raw: unknown): ImConnectionModelMode {
  return raw === 'custom' ? 'custom' : 'bot_default';
}

function normalizeOptionalCoordinatorProvider(raw: unknown): BotCoordinatorProvider | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return COORDINATOR_PROVIDER_SET.has(trimmed) ? (trimmed as BotCoordinatorProvider) : null;
}

/**
 * Resolves the effective provider, model, and reasoning effort for an IM connection,
 * falling back cleanly to the parent Bot's defaults when `model_mode !== 'custom'`.
 * Consumers: `im-conversation-router.service.ts` and `im-dispatcher.service.ts`.
 */
export function resolveImConnectionModelTarget(
  bot: Pick<BotRecord, 'defaultProvider' | 'defaultModel' | 'defaultEffort'>,
  connection: Pick<ImConnectionRow, 'model_mode' | 'custom_provider' | 'custom_model' | 'custom_effort'>,
): {
  provider: BotCoordinatorProvider;
  model: string | null;
  effort: string | null;
  isCustom: boolean;
} {
  const customProvider = normalizeOptionalCoordinatorProvider(connection.custom_provider);
  if (normalizeImModelMode(connection.model_mode) === 'custom' && customProvider) {
    return {
      provider: customProvider,
      model: connection.custom_model?.trim() || null,
      effort: connection.custom_effort?.trim() || null,
      isCustom: true,
    };
  }
  return {
    provider: bot.defaultProvider,
    model: bot.defaultModel?.trim() || null,
    effort: bot.defaultEffort?.trim() || null,
    isCustom: false,
  };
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

      // Only after gaining exclusive ownership of this physical DB, before any transport starts.
      // A process which crashed cannot release its SDK lease. Do not reset replay/cursor data or Slack locks.
      if (runtimeLock) {
        connection.prepare(`DELETE FROM im_sdk_state WHERE namespace IN (
          SELECT 'conn:' || connection_id || ':lock' FROM im_connections WHERE platform='weixin'
        )`).run();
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

    /** Separate SQLite store owned by the batch adapter, scoped to one connection. */
    weixinBatchPath(connectionId: string): string {
      if (isInMemoryDatabasePath(resolvedPath)) return ':memory:';
      if (!/^[a-zA-Z0-9_-]+$/.test(connectionId)) throw new Error('Invalid Weixin connection ID');
      return path.join(resolvedPath + '.weixin', connectionId + '.sqlite');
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
          input.remotePermissionMode ?? 'default',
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
    protectWeixinStateFiles(): void {
      const file = this.getDatabasePath();
      if (!file || isInMemoryDatabasePath(file)) return;
      if (process.platform === 'win32') throw new Error('Private Weixin state storage unavailable.');
      fs.chmodSync(file, 0o600);
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try { fs.chmodSync(file + suffix, 0o600); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    },

    /** Create the connection and its verified DM owner atomically; used only by the QR completion service. */
    createWeixinOwnerConnection(input: {botId:string;displayName:string;accountId:string;ownerId:string;
      principalUserId:number;credentialRef:string;credentialMask:string}): ImConnectionRow {
      return ensureOpen().transaction(() => {
        const row = this.createConnection({platform:'weixin',botId:input.botId,displayName:input.displayName,
          workspaceId:input.accountId,externalInstallationId:input.accountId,enabled:true,
          credentialRef:input.credentialRef,credentialMask:input.credentialMask,remotePermissionMode:'default'});
        this.createBinding({connectionId:row.connection_id,workspaceId:input.accountId,externalUserId:input.ownerId,
          principalUserId:input.principalUserId,scope:'dm_only'});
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
      ensureOpen()
        .prepare('UPDATE im_connections SET status = ?, last_error = ?, updated_at = ? WHERE connection_id = ?')
        .run(status, lastError, new Date().toISOString(), connectionId);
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
      const batchPath = this.getConnectionById(connectionId)?.platform === 'weixin'
        ? this.weixinBatchPath(connectionId) : null;
      const removed = tx(connectionId);
      if (removed && batchPath && batchPath !== ':memory:') {
        // Explicit deletion follows transport shutdown. Disable/restart keeps the inbox intact.
        for (const suffix of ['', '-journal', '-wal', '-shm']) {
          try { fs.rmSync(batchPath + suffix, {force:true}); }
          catch { console.warn('[IM] Weixin batch file cleanup failed.'); }
        }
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
               SET status = 'cancelled', error_code = 'USER_UNBOUND',
                   error_message = 'External user authorization was revoked.', updated_at = ?
               WHERE connection_id = ? AND external_user_id = ?
                 AND engine_launched = 0 AND status IN ('received', 'queued', 'dispatching')`,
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
      const result = ensureOpen()
        .prepare(`UPDATE im_conversations SET status = 'invalidated', updated_at = ? WHERE conversation_id = ?`)
        .run(new Date().toISOString(), conversationId);
      return result.changes > 0;
    },

    invalidateConversationsBySessionId(sessionId: string): number {
      const result = ensureOpen()
        .prepare(`UPDATE im_conversations SET status = 'invalidated', updated_at = ? WHERE session_id = ?`)
        .run(new Date().toISOString(), sessionId);
      return result.changes;
    },

    invalidateConversationsByBotId(botId: string): number {
      const result = ensureOpen()
        .prepare(`UPDATE im_conversations SET status = 'invalidated', updated_at = ? WHERE bot_id = ?`)
        .run(new Date().toISOString(), botId);
      return result.changes;
    },

    // --- Inbox ---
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
      promptText: string;
      allowSlashPassthrough?: boolean;
      configVersionAtAccept: number;
      expiresAt: number;
    }): { inserted: boolean; row: ImInboxRow } {
      const conn = ensureOpen();
      const inboxId = input.inboxId ?? randomUUID();
      const now = Date.now();
      const result = conn
        .prepare(
          `INSERT OR IGNORE INTO im_inbox (
            inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
            reply_thread_ts, source_message_ts, external_user_id, principal_user_id, canonical_thread_key,
            bot_id, session_id, run_id, prompt_text, allow_slash_passthrough,
            status, config_version_at_accept, attempt_count, lease_expires_at,
            engine_launched, error_code, error_message, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'queued', ?, 0, NULL, 0, NULL, NULL, ?, ?, ?)`,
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
          input.promptText,
          input.allowSlashPassthrough ? 1 : 0,
          input.configVersionAtAccept,
          input.expiresAt,
          now,
          now,
        );
      const row = conn
        .prepare('SELECT * FROM im_inbox WHERE connection_id = ? AND idempotency_key = ?')
        .get(input.connectionId, input.idempotencyKey) as ImInboxRow;
      return { inserted: result.changes > 0, row };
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
        .prepare(`SELECT COUNT(*) as c FROM im_inbox WHERE bot_id = ? AND status IN ('received', 'queued')`)
        .get(botId) as { c: number };
      return row.c;
    },

    listBotIdsWithQueuedInbox(): string[] {
      const rows = ensureOpen()
        .prepare(`SELECT DISTINCT bot_id FROM im_inbox WHERE status IN ('received', 'queued')`)
        .all() as Array<{ bot_id: string }>;
      return rows.map((r) => r.bot_id);
    },

    claimNextQueuedInboxForBot(botId: string, leaseMs = 60_000): ImInboxRow | null {
      const conn = ensureOpen();
      const tx = conn.transaction((targetBotId: string) => {
        const next = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE bot_id = ? AND status IN ('received', 'queued')
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`,
          )
          .get(targetBotId) as ImInboxRow | undefined;
        if (!next) {
          return null;
        }
        const now = Date.now();
        conn
          .prepare(
            `UPDATE im_inbox
             SET status = 'dispatching', attempt_count = attempt_count + 1,
                 lease_expires_at = ?, updated_at = ?
             WHERE inbox_id = ?`,
          )
          .run(now + leaseMs, now, next.inbox_id);
        return conn
          .prepare('SELECT * FROM im_inbox WHERE inbox_id = ?')
          .get(next.inbox_id) as ImInboxRow;
      });
      return tx(botId);
    },

    requeueInbox(inboxId: string): void {
      ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET status = 'queued', lease_expires_at = NULL, updated_at = ?
           WHERE inbox_id = ? AND engine_launched = 0`,
        )
        .run(Date.now(), inboxId);
    },

    setInboxSessionId(inboxId: string, sessionId: string): void {
      ensureOpen()
        .prepare('UPDATE im_inbox SET session_id = ?, updated_at = ? WHERE inbox_id = ?')
        .run(sessionId, Date.now(), inboxId);
    },

    setInboxRunId(inboxId: string, runId: string): void {
      ensureOpen()
        .prepare(`UPDATE im_inbox SET run_id = ?, status = 'running', updated_at = ? WHERE inbox_id = ?`)
        .run(runId, Date.now(), inboxId);
    },

    markInboxEngineLaunched(inboxId: string): boolean {
      const result = ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET engine_launched = 1, status = 'running', updated_at = ?
           WHERE inbox_id = ? AND status IN ('dispatching', 'running')`,
        )
        .run(Date.now(), inboxId);
      return result.changes > 0;
    },

    markInboxTerminal(
      inboxId: string,
      status: 'completed' | 'failed' | 'cancelled' | 'needs_reconciliation',
      errorCode: string | null = null,
      errorMessage: string | null = null,
    ): void {
      ensureOpen()
        .prepare(
          `UPDATE im_inbox
           SET status = ?, lease_expires_at = NULL, error_code = ?, error_message = ?, updated_at = ?
           WHERE inbox_id = ?`,
        )
        .run(status, errorCode, errorMessage, Date.now(), inboxId);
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
               AND status IN ('received', 'queued')`,
          )
          .all(connectionId, canonicalThreadKey) as ImInboxRow[];
        if (rows.length > 0) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'cancelled', error_code = 'CANCELLED_BY_STOP', error_message = ?, updated_at = ?
               WHERE connection_id = ? AND canonical_thread_key = ?
                 AND status IN ('received', 'queued')`,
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
           SET status = 'cancelled', error_code = 'BOT_DEACTIVATED', error_message = ?, updated_at = ?
           WHERE bot_id = ? AND engine_launched = 0 AND status IN ('received', 'queued', 'dispatching')`,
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
        const expired = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE status IN ('received', 'queued', 'dispatching')
               AND engine_launched = 0 AND expires_at <= ?`,
          )
          .all(now) as ImInboxRow[];
        for (const row of expired) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'cancelled', lease_expires_at = NULL,
                   error_code = 'INBOX_EXPIRED', error_message = 'Message expired before execution after restart.',
                   updated_at = ?
               WHERE inbox_id = ?`,
            )
            .run(now, row.inbox_id);
        }

        const requeued = conn
          .prepare(
            `SELECT * FROM im_inbox
             WHERE status = 'dispatching' AND engine_launched = 0 AND expires_at > ?`,
          )
          .all(now) as ImInboxRow[];
        for (const row of requeued) {
          conn
            .prepare(
              `UPDATE im_inbox
               SET status = 'queued', lease_expires_at = NULL, updated_at = ?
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

        // Weixin cannot establish whether the last request reached the phone. Never replay it automatically.
        conn.prepare(`UPDATE im_outbox SET status='uncertain', last_error='微信发送时进程退出，需核对。', updated_at=?
          WHERE status='sending' AND connection_id IN (SELECT connection_id FROM im_connections WHERE platform='weixin')`).run(now);
        // Preserve Slack's established retry policy.
        conn
          .prepare(`UPDATE im_outbox SET status = 'pending', updated_at = ? WHERE status = 'sending'`)
          .run(now);

        return { requeued, expiredCancelled: expired, needsReconciliation };
      });
      return tx();
    },

    // --- Outbox ---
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
    }): void {
      const conn = ensureOpen();
      const now = Date.now();
      const tx = conn.transaction(() => {
        conn
          .prepare(
            `UPDATE im_inbox
             SET status = ?, lease_expires_at = NULL, error_code = ?, error_message = ?, updated_at = ?
             WHERE inbox_id = ?`,
          )
          .run(input.status, input.errorCode ?? null, input.errorMessage ?? null, now, input.inboxId);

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
      });
      tx();
    },

    claimDueOutbox(limit = 10, now = Date.now()): ImOutboxRow[] {
      const conn = ensureOpen();
      const tx = conn.transaction(() => {
        // Enforce strict per-inbox head-of-line ordering (P2-3): never claim a later
        // segment while an earlier segment for the same `inbox_id` is still pending/sending.
        const candidates = conn
          .prepare(
            `SELECT o.* FROM im_outbox o
             WHERE o.status = 'pending'
               AND o.next_retry_at <= ?
               AND NOT EXISTS (
                 SELECT 1 FROM im_outbox prev
                 WHERE prev.inbox_id = o.inbox_id
                   AND prev.rowid < o.rowid
                   AND prev.status IN ('pending', 'sending', 'uncertain')
               )
             ORDER BY o.created_at ASC, o.rowid ASC
             LIMIT ?`,
          )
          .all(now, limit) as ImOutboxRow[];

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
    ): void {
      ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'pending', next_retry_at = ?, last_error = ?,
               target_message_ts = CASE WHEN ? = 1 THEN NULL ELSE target_message_ts END,
               updated_at = ?
           WHERE outbox_id = ?`,
        )
        .run(nextRetryAt, lastError, clearTargetMessageTs ? 1 : 0, Date.now(), outboxId);
    },

    markOutboxUncertain(outboxId: string, reason: string): void {
      ensureOpen().prepare("UPDATE im_outbox SET status='uncertain',last_error=?,updated_at=? WHERE outbox_id=? AND status='sending'")
        .run(reason, Date.now(), outboxId);
    },

    markOutboxFailedPermanent(outboxId: string, lastError: string): void {
      ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'failed_permanent', last_error = ?, updated_at = ?
           WHERE outbox_id = ?`,
        )
        .run(lastError, Date.now(), outboxId);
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
      const uncertain = db.prepare("SELECT inbox_id FROM im_outbox WHERE connection_id=? AND outbox_id=? AND status='uncertain'")
        .get(connectionId,outboxId) as {inbox_id:string} | undefined;
      if (uncertain) {
        db.prepare("UPDATE im_outbox SET status='cancelled',updated_at=? WHERE connection_id=? AND inbox_id=? AND status IN ('pending','uncertain')")
          .run(Date.now(),connectionId,uncertain.inbox_id);
        return true;
      }
      const result = ensureOpen()
        .prepare(
          `UPDATE im_outbox
           SET status = 'cancelled', updated_at = ?
           WHERE connection_id = ? AND outbox_id = ? AND status = 'failed_permanent'`,
        )
        .run(Date.now(), connectionId, outboxId);
      return result.changes > 0;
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
        conn.prepare(`DELETE FROM im_sdk_state AS s WHERE updated_at <= ? AND (
          (namespace GLOB 'conn:*:wx-in' AND NOT EXISTS (
            SELECT 1 FROM im_inbox i WHERE 'conn:' || i.connection_id || ':wx-in' = s.namespace
              AND i.source_message_ts = s.state_key AND i.status NOT IN ('completed','failed','cancelled')))
          OR (namespace GLOB 'conn:*:wx-out' AND NOT EXISTS (
            SELECT 1 FROM im_outbox o WHERE o.inbox_id = s.state_key AND o.status NOT IN ('sent','cancelled')))
        )`).run(contentCutoff);
        const redactedInbox = conn
          .prepare(
            `UPDATE im_inbox
             SET prompt_text = NULL
             WHERE status IN ('completed', 'failed', 'cancelled')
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
             WHERE status IN ('completed', 'failed', 'cancelled')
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
