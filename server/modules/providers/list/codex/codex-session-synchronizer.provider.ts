import { open } from 'node:fs/promises';
import path from 'node:path';

import { getCodexHome } from '@/shared/index.js';
import { isBotContextPollutedTitle, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import { sessionsDb } from '@/modules/database/index.js';
import {
  readJsonlRecords,
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { ProviderSessionWatchTarget, SessionTitleSource } from '@/shared/types.js';

import { admitsWorkspacePath } from '../../shared/sessions/workspace-admission.js';
import { applySessionWorktreePlacement } from '../../shared/sessions/session-worktree-placement.js';
import { canonicalizeSessionProjectPath } from '../../shared/sessions/session-project-path-canonicalization.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  titleSource?: SessionTitleSource;
};

const TITLE_TAIL_BYTES = 64 * 1024;

function completedMessage(record: unknown): string | undefined {
  const row = record as { type?: unknown; payload?: { type?: unknown; last_agent_message?: unknown } } | null;
  const message = row?.payload?.last_agent_message;
  return row?.type === 'event_msg' && row.payload?.type === 'task_complete'
    && typeof message === 'string' && message.trim() ? message : undefined;
}

// Distinct from a wholly scanned file with no match, or an explicit empty engine title.
const SCAN_FULL_FILE = Symbol('scan full file');

/** A bounded last-match lookup for append-only Codex JSONL. Never trusts a partial first line. */
async function lastStringInTail(
  file: string,
  select: (row: unknown) => string | undefined,
  trimBeforeParsing = false,
): Promise<string | undefined | typeof SCAN_FULL_FILE> {
  const handle = await open(file, 'r');
  try {
    const snapshot = await handle.stat();
    const buffer = Buffer.allocUnsafe(Math.min(snapshot.size, TITLE_TAIL_BYTES));
    let end = snapshot.size;
    let matched: string | undefined;
    while (end > 0 && matched === undefined) {
      const start = Math.max(0, end - buffer.length);
      const length = end - start;
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (bytesRead !== length) return SCAN_FULL_FILE;
      const chunk = buffer.subarray(0, length);
      const lines = chunk.toString('utf8').split(/\r\n|[\r\n]/);
      for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
        // Only the index reader strips a BOM; keep rollout JSON semantics.
        const line = trimBeforeParsing ? lines[i].trim() : lines[i];
        if (!line.trim()) continue;
        let row: unknown;
        try { row = JSON.parse(line); } catch (error) {
          if (error instanceof SyntaxError) continue;
          throw error;
        }
        matched = select(row);
        if (matched !== undefined) break;
      }
      if (!start || matched !== undefined) break;
      // Re-read the split first row in the previous window. Locate its end in
      // bytes, not UTF-16 indices. A row longer than a whole window cannot be
      // decoded safely here, so keep the original streaming fallback for it.
      const lf = chunk.indexOf(10);
      const cr = chunk.indexOf(13);
      const firstBreak = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
      if (firstBreak < 0) return SCAN_FULL_FILE;
      end = start + firstBreak;
    }
    const final = await handle.stat();
    return final.size === snapshot.size && final.ctimeMs === snapshot.ctimeMs ? matched : SCAN_FULL_FILE;
  } finally {
    await handle.close();
  }
}

/**
 * Session indexer for Codex transcript artifacts.
 */
