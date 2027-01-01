import { memo, useCallback, useMemo, useRef } from 'react';
import { Bot, ChevronDownIcon, CornerUpLeftIcon, GitBranchIcon, Loader2, PencilIcon, XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import LLMProviderLogo from '@/shared/ui/LLMProviderLogo';
import { Shimmer } from '@/shared/ui/Shimmer';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/Collapsible';
import type {
  AsyncQuestion,
  BotMemoryToolEntry,
  ChatMessage,
  DiffLine,
  Project,
  Provider,
  QuoteReference,
} from '@/shared/types';
import { formatUsageLimitText } from '@/modules/chat/utils/chatFormatting';
import { parseErrorCardContent } from '@/modules/chat/utils/errorCardContent';
import { isQuestionOnlyRow } from '@/modules/chat/utils/asyncQuestions';
import { canonicalToolName, getToolConfig, isCommandTool, SubagentPanel, ToolRenderer, ToolErrorDisplay, WorkflowPanel, shouldHideToolResult } from '@/modules/chat/tools';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { useDismissSideQuestion } from '@/modules/chat/hooks/useSideQuestions';
import { Reasoning, ReasoningTrigger, ReasoningContent } from '@/shared/ui/ReasoningFork';
import ChatMessageImages from '@/modules/chat/transcript/ChatMessageImages';
import ChatMessageFiles from '@/modules/chat/transcript/ChatMessageFiles';
import { OutputAssets } from '@/modules/chat/transcript/OutputAssets';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { StreamingMarkdown } from '@/modules/chat/transcript/StreamingMarkdown';
import { MemoryCitations } from '@/modules/chat/transcript/MemoryCitations';
import { AsyncQuestionCard } from '@/modules/chat/transcript/AsyncQuestionCard';
import { BotContextBadge } from '@/modules/chat/transcript/BotContextBadge';
import { BotReplyAvatarHeader } from '@/modules/chat/transcript/BotMemoryToolsBadge';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';
import MessageModelLabel from '@/modules/chat/transcript/MessageModelLabel';
import MessageSpeakControl from '@/modules/chat/transcript/MessageSpeakControl';


type MessageComponentProps = {
  message: ChatMessage;
  prevMessage: ChatMessage | null;
  turnAnchorMessage?: ChatMessage | null;
  /**
   * True when no assistant message follows this row within the same turn.
   * The per-turn fork entry renders only on that final row so a turn with
   * thinking blocks or interleaved prose shows one fork, not one per segment.
   * Export rendering omits it (defaults true) and renders no fork at all.
   */
  isTurnFinalAssistant?: boolean;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  /** True while this message is the thinking block currently streaming in — drives the Reasoning timer shown as "Thought for N seconds". */
  isThinkingStreaming?: boolean;
  selectedProject?: Project | null;
  provider: Provider | string;
  onEditMessage?: (message: ChatMessage) => void;
  /** Why the edit control is disabled right now; shown as its tooltip. */
  editDisabledReason?: string;
  onForkFromMessage?: (message: ChatMessage) => void;
  /** The turn anchor whose fork request is in flight; its Fork row renders pending and disabled. */
  forkingAnchorId?: string | null;
  /**
   * Goes to the reply a quote in this turn was taken from. The message comes
   * along because the source is looked for among the replies before it.
   */
  onOpenQuoteSource?: (reference: QuoteReference, message: ChatMessage) => void;
  /** The answers the transcript records for mid-turn questions, keyed by question id. */
  asyncQuestionAnswers?: Map<string, string>;
  /** Question ids whose answer is still on its way; their choices are disabled so a second click cannot double-answer. */
  answeringAsyncQuestionIds?: ReadonlySet<string>;
  /** Sends one answer to a mid-turn question into the conversation. */
  onAnswerAsyncQuestion?: (question: AsyncQuestion, answer: string) => void;
  /** Read-only Bot memory/knowledge lookups executed during this turn, rendered beside the Bot avatar header. */
  botMemoryEntries?: readonly BotMemoryToolEntry[];
};

type InteractiveOption = {
  number: string;
  text: string;
  isSelected: boolean;
};

const COPY_HIDDEN_TOOL_NAMES = new Set(['Bash', 'Edit', 'Write']);

/** Used by MessageComponent's side-question header, to dismiss the whole question/answer pair. */
function SideQuestionDismissButton({ label, onDismiss }: { label: string; onDismiss: () => void }) {
  return (
    <button
      type="button"
      onClick={onDismiss}
      title={label}
      aria-label={label}
      className="rounded p-1 text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:opacity-100"
    >
      <XIcon className="h-3.5 w-3.5" />
    </button>
  );
}

const MessageComponent = memo(({ message, prevMessage, turnAnchorMessage, isTurnFinalAssistant = true, createDiff, onFileOpen, showRawParameters, showThinking, isThinkingStreaming, selectedProject, provider, onEditMessage, editDisabledReason, onForkFromMessage, forkingAnchorId, onOpenQuoteSource, asyncQuestionAnswers, answeringAsyncQuestionIds, onAnswerAsyncQuestion, botMemoryEntries }: MessageComponentProps) => {
  const { t } = useTranslation('chat');
  // Folds (thinking, compaction summary) render as native <details> here so
  // they stay expandable in the statically rendered exported document.
  const isExporting = useIsExportingTranscript();
  // Stable across stream ticks, since it is part of what the memoized markdown
  // render is keyed on. An exported document has no transcript to scroll.
  const handleQuoteClick = useMemo(
    () => (onOpenQuoteSource && !isExporting
      ? (reference: QuoteReference) => onOpenQuoteSource(reference, message)
      : undefined),
    [isExporting, message, onOpenQuoteSource],
  );
  // A side question never groups with its neighbours: it is drawn as its own
  // tinted aside regardless of what came before or after it.
  const isGrouped = Boolean(prevMessage) && !message.sideQuestion && !prevMessage?.sideQuestion && prevMessage?.type === message.type &&
    ((prevMessage.type === 'assistant') ||
      (prevMessage.type === 'user') ||
      (prevMessage.type === 'error'));
  const dismissSideQuestion = useDismissSideQuestion();
  const handleDismissSideQuestion = useCallback(() => {
    if (!message.sideQuestion) {
      return;
    }
    dismissSideQuestion(message.sideQuestion.sessionId, message.sideQuestion.sideQuestionId).catch((error: unknown) => {
      console.error('Failed to dismiss side question:', error);
    });
  }, [dismissSideQuestion, message.sideQuestion]);
  const messageRef = useRef<HTMLDivElement | null>(null);
  const userCopyContent = String(message.content || '');
  // No provider-specific shaping here: Codex's `<proposed_plan>` envelope is
  // unwrapped onto a plan card by its adapter, like every other engine's
  // private wrapping. A renderer shared by all providers must not know any of
  // them by name.
  const formattedMessageContent = useMemo(
    () => formatUsageLimitText(String(message.content || '')),
    [message.content]
  );
  const assistantCopyContent = message.isToolUse
    ? String(message.displayText || message.content || '')
    : formattedMessageContent;
  const isCommandOrFileEditToolResponse = Boolean(
    message.isToolUse && COPY_HIDDEN_TOOL_NAMES.has(canonicalToolName(String(message.toolName || '')))
  );
  const shouldShowUserCopyControl = message.type === 'user' && userCopyContent.trim().length > 0;
  const shouldShowAssistantCopyControl = message.type === 'assistant' &&
    assistantCopyContent.trim().length > 0 &&
    !isCommandOrFileEditToolResponse &&
    !message.isThinking;


  const formattedTime = useMemo(() => new Date(message.timestamp).toLocaleTimeString(), [message.timestamp]);

  if (message.sideQuestion) {
    // A side question is one aside drawn as two rows: the question row is its
    // top half, the answer row its bottom half, joined by the rail and tint
    // (the pane drops the gap between them). Who said what is told apart the
    // way the session's own turns are: the asker's bubble on the right, the
    // agent's plain text on the left. It never had edit, fork or grouping
    // affordances, because the session itself never saw it.
    const isAnswerRow = message.type === 'assistant';
    const isPendingAnswer = isAnswerRow && message.sideQuestion.status === 'running' && !String(message.content || '').trim();
    const railClassName = 'border-l-2 border-l-purple-500 bg-purple-500/5 px-3 dark:border-l-purple-400 dark:bg-purple-400/10';
    return (
      <div
        className="chat-message side-question w-full px-3 sm:px-0"
      >
        {isAnswerRow ? (
          <div className={`${railClassName} rounded-b-lg pb-2 pt-1.5`}>
            <div dir="auto" className="text-sm">
              {isPendingAnswer ? (
                <Shimmer>{t('sideQuestion.pending')}</Shimmer>
              ) : (
                <Markdown className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert">
                  {formattedMessageContent}
                </Markdown>
              )}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">{formattedTime}</div>
          </div>
        ) : (
          <div className={`${railClassName} rounded-t-lg pb-1.5 pt-2`}>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Bot className="h-3.5 w-3.5 flex-shrink-0 text-purple-500 dark:text-purple-400" />
              <span className="min-w-0 flex-1 truncate">{t('sideQuestion.label')}</span>
              {!isExporting && (
                <SideQuestionDismissButton label={t('sideQuestion.dismiss')} onDismiss={handleDismissSideQuestion} />
              )}
            </div>
            <div className="mt-1.5 flex justify-end">
              <div
                dir="auto"
                className="max-w-[85%] break-words rounded-2xl rounded-br-md border border-border bg-muted px-3 py-2 font-chat text-sm text-foreground shadow-sm dark:bg-gray-800"
              >
                <Markdown breaks className="prose prose-sm max-w-none font-chat dark:prose-invert">
                  {message.content}
                </Markdown>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
  const shouldHideThinkingMessage = Boolean(message.isThinking && !showThinking);

  if (shouldHideThinkingMessage) {
    return null;
  }

  return (
    <div
      ref={messageRef}
      data-message-timestamp={message.timestamp || undefined}
      className={`chat-message ${message.type} ${isGrouped ? 'grouped' : ''} ${message.type === 'user' ? 'flex justify-end px-3 sm:px-0' : 'px-3 sm:px-0'}`}
    >
      {message.type === 'user' ? (
        /* User turn on the right: claude.ai-style attachment cards above the bubble */
        <div className="flex w-full items-end space-x-0 sm:w-auto sm:max-w-[85%] sm:space-x-3 md:max-w-md lg:max-w-lg xl:max-w-xl">
          <div className="flex min-w-0 flex-1 flex-col items-end gap-2 sm:flex-initial">
            {message.images && message.images.length > 0 && (
              <ChatMessageImages
                images={message.images}
                projectId={selectedProject?.projectId}
              />
            )}
            {message.files && message.files.length > 0 && (
              <ChatMessageFiles files={message.files} />
            )}
            <OutputAssets content={String(message.content || '')} />
            {/* What this reply answered, quoted over the bubble — but only when
                the folded question card is not the row directly above: adjacency
                is the pairing, and only distance needs the label back. */}
            {message.answeredQuestions && message.answeredQuestions.length > 0 && (() => {
              const askRow = prevMessage?.type === 'assistant' && Array.isArray(prevMessage.asyncQuestions) ? prevMessage : null;
              const distant = message.answeredQuestions.filter((answered) => !askRow?.asyncQuestions?.some((question) => question.id === answered.id));
              if (distant.length === 0) {
                return null;
              }
              return (
                <div className="mb-1.5 flex flex-col items-end gap-1">
                  {distant.map((answered) => (
                    <div
                      key={answered.id}
                      className="flex max-w-full items-center gap-1 text-xs text-muted-foreground"
                      title={answered.question}
                    >
                      <CornerUpLeftIcon aria-hidden className="h-3 w-3 flex-shrink-0" />
                      <span className="truncate">{answered.question}</span>
                    </div>
                  ))}
                </div>
              );
            })()}
            {message.botContextBadge && (
              <BotContextBadge badge={message.botContextBadge} isExporting={isExporting} />
            )}
            {userCopyContent.trim().length > 0 || (!message.images?.length && !message.files?.length) ? (
              <div className="group max-w-full rounded-2xl rounded-br-md border border-border/60 bg-muted/60 px-3 py-2 text-foreground shadow-sm dark:bg-gray-800/60 sm:px-4">
                <div dir="auto" className="break-words font-chat text-sm">
                  <Markdown
                    breaks
                    className="prose prose-sm max-w-none font-chat dark:prose-invert"
                    onQuoteClick={handleQuoteClick}
                  >
                    {message.content}
                  </Markdown>
                </div>
                <div className="mt-1 flex items-center justify-end gap-1 text-xs text-muted-foreground">
                  {onEditMessage && message.transcriptAnchorId && (
                    <button
                      type="button"
                      onClick={() => onEditMessage(message)}
                      title={t('message.editAndResend', { defaultValue: 'Edit and resend' })}
                      aria-label={t('message.editAndResend', { defaultValue: 'Edit and resend' })}
                      className="rounded p-1 opacity-70 transition-opacity hover:bg-muted hover:opacity-100 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
                    >
                      <PencilIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {!onEditMessage && editDisabledReason && message.transcriptAnchorId && (
                    <button
                      type="button"
                      disabled
                      title={editDisabledReason}
                      aria-label={editDisabledReason}
                      className="cursor-not-allowed rounded p-1 opacity-40"
                    >
                      <PencilIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {shouldShowUserCopyControl && (
                    <MessageCopyControl content={userCopyContent} messageType="user" />
                  )}
                  <span>{formattedTime}</span>
                </div>
              </div>
            ) : (
              /* Attachment-only turn: no text bubble, but the timestamp still shows */
              <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
                <span>{formattedTime}</span>
              </div>
            )}
          </div>
          {!isGrouped && (
            <div className="hidden h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-blue-600 text-sm text-white sm:flex">
              U
            </div>
          )}
        </div>
      ) : message.contextCleared ? (
        /* Where the context was cleared: the model remembers nothing above this line */
        <div className="flex w-full items-center gap-3 py-1" role="separator">
          <span className="h-px flex-1 bg-border" />
          <span className="text-xs text-muted-foreground">
            {t('chat:misc.contextCleared', 'Context cleared')}
          </span>
          <span className="h-px flex-1 bg-border" />
        </div>
      ) : message.compact ? (
        /* A compaction: one row, its numbers, and its summary folded into it */
        (() => {
          const dotClassName = `inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
            message.compact.phase === 'running'
              ? 'animate-pulse bg-amber-400 dark:bg-amber-500'
              : message.compact.phase === 'failed'
                ? 'bg-red-400 dark:bg-red-500'
                : 'bg-gray-400 dark:bg-gray-500'
          }`;
          const label = (
            <span className="text-xs text-gray-500 dark:text-gray-400">
              {message.content || t('chat:misc.compacted', 'Compacted')}
            </span>
          );
          if (!message.compactSummary) {
            return (
              <div className="flex w-full items-center gap-2 py-0.5">
                <span className={dotClassName} />
                {label}
              </div>
            );
          }
          // The same disclosure as the conversation-summary and thinking rows:
          // the whole line toggles, a chevron at its end turns.
          return (
            <Collapsible className="w-full" nativeDetails={isExporting}>
              <CollapsibleTrigger
                className="group flex w-full cursor-pointer items-center gap-2 py-0.5 text-left"
                aria-label={t('chat:misc.compactionSummary', 'full summary')}
                title={t('chat:misc.compactionSummary', 'full summary')}
              >
                <span className={dotClassName} />
                {label}
                <ChevronDownIcon className="h-3 w-3 flex-shrink-0 text-gray-400 transition-transform group-data-[state=open]:rotate-180" />
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="ml-3.5 mt-1 border-l-2 border-gray-200 pl-3 dark:border-gray-700">
                  <Markdown className="prose prose-sm max-w-none font-chat dark:prose-invert">
                    {message.compactSummary}
                  </Markdown>
                </div>
              </CollapsibleContent>
            </Collapsible>
          );
        })()
      ) : message.isTaskNotification ? (
        /* Compact task notification on the left */
        <div className="w-full">
          <div className="flex items-center gap-2 py-0.5">
            <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${message.taskNotificationStatus === 'completed' ? 'bg-green-400 dark:bg-green-500' : 'bg-amber-400 dark:bg-amber-500'}`} />
            <span className="text-xs text-gray-500 dark:text-gray-400">{message.summaryKey ? t(message.summaryKey) : message.content}</span>
          </div>
        </div>
      ) : message.isCompactSummary ? (
        /* Compaction summary: quiet system line, expands to the persisted text */
        <Collapsible className="w-full" nativeDetails={isExporting}>
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 py-0.5 text-left">
            <span className="inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-blue-400 dark:bg-blue-500" />
            <span className="text-xs text-gray-500 dark:text-gray-400">{t('messageTypes.compactSummary')}</span>
            <ChevronDownIcon className="h-3 w-3 flex-shrink-0 text-gray-400 transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-1 border-l-2 border-gray-200 pl-3 dark:border-gray-700">
              <Markdown className="prose prose-sm max-w-none font-chat dark:prose-invert">
                {message.content}
              </Markdown>
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        /* Claude/Error/Tool messages on the left */
        <div className="w-full">
          {!isGrouped && (
            <BotReplyAvatarHeader
              avatar={
                message.type === 'error' ? (
                  <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-red-600 text-sm text-white">
                    !
                  </div>
                ) : (
                  <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
                    <LLMProviderLogo provider={provider} className="h-full w-full" />
                  </div>
                )
              }
              label={
                message.type === 'error'
                  ? t('messageTypes.error')
                  : getProviderDisplayName(provider)
              }
              memoryEntries={message.type === 'error' ? undefined : botMemoryEntries}
              isExporting={isExporting}
            />
          )}

          <div className="w-full">

            {message.isToolUse && message.toolName === 'Workflow' ? (
              /* A workflow launch owns its whole card too. The anchor is what
                 the background-tasks strip scrolls to. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <WorkflowPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  workflow={message.workflow}
                  taskStatus={message.taskStatus}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isSubagentContainer ? (
              /* A spawned agent owns its whole card — header, timeline and
                 result — so it never goes through the tool input/result pair. */
              <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                <SubagentPanel
                  toolInput={message.toolInput}
                  toolResult={message.toolResult}
                  subagent={message.subagent}
                  taskStatus={message.taskStatus}
                  activity={message.subagentActivity}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : message.isToolUse ? (
              <>
                <div className="flex flex-col">
                  <div className="flex flex-col">
                    <Markdown className="prose prose-sm max-w-none font-chat dark:prose-invert">
                      {String(message.displayText || '')}
                    </Markdown>
                  </div>
                </div>

                {message.toolInput && (
                  // Bash draws its output inside this row rather than in the
                  // result section below, so for a backgrounded command this is
                  // the row the background-tasks strip scrolls to.
                  <div id={isCommandTool(message.toolName || '') ? `tool-result-${message.toolId}` : undefined} className="scroll-mt-4">
                    <ToolRenderer
                      toolName={message.toolName || 'UnknownTool'}
                      toolInput={message.toolInput}
                      toolResult={message.toolResult}
                      toolId={message.toolId}
                      mode="input"
                      onFileOpen={onFileOpen}
                      createDiff={createDiff}
                      selectedProject={selectedProject}
                      showRawParameters={showRawParameters}
                      rawToolInput={typeof message.toolInput === 'string' ? message.toolInput : undefined}
                      toolStatus={message.toolStatus}
                    />
                  </div>
                )}

                {/* Tool Result Section — Bash/run_command/exec renders its output inside the command row above, and
                    collapsible-config tools (MCP runners, Edit/Write…) inline it under their input content; only
                    the remaining shapes need a separate result row. */}
                {message.toolResult && !isCommandTool(message.toolName || '') && !shouldHideToolResult(message.toolName || 'UnknownTool', message.toolResult, message.toolInput) && (
                  message.toolResult.isError ? (
                    // Error results — collapsed red row that expands to the content
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolErrorDisplay
                        label={t('messageTypes.error')}
                        content={String(message.toolResult.content || '')}
                      />
                    </div>
                  ) : getToolConfig(message.toolName || 'UnknownTool').input.type !== 'collapsible' ? (
                    // Non-error results - route through ToolRenderer (single source of truth)
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolRenderer
                        toolName={message.toolName || 'UnknownTool'}
                        toolInput={message.toolInput}
                        toolResult={message.toolResult}
                        toolId={message.toolId}
                        mode="result"
                        onFileOpen={onFileOpen}
                        createDiff={createDiff}
                        selectedProject={selectedProject}
                      />
                    </div>
                  ) : null
                )}
              </>
            ) : message.isInteractivePrompt ? (
              // Special handling for interactive prompts
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-900/20">
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-amber-500">
                    <svg className="h-5 w-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <div className="flex-1">
                    <h4 className="mb-3 text-base font-semibold text-amber-900 dark:text-amber-100">
                      {t('interactive.title')}
                    </h4>
                    {(() => {
                      const lines = (message.content || '').split('\n').filter((line) => line.trim());
                      const questionLine = lines.find((line) => line.includes('?')) || lines[0] || '';
                      const options: InteractiveOption[] = [];

                      // Parse the menu options
                      lines.forEach((line) => {
                        // Match lines like "❯ 1. Yes" or "  2. No"
                        const optionMatch = line.match(/[❯\s]*(\d+)\.\s+(.+)/);
                        if (optionMatch) {
                          const isSelected = line.includes('❯');
                          options.push({
                            number: optionMatch[1],
                            text: optionMatch[2].trim(),
                            isSelected
                          });
                        }
                      });

                      return (
                        <>
                          <p className="mb-4 text-sm text-amber-800 dark:text-amber-200">
                            {questionLine}
                          </p>

                          {/* Option buttons */}
                          <div className="mb-4 space-y-2">
                            {options.map((option) => (
                              <button
                                key={option.number}
                                className={`w-full rounded-lg border-2 px-4 py-3 text-left transition-all ${option.isSelected
                                  ? 'border-amber-600 bg-amber-600 text-white shadow-md dark:border-amber-700 dark:bg-amber-700'
                                  : 'border-amber-300 bg-white text-amber-900 dark:border-amber-700 dark:bg-gray-800 dark:text-amber-100'
                                  } cursor-not-allowed opacity-75`}
                                disabled
                              >
                                <div className="flex items-center gap-3">
                                  <span className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-sm font-bold ${option.isSelected
                                    ? 'bg-white/20'
                                    : 'bg-amber-100 dark:bg-amber-800/50'
                                    }`}>
                                    {option.number}
                                  </span>
                                  <span className="flex-1 text-sm font-medium sm:text-base">
                                    {option.text}
                                  </span>
                                  {option.isSelected && (
                                    <span className="text-lg">❯</span>
                                  )}
                                </div>
                              </button>
                            ))}
                          </div>

                          <div className="rounded-lg bg-amber-100 p-3 dark:bg-amber-800/30">
                            <p className="mb-1 text-sm font-medium text-amber-900 dark:text-amber-100">
                              {t('interactive.waiting')}
                            </p>
                            <p className="text-xs text-amber-800 dark:text-amber-200">
                              {t('interactive.instruction')}
                            </p>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>
              </div>
            ) : message.isThinking ? (
              /* Thinking messages — Reasoning component (ai-elements pattern).
                 The component times the streaming window itself and shows
                 "Thought for N seconds" once it ends; without the flag it can
                 only say "a few seconds". Exported documents fold thinking
                 closed: it is process, not conversation. */
              <Reasoning defaultOpen={false} isStreaming={Boolean(isThinkingStreaming)} nativeDetails={isExporting}>
                <ReasoningTrigger />
                <ReasoningContent>
                  <Markdown className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert">
                    {message.content}
                  </Markdown>
                  <div className="mt-3 flex items-center text-[11px]">
                    <MessageCopyControl content={String(message.content || '')} messageType="assistant" />
                  </div>
                </ReasoningContent>
              </Reasoning>
            ) : (
              <div dir="auto" className="text-sm text-gray-700 dark:text-gray-300">
                {(() => {
                  const content = formattedMessageContent;

                  // A question-only row lets the card below carry the question;
                  // rendering the body too would print the same text twice.
                  if (isQuestionOnlyRow(message)) {
                    return null;
                  }

                  // Serialized error objects (zcode history persists the
                  // engine's adapter error as pretty JSON) lead with their
                  // message; the full JSON folds away into a detail block.
                  if (message.type === 'error') {
                    const parsedError = parseErrorCardContent(content);
                    if (parsedError) {
                      return (
                        <div>
                          <div className="whitespace-pre-wrap">{parsedError.message}</div>
                          <Collapsible className="mt-1 w-full" nativeDetails={isExporting}>
                            <CollapsibleTrigger className="group flex cursor-pointer items-center gap-1.5 py-0.5 text-left text-xs text-gray-400 transition-colors hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300">
                              <span>{t('messageTypes.errorDetails')}</span>
                              <ChevronDownIcon className="h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
                            </CollapsibleTrigger>
                            <CollapsibleContent>
                              <div className="mt-1 overflow-hidden rounded-lg border border-border bg-muted">
                                <pre className="overflow-x-auto p-3">
                                  <code className="block whitespace-pre font-mono text-xs text-foreground">
                                    {parsedError.detailJson}
                                  </code>
                                </pre>
                              </div>
                            </CollapsibleContent>
                          </Collapsible>
                        </div>
                      );
                    }
                  }

                  // Detect if content is pure JSON (starts with { or [)
                  const trimmedContent = content.trim();
                  if ((trimmedContent.startsWith('{') || trimmedContent.startsWith('[')) &&
                    (trimmedContent.endsWith('}') || trimmedContent.endsWith(']'))) {
                    try {
                      const parsed = JSON.parse(trimmedContent);
                      const formatted = JSON.stringify(parsed, null, 2);

                      return (
                        <div className="my-2">
                          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            <span className="font-medium">{t('json.response')}</span>
                          </div>
                          <div className="overflow-hidden rounded-lg border border-border bg-muted">
                            <pre className="overflow-x-auto p-4">
                              <code className="block whitespace-pre font-mono text-sm text-foreground">
                                {formatted}
                              </code>
                            </pre>
                          </div>
                        </div>
                      );
                    } catch {
                      // Not valid JSON, fall through to normal rendering
                    }
                  }

                  // Normal rendering for non-JSON content
                  return message.type === 'assistant' ? (
                    message.isStreaming ? (
                      <StreamingMarkdown
                        breaks={Boolean(message.isLocalCommandStdout)}
                        className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert"
                      >
                        {content}
                      </StreamingMarkdown>
                    ) : (
                      <Markdown
                        breaks={Boolean(message.isLocalCommandStdout)}
                        className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert"
                      >
                        {content}
                      </Markdown>
                    )
                  ) : (
                    <div className="whitespace-pre-wrap">
                      {content}
                    </div>
                  );
                })()}
              </div>
            )}

            {message.images && message.images.length > 0 && (
              <ChatMessageImages
                images={message.images}
                projectId={selectedProject?.projectId}
                variant="assistant"
              />
            )}

            <OutputAssets content={`${formattedMessageContent}\n${String(message.toolResult?.content || '')}`} />

            {message.memoryCitations && message.memoryCitations.length > 0 && (
              <MemoryCitations citations={message.memoryCitations} />
            )}

            {/* Questions this reply asked mid-turn and kept working through.
                An open one offers its suggestions and a free-text answer; an
                answered one collapses to one line and expands on tap. The
                static export renders it expanded: the fold needs JS. */}
            {message.type === 'assistant' && message.asyncQuestions && message.asyncQuestions.length > 0 && (
              <div className="mt-2 w-full max-w-xl space-y-2">
                {message.asyncQuestions.map((question) => (
                  <AsyncQuestionCard
                    key={question.id}
                    question={question}
                    answer={asyncQuestionAnswers?.get(question.id)}
                    answering={answeringAsyncQuestionIds?.has(question.id) ?? false}
                    onAnswer={onAnswerAsyncQuestion ?? (() => {})}
                    defaultExpanded={isExporting}
                  />
                ))}
              </div>
            )}

            {(shouldShowAssistantCopyControl || (!isGrouped && !message.isThinking)) && (
              <div className="mt-1 flex w-full items-center gap-2 text-[11px] text-gray-400 dark:text-gray-500">
                {shouldShowAssistantCopyControl && (
                  <MessageCopyControl content={assistantCopyContent} messageType="assistant" />
                )}
                {shouldShowAssistantCopyControl && (
                  <MessageSpeakControl content={assistantCopyContent} />
                )}
                {/* Which model actually answered, as the provider recorded it
                    on this row. Provenance rather than an affordance, so unlike
                    copy and speak it is not gated on the copy control, and an
                    exported transcript keeps it wherever the footer renders. */}
                <MessageModelLabel model={message.model} />
                {onForkFromMessage && turnAnchorMessage?.transcriptAnchorId && isTurnFinalAssistant && (() => {
                  // This turn's copy is on its way to a new session; the row
                  // shows the wait instead of looking silently dead.
                  const isForking = forkingAnchorId === turnAnchorMessage.transcriptAnchorId;
                  return (
                    <button
                      type="button"
                      onClick={() => onForkFromMessage(turnAnchorMessage)}
                      disabled={isForking}
                      title={isForking
                        ? t('message.forking', { defaultValue: 'Forking…' })
                        : t('message.forkFromHere', { defaultValue: 'Fork from here' })}
                      aria-label={isForking
                        ? t('message.forking', { defaultValue: 'Forking…' })
                        : t('message.forkFromHere', { defaultValue: 'Fork from here' })}
                      aria-busy={isForking || undefined}
                      className="flex items-center gap-1 rounded px-1.5 py-1 text-xs opacity-70 transition-opacity focus-visible:opacity-100 enabled:hover:bg-muted enabled:hover:opacity-100 disabled:cursor-wait disabled:opacity-70"
                    >
                      {isForking
                        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        : <GitBranchIcon className="h-3.5 w-3.5" />}
                      <span>{isForking
                        ? t('message.forking', { defaultValue: 'Forking…' })
                        : t('message.fork', { defaultValue: 'Fork' })}</span>
                    </button>
                  );
                })()}
                {(!isGrouped || isTurnFinalAssistant) && <span>{formattedTime}</span>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export default MessageComponent;
