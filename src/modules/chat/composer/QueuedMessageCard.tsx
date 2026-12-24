import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, PencilIcon, XIcon, Zap } from 'lucide-react';

type QueuedMessageCardProps = {
  content: string;
  permissionMode?: string;
  attachmentCount?: number;
  onEdit: () => void;
  onDelete: () => void;
  onForceSend?: () => void;
  isWaitingForBackgroundTasks?: boolean;
};

/**
 * Rendered by chat's ChatComposer to show the message queued for a busy
 * session, with edit, delete, and force-send actions before it is auto-sent.
 */
export default function QueuedMessageCard({
  content,
  permissionMode,
  attachmentCount = 0,
  onEdit,
  onDelete,
  onForceSend,
  isWaitingForBackgroundTasks = false,
}: QueuedMessageCardProps) {
  const { t } = useTranslation('chat');

  // The card sits above the composer on small screens, so the queued text
  // starts as a two-line preview and only expands on demand; the permission
  // note is folded with the same state so it costs no height while collapsed.
  const [collapsed, setCollapsed] = useState(true);
  // Whether the text actually overflows the collapsed preview; short messages
  // hide the toggle instead of rendering a dead control. A permission note
  // keeps the toggle alive even for short text — the note is folded away and
  // this button is the only way to reveal it.
  const [clippable, setClippable] = useState(false);
  const contentRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    // scrollHeight reports the full text height even while line-clamped or
    // scroll-clipped, so one comparison works for both states.
    setClippable(el.scrollHeight > el.clientHeight + 1);
  }, [content, collapsed]);

  const toggleLabel = collapsed
    ? t('input.queue.expand', { defaultValue: 'Show all' })
    : t('input.queue.collapse', { defaultValue: 'Collapse' });

  return (
    <div className="settings-content-enter mx-auto mb-2 chat-content-width rounded-xl rounded-t-none border border-dashed border-primary/25 bg-primary/[0.04] px-3 py-2">
      {/*
        Mobile: content and actions stack (the action row drops below the text so
        the header and preview keep the full width instead of feeding the buttons);
        sm+: side by side.
      */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-2.5">
        <span className="hidden h-1.5 w-1.5 shrink-0 rounded-full bg-primary/60 sm:mt-1.5 sm:block" aria-hidden />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-primary/70">
            <span className="whitespace-nowrap">{t('input.queue.label', { defaultValue: 'Queued' })}</span>
            <span className="normal-case text-muted-foreground/60">
              ·{' '}
              {isWaitingForBackgroundTasks
                ? t('input.queue.willSendAfterBackground', {
                    defaultValue: '后台任务完成后将自动发送',
                  })
                : t('input.queue.willSend', { defaultValue: 'Will send when this finishes' })}
            </span>
            {(clippable || permissionMode) && (
              <button
                type="button"
                onClick={() => setCollapsed((value) => !value)}
                aria-expanded={!collapsed}
                aria-label={toggleLabel}
                title={toggleLabel}
                className="ml-auto inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
              >
                {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>
          <p
            ref={contentRef}
            tabIndex={0}
            className={`mt-0.5 rounded-sm text-sm text-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              // 7.5rem = 6 × text-sm's 1.25rem line height, so the expanded cap
              // lands on a line boundary instead of slicing the last line in half.
              collapsed ? 'line-clamp-2' : 'max-h-[7.5rem] overflow-y-auto'
            } whitespace-pre-wrap break-words`}
          >
            {content}
          </p>
          {permissionMode && !collapsed && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('input.queue.permission', {
                mode: t(`codex.modes.${permissionMode}`, { defaultValue: permissionMode }),
                defaultValue: 'Whole queued message: {{mode}}. New additions apply the latest settings.',
              })}
            </p>
          )}
          {attachmentCount > 0 && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {attachmentCount} {attachmentCount === 1 ? 'file' : 'files'} attached
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 self-end sm:self-auto">
          {onForceSend && (
            <button
              type="button"
              onClick={onForceSend}
              aria-label={t('input.queue.forceSend', { defaultValue: 'Send now; background tasks keep running' })}
              title={t('input.queue.forceSend', { defaultValue: 'Send now; background tasks keep running' })}
              className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs font-medium text-amber-600 transition-colors hover:bg-amber-500/20 dark:text-amber-400 sm:py-1"
            >
              <Zap className="h-3.5 w-3.5" />
              <span>{t('input.queue.forceSendButton', { defaultValue: '立即发送' })}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onEdit}
            aria-label={t('input.queue.edit', { defaultValue: 'Edit queued message' })}
            title={t('input.queue.edit', { defaultValue: 'Edit queued message' })}
            className="rounded-md p-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:p-1.5"
          >
            <PencilIcon className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </button>
          <button
            type="button"
            onClick={onDelete}
            aria-label={t('input.queue.delete', { defaultValue: 'Delete queued message' })}
            title={t('input.queue.delete', { defaultValue: 'Delete queued message' })}
            className="rounded-md p-2 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive sm:p-1.5"
          >
            <XIcon className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
