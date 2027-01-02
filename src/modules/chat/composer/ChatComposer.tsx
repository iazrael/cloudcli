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
  TouchEvent } from 'react';
import { ActivityIcon, XIcon, Loader2, ArrowUpIcon, PencilIcon, Maximize2Icon, Minimize2Icon } from 'lucide-react';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { useAsrModel } from '@/shared/hooks/useAsrModel';
import { readVoiceReceipt } from '@/shared/voiceReceipts';
import type { QueuedDraft } from '@/modules/chat/hooks/useChatComposerState';
import { createFakeSubmitEvent } from '@/modules/chat/hooks/useChatComposerState';
import { readTokenUsageTotals } from '@/modules/chat/composer/tokenUsage';
import type { LLMProvider, SessionActivity, ScheduledMessage,AsyncQuestion,BackgroundSendChoice,BackgroundSendPrompt,PendingPermissionRequest,PendingSteer,PermissionMode,ComposerAttachmentBlock,ComposerAttachmentItem,ComposerAttachmentQueue,ProviderModelOption,ActiveBackgroundTask, VoiceButtonMode, VoiceTurnTarget } from '@/shared/types';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import { cn, getIsPWA, resizeComposerTextarea } from '@/shared/utils';
import { recordViewportSample } from '@/shared/diagnostics/viewportDiagnostics';
import { PromptInput, PromptInputHeader, PromptInputBody, PromptInputTextarea, PromptInputFooter, PromptInputTools, PromptInputButton, PromptInputSubmit } from '@/modules/chat/composer/PromptInputFork';
import CommandMenu from '@/modules/chat/composer/CommandMenu';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import ComposerOverflowMenu from '@/modules/chat/composer/ComposerOverflowMenu';
import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import VoiceInputSurface from '@/modules/chat/composer/VoiceInputSurface';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import { useApprovalNoteStatuses } from '@/modules/chat/utils/approvalNoteStatusStore';
import ComposerUsageStatusLine from '@/modules/chat/composer/ComposerUsageStatusLine';
import QueuedMessageCard from '@/modules/chat/composer/QueuedMessageCard';
import SteeredMessageCard from '@/modules/chat/composer/SteeredMessageCard';
import { AsyncQuestionBar } from '@/modules/chat/composer/AsyncQuestionBar';
import type { OpenAsyncQuestion } from '@/modules/chat/utils/asyncQuestions';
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
  workspacePath?: string | null;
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
  /** Compacts the session's context via `/compact`; absent when the provider does not support compaction. */
  onCompactContext?: () => void;
  /** Clears the session's context; absent when the session cannot be cleared. */
  onClearContext?: () => void;
  /** False when the open session has no active context segment to clear (empty session or trailing contextCleared divider). */
  canClearContext?: boolean;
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
  voiceScope?: string | null;
  voiceAccount?: string | null;
  prepareVoiceTarget?: (signal: AbortSignal, bindTarget: (target: VoiceTurnTarget) => void) => Promise<VoiceTurnTarget>;
  onVoiceAccepted?: (sessionId: string, attachmentIds?: string[]) => void;
  /** Replaces the composer draft while voice dictation runs and restores it when the turn settles;
   * `scope` is the session the turn started in, so a turn that outlives its session writes to that session's stored draft only.
   * Passing `{ persist: false }` updates only the visible input without overwriting persisted drafts. */
  onVoiceDraftReplace?: (text: string, scope: string | null, options?: { persist?: boolean }) => void;
  /** Reports whether an active voice turn currently owns the composer, so outer send triggers stay gated. */
  onVoiceBusyChange?: (busy: boolean) => void;
  /** Notifies the composer state when a voice turn settles without acceptance and no pending receipt remains. */
  onVoiceSettleWithoutAccept?: (scope: string | null) => void;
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

// A stable empty default, so a composer with no steered messages (every
// caller but the chat tab) does not get a new array each render.
const NO_PENDING_STEERS: PendingSteer[] = [];
// Same, for the composer's pending-question bar.
const NO_OPEN_ASYNC_QUESTIONS: OpenAsyncQuestion[] = [];

