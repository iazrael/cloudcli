import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { BotMemoryCandidateRecord } from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type BotMemoryCandidateListResponse = {
  candidates: BotMemoryCandidateRecord[];
};

type UseBotMemoryCandidatesResult = {
  candidates: BotMemoryCandidateRecord[];
  loading: boolean;
  error: string | null;
  busyCandidateId: string | null;
  busyAction: 'promote' | 'dismiss' | null;
  reload: () => Promise<void>;
  promoteCandidate: (candidateId: string) => Promise<boolean>;
  dismissCandidate: (candidateId: string) => Promise<boolean>;
};

type CandidatesSnapshot = {
  botId: string;
  candidates: BotMemoryCandidateRecord[];
  error: string | null;
};

/**
 * Used by `BotMemoryPanel` to inspect, manually promote, or dismiss staged memory candidates
 * from `<workspace>/.bot/memory-candidates.json`.
 */
export function useBotMemoryCandidates(
  botId: string,
  enabled: boolean,
): UseBotMemoryCandidatesResult {
  const { t } = useTranslation('bots');
  // Per-Bot staged candidate list keyed by botId so switching Bots never leaks stale candidates.
  const [snapshot, setSnapshot] = useState<CandidatesSnapshot | null>(null);
  // Tracks initial or manual reload spinner state for the candidate staging list.
  const [loading, setLoading] = useState(false);
  // Identifies the candidate currently undergoing manual promotion or dismissal.
  const [busyEntry, setBusyEntry] = useState<{
    botId: string;
    candidateId: string;
    action: 'promote' | 'dismiss';
  } | null>(null);

  const activeBotIdRef = useRef(botId);
  const seqRef = useRef(0);

  useEffect(() => {
    activeBotIdRef.current = botId;
  }, [botId]);

  const activeSnapshot = snapshot?.botId === botId ? snapshot : null;
  const candidates = activeSnapshot?.candidates ?? [];
  const error = activeSnapshot?.error ?? null;
  const busyCandidateId = busyEntry?.botId === botId ? busyEntry.candidateId : null;
  const busyAction = busyEntry?.botId === botId ? busyEntry.action : null;

  const fetchCandidates = useCallback(async (targetBotId: string) => {
    if (!enabled || !targetBotId) {
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const response = await api.bots.listMemoryCandidates(targetBotId);
      if (seq !== seqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq !== seqRef.current || activeBotIdRef.current !== targetBotId) {
          return;
        }
        setSnapshot((prev) => ({
          botId: targetBotId,
          candidates: prev?.botId === targetBotId ? prev.candidates : [],
          error: message,
        }));
        return;
      }
      const payload = (await response.json()) as {
        data?: BotMemoryCandidateListResponse;
      };
      if (seq !== seqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      setSnapshot({
        botId: targetBotId,
        candidates: Array.isArray(payload.data?.candidates) ? payload.data.candidates : [],
        error: null,
      });
    } catch (err) {
      if (seq === seqRef.current && activeBotIdRef.current === targetBotId) {
        setSnapshot((prev) => ({
          botId: targetBotId,
          candidates: prev?.botId === targetBotId ? prev.candidates : [],
          error: err instanceof Error ? err.message : t('drawer.candidateLoadFailed'),
        }));
      }
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [enabled, t]);

  const reload = useCallback(async () => {
    await fetchCandidates(botId);
  }, [botId, fetchCandidates]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void fetchCandidates(botId);
    });
    return () => {
      active = false;
      seqRef.current += 1;
      setLoading(false);
    };
  }, [botId, fetchCandidates]);

  useEffect(() => {
    if (!enabled || !botId || typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string }>).detail;
      if (!detail?.botId || detail.botId === botId) {
        void fetchCandidates(botId);
      }
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [botId, enabled, fetchCandidates]);

  const promoteCandidate = useCallback(async (candidateId: string): Promise<boolean> => {
    if (!botId) return false;
    const targetBotId = botId;
    setBusyEntry({ botId: targetBotId, candidateId, action: 'promote' });
    try {
      const response = await api.bots.promoteMemoryCandidate(targetBotId, candidateId);
      if (activeBotIdRef.current !== targetBotId) return false;
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          candidates: prev?.botId === targetBotId ? prev.candidates : [],
          error: message,
        }));
        return false;
      }
      await fetchCandidates(targetBotId);
      return true;
    } catch (err) {
      if (activeBotIdRef.current === targetBotId) {
        setSnapshot((prev) => ({
          botId: targetBotId,
          candidates: prev?.botId === targetBotId ? prev.candidates : [],
          error: err instanceof Error ? err.message : t('drawer.candidateLoadFailed'),
        }));
      }
      return false;
    } finally {
      setBusyEntry((prev) => (prev?.botId === targetBotId && prev.candidateId === candidateId ? null : prev));
    }
  }, [botId, fetchCandidates, t]);

  const dismissCandidate = useCallback(async (candidateId: string): Promise<boolean> => {
    if (!botId) return false;
    const targetBotId = botId;
    setBusyEntry({ botId: targetBotId, candidateId, action: 'dismiss' });
    try {
      const response = await api.bots.dismissMemoryCandidate(targetBotId, candidateId);
      if (activeBotIdRef.current !== targetBotId) return false;
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          candidates: prev?.botId === targetBotId ? prev.candidates : [],
          error: message,
        }));
        return false;
      }
      await fetchCandidates(targetBotId);
      return true;
    } catch (err) {
      if (activeBotIdRef.current === targetBotId) {
        setSnapshot((prev) => ({
          botId: targetBotId,
          candidates: prev?.botId === targetBotId ? prev.candidates : [],
          error: err instanceof Error ? err.message : t('drawer.candidateLoadFailed'),
        }));
      }
      return false;
    } finally {
      setBusyEntry((prev) => (prev?.botId === targetBotId && prev.candidateId === candidateId ? null : prev));
    }
  }, [botId, fetchCandidates, t]);

  return {
    candidates,
    loading,
    error,
    busyCandidateId,
    busyAction,
    reload,
    promoteCandidate,
    dismissCandidate,
  };
}
