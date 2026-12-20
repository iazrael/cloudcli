import { useTranslation } from 'react-i18next';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
  TouchEvent,
} from 'react';
import { ActivityIcon, PaperclipIcon, SquareSlashIcon, MessageSquarePlusIcon, MessagesSquareIcon, XIcon, Loader2, ArrowUpIcon, PencilIcon, EraserIcon, Maximize2Icon, Minimize2Icon } from 'lucide-react';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { useVoiceAvailable } from '@/modules/chat/hooks/useVoiceAvailable';
import type { QueuedDraft } from '@/modules/chat/hooks/useChatComposerState';
import { createFakeSubmitEvent } from '@/modules/chat/hooks/useChatComposerState';
import { readTokenUsageTotals } from '@/modules/chat/composer/tokenUsage';
import type { LLMProvider, SessionActivity, ScheduledJob, ScheduledMessage,AsyncQuestion,BackgroundSendChoice,BackgroundSendPrompt,PendingPermissionRequest,PendingSteer,PermissionMode,ComposerAttachmentBlock,ComposerAttachmentItem,ComposerAttachmentQueue,ProviderModelOption,ActiveBackgroundTask } from '@/shared/types';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import { cn } from '@/shared/utils';
import { recordViewportSample } from '@/shared/diagnostics/viewportDiagnostics';
import {
  PromptInput,
  PromptInputHeader,
  PromptInputBody,
  PromptInputTextarea,
  PromptInputFooter,
  PromptInputTools,
  PromptInputButton,
  PromptInputSubmit,
} from '@/modules/chat/composer/PromptInputFork';

