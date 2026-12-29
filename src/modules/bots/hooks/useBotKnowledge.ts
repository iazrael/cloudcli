import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type {
  BotDreamRunResult,
  BotDreamState,
  BotKnowledgeListResponse,
  BotKnowledgeNoteDetail,
  BotKnowledgeNoteSummary,
} from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type UseBotKnowledgeResult = {
  notes: BotKnowledgeNoteSummary[];
  archiveNote: BotKnowledgeNoteSummary | null;
  dreamState: BotDreamState | null;
  dreaming: boolean;
  proposalBusy: boolean;
  error: string | null;
  openNote: BotKnowledgeNoteDetail | null;
  loadingNoteSlug: string | null;
  reload: () => Promise<void>;
  selectNote: (slug: string | null) => Promise<void>;
  triggerDream: () => Promise<BotDreamRunResult | null>;
  applyProposal: (proposalId: string) => Promise<BotDreamRunResult | null>;
  dismissProposal: (proposalId: string) => Promise<boolean>;
};

type BotKnowledgeSnapshot = {
  botId: string;
  notes: BotKnowledgeNoteSummary[];
  archiveNote: BotKnowledgeNoteSummary | null;
  dreamState: BotDreamState | null;
  serverDreaming: boolean;
  error: string | null;
};

/**
 * Manages topic knowledge note inspection, read-only cold archive viewing, and on-demand
 * memory dreaming ("Dream") inside `BotMemoryPanel`, guarding all async mutations against Bot-switch races.
 */
