import fsSync from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import { isBotContextPollutedTitle, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import type {
  ProviderSessionFileSynchronizationDelta,
  ProviderSessionWatchTarget,
} from '@/shared/types.js';
import {
  parseAntigravityWorkspacePath,
  readOptionalString,
  sanitizeLeafDirectoryName,
} from '@/shared/utils.js';

import { SqliteSessionSynchronizer } from '../../shared/sessions/sqlite-session-synchronizer.provider.js';

import {
  getAntigravityAcpDataRoot,
  getAntigravitySummariesDbPath,
  getAntigravityTranscriptCandidates,
} from './antigravity-data-root.js';

type AntigravitySummaryRow = {
  id: string;
  title: string | null;
  workspace_uris: string | null;
  last_modified_time: string | null;
  parent_conversation_id: string | null;
  nesting_depth: number | null;
};

type ConversationSummaryHierarchy = {
  hasParentConversationId: boolean;
  hasNestingDepth: boolean;
};

function readConversationSummaryHierarchy(db: Database.Database): ConversationSummaryHierarchy {
  const columns = db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>;
  const columnNames = new Set(columns.map((column) => column.name));
  return {
    hasParentConversationId: columnNames.has('parent_conversation_id'),
    hasNestingDepth: columnNames.has('nesting_depth'),
  };
}

function isTopLevelConversation(row: AntigravitySummaryRow): boolean {
  return !readOptionalString(row.parent_conversation_id) && (row.nesting_depth ?? 0) === 0;
}

/**
 * Session synchronizer for Antigravity's conversation_summaries.db.
 *
 * Contributes Antigravity's row mapping to the shared SQLite synchronizer
 * skeleton: only top-level conversations are indexed, the workspace is decoded
 * from `workspace_uris` (a row without one is skipped),
 * `last_modified_time` is an ISO string, and each session row carries the path
 * of its per-session brain transcript via `resolveJsonlPath`.
 */
export class AntigravitySessionSynchronizer extends SqliteSessionSynchronizer<AntigravitySummaryRow> {
  protected readonly fallbackTitle = 'Untitled Antigravity Session';
  protected readonly logTag = '[AntigravitySessionSynchronizer]';
  protected readonly watchedFileBasenames = [
    'conversation_summaries.db',
    'conversation_summaries.db-wal',
  ];

  constructor() {
    super('antigravity');
  }

  protected getDatabasePath(): string {
    return getAntigravitySummariesDbPath();
  }

  /**
   * The managed ACP directory keeps its own summaries database (the resident
   * engine writes there), same schema and id space. Scanning and watching
   * both roots is what keeps ACP sessions indexed and auto-renamed.
   */
  protected override getSecondaryDatabasePaths(): string[] {
    return [path.join(getAntigravityAcpDataRoot(), 'conversation_summaries.db')];
  }

  override getSessionWatchTarget(): ProviderSessionWatchTarget {
    const target = super.getSessionWatchTarget();
    return {
      ...target,
      extraRootPaths: [path.dirname(this.getSecondaryDatabasePaths()[0] ?? '')].filter(
        (dir) => dir && dir !== target.rootPath,
      ),
    };
  }

  async synchronize(since?: Date): Promise<number> {
    this.archiveIndexedSubagentSessions();
    return super.synchronize(since);
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    this.archiveIndexedSubagentSessions();
    return super.synchronizeFile(filePath);
  }

  /**
   * Consumer: session-synchronizer service uses this lifecycle seam for
   * watcher deltas. The ordinary synchronizer interface stays compatible with
   * providers whose filesystem scans can only report one updated id.
   */
  async synchronizeFileWithLifecycle(filePath: string): Promise<ProviderSessionFileSynchronizationDelta> {
    const removedSessionIds = this.archiveIndexedSubagentSessions();
    return { updatedSessionId: await super.synchronizeFile(filePath), removedSessionIds };
  }

  protected selectSessionRows(
    db: Database.Database,
    _sinceMillis: number | null,
    limit: number | null,
  ): AntigravitySummaryRow[] {
    // The summaries table has no filterable timestamp column in SQL; the
    // shared skeleton applies the since filter per row after parsing the
    // ISO `last_modified_time`. Newer schemas expose hierarchy columns, while
    // old schemas remain readable without them.
    const hierarchy = readConversationSummaryHierarchy(db);
    const parentColumn = hierarchy.hasParentConversationId
      ? 'COALESCE(parent_conversation_id, \'\')'
      : "''";
    const nestingColumn = hierarchy.hasNestingDepth
      ? 'COALESCE(nesting_depth, 0)'
      : '0';
    const query = `
      SELECT
        conversation_id AS id,
        title,
        workspace_uris,
        last_modified_time,
        ${parentColumn} AS parent_conversation_id,
        ${nestingColumn} AS nesting_depth
      FROM conversation_summaries
      WHERE ${parentColumn} = ''
        AND ${nestingColumn} = 0
      ORDER BY last_modified_time DESC
      ${limit === null ? '' : 'LIMIT ?'}
    `;

    return (limit === null
      ? db.prepare(query).all()
      : db.prepare(query).all(limit)) as AntigravitySummaryRow[];
  }

  protected getRowTimestampsMs(row: AntigravitySummaryRow): { createdAtMs: number; updatedAtMs: number } {
    const rowTime = row.last_modified_time
      ? new Date(row.last_modified_time).getTime()
      : 0;
    return {
      createdAtMs: rowTime || Date.now(),
      updatedAtMs: rowTime || Date.now(),
    };
  }

  protected getProjectPath(row: AntigravitySummaryRow): string | null {
    // No cwd fallback: the server's own working directory is never the
    // workspace of a conversation agy recorded, and substituting it filed
    // those rows under whatever directory the process happened to start in.
    return parseAntigravityWorkspacePath(row.workspace_uris);
  }

  /** Defends against a future query change accidentally reintroducing child rows. */
  protected getSessionId(row: AntigravitySummaryRow): string | null {
    const id = isTopLevelConversation(row) ? super.getSessionId(row) : null;
    // A cleared segment still lives in agy's summaries database.
    return id && !sessionsDb.isProviderSessionSuperseded(id, 'antigravity') ? id : null;
  }

  protected deriveSessionName(_db: Database.Database, row: AntigravitySummaryRow) {
    // Antigravity's auto-title model summarizes the entire first prompt including
    // injected `[CloudCLI Bot Context]` envelopes (such as recent episodes or
    // workbench notes). For Bot sessions that already have a clean title derived
    // from the stripped first user turn, ignore the engine summary so it never
    // overwrites the user's actual topic.
    const sessionId = readOptionalString(row.id);
    if (sessionId) {
      try {
        const existing = sessionsDb.getSessionByProviderSessionId(sessionId)
          ?? sessionsDb.getSessionById(sessionId);
        if (existing?.bot_id && existing.custom_name?.trim() && existing.custom_name.trim() !== this.fallbackTitle) {
          return { name: null, generated: false };
        }
      } catch {
        // Standalone unit tests invoking `deriveSessionName` without an initialized DB fall through.
      }
    }

    const rawTitle = readOptionalString(row.title) ?? null;
    const stripped = rawTitle ? stripBotContextEnvelopeText(rawTitle).trim() : '';
    const title = stripped && !isBotContextPollutedTitle(stripped) ? stripped : null;
    // Antigravity maintains the summary title itself; it is engine naming.
    return { name: title, generated: title !== null };
  }

  /**
   * Antigravity stores one transcript per session under its brain directory,
   * so the session row can safely point at it (unlike the shared-SQLite
   * providers where jsonl_path must stay null).
   */
  protected resolveJsonlPath(row: AntigravitySummaryRow): string | null {
    const sessionId = readOptionalString(row.id);
    if (!sessionId) {
      return null;
    }

    try {
      const safeId = sanitizeLeafDirectoryName(sessionId, 'antigravity session id');
      for (const candidate of getAntigravityTranscriptCandidates(safeId)) {
        if (fsSync.existsSync(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Keep null when sanitization fails.
    }

    return null;
  }

  /**
   * Hides previously indexed child-agent sessions without deleting their local
   * metadata or transcript. The source database owns hierarchy, so this runs
   * before every scan instead of persisting a parallel hierarchy model.
   */
  private archiveIndexedSubagentSessions(): string[] {
    const dbPath = this.getDatabasePath();
    if (!fsSync.existsSync(dbPath)) {
      return [];
    }

    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const hierarchy = readConversationSummaryHierarchy(db);
      if (!hierarchy.hasParentConversationId && !hierarchy.hasNestingDepth) {
        return [];
      }

      const parentColumn = hierarchy.hasParentConversationId
        ? 'COALESCE(parent_conversation_id, \'\')'
        : "''";
      const nestingColumn = hierarchy.hasNestingDepth
        ? 'COALESCE(nesting_depth, 0)'
        : '0';
      const childRows = db.prepare(`
        SELECT conversation_id AS id
        FROM conversation_summaries
        WHERE TRIM(${parentColumn}) <> '' OR ${nestingColumn} <> 0
      `).all() as Array<{ id: string }>;

      const activeAntigravitySessionIds = new Map(
        sessionsDb.getAllSessions()
          .filter((session) => (
            session.provider === 'antigravity'
            && !session.isArchived
            && Boolean(session.provider_session_id)
          ))
          .map((session) => [session.provider_session_id as string, session.session_id] as const),
      );
      const removedSessionIds: string[] = [];

      for (const childRow of childRows) {
        const childSessionId = activeAntigravitySessionIds.get(childRow.id);
        if (childSessionId) {
          sessionsDb.updateSessionIsArchived(childSessionId, true);
          removedSessionIds.push(childSessionId);
        }
      }
      return removedSessionIds;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`${this.logTag} Failed to archive child-agent sessions:`, message);
      return [];
    } finally {
      db?.close();
    }
  }
}
