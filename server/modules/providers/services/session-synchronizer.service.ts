import path from 'node:path';
import { access } from 'node:fs/promises';

import { scanStateDb, sessionsDb } from '@/modules/database/index.js';
import {
  getAntigravityBrainRoots,
  getAntigravityConversationDbCandidates,
} from '@/modules/providers/list/antigravity/antigravity-data-root.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { LLMProvider, ProviderSessionFileSynchronizationDelta } from '@/shared/types.js';
import { sanitizeLeafDirectoryName } from '@/shared/utils.js';

type SessionSynchronizeResult = {
  processedByProvider: Partial<Record<LLMProvider, number>>;
  /** Indexed sessions dropped because their transcript file no longer exists. */
  prunedOrphans: number;
  failures: string[];
};

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolves the mount-check root for an indexed transcript path.
 *
 * Most providers keep multiple session files in a shared project directory, so
 * checking `path.dirname(jsonlPath)` distinguishes a deleted session from an
 * unmounted volume. Antigravity gives every session its own subdirectory tree
 * (`<brainRoot>/<id>/.system_generated/logs/transcript.jsonl`), which is
 * removed wholesale on cleanup — check the enclosing `brain` root instead.
 */
const resolveOrphanCheckDirectory = (provider: string, jsonlPath: string): string => {
  if (provider === 'antigravity') {
    const normalizedPath = path.resolve(jsonlPath);
    for (const brainRoot of getAntigravityBrainRoots()) {
      const normalizedRoot = path.resolve(brainRoot);
      const relative = path.relative(normalizedRoot, normalizedPath);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return normalizedRoot;
      }
    }
  }
  return path.dirname(jsonlPath);
};

/**
 * Antigravity keeps a durable `conversations/<id>.db` beside the per-session
 * brain directory; a session whose brain transcript disappeared is only an
 * orphan once its conversation database is gone too.
 */
const hasAntigravityConversationDb = async (nativeSessionId: string | null): Promise<boolean> => {
  if (!nativeSessionId) {
    return false;
  }
  try {
    const safeId = sanitizeLeafDirectoryName(nativeSessionId, 'antigravity session id');
    for (const candidate of getAntigravityConversationDbCandidates(safeId)) {
      if (await pathExists(candidate)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
};

/**
 * Removes indexed sessions whose transcript file has disappeared from disk.
 *
 * Nothing else deletes these rows: the synchronizers only ever upsert, and the
 * watcher reacts to `add`/`change` but not `unlink`. A transcript removed by
 * hand — or written by a test run that pointed at the real `~/.claude` — left a
 * permanent sidebar entry that opened an empty "Untitled" session.
 *
 * A row is only dropped when its *containing directory* (or for Antigravity,
 * its enclosing `brain` root) still exists. That keeps an unmounted or
 * not-yet-created home from being read as "every transcript was deleted" and
 * wiping the whole index.
 */
const pruneOrphanedSessions = async (): Promise<number> => {
  const knownDirectoryExists = new Map<string, boolean>();
  let pruned = 0;

  for (const {
    session_id: sessionId,
    provider,
    provider_session_id: providerSessionId,
    jsonl_path: jsonlPath,
  } of sessionsDb.getSessionsWithTranscriptPath()) {
    // Retired rows are historical metadata. Never infer deletion from a missing native file.
    if (provider === 'cursor' || await pathExists(jsonlPath)) {
      continue;
    }

    const directory = resolveOrphanCheckDirectory(provider, jsonlPath);
    let directoryExists = knownDirectoryExists.get(directory);
    if (directoryExists === undefined) {
      directoryExists = await pathExists(directory);
      knownDirectoryExists.set(directory, directoryExists);
    }

    if (!directoryExists) {
      continue;
    }

    if (provider === 'antigravity' && await hasAntigravityConversationDb(providerSessionId ?? sessionId)) {
      continue;
    }

    if (sessionsDb.deleteSessionById(sessionId)) {
      pruned += 1;
    }
  }

  return pruned;
};

/**
 * The scan that every `synchronizeSessions()` caller shares while it runs.
 *
 * Opening the UI fires `/api/projects` and `/api/projects/archived` at once,
 * and each used to start its own full provider scan from the same
 * `last_scanned_at` cursor: identical work over identical transcripts,
 * contending for the same synchronous SQLite writes and doubling how long the
 * sidebar sits on its loading screen. Callers that arrive while a scan is
 * already running now await that scan instead of starting another.
 */
let inFlightSynchronization: Promise<SessionSynchronizeResult> | null = null;

/**
 * Runs all provider synchronizers and updates scan_state.last_scanned_at.
 */
async function runSessionSynchronization(): Promise<SessionSynchronizeResult> {
  const lastScanAt = scanStateDb.getLastScannedAt();
  const scanBoundary = new Date();
  // Derived from the registry so a new provider never needs a hand-written
  // entry here.
  const processedByProvider = Object.fromEntries(
    providerRegistry.listProviders().map((provider) => [provider.id, 0]),
  ) as Partial<Record<LLMProvider, number>>;
  const failures: string[] = [];

  const results = await Promise.allSettled(
    providerRegistry.listProviders().map(async (provider) => ({
      provider: provider.id,
      processed: await provider.sessionSynchronizer.synchronize(lastScanAt ?? undefined),
    }))
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      processedByProvider[result.value.provider] = result.value.processed;
      continue;
    }

    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    failures.push(reason);
  }

  // Pruning is skipped after a partial sync: a provider that just failed may
  // not have re-indexed transcripts it would otherwise have re-created.
  const prunedOrphans = failures.length === 0 ? await pruneOrphanedSessions() : 0;

  if (failures.length === 0) {
    scanStateDb.updateLastScannedAt(scanBoundary);
  } else {
    console.warn(
      `[Sessions] Skipping scan_state cursor advance because ${failures.length} provider sync(s) failed.`,
    );
  }

  return {
    processedByProvider,
    prunedOrphans,
    failures,
  };
}

/**
 * Orchestrates provider-specific session indexers and indexed-session lifecycle operations.
 */
export const sessionSynchronizerService = {
  /**
   * Scans every provider for new or changed sessions, coalescing concurrent
   * callers onto a single scan.
   */
  async synchronizeSessions(): Promise<SessionSynchronizeResult> {
    if (inFlightSynchronization) {
      return inFlightSynchronization;
    }

    inFlightSynchronization = runSessionSynchronization().finally(() => {
      inFlightSynchronization = null;
    });

    return inFlightSynchronization;
  },

  /**
   * Indexes one provider artifact file without running a full provider rescan.
   */
  async synchronizeProviderFile(
    provider: LLMProvider,
    filePath: string
  ): Promise<{
    provider: LLMProvider;
    indexed: boolean;
    sessionId: string | null;
    removedSessionIds: string[];
  }> {
    const resolvedProvider = providerRegistry.resolveProvider(provider);
    const synchronizer = resolvedProvider.sessionSynchronizer;
    const lifecycleDelta: ProviderSessionFileSynchronizationDelta = synchronizer.synchronizeFileWithLifecycle
      ? await synchronizer.synchronizeFileWithLifecycle(filePath)
      : { updatedSessionId: await synchronizer.synchronizeFile(filePath), removedSessionIds: [] };
    return {
      provider,
      indexed: Boolean(lifecycleDelta.updatedSessionId),
      sessionId: lifecycleDelta.updatedSessionId,
      removedSessionIds: lifecycleDelta.removedSessionIds,
    };
  },
};
