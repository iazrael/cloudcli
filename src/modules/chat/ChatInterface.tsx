import { isRetiredProvider } from '@shared/protocol/chatEvents';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ArrowDownIcon } from 'lucide-react';

import { BotBootstrapEmptyState, BotMemoryPanel, BotSessionBar, useBotDetail } from '@/modules/bots';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useAuth } from '@/modules/auth';
import { IS_PLATFORM } from '@/shared/utils';
import { BotProposalActionsContext } from '@/modules/chat/context/BotProposalActionsContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import type { ChatInterfaceProps, PermissionMode,AsyncQuestion,ChatMessage,QuoteReference,ScheduledMessage } from '@/shared/types';
import { readDraftText, writeDraftText } from '@/shared/chatDrafts';
import { useConfirmDialog } from '@/shared/ui';
import { appendQuoteToDraft, buildQuoteBlock, setPendingQuoteJump } from '@/modules/chat/utils/quoteReply';
import { shouldClearComposerAfterSchedule } from '@/modules/chat/utils/composerScheduleClear';
import { hasSessionClearableContext } from '@/modules/chat/utils/sessionClearableContext';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useEscapeToAbortSession } from '@/modules/chat/hooks/useEscapeToAbortSession';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { createFakeSubmitEvent, useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useChatFontFamily } from '@/modules/chat/hooks/useChatFontFamily';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { useProviderAuthStatus } from '@/modules/provider-auth';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { useQueuedMessageSync } from '@/modules/chat/hooks/useQueuedMessageSync';
import { useScheduledJobs } from '@/modules/scheduled-jobs';
import { useProviderCapabilitiesMap } from '@/shared/hooks/useProviderCapabilities';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import { collectAsyncQuestions } from '@/modules/chat/utils/asyncQuestions';
import { api } from '@/shared/api';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onInputFocusChange,
  onSessionProcessing,
  onSessionIdle,
  processingSessions,
  onNavigateToSession,
  onStartNewSession,
  routeSessionId = null,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  externalMessageUpdate,
  newSessionTrigger,
  scheduledJobsEnabled = false,
  onViewTasks,
}: ChatInterfaceProps) {
  const { subscribe, isConnected } = useWebSocket();
  const { user } = useAuth();
  const voiceAccount = user?.id != null ? String(user.id) : user && IS_PLATFORM ? 'platform-single-account' : null;
  const { t } = useTranslation('chat');
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();
  // Tracks which Bot's docked Workbench & Memory panel is open; automatically closes when switching sessions.
  const [memoryPanelBotId, setMemoryPanelBotId] = useState<string | null>(null);
  // The turn anchor whose fork request is currently in flight. Forking copies
  // the session server-side and can take seconds on large sessions; this keeps
  // the Fork button honest (pending label, no repeat clicks) until it settles.
  const [forkingAnchorId, setForkingAnchorId] = useState<string | null>(null);

  const activeBotId = selectedSession?.botId ?? null;
  const { bot: activeBot } = useBotDetail(activeBotId);
  const isBotMemoryPanelOpen = Boolean(activeBotId && memoryPanelBotId === activeBotId);

  useEffect(() => {
    void refreshProviderAuthStatuses();
  }, [refreshProviderAuthStatuses]);

  // Reflects the chosen message font as `--chat-font-family` on <html>.
  useChatFontFamily();

  const sessionStore = useSessionStore();
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Stream buffers, throttle timers, and replay seqs live in the session
  // store (they are timeline state); only the subscribe bookkeeping above
  // belongs to this component.
  const resetStreamingState = useCallback(() => {
    sessionStore.resetStreamingState();
  }, [sessionStore]);

  const {
    provider,
    setProvider,
    providerModels,
    setProviderModel,
    supportsMessageEditing,
    supportsSteering,
    supportsContextClearing,
    supportsCompaction,
    supportsSideQuestions,
    supportsSessionForking,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    persistPermissionModeForSession,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelsError,
    modelSaveFailed,
    providerModelsReload,
    reloadSessionCatalog,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
    newSessionTrigger,
  });

  const {
    chatMessages,
    addMessage,
    getTurnBaseRowId,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    isUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    transcriptItems,
    highlightedItemIndex,
    createDiff,
    scrollRef,
    virtualizerRef,
    bottomClearance,
    shiftOnPrepend,
    handleScroll,
    stickToBottom,
    requestLatestMessages,
    revealQuoteSource,
    backgroundTasks,
    hasActiveBackgroundTasks,
    isReplyInFlight,
    isInputBlocked,
  } = useChatSessionState({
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
    showThinking: Boolean(showThinking),
    hasPendingPermissions: pendingPermissionRequests.length > 0,
  });

  const retiredSession = isRetiredProvider(selectedSession?.__provider ?? selectedSession?.provider);
  const retiredSelection = retiredSession || isRetiredProvider(provider);

  const namedBackgroundTasks = useMemo(() => {
    if (provider !== 'codex' || !backgroundTasks?.length) return backgroundTasks;
    const names = new Map(chatMessages.flatMap((message) =>
      message.toolId && message.subagent?.name ? [[message.toolId, message.subagent.name] as const] : [],
    ));
    return backgroundTasks.map((task) => {
      if (task.toolName !== 'Agent') return task;
      const detail = task.command || task.description || '';
      const uuidPrefix = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::\s*|$)/i;
      const name = names.get(task.id);
      if (!uuidPrefix.test(detail)) return task;
      const description = detail.replace(uuidPrefix, '');
      const label = name && !uuidPrefix.test(`${name}:`) ? name : '';
      const command = label && description ? `${label}: ${description}` : label || description;
      return { ...task, command: command || 'Agent', description: command || 'Agent' };
    });
  }, [provider, backgroundTasks, chatMessages]);

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    sessionStore.markEmptySession(sessionId);
    persistPermissionModeForSession(sessionId);
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [
    sessionStore,
    persistPermissionModeForSession,
    setCurrentSessionId,
    onSessionEstablished,
    onNavigateToSession,
  ]);

  const canClearContext = useMemo(
    () =>
      hasSessionClearableContext({
        sessionId: currentSessionId || selectedSession?.id,
        routeSessionId,
        messages: chatMessages,
      }),
    [chatMessages, currentSessionId, routeSessionId, selectedSession?.id],
  );

  /**
   * Clears the open session's context (ported from upstream #1787): the
   * conversation stays on screen, with a divider where the clear happened, and
   * the next message starts fresh.
   */
  const handleClearContext = useCallback(async () => {
    const sessionId = currentSessionId || selectedSession?.id;
    // The route names a conversation this view has not bound yet: clearing
    // here would clear the previous conversation's context instead.
    if (routeSessionId && routeSessionId !== sessionId) return;
    if (!supportsContextClearing) {
      addMessage({ type: 'assistant', content: t('misc.clearContextUnsupported'), timestamp: Date.now() });
      return;
    }
    // An empty session or one already ending at a context-cleared divider has no active context yet.
    if (!sessionId || (!isLoadingSessionMessages && !canClearContext)) {
      addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
      return;
    }

    try {
      const response = await api.clearSessionContext(sessionId);
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      }
      if (!payload?.data?.cleared) {
        addMessage({ type: 'assistant', content: t('misc.clearContextEmpty'), timestamp: Date.now() });
        return;
      }
      // The counter described the context that was just left behind.
      setTokenBudget(null);
      // Brings in the divider the server now ends the history with.
      await requestLatestMessages(sessionId, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addMessage({ type: 'error', content: t('misc.clearContextFailed', { message }), timestamp: Date.now() });
    }
  }, [addMessage, canClearContext, currentSessionId, isLoadingSessionMessages, requestLatestMessages, routeSessionId, selectedSession?.id, setTokenBudget, supportsContextClearing, t]);

  // Tracks whether ChatComposer currently owns an active voice recording or
  // finalization turn, so out-of-composer send paths (presets, schedule, /clear,
  // /compact) cannot race with voice capture.
  const isVoiceBusyRef = useRef(false);
  const handleVoiceBusyChange = useCallback((busy: boolean) => {
    isVoiceBusyRef.current = busy;
  }, []);

  // In-app confirmation ahead of the destructive /clear; `dialog` renders next
  // to the composer command dialog below.
  const { confirm, dialog: clearContextDialog } = useConfirmDialog();
  const confirmClearContext = useCallback(async () => {
    if (isVoiceBusyRef.current) return;
    const sessionId = currentSessionId || selectedSession?.id;
    if (routeSessionId && routeSessionId !== sessionId) return;
    if (!supportsContextClearing || !sessionId || (!isLoadingSessionMessages && !canClearContext)) {
      await handleClearContext();
      return;
    }
    if (await confirm({ title: t('misc.clearContextConfirm'), danger: true })) {
      if (isVoiceBusyRef.current) return;
      await handleClearContext();
    }
  }, [canClearContext, confirm, currentSessionId, handleClearContext, isLoadingSessionMessages, routeSessionId, selectedSession?.id, supportsContextClearing, t]);


  const {
    input,
    setInput,
    setTransientInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachments,
    attachmentQueue,
    attachmentBlock,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    isSubmitting,
    queuedDraft,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    editQueuedDraft,
    deleteQueuedDraft,
    ensureSessionForComposer,
    prepareVoiceTarget,
    consumeAcceptedVoiceAttachments,
    clearPendingVoiceAttachments,
    sendPresetMessage: sendPresetMessageRaw,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handleAbortBackgroundTasks,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    forceSendQueuedDraft,
    canForceSendQueuedDraft,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    pendingSteers,
    handleSteerOutcome,
    steerFromComposer,
    answerAsyncQuestions,
    pendingAnswers,
    recallContentToComposer,
    askSideQuestionFromComposer,
    dialog: composerCommandDialog,
} = useChatComposerState({
    supportsContextClearing,
    selectedProject,
    selectedSession,
    currentSessionId,
    routeSessionId,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    supportsSteering,
    supportsSideQuestions,
    processingSessions,
    canAbortSession,
    tokenBudget,
    setTokenBudget,
    sendMessage,
    sendByCtrlEnter,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onInputFocusChange,
    onFileOpen,
    onShowSettings,
    stickToBottomAfterSend: stickToBottom,
    addMessage,
    getTurnBaseRowId,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
    isInputBlocked,
    backgroundTasks,
    hasActiveBackgroundTasks,
    isConnected,
  });

  const sendPresetMessage = useCallback((text: string) => {
    if (isVoiceBusyRef.current) return;
    sendPresetMessageRaw(text);
  }, [sendPresetMessageRaw]);

  /**
   * Triggers `/compact` directly without overwriting the user's current draft
   * or attachments. Disabled when no session exists yet or a message edit is
   * active so `/compact` never allocates an empty session or rewrites a turn.
   */
  const handleCompactContext = useCallback(() => {
    if (isVoiceBusyRef.current) return;
    const sessionId = currentSessionId || selectedSession?.id;
    if (routeSessionId && routeSessionId !== sessionId) return;
    if (!supportsCompaction || !sessionId || editingAnchorId) return;
    void handleSubmit(
      createFakeSubmitEvent(),
      { content: '/compact', attachments: [], uploadedAttachments: [] },
      false,
      { skipCommandInterception: true },
    );
  }, [currentSessionId, editingAnchorId, handleSubmit, routeSessionId, selectedSession?.id, supportsCompaction]);

  // Mid-turn questions and their answers, derived from the rows themselves so
  // the cards, the pending bar and the user bubbles always agree with what the
  // conversation said. In-flight answers come from the composer, keyed by the
  // steer that carries them.
  const asyncQuestionState = useMemo(() => collectAsyncQuestions(chatMessages), [chatMessages]);
  const asyncQuestionAnswers = useMemo(
    () => new Map([...asyncQuestionState.answers].map(([id, answer]) => [id, answer.answer])),
    [asyncQuestionState],
  );
  const answeringAsyncQuestionIds = useMemo(
    () => new Set(pendingAnswers.flatMap((entry) => entry.answers.map((answer) => answer.id))),
    [pendingAnswers],
  );
  const openAsyncQuestions = useMemo(() => (
    asyncQuestionState.asked.filter((question) => !asyncQuestionAnswers.has(question.id))
  ), [asyncQuestionState, asyncQuestionAnswers]);

  /** Answers one question from its card; the hook batches whichever answers it is given. */
  const answerOneAsyncQuestion = useCallback((question: AsyncQuestion, answer: string) => {
    answerAsyncQuestions([{ id: question.id, question: question.title, answer }]);
  }, [answerAsyncQuestions]);

  useQueuedMessageSync({
    activeSessionId: selectedSession?.id || currentSessionId || null,
    subscribe,
    addMessage,
    onSessionProcessing,
  });

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden), then re-subscribe — the
  // `chat_subscribed` ack restores or clears the activity indicator, replays
  // missed live events, and re-attaches a still-running stream to this socket.
  // Read mid-run state through a ref: the handler's effect re-subscribes when
  // this callback's identity changes, so isProcessing must not be a dep.
  const isProcessingRef = useRef(isProcessing);
  isProcessingRef.current = isProcessing;
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    // Mid-run, skip the REST sync: the `chat.subscribe` replay (lastSeq) re-
    // delivers everything the socket missed, and refreshing a streaming
    // timeline mid-turn is what used to duplicate replies after the PWA
    // returned from a suspension. A replay that cannot bridge the gap is
    // flagged `stale` in the ack, and that path still refreshes unconditionally.
    if (isProcessingRef.current) return;
    // Sync the viewed conversation with whatever persisted while the socket
    // was down. The `chat.subscribe` itself is sent by useChatSessionState's
    // subscribe effect (the `ws` identity changes on reconnect) — sending it
    // here too doubled every subscribe frame on each reconnect.
    await requestLatestMessages(selectedSession.id, isActive);
  }, [isActive, requestLatestMessages, selectedProject, selectedSession]);

  useChatRealtimeHandlers({
    isActive,
    sendMessage,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    processingSessions,
    onSteerOutcome: handleSteerOutcome,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
  });

  // Puts the caret under a quote that was just handed to the composer. The
  // quote may not be in the textarea yet — one taken to a new session arrives
  // with that session's draft, a few renders later — so this waits for it,
  // and gives up rather than focus a composer that never received it.
  const focusComposerAfterQuote = useCallback((quoteBlock: string) => {
    // Focused at once as well, while the tap that asked for the quote is still
    // being handled: a phone only raises its keyboard for a focus made then.
    textareaRef.current?.focus({ preventScroll: true });
    let framesLeft = 30;
    const focusWhenQuoted = () => {
      const textarea = textareaRef.current;
      if (textarea && textarea.value.includes(quoteBlock)) {
        textarea.focus();
        const caretPosition = textarea.value.length;
        textarea.setSelectionRange(caretPosition, caretPosition);
        textarea.scrollTop = textarea.scrollHeight;
        return;
      }
      framesLeft -= 1;
      if (framesLeft > 0) {
        window.requestAnimationFrame(focusWhenQuoted);
      }
    };
    window.requestAnimationFrame(focusWhenQuoted);
  }, [textareaRef]);

  /** Quotes text selected in a reply into this session's composer, ready to be answered. */
  const handleQuoteInReply = useCallback((selectedText: string) => {
    const quoteBlock = buildQuoteBlock(selectedText);
    setInput((previous) => appendQuoteToDraft(previous, quoteBlock));
    focusComposerAfterQuote(quoteBlock);
  }, [focusComposerAfterQuote, setInput]);

  const quoteSourceSessionId = selectedSession?.id || currentSessionId;
  const quoteSourceTitle = selectedSession?.summary || selectedSession?.title;
  /**
   * Opens a new session in this project with the selected text quoted in its
   * composer. The quote is written to the new chat's draft first, so it is
   * what the composer shows when it gets there, and it names this session so
   * the new one can lead back to the reply.
   */
  const handleQuoteInNewSession = useCallback((selectedText: string) => {
    if (!selectedProject || !onStartNewSession) return;
    const quoteBlock = buildQuoteBlock(selectedText, quoteSourceSessionId ? {
      sessionId: quoteSourceSessionId,
      title: quoteSourceTitle || t('quote.untitledSource'),
    } : undefined);
    // An edit of a sent message belongs to the session being left. Kept, it
    // would turn the new session's first send into an edit of a message that
    // session does not have, which the server refuses after the composer has
    // already let go of the text.
    if (editingAnchorId) {
      cancelEditMessage();
    }
    // A chat that has not been sent yet keeps its draft under its project.
    const newChatDraftScope = `project:${selectedProject.projectId}`;
    writeDraftText(newChatDraftScope, appendQuoteToDraft(readDraftText(newChatDraftScope), quoteBlock));
    onStartNewSession(selectedProject);
    focusComposerAfterQuote(quoteBlock);
  }, [
    cancelEditMessage,
    editingAnchorId,
    focusComposerAfterQuote,
    onStartNewSession,
    quoteSourceSessionId,
    quoteSourceTitle,
    selectedProject,
    t,
  ]);

  /**
   * Goes to the reply a quote in a sent message was taken from: a scroll when
   * it was said in this session, a switch to its own session — which scrolls
   * once it has loaded — when the quote names another one.
   */
  const handleOpenQuoteSource = useCallback((reference: QuoteReference, message: ChatMessage) => {
    if (reference.sessionId && reference.sessionId !== quoteSourceSessionId) {
      if (reference.quote) {
        setPendingQuoteJump(reference.sessionId, { quote: reference.quote, quotedAt: message.timestamp });
      }
      onNavigateToSession?.(reference.sessionId);
      return;
    }
    if (reference.quote) {
      revealQuoteSource(reference.quote, message.timestamp);
    }
  }, [onNavigateToSession, quoteSourceSessionId, revealQuoteSource]);

  // Ported from upstream #1791: Escape inside a rename field, a menu, a modal
  // or the composer itself dismisses that layer instead of aborting the turn.
  useEscapeToAbortSession({
    canAbortSession,
    onAbortSession: handleAbortSession,
    composerRef: textareaRef,
  });

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  const handleSelectComposerModel = useCallback(async (model: string) => {
    try {
      await selectProviderModel(provider, model, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session model:', error);
    }
  }, [currentSessionId, provider, selectProviderModel, selectedSession?.id]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [currentSessionId, provider, selectProviderEffort, selectedSession?.id]);

  // A schedule bound to the previous chat would fire into the conversation the
  // user just routed away from; until the route binds, the scheduled list hides.
  const boundScheduleSessionId = currentSessionId || selectedSession?.id || null;
  const scheduledSessionId = routeSessionId && routeSessionId !== boundScheduleSessionId ? null : boundScheduleSessionId;
  // The round trip behind scheduling outlasts a keystroke and a chat switch:
  // the post-success clear reads these mirrors, which track the composer now,
  // not the values this callback was created with.
  const composerScopeRef = useRef(routeSessionId || selectedSession?.id || currentSessionId || (selectedProject ? `project:${selectedProject.projectId}` : null));
  composerScopeRef.current = routeSessionId || selectedSession?.id || currentSessionId || (selectedProject ? `project:${selectedProject.projectId}` : null);
  const inputValueRef = useRef(input);
  inputValueRef.current = input;
  const {
    scheduledMessages,
    schedule: scheduleMessage,
    cancel: cancelScheduledMessage,
    refresh: refreshScheduledMessages,
  } = useScheduledMessages(scheduledSessionId, subscribe);

  // 撤回定时消息（排队消息的编辑按钮同款）：先让服务端取消，成功才把文本放回
  // 输入框；失败时横幅原样保留，用户重试。定时消息不带附件，只还原文本。
  const recallScheduledMessage = useCallback(async (message: ScheduledMessage) => {
    if (!await cancelScheduledMessage(message.id)) {
      addMessage({ type: 'error', content: t('schedule.recallFailed'), timestamp: new Date() });
      return;
    }
    recallContentToComposer(message.content, message.sessionId || currentSessionId || selectedSession?.id || '');
  }, [cancelScheduledMessage, recallContentToComposer, addMessage, t, currentSessionId, selectedSession?.id]);

  const { createJob: createScheduledJob } = useScheduledJobs({ enabled: false });

  // Refresh pending messages after a run sends them.
  const wasProcessingRef = useRef(isProcessing);
  useEffect(() => {
    if (wasProcessingRef.current && !isProcessing) {
      void refreshScheduledMessages();
      void reloadSessionCatalog();
      // Refresh docked Bot workbench & memory panels after a Bot turn settles
      // so MCP tool writes (`bot_state_patch` / `bot_memory_retain`) show immediately.
      if (activeBotId && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT, { detail: { botId: activeBotId } }));
      }
    }
    wasProcessingRef.current = isProcessing;
  }, [activeBotId, isProcessing, refreshScheduledMessages, reloadSessionCatalog]);

  const { capabilities: providerCapabilities } = useProviderCapabilitiesMap();
  // Informational only: engines that schedule inside their own session get a
  // hint in the repeat entry, not a disabled feature.
  const supportsNativeScheduling = providerCapabilities?.[provider]?.supportsNativeScheduling ?? false;

  // Voice dictation replaces the draft with the dictated text and restores the
  // pre-voice draft when the turn settles (ChatComposer's choreography). Live
  // previews pass `persist: false` so reloading during recording/finalizing
  // restores the original draft; settled outcomes persist into the owning scope.
  const handleVoiceDraftReplace = useCallback((text: string, scope: string | null, options?: { persist?: boolean }) => {
    const persist = options?.persist !== false;
    if (scope && composerScopeRef.current !== scope) {
      if (persist) writeDraftText(scope, text);
      return;
    }
    if (persist) {
      setInput(text);
    } else {
      setTransientInput(text);
    }
  }, [setInput, setTransientInput]);

  const handleScheduleMessage = useCallback(async (scheduledFor: Date) => {
    if (isVoiceBusyRef.current) return;
    const content = input.trim();
    if (!content) return;
    if (routeSessionId && routeSessionId !== scheduledSessionId) return;
    const scopeAtSubmit = composerScopeRef.current;

    let targetSessionId = scheduledSessionId;
    let created = false;
    try {
      if (!targetSessionId) {
        const ensured = await ensureSessionForComposer({ initialMessage: content });
        targetSessionId = ensured.sessionId;
        created = ensured.created;
      }
      const scheduled = await scheduleMessage({
        sessionId: targetSessionId,
        content,
        scheduledFor,
        options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
      });
      if (!scheduled) {
        throw new Error('schedule_failed');
      }
    } catch (error) {
      if (error instanceof Error && (error.message === 'cancelled' || error.message === 'route_unresolved')) {
        return;
      }
      addMessage({
        type: 'error',
        content: t('schedule.createFailed', { defaultValue: 'Could not schedule this message. Please try again.' }),
        timestamp: new Date(),
      });
      return;
    }

    // Only the text that was scheduled, still in the scope it was scheduled
    // from (or the newly allocated session it moved to), leaves the composer:
    // newer typing and a chat that changed during the round trip are kept intact.
    const scopeNow = composerScopeRef.current;
    const shouldClearCurrent = shouldClearComposerAfterSchedule({
      scopeAtSubmit,
      scopeNow,
      targetSessionId: created ? targetSessionId : undefined,
      composerText: inputValueRef.current,
      scheduledText: content,
    });
    if (shouldClearCurrent) {
      if (created && scopeNow !== targetSessionId) {
        writeDraftText(targetSessionId, '');
      }
      setInput('');
    } else if (created && readDraftText(targetSessionId).trim() === content) {
      // User switched away after session creation; clear only the migrated text
      // in the newly created session while keeping its attachments and the active chat untouched.
      writeDraftText(targetSessionId, '');
    }
  }, [
    addMessage,
    currentProviderEffort,
    currentProviderModel,
    ensureSessionForComposer,
    input,
    permissionMode,
    routeSessionId,
    scheduleMessage,
    scheduledSessionId,
    setInput,
    t,
  ]);

  const handleScheduleTask = useCallback(async (schedule: {
    cronExpression?: string;
    runAt?: string;
    timezone: string;
    rotateAfterDays?: number;
  }) => {
    if (isVoiceBusyRef.current) return;
    const content = input.trim();
    const sessionId = currentSessionId || selectedSession?.id;
    if (!content || !sessionId) return;
    if (routeSessionId && routeSessionId !== sessionId) return;
    const scopeAtSubmit = composerScopeRef.current;

    try {
      await createScheduledJob({
        name: content.length > 60 ? `${content.slice(0, 60)}…` : content,
        prompt: content,
        sessionMode: 'reuse',
        sessionId,
        ...(schedule.rotateAfterDays ? { rotateAfterDays: schedule.rotateAfterDays } : {}),
        options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
        cronExpression: schedule.cronExpression,
        runAt: schedule.runAt,
        timezone: schedule.timezone,
      });
      // Same captured-scope-and-text rule as handleScheduleMessage: a newer
      // edit or a chat switch during the request keeps the composer as it is.
      if (
        shouldClearComposerAfterSchedule({
          scopeAtSubmit,
          scopeNow: composerScopeRef.current,
          composerText: inputValueRef.current,
          scheduledText: content,
        })
      ) {
        setInput('');
      }
    } catch (error) {
      console.error('Failed to create scheduled task:', error);
    }
  }, [
    createScheduledJob,
    currentProviderEffort,
    currentProviderModel,
    currentSessionId,
    input,
    permissionMode,
    routeSessionId,
    selectedSession?.id,
    setInput,
  ]);

  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.transcriptAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;
    // One fork at a time: a second click while the copy runs would fight over
    // the pending marker. The button is disabled in-session, but the user may
    // have switched sessions where nothing looks pending — say why instead of
    // swallowing the click.
    if (forkingAnchorId) {
      toast.info(t('message.forkInProgress', { defaultValue: 'A fork is already in progress' }));
      return;
    }

    setForkingAnchorId(anchorId);
    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.message || `HTTP ${response.status}`);
      }
      toast.success(t('message.forked', { defaultValue: 'Forked to a new session' }));
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error('Error forking session:', error);
      // The toast is what gets seen; the error row keeps a record in the
      // transcript after it fades.
      toast.error(t('message.forkFailed', { defaultValue: 'Fork failed: {{message}}', message: reason }));
      addMessage({ type: 'error', content: t('message.forkFailed', { defaultValue: 'Fork failed: {{message}}', message: reason }), timestamp: new Date() });
    } finally {
      setForkingAnchorId(null);
    }
  }, [addMessage, forkingAnchorId, onNavigateToSession, selectedSession?.id, t]);

  // Stable adapter so ChatMessagesPane's React.memo is not defeated by an
  // inline arrow recreated on every render.
  const handlePaneProviderChange = useCallback(
    (nextProvider: Parameters<typeof setProvider>[0]) => setProvider(nextProvider),
    [setProvider],
  );

  const selectedProviderLabel = getProviderDisplayName(provider);
  // Claude cannot replace a sent message while its held CLI process runs
  // background work: the edit needs a fresh process, which would kill that
  // work. Say so on the edit affordance instead of letting the send fail.
  const messageEditingBlockedByBackgroundWork = provider === 'claude' && hasActiveBackgroundTasks;

  const handleStartNewBotSession = useCallback(async (targetBotId: string) => {
    const response = await api.bots.openSession(targetBotId, { reuseLatest: false });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      data?: { sessionId?: string; permissionMode?: string };
    };
    const opened = payload.data;
    if (!opened?.sessionId) {
      return;
    }
    if (opened.permissionMode && typeof localStorage !== 'undefined') {
      const storageKey = `permissionMode-${opened.sessionId}`;
      if (!localStorage.getItem(storageKey)) {
        localStorage.setItem(storageKey, opened.permissionMode);
      }
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT, { detail: { botId: targetBotId } }));
    }
    onNavigateToSession?.(opened.sessionId);
  }, [onNavigateToSession]);

  // Keep successful PUTs visible when virtualized cards remount before history is fetched again.
  const [appliedProposalIds, setAppliedProposalIds] = useState<ReadonlySet<string>>(() => new Set());
  const botProposalActionsValue = useMemo(() => ({
    readOnly: retiredSession,
    appliedProposalIds,
    onApplied: (id: string) => setAppliedProposalIds(previous => new Set(previous).add(id)),
    onViewTasks: scheduledJobsEnabled ? onViewTasks : undefined,
    activeBotId,
    activeBotSoulPrompt: activeBot?.soulPrompt ?? null,
    onContinueTuning: activeBotId
      ? () => sendPresetMessage(t('bots:proposal.continueAdjustingPrompt'))
      : undefined,
    onClearContext: activeBotId && supportsContextClearing && canClearContext
      ? () => void confirmClearContext()
      : undefined,
    onStartNewSession: activeBotId && !supportsContextClearing && onNavigateToSession
      ? handleStartNewBotSession
      : undefined,
  }), [
    retiredSession,
    appliedProposalIds,
    onViewTasks,
    scheduledJobsEnabled,
    activeBot?.soulPrompt,
    activeBotId,
    canClearContext,
    confirmClearContext,
    handleStartNewBotSession,
    onNavigateToSession,
    sendPresetMessage,
    supportsContextClearing,
    t,
  ]);

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <BotProposalActionsContext.Provider value={botProposalActionsValue}>
      <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {activeBotId && !retiredSession && (
          <BotSessionBar
            botId={activeBotId}
            selectedProject={selectedProject}
            currentPermissionMode={permissionMode}
            isMemoryPanelOpen={isBotMemoryPanelOpen}
            onToggleMemoryPanel={() => setMemoryPanelBotId((current) => (current === activeBotId ? null : activeBotId))}
            onTunePersona={() => sendPresetMessage(t('bots:bootstrap.tunePersonaPrompt'))}
            onOpenAgentsFile={onFileOpen ? () => onFileOpen('.bot/AGENTS.md') : undefined}
          />
        )}
        {chatMessages.length === 0 ? (
          (isLoadingSessionMessages || isProcessing) ? (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <div className="flex items-center space-x-2 text-gray-500 dark:text-gray-400">
                <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
                <p>{t('session.loading.sessionMessages')}</p>
              </div>
            </div>
          ) : retiredSession ? (
            <div className="flex-1 p-4 text-center text-sm text-muted-foreground">
              {selectedSession && sessionStore.getSessionSlot(selectedSession.id)?.status === 'error' && (
                <p role="alert">{t('retired.historyUnavailable')}</p>
              )}
            </div>
          ) : activeBotId ? (
            <BotBootstrapEmptyState
              botId={activeBotId}
              onSendPrompt={sendPresetMessage}
            />
          ) : (
            <ProviderSelectionEmptyState
              selectedSession={selectedSession}
              currentSessionId={currentSessionId}
              provider={provider}
              setProvider={handlePaneProviderChange}
              textareaRef={textareaRef}
              providerModels={providerModels}
              setProviderModel={setProviderModel}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              providerModelsLoading={providerModelsLoading}
              providerAuthStatus={providerAuthStatus}
              setInput={setInput}
            />
          )
        ) : (
        <ChatMessagesPane
          scrollRef={scrollRef}
          virtualizerRef={virtualizerRef}
          onScroll={handleScroll}
          shiftOnPrepend={shiftOnPrepend}
          transcriptItems={transcriptItems}
          highlightedItemIndex={highlightedItemIndex}
          isProcessing={isProcessing}
          bottomClearance={bottomClearance}
          chatMessages={chatMessages}
          selectedSession={selectedSession}
          provider={provider}
          onEditMessage={!retiredSelection && supportsMessageEditing && !isProcessing && !messageEditingBlockedByBackgroundWork ? beginEditMessage : undefined}
          editDisabledReason={supportsMessageEditing && messageEditingBlockedByBackgroundWork
            ? t('message.editBlockedByBackgroundWork', {
              defaultValue: "You can't edit a sent message while background work is still running. Wait for it to finish, or stop the background task, then try again.",
            })
            : undefined}
          onForkFromMessage={!retiredSelection && supportsSessionForking ? handleForkFromMessage : undefined}
          forkingAnchorId={forkingAnchorId}
          onQuoteInReply={retiredSelection ? undefined : handleQuoteInReply}
          onQuoteInNewSession={!retiredSelection && onStartNewSession ? handleQuoteInNewSession : undefined}
          onOpenQuoteSource={handleOpenQuoteSource}
          asyncQuestionAnswers={asyncQuestionAnswers}
          answeringAsyncQuestionIds={answeringAsyncQuestionIds}
          onAnswerAsyncQuestion={retiredSelection ? undefined : answerOneAsyncQuestion}
          isLoadingMoreMessages={isLoadingMoreMessages}
          createDiff={createDiff}
          onFileOpen={onFileOpen}
          showRawParameters={showRawParameters}
          showThinking={showThinking}
          selectedProject={selectedProject}
        />
        )}

        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
              <button
                type="button"
                onClick={stickToBottom}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          {retiredSelection ? (
            <p role="status" className="border-t border-border p-3 text-center text-sm text-muted-foreground">
              {t(retiredSession ? 'retired.history' : 'retired.selection')}
            </p>
          ) : <ChatComposer
          onNavigateToSession={onNavigateToSession}
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          sessionId={currentSessionId}
          workspacePath={selectedProject?.fullPath || selectedProject?.path || null}
          onDismissPermissionRequest={(requestId) => {
            setPendingPermissionRequests((previous) =>
              previous.filter((request) => request.requestId !== requestId),
            );
          }}
          onInsertIntoComposer={(text) => recallContentToComposer(text, currentSessionId || selectedSession?.id || '')}
          openAsyncQuestions={openAsyncQuestions}
          answeringAsyncQuestionIds={answeringAsyncQuestionIds}
          onAnswerAsyncQuestion={answerOneAsyncQuestion}
          activity={sessionActivity}
          isLoading={isProcessing}
          canAbortSession={canAbortSession}
          onAbortSession={handleAbortSession}
          onAbortBackgroundTasks={handleAbortBackgroundTasks}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={(mode) => selectPermissionMode(mode as PermissionMode)}
          provider={provider}
          providerLabel={selectedProviderLabel}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          modelsError={providerModelsError}
          modelSaveFailed={modelSaveFailed}
          onReloadModels={() => void providerModelsReload()}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          slashCommandsCount={slashCommandsCount}
          onToggleCommandMenu={handleToggleCommandMenu}
          hasInput={Boolean(input.trim())}
          onClearInput={handleClearInput}
          onSubmit={handleSubmit}
          isSubmitting={isSubmitting}
          isDragActive={isDragActive}
          queuedDraft={queuedDraft}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          attachments={attachments}
          attachmentQueue={attachmentQueue}
          attachmentBlock={attachmentBlock}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          prepareVoiceTarget={isConnected && (!routeSessionId || routeSessionId === (selectedSession?.id || currentSessionId)) ? prepareVoiceTarget : undefined}
          voiceAccount={voiceAccount}
          voiceScope={routeSessionId || selectedSession?.id || currentSessionId || (selectedProject ? `project:${selectedProject.projectId}` : null)}
          onVoiceDraftReplace={handleVoiceDraftReplace}
          onVoiceBusyChange={handleVoiceBusyChange}
          onVoiceSettleWithoutAccept={clearPendingVoiceAttachments}
          onVoiceAccepted={(sessionId, attachmentIds) => {
            consumeAcceptedVoiceAttachments(sessionId, attachmentIds);
            if (composerScopeRef.current === sessionId) void requestLatestMessages(sessionId, true);
          }}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          scheduledJobsEnabled={scheduledJobsEnabled && Boolean(scheduledSessionId)}
          onScheduleMessage={handleScheduleMessage}
          onScheduleTask={handleScheduleTask}
          onRecallScheduledMessage={recallScheduledMessage}
          onCancelScheduledMessage={cancelScheduledMessage}
          supportsNativeScheduling={supportsNativeScheduling}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
          backgroundTasks={namedBackgroundTasks}
          hasActiveBackgroundTasks={hasActiveBackgroundTasks}
          isInputBlocked={isInputBlocked}
          isReplyInFlight={isReplyInFlight}
          onForceSendQueuedDraft={canForceSendQueuedDraft ? forceSendQueuedDraft : undefined}
          backgroundSendPrompt={backgroundSendPrompt}
          onResolveBackgroundSendPrompt={resolveBackgroundSendPrompt}
          onCompactContext={supportsCompaction ? handleCompactContext : undefined}
          onClearContext={supportsContextClearing ? () => void confirmClearContext() : undefined}
          canClearContext={canClearContext}
          supportsSteering={supportsSteering}
          pendingSteers={pendingSteers}
          onSteerFromComposer={supportsSteering ? steerFromComposer : undefined}
          supportsSideQuestions={supportsSideQuestions}
          onAskSideQuestion={supportsSideQuestions ? askSideQuestionFromComposer : undefined}
          sideQuestionSessionId={currentSessionId}
        />}
        </div>
      </div>

      {activeBotId && !retiredSession && isBotMemoryPanelOpen && (
        <BotMemoryPanel
          botId={activeBotId}
          onClose={() => setMemoryPanelBotId(null)}
          onNavigateToSession={onNavigateToSession}
          onQuoteAgendaItem={handleQuoteInReply}
        />
      )}
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        providerAuthStatus={providerAuthStatus}
        onSelectProviderModel={selectProviderModel}
      />

      {/* In-app confirmations: composer bash commands and /clear. */}
      {composerCommandDialog}
      {clearContextDialog}
      </BotProposalActionsContext.Provider>
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
