import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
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

/**
 * Loads project-scoped or global Bot summaries from `GET /api/bots` and stays
 * synchronized with `BOTS_CHANGED_EVENT`.
 */
export function useBotsList({
  projectPath,
  includeArchived = false,
  enabled = true,
}: UseBotsListOptions = {}): UseBotsListResult {
  // List of Bot summaries currently returned by the backend for the active filter.
  const [bots, setBots] = useState<BotSummary[]>([]);
  // Key of the last settled filter so loading state can be derived without synchronous setState in effects.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  // True while an explicit manual retry/reload is in flight.
  const [manualLoading, setManualLoading] = useState<boolean>(false);
  // Holds the latest fetch error so the sidebar can show a retry affordance.
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const filterKey = `${projectPath ?? ''}|${includeArchived ? '1' : '0'}`;

  const fetchBots = useCallback(async (isManual: boolean) => {
    if (!enabled) {
      return;
    }
    const seq = ++requestSeqRef.current;
    if (isManual) {
      setManualLoading(true);
      setError(null);
    }
    try {
      const response = await api.bots.list({ projectPath, includeArchived });
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq === requestSeqRef.current) {
          setError(message);
          setSettledKey(filterKey);
        }
        return;
      }
      const payload = (await response.json()) as {
        success?: boolean;
        data?: { bots?: BotSummary[] };
      };
      if (seq === requestSeqRef.current) {
        setError(null);
        setBots(Array.isArray(payload.data?.bots) ? payload.data.bots : []);
        setSettledKey(filterKey);
      }
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to load bots.');
        setSettledKey(filterKey);
      }
    } finally {
      if (seq === requestSeqRef.current) {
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
    void (async () => {
      try {
        const response = await api.bots.list({ projectPath, includeArchived });
        if (cancelled || seq !== requestSeqRef.current) {
          return;
        }
        if (!response.ok) {
          const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
          if (!cancelled && seq === requestSeqRef.current) {
            setError(message);
            setSettledKey(filterKey);
          }
          return;
        }
        const payload = (await response.json()) as {
          success?: boolean;
          data?: { bots?: BotSummary[] };
        };
        if (!cancelled && seq === requestSeqRef.current) {
          setError(null);
          setBots(Array.isArray(payload.data?.bots) ? payload.data.bots : []);
          setSettledKey(filterKey);
        }
      } catch (err) {
        if (!cancelled && seq === requestSeqRef.current) {
          setError(err instanceof Error ? err.message : 'Failed to load bots.');
          setSettledKey(filterKey);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, filterKey, includeArchived, projectPath]);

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

  const loading = enabled && (manualLoading || settledKey !== filterKey);
  return { bots, loading, error, reload };
}
