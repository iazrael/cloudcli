import { memo, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { BotMemoryToolEntry, ChatMessage, DiffLine, Project, Provider } from '@/shared/types';
import type { ToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { canonicalToolName, getToolConfig, isCommandTool, isFilePreviewTool, pickCommandField, pickEditSides, pickWriteContent, unwrapNestedCommand } from '@/modules/chat/tools';
import { summarizeManagedMcpToolInput } from '@/modules/chat/tools/configs/managedMcpTools';
import { formatToolDisplayName, getMcpExecHint } from '@/modules/chat/tools/configs/toolConfigs';
import LLMProviderLogo from '@/shared/ui/LLMProviderLogo';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { BotReplyAvatarHeader } from '@/modules/chat/transcript/BotMemoryToolsBadge';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';

type ToolGroupContainerProps = {
  group: ToolGroupItem;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  getMessageKey: (message: ChatMessage) => string;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: Provider | string;
  /** Read-only Bot memory/knowledge lookups executed during this turn, rendered beside the Bot avatar header. */
  botMemoryEntries?: readonly BotMemoryToolEntry[];
}

function parseToolInput(toolInput: unknown): unknown {
  if (typeof toolInput !== 'string') {
    return toolInput;
  }

  try {
    return JSON.parse(toolInput);
  } catch {
    return toolInput;
  }
}

function cleanCommandPreview(cmd: string): string {
  const unwrapped = cmd.replace(/^(?:\/bin\/(?:zsh|bash|sh)\s+-lc?\s+['"])([\s\S]*)(?:['"])$/, '$1');
  const firstLine = unwrapped.trim().split('\n')[0] || '';
  return firstLine.trim();
}

function getToolInputPreview(
  message: ChatMessage,
  translate: (key: string, options?: Record<string, unknown>) => string,
): string {
  const toolName = message.toolName || 'UnknownTool';
  const parsedInput = parseToolInput(message.toolInput) as any;

  // An MCP script runner previews the code it runs — the same mental model as
  // a Bash row's `$ command` — instead of a list of parameter names.
  const execHint = getMcpExecHint(toolName);
  if (execHint) {
    const code = String(parsedInput?.code ?? parsedInput?.script ?? '');
    const firstLine = code.split('\n').map((line: string) => line.trim()).find(Boolean) ?? '';
    if (firstLine) {
      return `${execHint} ${firstLine}`;
    }
  }

  const managedSummary = summarizeManagedMcpToolInput(toolName, parsedInput, translate);
  if (managedSummary) {
    return managedSummary;
  }

  const config = getToolConfig(toolName).input;
  const title = typeof config.title === 'function' ? config.title(parsedInput) : config.title;
  const value = config.getValue?.(parsedInput);
  const raw = String(value || title || message.displayText || message.content || '').trim();

  if (isCommandTool(toolName)) {
    const cmd = unwrapNestedCommand(String(pickCommandField(parsedInput) || raw));
    return cleanCommandPreview(cmd);
  }

  if (isFilePreviewTool(toolName) && raw) {
    return raw.split('/').pop() || raw;
  }

  return raw;
}

function getToolGroupIcon(icon: string | undefined, toolName: string): React.ReactNode {
  if (icon === 'terminal' || isCommandTool(toolName)) {
    return '$';
  }
  const canonical = canonicalToolName(toolName);
  if (canonical === 'Read') {
    return (
      <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
      </svg>
    );
  }
  if (canonical === 'Edit') {
    return (
      <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
      </svg>
    );
  }
  if (canonical === 'Write') {
    return (
      <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
      </svg>
    );
  }
  if (canonical === 'Grep' || canonical === 'Glob') {
    return (
      <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
      </svg>
    );
  }
  if (canonical === 'LS') {
    return (
      <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
      </svg>
    );
  }
  if (['manage_task', 'TaskCreate', 'TaskUpdate'].includes(toolName)) {
    return (
      <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
      </svg>
    );
  }

  return icon || toolName.slice(0, 1).toUpperCase();
}

export default memo(function ToolGroupContainer({
  group,
  prevMessage,
  createDiff,
  getMessageKey,
  onFileOpen,
  showRawParameters,
  showThinking,
  selectedProject,
  provider,
  botMemoryEntries,
}: ToolGroupContainerProps) {
  const { t } = useTranslation();
  const hasError = useMemo(() => {
    return group.messages.some((m) => Boolean(m.toolResult?.isError));
  }, [group.messages]);

  const diffStats = useMemo(() => {
    const groupTool = canonicalToolName(group.toolName);
    if (groupTool !== 'Edit' && groupTool !== 'Write') return null;
    let added = 0;
    let removed = 0;
    for (const msg of group.messages) {
      const parsed = parseToolInput(msg.toolInput) as any;
      const { oldContent: oldStr, newContent: newStr } = groupTool === 'Write'
        ? { oldContent: '', newContent: pickWriteContent(parsed) }
        : pickEditSides(parsed);
      if (oldStr || newStr) {
        const lines = createDiff ? createDiff(oldStr, newStr) : [];
        for (const line of lines) {
          if (line.type === 'added') added += 1;
          else if (line.type === 'removed') removed += 1;
        }
      }
    }
    return added > 0 || removed > 0 ? { added, removed } : null;
  }, [group.messages, group.toolName, createDiff]);

  // Group details open only on explicit user action; failure stays visible in
  // the red border and Failed badge without dumping every tool row onscreen.
  const [isExpanded, setIsExpanded] = useState(false);
  // A statically rendered document has no JavaScript: the group becomes a
  // native <details> the reader can still fold. It starts collapsed — a
  // document that auto-expanded every group buries the conversation — except
  // for failures, which are usually exactly what the reader is hunting for.
  const isExporting = useIsExportingTranscript();
  const config = getToolConfig(group.toolName).input;
  const label = config.label || formatToolDisplayName(group.toolName, t);
  const borderClass = hasError
    ? 'border-destructive'
    : config.colorScheme?.border || 'border-border';
  const iconClass = hasError
    ? 'text-destructive'
    : config.colorScheme?.icon || 'text-muted-foreground';
  const icon = getToolGroupIcon(config.icon, group.toolName);

  const preview = useMemo(() => {
    const visiblePreviews = group.messages
      .slice(0, 2)
      .map((message) => getToolInputPreview(message, t))
      .filter(Boolean);

    const extraCount = group.messages.length - visiblePreviews.length;
    const previewText = visiblePreviews.join(', ');

    if (!previewText) {
      return extraCount > 0 ? `+${extraCount} more` : '';
    }

    return extraCount > 0 ? `${previewText}, +${extraCount} more` : previewText;
  }, [group.messages, t]);

  const firstMessage = group.messages[0];
  const isGrouped = Boolean(
    prevMessage &&
    prevMessage.type === firstMessage?.type &&
    (prevMessage.type === 'assistant' ||
      prevMessage.type === 'user' ||
      prevMessage.type === 'error')
  );

  const expanded = isExporting ? hasError : isExpanded;

  const headerContent = (
    <>
      <ChevronRight
        className={`h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-90' : ''}`}
        aria-hidden
      />
      <span className={`${iconClass} flex h-5 w-5 flex-shrink-0 items-center justify-center rounded bg-background/80 text-xs font-medium`}>
        {icon}
      </span>
      <span className="min-w-0 flex-shrink-0 text-xs font-medium text-foreground">{label}</span>
      <span className="flex-shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
        x{group.messages.length}
      </span>
      {hasError && (
        <span className="flex-shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
          Failed
        </span>
      )}
      {diffStats && (
        <span className="flex flex-shrink-0 items-center gap-1 font-mono text-[10px] font-semibold leading-none">
          {diffStats.added > 0 && (
            <span className="text-emerald-600 dark:text-emerald-400">+{diffStats.added}</span>
          )}
          {diffStats.removed > 0 && (
            <span className="text-rose-600 dark:text-rose-400">-{diffStats.removed}</span>
          )}
        </span>
      )}
      {preview && (
        <>
          <span className="text-[10px] text-muted-foreground/40">/</span>
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{preview}</span>
        </>
      )}
    </>
  );

  const bodyContent = (
    <div className="mt-2 space-y-3 sm:space-y-4">
      {group.messages.map((message, index) => (
        <MessageComponent
          key={getMessageKey(message)}
          message={message}
          // Only `type` is consumed for grouping; the first row groups
          // with itself instead of a per-render throwaway object, so
          // the memo comparison holds.
          prevMessage={index > 0 ? group.messages[index - 1] : message}
          createDiff={createDiff}
          onFileOpen={onFileOpen}
          showRawParameters={showRawParameters}
          showThinking={showThinking}
          selectedProject={selectedProject}
          provider={provider}
        />
      ))}
    </div>
  );

  if (isExporting) {
    return (
      <div className={`chat-message tool ${isGrouped ? 'grouped' : ''} px-3 sm:px-0`} data-message-timestamp={group.timestamp || undefined}>
        <div className="w-full">
          {!isGrouped && (
            <BotReplyAvatarHeader
              avatar={
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
                  <LLMProviderLogo provider={provider} className="h-full w-full" />
                </div>
              }
              label={getProviderDisplayName(provider)}
              memoryEntries={botMemoryEntries}
              isExporting
            />
          )}
          <details open={hasError}>
            <summary
              className={`group flex w-full items-center gap-2 border-l-2 ${borderClass} rounded-r-md bg-muted/25 px-3 py-2 text-left dark:bg-muted/10`}
            >
              {headerContent}
            </summary>
            {bodyContent}
          </details>
        </div>
      </div>
    );
  }

  return (
    <div className={`chat-message tool ${isGrouped ? 'grouped' : ''} px-3 sm:px-0`} data-message-timestamp={group.timestamp || undefined}>
      <div className="w-full">
        {!isGrouped && (
          <BotReplyAvatarHeader
            avatar={
              <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-foreground">
                <LLMProviderLogo provider={provider} className="h-full w-full" />
              </div>
            }
            label={getProviderDisplayName(provider)}
            memoryEntries={botMemoryEntries}
          />
        )}

        <button
          type="button"
          className={`group flex w-full items-center gap-2 border-l-2 ${borderClass} rounded-r-md bg-muted/25 px-3 py-2 text-left transition-colors hover:bg-muted/40 dark:bg-muted/10 dark:hover:bg-muted/20`}
          onClick={() => setIsExpanded((current) => !current)}
          aria-expanded={isExpanded}
        >
          {headerContent}
        </button>

        {isExpanded && bodyContent}
      </div>
    </div>
  );
});
