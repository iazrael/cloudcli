import { getConnection } from '@/modules/database/connection.js';
import { executionsDb } from '@/modules/database/repositories/executions.db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import type {
  ClearedContextSegment,
  SessionForkAncestor,
  SessionTitleSource,
  SessionTitleWriteResult,
  SessionWorktreeInfo,
} from '@/shared/types.js';
import {
  decideSessionTitle,
  inferSessionTitleSource,
  isDefaultProjectDisplayName,
  isPlaceholderSessionTitle,
  normalizeProjectPath,
} from '@/shared/utils.js';

type SessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
  jsonl_path: string | null;
  custom_name: string | null;
  /** Canonical owner of custom_name; NULL only on pre-migration rows. */
  title_source: SessionTitleSource | null;
  /** 1 when the user renamed the session; kept in sync with title_source = 'user'. */
  name_locked: number;
  /** Local automatic title lifecycle: NULL | 'generated' | 'failed' | 'legacy'. */
  auto_title_status: string | null;
  /** Model this session runs with; NULL until the app records one for it. */
  model: string | null;
  /** Reasoning effort this session runs with; NULL until the app records one for it. */
  effort: string | null;
  /** Permission mode this session runs with; NULL until the app records one. */
  permission_mode: string | null;
  /** The app session this one was branched from; NULL unless it is a fork. */
  forked_from_session_id: string | null;
  /** Git worktree the session runs in; NULL for main-checkout sessions. */
  worktree_path: string | null;
  /** Branch checked out in that worktree; NULL when detached or main-checkout. */
  worktree_branch: string | null;
  isArchived: number;
  /** 1 when the user pinned the session; sidebar lists order it first. */
  isPinned: number;
  /** Bound Bot id when this session belongs to a project Bot; NULL for plain sessions. */
  bot_id: string | null;
  /** Session-frozen L0 Bot system prompt snapshot for Claude/Codex; cleared on `/clear`. */
  bot_l0_snapshot: string | null;
  created_at: string;
  updated_at: string;
};

type RecentSessionsPage = {
  sessions: SessionRow[];
  total: number;
};

const SESSION_ROW_COLUMNS =
  'session_id, provider, provider_session_id, project_path, jsonl_path, custom_name, title_source, name_locked, auto_title_status, model, effort, permission_mode, forked_from_session_id, worktree_path, worktree_branch, isArchived, isPinned, bot_id, bot_l0_snapshot, created_at, updated_at';

const LAST_REJECTED_TITLE_LOG = new Map<string, string>();
const MAX_REJECTED_TITLE_LOG_KEYS = 500;

function logSessionTitleEvent(input: {
  sessionId: string;
  provider: string;
  caller: string;
  fromSource: SessionTitleSource;
  toSource: SessionTitleSource;
  fromName: string | null;
  toName: string | null;
  action: 'applied' | 'rejected' | 'unchanged';
  reason: string;
}): void {
  if (input.action === 'applied') {
    for (const key of LAST_REJECTED_TITLE_LOG.keys()) {
      if (key.startsWith(`${input.sessionId}:`)) {
        LAST_REJECTED_TITLE_LOG.delete(key);
      }
    }
    console.info(
      `[SessionTitle] action=${input.action} reason=${input.reason} session=${input.sessionId} provider=${input.provider} caller=${input.caller} fromSource=${input.fromSource} toSource=${input.toSource} from=${JSON.stringify(input.fromName)} to=${JSON.stringify(input.toName)}`,
    );
    return;
  }

  const shouldLogRejected =
    input.action === 'rejected'
    && (input.reason === 'lower_rank_blocked'
      || input.reason === 'locked_by_user'
      || input.reason === 'bot_owns_title'
      || (input.reason === 'same_rank_sticky' && input.fromSource === 'ai'));
  if (!shouldLogRejected) {
    return;
  }

  // Deduplicate identical repeated rejections (e.g. periodic syncs seeing the
  // same native title) so logs stay actionable without flooding PM2 output.
  const dedupeKey = `${input.sessionId}:${input.caller}:${input.reason}`;
  const signature = `${input.fromSource}:${input.toSource}:${input.fromName ?? ''}->${input.toName ?? ''}`;
  if (LAST_REJECTED_TITLE_LOG.get(dedupeKey) === signature) {
    return;
  }
  if (LAST_REJECTED_TITLE_LOG.size >= MAX_REJECTED_TITLE_LOG_KEYS) {
    LAST_REJECTED_TITLE_LOG.clear();
  }
  LAST_REJECTED_TITLE_LOG.set(dedupeKey, signature);

  console.info(
    `[SessionTitle] action=${input.action} reason=${input.reason} session=${input.sessionId} provider=${input.provider} caller=${input.caller} fromSource=${input.fromSource} toSource=${input.toSource} from=${JSON.stringify(input.fromName)} to=${JSON.stringify(input.toName)}`,
  );
}

function resolveInsertedTitleSource(name: string | null | undefined, explicit?: SessionTitleSource): SessionTitleSource {
  if (explicit === 'user' || explicit === 'engine_user') {
    return explicit;
  }
  if (explicit === 'placeholder' || isPlaceholderSessionTitle(name)) {
    return 'placeholder';
  }
  return explicit ?? 'engine';
}

/**
 * Archives the project row a session just moved away from, but only when it
 * has the shape of an auto-registered shell: default name (directory
 * basename), zero remaining active sessions. This is the leftover of the old
 * directory-keyed indexing — a session whose engine rebound it into a
 * worktree used to strand an empty phantom project in the sidebar.
 *
 * Deliberately-named projects and projects that still hold sessions are kept.
 * Archiving (not deleting) keeps any preserved history recoverable.
 */