function isIosStandalonePwa(): boolean {
  if (typeof navigator === 'undefined' || !getIsPWA()) return false;
  if (/iPad|iPhone|iPod/i.test(navigator.userAgent || '')) return true;
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

function ChatComposer({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  sessionId = null,
  workspacePath = null,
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
  onCompactContext,
  onClearContext,
  canClearContext = true,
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
  scheduledJobsEnabled,
  onScheduleMessage,
  onScheduleTask,
  onRecallScheduledMessage,
  onCancelScheduledMessage,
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
  voiceScope = null,
  voiceAccount = null,
  prepareVoiceTarget,
  onVoiceAccepted,
  onVoiceDraftReplace,
  onVoiceBusyChange,
  onVoiceSettleWithoutAccept,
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
  const { t, i18n } = useTranslation('chat');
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

  const voiceOriginSupported = Boolean(globalThis.isSecureContext);
  const modelStatus = useAsrModel(Boolean(voiceAccount && voiceOriginSupported));
  // Tracks project-draft -> newly created session migration for the active voice turn so
  // live subtitles continue updating and settlement writes to the new session rather than `project:*`.
  const voiceMigratedScopeRef = useRef<{ from: string; to: string } | null>(null);
  const voiceScopeRef = useRef(voiceScope);
  voiceScopeRef.current = voiceScope;
  // The pre-voice draft (and its session), remembered so the transcript can be appended
  // after it and removed again when the turn settles. `accepted` is stamped by the receipt
  // callback and consumed by the settle below; keeping it on the origin means a recovery
  // receipt after a page reload (which has no origin) can never clear a later draft.
  const voiceDraftOriginRef = useRef<{scope: string | null; text: string; accepted?: boolean} | null>(null);
  const wrappedPrepareVoiceTarget = useMemo(() => {
    if (!prepareVoiceTarget) return undefined;
    return async (signal: AbortSignal, bindTarget: (target: VoiceTurnTarget) => void) => {
      const startScope = voiceScopeRef.current;
      const recordMigration = (sessionId: string) => {
        if (startScope && startScope !== sessionId && startScope.startsWith('project:')) {
          voiceMigratedScopeRef.current = { from: startScope, to: sessionId };
          if (voiceDraftOriginRef.current?.scope === startScope) {
            voiceDraftOriginRef.current.scope = sessionId;
          }
        }
      };
      const boundTarget = await prepareVoiceTarget(signal, (target) => {
        recordMigration(target.sessionId);
        bindTarget(target);
      });
      recordMigration(boundTarget.sessionId);
      return boundTarget;
    };
  }, [prepareVoiceTarget]);
  const wrappedOnVoiceAccepted = useCallback((sessionId: string, attachmentIds?: string[]) => {
    // Only this turn's own session may stamp the origin: a receipt recovered for a
    // different session (switched while parked) must never clear another scope's draft.
    const origin = voiceDraftOriginRef.current;
    if (origin && origin.scope === sessionId) origin.accepted = true;
    onVoiceAccepted?.(sessionId, attachmentIds);
  }, [onVoiceAccepted]);
  // Read at the hook's release freeze so the finish frame carries the pre-voice draft.
  const getVoiceDraftText = useCallback(() => voiceDraftOriginRef.current?.text ?? '', []);
  const voice = useVoiceInput(voiceScope, wrappedPrepareVoiceTarget, wrappedOnVoiceAccepted, voiceAccount, getVoiceDraftText);
  const voiceActive = voice.state !== 'idle';
  const voiceBusy = voiceActive && voice.state !== 'uncertain';
  // Whether the held gesture currently sits in the slide-cancel zone; drives the
  // voice surface's WeChat-style release-to-cancel view.
  const [voiceCancelZone, setVoiceCancelZone] = useState(false);
  // Whether the user is actively holding the voice button down (hold-release vs tap mode);
  // drives the hold state on VoiceInputSurface.
  const [voiceGestureHold, setVoiceGestureHold] = useState(false);
  // Short-lived directional exit ghost ('send' lifts upward into the transcript; 'cancel' collapses down-left into discard) when a non-empty dictation turn settles.
  const [voiceExitGhost, setVoiceExitGhost] = useState<{ text: string; direction: 'send' | 'cancel' } | null>(null);
  const voiceTurnSnapshotRef = useRef<{ dictated: string; hadOriginText: boolean; cancelled: boolean } | null>(null);
  const handleVoiceCancelProgress = useCallback((progress: number) => {
    voice.waveformRef?.current?.style.setProperty('--cancel-progress', progress.toFixed(3));
  }, [voice.waveformRef]);
  const handleVoiceCancel = useCallback(() => {
    if (voiceTurnSnapshotRef.current) {
      voiceTurnSnapshotRef.current.cancelled = true;
    }
    voice.cancel();
  }, [voice.cancel]);
  useEffect(() => {
    onVoiceBusyChange?.(voiceBusy);
    if (!voiceBusy) {
      setVoiceCancelZone(false);
      setVoiceGestureHold(false);
      voice.waveformRef?.current?.style.setProperty('--cancel-progress', '0');
    }
    return () => {
      onVoiceBusyChange?.(false);
    };
  }, [onVoiceBusyChange, voice.waveformRef, voiceBusy]);
  useLayoutEffect(() => {
    // Avoid restoring the keyboard on stop/cancel; the existing draft remains untouched.
    if (voiceBusy && document.activeElement === textareaRef.current) textareaRef.current?.blur();
  }, [voiceBusy, textareaRef]);
  const punctTransitioning = modelStatus?.punctuation?.status === 'downloading' || modelStatus?.punctuation?.status === 'warming';
  const showVoiceAction = voiceOriginSupported && (voiceActive || Boolean(voiceAccount && modelStatus?.status === 'ready'));
  const voiceActionDisabled = !voiceActive && Boolean(!prepareVoiceTarget || attachmentBlock || isLoading || isInputBlocked ||
    pendingPermissionRequests.length || openAsyncQuestions?.length || isEditingSentMessage || isSubmitting || punctTransitioning ||
    modelStatus?.error === 'status-unavailable');
  const interruptVoice = voice.interrupt ?? voice.cancel;
  useEffect(() => {
    if ((voice.state === 'connecting' || voice.state === 'recording') && (pendingPermissionRequests.length ||
      openAsyncQuestions.length || isLoading || isInputBlocked || isEditingSentMessage || modelStatus?.status !== 'ready')) {
      interruptVoice();
    }
  }, [voice.state, interruptVoice, pendingPermissionRequests.length, openAsyncQuestions.length,
      isLoading, isInputBlocked, isEditingSentMessage, modelStatus?.status]);

  // The draft value the voice choreography last produced, so foreign draft writes (quote
  // recall, edits during the uncertain window) can be detected and re-based onto.
  const voiceDraftSyncedRef = useRef<string | null>(null);
  // True once the transcript has been parked out of the draft (uncertain window); the
  // settle then must not blindly rewrite the draft the person may have edited meanwhile.
  const voiceDraftParkedRef = useRef(false);
  // Voice-driven draft writes that land on an empty draft must not trigger the
  // fullscreen auto-exit (dictation never used to dismiss the fullscreen editor).
  const replaceVoiceDraft = useCallback((text: string, scope: string | null, persist = true) => {
    if (text === '') userClearedToEmptyRef.current = true;
    onVoiceDraftReplace?.(text, scope, { persist });
  }, [onVoiceDraftReplace]);
  useLayoutEffect(() => {
    const active = voice.state === 'connecting' || voice.state === 'recording' || voice.state === 'finalizing';
    if (!active) {
      const origin = voiceDraftOriginRef.current;
      if (origin && voiceMigratedScopeRef.current?.from === origin.scope) {
        origin.scope = voiceMigratedScopeRef.current.to;
      }
      if (voice.state === 'uncertain') {
        // The submission outcome is unknown: park the draft without the transcript until the receipt settles.
        if (origin && !voiceDraftParkedRef.current) {
          voiceDraftParkedRef.current = true;
          voiceDraftSyncedRef.current = origin.text;
          replaceVoiceDraft(origin.text, origin.scope, true);
        }
        return;
      }
      if (voice.state !== 'idle' || origin === null) return;
      const snapshot = voiceTurnSnapshotRef.current;
      voiceTurnSnapshotRef.current = null;
      voiceDraftOriginRef.current = null;
      voiceMigratedScopeRef.current = null;
      const sameScope = origin.scope === voiceScope;
      // What the finish frame actually carried (`null` when nothing was submitted, e.g. an
      // older host without the capability, an empty draft, or a frozen-but-unsent turn).
      // Only read while this turn's origin is stamped accepted, so a stale snapshot from
      // an earlier turn can never reach here.
      const submittedDraft = voice.submittedDraftRef.current;
      if (voice.error && voice.text) {
        // Recoverable failure: the dictated text goes back into the draft. While parked it
        // was already removed, so append it to whatever the draft holds now.
        const base = voiceDraftParkedRef.current ? (sameScope ? input : origin.text) : origin.text;
        replaceVoiceDraft(`${base}${base && voice.text ? '\n' : ''}${voice.text}`, origin.scope, true);
      } else if (origin.accepted && submittedDraft !== null) {
        // The host merged the frozen draft and the transcript into one message and the
        // receipt confirmed it, so the draft left with the turn. Clear the box only when
        // it still holds exactly what went out: edits parked during the uncertain wait and
        // foreign writes re-based after the freeze are newer than the submission and stay.
        // A foreign write batched into this same render never ran the re-base above, so
        // an out-of-sync `input` also counts as newer content and is kept whole.
        const pendingForeignWrite = !voiceDraftParkedRef.current && input !== voiceDraftSyncedRef.current;
        const unchanged = pendingForeignWrite
          ? false
          : voiceDraftParkedRef.current
            ? input === submittedDraft
            : origin.text === submittedDraft;
        if (unchanged) {
          replaceVoiceDraft('', origin.scope, true);
        } else if (!voiceDraftParkedRef.current && !pendingForeignWrite) {
          // Only the frozen copy was submitted; the newer re-based draft just loses the
          // transcript it was mapped with.
          replaceVoiceDraft(origin.text, origin.scope, true);
        }
      } else if (!voiceDraftParkedRef.current) {
        // Accepted, cancelled or empty: strip the transcript again. A parked draft is already
        // clean, and edits made during the uncertain window must survive untouched.
        replaceVoiceDraft(origin.text, origin.scope, true);
        if (sameScope && !voice.error && snapshot?.dictated && !snapshot.hadOriginText) {
          setVoiceExitGhost({
            text: snapshot.dictated,
            direction: snapshot.cancelled ? 'cancel' : 'send',
          });
        }
      }
      if (origin.scope && !readVoiceReceipt(voiceAccount, origin.scope)) {
        onVoiceSettleWithoutAccept?.(origin.scope);
      }
      voiceDraftParkedRef.current = false;
      return;
    }
    if (voiceDraftOriginRef.current === null) {
      voiceDraftOriginRef.current = {scope: voiceScope, text: input};
      voiceDraftSyncedRef.current = input;
      voiceTurnSnapshotRef.current = {
        dictated: voice.text,
        hadOriginText: input.length > 0,
        cancelled: false,
      };
      // Fall through: map immediately when subtitles already exist (tests, fast partials).
    }
    const origin = voiceDraftOriginRef.current;
    if (voice.text) {
      voiceTurnSnapshotRef.current = {
        dictated: voice.text,
        hadOriginText: origin.text.length > 0,
        cancelled: voiceTurnSnapshotRef.current?.cancelled ?? false,
      };
    }
    if (voiceMigratedScopeRef.current?.from === origin.scope) {
      origin.scope = voiceMigratedScopeRef.current.to;
    }
    // Session switched mid-turn: stop mapping (the hook cancels the turn; the settle routes
    // the stored draft back to the old session only).
    if (origin.scope !== voiceScope) return;
    if (input !== voiceDraftSyncedRef.current) {
      // A foreign write landed in the draft (quote recall): re-base onto it instead of
      // clobbering it, with the live transcript stripped back out — the box it was
      // appended to holds a transient subtitle, not yet-final text, and freezing it
      // would send the partial recognition twice (once as draft, once as transcript).
      let rebased = input;
      if (voice.text) {
        const mapped = `\n${voice.text}`;
        const at = rebased.indexOf(mapped);
        if (at >= 0) rebased = rebased.slice(0, at) + rebased.slice(at + mapped.length);
        else if (rebased.startsWith(voice.text)) rebased = rebased.slice(voice.text.length);
      }
      origin.text = rebased;
      voiceDraftSyncedRef.current = input;
    }
    const next = `${origin.text}${origin.text && voice.text ? '\n' : ''}${voice.text}`;
    if (input !== next) {
      voiceDraftSyncedRef.current = next;
      // Keep live subtitles transient so reloading during recording/finalizing restores the original draft.
      replaceVoiceDraft(next, origin.scope, false);
    }
  }, [voice.state, voice.text, voice.error, input, voiceScope, voiceAccount, replaceVoiceDraft, onVoiceSettleWithoutAccept]);

  const dismissVoice = voice.dismiss;
  const isSoftEmptyVoiceError = voice.state === 'idle' && (voice.error === 'empty' || voice.error === 'empty_audio');
  useEffect(() => {
    if (!isSoftEmptyVoiceError) return;
    const timer = window.setTimeout(() => {
      dismissVoice();
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [isSoftEmptyVoiceError, dismissVoice]);

  useEffect(() => {
    if (!voiceExitGhost) return;
    if (voiceBusy || (input.length > 0 && input !== voiceExitGhost.text)) {
      setVoiceExitGhost(null);
      return;
    }
    if (input.length > 0) return;
    const timer = window.setTimeout(() => {
      setVoiceExitGhost(null);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [input, voiceBusy, voiceExitGhost]);

  const isIosPwa = isIosStandalonePwa();
  const voiceErrorText = useMemo(() => {
    if (!voice.error || isSoftEmptyVoiceError) return null;
    if (voice.error === 'capture_stalled') {
      return t('voice.captureStalled', { code: voice.error });
    }
    if (voice.error === 'denied' && isIosPwa) {
      return t('voice.errors.denied_ios_pwa');
    }
    const normalized = voice.error.replace(/-/g, '_');
    if (/^[a-z0-9_]{1,64}$/i.test(normalized)) {
      const key = `voice.errors.${normalized}`;
      if (i18n?.exists?.(`chat:${key}`)) {
        return t(key);
      }
    }
    const safeCode = /^[a-z0-9_-]{1,64}$/i.test(voice.error) ? voice.error : 'failed';
    return t('voice.error', { code: safeCode });
  }, [i18n, isIosPwa, t, voice.error]);

  const voicePlaceholder = voice.state === 'connecting'
    ? ''
    : voice.state === 'finalizing'
      ? (voice.text ? '' : t('voice.transcribing'))
      : (voice.text ? '' : t('voice.waitingForSpeech'));
  // Auto-follow the newest dictated line unless the user actively scrolled up to inspect earlier sentences.
  const voiceFollowTailRef = useRef(true);
  const voiceLineHeightRef = useRef<number | null>(null);
  const wasVoiceBusyRef = useRef(false);
  useLayoutEffect(() => {
    if (voiceBusy) voiceFollowTailRef.current = true;
  }, [voiceBusy]);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      wasVoiceBusyRef.current = voiceBusy;
      return;
    }
    if (voiceBusy) {
      wasVoiceBusyRef.current = true;
      if (!isFullscreen) {
        const { lineHeight } = resizeComposerTextarea(el, voiceLineHeightRef.current);
        voiceLineHeightRef.current = lineHeight;
      }
      if (voiceFollowTailRef.current) {
        el.scrollTop = el.scrollHeight;
      }
      onTextareaScrollSync(el);
      return;
    }
    if (wasVoiceBusyRef.current) {
      wasVoiceBusyRef.current = false;
      if (!isFullscreen) {
        if (el.value.trim()) {
          const { lineHeight } = resizeComposerTextarea(el, voiceLineHeightRef.current);
          voiceLineHeightRef.current = lineHeight;
        } else {
          el.style.height = 'auto';
          el.scrollTop = 0;
        }
      }
      onTextareaScrollSync(el);
    }
  }, [voiceBusy, input, isFullscreen, onTextareaScrollSync, textareaRef]);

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
      if (voiceBusy) return;
      if (event.target.value.length === 0) {
        userClearedToEmptyRef.current = true;
      }
      onInputChange(event);
    },
    [onInputChange, voiceBusy],
  );

  const handleClearComposerInput = useCallback(() => {
    if (voiceBusy) return;
    userClearedToEmptyRef.current = true;
    onClearInput();
  }, [onClearInput, voiceBusy]);

  // Hide the thinking/status bar while any permission request is pending
  const hasPendingPermissions = pendingPermissionRequests.length > 0;
  const approvalNoteStatuses = useApprovalNoteStatuses(sessionId);
  const showPermissionBanner = hasPendingPermissions || approvalNoteStatuses.length > 0;
  const hasActivityIndicator = Boolean(activity && !hasPendingPermissions);
  // The usage line's bar doubles as the composer divider on every breakpoint,
  // so the footer must drop its own border-t while the line renders.
  const showUsageDivider = readTokenUsageTotals(tokenBudget).contextWindow > 0;
  // The one usage-detail entry, shared by the tools row and the question-panel
  // fallback (the panel replaces the input, but how to answer often depends on
  // how much context is left, so the entry stays reachable below it).
  // Lucide's Activity fills 20×19.6 of its 24×24 viewBox; scale down to 14px
  // with absoluteStrokeWidth so its optical height and 4/3px physical stroke
  // match the neighboring Plus and X icons.
  const usageDetailButton = (
    <PromptInputButton
      tooltip={{ content: t('chat:misc.showTokenUsage') }}
      onClick={onShowTokenUsage}
      aria-label={t('chat:misc.showTokenUsage')}
      className="[&_svg]:size-[14px]"
    >
      <ActivityIcon size={14} strokeWidth={4 / 3} absoluteStrokeWidth />
    </PromptInputButton>
  );

  const hasQueuedDraft = Boolean(queuedDraft);
  const isBusy = isInputBlocked ?? (isLoading || Boolean(hasActiveBackgroundTasks));
  const hasDraftContent = Boolean(input.trim() || attachments.length > 0);
  // The button is Stop only when stopping can do something. Otherwise it stays
  // the send button: disabled while the input is empty, queueing once typed.
  // A typed message that nothing holds back (Claude's background phase) is
  // sent by this button, so it is Send rather than Stop then.
  const offersStop = isLoading && canAbortSession && !(hasDraftContent && !isBusy);
  const canQueueDraft = isBusy && hasDraftContent;
  const canSendDraft = hasDraftContent && !isSubmitting && !attachmentBlock;
  const canOfferSteer = isReplyInFlight && supportsSteering && !hasPendingPermissions && Boolean(onSteerFromComposer);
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

  const showExpandTrigger = !voiceBusy && !isFullscreen && isTextareaExpanded;
  const showClearInput = !voiceBusy && hasInput;
  const reserveEditorActionSpace = showExpandTrigger || showClearInput;
  const hasRunningTurnControls = Boolean(offersStop || isSubmitting || isReplyInFlight || isLoading || hasActiveBackgroundTasks);
  // Keep the voice node mounted for recording gestures and recovery, but remove
  // the unavailable mic from the footer while the turn owns the send controls.
  const hideVoiceAction = !voiceActive && (isReplyInFlight || (hasRunningTurnControls && voiceActionDisabled));
  const showSubmitCluster = !voiceBusy && (!showVoiceAction || hasDraftContent || hasRunningTurnControls);
  const voiceButtonMode: VoiceButtonMode = voiceBusy ? 'dock' : showSubmitCluster ? 'secondary' : 'primary';
  const showVoiceStatusBanner = !voiceBusy && (voiceActive || (Boolean(voice.error) && !isSoftEmptyVoiceError));

  const dictatedFull = voice.text;
  const activeOrigin = voiceDraftOriginRef.current;
  const syncedOriginText =
    voiceBusy
    && Boolean(dictatedFull)
    && (
      activeOrigin !== null
        ? (
            (
              activeOrigin.scope === voiceScope
              || voiceMigratedScopeRef.current?.to === voiceScope
            )
            && input === voiceDraftSyncedRef.current
              ? activeOrigin.text
              : null
          )
        : input
    );
  const inputEndsWithDictation =
    voiceBusy
    && Boolean(dictatedFull)
    && input.endsWith(dictatedFull)
    && (activeOrigin !== null || input !== dictatedFull || input.length > 0);
  const hasSyncedDictation = inputEndsWithDictation || syncedOriginText !== null;
  const showVoiceMirror = voiceBusy && (input.length > 0 || hasSyncedDictation);
  const mirrorDraftPrefix = inputEndsWithDictation && activeOrigin !== null
    ? input.slice(0, input.length - dictatedFull.length)
    : syncedOriginText !== null
      ? (syncedOriginText && dictatedFull ? `${syncedOriginText}\n` : syncedOriginText)
      : input;
  const rawFinalDictation = voice.state === 'finalizing' ? dictatedFull : (voice.finalText ?? '');
  const settledDictation = hasSyncedDictation
    ? (rawFinalDictation && dictatedFull.startsWith(rawFinalDictation)
        ? rawFinalDictation
        : (voice.state === 'finalizing' ? dictatedFull : ''))
    : '';
  const streamingDictation = hasSyncedDictation ? dictatedFull.slice(settledDictation.length) : '';

  const handleComposerSubmit = useCallback(
    (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => {
      if (voiceBusy) { event.preventDefault(); return; }
      onSubmit(event);
      if (isFullscreen && !offersStop && !attachmentBlock && hasDraftContent) {
        setIsFullscreen(false);
      }
    },
    [attachmentBlock, hasDraftContent, isFullscreen, offersStop, onSubmit, voiceBusy],
  );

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
            workspacePath={workspacePath}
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
          onRecall={voiceBusy ? () => {} : onRecallScheduledMessage}
          onCancel={onCancelScheduledMessage}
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
          onEdit={voiceBusy ? () => {} : onEditQueuedDraft}
          onDelete={onDeleteQueuedDraft}
          onForceSend={voiceBusy ? undefined : onForceSendQueuedDraft}
          isWaitingForBackgroundTasks={Boolean(hasActiveBackgroundTasks) && !isReplyInFlight}
        />
      )}

      {/* The question panel replaces the input, but how to answer often depends on
          how much context is left, so the token usage stays reachable below it. */}
      {hasQuestionPanel && (
        <div className="chat-content-width mx-auto flex justify-end">
          {usageDetailButton}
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

        {!voiceBusy && showFileDropdown && filteredFiles.length > 0 && (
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
          isOpen={!voiceBusy && isCommandMenuOpen}
          frequentCommands={frequentCommands}
        />

        {showVoiceStatusBanner && (
          <div className={cn("voice-status mb-2 rounded-xl border bg-card px-3 py-2 text-sm", voice.error && "border-destructive/60")} data-voice-state={voice.state}>
            <div className="flex items-center justify-between gap-2">
              <span role="status" className="font-medium">{voice.state === 'uncertain' ? t('voice.uncertain') : t('voice.input')}</span>
            </div>
            {voice.state === 'uncertain' && !voice.error && (
              <p role="status" className="mt-1 flex items-center gap-1.5 text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                <span>{t('voice.checkingStatus')}</span>
              </p>
            )}
            {/* Dictated text lives in the draft itself now; the banner only reports errors. */}
            {voiceErrorText && <p role="alert" className="mt-1 text-destructive">{voiceErrorText}</p>}
            {voice.state === 'idle' && (
              <div className="mt-2 flex flex-wrap gap-3">
                {voice.error === 'denied' && (
                  <>
                    <button
                      type="button"
                      className="underline disabled:opacity-50"
                      disabled={voiceActionDisabled}
                      onClick={() => void voice.start('retry')}
                    >
                      {t('voice.retryPermission')}
                    </button>
                    {!isIosPwa && (
                      <button
                        type="button"
                        className="underline"
                        onClick={() => window.location.reload()}
                      >
                        {t('voice.reloadPage')}
                      </button>
                    )}
                  </>
                )}
                <button type="button" className="underline" onClick={voice.dismiss}>{t('voice.dismiss')}</button>
              </div>
            )}
            {voice.state === 'uncertain' && voice.error && (
              <div className="mt-2 flex flex-wrap gap-3">
                <button type="button" className="underline" onClick={voice.toggle}>{t('voice.checkStatus')}</button>
                <button type="button" className="underline" onClick={voice.dismiss}>{t('voice.dismiss')}</button>
              </div>
            )}
          </div>
        )}
        <PromptInput
          onSubmit={handleComposerSubmit as (event: FormEvent<HTMLFormElement>) => void}
          status={offersStop ? 'streaming' : 'ready'}
          fullscreen={isFullscreen}
          className={[
            !isFullscreen && isTextareaExpanded ? 'chat-input-expanded' : '',
            !isFullscreen && hasActivityIndicator ? 'rounded-t-none' : '',
            voiceBusy ? 'voice-composer-active' : '',
            !isFullscreen && voiceBusy ? 'rounded-2xl border-border/60 bg-card shadow-md' : '',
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

          <PromptInputBody className={cn(isFullscreen && 'flex min-h-0 flex-1 flex-col', voiceBusy && !isFullscreen && 'min-h-[54px]')}>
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
                  'chat-input-placeholder block w-full whitespace-pre-wrap break-words text-sm leading-6',
                  showVoiceMirror ? 'voice-mirror-active' : 'text-transparent',
                  isFullscreen ? 'px-4 py-3' : 'px-4 py-2',
                  reserveEditorActionSpace ? 'composer-text-column' : '',
                ].join(' ')}
              >
                {showVoiceMirror ? (
                  <>
                    {mirrorDraftPrefix ? renderInputWithMentions(mirrorDraftPrefix) : null}
                    {settledDictation ? <span className="voice-dictated-final">{settledDictation}</span> : null}
                    {streamingDictation ? <span className="voice-dictated-partial">{streamingDictation}</span> : null}
                    {voice.state !== 'finalizing' && hasSyncedDictation && (
                      <span ref={voice.cursorRef} className="voice-stream-cursor">
                        <span className="voice-stream-cursor-dot" />
                      </span>
                    )}
                  </>
                ) : (
                  renderInputWithMentions(input)
                )}
              </div>
            </div>

            {voiceExitGhost && !voiceBusy && input.length === 0 && (
              <div
                aria-hidden="true"
                data-voice-exit={voiceExitGhost.direction}
                className={cn(
                  'voice-exit-ghost absolute inset-x-0 top-0 overflow-hidden whitespace-pre-wrap break-words text-sm leading-6 text-foreground',
                  isFullscreen ? 'px-4 py-3' : 'px-4 py-2',
                  voiceExitGhost.direction === 'send' ? 'voice-exit-send' : 'voice-exit-cancel',
                )}
              >
                {voiceExitGhost.text}
              </div>
            )}

            <PromptInputTextarea
              ref={textareaRef}
              fullscreen={isFullscreen}
              data-fullscreen-editor={isFullscreen ? 'true' : undefined}
              dir="auto"
              value={input}
              // readOnly, not disabled: disabled textareas get the UA's graytext
              // -webkit-text-fill-color, which would tint the dictated transcript gray.
              readOnly={voiceBusy}
              tabIndex={voiceBusy ? -1 : undefined}
              className={cn(
                reserveEditorActionSpace && 'composer-text-column',
                showVoiceMirror && 'voice-dictating-textarea',
              )}
              onChange={handleComposerInputChange}
              onClick={(event) => {
                if (voiceBusy) return;
                onTextareaClick(event);
              }}
              onKeyDown={(event) => {
                if (voiceBusy) {event.preventDefault(); return;}
                if (event.key === 'Enter' && event.shiftKey && !event.altKey && (event.ctrlKey || event.metaKey)) {
                  if (event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (!event.repeat && canOfferSteer && canSendDraft) {
                    handleSendMenuSelect('steer');
                  }
                  return;
                }
                onTextareaKeyDown(event);
              }}
              onPaste={event => {if (voiceBusy) event.preventDefault(); else onTextareaPaste(event);}}
              onScroll={(event) => {
                const target = event.target as HTMLTextAreaElement;
                if (voiceBusy) {
                  voiceFollowTailRef.current = target.scrollHeight - target.scrollTop - target.clientHeight <= 24;
                }
                onTextareaScrollSync(target);
              }}
              onFocus={(event) => {
                if (voiceBusy) {
                  event.currentTarget.blur();
                  return;
                }
                onInputFocusChange?.(true);
              }}
              onBlur={() => onInputFocusChange?.(false)}
              onInput={event => {if (!voiceBusy) onTextareaInput(event);}}
              placeholder={voiceBusy ? voicePlaceholder : placeholder}
            />
            {showClearInput && (
              <button
                type="button"
                className="composer-corner-action"
                aria-label={t('input.clearInput', {defaultValue:'Clear input'})}
                title={t('input.clearInput', {defaultValue:'Clear input'})}
                onMouseDown={event => event.preventDefault()}
                onClick={handleClearComposerInput}
              >
                <XIcon size={18} strokeWidth={1.7} aria-hidden="true" />
              </button>
            )}
        </PromptInputBody>

        {/* Usage status line: numbers + a full-width bar that doubles as the
            divider between the textarea and the footer tools, so the footer
            drops its border-t while this renders. Hidden while the bottom
            recording dock owns the footer so dictation stays clean and calm. */}
        {!voiceBusy && <ComposerUsageStatusLine tokenBudget={tokenBudget} />}

        <PromptInputFooter
          className={
            cn(
              isFullscreen ? 'composer-fullscreen-footer shrink-0 border-t border-border/50 bg-background' : undefined,
              (showUsageDivider || voiceBusy) && !isFullscreen && 'border-t-0',
              voiceBusy
                ? 'gap-2 px-3 pb-2.5 pt-1.5'
                : showVoiceAction && 'gap-1 px-2 sm:gap-2 sm:px-3',
            )
          }
        >
          {voiceBusy && (
            <VoiceInputSurface
              key="composer-voice-dock"
              state={voice.state}
              waveformRef={voice.waveformRef}
              onCancel={handleVoiceCancel}
              cancelZone={voiceCancelZone}
              isHolding={voiceGestureHold}
            />
          )}

          {!voiceBusy && (
            <PromptInputTools key="composer-tools" className={cn('min-w-0 shrink-0', showVoiceAction && 'gap-1')}>
              {/* Unified ＋ menu across desktop and mobile: secondary tools
                  (attachments, commands, compact-context, clear-context) collect
                  behind it so the main row stays lean. The usage button stays out
                  on purpose — the user reads it constantly — and so does clear
                  input. Send-related actions live in the send-options menu beside
                  the submit. */}
              <ComposerOverflowMenu
                disabled={voiceBusy}
                onOpenAttachmentPicker={openAttachmentPicker}
                slashCommandsCount={slashCommandsCount}
                onToggleCommandMenu={onToggleCommandMenu}
                onCompactContext={onCompactContext}
                canCompactContext={Boolean(sessionId) && !isEditingSentMessage && !voiceBusy}
                onClearContext={onClearContext}
                canClearContext={Boolean(sessionId) && canClearContext && !isEditingSentMessage && !voiceBusy}
                isTurnRunning={isLoading}
              />

              {/* Usage entry: an always-present icon button on every breakpoint
                  (2026-12-21: the desktop numeric chip folded into this same
                  button). Touch has no hover to preview anything, and the panel
                  holds session totals even before the status line has a window
                  to measure. Not folded into the ＋ panel — it is read
                  constantly. */}
              {usageDetailButton}

            </PromptInputTools>
          )}

          {/* min-w-0, not shrink-0: the model chip is the element that absorbs
              a tight row (its label truncates), so trailing tool buttons never
              overlap it on narrow screens. Permission and the send group keep
              their own shrink-0. */}
          {!voiceBusy && (
            <div key="composer-meta" className={cn("flex min-w-0 flex-1 items-center justify-end sm:gap-2", showVoiceAction ? "gap-1" : "gap-1.5 mr-1.5 sm:mr-2")}>
              {submitHint && (
                <div className="hidden text-xs text-muted-foreground/50 transition-opacity duration-200 lg:block">
                  {submitHint}
                </div>
              )}

              <ComposerModelMenu
                compactMobile={showVoiceAction}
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

            </div>
          )}

          <div
            key="composer-action-cluster"
            className="flex shrink-0 items-center"
          >
            {showVoiceAction && (
              <div hidden={hideVoiceAction} className={cn("relative shrink-0 items-center", !hideVoiceAction && "flex")}>
                {isSoftEmptyVoiceError && (
                  <span
                    role="status"
                    className="voice-empty-pill"
                  >
                    <span className="voice-empty-pill-label">
                      {t('voice.emptyShort', { defaultValue: 'No speech detected' })}
                    </span>
                    <span className="voice-empty-pill-caret" aria-hidden="true" />
                  </span>
                )}
                <VoiceInputButton
                  state={voice.state}
                  mode={voiceButtonMode}
                  disabled={voiceActionDisabled || hideVoiceAction}
                  shake={isSoftEmptyVoiceError}
                  meterRef={voice.meterRef}
                  error={voice.error}
                  onStart={voice.start}
                  onFinish={voice.finish}
                  onCancel={handleVoiceCancel}
                  onToggle={voice.toggle}
                  onCancelZoneChange={setVoiceCancelZone}
                  onCancelProgressChange={handleVoiceCancelProgress}
                  onGestureHoldChange={setVoiceGestureHold}
                />
              </div>
            )}
            {!voiceBusy && (
              <div
                data-submit-rail="true"
                data-collapsed={!showSubmitCluster ? 'true' : undefined}
                data-standalone={!showVoiceAction || hideVoiceAction ? 'true' : undefined}
                aria-hidden={!showSubmitCluster || undefined}
                className="composer-submit-rail"
              >
                <div className="composer-submit-rail-inner">
                  <PromptInputSubmit
                    onClick={
                      canQueueDraft
                        ? (e: MouseEvent<HTMLButtonElement>) => {
                            e.preventDefault();
                            handleComposerSubmit(e);
                          }
                        : offersStop
                          ? onAbortSession
                          : undefined
                    }
                    // Attachments win over Stop: a button the user reached for to send
                    // must not turn into one that interrupts the turn. Stop stays in
                    // the activity bar.
                    disabled={
                      !showSubmitCluster || isSubmitting || voiceBusy || attachmentBlock
                        ? true
                        : offersStop
                          ? false
                          : !input.trim() && attachments.length === 0
                    }
                    aria-label={submitAriaLabel}
                    title={submitAriaLabel}
                    className="h-10 w-10 rounded-r-none"
                  >
                    {isSubmitting ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : canQueueDraft ? (
                      <ArrowUpIcon className="h-4 w-4" />
                    ) : undefined}
                  </PromptInputSubmit>

                  <ComposerSendMenu
                    variant="attached"
                    disabled={!showSubmitCluster || voiceBusy}
                    state={isReplyInFlight ? 'responding' : hasActiveBackgroundTasks ? 'background' : 'idle'}
                    hasInput={canSendDraft && !voiceBusy}
                    hasText={Boolean(input.trim()) && !isSubmitting && !attachmentBlock && !voiceBusy}
                    canAbortSession={canAbortSession}
                    supportsSteering={canOfferSteer}
                    supportsSideQuestions={supportsSideQuestions && !hasPendingPermissions && Boolean(sideQuestionSessionId) && Boolean(onAskSideQuestion)}
                    sendByCtrlEnter={sendByCtrlEnter}
                    canSchedule={Boolean(input.trim()) && !voiceBusy}
                    onScheduleMessage={(scheduledFor) => { if (!voiceBusy) onScheduleMessage(scheduledFor); }}
                    onScheduleTask={(schedule) => { if (!voiceBusy) onScheduleTask(schedule); }}
                    supportsNativeScheduling={supportsNativeScheduling}
                    recurringEnabled={scheduledJobsEnabled}
                    onSelect={(choice) => {if (!voiceBusy) handleSendMenuSelect(choice);}}
                  />
                </div>
              </div>
            )}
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
