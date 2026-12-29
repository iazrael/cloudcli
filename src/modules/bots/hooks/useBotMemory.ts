import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type {
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryListResponse,
  BotMemoryTier,
  UndoBotMemoryOpResult,
} from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

const MEMORY_PAGE_SIZE = 20;

type UseBotMemoryOptions = {
  botId: string;
  query: string;
  tier?: BotMemoryTier | 'all';
  category: BotMemoryCategory | 'all';
  includeInvalidated: boolean;
  enabled?: boolean;
};

type UseBotMemoryResult = {
  records: BotMemoryInspectRecord[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  invalidatingId: string | null;
  undoingOpId: string | null;
  rebuilding: boolean;
  reload: () => Promise<void>;
  loadMore: () => Promise<void>;
  invalidateRecord: (recordId: string) => Promise<boolean>;
  undoOp: (opId: string) => Promise<UndoBotMemoryOpResult | null>;
  rebuildIndex: () => Promise<number | null>;
};

/**
 * Manages paginated memory ledger querying, invalidation, and atomic FTS5 rebuild
 * for one Bot inside `BotMemoryPanel`.
 */
export function useBotMemory({
  botId,
  query,
  tier = 'semantic',
  category,
  includeInvalidated,
  enabled = true,
}: UseBotMemoryOptions): UseBotMemoryResult {
  // Currently loaded memory records matching the active search/filter criteria.
  const [records, setRecords] = useState<BotMemoryInspectRecord[]>([]);
  // Total number of matching records reported by the backend for pagination & badges.
  const [total, setTotal] = useState(0);
  // Whether another page can be fetched via `loadMore`.
  const [hasMore, setHasMore] = useState(false);
  // Key of the last settled query criteria so initial/filter-change loading is derived without setState in effects.
  const [settledFilterKey, setSettledFilterKey] = useState<string | null>(null);
  // Active request sequence for explicit manual reloads (cleared on completion or newer filter settle).
  const [manualLoadingSeq, setManualLoadingSeq] = useState<number | null>(null);
  // Active pagination request token keyed by filter criteria so switching filters never locks `loadingMore`.
  const [loadingMoreToken, setLoadingMoreToken] = useState<{ seq: number; filterKey: string } | null>(null);
  // Latest API error surfaced inside the memory ledger tab.
  const [error, setError] = useState<string | null>(null);
  // Record id currently being marked invalidated so its button can disable cleanly.
  const [invalidatingId, setInvalidatingId] = useState<string | null>(null);
  // Ledger opId currently being reverted via append-only undo so its button can disable cleanly.
  const [undoingOpId, setUndoingOpId] = useState<string | null>(null);
  // True while an atomic ledger-to-FTS5 rebuild is in progress.
  const [rebuilding, setRebuilding] = useState(false);

  const requestSeqRef = useRef(0);
  const offsetRef = useRef(0);
  const filterKey = `${botId}|${query.trim()}|${tier}|${category}|${includeInvalidated ? '1' : '0'}`;

  const fetchPage = useCallback(async (offset: number, append: boolean) => {
    if (!enabled || !botId) {
      return;
    }
    const seq = ++requestSeqRef.current;
    if (append) {
      setLoadingMoreToken({ seq, filterKey });
    } else {
      setManualLoadingSeq(seq);
      setLoadingMoreToken(null);
    }
    setError(null);
    try {
      const response = await api.bots.listMemory(botId, {
        query: query.trim() || undefined,
        tier: tier === 'all' ? undefined : tier,
        category: category === 'all' ? undefined : category,
        includeInvalidated,
        limit: MEMORY_PAGE_SIZE,
        offset,
      });
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq === requestSeqRef.current) {
          setError(message);
          setSettledFilterKey(filterKey);
        }
        return;
      }
      const payload = (await response.json()) as {
        success?: boolean;
        data?: BotMemoryListResponse;
      };
      if (seq !== requestSeqRef.current) {
        return;
      }
      const nextRecords = Array.isArray(payload.data?.records) ? payload.data.records : [];
      const nextTotal = Number(payload.data?.total ?? nextRecords.length);
      const nextHasMore = Boolean(payload.data?.hasMore);
      if (append) {
        setRecords((prev) => [...prev, ...nextRecords]);
        offsetRef.current = offset + nextRecords.length;
      } else {
        setRecords(nextRecords);
        offsetRef.current = nextRecords.length;
      }
      setTotal(nextTotal);
      setHasMore(nextHasMore);
      setSettledFilterKey(filterKey);
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to load memory records.');
        setSettledFilterKey(filterKey);
      }
    } finally {
      setManualLoadingSeq((prev) => (prev === seq ? null : prev));
      setLoadingMoreToken((prev) => (prev?.seq === seq ? null : prev));
    }
  }, [botId, category, enabled, filterKey, includeInvalidated, query, tier]);

  const reload = useCallback(async () => {
    offsetRef.current = 0;
    await fetchPage(0, false);
  }, [fetchPage]);

  const loading = enabled && Boolean(botId) && (manualLoadingSeq !== null || settledFilterKey !== filterKey);
  const loadingMore = enabled
    && Boolean(botId)
    && loadingMoreToken !== null
    && loadingMoreToken.filterKey === filterKey
    && settledFilterKey === filterKey;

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
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    offsetRef.current = 0;
    void (async () => {
      try {
        const response = await api.bots.listMemory(botId, {
          query: query.trim() || undefined,
          tier: tier === 'all' ? undefined : tier,
          category: category === 'all' ? undefined : category,
          includeInvalidated,
          limit: MEMORY_PAGE_SIZE,
          offset: 0,
        });
        if (cancelled || seq !== requestSeqRef.current) {
          return;
        }
        if (!response.ok) {
          const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
          if (!cancelled && seq === requestSeqRef.current) {
            setError(message);
            setSettledFilterKey(filterKey);
            setManualLoadingSeq((prev) => (prev !== null && prev < seq ? null : prev));
            setLoadingMoreToken((prev) => (prev && prev.seq < seq ? null : prev));
          }
          return;
        }
        const payload = (await response.json()) as {
          success?: boolean;
          data?: BotMemoryListResponse;
        };
        if (cancelled || seq !== requestSeqRef.current) {
          return;
        }
        const nextRecords = Array.isArray(payload.data?.records) ? payload.data.records : [];
        offsetRef.current = nextRecords.length;
        setError(null);
        setRecords(nextRecords);
        setTotal(Number(payload.data?.total ?? nextRecords.length));
        setHasMore(Boolean(payload.data?.hasMore));
        setSettledFilterKey(filterKey);
        setManualLoadingSeq((prev) => (prev !== null && prev < seq ? null : prev));
        setLoadingMoreToken((prev) => (prev && prev.seq < seq ? null : prev));
      } catch (err) {
        if (!cancelled && seq === requestSeqRef.current) {
          setError(err instanceof Error ? err.message : 'Failed to load memory records.');
          setSettledFilterKey(filterKey);
          setManualLoadingSeq((prev) => (prev !== null && prev < seq ? null : prev));
          setLoadingMoreToken((prev) => (prev && prev.seq < seq ? null : prev));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [botId, category, enabled, filterKey, includeInvalidated, query, tier]);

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

  const invalidateRecord = useCallback(async (recordId: string): Promise<boolean> => {
    setInvalidatingId(recordId);
    setError(null);
    try {
      const opId = `ui-invalidate-${recordId}-${Date.now()}`;
      const response = await api.bots.invalidateMemory(botId, recordId, opId);
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setError(message);
        return false;
      }
      await reload();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to invalidate memory.');
      return false;
    } finally {
      setInvalidatingId(null);
    }
  }, [botId, reload]);

  const undoOp = useCallback(async (opId: string): Promise<UndoBotMemoryOpResult | null> => {
    setUndoingOpId(opId);
    setError(null);
    try {
      const response = await api.bots.undoMemoryOp(botId, opId);
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setError(message);
        return null;
      }
      const payload = (await response.json()) as { data?: UndoBotMemoryOpResult };
      await reload();
      return payload.data ?? null;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to undo memory operation.');
      return null;
    } finally {
      setUndoingOpId(null);
    }
  }, [botId, reload]);

  const rebuildIndex = useCallback(async (): Promise<number | null> => {
    setRebuilding(true);
    setError(null);
    try {
      const response = await api.bots.rebuildMemory(botId);
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setError(message);
        return null;
      }
      const payload = (await response.json()) as {
        data?: { indexedCount?: number };
      };
      await reload();
      return Number(payload.data?.indexedCount ?? 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rebuild memory index.');
      return null;
    } finally {
      setRebuilding(false);
    }
  }, [botId, reload]);

  return {
    records,
    total,
    hasMore,
    loading,
    loadingMore,
    error,
    invalidatingId,
    undoingOpId,
    rebuilding,
    reload,
    loadMore,
    invalidateRecord,
    undoOp,
    rebuildIndex,
  };
}