function archiveOrphanedDefaultNamedProject(projectPath: string): void {
  const projectRow = projectsDb.getProjectPath(projectPath);
  if (!projectRow || projectRow.isArchived) {
    return;
  }

  if (!isDefaultProjectDisplayName(projectRow.custom_project_name, projectRow.project_path)) {
    return;
  }

  if (sessionsDb.countSessionsByProjectPath(projectPath) > 0) {
    return;
  }

  projectsDb.updateProjectIsArchived(projectPath, true);
}

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function normalizeTimestamp(value?: string): string | null {
  if (!value) return null;

  // SQLite CURRENT_TIMESTAMP is stored as UTC without a timezone suffix.
  // Normalize it here so every session reader returns canonical ISO strings
  // and the sidebar never interprets fresh rows as local-time "hours old".
  const normalizedValue = SQLITE_UTC_TIMESTAMP_REGEX.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;

  const parsed = new Date(normalizedValue);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

function normalizeSessionRow<T extends SessionRow | null | undefined>(row: T): T {
  if (!row) {
    return row;
  }

  return {
    ...row,
    created_at: normalizeTimestamp(row.created_at) ?? row.created_at,
    updated_at: normalizeTimestamp(row.updated_at) ?? row.updated_at,
  };
}

function normalizeSessionRows(rows: SessionRow[]): SessionRow[] {
  return rows.map((row) => normalizeSessionRow(row) as SessionRow);
}

function normalizeProjectPathForProvider(provider: string, projectPath: string): string {
  void provider;
  return normalizeProjectPath(projectPath);
}

/** The fields a storage cleanup needs from one archived session. */
export type ArchivedSessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  jsonl_path: string | null;
};

