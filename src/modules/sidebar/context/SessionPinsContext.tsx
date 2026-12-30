import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api } from '@/shared/api';
import type { PinnedConversationListItem, ServerEvent, SessionRemovedEvent, SessionUpsertedEvent } from '@/shared/types';

type PinnedSessionsApiPayload = {
  success?: boolean;
  data?: {
    conversations?: PinnedConversationListItem[];
  };
};

type SessionPinsContextValue = {
  pinnedConversations: PinnedConversationListItem[];
  pinnedSessionIds: ReadonlySet<string>;
  isLoading: boolean;
  hasError: boolean;
  refreshPins: () => Promise<void>;
  setSessionPinned: (sessionId: string, isPinned: boolean) => Promise<boolean>;
};

const EMPTY_PINNED_IDS: ReadonlySet<string> = new Set();

const sortByLastActivityDesc = (
  conversations: PinnedConversationListItem[],
): PinnedConversationListItem[] => {
  const activityTime = (item: PinnedConversationListItem) =>
    new Date(item.lastActivity ?? 0).getTime() || 0;
  return [...conversations].sort(
    (a, b) => activityTime(b) - activityTime(a) || b.sessionId.localeCompare(a.sessionId),
  );
};

const SessionPinsContext = createContext<SessionPinsContextValue | null>(null);

