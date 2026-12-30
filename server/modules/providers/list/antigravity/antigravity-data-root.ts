/**
 * Antigravity Data Root
 *
 * Single source of truth for every Antigravity CLI (agy) filesystem location.
 * The auth, models, sessions, and session-synchronizer providers plus the
 * sessions watcher all resolve their paths here, so the
 * `CLOUDCLI_ANTIGRAVITY_DATA_DIR` override (used by tests and sandboxed
 * setups) applies uniformly — a watcher on the override root never fires
 * events that a synchronizer then reads from the default root.
 *
 * @module antigravity-data-root
 */

import os from 'node:os';
import path from 'node:path';

/**
 * Resolves the Antigravity CLI data root (`~/.gemini/antigravity-cli` by
 * default). `CLOUDCLI_ANTIGRAVITY_DATA_DIR` overrides it so tests can point
 * file lookups at an isolated fixture tree instead of the real home directory.
 * Consumed by the auth, models, sessions, and session-synchronizer providers
 * (via this module) and by the sessions watcher (via the module barrel).
 */
export function getAntigravityDataRoot(): string {
  const override = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/**
 * Returns `--gemini-dir` / `--app-data-dir` CLI flags when
 * `CLOUDCLI_ANTIGRAVITY_DATA_DIR` is explicitly set so spawned `agy acp`
 * processes write conversations, summaries, and brain artifacts into the
 * isolated root instead of the host `~/.gemini/antigravity-cli` tree.
 * Returns `[]` in default (production) mode so CLI argv stays unchanged.
 *
 * Consumers: `antigravity-acp-session-manager.ts`, `antigravity-fork.provider.ts`,
 * and unit tests.
 */
export function getAntigravityCliDataDirArgs(): string[] {
  const override = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR?.trim();
  if (!override) {
    return [];
  }
  const resolved = path.resolve(override);
  const geminiDir = path.dirname(resolved);
  const appDataDir = path.basename(resolved);
  if (!appDataDir || geminiDir === resolved) {
    return [];
  }
  return ['--gemini-dir', geminiDir, '--app-data-dir', appDataDir];
}

/** The runtime passes this Gemini-relative directory to agy when starting ACP. */
/**
 * The retired managed directory: ACP sessions created before the runtime
 * switched to the user's own data directory wrote their conversations and
 * summaries here. Kept on the read paths (history, brain roots, token
 * usage) so that history stays readable; new sessions never write here.
 */
export const ACP_APP_DATA_DIR_NAME = 'cloudcli-acp';

/**
 * ACP settings, transcript lookups, and token snapshots share the same root.
 * Used by the Antigravity runtime, session manager, session synchronizer
 * (its secondary summaries database) and brain path helpers.
 *
 * Retired write location: new sessions never write here, but history reads
 * keep working. The `CLOUDCLI_ANTIGRAVITY_DATA_DIR` override moves it under
 * the override root like every other location in this module, so sandboxed
 * setups and the sessions watcher never touch the real home's retired tree;
 * without the override the historical home path stands unchanged.
 */
export function getAntigravityAcpDataRoot(): string {
  const override = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR?.trim();
  return override
    ? path.join(override, ACP_APP_DATA_DIR_NAME)
    : path.join(os.homedir(), '.gemini', ACP_APP_DATA_DIR_NAME);
}

/**
 * Resolves the conversation summaries SQLite database that agy maintains for
 * session indexing. Consumed by the session synchronizer (reads rows) and by
 * the sessions watcher (matches the file name it listens for).
 */
export function getAntigravitySummariesDbPath(): string {
  return path.join(getAntigravityDataRoot(), 'conversation_summaries.db');
}

/**
 * Resolves the OAuth token file written by a completed `agy` login — the only
 * file that counts as authenticated. Consumed by the auth provider.
 */
export function getAntigravityOauthTokenPath(): string {
  return path.join(getAntigravityDataRoot(), 'antigravity-oauth-token');
}

/**
 * Returns the brain directory roots whose contents the File Tree module may
 * read on the user's behalf: the print and ACP roots' `brain` directories plus
 * the pre-1.1 legacy `~/.gemini/antigravity/brain` tree kept for old
 * installations. Consumed by the File Tree composition root (read-only
 * allowlist for external plan documents) and `session-synchronizer.service.ts`
 * (orphan session mount-root check).
 */
export function getAntigravityBrainRoots(): string[] {
  const roots = [
    path.join(getAntigravityDataRoot(), 'brain'),
    path.join(getAntigravityAcpDataRoot(), 'brain'),
  ];
  if (!process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR?.trim()) {
    roots.push(path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
  }
  return roots;
}

/**
 * Resolves the Antigravity user-level skills directory
 * (`~/.gemini/config/skills`). agy reads user-level skills from
 * `<name>/SKILL.md` here and writes globally created skills back to it; the
 * entries are typically symlinks into `~/.agents/skills`, so reading a skill
 * document through this root also requires that target root on the read
 * allowlist. Unlike the data roots above, the Gemini config tree does not
 * follow `CLOUDCLI_ANTIGRAVITY_DATA_DIR`. Consumed by
 * `antigravity-skills.provider.ts` (skill discovery and global write source)
 * and the File Tree composition root (read-only allowlist for skill
 * documents opened in the editor).
 */
export function getAntigravitySkillsRoot(): string {
  return path.join(os.homedir(), '.gemini', 'config', 'skills');
}

/**
 * Returns transcript.jsonl candidates for one session, newest layout first:
 * the print and ACP brain directories, then the pre-1.1 legacy
 * `~/.gemini/antigravity` tree kept for old installations. When
 * `CLOUDCLI_ANTIGRAVITY_DATA_DIR` is set, lookup stays inside the override
 * tree instead of leaking into the host's legacy home directory. Consumed by
 * the sessions provider's history loader. `safeSessionId` must already be
 * sanitized with `sanitizeLeafDirectoryName`.
 */
export function getAntigravityTranscriptCandidates(safeSessionId: string): string[] {
  const candidates = [
    path.join(getAntigravityDataRoot(), 'brain', safeSessionId, '.system_generated', 'logs', 'transcript.jsonl'),
    // The ACP runtime's sessions live under the managed data directory.
    path.join(getAntigravityAcpDataRoot(), 'brain', safeSessionId, '.system_generated', 'logs', 'transcript.jsonl'),
  ];
  if (!process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR?.trim()) {
    candidates.push(path.join(os.homedir(), '.gemini', 'antigravity', 'brain', safeSessionId, '.system_generated', 'logs', 'transcript.jsonl'));
  }
  return candidates;
}

/**
 * Returns `conversations/<id>.db` candidates for one session, newest layout
 * first. When `CLOUDCLI_ANTIGRAVITY_DATA_DIR` is set, lookup stays inside the
 * override tree instead of leaking into the host's legacy home directory.
 * Consumed by `antigravity-context-window.ts` (to read `max_context_tokens`)
 * and `session-synchronizer.service.ts` (to spare sessions whose conversation
 * DB still exists). `safeSessionId` must already be sanitized with
 * `sanitizeLeafDirectoryName`.
 */
export function getAntigravityConversationDbCandidates(safeSessionId: string): string[] {
  const candidates = [
    path.join(getAntigravityDataRoot(), 'conversations', `${safeSessionId}.db`),
    path.join(getAntigravityAcpDataRoot(), 'conversations', `${safeSessionId}.db`),
  ];
  if (!process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR?.trim()) {
    candidates.push(path.join(os.homedir(), '.gemini', 'antigravity', 'conversations', `${safeSessionId}.db`));
  }
  return candidates;
}
