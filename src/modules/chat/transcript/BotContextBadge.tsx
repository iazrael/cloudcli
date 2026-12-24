import { useState } from 'react';
import { Bot, ChevronDownIcon, XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { BotContextBadge as BotContextBadgeData } from '@/shared/types';

type BotContextBadgeProps = {
  badge: BotContextBadgeData;
  isExporting?: boolean;
};

/** Used by MessageComponent to display a Bot context pill that expands to reveal injected context text. */
export function BotContextBadge({ badge, isExporting = false }: BotContextBadgeProps) {
  const { t } = useTranslation('chat');
  // Tracks whether the injected Bot context detail panel under the pill is currently open.
  const [isExpanded, setIsExpanded] = useState(false);

  const label = t(`botContextBadge.${badge.mode}`, {
    name: badge.botName,
    defaultValue: badge.botName,
  });
  const contextBody = badge.contextBody?.trim() ?? '';

  if (!contextBody) {
    return (
      <div className="mb-1 inline-flex max-w-full items-center gap-1 rounded-full border border-primary/20 bg-primary/5 px-2 py-0.5 text-[11px] font-medium text-primary">
        <Bot className="h-3 w-3 flex-shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
      </div>
    );
  }

  if (isExporting) {
    return (
      <details className="mb-1.5 flex w-full max-w-xl flex-col items-end">
        <summary className="inline-flex max-w-full cursor-pointer list-none items-center gap-1 rounded-full border border-primary/25 bg-primary/5 px-2 py-0.5 text-[11px] font-medium text-primary">
          <Bot className="h-3 w-3 flex-shrink-0" aria-hidden />
          <span className="truncate">{label}</span>
          <ChevronDownIcon className="h-3 w-3 flex-shrink-0" aria-hidden />
        </summary>
        <div className="mt-1.5 w-full rounded-xl border border-border/70 bg-background/95 p-3 text-left shadow-sm dark:bg-gray-900/90">
          <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground/90">
            {contextBody}
          </pre>
        </div>
      </details>
    );
  }

  return (
    <div className="mb-1.5 flex w-full max-w-xl flex-col items-end">
      <button
        type="button"
        onClick={() => setIsExpanded((prev) => !prev)}
        aria-expanded={isExpanded}
        title={isExpanded
          ? t('botContextBadge.collapseTooltip', { defaultValue: 'Collapse injected Bot context' })
          : t('botContextBadge.expandTooltip', { defaultValue: 'View injected Bot context' })}
        className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-primary/25 bg-primary/5 px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:border-primary/45 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <Bot className="h-3 w-3 flex-shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
        <ChevronDownIcon
          className={`h-3 w-3 flex-shrink-0 transition-transform duration-150 ${isExpanded ? 'rotate-180' : ''}`}
          aria-hidden
        />
      </button>
      {isExpanded && (
        <div
          role="region"
          aria-label={label}
          className="mt-1.5 w-full rounded-xl border border-border/70 bg-background/95 text-left shadow-sm dark:bg-gray-900/90"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
            <span className="truncate text-[11px] font-medium text-muted-foreground">
              {t('botContextBadge.panelTitle', { defaultValue: 'Injected context for this turn' })}
            </span>
            <button
              type="button"
              onClick={() => setIsExpanded(false)}
              aria-label={t('botContextBadge.collapseTooltip', { defaultValue: 'Collapse injected Bot context' })}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <XIcon className="h-3 w-3" aria-hidden />
            </button>
          </div>
          <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/90">
            {contextBody}
          </pre>
        </div>
      )}
    </div>
  );
}