import CommandMenu from '@/modules/chat/composer/CommandMenu';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import ComposerOverflowMenu from '@/modules/chat/composer/ComposerOverflowMenu';
import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import AttachmentRejectionNotice from '@/modules/chat/composer/AttachmentRejectionNotice';
import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import { useApprovalNoteStatuses } from '@/modules/chat/utils/approvalNoteStatusStore';
import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import ComposerUsageStatusLine from '@/modules/chat/composer/ComposerUsageStatusLine';
import QueuedMessageCard from '@/modules/chat/composer/QueuedMessageCard';
import SteeredMessageCard from '@/modules/chat/composer/SteeredMessageCard';
import { AsyncQuestionBar } from '@/modules/chat/composer/AsyncQuestionBar';
import type { OpenAsyncQuestion } from '@/modules/chat/utils/asyncQuestions';
import { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import { ExecutionTaskStrip } from '@/modules/executions';
import BackgroundTaskIndicator from '@/modules/chat/composer/BackgroundTaskIndicator';
import BackgroundSendDialog from '@/modules/chat/composer/BackgroundSendDialog';
import ComposerModelMenu from '@/shared/ui/ComposerModelMenu';
import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import ComposerSendMenu from '@/modules/chat/composer/ComposerSendMenu';
import type { ComposerSendMenuChoice } from '@/modules/chat/composer/ComposerSendMenu';

type MentionableFile = {
  name: string;
  path: string;
}

type SlashCommand = {
  name: string;
  description?: string;
  namespace?: string;
  path?: string;
  type?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

type ChatComposerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  sessionId?: string | null;
  onNavigateToSession?: (sessionId: string) => void;
  onDismissPermissionRequest?: (requestId: string) => void;
  onInsertIntoComposer?: (text: string) => void;
  activity: SessionActivity | null;
  isLoading: boolean;
  /** Whether Stop can act now; busy work nothing can stop (a ZCode agent past its turn) keeps the send button. */
  canAbortSession: boolean;
  onAbortSession: () => void;
  onAbortBackgroundTasks: () => void;
  permissionMode: PermissionMode | string;
  availablePermissionModes: (PermissionMode | string)[];
  onSelectPermissionMode: (mode: PermissionMode | string) => void;
  /** The session's engine id; the permission banner uses it to decide whether a persistent allow rule exists. */
  provider: LLMProvider;
  providerLabel: string;
  effort: string;
  availableEffortOptions: NonNullable<ProviderModelOption['effort']>['values'];
  onSelectEffort: (effort: string) => void;
  model: string;
  availableModelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
  modelsError: boolean;
  modelSaveFailed?: boolean;
  onReloadModels: () => void;
  tokenBudget: Record<string, unknown> | null;
  onShowTokenUsage: () => void;
  /** Clears the session's context; absent when the session cannot be cleared. */
  onClearContext?: () => void;
  slashCommandsCount: number;
  onToggleCommandMenu: () => void;
  hasInput: boolean;
  onClearInput: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => void;
  /**
   * True from the moment a submit is accepted until the backend has the
   * message — the window where it is queued or a new conversation's id is
   * allocated. Shown as a spinning, disabled send button so the click is
   * visibly acknowledged instead of looking ignored.
   */
  isSubmitting: boolean;
  isDragActive: boolean;
  queuedDraft: QueuedDraft | null;
  onEditQueuedDraft: () => void;
  /** True while the composer is editing an already-sent message (edit & resend). */
  isEditingSentMessage: boolean;
  onCancelEditMessage: () => void;
  scheduledMessages: ScheduledMessage[];
  /** Recurring jobs bound to this session, shown above the input. */
  scheduledJobs: ScheduledJob[];
  /** Whether the scheduled-tasks feature is on; hides the repeat entry when off. */
  scheduledJobsEnabled: boolean;
  onScheduleMessage: (scheduledFor: Date) => void;
  onScheduleTask: (schedule: {
    cronExpression?: string;
    runAt?: string;
    timezone: string;
    /** Days before the bound session is rotated; omitted never rotates. */
    rotateAfterDays?: number;
  }) => void;
  /** Cancels a scheduled message and puts its text back into the composer. */
  onRecallScheduledMessage: (message: ScheduledMessage) => void;
  onCancelScheduledMessage: (id: string) => void;
  onDeleteScheduledJob: (id: string) => void;
  /** Whether the current provider schedules inside its own session (hint only). */
  supportsNativeScheduling: boolean;
  onDeleteQueuedDraft: () => void;
  attachments: readonly ComposerAttachmentItem[];
  attachmentQueue: ComposerAttachmentQueue;
  /** Why attachments hold the send back; the hook's submit gate enforces it, this only shows it. */
  attachmentBlock: ComposerAttachmentBlock;
  showFileDropdown: boolean;
  filteredFiles: MentionableFile[];
  selectedFileIndex: number;
  onSelectFile: (file: MentionableFile) => void;
  filteredCommands: SlashCommand[];
  selectedCommandIndex: number;
  onCommandSelect: (command: SlashCommand, index: number, isHover: boolean) => void;
  onCloseCommandMenu: () => void;
  isCommandMenuOpen: boolean;
  frequentCommands: SlashCommand[];
  getRootProps: (...args: unknown[]) => Record<string, unknown>;
  getInputProps: (...args: unknown[]) => Record<string, unknown>;
  openAttachmentPicker: () => void;
  inputHighlightRef: RefObject<HTMLDivElement>;
  renderInputWithMentions: (text: string) => ReactNode;
  textareaRef: RefObject<HTMLTextAreaElement>;
  input: string;
  onVoiceTranscript?: (text: string, send?: boolean) => void;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onTextareaScrollSync: (target: HTMLTextAreaElement) => void;
  onTextareaInput: (event: FormEvent<HTMLTextAreaElement>) => void;
  isInputFocused?: boolean;
  onInputFocusChange?: (focused: boolean) => void;
  placeholder: string;
  isTextareaExpanded: boolean;
  sendByCtrlEnter?: boolean;
  backgroundTasks?: ActiveBackgroundTask[];
  hasActiveBackgroundTasks?: boolean;
  /** Whether a new message has to be queued; see `isInputBlocked` in useChatSessionState. */
  isInputBlocked?: boolean;
  /** A reply is streaming, so anything sent waits for this turn to end. */
  isReplyInFlight?: boolean;
  /** Present only while a force send can be taken: the turn is over and only background work is waited on. */
  onForceSendQueuedDraft?: () => void;
  /** Open send-over-background-work prompt; rendered by BackgroundSendDialog. */
  backgroundSendPrompt: BackgroundSendPrompt | null;
  /** Answers the open prompt: send now (stopping the work), queue, or cancel. */
  onResolveBackgroundSendPrompt: (choice: BackgroundSendChoice) => void;
  /** Whether the provider can take a message into a running turn; gates the composer's Steer button. */
  supportsSteering?: boolean;
  /** Sends the current draft into the running turn (chat.steer) instead of queueing it. */
  onSteerFromComposer?: () => void;
  /** Whether a question can be asked beside this session on a read-only fork; gates the composer's side-question button. */
  supportsSideQuestions?: boolean;
  /** Asks the current draft as a side question (chat.side_question); refuses with a timeline error when unsupported. */
  onAskSideQuestion?: (sessionId: string | null, text: string) => void;
  /** The session a side question would be asked beside; null hides the button. */
  sideQuestionSessionId?: string | null;
  /** Messages sent into the running turn that the agent has not read yet, each shown as a card above the composer until its echo lands in the transcript. */
  pendingSteers?: PendingSteer[];
  /** Mid-turn questions nobody has answered yet, oldest first; shown as a bar above the composer while the stream scrolls their cards away. */
  openAsyncQuestions?: OpenAsyncQuestion[];
  /** Question ids whose answer is still on its way; their choices are disabled. */
  answeringAsyncQuestionIds?: ReadonlySet<string>;
  /** Sends one answer to a mid-turn question into the conversation. */
  onAnswerAsyncQuestion?: (question: AsyncQuestion, answer: string) => void;
}

/**
 * Whether the composer offers the "send later" (定时发送) trigger.
 *
 * The popover, the scheduling hook and the server-side dispatcher all live in
 * this same flow, so messages scheduled before any switch-off still show in
 * the list above the input and are still sent on time.
 */
const SHOW_SCHEDULE_TRIGGER = true;

// A stable empty default, so a composer with no steered messages (every
// caller but the chat tab) does not get a new array each render.
const NO_PENDING_STEERS: PendingSteer[] = [];
// Same, for the composer's pending-question bar.
const NO_OPEN_ASYNC_QUESTIONS: OpenAsyncQuestion[] = [];

function ChatComposer({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  sessionId = null,
  onNavigateToSession,
  onDismissPermissionRequest,
  onInsertIntoComposer,
  activity,
  isLoading,
  canAbortSession,
  onAbortSession,
  onAbortBackgroundTasks,
  permissionMode,
  availablePermissionModes,
  onSelectPermissionMode,
  provider,
  providerLabel,
  effort,
  availableEffortOptions,
  onSelectEffort,
  model,
  availableModelOptions,
  onSelectModel,
  modelsLoading,
  modelsError,
  modelSaveFailed,
  onReloadModels,
  tokenBudget,
  onClearContext,
  onShowTokenUsage,
  slashCommandsCount,
  onToggleCommandMenu,
  hasInput,
  onClearInput,
  onSubmit,
  isSubmitting,
  isDragActive,
  queuedDraft,
  onEditQueuedDraft,
  isEditingSentMessage,
  onCancelEditMessage,
  scheduledMessages,
  scheduledJobs,
  scheduledJobsEnabled,
  onScheduleMessage,
  onScheduleTask,
  onRecallScheduledMessage,
  onCancelScheduledMessage,
  onDeleteScheduledJob,
  supportsNativeScheduling,
  onDeleteQueuedDraft,
  attachments,
  attachmentQueue,
  attachmentBlock,
  showFileDropdown,
  filteredFiles,
  selectedFileIndex,
  onSelectFile,
  filteredCommands,
  selectedCommandIndex,
  onCommandSelect,
  onCloseCommandMenu,
  isCommandMenuOpen,
  frequentCommands,
  getRootProps,
  getInputProps,
  openAttachmentPicker,
  inputHighlightRef,
  renderInputWithMentions,
  textareaRef,
  input,
  onVoiceTranscript,
  onInputChange,
  onTextareaClick,
  onTextareaKeyDown,
  onTextareaPaste,
  onTextareaScrollSync,
  onTextareaInput,
  isInputFocused = false,
  onInputFocusChange,
  placeholder,
  isTextareaExpanded,
  sendByCtrlEnter = false,
  backgroundTasks = [],
  hasActiveBackgroundTasks = false,
  isInputBlocked,
  isReplyInFlight = false,
  onForceSendQueuedDraft,
  backgroundSendPrompt,
  onResolveBackgroundSendPrompt,
  supportsSteering = false,
  pendingSteers = NO_PENDING_STEERS,
  openAsyncQuestions = NO_OPEN_ASYNC_QUESTIONS,
  answeringAsyncQuestionIds,
  onAnswerAsyncQuestion,
  onSteerFromComposer,
  supportsSideQuestions = false,
  onAskSideQuestion,
  sideQuestionSessionId = null,
}: ChatComposerProps) {
  const { t } = useTranslation('chat');
  const fileDropdownRef = useRef<HTMLDivElement | null>(null);
  const selectedFileRef = useRef<HTMLDivElement | null>(null);
  // Expands the composer in-place into a full-viewport editing layer for long drafts
  // without remounting the textarea or losing caret/selection/IME state.
  const [isFullscreen, setIsFullscreen] = useState(false);
  const wasFullscreenRef = useRef(false);
  const prevInputRef = useRef(input);
  const userClearedToEmptyRef = useRef(false);
  const prevSessionIdRef = useRef(sessionId);

  const commandMenuPosition = useMemo(() => {
    if (!isCommandMenuOpen) {
      return { top: 0, left: 16, bottom: 90 };
    }
    const textareaRect = textareaRef.current?.getBoundingClientRect();
    if (isFullscreen) {
      return {
        top: textareaRect ? Math.max(56, textareaRect.top + 8) : 56,
        left: textareaRect ? textareaRect.left + 12 : 16,
        bottom: 72,
      };
    }
    return {
      top: textareaRect ? Math.max(16, textareaRect.top - 316) : 0,
      left: textareaRect ? textareaRect.left : 16,
      bottom: textareaRect ? window.innerHeight - textareaRect.top + 8 : 90,
    };
  }, [isCommandMenuOpen, isFullscreen, textareaRef]);

  useEffect(() => {
    const dropdown = fileDropdownRef.current;
    const selectedFile = selectedFileRef.current;
    if (!showFileDropdown || !dropdown || !selectedFile) {
      return;
    }

    const itemTop = selectedFile.offsetTop;
    const itemBottom = itemTop + selectedFile.offsetHeight;
    const visibleTop = dropdown.scrollTop;
    const visibleBottom = visibleTop + dropdown.clientHeight;

    if (itemTop < visibleTop) {
      dropdown.scrollTop = itemTop;
    } else if (itemBottom > visibleBottom) {
      dropdown.scrollTop = itemBottom - dropdown.clientHeight;
    }
  }, [selectedFileIndex, showFileDropdown]);

  // Voice state is hosted here (not in the mic button) so the main Send button can stop
  // recording and send the transcript in one tap, the way the mic button drops it in the box.
  const voiceAvailable = useVoiceAvailable();
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleVoiceError = useCallback((msg: string) => {
    setVoiceError(msg);
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
    voiceErrorTimer.current = setTimeout(() => setVoiceError(null), 4000);
  }, []);
  useEffect(() => () => {
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
  }, []);
  const noopTranscript = useCallback(() => {}, []);
  const { state: voiceState, toggle: voiceToggle, stop: voiceStop } = useVoiceInput(
    onVoiceTranscript ?? noopTranscript,
    handleVoiceError,
  );
  const isRecording = voiceState === 'recording';
  const isTranscribing = voiceState === 'transcribing';

  // Detect if an interactive panel that takes the person's answer is active:
  // a question from the agent, or an MCP server's request for input.
  const hasQuestionPanel = pendingPermissionRequests.some(
    (r) => r.toolName === 'AskUserQuestion' || r.toolName === MCP_ELICITATION_TOOL_NAME
  );

  // Exit fullscreen automatically on session switches, blocking question panels,
  // or when a send begins / clears the draft programmatically.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setIsFullscreen(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (hasQuestionPanel || isSubmitting) {
      setIsFullscreen(false);
    }
  }, [hasQuestionPanel, isSubmitting]);

  useEffect(() => {
    const hadContent = prevInputRef.current.trim().length > 0;
    const isNowEmpty = input.length === 0;
    if (isFullscreen && hadContent && isNowEmpty && !userClearedToEmptyRef.current) {
      setIsFullscreen(false);
    }
    prevInputRef.current = input;
    userClearedToEmptyRef.current = false;
  }, [input, isFullscreen]);

  // Keep textarea sizing cleanly handed off between fullscreen flex layout and compact auto-resize.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      wasFullscreenRef.current = isFullscreen;
      return;
    }

    if (isFullscreen) {
      textarea.style.height = '';
      onTextareaScrollSync(textarea);
      recordViewportSample('fullscreen-enter');
      requestAnimationFrame(() => recordViewportSample('fullscreen-enter-raf'));
    } else if (wasFullscreenRef.current) {
      if (textarea.value.trim()) {
        // Re-run the composer input handler so both compact height and
        // `isTextareaExpanded` reflect any edits made while in fullscreen.
        onTextareaInput({
          currentTarget: textarea,
          target: textarea,
        } as unknown as FormEvent<HTMLTextAreaElement>);
      } else {
        textarea.style.height = 'auto';
        onTextareaScrollSync(textarea);
      }
      recordViewportSample('fullscreen-exit');
      requestAnimationFrame(() => recordViewportSample('fullscreen-exit-raf'));
    }

    wasFullscreenRef.current = isFullscreen;
  }, [isFullscreen, onTextareaInput, onTextareaScrollSync, textareaRef]);

  useEffect(() => {
    if (!isFullscreen) {
      return;
    }
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
        return;
      }
      if (
        isCommandMenuOpen
        || showFileDropdown
        || document.querySelector('[role="menu"], [aria-modal="true"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', handleEscape, { capture: true });
    return () => window.removeEventListener('keydown', handleEscape, { capture: true });
  }, [isFullscreen, isCommandMenuOpen, showFileDropdown]);

  const handleEnterFullscreen = useCallback(() => {
    setIsFullscreen(true);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [textareaRef]);

  const handleExitFullscreen = useCallback(() => {
    setIsFullscreen(false);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [textareaRef]);

  const handleComposerInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      if (event.target.value.length === 0) {
        userClearedToEmptyRef.current = true;
      }
      onInputChange(event);
    },
    [onInputChange],
  );

  const handleClearComposerInput = useCallback(() => {
    userClearedToEmptyRef.current = true;
    onClearInput();
  }, [onClearInput]);

  // Hide the thinking/status bar while any permission request is pending
  const hasPendingPermissions = pendingPermissionRequests.length > 0;
  const approvalNoteStatuses = useApprovalNoteStatuses(sessionId);
  const showPermissionBanner = hasPendingPermissions || approvalNoteStatuses.length > 0;
  const hasActivityIndicator = Boolean(activity && !hasPendingPermissions);
  // The mobile usage line's bar doubles as the composer divider, so the
  // footer must drop its own border-t while the line renders (desktop never
  // sees the line and keeps the border).
  const showUsageDivider = readTokenUsageTotals(tokenBudget).contextWindow > 0;

  const hasQueuedDraft = Boolean(queuedDraft);
  const isBusy = isInputBlocked ?? (isLoading || Boolean(hasActiveBackgroundTasks));
  const hasDraftContent = Boolean(input.trim() || attachments.length > 0);
  // The button is Stop only when stopping can do something. Otherwise it stays
  // the send button: disabled while the input is empty, queueing once typed.
  // A typed message that nothing holds back (Claude's background phase) is
  // sent by this button, so it is Send rather than Stop then.
  const offersStop = isLoading && canAbortSession && !(hasDraftContent && !isBusy);
  const canQueueDraft = isBusy && hasDraftContent;
  // A reply is streaming and the provider can take a message into it: the
  // composer offers Steer beside the queueing send button (upstream #1760).
  const canSteerRunningTurn = supportsSteering && isReplyInFlight && hasDraftContent && !hasPendingPermissions;
  // A side question is worth its button whenever the fork path exists and
  // there is something to ask about — it does not need a running turn.
  const canAskSideQuestion = supportsSideQuestions && hasDraftContent && !hasPendingPermissions
    && Boolean(sideQuestionSessionId) && Boolean(onAskSideQuestion);
  const submitHint = canQueueDraft
    ? hasQueuedDraft
      ? sendByCtrlEnter
        ? t('input.hintText.appendQueuedCtrl', {
            defaultValue: t('input.hintText.appendQueued', { defaultValue: 'Enter to add to the queued message' }).replace(/^Enter/, 'Ctrl+Enter'),
          })
        : t('input.hintText.appendQueued', { defaultValue: 'Enter to add to the queued message' })
      : sendByCtrlEnter
        ? t('input.hintText.queueCtrl', {
            defaultValue: t('input.hintText.queue', { defaultValue: 'Enter to queue your next message' }).replace(/^Enter/, 'Ctrl+Enter'),
          })
        : t('input.hintText.queue', { defaultValue: 'Enter to queue your next message' })
    : null;
  const sendButtonLabel = `${t('input.send')} (${sendByCtrlEnter ? 'Ctrl+Enter' : 'Enter'})`;
  const submitAriaLabel = isSubmitting
    ? t('input.sending')
    : attachmentBlock === 'uploading'
    ? t('input.attachments.stillUploading')
    : attachmentBlock === 'failed'
    ? t('input.attachments.needsAttention')
    : canQueueDraft
    ? hasQueuedDraft
      ? t('input.queue.append', { defaultValue: 'Add to queued message' })
      : t('input.queue.sendNext', { defaultValue: 'Queue next message' })
    : offersStop
      ? t('input.stop')
      : sendButtonLabel;

  const showExpandTrigger = !isFullscreen && isTextareaExpanded;

  const handleComposerSubmit = useCallback(
    (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => {
      onSubmit(event);
      if (isFullscreen && !offersStop && !attachmentBlock && hasDraftContent) {
        setIsFullscreen(false);
      }
    },
    [attachmentBlock, hasDraftContent, isFullscreen, offersStop, onSubmit],
  );

  // The mobile send-options menu routes every "how this draft goes out"
  // choice through the same path as its on-row equivalent: queue/send go
  // through the composer submit (the hook decides queueing vs. the background
  // confirm), steer and side question mirror their desktop buttons, stop
  // aborts the session.
  const handleSendMenuSelect = useCallback(
    (choice: ComposerSendMenuChoice) => {
      switch (choice) {
        case 'queue':
        case 'send':
          handleComposerSubmit(createFakeSubmitEvent());
          break;
        case 'steer':
          onSteerFromComposer?.();
          if (isFullscreen) {
            setIsFullscreen(false);
          }
          break;
        case 'sideQuestion':
          onAskSideQuestion?.(sideQuestionSessionId, input);
          if (isFullscreen) {
            setIsFullscreen(false);
          }
          break;
        case 'stop':
          onAbortSession();
          break;
      }
    },
    [handleComposerSubmit, isFullscreen, input, onAbortSession, onAskSideQuestion, onSteerFromComposer, sideQuestionSessionId],
  );

  return (
    <div
      data-composer-fullscreen={isFullscreen ? 'true' : undefined}
      data-escape-layer={isFullscreen ? '' : undefined}
      className={
        isFullscreen
          ? 'workspace-viewport-fixed fixed inset-0 z-[60] flex flex-col bg-background transition-none'
          : 'chat-composer-shell relative flex-shrink-0 px-2 pb-2 pt-0 sm:px-4 sm:pb-4 md:px-4 md:pb-6'
      }
    >
      {!isFullscreen && !hasPendingPermissions && (
        // The outer box is inset by the shell's horizontal padding so it matches the
        // shell's content box. The input below takes its percentage width from that
        // content box, so the tabs line up with the input's edges at every pane width.
        <div className="pointer-events-none absolute inset-x-2 bottom-full z-10 translate-y-px bg-transparent sm:inset-x-4">
          <div className="chat-content-width mx-auto">
            <ActivityIndicator activity={activity} onAbort={onAbortSession} isInputFocused={isInputFocused} />
          </div>
        </div>
      )}

      {!isFullscreen && showPermissionBanner && (
        <div className="chat-content-width mx-auto mb-3">
          <PermissionRequestsBanner
            provider={provider}
            providerLabel={providerLabel}
            sessionId={sessionId}
            pendingPermissionRequests={pendingPermissionRequests}
            handlePermissionDecision={handlePermissionDecision}
            handleGrantToolPermission={handleGrantToolPermission}
            onDismissPermissionRequest={onDismissPermissionRequest}
            onInsertIntoComposer={onInsertIntoComposer}
          />
        </div>
      )}

      {!isFullscreen && (
        <ScheduledMessageList
          scheduledMessages={scheduledMessages}
          scheduledJobs={scheduledJobs}
          onRecall={onRecallScheduledMessage}
          onCancel={onCancelScheduledMessage}
          onDeleteJob={onDeleteScheduledJob}
        />
      )}

      {!isFullscreen && isEditingSentMessage && (
        <div className="chat-content-width mx-auto mb-2 flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
          <PencilIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1">
            {t('composer.editing.title')}
            {' — '}
            <span className="text-muted-foreground">{t('composer.editing.filesNotReverted')}</span>
          </span>
          <button
            type="button"
            onClick={onCancelEditMessage}
            className="shrink-0 rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('composer.editing.cancel')}
          </button>
        </div>
      )}

      {!isFullscreen && hasActiveBackgroundTasks && backgroundTasks.length > 0 && (
        <BackgroundTaskIndicator
          tasks={backgroundTasks}
          queuesInput={isBusy}
          isReplyInFlight={isReplyInFlight}
          onAbort={backgroundTasks.every((task) => task.taskId) ? onAbortBackgroundTasks : undefined}
        />
      )}

      {!isFullscreen && sessionId && (
        <ExecutionTaskStrip key={sessionId} coordinatorSessionId={sessionId} onSelectSession={onNavigateToSession} />
      )}

      {!isFullscreen && pendingSteers.map((steer) => (
        <SteeredMessageCard key={steer.messageId} steer={steer} providerLabel={providerLabel} />
      ))}

      {!isFullscreen && openAsyncQuestions.length > 0 && (
        <AsyncQuestionBar
          questions={openAsyncQuestions}
          answeringIds={answeringAsyncQuestionIds}
          onAnswer={onAnswerAsyncQuestion}
        />
      )}

      {!isFullscreen && queuedDraft && (
        <QueuedMessageCard
          content={queuedDraft.content}
          permissionMode={typeof queuedDraft.options?.permissionMode === 'string' ? queuedDraft.options.permissionMode : undefined}
          attachmentCount={
            queuedDraft.uploadedAttachments?.length ?? queuedDraft.attachments.length
          }
          onEdit={onEditQueuedDraft}
          onDelete={onDeleteQueuedDraft}
          onForceSend={onForceSendQueuedDraft}
          isWaitingForBackgroundTasks={Boolean(hasActiveBackgroundTasks) && !isReplyInFlight}
        />
      )}

      {/* The question panel replaces the input, but how to answer often depends on
          how much context is left, so the token usage stays reachable below it. */}
      {hasQuestionPanel && (
        <div className="chat-content-width mx-auto flex justify-end">
          <TokenUsageSummary usage={tokenBudget} onClick={onShowTokenUsage} />
        </div>
      )}

      {!hasQuestionPanel && <div
        className={
          isFullscreen
            ? 'relative mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col'
            : 'chat-content-width relative mx-auto'
        }
      >
        {isFullscreen && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-2 sm:px-4">
            {isEditingSentMessage ? (
              <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-foreground">
                <PencilIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="truncate font-medium">{t('composer.editing.title')}</span>
                <button
                  type="button"
                  onClick={onCancelEditMessage}
                  className="shrink-0 rounded-md px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {t('composer.editing.cancel')}
                </button>
              </div>
            ) : (
              <span className="text-xs font-medium text-muted-foreground">
                {t('input.fullscreenTitle', { defaultValue: 'Fullscreen editor' })}
              </span>
            )}

            <PromptInputButton
              tooltip={{ content: t('input.collapseEditor', { defaultValue: 'Exit fullscreen' }), shortcut: 'Esc', side: 'bottom' }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleExitFullscreen}
              aria-label={t('input.collapseEditor', { defaultValue: 'Exit fullscreen' })}
              className="h-8 w-8 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Minimize2Icon />
            </PromptInputButton>
          </div>
        )}

        {showFileDropdown && filteredFiles.length > 0 && (
          <div
            ref={fileDropdownRef}
            className={
              isFullscreen
                ? 'absolute bottom-16 left-3 right-3 z-50 max-h-48 overflow-y-auto rounded-xl border border-border/50 bg-card/95 shadow-lg backdrop-blur-md'
                : 'absolute bottom-full left-0 right-0 z-50 mb-2 max-h-48 overflow-y-auto rounded-xl border border-border/50 bg-card/95 shadow-lg backdrop-blur-md'
            }
          >
            {filteredFiles.map((file, index) => (
              <div
                key={file.path}
                ref={index === selectedFileIndex ? selectedFileRef : undefined}
                className={`cursor-pointer touch-manipulation border-b border-border/30 px-4 py-3 last:border-b-0 ${
                  index === selectedFileIndex
                    ? 'bg-primary/8 text-primary'
                    : 'text-foreground hover:bg-accent/50'
                }`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectFile(file);
                }}
              >
                <div className="text-sm font-medium">{file.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{file.path}</div>
              </div>
            ))}
          </div>
        )}

        <CommandMenu
          commands={filteredCommands}
          selectedIndex={selectedCommandIndex}
          onSelect={onCommandSelect}
          onClose={onCloseCommandMenu}
          position={commandMenuPosition}
          isOpen={isCommandMenuOpen}
          frequentCommands={frequentCommands}
        />

        <PromptInput
          onSubmit={handleComposerSubmit as (event: FormEvent<HTMLFormElement>) => void}
          status={offersStop ? 'streaming' : 'ready'}
          fullscreen={isFullscreen}
          className={[
            !isFullscreen && isTextareaExpanded ? 'chat-input-expanded' : '',
            !isFullscreen && hasActivityIndicator ? 'rounded-t-none' : '',
          ].filter(Boolean).join(' ')}
          {...getRootProps()}
        >
          {isDragActive && (
            <div className="absolute inset-0 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/50 bg-primary/15">
              <div className="rounded-xl border border-border/30 bg-card p-4 shadow-lg">
                <svg className="mx-auto mb-2 h-8 w-8 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                  />
                </svg>
                <p className="text-sm font-medium">Drop files here</p>
              </div>
            </div>
          )}

          {attachments.length > 0 && (
            <PromptInputHeader className={isFullscreen ? 'max-h-28 shrink-0 overflow-y-auto' : undefined}>
              <div className="rounded-xl bg-muted/40 p-2">
                <div className="flex flex-wrap gap-2">
                  {attachments.map((item) => (
                    <ComposerAttachment key={item.id} item={item} queue={attachmentQueue} />
                  ))}
                </div>
              </div>
            </PromptInputHeader>
          )}

          <input {...getInputProps()} />

          <PromptInputBody className={isFullscreen ? 'flex min-h-0 flex-1 flex-col' : undefined}>
            {showExpandTrigger && (
              <div className="absolute right-2 top-2 z-10">
                <PromptInputButton
                  tooltip={{ content: t('input.expandEditor', { defaultValue: 'Fullscreen editor' }) }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={handleEnterFullscreen}
                  aria-label={t('input.expandEditor', { defaultValue: 'Fullscreen editor' })}
                  className="h-7 w-7 rounded-lg bg-card/90 text-muted-foreground shadow-sm ring-1 ring-border/40 backdrop-blur-sm hover:bg-accent hover:text-foreground [&_svg]:size-3.5"
                >
                  <Maximize2Icon />
                </PromptInputButton>
              </div>
            )}

            <div
              ref={inputHighlightRef}
              aria-hidden="true"
              className={
                isFullscreen
                  ? 'pointer-events-none absolute inset-0 overflow-hidden'
                  : 'pointer-events-none absolute inset-0 overflow-hidden rounded-xl'
              }
            >
              <div
                className={[
                  'chat-input-placeholder block w-full whitespace-pre-wrap break-words text-sm leading-6 text-transparent',
                  isFullscreen ? 'px-4 py-3' : showExpandTrigger ? 'py-2 pl-4 pr-10' : 'px-4 py-2',
                ].join(' ')}
              >
                {renderInputWithMentions(input)}
              </div>
            </div>

            <PromptInputTextarea
              ref={textareaRef}
              fullscreen={isFullscreen}
              reserveTopRightAction={showExpandTrigger}
              data-fullscreen-editor={isFullscreen ? 'true' : undefined}
              dir="auto"
              value={input}
              onChange={handleComposerInputChange}
              onClick={onTextareaClick}
              onKeyDown={onTextareaKeyDown}
              onPaste={onTextareaPaste}
              onScroll={(event) => onTextareaScrollSync(event.target as HTMLTextAreaElement)}
              onFocus={() => onInputFocusChange?.(true)}
              onBlur={() => onInputFocusChange?.(false)}
              onInput={onTextareaInput}
              placeholder={placeholder}
            />
        </PromptInputBody>

        {/* Mobile usage status line: numbers + a full-width bar that doubles
            as the divider between the textarea and the footer tools, so the
            reading no longer lives only behind the ＋ panel; desktop keeps
            its chip in the tools row. Passive on purpose: a tap target
            spanning the bar was constantly mis-hit on phones, so opening the
            breakdown moved to the footer's usage button. */}
        <div className="sm:hidden">
          <ComposerUsageStatusLine tokenBudget={tokenBudget} />
        </div>

        <PromptInputFooter
          className={
            cn(
              isFullscreen ? 'composer-fullscreen-footer shrink-0 border-t border-border/50 bg-background' : undefined,
              showUsageDivider && 'border-t-0 sm:border-t',
            )
          }
        >
          <PromptInputTools className="min-w-0">
            {/* Mobile-only ＋ panel: the low-frequency tools (attachments,
                commands, clear-context) collect behind it so the main row
                stays lean. The usage button stays out on purpose — the user
                reads it constantly — and so does clear input (2026-11-23).
                Send-related actions live in the send-options menu beside the
                submit. */}
            <div className="sm:hidden">
              <ComposerOverflowMenu
                onOpenAttachmentPicker={openAttachmentPicker}
                slashCommandsCount={slashCommandsCount}
                onToggleCommandMenu={onToggleCommandMenu}
                onClearContext={onClearContext}
                isTurnRunning={isLoading}
              />
            </div>

            {/* Desktop-only tools hide via a wrapper div, not the button's own
                class: the Tooltip wraps each button in a `relative inline-block`
                shell that stays in the flex row (zero-width, but it still takes
                two gaps) when only the button inside is hidden. */}
            <div className="hidden sm:inline-flex">
              <PromptInputButton
                tooltip={{ content: t('input.attachFiles') }}
                onClick={openAttachmentPicker}
                aria-label={t('input.attachFiles')}
              >
                <PaperclipIcon />
              </PromptInputButton>
            </div>

            {onVoiceTranscript && voiceAvailable && (
              <VoiceInputButton state={voiceState} onToggle={voiceToggle} errorMsg={voiceError} />
            )}

            {/* Usage entry, like the paperclip: phones get an always-present
                icon button (no hover to preview anything, and the panel holds
                session totals even before the status line has a window to
                measure); desktop keeps the numeric chip. Not folded into the
                ＋ panel — it is read constantly. */}
            <div className="sm:hidden">
              <PromptInputButton
                tooltip={{ content: t('chat:misc.showTokenUsage') }}
                onClick={onShowTokenUsage}
                aria-label={t('chat:misc.showTokenUsage')}
                // Lucide's Activity fills 20×19.6 of its 24×24 viewBox; scale down
                // to 14px with absoluteStrokeWidth so its optical height and 4/3px
                // physical stroke match the neighboring Plus and X icons.
                className="[&_svg]:size-[14px]"
              >
                <ActivityIcon size={14} strokeWidth={4 / 3} absoluteStrokeWidth />
              </PromptInputButton>
            </div>

            <div className="hidden sm:block">
              <TokenUsageSummary usage={tokenBudget} onClick={onShowTokenUsage} />
            </div>

            {onClearContext && (
              <div className="hidden sm:inline-flex">
                <PromptInputButton
                  tooltip={{ content: t('misc.clearContext') }}
                  onClick={onClearContext}
                  // A running turn is still writing to the context being cleared.
                  disabled={isLoading}
                  aria-label={t('misc.clearContext')}
                >
                  <EraserIcon />
                </PromptInputButton>
              </div>
            )}

            <div className="hidden sm:inline-flex">
              <PromptInputButton
                tooltip={{ content: t('input.showAllCommands') }}
                onClick={onToggleCommandMenu}
                className="relative"
              >
                <SquareSlashIcon />
                {slashCommandsCount > 0 && (
                  <span
                    className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground"
                  >
                    {slashCommandsCount}
                  </span>
                )}
              </PromptInputButton>
            </div>

            {hasInput && (
              <PromptInputButton
                tooltip={{ content: t('input.clearInput', { defaultValue: 'Clear input' }) }}
                aria-label={t('input.clearInput', { defaultValue: 'Clear input' })}
                onClick={handleClearComposerInput}
                // Lucide's X has a 12×12 glyph inside its 24×24 viewBox; scale to
                // 17px while keeping the same 4/3px physical stroke as standard 16px icons.
                className="[&_svg]:size-[17px]"
              >
                <XIcon size={17} strokeWidth={4 / 3} absoluteStrokeWidth />
              </PromptInputButton>
            )}

          </PromptInputTools>

          {/* min-w-0, not shrink-0: the model chip is the element that absorbs
              a tight row (its label truncates), so trailing tool buttons never
              overlap it on narrow screens. Permission and the send group keep
              their own shrink-0. */}
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            {submitHint && (
              <div className="hidden text-xs text-muted-foreground/50 transition-opacity duration-200 lg:block">
                {submitHint}
              </div>
            )}

            {/* Scheduled send keeps its desktop trigger; phones reach the same
                form through the send-options menu beside the submit button. */}
            {SHOW_SCHEDULE_TRIGGER && (
              <div className="hidden sm:flex">
                <ScheduleMessagePopover
                  disabled={!input.trim()}
                  onSchedule={onScheduleMessage}
                  onScheduleTask={onScheduleTask}
                  supportsNativeScheduling={supportsNativeScheduling}
                  recurringEnabled={scheduledJobsEnabled}
                />
              </div>
            )}

            <ComposerModelMenu
              scopeKey={`${provider}:${sessionId?.trim() || 'new'}`}
              effort={effort}
              effortOptions={availableEffortOptions}
              onSelectEffort={onSelectEffort}
              model={model}
              modelOptions={availableModelOptions}
              onSelectModel={onSelectModel}
              modelsLoading={modelsLoading}
              modelsError={modelsError}
              modelSaveFailed={modelSaveFailed}
              onReloadModels={onReloadModels}
            />

            <ComposerPermissionMenu
              permissionMode={permissionMode as PermissionMode}
              permissionModes={availablePermissionModes as PermissionMode[]}
              onSelectPermissionMode={onSelectPermissionMode}
              providerLabel={providerLabel}
            />

            {canSteerRunningTurn && onSteerFromComposer && (
              // Desktop-only: on phones the steer action lives in the
              // send-options menu beside the submit button.
              <PromptInputButton
                tooltip={{ content: t('input.steer.button', { provider: providerLabel, defaultValue: 'Send into the running {{provider}} turn' }) }}
                onClick={(e: MouseEvent<HTMLButtonElement>) => {
                  e.preventDefault();
                  onSteerFromComposer();
                  if (isFullscreen) {
                    setIsFullscreen(false);
                  }
                }}
                disabled={isSubmitting || Boolean(attachmentBlock)}
                aria-label={t('input.steer.button', { provider: providerLabel, defaultValue: 'Send into the running {{provider}} turn' })}
                title={t('input.steer.button', { provider: providerLabel, defaultValue: 'Send into the running {{provider}} turn' })}
                className="hidden h-10 w-10 sm:inline-flex sm:h-10 sm:w-10"
              >
                <MessageSquarePlusIcon className="h-4 w-4" />
              </PromptInputButton>
            )}

            {canAskSideQuestion && (
              // Desktop-only: on phones the side question lives in the
              // send-options menu beside the submit button.
              <PromptInputButton
                tooltip={{ content: t('sideQuestion.label', { defaultValue: 'Side question · not part of the session' }) }}
                onClick={(e: MouseEvent<HTMLButtonElement>) => {
                  e.preventDefault();
                  onAskSideQuestion?.(sideQuestionSessionId, input);
                  if (isFullscreen) {
                    setIsFullscreen(false);
                  }
                }}
                disabled={isSubmitting || Boolean(attachmentBlock)}
                aria-label={t('sideQuestion.label', { defaultValue: 'Side question · not part of the session' })}
                title={t('sideQuestion.label', { defaultValue: 'Side question · not part of the session' })}
                className="hidden h-10 w-10 sm:inline-flex sm:h-10 sm:w-10"
              >
                <MessagesSquareIcon className="h-4 w-4" />
              </PromptInputButton>
            )}

            {/* Mobile split send control: the main zone sends/stops, the strip
                opens the send-options menu (queue, steer, side question,
                scheduled send, stop) so those never sit on the row itself.
                Desktop keeps the plain send button and its standalone rows. */}
            <div className="flex shrink-0 items-center">
              <PromptInputSubmit
                onClick={
                  canQueueDraft
                    ? (e: MouseEvent<HTMLButtonElement>) => {
                        e.preventDefault();
                        handleComposerSubmit(e);
                      }
                    : offersStop
                      ? onAbortSession
                      : isRecording
                        ? (e: MouseEvent<HTMLButtonElement>) => {
                            e.preventDefault();
                            voiceStop({ send: true });
                            if (isFullscreen) {
                              setIsFullscreen(false);
                            }
                          }
                        : undefined
                }
                // Attachments win over Stop: a button the user reached for to send
                // must not turn into one that interrupts the turn. Stop stays in
                // the activity bar.
                disabled={
                  isSubmitting || attachmentBlock
                    ? true
                    : offersStop
                      ? false
                      : isRecording
                        ? false
                        : isTranscribing
                          ? true
                          : !input.trim() && attachments.length === 0
                }
                aria-label={submitAriaLabel}
                title={submitAriaLabel}
                className="h-10 w-10 rounded-r-none sm:h-10 sm:w-10 sm:rounded-lg"
              >
                {isSubmitting || isTranscribing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : canQueueDraft ? (
                  <ArrowUpIcon className="h-4 w-4" />
                ) : undefined}
              </PromptInputSubmit>

              <ComposerSendMenu
                variant="attached"
                className="sm:hidden"
                state={isReplyInFlight ? 'responding' : hasActiveBackgroundTasks ? 'background' : 'idle'}
                hasInput={hasDraftContent}
                hasText={Boolean(input.trim())}
                canAbortSession={canAbortSession}
                supportsSteering={supportsSteering && !hasPendingPermissions && Boolean(onSteerFromComposer)}
                supportsSideQuestions={supportsSideQuestions && !hasPendingPermissions && Boolean(sideQuestionSessionId) && Boolean(onAskSideQuestion)}
                sendByCtrlEnter={sendByCtrlEnter}
                canSchedule={Boolean(input.trim())}
                onScheduleMessage={onScheduleMessage}
                onScheduleTask={onScheduleTask}
                supportsNativeScheduling={supportsNativeScheduling}
                recurringEnabled={scheduledJobsEnabled}
                onSelect={handleSendMenuSelect}
              />
            </div>
          </div>
        </PromptInputFooter>
      </PromptInput>
      </div>}
      <BackgroundSendDialog
        prompt={backgroundSendPrompt}
        onResolve={onResolveBackgroundSendPrompt}
      />
    </div>
  );
}

export default memo(ChatComposer);
