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
import type { BotWorkspaceWatcher } from '@/shared/types.js';

const ROOT_WATCHED_FILES = new Set(['AGENTS.md', 'MEMORY.md']);
const BOT_DIR_WATCHED_FILES = new Set(['STATE.md']);
const DEFAULT_DEBOUNCE_MS = 250;

type WatchedBotEntry = {
  projectPath: string;
  rootWatcher: fs.FSWatcher | null;
  botDirWatcher: fs.FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
};

/**
 * Creates a debounced `fs.watch` coordinator for Bot workspace Markdown files.
 * Logs filesystem errors instead of swallowing them and automatically attaches the
 * `.bot/` watcher when `.bot/` appears after initial registration.
 * Consumed by `bots-runtime.service.ts` and unit tests.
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

  const closeSingleWatcher = (watcher: fs.FSWatcher | null, projectPath: string): void => {
    if (!watcher) {
      return;
    }
    try {
      watcher.close();
    } catch (error) {
      console.warn('[BotWorkspaceWatcher] Error closing fs.FSWatcher:', {
        projectPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const closeEntry = (entry: WatchedBotEntry): void => {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    closeSingleWatcher(entry.rootWatcher, entry.projectPath);
    closeSingleWatcher(entry.botDirWatcher, entry.projectPath);
    entry.rootWatcher = null;
    entry.botDirWatcher = null;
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
    onEventExtra?: (filename: string) => void,
  ): fs.FSWatcher | null => {
    let isDir = false;
    try {
      isDir = fs.statSync(dirPath).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      console.warn('[BotWorkspaceWatcher] Could not stat directory to watch:', {
        botId,
        dirPath,
        code: code ?? 'UNKNOWN',
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (!isDir) {
      console.warn('[BotWorkspaceWatcher] Watch target is not a directory:', {
        botId,
        dirPath,
      });
      return null;
    }
    try {
      const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, rawFilename) => {
        const filename = typeof rawFilename === 'string'
          ? rawFilename
          : rawFilename
            ? String(rawFilename)
            : '';
        onEventExtra?.(filename);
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
      return watcher;
    } catch (error) {
      console.warn('[BotWorkspaceWatcher] Could not attach watcher:', {
        botId,
        dirPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const ensureBotDirWatcher = (botId: string, entry: WatchedBotEntry): void => {
    if (entry.botDirWatcher) {
      return;
    }
    entry.botDirWatcher = attachDirWatcher(
      botId,
      path.join(entry.projectPath, '.bot'),
      BOT_DIR_WATCHED_FILES,
    );
  };

  const watchBot = (botId: string, projectPath: string): void => {
    const normalizedPath = projectPath.trim();
    if (!botId || !normalizedPath) {
      return;
    }
    const existing = entries.get(botId);
    if (existing && existing.projectPath === normalizedPath) {
      if (existing.rootWatcher && existing.botDirWatcher) {
        return;
      }
      if (!existing.rootWatcher) {
        existing.rootWatcher = attachDirWatcher(
          botId,
          normalizedPath,
          ROOT_WATCHED_FILES,
          (filename) => {
            if (!existing.botDirWatcher && (!filename || filename === '.bot')) {
              ensureBotDirWatcher(botId, existing);
            }
          },
        );
      }
      ensureBotDirWatcher(botId, existing);
      if (!existing.rootWatcher && !existing.botDirWatcher) {
        entries.delete(botId);
      }
      return;
    }
    if (existing) {
      closeEntry(existing);
      entries.delete(botId);
    }

    const entry: WatchedBotEntry = {
      projectPath: normalizedPath,
      rootWatcher: null,
      botDirWatcher: null,
      debounceTimer: null,
    };
    entry.rootWatcher = attachDirWatcher(
      botId,
      normalizedPath,
      ROOT_WATCHED_FILES,
      (filename) => {
        if (!entry.botDirWatcher && (!filename || filename === '.bot')) {
          ensureBotDirWatcher(botId, entry);
        }
      },
    );
    ensureBotDirWatcher(botId, entry);
    if (entry.rootWatcher || entry.botDirWatcher) {
      entries.set(botId, entry);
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
