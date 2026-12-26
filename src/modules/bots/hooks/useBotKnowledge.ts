import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type {
  BotDreamLastRunStats,
  BotDreamState,
  BotKnowledgeNoteDetail,
  BotKnowledgeNoteSummary,
} from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

/** Response payload returned by `GET /api/bots/:botId/knowledge`. */
type BotKnowledgeListResponse = {
  notes: BotKnowledgeNoteSummary[];
  dreamState: BotDreamState;
  isDreaming: boolean;
};

/** Result returned by `POST /api/bots/:botId/memory/dream`. */
type BotDreamRunResult = {
  status: 'completed' | 'skipped' | 'preempted' | 'failed';
  botId: string;
  trigger: 'auto' | 'manual';
  summary: string;
  stats: BotDreamLastRunStats;
  backupDir: string | null;
  reason?: string;
  ranAtMs: number;
};

type UseBotKnowledgeResult = {
  notes: BotKnowledgeNoteSummary[];
  dreamState: BotDreamState | null;
  dreaming: boolean;
  error: string | null;
  openNote: BotKnowledgeNoteDetail | null;
  loadingNoteSlug: string | null;
  reload: () => Promise<void>;
  selectNote: (slug: string | null) => Promise<void>;
  triggerDream: () => Promise<BotDreamRunResult | null>;
};

/**
 * Manages topic knowledge note inspection and on-demand memory dreaming ("Dream")
 * inside `BotMemoryPanel`, guarding all async mutations against Bot-switch races.
 */
export function useBotKnowledge(botId: string, enabled: boolean): UseBotKnowledgeResult {
  // List of structured topic notes under `.bot/knowledge/*.md`.
  const [notes, setNotes] = useState<BotKnowledgeNoteSummary[]>([]);
  // Persisted last-dream metadata surfaced in the memory tab header.
  const [dreamState, setDreamState] = useState<BotDreamState | null>(null);
  // True while a manual or server-side dreaming run is active for this Bot.
  const [dreaming, setDreaming] = useState(false);
  // Latest API error surfaced inside the knowledge/dream bar.
  const [error, setError] = useState<string | null>(null);
  // Currently expanded topic note body keyed by botId so switching Bots clears it without synchronous setState in effects.
  const [openNoteEntry, setOpenNoteEntry] = useState<{ botId: string; note: BotKnowledgeNoteDetail } | null>(null);
  // Slug currently being fetched for preview so its card can show a spinner.
  const [loadingNoteSlug, setLoadingNoteSlug] = useState<string | null>(null);

  const activeBotIdRef = useRef(botId);
  const listSeqRef = useRef(0);
  const noteSeqRef = useRef(0);

  useEffect(() => {
    activeBotIdRef.current = botId;
  }, [botId]);

  const openNote = openNoteEntry?.botId === botId ? openNoteEntry.note : null;

  const fetchList = useCallback(async (targetBotId: string) => {
    if (!enabled || !targetBotId) {
      return;
    }
    const seq = ++listSeqRef.current;
    try {
      const response = await api.bots.listKnowledgeNotes(targetBotId);
      if (seq !== listSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        if (seq === listSeqRef.current && activeBotIdRef.current === targetBotId) {
          setError(message);
        }
        return;
      }
      const payload = (await response.json()) as {
        data?: BotKnowledgeListResponse;
      };
      if (seq !== listSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      setNotes(Array.isArray(payload.data?.notes) ? payload.data.notes : []);
      setDreamState(payload.data?.dreamState ?? null);
      setDreaming(Boolean(payload.data?.isDreaming));
      setError(null);
    } catch (err) {
      if (seq === listSeqRef.current && activeBotIdRef.current === targetBotId) {
        setError(err instanceof Error ? err.message : 'Failed to load knowledge notes.');
      }
    }
  }, [enabled]);

  const reload = useCallback(async () => {
    await fetchList(botId);
  }, [botId, fetchList]);

  useEffect(() => {
    // Skip a discarded mount and invalidate outstanding responses on tab change.
    let active = true;
    queueMicrotask(() => {
      if (active) void fetchList(botId);
    });
    return () => {
      active = false;
      listSeqRef.current += 1;
    };
  }, [botId, fetchList]);

  useEffect(() => {
    if (!enabled || !botId || typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string }>).detail;
      if (!detail?.botId || detail.botId === botId) {
        void fetchList(botId);
      }
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [botId, enabled, fetchList]);

  const selectNote = useCallback(async (slug: string | null) => {
    if (!slug) {
      setOpenNoteEntry(null);
      return;
    }
    if (openNote?.slug === slug) {
      setOpenNoteEntry(null);
      return;
    }
    const targetBotId = botId;
    const seq = ++noteSeqRef.current;
    setLoadingNoteSlug(slug);
    setError(null);
    try {
      const response = await api.bots.getKnowledgeNote(targetBotId, slug);
      if (seq !== noteSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setError(message);
        return;
      }
      const payload = (await response.json()) as {
        data?: { note?: BotKnowledgeNoteDetail };
      };
      if (seq !== noteSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      setOpenNoteEntry(payload.data?.note ? { botId: targetBotId, note: payload.data.note } : null);
    } catch (err) {
      if (seq === noteSeqRef.current && activeBotIdRef.current === targetBotId) {
        setError(err instanceof Error ? err.message : 'Failed to read knowledge note.');
      }
    } finally {
      if (seq === noteSeqRef.current) {
        setLoadingNoteSlug(null);
      }
    }
  }, [botId, openNote?.slug]);

  const triggerDream = useCallback(async (): Promise<BotDreamRunResult | null> => {
    if (!botId) {
      return null;
    }
    const targetBotId = botId;
    setDreaming(true);
    setError(null);
    try {
      const response = await api.bots.runDream(targetBotId);
      if (activeBotIdRef.current !== targetBotId) {
        return null;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setError(message);
        return null;
      }
      const payload = (await response.json()) as {
        data?: { result?: BotDreamRunResult };
      };
      if (activeBotIdRef.current !== targetBotId) {
        return null;
      }
      await fetchList(targetBotId);
      setOpenNoteEntry(null);
      return payload.data?.result ?? null;
    } catch (err) {
      if (activeBotIdRef.current === targetBotId) {
        setError(err instanceof Error ? err.message : 'Memory dreaming failed.');
      }
      return null;
    } finally {
      if (activeBotIdRef.current === targetBotId) {
        setDreaming(false);
      }
    }
  }, [botId, fetchList]);

  return {
    notes,
    dreamState,
    dreaming,
    error,
    openNote,
    loadingNoteSlug,
    reload,
    selectNote,
    triggerDream,
  };
}
