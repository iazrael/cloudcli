import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy, ExternalLink, Link2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatTerminalLinkHost } from '@/modules/shell/utils/shellTerminalLinks';
import { cn, copyTextToClipboard } from '@/shared/utils';

type ShellLinkActionBarProps = {
  url: string;
  onClose: () => void;
};

/** Rendered by Shell when a user taps a link inside the terminal on touch devices to open or copy the resolved URL safely. */
export default function ShellLinkActionBar({ url, onClose }: ShellLinkActionBarProps) {
  const { t } = useTranslation('chat');
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Drives transient confirmation or failure feedback after tapping Copy Link.
  const [copyFeedback, setCopyFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  // Tracks which URL the feedback belongs to so switching links resets state synchronously.
  const [feedbackUrl, setFeedbackUrl] = useState(url);
  if (feedbackUrl !== url) {
    setFeedbackUrl(url);
    if (copyFeedback !== 'idle') {
      setCopyFeedback('idle');
    }
  }

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(url);
    setCopyFeedback(ok ? 'copied' : 'failed');
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(
      () => {
        feedbackTimerRef.current = null;
        setCopyFeedback('idle');
      },
      ok ? 1200 : 2000,
    );
  }, [url]);

  const host = formatTerminalLinkHost(url);

  return (
    <div
      role="region"
      aria-label={t('shell.linkBar.title', { defaultValue: 'Terminal Link' })}
      data-testid="shell-link-action-bar"
      className="absolute inset-x-2.5 bottom-2.5 z-30 flex flex-col gap-2 rounded-lg border border-border/80 bg-card/95 p-2.5 shadow-lg backdrop-blur-sm sm:inset-x-3.5"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Link2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span data-testid="shell-link-action-host" className="truncate">
              {host}
            </span>
          </div>
          <p
            data-testid="shell-link-action-url"
            className="line-clamp-2 break-all font-mono text-[11px] leading-snug text-muted-foreground"
            title={url}
          >
            {url}
          </p>
        </div>

        <button
          type="button"
          data-testid="shell-link-action-dismiss"
          aria-label={t('shell.linkBar.dismiss', { defaultValue: 'Dismiss link bar' })}
          onClick={onClose}
          className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded border border-border/80 bg-background/80 text-muted-foreground transition-colors after:absolute after:-inset-1.5 after:content-[''] hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="flex items-center gap-2">
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="shell-link-action-open"
          onClick={() => onClose()}
          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('shell.linkBar.open', { defaultValue: 'Open Link' })}</span>
        </a>

        <button
          type="button"
          data-testid="shell-link-action-copy"
          data-copy-state={copyFeedback}
          onClick={() => {
            void handleCopy();
          }}
          className={cn(
            'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            copyFeedback === 'copied'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : copyFeedback === 'failed'
                ? 'border-destructive/40 bg-destructive/10 text-destructive'
                : 'border-border/80 bg-background/80 text-foreground hover:bg-accent',
          )}
        >
          {copyFeedback === 'copied' ? (
            <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : copyFeedback === 'failed' ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>
            {copyFeedback === 'copied'
              ? t('shell.linkBar.copied', { defaultValue: 'Copied' })
              : copyFeedback === 'failed'
                ? t('shell.linkBar.copyFailed', { defaultValue: 'Copy Failed' })
                : t('shell.linkBar.copy', { defaultValue: 'Copy Link' })}
          </span>
        </button>
      </div>
    </div>
  );
}