type SessionPinsProviderProps = {
  /** Subscribes to WebSocket server events for real-time cross-device pin sync. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  children: ReactNode;
};

/**
 * Used by Sidebar to own the cross-project pinned sessions list and serialize
 * pin mutations. Stays synchronized across devices via WebSocket session deltas
 * and reconnect recovery without any background polling interval.
 */
export function SessionPinsProvider({ subscribe, children }: SessionPinsProviderProps) {

  // Authoritative cross-project list of active pinned sessions ordered by recency.
  const [pinnedConversations, setPinnedConversations] = useState<PinnedConversationListItem[]>([]);
  // True only during the initial fetch before the first response settles.
  const [isLoading, setIsLoading] = useState(true);
  // Set when loading or saving pins fails; drives the sidebar error banner + retry action.
  const [hasError, setHasError] = useState(false);

  const mountedRef = useRef(true);
  // Separate read and write sequence counters so a concurrent read (e.g. from
  // a WS reconnect) can never suppress a pin write error or skip a post-write refresh.
  const readSeqRef = useRef(0);
  const writeSeqRef = useRef(0);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pinnedConversationsRef = useRef<PinnedConversationListItem[]>(pinnedConversations);
  pinnedConversationsRef.current = pinnedConversations;

  const pinnedSessionIds = useMemo<ReadonlySet<string>>(
    () => (pinnedConversations.length === 0
      ? EMPTY_PINNED_IDS
      : new Set(pinnedConversations.map((conversation) => conversation.sessionId))),
    [pinnedConversations],
  );

  const refreshPins = useCallback(async () => {
    const seq = ++readSeqRef.current;
    try {
      const response = await api.pinnedSessions();
      if (!response.ok) {
        if (mountedRef.current && seq === readSeqRef.current) {
          setHasError(true);
        }
        return;
      }

      const payload = (await response.json()) as PinnedSessionsApiPayload;
      if (!mountedRef.current || seq !== readSeqRef.current) {
        return;
      }

      const nextConversations = Array.isArray(payload?.data?.conversations)
        ? payload.data.conversations
        : [];
      setPinnedConversations(nextConversations);
      setHasError(false);
    } catch (error) {
      console.error('[SessionPins] Failed to load pinned sessions:', error);
      if (mountedRef.current && seq === readSeqRef.current) {
        setHasError(true);
      }
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  const setSessionPinned = useCallback((sessionId: string, isPinned: boolean): Promise<boolean> => {
    let resolveResult!: (ok: boolean) => void;
    const resultPromise = new Promise<boolean>((resolve) => {
      resolveResult = resolve;
    });
    const writeSeq = ++writeSeqRef.current;

    // Serialize writes so rapid toggles or double-clicks execute in order and
    // an older response cannot overwrite a newer pin decision.
    writeQueueRef.current = writeQueueRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const response = await api.setSessionPinned(sessionId, isPinned);
          if (!response.ok) {
            if (mountedRef.current && writeSeq === writeSeqRef.current) {
              setHasError(true);
            }
            resolveResult(false);
            return;
          }

          if (!mountedRef.current) {
            resolveResult(true);
            return;
          }

          if (!isPinned) {
            setPinnedConversations((previous) =>
              previous.filter((conversation) => conversation.sessionId !== sessionId),
            );
          }

          if (writeSeq === writeSeqRef.current) {
            setHasError(false);
            await refreshPins();
          }
          resolveResult(true);
        } catch (error) {
          console.error('[SessionPins] Failed to update session pin:', error);
          if (mountedRef.current && writeSeq === writeSeqRef.current) {
            setHasError(true);
          }
          resolveResult(false);
        }
      });

    return resultPromise;
  }, [refreshPins]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshPins();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshPins]);

  // Event-driven cross-device sync: apply session deltas immediately and resync
  // once after WebSocket reconnect instead of polling on a timer.
  useEffect(() => {
    const handleEvent = (event: ServerEvent) => {
      if (event.kind === 'websocket_reconnected') {
        void refreshPins();
        return;
      }

      if (event.kind === 'session_removed') {
        const removal = event as SessionRemovedEvent;
        const removedIds = Array.isArray(removal.sessionIds)
          ? new Set(removal.sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
          : null;
        if (!removedIds || removedIds.size === 0) {
          return;
        }
        setPinnedConversations((previous) => {
          const next = previous.filter((conversation) => !removedIds.has(conversation.sessionId));
          return next.length === previous.length ? previous : next;
        });
        return;
      }

      if (event.kind !== 'session_upserted') {
        return;
      }

      const upsert = event as SessionUpsertedEvent;
      if (!upsert.sessionId || !upsert.session) {
        return;
      }

      const currentlyPinned = pinnedConversationsRef.current.some(
        (conversation) => conversation.sessionId === upsert.sessionId,
      );
      const nextIsPinned = upsert.session.isPinned;

      if (currentlyPinned && nextIsPinned === false) {
        setPinnedConversations((previous) =>
          previous.filter((conversation) => conversation.sessionId !== upsert.sessionId),
        );
        return;
      }

      if (!currentlyPinned && nextIsPinned === true) {
        // Fetch once to populate cross-table origin fields (IM channel, bot, scheduled job, fork ancestors).
        void refreshPins();
        return;
      }

      if (currentlyPinned) {
        const nextTitle = upsert.session.summary?.trim();
        const nextLastActivity = !upsert.metadataOnly && upsert.session.lastActivity
          ? upsert.session.lastActivity
          : null;
        setPinnedConversations((previous) => {
          let changed = false;
          const updated = previous.map((conversation) => {
            if (conversation.sessionId !== upsert.sessionId) {
              return conversation;
            }
            const titleChanged = Boolean(nextTitle) && nextTitle !== conversation.sessionTitle;
            const activityChanged = Boolean(nextLastActivity) && nextLastActivity !== conversation.lastActivity;
            if (!titleChanged && !activityChanged) {
              return conversation;
            }
            changed = true;
            return {
              ...conversation,
              ...(titleChanged ? { sessionTitle: nextTitle! } : {}),
              ...(activityChanged ? { lastActivity: nextLastActivity } : {}),
            };
          });
          return changed ? sortByLastActivityDesc(updated) : previous;
        });
      }
    };

    return subscribe(handleEvent);
  }, [refreshPins, subscribe]);

  const value = useMemo<SessionPinsContextValue>(
    () => ({
      pinnedConversations,
      pinnedSessionIds,
      isLoading,
      hasError,
      refreshPins,
      setSessionPinned,
    }),
    [pinnedConversations, pinnedSessionIds, isLoading, hasError, refreshPins, setSessionPinned],
  );

  return (
    <SessionPinsContext.Provider value={value}>
      {children}
    </SessionPinsContext.Provider>
  );
}

/** Used by sidebar hooks and components to read pinned sessions and mutate pin state. */
export function useSessionPins(): SessionPinsContextValue {
  const context = useContext(SessionPinsContext);
  if (!context) {
    throw new Error('useSessionPins must be used within a SessionPinsProvider');
  }
  return context;
}

/** Used by sidebar views/hooks that may be rendered in isolation without a SessionPinsProvider in unit tests. */
export function useOptionalSessionPins(): SessionPinsContextValue | null {
  return useContext(SessionPinsContext);
}
