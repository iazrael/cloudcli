/**
 * Cursor Data Root
 *
 * Single source of truth for Cursor's local data directory (`~/.cursor` by
 * default, or `CLOUDCLI_CURSOR_DATA_DIR` when isolated in git dev mode / tests).
 *
 * @module cursor-data-root
 */

import os from 'node:os';
import path from 'node:path';

/**
 * Resolves the Cursor data root (`~/.cursor` by default).
 *
 * Consumers: `cursor-session-synchronizer.provider.ts` and
 * `cursor-sessions.provider.ts`.
 */
export function getCursorDataDir(): string {
  const override = process.env.CLOUDCLI_CURSOR_DATA_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.cursor');
}
