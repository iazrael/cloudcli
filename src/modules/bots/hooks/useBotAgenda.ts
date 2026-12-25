import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { BotAgendaBoard } from '@/shared/types';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type UseBotAgendaResult = {
  board: BotAgendaBoard | null;
  loading: boolean;
  toggling: boolean;
  error: string | null;
  reload: () => Promise<void>;
  toggleAutonomousChecks: (enabled: boolean) => Promise<boolean>;
};

/**
 * Used by `BotMemoryPanel` to load the read-only workbench agenda (`GET /api/bots/:botId/agenda`),
 * re-sync on `BOTS_CHANGED_EVENT`, and toggle the master autonomous check circuit breaker.
 */
export function useBotAgenda(
  botId: string | null | undefined,
  options: { enabled?: boolean; markRead?: boolean } = {},
): UseBotAgendaResult {
  const isEnabled = options.enabled !== false && Boolean(botId);
  const markRead = options.markRead === true;

  // Stores the loaded agenda board keyed by botId so switching Bots never flashes stale items.
  const [loadedState, setLoadedState] = useState<{ botId: string; board: BotAgendaBoard | null } | null>(null);
  // Tracks in-flight initial or manual reloads of the agenda board.
  const [loading, setLoading] = useState<boolean>(false);
  // Tracks in-flight master circuit-breaker PUT requests so rapid clicks cannot race.
  const [toggling, setToggling] = useState<boolean>(false);
  // Holds any load or toggle error message for the workbench banner.
  const [error, setError] = useState<string | null>(null);

  // A successful PUT dispatches a refresh before its finally block runs.
  const requestSeqRef = useRef(0);
  const toggleSeqRef = useRef(0);

  const fetchBoard = useCallback(async (shouldMarkRead: boolean) => {
    if (!botId || !isEnabled) {
      return;
    }
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const response = await api.bots.getAgenda(botId, { markRead: shouldMarkRead });
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq === requestSeqRef.current) {
          setError(message);
        }
        return;
      }
      const payload = (await response.json()) as {
        success?: boolean;
        data?: BotAgendaBoard;
      };
      if (seq === requestSeqRef.current && payload.data) {
        setError(null);
        setLoadedState({ botId, board: payload.data });
      }
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to load workbench agenda.');
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [botId, isEnabled]);

  const reload = useCallback(async () => {
    await fetchBoard(markRead);
  }, [fetchBoard, markRead]);

  useEffect(() => {
    if (!botId || !isEnabled) {
      return;
    }
    void fetchBoard(markRead);
  }, [botId, fetchBoard, isEnabled, markRead]);

  useEffect(() => {
    if (!botId || !isEnabled || typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; reason?: string }>).detail;
      if (detail?.reason === 'agenda_read') {
        return;
      }
      if (!detail?.botId || detail.botId === botId) {
        void fetchBoard(markRead);
      }
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [botId, fetchBoard, isEnabled, markRead]);

  const toggleAutonomousChecks = useCallback(async (nextEnabled: boolean): Promise<boolean> => {
    if (!botId) {
      return false;
    }
    const seq = ++toggleSeqRef.current;
    setToggling(true);
    setError(null);
    try {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const response = await api.bots.updateAgendaSettings(botId, {
        enabled: nextEnabled,
        timezone,
      });
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq === toggleSeqRef.current) {
          setError(message);
        }
        return false;
      }
      const payload = (await response.json()) as {
        success?: boolean;
        data?: BotAgendaBoard;
      };
      if (seq === toggleSeqRef.current && payload.data) {
        setLoadedState({ botId, board: payload.data });
      }
      dispatchBotsChanged(botId, 'agenda_settings');
      return true;
    } catch (err) {
      if (seq === toggleSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to update autonomous check setting.');
      }
      return false;
    } finally {
      if (seq === toggleSeqRef.current) {
        setToggling(false);
      }
    }
  }, [botId]);

  const board = botId && loadedState?.botId === botId ? loadedState.board : null;
  return {
    board,
    loading,
    toggling,
    error,
    reload,
    toggleAutonomousChecks,
  };
}