export class CodexSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'codex' as const;
  private get codexHome(): string { return getCodexHome(); }

  /**
   * Declares the watched artifact layout: the sessions directory holding the
   * rollout JSONL files.
   */
  getSessionWatchTarget(): ProviderSessionWatchTarget {
    return {
      rootPath: path.join(this.codexHome, 'sessions'),
      isTargetFile: (filePath: string) => filePath.endsWith('.jsonl'),
    };
  }


  /**
   * Scans ~/.codex/sessions and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    // Codex appends a new record to the index whenever it (re)names a thread,
    // so the last record per id is the engine's current title.
    const nameMap = await buildLookupMap(path.join(this.codexHome, 'session_index.jsonl'), 'id', 'thread_name', 'last');
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.codexHome, 'sessions'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (await this.upsertFile(filePath, nameMap)) processed += 1;
    }

    return processed;
  }

  /**
   * Parses and upserts one Codex session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }

    return this.upsertFile(filePath);
  }

  private async upsertFile(filePath: string, nameMap?: Map<string, string>): Promise<string | null> {
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return null;
    }

    const timestamps = await readFileTimestamps(filePath);
    const placement = await applySessionWorktreePlacement(parsed.projectPath);
    if (this.isSuperseded(parsed.sessionId, filePath)) return null;
    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      placement.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath,
      placement.worktree,
      {
        source: parsed.titleSource ?? 'placeholder',
        caller: 'sync:codex',
      },
    );
  }

  // Check both before reading titles and after the final await. A clear
  // during indexing must never bind the old thread back to the app row.
  private isSuperseded(threadId: string, filePath: string): boolean {
    if (!sessionsDb.isProviderSessionSuperseded(threadId, this.provider)) return false;
    sessionsDb.recordSupersededTranscriptPath(threadId, this.provider, filePath);
    return true;
  }

  /**
   * Extracts session metadata from one Codex JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap?: Map<string, string>
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const payload = data.payload as Record<string, unknown> | undefined;
      const sessionId = typeof payload?.id === 'string' ? payload.id : undefined;
      const projectPath = typeof payload?.cwd === 'string' ? payload.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
        isSubagent: payload ? this.isSubagentSessionMeta(payload) : false,
      };
    });

    if (!parsed || parsed.isSubagent) {
      return null;
    }

    // An engine that canonicalizes its cwd records a filesystem equivalent of
    // the project the user opened; file the session under the registered
    // project instead of splitting a twin into the sidebar.
    parsed.projectPath = canonicalizeSessionProjectPath(parsed.projectPath);

    // A transcript whose cwd is engine infrastructure, or a sandbox directory
    // the system has since reaped, is not a project.
    if (!admitsWorkspacePath(parsed.projectPath)) {
      return null;
    }

    if (this.isSuperseded(parsed.sessionId, filePath)) return null;

    // `thread_name` in the index is Codex's own (re)name for the thread and is
    // followed on every rescan; the trailing agent message is only a
    // content-derived placeholder that fills a nameless row.
    const sanitizeCandidate = (raw: string | null | undefined): string | undefined => {
      if (!raw) {
        return undefined;
      }
      const stripped = stripBotContextEnvelopeText(raw).trim();
      if (!stripped || isBotContextPollutedTitle(stripped)) {
        return undefined;
      }
      return stripped;
    };
    const threadName = sanitizeCandidate(nameMap ? nameMap.get(parsed.sessionId) : await this.readLatestThreadName(parsed.sessionId));
    let sessionName = threadName;
    let titleSource: SessionTitleSource = threadName ? 'engine' : 'placeholder';
    if (!sessionName) {
      const lastMessage = sanitizeCandidate(await this.extractLastAgentMessageFromEnd(filePath));
      if (lastMessage) {
        sessionName = lastMessage;
        titleSource = 'content';
      }
    }

    // Precedence is decided atomically inside `sessionsDb.createSession` so
    // concurrent AI/user/Bot renames during async placement can never be overwritten.
    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName, 'Untitled Codex Session'),
      titleSource: sessionName ? titleSource : 'placeholder',
    };
  }

  /**
   * Returns true when a session_meta payload belongs to a Codex sub-agent
   * thread (Codex >=0.144 collaboration spawn_agent, review, compact, etc.).
   * Sub-agent rollouts live in the same sessions tree as user sessions, so
   * they must be skipped here to stay out of the sidebar — the Codex
   * equivalent of the Claude synchronizer's subagent transcript skip.
   * Top-level sessions carry thread_source "user" and a string source
   * ("exec"/"cli"); sub-agents carry thread_source "subagent" and an object
   * source keyed by "subagent".
   */
  private isSubagentSessionMeta(payload: Record<string, unknown>): boolean {
    if (payload.thread_source === 'subagent') {
      return true;
    }

    const source = payload.source;
    return typeof source === 'object' && source !== null && 'subagent' in source;
  }

  /** Bulk discovery already materialized the index once; a watcher needs only one thread's last rename. */
  private async readLatestThreadName(id: string): Promise<string | undefined> {
    const file = path.join(this.codexHome, 'session_index.jsonl');
    try {
      const recent = await lastStringInTail(file, (value) => {
        const row = value as { id?: unknown; thread_name?: unknown } | null;
        return row?.id === id && typeof row.thread_name === 'string' ? row.thread_name : undefined;
      }, true);
      if (recent !== SCAN_FULL_FILE) return recent;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      // The existing full lookup handles partial/unreadable indexes.
    }
    return (await buildLookupMap(file, 'id', 'thread_name', 'last')).get(id);
  }

  private async extractLastAgentMessageFromEnd(filePath: string): Promise<string | undefined> {
    let latest: string | undefined;
    try {
      const recent = await lastStringInTail(filePath, completedMessage);
      if (recent !== SCAN_FULL_FILE) return recent;
      for await (const record of readJsonlRecords(filePath)) {
        latest = completedMessage(record) ?? latest;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[Codex] Failed to read session title:', error);
    }
    return latest;
  }
}
