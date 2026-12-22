import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';
import { AUTH_SESSION_EXPIRED_EVENT, getAuthTokenAccountScope } from '@/shared/authToken';
import { AUTH_ACCOUNT_CHANGED_EVENT, BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { BotSummary } from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type UseBotsListOptions = {
  /** Optional project path filter; omitted loads Bots across all active projects. */
  projectPath?: string;
  includeArchived?: boolean;
  enabled?: boolean;
};

type UseBotsListResult = {
  bots: BotSummary[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

const EMPTY_BOTS: BotSummary[] = [];
const ACCOUNT_INVALIDATION_EVENTS = [
  AUTH_ACCOUNT_CHANGED_EVENT,
  AUTH_SESSION_EXPIRED_EVENT,
  'storage',
] as const;

// Module-level cache keyed by `<projectPath>|<includeArchived>` so remounting
// SidebarBotsList or switching filters displays the last snapshot immediately
// while revalidating in the background.
const botsListCache = new Map<string, BotSummary[]>();
const botsListListeners = new Set<() => void>();
let cacheEpoch = 0;
let lastAccountScope = getAuthTokenAccountScope();

function notifyBotsListListeners(): void {
  for (const listener of botsListListeners) {
    listener();
  }
}

function subscribeBotsListCache(listener: () => void): () => void {
  botsListListeners.add(listener);
  return () => {
    botsListListeners.delete(listener);
  };
}

function writeBotsListCache(filterKey: string, bots: BotSummary[]): void {
  botsListCache.set(filterKey, bots);
  notifyBotsListListeners();
}

/**
 * Clears all cached Bot lists and invalidates any in-flight fetches.
 * Triggered automatically on logout/account switch and callable from tests.
 */
export function clearBotsListCache(): void {
  cacheEpoch += 1;
  botsListCache.clear();
  notifyBotsListListeners();
}

function handleAccountInvalidation(event: Event): void {
  if (event instanceof StorageEvent && event.key !== 'auth-token' && event.key !== null) {
    return;
  }
  const nextScope = getAuthTokenAccountScope();
  if (
    nextScope !== lastAccountScope
    || event.type === AUTH_ACCOUNT_CHANGED_EVENT
    || event.type === AUTH_SESSION_EXPIRED_EVENT
  ) {
    lastAccountScope = nextScope;
    clearBotsListCache();
  }
}

// Keep the invalidation listener alive across unmounts so a logout while the
// Bots tab is hidden still clears stale cached entries.
if (typeof window !== 'undefined') {
  for (const eventName of ACCOUNT_INVALIDATION_EVENTS) {
    window.addEventListener(eventName, handleAccountInvalidation);
  }
  import.meta.hot?.dispose(() => {
    for (const eventName of ACCOUNT_INVALIDATION_EVENTS) {
      window.removeEventListener(eventName, handleAccountInvalidation);
    }
  });
}

/**
 * Loads project-scoped or global Bot summaries from `GET /api/bots` with
 * module-level stale-while-revalidate caching, account-change invalidation,
 * and live synchronization with `BOTS_CHANGED_EVENT`.
 *
 * Used by `SidebarBotsList` and `useSidebarController` (via `@/modules/bots`).
 */
export function useBotsList({
  projectPath,
  includeArchived = false,
  enabled = true,
}: UseBotsListOptions = {}): UseBotsListResult {
  const filterKey = `${projectPath ?? ''}|${includeArchived ? '1' : '0'}`;

  const cachedBots = useSyncExternalStore(
    subscribeBotsListCache,
    () => botsListCache.get(filterKey),
    () => undefined,
  );
  const epoch = useSyncExternalStore(
    subscribeBotsListCache,
    () => cacheEpoch,
    () => 0,
  );

  const requestKey = `${epoch}|${filterKey}`;
  const hasCached = cachedBots !== undefined;

  // Key of the last settled fetch so cold-start loading state can be derived without sync setState in effects.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  // True while an explicit manual retry/reload is in flight for an uncached filter.
  const [manualLoading, setManualLoading] = useState<boolean>(false);
  // Latest fetch error tagged by requestKey so switching filters or accounts discards stale errors automatically.
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const requestSeqRef = useRef(0);

  const fetchBots = useCallback(async (isManual: boolean) => {
    if (!enabled) {
      return;
    }
    const seq = ++requestSeqRef.current;
    const requestEpoch = cacheEpoch;
    const keyAtStart = `${requestEpoch}|${filterKey}`;
    const hadCacheAtStart = botsListCache.has(filterKey);

    if (isManual) {
      if (!hadCacheAtStart) {
        setManualLoading(true);
      }
      setErrorState(null);
    }

    try {
      const response = await api.bots.list({ projectPath, includeArchived });
      if (seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
        return;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
          return;
        }
        if (botsListCache.has(filterKey)) {
          console.warn('[Bots] Background refresh failed, keeping cached list:', message);
        } else {
          setErrorState({ key: keyAtStart, message });
        }
        setSettledKey(keyAtStart);
        return;
      }
      const payload = (await response.json()) as {
        success?: boolean;
        data?: { bots?: BotSummary[] };
      };
      if (seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
        return;
      }
      const nextBots = Array.isArray(payload.data?.bots) ? payload.data.bots : [];
      setErrorState(null);
      writeBotsListCache(filterKey, nextBots);
      setSettledKey(keyAtStart);
    } catch (err) {
      if (seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to load bots.';
      if (botsListCache.has(filterKey)) {
        console.warn('[Bots] Background refresh failed, keeping cached list:', message);
      } else {
        setErrorState({ key: keyAtStart, message });
      }
      setSettledKey(keyAtStart);
    } finally {
      if (seq === requestSeqRef.current && requestEpoch === cacheEpoch) {
        setManualLoading(false);
      }
    }
  }, [enabled, filterKey, includeArchived, projectPath]);

  const reload = useCallback(async () => {
    await fetchBots(true);
  }, [fetchBots]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    const requestEpoch = epoch;
    const keyAtStart = `${requestEpoch}|${filterKey}`;

    void (async () => {
      try {
        const response = await api.bots.list({ projectPath, includeArchived });
        if (cancelled || seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
          return;
        }
        if (!response.ok) {
          const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
          if (cancelled || seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
            return;
          }
          if (botsListCache.has(filterKey)) {
            console.warn('[Bots] Background refresh failed, keeping cached list:', message);
          } else {
            setErrorState({ key: keyAtStart, message });
          }
          setSettledKey(keyAtStart);
          return;
        }
        const payload = (await response.json()) as {
          success?: boolean;
          data?: { bots?: BotSummary[] };
        };
        if (cancelled || seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
          return;
        }
        const nextBots = Array.isArray(payload.data?.bots) ? payload.data.bots : [];
        setErrorState(null);
        writeBotsListCache(filterKey, nextBots);
        setSettledKey(keyAtStart);
      } catch (err) {
        if (cancelled || seq !== requestSeqRef.current || requestEpoch !== cacheEpoch) {
          return;
        }
        const message = err instanceof Error ? err.message : 'Failed to load bots.';
        if (botsListCache.has(filterKey)) {
          console.warn('[Bots] Background refresh failed, keeping cached list:', message);
        } else {
          setErrorState({ key: keyAtStart, message });
        }
        setSettledKey(keyAtStart);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, epoch, filterKey, includeArchived, projectPath]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = () => {
      void fetchBots(false);
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [enabled, fetchBots]);

  const error = errorState?.key === requestKey ? errorState.message : null;
  const loading = enabled && !hasCached && (manualLoading || settledKey !== requestKey);
  return {
    bots: cachedBots ?? EMPTY_BOTS,
    loading,
    error,
    reload,
  };
}
