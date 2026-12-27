import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import type { MarkSessionIdle, SessionActivityMap,Project,ProjectSession,LLMProvider,ChatMessage,DiffCalculator } from '@/shared/types';
import type { SessionSlot, SessionStore, NormalizedMessage } from '@/modules/chat/hooks/useSessionStore';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { authenticatedFetch } from '@/shared/api';
import { createMessageHistoryRefreshCoordinator } from '@/modules/chat/utils/messageHistoryRefreshCoordinator';
import { mergeSideQuestions } from '@/modules/chat/utils/sideQuestions';
import { sideQuestionStore, useSideQuestions } from '@/modules/chat/hooks/useSideQuestions';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { useTranscriptViewport } from '@/modules/chat/hooks/useTranscriptViewport';
import { groupConsecutiveTools } from '@/modules/chat/utils/toolGrouping';
import { findSearchTargetIndex, hasCertainQuoteSource } from '@/modules/chat/utils/searchTargetLocator';
import { takePendingQuoteJump } from '@/modules/chat/utils/quoteReply';

/** How long a search hit stays flashed after the jump lands. */
const SEARCH_HIGHLIGHT_DURATION_MS = 4000;

/** Bounded backoff delays (ms) when retrying post-complete persistence catch-up. */
const SETTLE_RETRY_DELAYS_MS = [300, 800, 2000] as const;

type UseChatSessionStateArgs = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  processingSessions?: SessionActivityMap;
  onSessionIdle?: MarkSessionIdle;
  resetStreamingState: () => void;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  sessionStore: SessionStore;
  /** Grouping folds hidden reasoning rows away, so it decides the row count. */
  showThinking: boolean;
  /** Mirrors the composer: approval UI hides its floating activity/stop tab. */
  hasPendingPermissions?: boolean;
}

/** One context-window reading together with the session it belongs to. */
type TokenBudgetEntry = {
  sessionId: string;
  budget: Record<string, unknown>;
};

/* ------------------------------------------------------------------ */
/*  Helper: Convert a ChatMessage to a NormalizedMessage for the store */
/* ------------------------------------------------------------------ */

function chatMessageToNormalized(
  msg: ChatMessage,
  sessionId: string,
  provider: LLMProvider,
): NormalizedMessage | null {
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const ts = msg.timestamp instanceof Date
    ? msg.timestamp.toISOString()
    : typeof msg.timestamp === 'number'
      ? new Date(msg.timestamp).toISOString()
      : String(msg.timestamp);
  const base = {
    id,
    sessionId,
    timestamp: ts,
    provider,
    transcriptAnchorId: msg.transcriptAnchorId,
    replacesAnchorId: msg.replacesAnchorId,
  };

  if (msg.isToolUse) {
    return {
      ...base,
      kind: 'tool_use',
      toolName: msg.toolName,
      toolInput: msg.toolInput,
      toolId: msg.toolId || id,
    } as NormalizedMessage;
  }
  if (msg.isThinking) {
    return { ...base, kind: 'thinking', content: msg.content || '' } as NormalizedMessage;
  }
  if (msg.isInteractivePrompt) {
    return { ...base, kind: 'interactive_prompt', content: msg.content || '' } as NormalizedMessage;
  }
  if ((msg as any).isTaskNotification) {
    return {
      ...base,
      kind: 'task_notification',
      status: (msg as any).taskStatus || 'completed',
      summary: msg.content || '',
    } as NormalizedMessage;
  }
  if (msg.type === 'error') {
    return { ...base, kind: 'error', content: msg.content || '' } as NormalizedMessage;
  }
  return {
    ...base,
    kind: 'text',
    role: msg.type === 'user' ? 'user' : 'assistant',
    content: msg.content || '',
    // Keep attachment references on the local echo so the user bubble shows
    // its files immediately, before the server-backed copy replaces it.
    images: Array.isArray(msg.images) && msg.images.length > 0 ? msg.images : undefined,
    files: Array.isArray(msg.files) && msg.files.length > 0 ? msg.files : undefined,
    // The answers an echo of an answer carries, so the question cards read
    // them off the optimistic row before the engine's echo replaces it.
    answeredQuestions: msg.answeredQuestions,
  } as NormalizedMessage;
}

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

