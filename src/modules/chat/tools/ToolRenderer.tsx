import React, { memo, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { BotProfileProposalCard } from '@/modules/bots';
import { useBotProposalActions } from '@/modules/chat/context/BotProposalActionsContext';
import { PluginToolRenderer, findToolRendererPlugin, useOptionalPlugins } from '@/modules/plugins';
import type { DiffLine, Project,ToolStatus } from '@/shared/types';
import { isBotProfileProposalTool, isScheduledTaskCreation, resolveMcpToolPresentation, unwrapAntigravityMcpCall, unwrapBotProfileProposalInput } from '@/modules/chat/tools/configs/managedMcpTools';
import { extractToolResultText, formatToolDisplayName, getMcpExecHint, getToolConfig, shouldHideToolResult } from '@/modules/chat/tools/configs/toolConfigs';
import { ScheduledTaskReceipt } from '@/modules/chat/tools/ScheduledTaskReceipt';
import { OneLineDisplay } from '@/modules/chat/tools/OneLineDisplay';
import { BashCommandDisplay } from '@/modules/chat/tools/BashCommandDisplay';
import { BashEditDiff } from '@/modules/chat/tools/BashEditDiff';
import { CollapsibleDisplay } from '@/modules/chat/tools/CollapsibleDisplay';
import { ToolDiffViewer } from '@/modules/chat/tools/ToolDiffViewer';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { FileListContent } from '@/modules/chat/tools/ContentRenderers/FileListContent';
import { TodoListContent } from '@/modules/chat/tools/ContentRenderers/TodoListContent';
import { TaskListContent } from '@/modules/chat/tools/ContentRenderers/TaskListContent';
import { BackgroundTasksContent } from '@/modules/chat/tools/ContentRenderers/BackgroundTasksContent';
import { TextContent } from '@/modules/chat/tools/ContentRenderers/TextContent';
import { QuestionAnswerContent } from '@/modules/chat/tools/ContentRenderers/QuestionAnswerContent';
import { PlanDisplay } from '@/modules/chat/tools/PlanDisplay';
import { ToolStatusBadge } from '@/modules/chat/tools/ToolStatusBadge';
import { DiffStatsBadge } from '@/modules/chat/tools/DiffStatsBadge';
import { parseToolPayload, summarizeDiff } from '@/modules/chat/utils/messageTransforms';
import { getToolDisplayCategory, isCommandTool, isEditTool, pickCommandField, unwrapNestedCommand } from '@/modules/chat/tools/toolTaxonomy';
import { foldAnswersIntoQuestionInput } from '@/modules/chat/tools/utils/questionAnswers';

type ToolRendererProps = {
  toolName: string;
  toolInput: any;
  toolResult?: any;
  toolId?: string;
  mode: 'input' | 'result';
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  createDiff?: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
  showRawParameters?: boolean;
  rawToolInput?: string;
  /** Lifecycle the provider reported, when it reports one. Overrides the result-based inference. */
  toolStatus?: string;
  /** Set on the host rendering a plugin falls back to, so it does not recurse into the plugin again. */
  disablePluginRenderer?: boolean;
};

// Exact denial messages from the Claude runtime adapter — other providers can't reliably signal denial
const CLAUDE_DENIAL_MESSAGES = [
  'user denied tool use',
  'tool disallowed by settings',
  'permission request timed out',
  'permission request cancelled',
];

function deriveToolStatus(toolResult: any, reportedStatus?: string): ToolStatus {
  // Codex reports a command's lifecycle directly, so a row can show as running
  // while its output is still streaming in rather than only once it finishes.
  if (reportedStatus === 'in_progress') return 'running';
  if (reportedStatus === 'failed') return 'error';
  if (!toolResult) return 'running';
  if (toolResult.isError) {
    const content = String(toolResult.content || '').toLowerCase().trim();
    if (CLAUDE_DENIAL_MESSAGES.some((msg) => content.includes(msg))) {
      return 'denied';
    }
    return 'error';
  }
  return 'completed';
}

/**
 * Main tool renderer router
 * Routes to OneLineDisplay or CollapsibleDisplay based on tool config
 *
 * Rendered by chat's MessageComponent for every tool call and tool result in
 * the transcript; it is the single entry point for tool presentation.
 */
export const ToolRenderer: React.FC<ToolRendererProps> = memo(({
  toolName,
  toolInput,
  toolResult,
  toolId,
  mode,
  onFileOpen,
  createDiff,
  selectedProject,
  showRawParameters = false,
  rawToolInput,
  toolStatus: reportedStatus,
  disablePluginRenderer = false,
}) => {
  // Ported from upstream #1862: a plugin whose manifest lists this tool in
  // `toolRenderers` draws one row covering both the call and its result.
  const { t } = useTranslation();
  const botProposalActions = useBotProposalActions();
  const plugins = useOptionalPlugins();
  const rendererPlugin = useMemo(
    () => (disablePluginRenderer || botProposalActions.readOnly ? null : findToolRendererPlugin(plugins, toolName)),
    [disablePluginRenderer, botProposalActions.readOnly, plugins, toolName],
  );

  // These derivations sit above the plugin early return so the hook order is
  // stable across renders: a plugin renderer attaching or detaching between
  // renders must not change which hooks this component calls.
  const config = getToolConfig(toolName);
  const displayConfig: any = mode === 'input' ? config.input : config.result;

  const parsedData = useMemo(
    () => parseToolPayload(mode === 'input' ? toolInput : toolResult),
    [mode, toolInput, toolResult],
  );

  const mcpPresentation = useMemo(
    () => resolveMcpToolPresentation(toolName, mode === 'input' ? parsedData : undefined, t),
    [toolName, mode, parsedData, t],
  );

  const unwrappedAgyMcp = useMemo(
    () => (mode === 'input' ? unwrapAntigravityMcpCall(toolName, parsedData) : null),
    [mode, toolName, parsedData],
  );

  // Namespaced MCP ids are unreadable as-is; managed CloudCLI MCP tools resolve
  // to localized human-readable titles while lookups keep using the real tool id.
  const displayName = mcpPresentation.isManaged
    ? mcpPresentation.title
    : unwrappedAgyMcp
      ? (unwrappedAgyMcp.tool || unwrappedAgyMcp.server || 'MCP')
      : formatToolDisplayName(toolName, t);

  // The engine states the user's AskUserQuestion picks in the result's
  // acknowledgement prose; the structured answers only land when the transcript
  // is persisted. History rows arrive pre-folded, so only a live turn's card
  // hits the fold — without it the card shows Skipped for the whole run even
  // though the answer went through.
  const questionInput = useMemo(
    () => (displayConfig?.contentType === 'question-answer'
      ? foldAnswersIntoQuestionInput(parsedData, toolResult)
      : parsedData),
    [displayConfig?.contentType, parsedData, toolResult],
  );

  // Only derive and show status badge on input renders
  const toolStatus = useMemo(
    () => mode === 'input' ? deriveToolStatus(toolResult, reportedStatus) : undefined,
    [mode, toolResult, reportedStatus],
  );

  const handleAction = useCallback(() => {
    if (displayConfig?.action === 'open-file' && onFileOpen) {
      const value = displayConfig.getValue?.(parsedData) || '';
      onFileOpen(value);
    }
  }, [displayConfig, parsedData, onFileOpen]);

  if (rendererPlugin) {
    if (mode === 'result') return null;
    const hostProps = {
      toolName, toolInput, toolResult, toolId, onFileOpen, createDiff, selectedProject, showRawParameters, rawToolInput,
      toolStatus: reportedStatus, disablePluginRenderer: true,
    };
    return (
      <PluginToolRenderer
        plugin={rendererPlugin}
        toolName={toolName}
        toolId={toolId}
        toolInput={parseToolPayload(toolInput)}
        toolResult={toolResult}
        status={(deriveToolStatus(toolResult, reportedStatus))}
        selectedProject={selectedProject}
        fallback={(
          <>
            <ToolRenderer {...hostProps} mode="input" />
            {toolResult && <ToolRenderer {...hostProps} mode="result" />}
          </>
        )}
      />
    );
  }

  if (!displayConfig) return null;

  if (mode === 'input' && toolResult && toolStatus !== 'running' && isScheduledTaskCreation(toolName, parsedData)) {
    return (
      <ScheduledTaskReceipt
        result={toolResult}
        failed={toolStatus === 'error' || toolStatus === 'denied'}
        onViewTasks={botProposalActions.onViewTasks}
      />
    );
  }

  // Render `bot_profile_propose` (direct or via Antigravity `call_mcp_tool`) as an
  // inline approval card so users review and apply persona drafts with one tap.
  if (
    mode === 'input'
    && !botProposalActions.readOnly
    && isBotProfileProposalTool(toolName, parsedData)
  ) {
    return (
      <BotProfileProposalCard
        toolInput={unwrapBotProfileProposalInput(toolName, parsedData)}
        toolResult={toolResult}
        fallbackBotId={botProposalActions.activeBotId}
        appliedProposalIds={botProposalActions.appliedProposalIds}
        onApplied={botProposalActions.onApplied}
        currentBotSoulPrompt={botProposalActions.activeBotSoulPrompt}
        isPending={toolStatus === 'running'}
        onContinueTuning={botProposalActions.onContinueTuning}
        onClearContext={botProposalActions.onClearContext}
        onStartNewSession={botProposalActions.onStartNewSession}
      />
    );
  }

  // Bash / run_command / exec / command_execution renders as a Codex-style command row: the command on a single line with
  // a chevron that expands to show the output inline. The combined view lives on
  // the input render; the separate result section is suppressed in MessageComponent.
  if (isCommandTool(toolName) && mode === 'input') {
    const command = unwrapNestedCommand(
      typeof parsedData === 'object' && parsedData !== null
        ? pickCommandField(parsedData)
        : typeof toolInput === 'string'
          ? toolInput
          : typeof rawToolInput === 'string'
            ? rawToolInput
            : '',
      rawToolInput,
    );

    const description = typeof parsedData === 'object' && parsedData !== null
      ? String((parsedData as Record<string, unknown>).description || (parsedData as Record<string, unknown>).toolAction || (parsedData as Record<string, unknown>).toolSummary || '')
      : undefined;
    const output = typeof toolResult?.content === 'string'
      ? toolResult.content
      : toolResult?.content != null
        ? String(toolResult.content)
        : '';
    return (
      <>
        <BashCommandDisplay
          command={command}
          description={description}
          output={output}
          isError={Boolean(toolResult?.isError)}
          status={toolStatus !== 'completed' ? toolStatus : undefined}
          // Commands stay collapsed by default — including failures; the status
          // badge marks errors and the output expands via the chevron.
          defaultOpen={false}
        />
        <BashEditDiff
          toolUseResult={toolResult?.toolUseResult}
          onFileOpen={onFileOpen}
          projectRoot={selectedProject?.fullPath}
        />
      </>
    );
  }

  if (displayConfig.type === 'one-line') {
    const value = displayConfig.getValue?.(parsedData) || '';
    const secondary = displayConfig.getSecondary?.(parsedData);

    return (
      <OneLineDisplay
        toolName={displayName}
        toolResult={toolResult}
        toolId={toolId}
        icon={displayConfig.icon}
        label={displayConfig.label}
        value={value}
        secondary={secondary}
        action={displayConfig.action}
        onAction={handleAction}
        style={displayConfig.style}
        wrapText={displayConfig.wrapText}
        colorScheme={displayConfig.colorScheme}
        resultId={mode === 'input' ? `tool-result-${toolId}` : undefined}
        status={toolStatus !== 'completed' ? toolStatus : undefined}
      />
    );
  }

  if (displayConfig.type === 'plan') {
    const title = typeof displayConfig.title === 'function'
      ? displayConfig.title(parsedData)
      : displayConfig.title || 'Plan';

    const contentProps = displayConfig.getContentProps?.(parsedData, {
      selectedProject,
      createDiff,
      onFileOpen
    }) || {};

    const isStreaming = mode === 'input' && !toolResult;

    return (
      <PlanDisplay
        title={title}
        content={contentProps.content || ''}
        defaultOpen={displayConfig.defaultOpen ?? false}
        isStreaming={isStreaming}
        showRawParameters={mode === 'input' && showRawParameters}
        rawContent={rawToolInput}
        toolName={toolName}
        toolId={toolId}
      />
    );
  }

  if (displayConfig.type === 'collapsible') {
    const execHint = getMcpExecHint(toolName);
    // The question card's title and content both read the answers, which the
    // fold above derives from the live result.
    let title = mode === 'input' && mcpPresentation.isManaged && mcpPresentation.inputSummary
      ? mcpPresentation.inputSummary
      : typeof displayConfig.title === 'function'
        ? displayConfig.title(questionInput)
        : displayConfig.title || 'Details';

    // An MCP script runner leads with the code it is about to execute — the
    // same mental model as a Bash row's `$ command` — instead of a list of
    // parameter names.
    if (execHint && mode === 'input') {
      const code = typeof parsedData === 'object' && parsedData !== null
        ? String((parsedData as Record<string, unknown>).code ?? (parsedData as Record<string, unknown>).script ?? '')
        : typeof parsedData === 'string'
          ? parsedData
          : '';
      const firstLine = code.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
      if (firstLine) {
        title = `${execHint} ${firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine}`;
      }
    }

    const defaultOpen = displayConfig.defaultOpen !== undefined
      ? displayConfig.defaultOpen
      : false;

    const contentProps = displayConfig.getContentProps?.(questionInput, {
      toolName,
      selectedProject,
      createDiff,
      onFileOpen
    }) || {};

    let contentComponent: React.ReactNode = null;

    switch (displayConfig.contentType) {
      case 'diff':
        if (createDiff) {
          contentComponent = (
            <ToolDiffViewer
              {...contentProps}
              createDiff={createDiff}
              onFileClick={() => onFileOpen?.(contentProps.filePath)}
            />
          );
        }
        break;

      case 'markdown':
        contentComponent = <MarkdownContent content={contentProps.content || ''} />;
        break;

      case 'file-list':
        contentComponent = (
          <FileListContent
            files={contentProps.files || []}
            onFileClick={onFileOpen}
            title={contentProps.title}
          />
        );
        break;

      case 'todo-list':
        if (contentProps.todos?.length > 0) {
          contentComponent = (
            <TodoListContent
              todos={contentProps.todos}
              isResult={contentProps.isResult}
            />
          );
        } else if (contentProps.content) {
          contentComponent = <TextContent content={contentProps.content} format={contentProps.format} />;
        }
        break;

      case 'task':
        contentComponent = <TaskListContent content={contentProps.content || ''} />;
        break;

      case 'background-tasks':
        contentComponent = <BackgroundTasksContent content={contentProps.content || ''} />;
        break;

      case 'question-answer':
        // `toolStatus` is only derived on input renders; while it is still
        // running nobody has answered yet, so the card must not say Skipped.
        contentComponent = (
          <QuestionAnswerContent
            questions={contentProps.questions || []}
            answers={contentProps.answers || {}}
            pending={toolStatus === 'running'}
          />
        );
        break;

      case 'text':
        contentComponent = (
          <TextContent
            content={contentProps.content || ''}
            format={contentProps.format || 'plain'}
          />
        );
        break;

      case 'success-message': {
        const msg = displayConfig.getMessage?.(parsedData) || 'Success';
        contentComponent = (
          <div className="flex items-center gap-1.5 text-xs text-green-600 dark:text-green-400">
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
            {msg}
          </div>
        );
        break;
      }
    }

    const isEditOrWrite = isEditTool(toolName);
    // A snapshot with no content on either side (codex live file_change rows
    // carry empty strings until the rollout row lands) would make the editor
    // skip the disk read and render a blank document; open the file plainly then.
    const hasContentSnapshot = Boolean(contentProps.oldContent || contentProps.newContent);
    const handleTitleClick = isEditOrWrite && contentProps.filePath && onFileOpen
      ? hasContentSnapshot
        ? () => onFileOpen(contentProps.filePath, {
            old_string: contentProps.oldContent,
            new_string: contentProps.newContent
          })
        : () => onFileOpen(contentProps.filePath)
      : undefined;

    // Not memoized on purpose: `createDiff` is the session's cached calculator,
    // so this is a Map hit on the same key ToolDiffViewer is about to use.
    const diffStats = displayConfig.contentType === 'diff'
      && createDiff
      && typeof contentProps.oldContent === 'string'
      && typeof contentProps.newContent === 'string'
      ? summarizeDiff(createDiff(contentProps.oldContent, contentProps.newContent))
      : null;

    const statusBadge = toolStatus && toolStatus !== 'completed'
      ? <ToolStatusBadge status={toolStatus} />
      : null;
    const statsBadge = diffStats ? <DiffStatsBadge stats={diffStats} /> : null;
    // The header is sticky while the section is open, so the counts stay
    // visible over a long diff rather than scrolling away with it.
    const badgeElement = statusBadge || statsBadge
      ? (
        <span className="inline-flex items-center gap-1.5">
          {statsBadge}
          {statusBadge}
        </span>
      )
      : undefined;

    // Combined view: the flattened output rides inside the input render so one
    // tool call stays one row; the separate result render is skipped upstream.
    const inlineOutput = mode === 'input' && toolResult && !toolResult.isError && !shouldHideToolResult(toolName, toolResult, toolInput)
      ? extractToolResultText(toolResult, toolName)
      : undefined;

    const mcpTooltipTarget = mcpPresentation.rawToolName || toolName;
    const mcpIcon = mcpPresentation.isMcp
      ? (
        <span
          title={mcpPresentation.serverLabel ? `${mcpPresentation.serverLabel} (${mcpTooltipTarget})` : mcpTooltipTarget}
          className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded bg-muted text-[9px] font-semibold text-muted-foreground"
        >
          M
        </span>
      )
      : undefined;

    return (
      <CollapsibleDisplay
        toolName={displayName}
        toolId={toolId}
        title={title}
        defaultOpen={defaultOpen}
        onTitleClick={handleTitleClick}
        badge={badgeElement}
        icon={mcpIcon}
        inlineOutput={inlineOutput}
        showRawParameters={mode === 'input' && showRawParameters}
        rawContent={rawToolInput}
        toolCategory={getToolDisplayCategory(toolName)}
      >
        {contentComponent}
      </CollapsibleDisplay>
    );
  }

  return null;
});

ToolRenderer.displayName = 'ToolRenderer';
