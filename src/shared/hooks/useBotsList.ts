import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { api, readApiErrorMessage } from '@/shared/api';
import {
  AUTH_SESSION_EXPIRED_EVENT,
  AUTH_TOKEN_REFRESHED_EVENT,
  getAuthTokenAccountScope,
} from '@/shared/authToken';
import { AUTH_ACCOUNT_CHANGED_EVENT, BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { BotSummary } from '@/shared/types';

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
  AUTH_TOKEN_REFRESHED_EVENT,
  'storage',
] as const;

// Module-level cache keyed by `<projectPath>|<includeArchived>` so remounting
// SidebarBotsList or switching filters displays the last snapshot immediately
// while revalidating in the background.
const botsListCache = new Map<string, BotSummary[]>();
const botsListListeners = new Set<() => void>();
let cacheEpoch = 0;

function readAccountScopeSafely(): string {
  try {
    return getAuthTokenAccountScope();
  } catch (error) {
    console.warn('[Bots] Could not read auth account scope from storage; falling back to anonymous scope:', error);
    return 'anonymous-or-platform';
  }
}

let lastAccountScope = readAccountScopeSafely();

function notifyBotsListListeners(): void {
  for (const listener of botsListListeners) {
    listener();
  }
}

function subscribeBotsListCache(listener: () => void): () => void {
  // Reconcile account scope when subscribers re-attach after an idle period.
  const currentScope = readAccountScopeSafely();
  if (botsListListeners.size === 0 && currentScope !== lastAccountScope) {
    lastAccountScope = currentScope;
    cacheEpoch += 1;
    botsListCache.clear();
  }
  botsListListeners.add(listener);
  return () => {
    botsListListeners.delete(listener);
  };
}

function writeBotsListCache(filterKey: string, bots: BotSummary[]): void {
  botsListCache.set(filterKey, bots);
  notifyBotsListListeners();
}

async function parseErrorResponse(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();
    return readApiErrorMessage(body) ?? fallback;
  } catch {
    return fallback;
  }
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
  const nextScope = readAccountScopeSafely();
  if (
    nextScope !== lastAccountScope
    || event.type === AUTH_ACCOUNT_CHANGED_EVENT
    || event.type === AUTH_SESSION_EXPIRED_EVENT
  ) {
    lastAccountScope = nextScope;
    clearBotsListCache();
  }
}

// Keep the invalidation listener alive across unmounts so a logout or cross-tab
// account switch while the Bots tab is hidden still clears stale cached entries.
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
 * Shared by `SidebarBotsList` (bots module) and `useSidebarController` (sidebar module).
 */
export function useBotsList({
  projectPath,
  includeArchived = false,
  enabled = true,
}: UseBotsListOptions = {}): UseBotsListResult {
  const filterKey = `${projectPath ?? ''}|${includeArchived ? '1' : '0'}`;

  // Subscribe to the module-level SWR cache entry for the active filter so tab switches render immediately.
  const cachedBots = useSyncExternalStore(
    subscribeBotsListCache,
    () => botsListCache.get(filterKey),
    () => undefined,
  );
  // Subscribe to the cache invalidation epoch so logout/account switches force a fresh cold-start fetch.
  const epoch = useSyncExternalStore(
    subscribeBotsListCache,
    () => cacheEpoch,
    () => 0,
  );

  const requestKey = `${epoch}|${filterKey}`;
  const hasCached = cachedBots !== undefined;

  // Key of the last settled fetch so cold-start loading state can be derived without sync setState in effects.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  // Request key of an in-flight explicit manual reload so switching filters discards stale manual spinners immediately.
  const [manualLoadingKey, setManualLoadingKey] = useState<string | null>(null);
  // Latest fetch error tagged by requestKey so switching filters or accounts discards stale errors automatically.
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const requestSeqRef = useRef(0);

  const runFetch = useCallback(async (isCancelled?: () => boolean) => {
    if (!enabled) {
      return;
    }
    const seq = ++requestSeqRef.current;
    const requestEpoch = cacheEpoch;
    const keyAtStart = `${requestEpoch}|${filterKey}`;
    const isStale = () => (
      Boolean(isCancelled?.())
      || seq !== requestSeqRef.current
      || requestEpoch !== cacheEpoch
    );

    try {
      const response = await api.bots.list({ projectPath, includeArchived });
      if (isStale()) {
        return;
      }
      if (!response.ok) {
        const message = await parseErrorResponse(response, `HTTP ${response.status}`);
        if (isStale()) {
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
      if (isStale()) {
        return;
      }
      const nextBots = Array.isArray(payload.data?.bots) ? payload.data.bots : [];
      setErrorState(null);
      writeBotsListCache(filterKey, nextBots);
      setSettledKey(keyAtStart);
    } catch (err) {
      if (isStale()) {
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
      if (!isStale()) {
        setManualLoadingKey(null);
      }
    }
  }, [enabled, filterKey, includeArchived, projectPath]);

  const reload = useCallback(async () => {
    if (!enabled) {
      return;
    }
    const keyAtStart = `${cacheEpoch}|${filterKey}`;
    if (!botsListCache.has(filterKey)) {
      setManualLoadingKey(keyAtStart);
    }
    setErrorState(null);
    await runFetch();
  }, [enabled, filterKey, runFetch]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        return runFetch(() => cancelled);
      }
      return undefined;
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, epoch, runFetch]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = () => {
      void runFetch();
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [enabled, runFetch]);

  const error = errorState?.key === requestKey ? errorState.message : null;
  const loading = enabled && !hasCached && (manualLoadingKey === requestKey || settledKey !== requestKey);
  return {
    bots: cachedBots ?? EMPTY_BOTS,
    loading,
    error,
    reload,
  };
}