export const sessionsDb = {
  /**
   * Upserts one session row discovered on disk by a provider synchronizer.
   *
   * The given id is the provider-native session id. Rows are keyed by
   * `provider_session_id` so a session that was first created by the app
   * (with an app-allocated `session_id`) is updated in place once its
   * transcript shows up on disk, instead of producing a duplicate row. The
   * synchronizer's name wins on every rescan unless the row is locked —
   * `name_locked = 1` marks a user rename, which no synchronizer may
   * overwrite.
   */
  createSession(
    providerSessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    createdAt?: string,
    updatedAt?: string,
    jsonlPath?: string | null,
    worktree?: SessionWorktreeInfo | null,
    titleOptions?: { source?: SessionTitleSource; caller?: string },
  ): string {
    const db = getConnection();
    const createdAtValue = normalizeTimestamp(createdAt);
    const updatedAtValue = normalizeTimestamp(updatedAt);
    const caller = titleOptions?.caller ?? `sync:${provider}`;

    return db.transaction(() => {
      const existing = db
        .prepare(
          `SELECT session_id, provider, project_path, custom_name, title_source, name_locked, auto_title_status, bot_id
           FROM sessions
           WHERE (provider_session_id = ? AND provider = ?) OR session_id = ?
           ORDER BY CASE WHEN provider_session_id = ? AND provider = ? THEN 0 ELSE 1 END
           LIMIT 1`
        )
        .get(providerSessionId, provider, providerSessionId, providerSessionId, provider) as {
          session_id: string;
          provider: string;
          project_path: string | null;
          custom_name: string | null;
          title_source: SessionTitleSource | null;
          name_locked: number;
          auto_title_status: string | null;
          bot_id: string | null;
        } | undefined;

      // Native transcript paths can point at a worker subdirectory. Keep its registered owner.
      const task = existing ? executionsDb.getTaskByWorkerSessionId(existing.session_id) : null;
      const normalizedProjectPath = task?.project_path ?? normalizeProjectPathForProvider(provider, projectPath);
      const effectiveWorktree = task
        ? (task.worktree_path ? { path: task.worktree_path, branch: task.worktree_branch } : null)
        : worktree;
      projectsDb.ensureProjectPath(normalizedProjectPath);

      const candidateSource = resolveInsertedTitleSource(customName, titleOptions?.source);

      if (existing) {
        const previousSource = inferSessionTitleSource(existing);
        const decision = decideSessionTitle({
          currentName: existing.custom_name,
          currentSource: previousSource,
          candidateName: customName,
          candidateSource,
          isBotSession: Boolean(existing.bot_id),
        });
        const nextName = decision.action === 'applied' ? decision.nextName : existing.custom_name;
        const nextSource = decision.action === 'applied' ? decision.nextSource : previousSource;
        const nextLocked = nextSource === 'user' || existing.name_locked === 1 ? 1 : 0;

        // CASE 意图: 只有时间前进（或旧行无时间戳）的事件才解除归档，防止迟到的
        // watcher 旧事件误恢复刚归档的会话。`updated_at IS NULL` 兜底存量无时间戳
        // 的旧行——否则与 NULL 比较恒为假，这类行永远无法解档。
        db.prepare(
          `UPDATE sessions SET
             provider = ?,
             provider_session_id = ?,
             updated_at = COALESCE(?, CURRENT_TIMESTAMP),
             project_path = ?,
             jsonl_path = ?,
             worktree_path = ?,
             worktree_branch = ?,
             isArchived = CASE WHEN ? IS NULL OR updated_at IS NULL OR julianday(?) > julianday(updated_at) THEN 0 ELSE isArchived END,
             custom_name = ?,
             title_source = ?,
             name_locked = ?
           WHERE session_id = ?`
        ).run(
          provider,
          providerSessionId,
          updatedAtValue,
          normalizedProjectPath,
          jsonlPath ?? null,
          effectiveWorktree?.path ?? null,
          effectiveWorktree?.branch ?? null,
          updatedAtValue,
          updatedAtValue,
          nextName,
          nextSource,
          nextLocked,
          existing.session_id
        );

        logSessionTitleEvent({
          sessionId: existing.session_id,
          provider,
          caller,
          fromSource: previousSource,
          toSource: candidateSource,
          fromName: existing.custom_name,
          toName: customName ?? null,
          action: decision.action,
          reason: decision.reason,
        });

        // A session that moved between projects strands its old project row;
        // when that row is an auto-registered default-named shell it is now
        // empty and only litters the sidebar.
        const previousProjectPath = existing.project_path;
        if (previousProjectPath && previousProjectPath !== normalizedProjectPath) {
          archiveOrphanedDefaultNamedProject(previousProjectPath);
        }

        return existing.session_id;
      }

      // Sessions created outside the app (directly via the provider CLI) are
      // keyed by the provider-native id for both columns.
      const insertName = customName ?? null;
      const insertLocked = candidateSource === 'user' ? 1 : 0;
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, title_source, name_locked, project_path, jsonl_path, worktree_path, worktree_branch, isArchived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))`
      ).run(
        providerSessionId,
        provider,
        providerSessionId,
        insertName,
        candidateSource,
        insertLocked,
        normalizedProjectPath,
        jsonlPath ?? null,
        effectiveWorktree?.path ?? null,
        effectiveWorktree?.branch ?? null,
        createdAtValue,
        updatedAtValue,
      );

      logSessionTitleEvent({
        sessionId: providerSessionId,
        provider,
        caller,
        fromSource: 'placeholder',
        toSource: candidateSource,
        fromName: null,
        toName: insertName,
        action: 'applied',
        reason: 'insert',
      });

      return providerSessionId;
    })();
  },

  /**
   * Inserts one app-allocated session row before any provider run happens.
   *
   * The session gateway uses this when the frontend starts a brand-new chat:
   * `session_id` is the stable app-facing id, while `provider_session_id`
   * stays NULL until the provider runtime announces its own id and
   * `assignProviderSessionId` records the mapping. `customName` is derived
   * from the first visible CloudCLI message by the sessions service.
   */
  createAppSession(
    sessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    worktree?: { path: string; branch: string | null },
  ): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    projectsDb.ensureProjectPath(normalizedProjectPath);

    const initialSource: SessionTitleSource = isPlaceholderSessionTitle(customName) ? 'placeholder' : 'content';
    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, title_source, project_path, jsonl_path, worktree_path, worktree_branch, isArchived, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(
      sessionId,
      provider,
      customName ?? null,
      initialSource,
      normalizedProjectPath,
      worktree?.path ?? null,
      worktree?.branch ?? null,
    );

    return sessionId;
  },

  /**
   * Inserts a session that already has its provider artifact on disk.
   *
   * Unlike `createAppSession` this writes `provider_session_id` and
   * `jsonl_path` immediately, because a fork's transcript file exists before
   * the row does — and the filesystem watcher would otherwise index it as an
   * unrelated session under its own id.
   */
  createForkedSession(input: {
    sessionId: string;
    provider: string;
    projectPath: string;
    customName: string | null;
    /** True when the fork name was typed by the user; locks it against engine titles. */
    nameLocked: boolean;
    providerSessionId: string;
    jsonlPath: string;
    forkedFromSessionId: string;
    model: string | null;
    effort: string | null;
    permissionMode?: string | null;
  }): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(input.provider, input.projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    // The watcher may already have created a row for the new transcript. Its
    // id is the provider-native one, which is what this row claims, so replace
    // it rather than leaving two sidebar entries for one conversation.
    db.transaction(() => {
      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, input.sessionId);
      const forkTitleSource: SessionTitleSource = input.nameLocked
        ? 'user'
        : (isPlaceholderSessionTitle(input.customName) ? 'placeholder' : 'content');
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, title_source, name_locked, project_path, jsonl_path, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      ).run(
        input.sessionId,
        input.provider,
        input.providerSessionId,
        input.customName,
        forkTitleSource,
        input.nameLocked ? 1 : 0,
        normalizedProjectPath,
        input.jsonlPath,
        input.model,
        input.effort,
        input.permissionMode ?? null,
        input.forkedFromSessionId,
      );
    })();

    return input.sessionId;
  },

  /**
   * Records the provider-native session id for one app-allocated session.
   *
   * If the filesystem watcher indexed the provider transcript before this
   * mapping was recorded (a duplicate row keyed by the provider id exists),
   * the duplicate is merged into the app row: its transcript path and name
   * are adopted and the duplicate row is removed. Runs in a transaction so
   * the sidebar can never observe both rows at once.
   */
  assignProviderSessionId(sessionId: string, providerSessionId: string): void {
    const db = getConnection();

    const merge = db.transaction(() => {
      const duplicate = db
        .prepare(
          `SELECT ${SESSION_ROW_COLUMNS} FROM sessions
           WHERE (session_id = ? OR provider_session_id = ?)
             AND session_id <> ?
           LIMIT 1`
        )
        .get(providerSessionId, providerSessionId, sessionId) as SessionRow | undefined;

      if (duplicate) {
        const appRow = db
          .prepare(`SELECT ${SESSION_ROW_COLUMNS} FROM sessions WHERE session_id = ? LIMIT 1`)
          .get(sessionId) as SessionRow | undefined;
        const appSource = appRow ? inferSessionTitleSource(appRow) : 'placeholder';
        const duplicateSource = inferSessionTitleSource(duplicate);
        const decision = decideSessionTitle({
          currentName: appRow?.custom_name ?? null,
          currentSource: appSource,
          candidateName: duplicate.custom_name,
          candidateSource: duplicateSource,
          isBotSession: Boolean(appRow?.bot_id ?? duplicate.bot_id),
        });
        const mergedName = decision.action === 'applied' ? decision.nextName : (appRow?.custom_name ?? null);
        const mergedSource = decision.action === 'applied' ? decision.nextSource : appSource;
        const mergedLocked = mergedSource === 'user' || appRow?.name_locked === 1 ? 1 : 0;

        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(duplicate.session_id);
        db.prepare(
          `UPDATE sessions SET
             provider_session_id = ?,
             jsonl_path = COALESCE(jsonl_path, ?),
             custom_name = ?,
             title_source = ?,
             name_locked = ?,
             updated_at = CURRENT_TIMESTAMP
           WHERE session_id = ?`
        ).run(providerSessionId, duplicate.jsonl_path, mergedName, mergedSource, mergedLocked, sessionId);

        logSessionTitleEvent({
          sessionId,
          provider: appRow?.provider ?? duplicate.provider,
          caller: 'merge-provider-session',
          fromSource: appSource,
          toSource: duplicateSource,
          fromName: appRow?.custom_name ?? null,
          toName: duplicate.custom_name,
          action: decision.action,
          reason: decision.reason,
        });
        return;
      }

      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(providerSessionId, sessionId);
    });

    merge();
  },

  /**
   * Updates updated_at to the current timestamp when messages are sent or runs complete.
   */
  touchSession(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET updated_at = CURRENT_TIMESTAMP
       WHERE session_id = ? OR provider_session_id = ?`
    ).run(sessionId, sessionId);
  },

  /**
   * Moves one session onto a different provider session and transcript.
   *
   * Two providers use this. Codex has to branch to rewind, so it repoints after
   * forking the kept part of the conversation; Claude starts a fresh session
   * when the first prompt was edited and repoints when the new native id
   * arrives. `assignProviderSessionId` cannot be used for either: that one
   * keeps the existing `jsonl_path` on purpose, so a session repointed with it
   * would claim the new thread while still reading the old transcript.
   *
   * The watcher may already have indexed the new transcript under its own id.
   * That row is the same conversation this one is about to become, so it is
   * replaced rather than left behind as a second sidebar entry.
   *
   * `supersedePrevious` records the session being left behind in
   * `superseded_provider_sessions`, so a later indexer pass does not resurrect
   * its transcript as an unrelated conversation. Codex records that itself
   * (it also knows the abandoned artifact); Claude supplies it here because
   * this move is the only place its old transcript leaves the row.
   */
  repointSessionToProviderSession(
    sessionId: string,
    input: {
      providerSessionId: string;
      jsonlPath: string | null;
      supersedePrevious?: boolean;
    },
  ): void {
    const db = getConnection();

    db.transaction(() => {
      if (input.supersedePrevious) {
        const previous = db
          .prepare(
            `SELECT provider_session_id, provider, jsonl_path FROM sessions
             WHERE session_id = ?`
          )
          .get(sessionId) as
            | { provider_session_id: string | null; provider: string; jsonl_path: string | null }
            | undefined;

        if (previous?.provider_session_id && previous.provider_session_id !== input.providerSessionId) {
          db.prepare(
            `INSERT INTO superseded_provider_sessions (provider_session_id, provider, session_id, jsonl_path)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(provider_session_id, provider) DO UPDATE SET
               session_id = excluded.session_id,
               jsonl_path = excluded.jsonl_path,
               created_at = CURRENT_TIMESTAMP`
          ).run(
            previous.provider_session_id,
            previous.provider,
            sessionId,
            previous.jsonl_path,
          );
        }
      }

      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, sessionId);
      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           jsonl_path = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(input.providerSessionId, input.jsonlPath, sessionId);
    })();
  },

  /**
   * Detaches a session from its provider session so the next run starts a new
   * one.
   *
   * Used when an edit replaces the very first prompt: there is no conversation
   * left to branch from, so the session starts over instead.
   */
  detachProviderSession(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions SET
         provider_session_id = NULL,
         jsonl_path = NULL,
         bot_l0_snapshot = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE session_id = ?`
    ).run(sessionId);
  },

  /**
   * Clears a session's context: retires its provider session as an earlier
   * part of the conversation and detaches the session, so the next run starts
   * a new provider session that knows nothing of what came before.
   *
   * One transaction, so the session is never seen detached from a transcript
   * that is not yet recorded as its history — a reader in between would show
   * an empty conversation, and the indexer would take the transcript for a
   * session of its own. Returns false, changing nothing, when the session has
   * no provider session to retire.
   */
  clearProviderSessionContext(sessionId: string): boolean {
    const db = getConnection();

    return db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;
      if (!session?.provider_session_id) {
        return false;
      }

      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider,
        sessionId,
        jsonlPath: session.jsonl_path,
        reason: 'context_cleared',
      });
      sessionsDb.detachProviderSession(sessionId);
      return true;
    })();
  },

  /**
   * The provider sessions a session's context was cleared off, oldest first:
   * the earlier parts of its conversation, in the order they happened.
   */
  getClearedContextSegments(sessionId: string): ClearedContextSegment[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id, jsonl_path, created_at FROM superseded_provider_sessions
         WHERE session_id = ? AND reason = 'context_cleared'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as Array<{ provider_session_id: string; jsonl_path: string | null; created_at: string }>;

    return rows.map((row) => ({
      providerSessionId: row.provider_session_id,
      jsonlPath: row.jsonl_path,
      clearedAt: normalizeTimestamp(row.created_at) ?? row.created_at,
    }));
  },

  /**
   * Records that a session has left a provider session behind for good.
   *
   * The transcript stays on disk, which is deliberate — the abandoned attempt
   * is recoverable — but the indexer must not offer it back, and on a session
   * discovered from disk (whose app id *is* the provider id) rediscovering it
   * would repoint the row at the conversation the user edited away from.
   */
  markProviderSessionSuperseded(input: {
    providerSessionId: string;
    provider: string;
    sessionId: string;
    jsonlPath: string | null;
    /** Defaults to 'edit': a discarded version, never read back as history. */
    reason?: 'edit' | 'context_cleared';
  }): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO superseded_provider_sessions (provider_session_id, provider, session_id, jsonl_path, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_session_id, provider) DO UPDATE SET
         session_id = excluded.session_id,
         jsonl_path = excluded.jsonl_path,
         reason = excluded.reason,
         created_at = CURRENT_TIMESTAMP`
    ).run(input.providerSessionId, input.provider, input.sessionId, input.jsonlPath, input.reason ?? 'edit');
  },

  /**
   * Fills in the transcript path of a provider session a session has left,
   * when it was left before the indexer had seen its file.
   *
   * A session can be cleared seconds after its first turn, while its row
   * still has no \`jsonl_path\`; the record of what it left behind then has
   * none either, and that path is the only way the earlier conversation is
   * read back and, later, deleted from disk. A path already recorded is kept.
   */
  recordSupersededTranscriptPath(providerSessionId: string, provider: string, jsonlPath: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE superseded_provider_sessions SET jsonl_path = ?
       WHERE provider_session_id = ? AND provider = ? AND jsonl_path IS NULL`
    ).run(jsonlPath, providerSessionId, provider);
  },

  isProviderSessionSuperseded(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM superseded_provider_sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { found: number } | undefined;

    return Boolean(row);
  },

  /**
   * All native provider sessions one app session has superseded (through
   * message edits or context clears), so permanent deletion can clean up every
   * engine-managed store before clearing the superseded rows.
   */
  getSupersededProviderSessions(sessionId: string): Array<{
    providerSessionId: string;
    provider: string;
    jsonlPath: string | null;
  }> {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id, provider, jsonl_path
         FROM superseded_provider_sessions
         WHERE session_id = ?`
      )
      .all(sessionId) as Array<{
        provider_session_id: string;
        provider: string;
        jsonl_path: string | null;
      }>;

    return rows.map((row) => ({
      providerSessionId: row.provider_session_id,
      provider: row.provider,
      jsonlPath: row.jsonl_path,
    }));
  },

  /**
   * Transcripts one session has left behind, for the caller that deletes a
   * conversation from disk.
   *
   * A conversation edited more than once has lived in more than one file, and
   * the session row only ever points at the newest.
   */
  getSupersededTranscriptPaths(sessionId: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT jsonl_path FROM superseded_provider_sessions
         WHERE session_id = ? AND jsonl_path IS NOT NULL`
      )
      .all(sessionId) as Array<{ jsonl_path: string }>;

    return rows.map((row) => row.jsonl_path);
  },

  /**
   * Forgets what a session left behind, once the session itself is gone.
   *
   * Without this the record outlives the row it was written for and keeps the
   * indexer refusing a transcript that no longer belongs to anything — a
   * conversation invisible to the app and impossible to delete through it.
   */
  clearSupersededProviderSessions(sessionId: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM superseded_provider_sessions WHERE session_id = ?').run(sessionId);
  },

  /**
   * Records the model one session runs with.
   *
   * Called both when the user picks a model for the session and on every send,
   * so the row always reflects what the session last ran with and reopening it
   * restores that model instead of a catalog default.
   */
  setSessionModel(sessionId: string, model: string | null): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET model = ?
       WHERE session_id = ?`
    ).run(model, sessionId);
  },

  /**
   * Records the reasoning effort one session runs with.
   *
   * `default` is stored as an explicit choice rather than NULL so reopening
   * the session does not inherit a later per-provider effort preference.
   */
  setSessionEffort(sessionId: string, effort: string | null): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET effort = ?
       WHERE session_id = ?`
    ).run(effort, sessionId);
  },

  /** Records the permission mode one session runs with, like `setSessionEffort`. */
  setSessionPermissionMode(sessionId: string, permissionMode: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET permission_mode = ?
       WHERE session_id = ?`
    ).run(permissionMode, sessionId);
  },

  /**
   * The selection of the provider's most recently active session in a project,
   * which a new chat in that project starts from.
   */
  getLatestProjectSelection(
    projectPath: string,
    provider: string,
  ): Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT model, effort, permission_mode
         FROM sessions
         WHERE project_path = ?
           AND provider = ?
           AND isArchived = 0
           AND (model IS NOT NULL OR permission_mode IS NOT NULL)
         ORDER BY julianday(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(normalizeProjectPath(projectPath), provider) as
      Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | undefined;

    return row ?? null;
  },

  /**
   * Single atomic write gate for every session title mutation across user
   * renames, engine-side manual renames, AI title generators, Bot titles, and
   * provider synchronizers. Runs read + precedence check + conditional write in
   * one synchronous SQLite transaction and emits `[SessionTitle]` audit logs.
   */
  applySessionTitle(input: {
    sessionId: string;
    name: string;
    source: SessionTitleSource;
    caller: string;
    /** When provided, the target row must still match this provider. */
    provider?: string;
    /** When provided, the target row must still match this native session id. */
    providerSessionId?: string;
    /** When true, archived rows are rejected. */
    requireActive?: boolean;
    /** When true, forked rows are rejected. */
    requireNonFork?: boolean;
    /** When provided, the target row must still belong to this Bot. */
    expectedBotId?: string;
  }): SessionTitleWriteResult {
    const db = getConnection();
    return db.transaction(() => {
      const row = db
        .prepare(
          `SELECT session_id, provider, provider_session_id, custom_name, title_source, name_locked, auto_title_status, isArchived, forked_from_session_id, bot_id
           FROM sessions
           WHERE session_id = ?
           LIMIT 1`
        )
        .get(input.sessionId) as Pick<
          SessionRow,
          | 'session_id'
          | 'provider'
          | 'provider_session_id'
          | 'custom_name'
          | 'title_source'
          | 'name_locked'
          | 'auto_title_status'
          | 'isArchived'
          | 'forked_from_session_id'
          | 'bot_id'
        > | undefined;

      if (!row) {
        return {
          action: 'rejected' as const,
          reason: 'missing_session',
          nextName: null,
          nextSource: 'placeholder' as const,
          textChanged: false,
          sourceChanged: false,
          applied: false,
          previousName: null,
          previousSource: 'placeholder' as const,
        };
      }

      const previousSource = inferSessionTitleSource(row);
      const effectiveToSource = resolveInsertedTitleSource(input.name, input.source);
      const rejectGuard = (reason: string): SessionTitleWriteResult => {
        logSessionTitleEvent({
          sessionId: row.session_id,
          provider: row.provider,
          caller: input.caller,
          fromSource: previousSource,
          toSource: effectiveToSource,
          fromName: row.custom_name,
          toName: input.name,
          action: 'rejected',
          reason,
        });
        return {
          action: 'rejected',
          reason,
          nextName: row.custom_name,
          nextSource: previousSource,
          textChanged: false,
          sourceChanged: false,
          applied: false,
          previousName: row.custom_name,
          previousSource,
        };
      };

      if (input.provider !== undefined && row.provider !== input.provider) return rejectGuard('provider_mismatch');
      if (input.providerSessionId !== undefined && row.provider_session_id !== input.providerSessionId) {
        return rejectGuard('native_session_mismatch');
      }
      if (input.requireActive && row.isArchived !== 0) return rejectGuard('session_archived');
      if (input.requireNonFork && row.forked_from_session_id !== null) return rejectGuard('session_is_fork');
      if (input.expectedBotId !== undefined && row.bot_id !== input.expectedBotId) return rejectGuard('bot_mismatch');

      const decision = decideSessionTitle({
        currentName: row.custom_name,
        currentSource: previousSource,
        candidateName: input.name,
        candidateSource: input.source,
        isBotSession: Boolean(row.bot_id),
      });

      if (decision.action === 'applied') {
        const nextLocked = decision.nextSource === 'user' || row.name_locked === 1 ? 1 : 0;
        db.prepare(
          `UPDATE sessions
           SET custom_name = ?,
               title_source = ?,
               name_locked = ?
           WHERE session_id = ?`
        ).run(decision.nextName, decision.nextSource, nextLocked, row.session_id);
      }

      logSessionTitleEvent({
        sessionId: row.session_id,
        provider: row.provider,
        caller: input.caller,
        fromSource: previousSource,
        toSource: decision.action === 'applied' ? decision.nextSource : effectiveToSource,
        fromName: row.custom_name,
        toName: input.name,
        action: decision.action,
        reason: decision.reason,
      });

      return {
        ...decision,
        applied: decision.action === 'applied',
        previousName: row.custom_name,
        previousSource,
      };
    })();
  },

  /**
   * Renames one session. Callers acting for the user (the rename API, the
   * fork dialog's typed title) pass `lockName` so `title_source` becomes `'user'`
   * and `name_locked` becomes `1`.
   */
  updateSessionCustomName(
    sessionId: string,
    customName: string,
    options: { lockName?: boolean } = {}
  ): void {
    this.applySessionTitle({
      sessionId,
      name: customName,
      source: options.lockName ? 'user' : 'engine',
      caller: options.lockName ? 'user-rename' : 'update-custom-name',
    });
  },

  /**
   * Providers' title jobs use this compare-and-write after inference. The
   * mapping, provider, archive state, fork state, and title precedence must all
   * match atomically. Returns true when `custom_name` text changed.
   */
  applyAutomaticSessionName(
    sessionId: string,
    provider: string,
    nativeThreadId: string,
    name: string,
    options?: { source?: SessionTitleSource; caller?: string },
  ): boolean {
    const result = this.applySessionTitle({
      sessionId,
      provider,
      providerSessionId: nativeThreadId,
      requireActive: true,
      requireNonFork: true,
      name,
      source: options?.source ?? 'ai',
      caller: options?.caller ?? `${provider}-auto-title`,
    });
    return result.textChanged;
  },

  /**
   * Persists the one-shot local auto-title outcome ('generated' or 'failed')
   * for a matching active unlocked native session without touching activity timestamps.
   * Only transitions from NULL so a settled status is never overwritten.
   */
  markAutoTitleStatus(
    sessionId: string,
    provider: string,
    nativeThreadId: string,
    status: 'generated' | 'failed',
  ): boolean {
    const result = getConnection().prepare(
      `UPDATE sessions SET auto_title_status = ?
       WHERE session_id = ? AND provider = ? AND provider_session_id = ?
         AND name_locked = 0 AND isArchived = 0 AND forked_from_session_id IS NULL
         AND auto_title_status IS NULL`
    ).run(status, sessionId, provider, nativeThreadId);
    return result.changes > 0;
  },

  /**
   * Reads the persisted local auto-title status by provider-native session id.
   * Used by synchronizers to decide whether to yield to engine-native titles
   * across server restarts.
   */
  getAutoTitleStatusByProviderSessionId(provider: string, providerSessionId: string): string | null {
    const row = getConnection()
      .prepare(
        `SELECT auto_title_status
         FROM sessions
         WHERE provider = ? AND provider_session_id = ?
         LIMIT 1`
      )
      .get(provider, providerSessionId) as { auto_title_status: string | null } | undefined;
    return row?.auto_title_status ?? null;
  },

  getSessionById(sessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(sessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /** The shell accepts both app-facing and historical native session IDs. */
  hasRetiredSessionIdentity(sessionId: string): boolean {
    return Boolean(getConnection().prepare(
      `SELECT 1 FROM sessions WHERE provider = 'cursor' AND (session_id = ? OR provider_session_id = ?)
       UNION ALL
       SELECT 1 FROM superseded_provider_sessions WHERE provider = 'cursor' AND provider_session_id = ?
       LIMIT 1`
    ).get(sessionId, sessionId, sessionId));
  },

  /**
   * Resolves one session row through the provider-native id.
   *
   * The filesystem watcher only knows provider ids (they come from transcript
   * file names), so it uses this lookup to translate disk artifacts back to
   * the app-facing session row before broadcasting sidebar updates.
   */
  getSessionByProviderSessionId(providerSessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider_session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(providerSessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Finds the newest app-created session for a project that is still waiting
   * for its provider-native id to be recorded.
   *
   * Primary intention: OpenCode can expose a new session in its shared
   * `opencode.db` before the websocket runtime reports that same provider id
   * back to our app. At that moment the sidebar already has an optimistic
   * app-owned session row, but the watcher only knows the provider-native id.
   *
   * Without this lookup, the synchronizer would insert a second row keyed by
   * the provider id, then `assignProviderSessionId()` would merge it a moment
   * later. That eventually self-heals, but on slow networks the user can still
   * briefly see two sidebar sessions for the same conversation.
   *
   * This helper lets the synchronizer claim the pending app row first, so the
   * provider id is attached before any watcher-created row exists. The result
   * is simpler than frontend dedupe and keeps the race resolved at the source.
   */
  findLatestPendingAppSession(provider: string, projectPath: string): SessionRow | null {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider = ?
           AND project_path = ?
           AND provider_session_id IS NULL
           AND isArchived = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(provider, normalizedProjectPath) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  getAllSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 0`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Returns one globally ordered page of visible conversations in pure recency
   * order. Pinned conversations are fetched separately via `getPinnedSessions`
   * so they stay visible regardless of the recent-feed pagination window and
   * cannot crowd out page one.
   */
  getRecentSessionsPage(limit: number, offset: number): RecentSessionsPage {
    const db = getConnection();
    const visibilityClause = `
      sessions.isArchived = 0
      AND (projects.isArchived IS NULL OR projects.isArchived = 0)
    `;
    const rows = db
      .prepare(
        `SELECT sessions.*
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}
         ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC,
                  sessions.session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as SessionRow[];
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}`
      )
      .get() as { count: number } | undefined;

    return {
      sessions: normalizeSessionRows(rows),
      total: Number(countRow?.count ?? 0),
    };
  },

  /**
   * Returns every active pinned session across all non-archived projects in
   * recency order. Unpaginated so pinned sessions never fall out of view.
   */
  getPinnedSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT sessions.*
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE sessions.isPinned = 1
           AND sessions.isArchived = 0
           AND (projects.isArchived IS NULL OR projects.isArchived = 0)
         ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC,
                  sessions.session_id DESC`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Archived rows are intentionally queried separately so the caller can render
   * them in a dedicated view without reintroducing them into active session lists.
   */
  getArchivedSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 1
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPath(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Permanent project deletion must see every session row for the path,
   * including archived ones, so their transcript files can be cleaned up.
   */
  getSessionsByProjectPathIncludingArchived(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPathPage(projectPath: string, limit: number, offset: number): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0
         ORDER BY isPinned DESC, datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(normalizedProjectPath, limit, offset) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  countSessionsByProjectPath(projectPath: string): number {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0`
      )
      .get(normalizedProjectPath) as { count: number } | undefined;

    return Number(row?.count ?? 0);
  },

  deleteSessionsByProjectPath(projectPath: string): void {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    db.prepare(`DELETE FROM sessions WHERE project_path = ?`).run(normalizedProjectPath);
  },

  getSessionName(sessionId: string, provider: string): string | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT custom_name
         FROM sessions
         WHERE session_id = ? AND provider = ?`
      )
      .get(sessionId, provider) as { custom_name: string | null } | undefined;

    return row?.custom_name ?? null;
  },

  /**
   * Soft-delete and restore both use the same flag update so callers keep the
   * row, metadata, and file path intact while toggling visibility.
   */
  updateSessionIsArchived(sessionId: string, isArchived: boolean): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET isArchived = ?
       WHERE session_id = ?`
    ).run(isArchived ? 1 : 0, sessionId);
  },

  /**
   * Pins or unpins one session. Leaves `updated_at` alone: pinning is not
   * activity, and the time still orders sessions within each pin group.
   */
  updateSessionIsPinned(sessionId: string, isPinned: boolean): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET isPinned = ?
       WHERE session_id = ?`
    ).run(isPinned ? 1 : 0, sessionId);
  },

  deleteSessionById(sessionId: string): boolean {
    const db = getConnection();
    return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes > 0;
  },

  /** Used by the OpenCode synchronizer to remove indexed child sessions by their native id. */
  deleteSessionByProviderSessionId(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    return db
      .prepare('DELETE FROM sessions WHERE provider_session_id = ? AND provider = ?')
      .run(providerSessionId, provider).changes > 0;
  },

  /**
   * Lists the sessions that are older than the cutoff and not archived yet.
   *
   * The caller decides which of them may be archived, so the list comes
   * before the update. Used by Providers module (sessionsAutoArchiveService).
   */
  listSessionsOlderThanCutoff(cutoffIsoString: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE isArchived = 0
           AND (
             datetime(COALESCE(updated_at, created_at)) < datetime(?)
             OR datetime(COALESCE(updated_at, created_at)) IS NULL
           )`,
      )
      .all(cutoffIsoString) as { session_id: string }[];
    return rows.map((row) => row.session_id);
  },

  /**
   * Lists archived, unpinned sessions whose last activity is before the cutoff.
   *
   * Unlike the archive query, a missing or unparseable timestamp never
   * qualifies: nothing destructive runs on a date that cannot be read.
   * Used by Providers module (sessionsStorageCleanupService).
   */
  listArchivedSessionsOlderThanCutoff(cutoffIsoString: string): ArchivedSessionRow[] {
    return getConnection()
      .prepare(
        `SELECT session_id, provider, provider_session_id, jsonl_path FROM sessions
         WHERE isArchived = 1
           AND COALESCE(isPinned, 0) = 0
           AND datetime(updated_at) IS NOT NULL
           AND datetime(updated_at) < datetime(?)
         ORDER BY datetime(updated_at) ASC`,
      )
      .all(cutoffIsoString) as ArchivedSessionRow[];
  },

  /**
   * Lists every session's engine identity, so a cleanup can see two rows that
   * share one engine session. Used by Providers module (sessionsStorageCleanupService).
   */
  listNativeSessionRefs(): { session_id: string; provider: string; provider_session_id: string | null }[] {
    return getConnection()
      .prepare('SELECT session_id, provider, provider_session_id FROM sessions')
      .all() as { session_id: string; provider: string; provider_session_id: string | null }[];
  },

  /**
   * Lists every fork link, so a cleanup can keep a parent whose fork survives.
   * Used by Providers module (sessionsStorageCleanupService).
   */
  listForkLinks(): { session_id: string; forked_from_session_id: string }[] {
    return getConnection()
      .prepare(
        `SELECT session_id, forked_from_session_id FROM sessions
         WHERE forked_from_session_id IS NOT NULL`,
      )
      .all() as { session_id: string; forked_from_session_id: string }[];
  },

  /**
   * Projects and WebSocket summaries use this context to connect a paginated
   * fork to its parents without adding those parents to the page itself.
   * UNION deduplicates rows even if damaged metadata contains a cycle. Stop
   * at archived, missing, cross-project or cross-provider parents.
   */
  getForkAncestors(sessionId: string): SessionForkAncestor[] {
    const rows = getConnection().prepare(
      `WITH RECURSIVE fork_ancestors AS (
         SELECT * FROM sessions WHERE session_id = ? AND isArchived = 0
         UNION
         SELECT parent.* FROM sessions AS parent
         JOIN fork_ancestors AS child
           ON parent.session_id = child.forked_from_session_id
          AND parent.project_path = child.project_path
          AND parent.provider = child.provider
         WHERE parent.isArchived = 0
       )
       SELECT ${SESSION_ROW_COLUMNS} FROM fork_ancestors WHERE session_id <> ?`
    ).all(sessionId, sessionId) as SessionRow[];

    return normalizeSessionRows(rows).map((row) => ({
      id: row.session_id,
      provider: row.provider as SessionForkAncestor['provider'],
      summary: row.custom_name || '',
      lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
      forkedFromSessionId: row.forked_from_session_id,
    }));
  },

  /**
   * Archives the given sessions and returns the ids that were archived.
   *
   * Used by Providers module (sessionsAutoArchiveService) after it decided
   * that these sessions have no work left.
   */
  archiveSessionsByIds(sessionIds: string[]): string[] {
    if (sessionIds.length === 0) {
      return [];
    }
    const db = getConnection();
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `UPDATE sessions
         SET isArchived = 1
         WHERE session_id IN (${placeholders})
           AND isArchived = 0
         RETURNING session_id`,
      )
      .all(...sessionIds) as { session_id: string }[];
    return rows.map((row) => row.session_id);
  },

  /**
   * Lists every indexed session that claims a transcript file on disk.
   *
   * Only rows with a `jsonl_path` are returned, which deliberately excludes
   * app-created sessions still waiting for their first provider write and
   * OpenCode rows (whose transcripts all live inside one shared sqlite file).
   * Used by the session synchronizer to find rows whose transcript has been
   * deleted underneath the index.
   */
  getSessionsWithTranscriptPath(): Array<{
    session_id: string;
    provider: string;
    provider_session_id: string | null;
    jsonl_path: string;
  }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT session_id, provider, provider_session_id, jsonl_path
         FROM sessions
         WHERE jsonl_path IS NOT NULL AND jsonl_path <> ''`
      )
      .all() as Array<{
        session_id: string;
        provider: string;
        provider_session_id: string | null;
        jsonl_path: string;
      }>;
  },

  /**
   * Binds or clears a session's owning `bot_id` without altering timestamps or transcript fields.
   * Clears any frozen `bot_l0_snapshot` when the owning Bot changes.
   * Used by the Bots module and scheduled-job atomic session initialization.
   */
  setSessionBotId(sessionId: string, botId: string | null): void {
    getConnection()
      .prepare(
        `UPDATE sessions
         SET bot_id = ?,
             bot_l0_snapshot = CASE WHEN bot_id IS ? THEN bot_l0_snapshot ELSE NULL END
         WHERE session_id = ?`,
      )
      .run(botId, botId, sessionId);
  },

  /**
   * Persists or clears the session-frozen L0 Bot system prompt snapshot (used by
   * Claude/Codex/OpenCode native system-instruction injection so Bot L0 edits only affect
   * new sessions or sessions after `/clear`).
   */
  setSessionBotL0Snapshot(sessionId: string, snapshot: string | null): void {
    getConnection()
      .prepare('UPDATE sessions SET bot_l0_snapshot = ? WHERE session_id = ?')
      .run(snapshot, sessionId);
  },

  /**
   * Lists sessions bound to a specific Bot, ordered by most recent activity first.
   * Used by the Bots module to locate active sessions or display Bot session history.
   */
  getSessionsByBotId(botId: string, options: { includeArchived?: boolean } = {}): SessionRow[] {
    const whereArchive = options.includeArchived ? '' : 'AND isArchived = 0';
    const rows = getConnection()
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE bot_id = ? ${whereArchive}
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, rowid DESC`,
      )
      .all(botId) as SessionRow[];
    return normalizeSessionRows(rows);
  },
};

