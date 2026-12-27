import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { isBotContextPollutedTitle, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  readJsonlIncrementally,
  type JsonlIncrementalState,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { ProviderSessionWatchTarget, SessionTitleSource } from '@/shared/types.js';

import { admitsWorkspacePath } from '../../shared/sessions/workspace-admission.js';
import { applySessionWorktreePlacement } from '../../shared/sessions/session-worktree-placement.js';
import { canonicalizeSessionProjectPath } from '../../shared/sessions/session-project-path-canonicalization.js';
import { resolveDerivedTitleSource, type DerivedSessionTitle } from '../../shared/sessions/session-title-resolution.js';

import { getClaudeConfigDir } from './claude-data-root.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  titleSource?: SessionTitleSource;
  /** Latest record timestamp in the transcript; undefined when none carries one. */
  lastActivityAt?: string;
};

type TranscriptScan = {
  title?: DerivedSessionTitle;
  lastActivityAt?: string;
};

/** What a transcript scan keeps across the records it has consumed so far. */
type TranscriptScanAccumulator = {
  /** Only records of this session count; a different id restarts the scan. */
  sessionId: string;
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  lastActivityMs: number;
};

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private get claudeHome(): string { return getClaudeConfigDir(); }

  /**
   * One byte-offset cursor per transcript path. The watcher fires on every
   * append to a live session, so each scan parses only the newly appended
   * lines instead of re-reading a transcript that can reach hundreds of MB.
   */
  private readonly transcriptScanCursors = new Map<string, JsonlIncrementalState<TranscriptScanAccumulator>>();

  /**
   * Declares the watched artifact layout: the projects directory holding the
   * per-session transcript JSONL files.
   */
  getSessionWatchTarget(): ProviderSessionWatchTarget {
    return {
      rootPath: path.join(this.claudeHome, 'projects'),
      isTargetFile: (filePath: string) => filePath.endsWith('.jsonl'),
    };
  }


  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.includes('subagents') || pathParts.includes('tool-results');
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(this.claudeHome, 'projects'),
      '.jsonl',
      since ?? null
    );

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed) {
        continue;
      }

      const timestamps = await readFileTimestamps(filePath);
      const placement = await applySessionWorktreePlacement(parsed.projectPath);
      sessionsDb.createSession(
        parsed.sessionId,
        this.provider,
        placement.projectPath,
        parsed.sessionName,
        timestamps.createdAt,
        parsed.lastActivityAt ?? timestamps.updatedAt,
        filePath,
        placement.worktree,
        {
          source: parsed.titleSource ?? 'placeholder',
          caller: 'sync:claude',
        },
      );
      processed += 1;
    }

    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }
    if (this.isSubagentTranscript(filePath)) {
      return null;
    }

    const nameMap = await buildLookupMap(path.join(this.claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return null;
    }

    const timestamps = await readFileTimestamps(filePath);
    const placement = await applySessionWorktreePlacement(parsed.projectPath);
    // The last real record, not the file's mtime, is the session's activity
    // time: a CLI that exits after an archive appends untimestamped metadata
    // (`cost-state`, `session-owner`), and an mtime bump would read as new
    // activity and unarchive the row.
    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      placement.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      parsed.lastActivityAt ?? timestamps.updatedAt,
      filePath,
      placement.worktree,
      {
        source: parsed.titleSource ?? 'placeholder',
        caller: 'sync:claude',
      },
    );
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data.cwd === 'string' ? data.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
      };
    });

    if (!parsed) {
      return null;
    }

    // A transcript a session was edited away from — or whose context was
    // cleared — stays on disk on purpose, but it is nobody's conversation any
    // more. Re-indexing it would add a sidebar entry for the version the user
    // replaced — and for a session that was itself discovered from disk (whose
    // app id is its old provider id) it would hand the row back to that
    // transcript after a full rescan. Checked before the project gates:
    // a cleared segment's directory need not pass admission for its history
    // to stay readable (ported from upstream v1.37.11 #1787).
    if (sessionsDb.isProviderSessionSuperseded(parsed.sessionId, this.provider)) {
      // Cleared or edited away before this file was ever indexed: its path is
      // not on record yet, and the history reader needs it to show that part.
      sessionsDb.recordSupersededTranscriptPath(parsed.sessionId, this.provider, filePath);
      return null;
    }

    // An engine that canonicalizes its cwd records a filesystem equivalent of
    // the project the user opened (claude ≥ 2.1.327 resolves `/Users/...`
    // symlinks to `/Volumes/...`); file the session under the registered
    // project instead of splitting a twin into the sidebar.
    parsed.projectPath = canonicalizeSessionProjectPath(parsed.projectPath);

    // A transcript whose cwd is engine infrastructure, or a sandbox directory
    // the system has since reaped, is not a project.
    if (!admitsWorkspacePath(parsed.projectPath)) {
      return null;
    }

    // Claude names the session itself (`custom-title` from a manual /rename,
    // then `ai-title`); those generated titles are followed on every rescan.
    // `last-prompt` rotates every turn and history.jsonl holds raw prompts, so
    // both only fill a nameless row and never drift an existing name.
    const scan = await this.scanTranscript(filePath, parsed.sessionId);
    const extractedTitle = scan.title;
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
    const sanitizedExtracted = sanitizeCandidate(extractedTitle?.name);
    let derivedName = sanitizedExtracted;
    let titleSource: SessionTitleSource = sanitizedExtracted && extractedTitle
      ? resolveDerivedTitleSource({ ...extractedTitle, name: sanitizedExtracted })
      : 'placeholder';
    if (!derivedName) {
      const historyCandidate = sanitizeCandidate(nameMap.get(parsed.sessionId));
      if (historyCandidate) {
        derivedName = historyCandidate;
        titleSource = 'content';
      }
    }

    // Precedence is decided atomically inside `sessionsDb.createSession` so
    // concurrent AI/user/Bot renames during async placement can never be overwritten.
    return {
      ...parsed,
      sessionName: normalizeSessionName(derivedName, 'Untitled Claude Session'),
      titleSource: derivedName ? titleSource : 'placeholder',
      lastActivityAt: scan.lastActivityAt,
    };
  }

  /**
   * Returns the best available title for one session from its transcript.
   *
   * Scans forward keeping the last match of each event type, then prefers
   * `custom-title` (a manual `/rename`) over `ai-title` over `last-prompt`.
   * Claude writes `custom-title` immediately before `ai-title`, so a reverse
   * scan that returns its first hit would always lose the manual rename.
   *
   * The flag reports whether the winner is engine-generated naming
   * (`custom-title`/`ai-title`) or merely the rotating last prompt.
   *
   * The same pass records the latest `timestamp` among the session's records
   * as its last activity. Only conversation records carry one; the metadata a
   * CLI appends when it exits does not, so it never counts as activity.
   *
   * Returns an empty scan on a missing or unreadable file so sync can continue.
   */
  private async scanTranscript(
    filePath: string,
    sessionId: string
  ): Promise<TranscriptScan> {
    try {
      // Incremental: only the lines appended since the previous scan of this
      // path are parsed (a replaced or truncated file restarts from zero).
      // Reading line by line also keeps a long transcript from ever being
      // built as one string — a 133 MB transcript once peaked at ~450 MB RSS
      // per scan and stacked until PM2's memory limit killed the server.
      const cached = this.transcriptScanCursors.get(filePath);
      const state = await readJsonlIncrementally<TranscriptScanAccumulator>(
        filePath,
        cached?.accumulator.sessionId === sessionId ? cached : null,
        () => ({ sessionId, lastActivityMs: Number.NEGATIVE_INFINITY }),
        (scan, data) => {
          if (data.sessionId !== scan.sessionId) {
            return;
          }

          if (typeof data.timestamp === 'string') {
            const recordMs = Date.parse(data.timestamp);
            if (Number.isFinite(recordMs) && recordMs > scan.lastActivityMs) {
              scan.lastActivityMs = recordMs;
            }
          }

          if (data.type === 'custom-title') {
            if (typeof data.customTitle === 'string' && data.customTitle.trim()) {
              scan.customTitle = data.customTitle;
            }
          } else if (data.type === 'ai-title') {
            if (typeof data.aiTitle === 'string' && data.aiTitle.trim()) {
              scan.aiTitle = data.aiTitle;
            }
          } else if (data.type === 'last-prompt') {
            if (typeof data.lastPrompt === 'string' && data.lastPrompt.trim()) {
              scan.lastPrompt = data.lastPrompt;
            }
          }
        },
      );
      if (!state) {
        this.transcriptScanCursors.delete(filePath);
        return {};
      }
      this.transcriptScanCursors.set(filePath, state);

      const scan = state.accumulator;
      const lastActivityAt = Number.isFinite(scan.lastActivityMs)
        ? new Date(scan.lastActivityMs).toISOString()
        : undefined;
      let title: DerivedSessionTitle | undefined;
      if (scan.customTitle) {
        title = { name: scan.customTitle, generated: true, source: 'engine_user' };
      } else if (scan.aiTitle) {
        title = { name: scan.aiTitle, generated: true, source: 'engine' };
      } else if (scan.lastPrompt) {
        title = { name: scan.lastPrompt, generated: false, source: 'content' };
      }
      return { title, lastActivityAt };
    } catch {
      // Ignore missing/unreadable files so sync can continue.
      this.transcriptScanCursors.delete(filePath);
    }

    return {};
  }
}
