import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type {
  BotActivityEntry,
  BotActivityListResponse,
  BotActivitySummary,
  BotActivityType,
} from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

const ACTIVITY_PAGE_SIZE = 25;

type UseBotActivityResult = {
  entries: BotActivityEntry[];
  summary: BotActivitySummary | null;
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  reload: () => Promise<void>;
  loadMore: () => Promise<void>;
};

type BotActivitySnapshot = {
  botId: string;
  entries: BotActivityEntry[];
  summary: BotActivitySummary | null;
  total: number;
  hasMore: boolean;
  error: string | null;
};

function mergeEntriesById(existing: BotActivityEntry[], incoming: BotActivityEntry[]): BotActivityEntry[] {
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Manages paginated unified Bot background activity records (`GET /api/bots/:botId/activity`)
 * inside `BotMemoryPanel`'s Activity tab, guarded against Bot-switch races and pagination drift.
 */
export function useBotActivity(
  botId: string,
  typeFilter: BotActivityType | 'all',
  enabled: boolean,
): UseBotActivityResult {
  const { t } = useTranslation('bots');
  // Per-Bot timeline snapshot keyed by botId so switching Bots clears stale rows immediately.
  const [snapshot, setSnapshot] = useState<BotActivitySnapshot | null>(null);
  // Key of the latest settled query so initial loading is derived without synchronous setState in effects.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  // Sequence token while loading an appended page.
  const [loadingMoreSeq, setLoadingMoreSeq] = useState<number | null>(null);

  const activeBotIdRef = useRef(botId);
  const reqSeqRef = useRef(0);
  const offsetRef = useRef(0);
  const filterKey = `${botId}|${typeFilter}`;

  useEffect(() => {
    activeBotIdRef.current = botId;
  }, [botId]);

  const activeSnapshot = snapshot?.botId === botId ? snapshot : null;
  const entries = activeSnapshot?.entries ?? [];
  const summary = activeSnapshot?.summary ?? null;
  const total = activeSnapshot?.total ?? 0;
  const hasMore = activeSnapshot?.hasMore ?? false;
  const error = activeSnapshot?.error ?? null;
  const loading = enabled && Boolean(botId) && settledKey !== filterKey;
  const loadingMore = loadingMoreSeq !== null;

  const fetchPage = useCallback(async (offset: number, append: boolean) => {
    if (!enabled || !botId) {
      return;
    }
    const targetBotId = botId;
    const seq = ++reqSeqRef.current;
    if (append) {
      setLoadingMoreSeq(seq);
    }
    try {
      const response = await api.bots.listActivity(targetBotId, {
        type: typeFilter === 'all' ? undefined : typeFilter,
        limit: ACTIVITY_PAGE_SIZE,
        offset,
      });
      if (seq !== reqSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          entries: prev?.botId === targetBotId ? prev.entries : [],
          summary: prev?.botId === targetBotId ? prev.summary : null,
          total: prev?.botId === targetBotId ? prev.total : 0,
          hasMore: prev?.botId === targetBotId ? prev.hasMore : false,
          error: message,
        }));
        setSettledKey(filterKey);
        return;
      }
      const payload = (await response.json()) as { data?: BotActivityListResponse };
      if (seq !== reqSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      const nextEntries = Array.isArray(payload.data?.entries) ? payload.data.entries : [];
      const nextSummary = payload.data?.summary ?? null;
      const nextTotal = Number(payload.data?.total ?? nextEntries.length);
      const nextHasMore = Boolean(payload.data?.hasMore);
      if (append) {
        setSnapshot((prev) => ({
          botId: targetBotId,
          entries: mergeEntriesById(prev?.botId === targetBotId ? prev.entries : [], nextEntries),
          summary: nextSummary ?? (prev?.botId === targetBotId ? prev.summary : null),
          total: nextTotal,
          hasMore: nextHasMore,
          error: null,
        }));
        offsetRef.current = offset + nextEntries.length;
      } else {
        setSnapshot({
          botId: targetBotId,
          entries: nextEntries,
          summary: nextSummary,
          total: nextTotal,
          hasMore: nextHasMore,
          error: null,
        });
        offsetRef.current = nextEntries.length;
      }
      setSettledKey(filterKey);
    } catch (err) {
      if (seq === reqSeqRef.current && activeBotIdRef.current === targetBotId) {
        const message = err instanceof Error ? err.message : t('activity.loadFailed');
        setSnapshot((prev) => ({
          botId: targetBotId,
          entries: prev?.botId === targetBotId ? prev.entries : [],
          summary: prev?.botId === targetBotId ? prev.summary : null,
          total: prev?.botId === targetBotId ? prev.total : 0,
          hasMore: prev?.botId === targetBotId ? prev.hasMore : false,
          error: message,
        }));
        setSettledKey(filterKey);
      }
    } finally {
      setLoadingMoreSeq((prev) => (prev === seq ? null : prev));
    }
  }, [botId, enabled, filterKey, typeFilter, t]);

  const reload = useCallback(async () => {
    offsetRef.current = 0;
    await fetchPage(0, false);
  }, [fetchPage]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore) {
      return;
    }
    await fetchPage(offsetRef.current, true);
  }, [fetchPage, hasMore, loading, loadingMore]);

  useEffect(() => {
    if (!enabled || !botId) {
      return;
    }
    let active = true;
    offsetRef.current = 0;
    queueMicrotask(() => {
      if (active) {
        void fetchPage(0, false);
      }
    });
    return () => {
      active = false;
      reqSeqRef.current += 1;
    };
  }, [botId, enabled, fetchPage]);

  useEffect(() => {
    if (!enabled || !botId || typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string }>).detail;
      if (!detail?.botId || detail.botId === botId) {
        void reload();
      }
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [botId, enabled, reload]);

  return {
    entries,
    summary,
    total,
    hasMore,
    loading,
    loadingMore,
    error,
    reload,
    loadMore,
  };
}
