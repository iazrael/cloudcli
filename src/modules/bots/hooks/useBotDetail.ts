import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { BotSummary } from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type UseBotDetailResult = {
  bot: BotSummary | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

/**
 * Fetches one Bot summary (`GET /api/bots/:botId`) for the active Bot session
 * header and docked workbench panel, refreshing whenever `BOTS_CHANGED_EVENT` fires.
 */
export function useBotDetail(botId: string | null | undefined): UseBotDetailResult {
  // Resolved Bot summary keyed by botId so switching sessions never flashes another Bot.
  const [loadedState, setLoadedState] = useState<{ botId: string; bot: BotSummary | null } | null>(null);
  // True while an explicit manual reload is in flight.
  const [manualLoading, setManualLoading] = useState<boolean>(false);
  // Records fetch failures so the session bar or panel can surface them gracefully.
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const reload = useCallback(async () => {
    if (!botId) {
      return;
    }
    const seq = ++requestSeqRef.current;
    setManualLoading(true);
    setError(null);
    try {
      const response = await api.bots.get(botId);
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq === requestSeqRef.current) {
          setError(message);
          if (response.status === 404) {
            setLoadedState({ botId, bot: null });
          }
        }
        return;
      }
      const payload = (await response.json()) as {
        success?: boolean;
        data?: { bot?: BotSummary };
      };
      if (seq === requestSeqRef.current) {
        setLoadedState({ botId, bot: payload.data?.bot ?? null });
      }
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to load bot.');
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setManualLoading(false);
      }
    }
  }, [botId]);

  useEffect(() => {
    if (!botId) {
      return;
    }
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    void (async () => {
      try {
        const response = await api.bots.get(botId);
        if (cancelled || seq !== requestSeqRef.current) {
          return;
        }
        if (!response.ok) {
          const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
          if (!cancelled && seq === requestSeqRef.current) {
            setError(message);
            setLoadedState({ botId, bot: null });
          }
          return;
        }
        const payload = (await response.json()) as {
          success?: boolean;
          data?: { bot?: BotSummary };
        };
        if (!cancelled && seq === requestSeqRef.current) {
          setError(null);
          setLoadedState({ botId, bot: payload.data?.bot ?? null });
        }
      } catch (err) {
        if (!cancelled && seq === requestSeqRef.current) {
          setError(err instanceof Error ? err.message : 'Failed to load bot.');
          setLoadedState({ botId, bot: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [botId]);

  useEffect(() => {
    if (!botId || typeof window === 'undefined') {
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
  }, [botId, reload]);

  const bot = botId && loadedState?.botId === botId ? loadedState.bot : null;
  const loading = Boolean(botId) && (manualLoading || loadedState?.botId !== botId);
  return { bot, loading, error, reload };
}
