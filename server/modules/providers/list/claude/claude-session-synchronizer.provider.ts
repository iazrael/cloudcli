import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  readJsonlRecords,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { ProviderSessionWatchTarget } from '@/shared/types.js';

import { admitsWorkspacePath } from '../../shared/sessions/workspace-admission.js';
import { applySessionWorktreePlacement } from '../../shared/sessions/session-worktree-placement.js';
import { canonicalizeSessionProjectPath } from '../../shared/sessions/session-project-path-canonicalization.js';
import { resolveSessionTitle, type DerivedSessionTitle } from '../../shared/sessions/session-title-resolution.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  /** Latest record timestamp in the transcript; undefined when none carries one. */
  lastActivityAt?: string;
};

type TranscriptScan = {
  title?: DerivedSessionTitle;
  lastActivityAt?: string;
};

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = path.join(os.homedir(), '.claude');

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
        placement.worktree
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
      placement.worktree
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
    const generated = extractedTitle?.generated ?? false;
    let derivedName = extractedTitle?.name;
    if (!derivedName && !generated) {
      derivedName = nameMap.get(parsed.sessionId);
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    const resolvedName = resolveSessionTitle({
      nameLocked: existingSession?.name_locked === 1,
      existingName: existingSession?.custom_name,
      fallbackTitle: 'Untitled Claude Session',
      derived: { name: derivedName ?? null, generated },
    });

    return {
      ...parsed,
      sessionName: normalizeSessionName(resolvedName ?? undefined, 'Untitled Claude Session'),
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
      let foundCustomTitle: string | undefined;
      let foundAiTitle: string | undefined;
      let foundLastPrompt: string | undefined;
      let lastActivityMs = Number.NEGATIVE_INFINITY;

      // Read line by line: a long-running session's transcript can reach
      // hundreds of megabytes, and this scan runs on every watcher event.
      // Building the whole-file string here made a 133 MB transcript peak at
      // ~450 MB RSS per scan, which stacked until PM2's memory limit killed
      // the server mid-turn.
      for await (const data of readJsonlRecords(filePath)) {
        const eventType = typeof data.type === 'string' ? data.type : undefined;
        const eventSessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;

        if (eventSessionId !== sessionId) {
          continue;
        }

        if (typeof data.timestamp === 'string') {
          const recordMs = Date.parse(data.timestamp);
          if (Number.isFinite(recordMs) && recordMs > lastActivityMs) {
            lastActivityMs = recordMs;
          }
        }

        if (eventType === 'custom-title') {
          const title = typeof data.customTitle === 'string' ? data.customTitle : undefined;
          if (title?.trim()) {
            foundCustomTitle = title;
          }
        } else if (eventType === 'ai-title') {
          const title = typeof data.aiTitle === 'string' ? data.aiTitle : undefined;
          if (title?.trim()) {
            foundAiTitle = title;
          }
        } else if (eventType === 'last-prompt') {
          const prompt = typeof data.lastPrompt === 'string' ? data.lastPrompt : undefined;
          if (prompt?.trim()) {
            foundLastPrompt = prompt;
          }
        }
      }

      const lastActivityAt = Number.isFinite(lastActivityMs)
        ? new Date(lastActivityMs).toISOString()
        : undefined;
      let title: DerivedSessionTitle | undefined;
      if (foundCustomTitle) {
        title = { name: foundCustomTitle, generated: true };
      } else if (foundAiTitle) {
        title = { name: foundAiTitle, generated: true };
      } else if (foundLastPrompt) {
        title = { name: foundLastPrompt, generated: false };
      }
      return { title, lastActivityAt };
    } catch {
      // Ignore missing/unreadable files so sync can continue.
    }

    return {};
  }
}
