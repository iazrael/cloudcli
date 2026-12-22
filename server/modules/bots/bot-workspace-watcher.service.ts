/**
 * Lightweight filesystem watcher for active Bots' workspace Markdown files
 * (`AGENTS.md`, `MEMORY.md`, and `.bot/STATE.md`).
 *
 * When a user or external tool edits those files directly on disk, emits a debounced
 * `bots_changed` WebSocket notification so open Bot workbenches and memory drawers
 * refresh immediately without polling.
 *
 * Consumers: `bots-runtime.service.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { botsDb } from '@/modules/database/index.js';
import { broadcastBotsChanged } from '@/modules/websocket/index.js';

const ROOT_WATCHED_FILES = new Set(['AGENTS.md', 'MEMORY.md']);
const BOT_DIR_WATCHED_FILES = new Set(['STATE.md']);
const DEFAULT_DEBOUNCE_MS = 250;

type WatchedBotEntry = {
  projectPath: string;
  watchers: fs.FSWatcher[];
  debounceTimer: ReturnType<typeof setTimeout> | null;
};

export type BotWorkspaceWatcher = {
  watchBot(botId: string, projectPath: string): void;
  unwatchBot(botId: string): void;
  syncAllActiveBots(): void;
  close(): void;
};

/**
 * Creates a debounced `fs.watch` coordinator for Bot workspace Markdown files.
 * Non-fatal on OS watch-limit or missing-directory errors (logs `console.warn`).
 */
export function createBotWorkspaceWatcher(options: {
  debounceMs?: number;
  onChanged?: (botId: string, reason: string) => void;
} = {}): BotWorkspaceWatcher {
  const debounceMs = Math.max(20, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const onChanged = options.onChanged ?? ((botId: string, reason: string) => {
    broadcastBotsChanged(botId, reason);
  });

  const entries = new Map<string, WatchedBotEntry>();

  const closeEntry = (entry: WatchedBotEntry): void => {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    for (const watcher of entry.watchers) {
      try {
        watcher.close();
      } catch (error) {
        console.warn('[BotWorkspaceWatcher] Error closing fs.FSWatcher:', {
          projectPath: entry.projectPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    entry.watchers = [];
  };

  const scheduleNotify = (botId: string, filename: string): void => {
    const entry = entries.get(botId);
    if (!entry) {
      return;
    }
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
    }
    const timer = setTimeout(() => {
      entry.debounceTimer = null;
      onChanged(botId, `workspace_file:${filename}`);
    }, debounceMs);
    timer.unref?.();
    entry.debounceTimer = timer;
  };

  const attachDirWatcher = (
    botId: string,
    dirPath: string,
    watchedNames: ReadonlySet<string>,
    watchers: fs.FSWatcher[],
  ): void => {
    let isDir = false;
    try {
      isDir = fs.statSync(dirPath).isDirectory();
    } catch {
      return;
    }
    if (!isDir) {
      return;
    }
    try {
      const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, rawFilename) => {
        const filename = typeof rawFilename === 'string'
          ? rawFilename
          : rawFilename
            ? String(rawFilename)
            : '';
        if (!filename || watchedNames.has(filename)) {
          scheduleNotify(botId, filename || path.basename(dirPath));
        }
      });
      watcher.on('error', (error: unknown) => {
        console.warn('[BotWorkspaceWatcher] Directory watcher error:', {
          botId,
          dirPath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      watchers.push(watcher);
    } catch (error) {
      console.warn('[BotWorkspaceWatcher] Could not attach watcher:', {
        botId,
        dirPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const watchBot = (botId: string, projectPath: string): void => {
    const normalizedPath = projectPath.trim();
    if (!botId || !normalizedPath) {
      return;
    }
    const existing = entries.get(botId);
    if (existing && existing.projectPath === normalizedPath && existing.watchers.length > 0) {
      return;
    }
    if (existing) {
      closeEntry(existing);
      entries.delete(botId);
    }

    const watchers: fs.FSWatcher[] = [];
    attachDirWatcher(botId, normalizedPath, ROOT_WATCHED_FILES, watchers);
    attachDirWatcher(botId, path.join(normalizedPath, '.bot'), BOT_DIR_WATCHED_FILES, watchers);
    if (watchers.length > 0) {
      entries.set(botId, {
        projectPath: normalizedPath,
        watchers,
        debounceTimer: null,
      });
    }
  };

  const unwatchBot = (botId: string): void => {
    const existing = entries.get(botId);
    if (!existing) {
      return;
    }
    closeEntry(existing);
    entries.delete(botId);
  };

  const syncAllActiveBots = (): void => {
    let activeBots: Array<{ bot_id: string; project_path: string }> = [];
    try {
      activeBots = botsDb.listAll({ includeArchived: false });
    } catch (error) {
      console.warn('[BotWorkspaceWatcher] Failed to list active Bots for watcher sync:', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const activeIds = new Set(activeBots.map((row) => row.bot_id));
    for (const watchedId of Array.from(entries.keys())) {
      if (!activeIds.has(watchedId)) {
        unwatchBot(watchedId);
      }
    }
    for (const row of activeBots) {
      watchBot(row.bot_id, row.project_path);
    }
  };

  const close = (): void => {
    for (const entry of entries.values()) {
      closeEntry(entry);
    }
    entries.clear();
  };

  return {
    watchBot,
    unwatchBot,
    syncAllActiveBots,
    close,
  };
}
