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
 * Consumers: `ephemeral-structured-prompt.service.ts` and unit tests.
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
 * Consumers: `ephemeral-structured-prompt.service.ts` and unit tests.
 */
export function unmarkEphemeralNativeSession(provider: LLMProvider, nativeSessionId: string): void {
  const key = buildTrackingKey(provider, nativeSessionId);
  if (!key) {
    return;
  }
  trackedEphemeralNativeSessions.delete(key);
}