export function useBotKnowledge(botId: string, enabled: boolean): UseBotKnowledgeResult {
  const { t } = useTranslation('bots');
  // Per-Bot knowledge & dream list snapshot keyed by botId so switching Bots never leaks stale rows.
  const [snapshot, setSnapshot] = useState<BotKnowledgeSnapshot | null>(null);
  // Bot id currently executing a manual `triggerDream()` request so switching Bots never locks the new Bot.
  const [manualDreamingBotId, setManualDreamingBotId] = useState<string | null>(null);
  // Bot id currently confirming or dismissing a pending high-risk dream proposal.
  const [proposalBusyBotId, setProposalBusyBotId] = useState<string | null>(null);
  // Currently expanded topic note body keyed by botId so switching Bots clears it without synchronous setState in effects.
  const [openNoteEntry, setOpenNoteEntry] = useState<{ botId: string; note: BotKnowledgeNoteDetail } | null>(null);
  // Slug currently being fetched for preview keyed by botId so its card shows a spinner only for the active Bot.
  const [loadingNoteEntry, setLoadingNoteEntry] = useState<{ botId: string; slug: string } | null>(null);

  const activeBotIdRef = useRef(botId);
  const listSeqRef = useRef(0);
  const noteSeqRef = useRef(0);

  useEffect(() => {
    activeBotIdRef.current = botId;
  }, [botId]);

  const activeSnapshot = snapshot?.botId === botId ? snapshot : null;
  const notes = activeSnapshot?.notes ?? [];
  const archiveNote = activeSnapshot?.archiveNote ?? null;
  const dreamState = activeSnapshot?.dreamState ?? null;
  const error = activeSnapshot?.error ?? null;
  const dreaming = Boolean(activeSnapshot?.serverDreaming || manualDreamingBotId === botId);
  const proposalBusy = proposalBusyBotId === botId;
  const openNote = openNoteEntry?.botId === botId ? openNoteEntry.note : null;
  const loadingNoteSlug = loadingNoteEntry?.botId === botId ? loadingNoteEntry.slug : null;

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
          setSnapshot((prev) => ({
            botId: targetBotId,
            notes: prev?.botId === targetBotId ? prev.notes : [],
            archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
            dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
            serverDreaming: false,
            error: message,
          }));
        }
        return;
      }
      const payload = (await response.json()) as {
        data?: BotKnowledgeListResponse;
      };
      if (seq !== listSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      setSnapshot({
        botId: targetBotId,
        notes: Array.isArray(payload.data?.notes) ? payload.data.notes : [],
        archiveNote: payload.data?.archiveNote ?? null,
        dreamState: payload.data?.dreamState ?? null,
        serverDreaming: Boolean(payload.data?.isDreaming),
        error: null,
      });
    } catch (err) {
      if (seq === listSeqRef.current && activeBotIdRef.current === targetBotId) {
        const message = err instanceof Error ? err.message : t('drawer.knowledgeLoadFailed');
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
      }
    }
  }, [enabled, t]);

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
    setLoadingNoteEntry({ botId: targetBotId, slug });
    setSnapshot((prev) => (prev?.botId === targetBotId ? { ...prev, error: null } : prev));
    try {
      const response = await api.bots.getKnowledgeNote(targetBotId, slug);
      if (seq !== noteSeqRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: prev?.botId === targetBotId ? prev.serverDreaming : false,
          error: message,
        }));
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
        const message = err instanceof Error ? err.message : t('drawer.knowledgeReadFailed');
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: prev?.botId === targetBotId ? prev.serverDreaming : false,
          error: message,
        }));
      }
    } finally {
      if (seq === noteSeqRef.current) {
        setLoadingNoteEntry(null);
      }
    }
  }, [botId, openNote?.slug, t]);

  const triggerDream = useCallback(async (): Promise<BotDreamRunResult | null> => {
    if (!botId) {
      return null;
    }
    const targetBotId = botId;
    setManualDreamingBotId(targetBotId);
    setSnapshot((prev) => (prev?.botId === targetBotId ? { ...prev, error: null } : prev));
    try {
      const response = await api.bots.runDream(targetBotId);
      if (activeBotIdRef.current !== targetBotId) {
        return null;
      }
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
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
        const message = err instanceof Error ? err.message : t('drawer.dreamTriggerFailed');
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
      }
      return null;
    } finally {
      setManualDreamingBotId((prev) => (prev === targetBotId ? null : prev));
    }
  }, [botId, fetchList, t]);

  const applyProposal = useCallback(async (proposalId: string): Promise<BotDreamRunResult | null> => {
    if (!botId) return null;
    const targetBotId = botId;
    setProposalBusyBotId(targetBotId);
    try {
      const response = await api.bots.applyDreamProposal(targetBotId, proposalId);
      if (activeBotIdRef.current !== targetBotId) return null;
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
        return null;
      }
      const payload = (await response.json()) as { data?: { result?: BotDreamRunResult } };
      await fetchList(targetBotId);
      return payload.data?.result ?? null;
    } catch (err) {
      if (activeBotIdRef.current === targetBotId) {
        const message = err instanceof Error ? err.message : t('drawer.dreamTriggerFailed');
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
      }
      return null;
    } finally {
      setProposalBusyBotId((prev) => (prev === targetBotId ? null : prev));
    }
  }, [botId, fetchList, t]);

  const dismissProposal = useCallback(async (proposalId: string): Promise<boolean> => {
    if (!botId) return false;
    const targetBotId = botId;
    setProposalBusyBotId(targetBotId);
    try {
      const response = await api.bots.dismissDreamProposal(targetBotId, proposalId);
      if (activeBotIdRef.current !== targetBotId) return false;
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
        return false;
      }
      await fetchList(targetBotId);
      return true;
    } catch (err) {
      if (activeBotIdRef.current === targetBotId) {
        const message = err instanceof Error ? err.message : t('drawer.dreamTriggerFailed');
        setSnapshot((prev) => ({
          botId: targetBotId,
          notes: prev?.botId === targetBotId ? prev.notes : [],
          archiveNote: prev?.botId === targetBotId ? prev.archiveNote : null,
          dreamState: prev?.botId === targetBotId ? prev.dreamState : null,
          serverDreaming: false,
          error: message,
        }));
      }
      return false;
    } finally {
      setProposalBusyBotId((prev) => (prev === targetBotId ? null : prev));
    }
  }, [botId, fetchList, t]);

  return {
    notes,
    archiveNote,
    dreamState,
    dreaming,
    proposalBusy,
    error,
    openNote,
    loadingNoteSlug,
    reload,
    selectNote,
    triggerDream,
    applyProposal,
    dismissProposal,
  };
}
