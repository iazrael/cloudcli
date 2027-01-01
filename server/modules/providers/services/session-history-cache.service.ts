import fsp from 'node:fs/promises';

import type { FetchHistoryResult } from '@/shared/types.js';

/**
 * Full-transcript cache for session history reads.
 *
 * Every provider history reader materializes the complete normalized
 * transcript and then slices out the requested page, so serving a 20-row page
 * of a large session re-read and re-parsed the whole transcript file on every
 * request — opening a session, each older page while scrolling up, and every
 * post-turn refresh. For a multi-megabyte JSONL that is most of a second of
 * CPU per request.
 *
 * Entries are keyed by app session id and validated with one `stat` per
 * request against the transcript file's identity (path + mtime + size), so
 * only the first read after the file changes pays the parse. Anything that
 * rewrites history (a new turn, an edit, a rewind, a fork) touches the file
 * and invalidates naturally.
 *
 * One thing the file cannot tell: whether the CLI process behind the session
 * is still running. Claude's history reader answers a background agent's
 * status from that, so a session's entry is also dropped explicitly when its
 * process starts or ends (`invalidate`) — otherwise a page read while the
 * process was up would keep reporting `running` after it had gone, until the
 * next row happened to land in the file.
 *
 * Only history readers that read `jsonl_path` itself may use this cache —
 * callers pass `transcriptPath: null` for providers whose messages live
 * elsewhere (Cursor's store.db, OpenCode's shared SQLite), which bypasses
 * caching entirely.
 */

type CacheEntry = {
  transcriptPath: string;
  mtimeMs: number;
  /** Source file size, used only for stat invalidation. */
  size: number;
  retainedBytes: number;
  full: FetchHistoryResult;
};

type GetFullHistoryArgs = {
  sessionId: string;
  /** Path of the file the provider's history reader actually parses, or null to bypass. */
  transcriptPath: string | null | undefined;
  /** Loads the complete transcript (`limit: null, offset: 0`) from the provider. */
  loadFull: () => Promise<FetchHistoryResult>;
};

/**
 * Budget normalized content, not source file size: a tiny source can expand
 * into many rows, while a large image-heavy source becomes small references.
 * UTF-16 strings and per-row objects are conservatively charged in addition
 * to the serialized shape. An oversized entry is served without retaining it.
 *
 * Sized to keep one very long session resident (~40 MB for a 1,200-message
 * transcript): the total budget is also the per-entry ceiling, so the largest
 * single entry fits while the LRU still evicts the previous giant to stay
 * within budget.
 */
const MAX_CACHED_HISTORY_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;

/** Serialized row by row: one string for a long history would be tens of megabytes. */
function estimateRetainedBytes({ messages, ...rest }: FetchHistoryResult): number {
  let bytes = Buffer.byteLength(JSON.stringify(rest)) * 2;
  for (const message of messages) {
    bytes += Buffer.byteLength(JSON.stringify(message)) * 2 + 128;
  }
  return bytes;
}

export function createSessionHistoryCache(
  maxTotalBytes = MAX_CACHED_HISTORY_BYTES,
  maxEntries = MAX_CACHE_ENTRIES,
) {
  const entries = new Map<string, CacheEntry>();
  const pendingLoads = new Map<string, Promise<FetchHistoryResult>>();

  function evictOverBudget(): void {
    let totalBytes = 0;
    for (const entry of entries.values()) {
      totalBytes += entry.retainedBytes;
    }
    for (const key of entries.keys()) {
      if (totalBytes <= maxTotalBytes && entries.size <= maxEntries) {
        break;
      }
      totalBytes -= entries.get(key)!.retainedBytes;
      entries.delete(key);
    }
  }

  /**
   * The session's cached history if its file is still as it was when loaded,
   * marking it as most recently used. Otherwise the entry is dropped before
   * returning so `getFullHistory` does not hold the stale history while its
   * replacement is being read.
   */
  function takeCurrentHistory(
    sessionId: string,
    transcriptPath: string,
    stat: { mtimeMs: number; size: number },
  ): FetchHistoryResult | null {
    const cached = entries.get(sessionId);
    entries.delete(sessionId);
    if (
      !cached
      || cached.transcriptPath !== transcriptPath
      || cached.mtimeMs !== stat.mtimeMs
      || cached.size !== stat.size
    ) {
      return null;
    }

    entries.set(sessionId, cached);
    return cached.full;
  }

  return {
    /**
     * Returns the session's full transcript through the cache, or null when
     * the session is not cacheable (no transcript path, or the file cannot be
     * stat'ed) — the caller then falls back to a plain provider read.
     */
    async getFullHistory({ sessionId, transcriptPath, loadFull }: GetFullHistoryArgs): Promise<FetchHistoryResult | null> {
      if (!transcriptPath) {
        return null;
      }

      let stat;
      try {
        stat = await fsp.stat(transcriptPath);
      } catch {
        entries.delete(sessionId);
        return null;
      }
      if (!stat.isFile()) {
        entries.delete(sessionId);
        return null;
      }

      // Drop an outdated history before reading its replacement so both are
      // never held in memory at once.
      const current = takeCurrentHistory(sessionId, transcriptPath, stat);
      if (current) {
        return current;
      }

      // Concurrent requests for the same session share one parse. The file may
      // gain rows while the load runs; the pre-load stat is what the entry is
      // keyed by, so the next request would see a changed stat and re-read.
      const pending = pendingLoads.get(sessionId);
      if (pending) {
        return pending;
      }

      const load = loadFull().then((full) => {
        entries.delete(sessionId);
        entries.set(sessionId, {
          transcriptPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          retainedBytes: estimateRetainedBytes(full),
          full,
        });
        evictOverBudget();
        return full;
      });
      pendingLoads.set(sessionId, load);
      try {
        return await load;
      } finally {
        pendingLoads.delete(sessionId);
      }
    },

    /** Forgets a session's entry so the next read re-parses its transcript. */
    invalidate(sessionId: string): void {
      entries.delete(sessionId);
    },
  };
}

export const sessionHistoryCache = createSessionHistoryCache();