export function useChatSessionState({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  externalMessageUpdate,
  newSessionTrigger,
  processingSessions,
  onSessionIdle,
  resetStreamingState,
  statusCheckSentAtRef,
  sessionStore,
  showThinking,
  hasPendingPermissions = false,
}: UseChatSessionStateArgs) {
  const { t } = useTranslation('chat');
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(selectedSession?.id || null);
  const [isLoadingSessionMessages, setIsLoadingSessionMessages] = useState(false);
  /**
   * Drives the floating older-history spinner at the top of the transcript.
   * The ref alone cannot render it — it never re-renders — so this state
   * mirrors the in-flight window around each `fetchMore`.
   */
  const [isLoadingMoreMessages, setIsLoadingMoreMessages] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [totalMessages, setTotalMessages] = useState(0);
  /**
   * The viewed session's context window reading, tagged with the session it
   * was read for. Tagging is what keeps a slow history page or a late
   * `/token-usage` answer for the session the user just left from painting the
   * new session's composer; the derived `tokenBudget` below only hands out the
   * entry whose id matches the view.
   */
  const [tokenBudgetEntry, setTokenBudgetEntry] = useState<TokenBudgetEntry | null>(null);
  const [allMessagesLoaded, setAllMessagesLoaded] = useState(false);
  const [isLoadingAllMessages, setIsLoadingAllMessages] = useState(false);
  const [viewHiddenCount, setViewHiddenCount] = useState(0);
  // Row a search jump landed on; cleared once its flash has run.
  const [highlightedItemIndex, setHighlightedItemIndex] = useState<number | null>(null);
  /**
   * Bumped whenever the transcript is replaced (session switch, New Session)
   * so the viewport re-arms its stick to the bottom.
   */
  const [viewportResetSignal, setViewportResetSignal] = useState(0);
  const [searchTarget, setSearchTarget] = useState<{
    timestamp?: string;
    uuid?: string;
    snippet?: string;
    quote?: string;
    quotedAt?: ChatMessage['timestamp'];
  } | null>(null);
  const searchScrollActiveRef = useRef(false);
  const isLoadingMoreRef = useRef(false);
  const allMessagesLoadedRef = useRef(false);
  const lastLoadedSessionKeyRef = useRef<string | null>(null);
  /**
   * Tracks the last processed value from `useProjectsState.newSessionTrigger`.
   *
   * The trigger itself is intentionally increment-only and routed via:
   * useProjectsState -> AppContent -> MainContent -> ChatInterface -> this hook.
   * We compare values to ensure each explicit New Session click runs exactly one
   * reset pass in this local chat state domain.
   */
  const previousNewSessionTriggerRef = useRef(newSessionTrigger ?? 0);

  const createDiff = useMemo<DiffCalculator>(() => createCachedDiffCalculator(), []);

  useEffect(() => {
    const trigger = newSessionTrigger ?? 0;
    if (trigger === previousNewSessionTriggerRef.current) {
      return;
    }
    previousNewSessionTriggerRef.current = trigger;

    /**
     * Consumer-side reset for explicit New Session intent.
     *
     * Why this is essential:
     * - Chat keeps local state that is not fully derived from `selectedSession`:
     *   `currentSessionId`, `pendingUserMessage`, streaming/status flags, message
     *   pagination/scroll bookkeeping, and provider-specific sessionStorage keys.
     * - If the user clicks New Session while already on the same route with no
     *   selected session, parent state updates can be idempotent and this local
     *   state would otherwise persist, making the click appear to "do nothing".
     *
     * What this reset guarantees:
     * - A deterministic clean draft state on every New Session click.
     * - No dependence on route/tab/session-object identity changes.
     * - No coupling to unrelated external update signals.
     */
    resetStreamingState();
    setCurrentSessionId(null);
    setPendingUserMessage(null);
    setHasMoreMessages(false);
    setTotalMessages(0);
    
    setTokenBudgetEntry(null);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setIsLoadingAllMessages(false);
    setViewHiddenCount(0);
    setSearchTarget(null);
    setHighlightedItemIndex(null);
    searchScrollActiveRef.current = false;
    setViewportResetSignal((signal) => signal + 1);
    lastLoadedSessionKeyRef.current = null;
  }, [newSessionTrigger, onSessionIdle, resetStreamingState]);

  /* ---------------------------------------------------------------- */
  /*  Derive processing state for the viewed session                  */
  /* ---------------------------------------------------------------- */

  const activeSessionId = selectedSession?.id || currentSessionId || null;
  /** The id of the session on screen, without the rest of its metadata. */
  const openSessionId = selectedSession?.id ?? null;
  /** Only the reading belonging to the session on screen may reach the composer. */
  const tokenBudget = tokenBudgetEntry?.sessionId === activeSessionId ? tokenBudgetEntry.budget : null;

  // The activity indicator always reflects the latest status of the session
  // being viewed — never stale local UI state from the last time it was
  // open. Session ids are concrete before any send, so no pending
  // placeholder entry exists anymore.
  const backgroundTasks = activeSessionId ? sessionStore.getBackgroundTasks(activeSessionId) : [];
  const hasActiveBackgroundTasks = activeSessionId ? sessionStore.hasPendingBackgroundWork(activeSessionId) : false;
  const baseProcessingActivity = (activeSessionId && processingSessions?.get(activeSessionId)) || null;
  // Engine thought frames only refine the existing busy pill. Never create a
  // processing session, force Stop on, or turn the status into a history row.
  const processingActivity = baseProcessingActivity && activeSessionId
    && !baseProcessingActivity.background && sessionStore.hasThinkingProgress(activeSessionId)
    ? { ...baseProcessingActivity, statusText: t('claudeStatus.actions.thinking') }
    : baseProcessingActivity;
  const backgroundStartedAt = activeSessionId ? sessionStore.getBackgroundWorkStartedAt(activeSessionId) : undefined;
  const backgroundCanInterrupt = activeSessionId ? sessionStore.canInterruptBackgroundWork(activeSessionId) : true;
  // A response turn keeps its own activity. The background phase times from
  // its tasks rather than from whenever this tab marked it busy, and its Stop
  // follows what the runtime that broadcast the tasks says — not the activity
  // poll, which lists every background session as not interruptible.
  const sessionActivity = hasActiveBackgroundTasks && backgroundStartedAt !== undefined
    && !(processingActivity && !processingActivity.background) ? {
      statusText: null,
      ...processingActivity,
      startedAt: backgroundStartedAt,
      background: backgroundTasks.length > 0,
      canInterrupt: backgroundCanInterrupt,
    } : processingActivity;
  // Mirrors ChatComposer's visibility check so the transcript reserves the same
  // bottom clearance for the floating activity/stop tab.
  const hasActivityIndicator = Boolean(sessionActivity && !hasPendingPermissions);
  const isProcessing = sessionActivity !== null;
  const canAbortSession = isProcessing && sessionActivity.canInterrupt;
  // A reply in flight always holds a new message back. Background work does
  // too, unless its runtime takes the next turn alongside it (Claude's held
  // process), in which case sending at once disturbs nothing.
  const isReplyInFlight = Boolean(processingActivity && !processingActivity.background);
  const isInputBlocked = isReplyInFlight
    || ((isProcessing || hasActiveBackgroundTasks)
      && !(activeSessionId && !sessionStore.backgroundWorkQueuesInput(activeSessionId)));

  // Ref mirror so effects can read the latest map without re-running on
  // every activity transition.
  const processingSessionsRef = useRef(processingSessions);
  processingSessionsRef.current = processingSessions;

  const isActiveRef = useRef(isActive);
  const activeSessionIdRef = useRef(activeSessionId);
  isActiveRef.current = isActive;
  activeSessionIdRef.current = activeSessionId;

  /**
   * Writes one reading for the session it was read for. Live
   * `token_budget` frames and `/cost` both reach this through the hook's
   * public setter; the view derives its displayed value from the entry's id,
   * so a write for another session stays invisible instead of needing every
   * caller to remember the guard.
   */
  const setTokenBudget = useCallback((budget: Record<string, unknown> | null) => {
    const sessionId = activeSessionIdRef.current;
    setTokenBudgetEntry(budget && sessionId ? { sessionId, budget } : null);
  }, []);

  /**
   * Single mirror point from a store slot into the view's pagination and
   * token-usage state. Every store response applied to the viewed session
   * funnels through here, so the local mirror and the slot can never drift
   * apart (a missed copy at any call site used to leave top loading gated on
   * a stale hasMore).
   *
   * `sessionId` is the slot's owner, not the view: a page that arrives after
   * the user switched still lands in its own slot (and is discarded from the
   * composer by the id check in the derived value).
   */
  const syncPaginationFromSlot = useCallback((sessionId: string, slot: SessionSlot) => {
    setHasMoreMessages(slot.hasMore);
    setTotalMessages(slot.total);
    // A page that lands after the user switched belongs to the session they
    // left; its usage must not take the slot of the one they are reading.
    if (sessionId !== activeSessionIdRef.current) {
      return;
    }
    if (slot.tokenUsage && typeof slot.tokenUsage === 'object') {
      const incoming = slot.tokenUsage as Record<string, unknown>;
      setTokenBudgetEntry((previous) => {
        // Keep an earlier reading only when it belongs to this same session;
        // another session's number must never stand in for a missing one.
        const previousBudget = previous?.sessionId === sessionId ? previous.budget : null;
        const incomingWindow = Number(incoming.total ?? 0);
        const incomingUsed = Number(incoming.used ?? 0)
          || (Number(incoming.inputTokens ?? 0) + Number(incoming.outputTokens ?? 0));
        if (incomingWindow <= 0 && incomingUsed <= 0) {
          return previousBudget ? previous : null;
        }
        const previousWindow = Number(previousBudget?.total ?? 0);
        if (incomingWindow > 0 || previousWindow <= 0) {
          return { sessionId, budget: incoming };
        }
        return previous;
      });
    }
  }, []);

  /**
   * Per-session timers retrying post-complete history refreshes when disk
   * persistence lags behind the live `complete` frame. Cleared on settle,
   * next send, or unmount so no orphaned timer can refresh a closed view.
   */
  const settleRetryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const clearSettleRetryTimer = useCallback((sessionId: string) => {
    const existing = settleRetryTimersRef.current.get(sessionId);
    if (existing !== undefined) {
      clearTimeout(existing);
      settleRetryTimersRef.current.delete(sessionId);
    }
  }, []);

  useEffect(() => {
    const timers = settleRetryTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const scheduleSettleRetryIfNeeded = useCallback((sessionId: string, needsRetry: boolean, attempts: number) => {
    clearSettleRetryTimer(sessionId);
    if (!needsRetry || !isActiveRef.current || activeSessionIdRef.current !== sessionId) {
      return;
    }
    const delayIndex = Math.max(0, Math.min(attempts - 1, SETTLE_RETRY_DELAYS_MS.length - 1));
    const delayMs = SETTLE_RETRY_DELAYS_MS[delayIndex];
    const timer = setTimeout(() => {
      settleRetryTimersRef.current.delete(sessionId);
      if (isActiveRef.current && activeSessionIdRef.current === sessionId && sessionStore.needsSettle(sessionId)) {
        void refreshCoordinatorRef.current?.request(sessionId, true);
      }
    }, delayMs);
    settleRetryTimersRef.current.set(sessionId, timer);
  }, [clearSettleRetryTimer, sessionStore]);

  const latestRefreshExecutorRef = useRef<(sessionId: string) => Promise<boolean | void>>(
    async () => true,
  );
  latestRefreshExecutorRef.current = async (sessionId: string) => {
    clearSettleRetryTimer(sessionId);
    const result = await sessionStore.refreshLatestFromServer(sessionId, {
      limit: SESSION_MESSAGES_PAGE_SIZE,
      canRequest: () => (
        isActiveRef.current
        && activeSessionIdRef.current === sessionId
      ),
    });
    const slot = result.slot;
    if (slot && activeSessionIdRef.current === sessionId) {
      syncPaginationFromSlot(sessionId, slot);
    }
    scheduleSettleRetryIfNeeded(sessionId, result.needsSettleRetry, result.settleAttempts);
    return !result.deferred;
  };

  const refreshCoordinatorRef = useRef<ReturnType<typeof createMessageHistoryRefreshCoordinator> | null>(null);
  if (!refreshCoordinatorRef.current) {
    refreshCoordinatorRef.current = createMessageHistoryRefreshCoordinator(
      (sessionId) => latestRefreshExecutorRef.current(sessionId),
      (sessionId) => isActiveRef.current && activeSessionIdRef.current === sessionId,
    );
  }

  const requestLatestMessages = useCallback((sessionId: string, allowNetwork = isActiveRef.current) => (
    refreshCoordinatorRef.current?.request(sessionId, allowNetwork) ?? Promise.resolve()
  ), []);

  /* ---------------------------------------------------------------- */
  /*  Derive chatMessages from the store                              */
  /* ---------------------------------------------------------------- */
  const [pendingUserMessage, setPendingUserMessage] = useState<ChatMessage | null>(null);
  const flushedPendingUserMessageRef = useRef<ChatMessage | null>(null);

  // Hidden Chat tabs keep collecting realtime rows without re-rendering the
  // CSS-hidden tree. Activation itself renders once and reads the latest cache.
  const activeSessionForStore = isActive ? activeSessionId : null;
  const prevActiveForStoreRef = useRef<string | null>(null);
  if (activeSessionForStore !== prevActiveForStoreRef.current) {
    prevActiveForStoreRef.current = activeSessionForStore;
    sessionStore.setActiveSession(activeSessionForStore);
  }

  useEffect(() => {
    if (!pendingUserMessage) {
      flushedPendingUserMessageRef.current = null;
      return;
    }

    if (!activeSessionId) {
      return;
    }

    if (flushedPendingUserMessageRef.current === pendingUserMessage) {
      return;
    }

    const prov = (localStorage.getItem('selected-provider') as LLMProvider) || 'claude';
    const normalized = chatMessageToNormalized(pendingUserMessage, activeSessionId, prov);
    if (normalized) {
      if (pendingUserMessage.type === 'user') {
        clearSettleRetryTimer(activeSessionId);
        sessionStore.beginOptimisticTurn(activeSessionId, normalized);
      } else {
        sessionStore.appendEphemeralNotice(activeSessionId, normalized);
      }
    }

    flushedPendingUserMessageRef.current = pendingUserMessage;
    setPendingUserMessage(null);
  }, [activeSessionId, clearSettleRetryTimer, pendingUserMessage, sessionStore]);

  const storeMessages = activeSessionId ? sessionStore.getMessages(activeSessionId) : [];

  // Reset viewHiddenCount when store messages change
  const prevStoreLenRef = useRef(0);
  if (storeMessages.length !== prevStoreLenRef.current) {
    prevStoreLenRef.current = storeMessages.length;
    if (viewHiddenCount > 0) setViewHiddenCount(0);
  }

  const sideQuestions = useSideQuestions(activeSessionId);
  const chatMessages = useMemo(() => {
    let all = normalizedToChatMessages(storeMessages, { holdOrphanedLiveRows: isProcessing });
    // Side questions splice into the transcript where they were asked, as
    // one question/answer pair each. A pair older than the oldest loaded
    // row is left out while older pages remain, so it does not jump and
    // move again once they arrive.
    if (sideQuestions.length > 0) {
      all = mergeSideQuestions(all, sideQuestions, {
        hasOlder: hasMoreMessages,
        failedText: t('sideQuestion.failed', { defaultValue: 'The side question failed.' }),
      });
    }
    // Show pending user message when no session data exists yet (new session, pre-backend-response)
    if (pendingUserMessage && all.length === 0) {
      return [pendingUserMessage];
    }
    if (viewHiddenCount > 0 && viewHiddenCount < all.length) return all.slice(0, -viewHiddenCount);
    return all;
  }, [storeMessages, viewHiddenCount, pendingUserMessage, isProcessing, sideQuestions, hasMoreMessages, t]);

  /* ---------------------------------------------------------------- */
  /*  addMessage / clearMessages / rewindMessages                     */
  /* ---------------------------------------------------------------- */

  const addMessage = useCallback((msg: ChatMessage) => {
    if (!activeSessionId) {
      // No session yet — show as pending until the backend creates one
      setPendingUserMessage(msg);
      return;
    }
    const prov = (localStorage.getItem('selected-provider') as LLMProvider) || 'claude';
    const normalized = chatMessageToNormalized(msg, activeSessionId, prov);
    if (normalized) {
      if (msg.type === 'user') {
        clearSettleRetryTimer(activeSessionId);
        const existingSlot = sessionStore.getSessionSlot(activeSessionId);
        const unhydratedExistingSession = Boolean(
          selectedSession?.id === activeSessionId
          && !existingSlot?.fetchedAt
          && !existingSlot?.confirmedEmpty
          && (existingSlot?.serverMessages.length ?? 0) === 0,
        );
        sessionStore.beginOptimisticTurn(activeSessionId, normalized, {
          anchorUnknown: unhydratedExistingSession,
        });
      } else {
        sessionStore.appendEphemeralNotice(activeSessionId, normalized);
      }
    }
  }, [activeSessionId, clearSettleRetryTimer, selectedSession?.id, sessionStore]);

  const getTurnBaseRowId = useCallback(
    (sessionId: string, editingAnchorId?: string | null): string | null | undefined => (
      editingAnchorId
        ? sessionStore.getServerRowIdBeforeAnchor(sessionId, editingAnchorId)
        : sessionStore.getServerTailId(sessionId)
    ),
    [sessionStore],
  );

  const rewindMessages = useCallback((count: number) => setViewHiddenCount(count), []);

  const loadOlderMessages = useCallback(
    async () => {
      if (!isActive) return false;
      if (isLoadingMoreRef.current || isLoadingMoreMessages) return false;
      if (allMessagesLoadedRef.current) return false;
      if (!hasMoreMessages || !selectedSession || !selectedProject) return false;

      isLoadingMoreRef.current = true;
      setIsLoadingMoreMessages(true);

      try {
        const result = await sessionStore.fetchMore(selectedSession.id, {
          limit: SESSION_MESSAGES_PAGE_SIZE,
          canRequest: () => (
            isActiveRef.current
            && activeSessionIdRef.current === selectedSession.id
          ),
        });
        const { slot, prependedCount } = result;
        syncPaginationFromSlot(selectedSession.id, slot);

        if (!slot.hasMore) {
          allMessagesLoadedRef.current = true;
          setAllMessagesLoaded(true);
        }
        return prependedCount > 0;
      } finally {
        isLoadingMoreRef.current = false;
        setIsLoadingMoreMessages(false);
      }
    },
    [hasMoreMessages, isActive, isLoadingMoreMessages, selectedProject, selectedSession, sessionStore],
  );

  /**
   * The rows the transcript actually renders. Grouping lives here rather than
   * in the pane because the virtualizer addresses rows by index — the row
   * count and every index (search jumps, sticking to the tail) must come from
   * the same list the pane renders.
   */
  const transcriptItems = useMemo(
    () => groupConsecutiveTools(chatMessages, showThinking),
    [chatMessages, showThinking],
  );

  /**
   * Bumps whenever the tail grows, including while the last row is still
   * streaming and the row count is unchanged.
   */
  const tailSignal = useMemo(() => {
    const lastMessage = chatMessages[chatMessages.length - 1];
    return chatMessages.length * 1e6 + (lastMessage?.content?.length ?? 0);
  }, [chatMessages]);

  const {
    scrollRef,
    virtualizerRef,
    bottomClearance,
    isUserScrolledUp,
    shiftOnPrepend,
    handleScroll,
    stickToBottom,
    scrollToRow,
  } = useTranscriptViewport({
    isActive,
    hasMoreMessages,
    allMessagesLoaded,
    tailSignal,
    rowCount: transcriptItems.length,
    onLoadOlder: loadOlderMessages,
    resetSignal: viewportResetSignal,
    hasActivityIndicator,
  });

  // Reset scroll state on session change. A search jump owns the viewport, so
  // it must not be overridden by the initial bottom stick.
  useEffect(() => {
    if (!searchScrollActiveRef.current) {
      setViewportResetSignal((signal) => signal + 1);
    }
  }, [selectedProject?.projectId, selectedSession?.id]);


  // Session replay/subscription remains active regardless of which main tab is
  // visible. Only persisted-history HTTP traffic is visibility-gated below.
  // Depend on the session/project ids rather than the full objects so metadata
  // refreshes (for example a new session title) do not re-send chat.subscribe.
  const selectedProjectId = selectedProject?.projectId ?? null;
  useEffect(() => {
    if (!openSessionId || !selectedProjectId || !ws) return;

    statusCheckSentAtRef.current.set(openSessionId, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [sessionStore.getSubscriptionCursor(openSessionId)],
    });
  }, [openSessionId, selectedProjectId, sendMessage, sessionStore, statusCheckSentAtRef, ws]);

  // Main session loading effect — store-based
  useEffect(() => {
    if (!selectedSession || !selectedProject) {
      // A freshly created session can be mid-run before the router has a
      // canonical selectedSession (the URL effect synthesizes one on the
      // next render). Keep the active view intact instead of wiping it.
      if (currentSessionId && processingSessionsRef.current?.has(currentSessionId)) {
        return;
      }

      resetStreamingState();
      setCurrentSessionId(null);
        setHasMoreMessages(false);
      setTotalMessages(0);
      setTokenBudgetEntry(null);
      lastLoadedSessionKeyRef.current = null;
      return;
    }

    if (!isActive) {
      setIsLoadingSessionMessages(false);
      return;
    }

    const selectedSessionId = selectedSession.id;
    const sessionKey = `${selectedSessionId}:${selectedProject.projectId}`;

    const existingSlot = sessionStore.getSessionSlot(selectedSessionId);
    const isCurrentHydratedSession =
      lastLoadedSessionKeyRef.current === sessionKey
      && Boolean(existingSlot?.fetchedAt);

    // Returning from another tab must not reset pagination or scroll. Refresh
    // a stale or settling hydrated session through the bounded tail path.
    if (isCurrentHydratedSession) {
      if (sessionStore.isStale(selectedSessionId) || sessionStore.needsSettle(selectedSessionId)) {
        void requestLatestMessages(selectedSessionId);
      }
      return;
    }

    const sessionChanged = currentSessionId !== null && currentSessionId !== selectedSessionId;

    // Reset pagination/scroll state. Stream buffers are NOT reset here: they
    // are per session now, and clearing them on switch would discard the
    // in-flight prefix of a run still streaming in another session.
    setHasMoreMessages(false);
    setTotalMessages(0);
    setAllMessagesLoaded(false);
    allMessagesLoadedRef.current = false;
    setIsLoadingAllMessages(false);
    setViewHiddenCount(0);
    setHighlightedItemIndex(null);
    setViewportResetSignal((signal) => signal + 1);

    if (sessionChanged) {
      if (currentSessionId) {
        clearSettleRetryTimer(currentSessionId);
      }
      setTokenBudgetEntry(null);
    }

    setCurrentSessionId(selectedSessionId);

    lastLoadedSessionKeyRef.current = sessionKey;

    // Fetch from server → store updates → chatMessages re-derives automatically
    setIsLoadingSessionMessages(true);
    clearSettleRetryTimer(selectedSessionId);
    sessionStore.fetchFromServer(selectedSessionId, {
      limit: SESSION_MESSAGES_PAGE_SIZE,
      offset: 0,
      canRequest: () => (
        isActiveRef.current
        && activeSessionIdRef.current === selectedSessionId
      ),
    }).then(slot => {
      if (slot) {
        syncPaginationFromSlot(selectedSessionId, slot);
        const retry = sessionStore.getPendingSettleRetry(selectedSessionId);
        scheduleSettleRetryIfNeeded(selectedSessionId, retry.needsRetry, retry.attempts);
      }
      setIsLoadingSessionMessages(false);
    }).catch(() => {
      setIsLoadingSessionMessages(false);
    });
  }, [
    isActive,
    requestLatestMessages,
    selectedProject,
    selectedSession?.id,
    sessionStore,
  ]);

  // Hidden refresh signals are coalesced. An initial page load supersedes a
  // pending latest refresh for an unhydrated/loading slot; otherwise activation
  // flushes exactly one request for the selected session.
  useEffect(() => {
    if (!isActive || !activeSessionId) return;

    const slot = sessionStore.getSessionSlot(activeSessionId);
    if (!slot?.fetchedAt || slot.status === 'loading') {
      refreshCoordinatorRef.current?.discardPending(activeSessionId);
      return;
    }

    void refreshCoordinatorRef.current?.flushPending(activeSessionId);
  }, [activeSessionId, isActive, sessionStore]);

  // External message update (e.g. WebSocket reconnect, background refresh)
  useEffect(() => {
    if (!externalMessageUpdate || !openSessionId || !selectedProject) return;

    const reloadExternalMessages = async () => {
      try {
        // Skip store refresh during active streaming
        if (!isProcessing) {
          // Sticking is the viewport's default while pinned; a refresh that
          // replaces the tail needs no separate scroll choreography.
          await requestLatestMessages(openSessionId);
        }
      } catch (error) {
        console.error('Error reloading messages from external update:', error);
      }
    };

    reloadExternalMessages();
  }, [
    externalMessageUpdate,
    requestLatestMessages,
    selectedProject,
    // The session's id, not the session itself: a title that arrives for the
    // open session must not read as "the transcript changed".
    openSessionId,
    isProcessing,
  ]);

  // Search navigation target
  useEffect(() => {
    const session = selectedSession as Record<string, unknown> | null;
    const targetSnippet = session?.__searchTargetSnippet;
    const targetTimestamp = session?.__searchTargetTimestamp;
    if (typeof targetSnippet === 'string' && targetSnippet) {
      searchScrollActiveRef.current = true;
      setSearchTarget({
        snippet: targetSnippet,
        timestamp: typeof targetTimestamp === 'string' ? targetTimestamp : undefined,
      });
      return;
    }

    // A quote whose source is in this session was clicked in another one; the
    // jump was left waiting for this session to open.
    const pendingQuoteJump = takePendingQuoteJump(selectedSession?.id);
    if (pendingQuoteJump) {
      searchScrollActiveRef.current = true;
      setSearchTarget(pendingQuoteJump);
    }
  }, [selectedSession]);

  // Scroll to search target
  useEffect(() => {
    if (!isActive || !searchTarget || chatMessages.length === 0 || isLoadingSessionMessages) return;

    const target = searchTarget;
    setSearchTarget(null);

    const scrollToTarget = async () => {
      // A quote is usually taken from a reply still on screen, so the loaded
      // page is tried first; a search hit can be anywhere and always needs
      // the whole transcript. Only a row that says all of the quote settles
      // it: one that shares a part of it may be standing in for the real
      // source further back.
      const isLoadedQuoteSource = hasCertainQuoteSource(
        groupConsecutiveTools(chatMessages, showThinking),
        target,
      );
      // The sidebar can point anywhere in the transcript. Hydrate the full
      // history into the store first, but render only the window that covers
      // the hit — committing the whole transcript to reach one row was the
      // most expensive thing the pane could do.
      if (!allMessagesLoadedRef.current && !isLoadedQuoteSource && selectedSession && selectedProject) {
        try {
          const slot = await sessionStore.fetchFromServer(selectedSession.id, {
            limit: null,
            offset: 0,
            canRequest: () => (
              isActiveRef.current
              && activeSessionIdRef.current === selectedSession.id
            ),
          });
          if (slot) {
            syncPaginationFromSlot(selectedSession.id, slot);
            setAllMessagesLoaded(true);
            allMessagesLoadedRef.current = true;
          } else if (!isActiveRef.current) {
            setSearchTarget(target);
            return;
          }
        } catch {
          // Fall through and search the messages already loaded.
        }
      }

      // chatMessages in this closure predates the hydration above; re-derive
      // from the store so the locator sees the full transcript.
      const sessionId = selectedSession?.id;
      if (!sessionId) {
        searchScrollActiveRef.current = false;
        return;
      }
      const messages = normalizedToChatMessages(sessionStore.getMessages(sessionId));
      // A side question's answer can be quoted too, and the store holds only
      // the session's own turns. They are merged in here, the way the
      // transcript will draw them, rather than taken from `chatMessages`:
      // that list predates the fetch above and leaves out the side questions
      // older than the page that was loaded then. One list also lets a reply
      // that says the whole quote win over one that shares a part of it,
      // whichever of the two kinds each is.
      const searchedMessages = target.quote !== undefined
        ? mergeSideQuestions(messages, sideQuestionStore.forSession(sessionId), {
          hasOlder: !allMessagesLoadedRef.current,
          failedText: t('sideQuestion.failed', { defaultValue: 'The side question failed.' }),
        })
        : messages;
      const items = groupConsecutiveTools(searchedMessages, showThinking);
      const targetIndex = findSearchTargetIndex(items, target);
      if (targetIndex < 0) {
        // A miss is knowable from the data: decline instead of the old
        // retry loop that eventually gave up silently.
        searchScrollActiveRef.current = false;
        return;
      }

      // The whole reveal is one index-addressed scroll: the virtualizer mounts
      // and measures whatever rows that offset needs. No DOM lookup, no
      // double-centering pass, no settle delay.
      scrollToRow(targetIndex);
      setHighlightedItemIndex(targetIndex);
      searchScrollActiveRef.current = false;
      window.setTimeout(() => setHighlightedItemIndex(null), SEARCH_HIGHLIGHT_DURATION_MS);
    };

    scrollToTarget();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessages.length, isActive, isLoadingSessionMessages, searchTarget]);

  // Scrolls to the reply a quote in a later turn was taken from, and flashes
  // it. Goes through the search jump because it needs the same things: the
  // rest of the transcript when the reply is on an older page, a window wide
  // enough to render it, and no scroll at all when nothing matches.
  const revealQuoteSource = useCallback((quote: string, quotedAt?: ChatMessage['timestamp']) => {
    searchScrollActiveRef.current = true;
    setSearchTarget({ quote, quotedAt });
  }, []);

  const refreshTokenUsage = useCallback(async (sessionIdToFetch?: string) => {
    const sid = sessionIdToFetch || activeSessionIdRef.current;
    if (!sid) {
      setTokenBudgetEntry(null);
      return;
    }
    try {
      const url = `/api/providers/sessions/${encodeURIComponent(sid)}/token-usage`;
      const response = await authenticatedFetch(url);
      if (response.ok && activeSessionIdRef.current === sid) {
        const payload = await response.json();
        if (payload.data && typeof payload.data === 'object' && activeSessionIdRef.current === sid) {
          const nextData = payload.data as Record<string, unknown>;
          const nextUsed = Number(nextData.used ?? 0)
            || (Number(nextData.inputTokens ?? 0) + Number(nextData.outputTokens ?? 0));
          setTokenBudgetEntry((previous) => {
            const previousBudget = previous?.sessionId === sid ? previous.budget : null;
            const currentUsed = Number(previousBudget?.used ?? 0);
            // A provider that momentarily reads zero must not erase a real
            // reading — but only the same session's reading counts as real.
            if (nextUsed === 0 && currentUsed > 0) {
              return previous;
            }
            if (nextUsed === 0 && Number(nextData.total ?? 0) <= 0) {
              return null;
            }
            return { sessionId: sid, budget: nextData };
          });
        }
      }
    } catch (error) {
      console.error('Failed to fetch token usage:', error);
    }
  }, []);

  // Initial token usage fetch whenever active session id changes
  useEffect(() => {
    if (!activeSessionId) {
      setTokenBudgetEntry(null);
      return;
    }
    void refreshTokenUsage(activeSessionId);
  }, [activeSessionId, refreshTokenUsage]);

  /**
   * A phone that slept, or a tab the user backgrounded, stops receiving live
   * `token_budget` frames while the session keeps working. Merging the
   * persisted reading back on return keeps the counter from showing whatever
   * snapshot the page last saw (an hour-old, 46K-against-475K reading in one
   * reported case) while the detail modal already reports the current one.
   */
  useEffect(() => {
    if (!activeSessionId) {
      return;
    }
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshTokenUsage(activeSessionId);
      }
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => document.removeEventListener('visibilitychange', refreshWhenVisible);
  }, [activeSessionId, refreshTokenUsage]);

  // Refresh token usage automatically when a turn finishes processing within the same session
  const lastProcessedSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (isProcessing) {
      lastProcessedSessionIdRef.current = activeSessionId;
    } else if (lastProcessedSessionIdRef.current) {
      const finishedSessionId = lastProcessedSessionIdRef.current;
      lastProcessedSessionIdRef.current = null;
      if (finishedSessionId === activeSessionId) {
        void refreshTokenUsage(finishedSessionId);
      }
    }
  }, [isProcessing, activeSessionId, refreshTokenUsage]);

  /**
   * Hydrates the entire transcript in one request. Only the search jump needs
   * this now: with rows virtualized, holding the whole history costs memory in
   * the store but nothing in the DOM, so there is no user-facing "load all"
   * affordance to drive it any more.
   */
  const loadAllMessages = useCallback(async () => {
    if (!isActive) return;
    if (!selectedSession || !selectedProject) return;
    if (isLoadingAllMessages) return;
    const requestSessionId = selectedSession.id;
    allMessagesLoadedRef.current = true;
    isLoadingMoreRef.current = true;
    setIsLoadingAllMessages(true);

    try {
      const slot = await sessionStore.fetchFromServer(requestSessionId, {
        limit: null,
        offset: 0,
        canRequest: () => (
          isActiveRef.current
          && activeSessionIdRef.current === requestSessionId
        ),
      });

      if (currentSessionId !== requestSessionId) return;

      if (slot) {
        syncPaginationFromSlot(requestSessionId, slot);
        setAllMessagesLoaded(true);
      } else {
        allMessagesLoadedRef.current = false;
      }
    } catch (error) {
      console.error('Error loading all messages:', error);
      allMessagesLoadedRef.current = false;
    } finally {
      isLoadingMoreRef.current = false;
      setIsLoadingAllMessages(false);
    }
  }, [currentSessionId, isActive, isLoadingAllMessages, selectedProject, selectedSession, sessionStore]);

  return {
    chatMessages,
    addMessage,
    getTurnBaseRowId,
    rewindMessages,
    sessionActivity,
    isProcessing,
    canAbortSession,
    backgroundTasks,
    hasActiveBackgroundTasks,
    isReplyInFlight,
    isInputBlocked,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    refreshTokenUsage,
    transcriptItems,
    highlightedItemIndex,
    loadAllMessages,
    allMessagesLoaded,
    isLoadingAllMessages,
    createDiff,
    scrollRef,
    virtualizerRef,
    bottomClearance,
    shiftOnPrepend,
    handleScroll,
    stickToBottom,
    requestLatestMessages,
    revealQuoteSource,
  };
}
