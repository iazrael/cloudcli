import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Copy, Check } from 'lucide-react';

import { cn, copyTextToClipboard } from '@/shared/utils';
import { ToolStatusBadge } from '@/modules/chat/tools/ToolStatusBadge';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import type { ToolStatus } from '@/shared/types';

type BashCommandDisplayProps = {
  command: string;
  description?: string;
  /** Combined stdout/stderr from the tool result (empty while running). */
  output?: string;
  isError?: boolean;
  status?: ToolStatus;
  defaultOpen?: boolean;
};

/**
 * Codex-in-VSCode style command row: a compact, single-line command with a
 * chevron on the left. When the command produced output, the row becomes a
 * dropdown that expands to reveal the output inline. Theme-integrated surfaces
 * keep it clean in both light and dark mode; consecutive commands stack tightly
 * into a clean list.
 *
 * Rendered by chat's ToolRenderer for shell tools (Bash and friends).
 */
export const BashCommandDisplay: React.FC<BashCommandDisplayProps> = ({
  command,
  description,
  output,
  isError = false,
  status,
  defaultOpen = false,
}) => {
  const { t } = useTranslation();
  const trimmedOutput = (output || '').replace(/\s+$/, '');
  const hasOutput = trimmedOutput.length > 0;
  const outputLineCount = hasOutput ? trimmedOutput.split('\n').length : 0;
  const isRunning = status === 'running';
  // In an exported document there is no JavaScript to raise `openState`, so
  // the row renders as a native <details> the reader can still fold. Only a
  // failure starts expanded — it is usually the thing being hunted for.
  const isExporting = useIsExportingTranscript();
  const [openState, setOpen] = useState(false);
  const open = openState || (isExporting && isError);
  const [copied, setCopied] = useState(false);

  // Output often arrives after this component first mounts, so apply the
  // auto-open intent once when there is finally something to show. After that
  // the user is in control of the toggle.
  const autoAppliedRef = useRef(false);
  useEffect(() => {
    if (!autoAppliedRef.current && hasOutput && defaultOpen) {
      autoAppliedRef.current = true;
      setOpen(true);
    }
  }, [hasOutput, defaultOpen]);

  const toggle = () => {
    if (hasOutput) {
      setOpen((prev) => !prev);
    }
  };

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    const didCopy = await copyTextToClipboard(command);
    if (!didCopy) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const headerContent = (
    <>
      <ChevronRight
        className={cn(
          'h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/70 transition-transform duration-200',
          open && 'rotate-90',
          !hasOutput && 'opacity-0',
        )}
      />
      <span className="flex-shrink-0 select-none font-mono text-xs font-semibold text-emerald-500 dark:text-emerald-400">
        $
      </span>
      {/* Not a <code> tag: the global `.chat-message code` rule forces
          `white-space: pre-wrap !important`, which would defeat `truncate`
          and render collapsed multi-line commands in full. */}
      <span
        className={cn(
          'min-w-0 flex-1 font-mono text-xs text-foreground',
          open ? 'whitespace-pre-wrap break-all' : 'truncate',
        )}
      >
        {/* Arguments stream in after the card is announced, so a running row
            can briefly have no command text yet. */}
        {command || (isRunning ? '…' : '')}
      </span>

      {isRunning && (
        <span className="h-2.5 w-2.5 flex-shrink-0 animate-spin rounded-full border-[1.5px] border-muted-foreground/30 border-t-emerald-400" />
      )}
      {status && status !== 'running' && <ToolStatusBadge status={status} className="flex-shrink-0" />}
      {!open && hasOutput && !isRunning && (
        <span className="flex-shrink-0 text-[10px] tabular-nums text-muted-foreground/70 transition-opacity group-hover/cmd:opacity-0">
          {outputLineCount} {outputLineCount === 1 ? 'line' : 'lines'}
        </span>
      )}

      {!isExporting && (
        <button
          onClick={handleCopy}
          onKeyDown={(event) => event.stopPropagation()}
          className="flex-shrink-0 rounded p-0.5 text-muted-foreground/60 opacity-0 transition-all hover:bg-foreground/10 hover:text-foreground focus:opacity-100 group-hover/cmd:opacity-100"
          title={t('chat:misc.copyCommand')}
          aria-label={t('chat:misc.copyCommand')}
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      )}
    </>
  );

  const outputContent = hasOutput && (
    <div className="settings-content-enter border-t border-border/50 bg-background/50">
      {description && (
        <div className="px-3 pt-2 text-[11px] italic text-muted-foreground/70">{description}</div>
      )}
      <pre
        className={cn(
          'max-h-80 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs leading-relaxed',
          isError ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground',
        )}
      >
        {trimmedOutput}
      </pre>
    </div>
  );

  if (isExporting) {
    return (
      <details
        open={isError}
        className={cn(
          'group/cmd overflow-hidden rounded-lg border bg-muted/40 backdrop-blur-sm transition-all duration-200',
          isError ? 'border-red-500/30' : 'border-border/60',
        )}
      >
        <summary className="flex items-center gap-2 px-2.5 py-1.5">
          {headerContent}
        </summary>
        {description && (
          <div className="px-3 pt-2 text-[11px] italic text-muted-foreground/70">{description}</div>
        )}
        {outputContent}
      </details>
    );
  }

  return (
    <div
      className={cn(
        'group/cmd overflow-hidden rounded-lg border bg-muted/40 backdrop-blur-sm transition-all duration-200',
        isError ? 'border-red-500/30' : 'border-border/60',
        hasOutput && !open && 'hover:border-border hover:bg-muted/60',
        open && 'bg-muted/50 shadow-sm',
      )}
    >
      {/* Command header — clickable when there is output to expand */}
      <div
        role={hasOutput ? 'button' : undefined}
        tabIndex={hasOutput ? 0 : undefined}
        aria-expanded={hasOutput ? open : undefined}
        onClick={toggle}
        onKeyDown={(event) => {
          if (hasOutput && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            toggle();
          }
        }}
        className={cn(
          'flex items-center gap-2 px-2.5 py-1.5 outline-none',
          hasOutput && 'cursor-pointer focus-visible:ring-1 focus-visible:ring-ring',
        )}
      >
        {headerContent}
      </div>

      {description && !open && (
        <div className="truncate px-2.5 pb-1.5 pl-[2.4rem] text-[11px] italic text-muted-foreground/70">
          {description}
        </div>
      )}

      {/* Expanded output */}
      {open && outputContent}
    </div>
  );
};
