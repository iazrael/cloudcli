/**
 * Claude Data Root
 *
 * Defines the narrow part of Claude's local data tree that other CloudCLI
 * modules may consume. Provider credentials and settings deliberately stay
 * outside every exported read-only root.
 *
 * @module claude-data-root
 */

import os from 'node:os';
import path from 'node:path';

/**
 * Resolves the Claude CLI configuration/data directory (`~/.claude` by default,
 * or `CLAUDE_CONFIG_DIR` when isolated in dev/test environments).
 *
 * Consumers: `claude-data-root.ts`, `claude-session-synchronizer.provider.ts`,
 * and `claude-sessions.provider.ts`.
 */
export function getClaudeConfigDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.claude');
}

/**
 * Returns the Claude project directory whose artifacts may be opened read-only
 * by the File Tree module when Claude references them in chat. The wider
 * `~/.claude` directory is intentionally excluded because it also contains
 * credentials and settings.
 */
export function getClaudeExternalReadOnlyRoots(): string[] {
  return [path.join(getClaudeConfigDir(), 'projects')];
}
