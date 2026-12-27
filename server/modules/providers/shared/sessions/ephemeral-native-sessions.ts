import { hasConnection, sessionsDb } from '@/modules/database/index.js';
import type { LLMProvider } from '@/shared/types.js';

const MAX_TRACKED_EPHEMERAL_SESSIONS = 500;

/**
 * In-memory set of provider-native session ids created by ephemeral one-shot
 * runs (such as background Bot consolidation).
 *
 * Keyed by `${provider}:${nativeSessionId}` in insertion order so the oldest
 * entry can be evicted if native storage purges ever fail repeatedly.
 */
const trackedEphemeralNativeSessions = new Map<string, number>();

/**
 * Bounded record of when each ephemeral native session id was unmarked after
 * native storage purge. Lets an in-flight synchronizer scan detect that a row
 * it read before the purge was cleaned up while it awaited async work.
 */
const unmarkedEphemeralNativeSessions = new Map<string, number>();

function buildTrackingKey(provider: LLMProvider, nativeSessionId: string): string | null {
  const normalized = nativeSessionId.trim();
  if (!normalized) {
    return null;
  }
  return `${provider}:${normalized}`;
}

/**
 * Registers a provider-native session id as ephemeral so SQLite synchronizers
 * skip it before native storage purge completes.
 *
 * Consumers: `ephemeral-structured-prompt.service.ts`, `zcode-side-question.ts`, and unit tests.
 */
export function markEphemeralNativeSession(provider: LLMProvider, nativeSessionId: string): void {
  const key = buildTrackingKey(provider, nativeSessionId);
  if (!key) {
    return;
  }

  // Refresh insertion order on re-mark.
  trackedEphemeralNativeSessions.delete(key);
  trackedEphemeralNativeSessions.set(key, Date.now());

  if (trackedEphemeralNativeSessions.size > MAX_TRACKED_EPHEMERAL_SESSIONS) {
    const oldestKey = trackedEphemeralNativeSessions.keys().next().value;
    if (oldestKey !== undefined) {
      trackedEphemeralNativeSessions.delete(oldestKey);
    }
  }
}

/**
 * Returns true when `nativeSessionId` belongs to an active or unpurged
 * ephemeral run for `provider` and must never be indexed into `sessions`.
 *
 * Consumers: `sqlite-session-synchronizer.provider.ts` and unit tests.
 */
export function isEphemeralNativeSession(provider: LLMProvider, nativeSessionId: string): boolean {
  const key = buildTrackingKey(provider, nativeSessionId);
  if (!key) {
    return false;
  }
  return trackedEphemeralNativeSessions.has(key);
}

/**
 * Removes a tracked ephemeral native session id after its native storage has
 * been purged.
 *
 * Consumers: `ephemeral-structured-prompt.service.ts`, `antigravity-fork.provider.ts`,
 * `zcode-side-question.ts`, and unit tests.
 */
export function unmarkEphemeralNativeSession(provider: LLMProvider, nativeSessionId: string): void {
  const key = buildTrackingKey(provider, nativeSessionId);
  if (!key) {
    return;
  }
  const wasTracked = trackedEphemeralNativeSessions.delete(key);
  if (wasTracked) {
    unmarkedEphemeralNativeSessions.delete(key);
    unmarkedEphemeralNativeSessions.set(key, Date.now());
    if (unmarkedEphemeralNativeSessions.size > MAX_TRACKED_EPHEMERAL_SESSIONS) {
      const oldestKey = unmarkedEphemeralNativeSessions.keys().next().value;
      if (oldestKey !== undefined) {
        unmarkedEphemeralNativeSessions.delete(oldestKey);
      }
    }
  }
}

/**
 * Returns true when `nativeSessionId` finished its ephemeral purge at or after
 * `sinceMs`. Used by `sqlite-session-synchronizer.provider.ts` after async
 * placement lookups so a scan that read a pre-purge snapshot never resurrects
 * the deleted shadow row.
 */
export function wasEphemeralNativeSessionUnmarkedSince(
  provider: LLMProvider,
  nativeSessionId: string,
  sinceMs: number,
): boolean {
  const key = buildTrackingKey(provider, nativeSessionId);
  if (!key) {
    return false;
  }
  const unmarkedAt = unmarkedEphemeralNativeSessions.get(key);
  return unmarkedAt !== undefined && unmarkedAt >= sinceMs;
}

/** One-shot prompts and side questions can race the SQLite session watcher. Returns true when a shadow row was removed. */
export function removeShadowedEphemeralSession(
  provider: 'zcode' | 'antigravity' | 'opencode',
  nativeSessionId: string,
): boolean {
  if (!hasConnection()) {
    return false;
  }
  try {
    const existing = sessionsDb.getSessionById(nativeSessionId);
    // Only remove externally discovered shadow rows (`session_id === provider_session_id`,
    // unbound to any Bot); never touch user-created app sessions.
    if (
      existing
      && existing.provider === provider
      && existing.provider_session_id === nativeSessionId
      && !existing.bot_id
    ) {
      return sessionsDb.deleteSessionById(existing.session_id);
    }
    return false;
  } catch (error: unknown) {
    console.warn('[EphemeralPrompt] Failed to remove shadowed ephemeral app session row:', {
      provider,
      nativeSessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
