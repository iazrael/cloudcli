import { useState } from 'react';
import type { ReactNode } from 'react';
import { BookOpen, ChevronDownIcon, FileText, Layers, Search, XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { BotMemoryToolEntry } from '@/shared/types';

type BotReplyAvatarHeaderProps = {
  avatar: ReactNode;
  label: string;
  memoryEntries?: readonly BotMemoryToolEntry[];
  isExporting?: boolean;
};

function renderEntryToolIcon(tool: BotMemoryToolEntry['tool']) {
  if (tool === 'bot_memory_read') {
    return <FileText className="h-3 w-3 flex-shrink-0 text-primary" aria-hidden />;
  }
  if (tool === 'bot_state_get') {
    return <Layers className="h-3 w-3 flex-shrink-0 text-primary" aria-hidden />;
  }
  return <Search className="h-3 w-3 flex-shrink-0 text-primary" aria-hidden />;
}

function BotMemoryEntryRow({ entry }: { entry: BotMemoryToolEntry }) {
  const { t } = useTranslation('chat');

  const toolTitle = t(`managedMcp.tools.${entry.tool}.title`, {
    defaultValue:
      entry.tool === 'bot_memory_read'
        ? 'Read Knowledge Document'
        : entry.tool === 'bot_state_get'
          ? 'Read Bot Workbench'
          : 'Search Bot Memory',
  });

  const subtitle = entry.tool === 'bot_memory_read'
    ? entry.uri
    : entry.tool === 'bot_memory_recall'
      ? entry.query
      : undefined;

  return (
    <div className="space-y-1.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {renderEntryToolIcon(entry.tool)}
        <span className="font-medium text-foreground">{toolTitle}</span>
        {subtitle && (
          <span className="max-w-full truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            {subtitle}
          </span>
        )}
        {entry.status === 'running' && (
          <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
            {t('botMemoryToolsBadge.running', { defaultValue: 'Reading…' })}
          </span>
        )}
        {entry.status === 'error' && (
          <span className="rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
            {t('botMemoryToolsBadge.failed', { defaultValue: 'Failed' })}
          </span>
        )}
        {entry.status === 'done' && entry.tool === 'bot_memory_recall' && entry.hits && (
          <span className="text-[10px] text-muted-foreground">
            {t('botMemoryToolsBadge.hitsCount', {
              count: entry.hits.length,
              defaultValue: '{{count}} hits',
            })}
          </span>
        )}
        {entry.status === 'done' && entry.tool === 'bot_memory_read' && entry.returnedLines !== undefined && (
          <span className="font-mono text-[10px] text-muted-foreground">
            L{entry.fromLine ?? 1}–L{(entry.fromLine ?? 1) + Math.max(0, entry.returnedLines - 1)}
            {entry.truncated ? '+' : ''}
          </span>
        )}
      </div>

      {entry.tool === 'bot_memory_recall' && entry.hits && (
        entry.hits.length > 0 ? (
          <ul className="space-y-1.5">
            {entry.hits.map((hit, idx) => (
              <li
                key={`${entry.id}-hit-${idx}`}
                className="rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/90"
              >
                <div className="whitespace-pre-wrap break-words">{hit.content}</div>
                {(hit.source || hit.score !== undefined) && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground">
                    {hit.source && <span className="truncate">{hit.source}</span>}
                    {hit.score !== undefined && <span>score={hit.score.toFixed(2)}</span>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-xs text-muted-foreground">
            {t('botMemoryToolsBadge.noHits', { defaultValue: 'No matching memories found.' })}
          </div>
        )
      )}

      {entry.tool === 'bot_memory_read' && (
        entry.found === false ? (
          <div className="text-xs text-muted-foreground">
            {t('botMemoryToolsBadge.docNotFound', { defaultValue: 'Document not found.' })}
          </div>
        ) : entry.documentContent ? (
          <div className="space-y-1">
            {entry.title && (
              <div className="text-xs font-medium text-foreground">{entry.title}</div>
            )}
            <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border/50 bg-muted/30 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground/90">
              {entry.documentContent}
            </pre>
          </div>
        ) : null
      )}

      {entry.tool === 'bot_state_get' && (
        <div className="space-y-1 text-xs text-foreground/90">
          {entry.activeGoals && entry.activeGoals.length > 0 && (
            <div>
              <span className="font-medium text-muted-foreground">
                {t('botMemoryToolsBadge.goals', { defaultValue: 'Goals:' })}{' '}
              </span>
              <span>{entry.activeGoals.join(' | ')}</span>
            </div>
          )}
          {entry.blockers && entry.blockers.length > 0 && (
            <div>
              <span className="font-medium text-muted-foreground">
                {t('botMemoryToolsBadge.blockers', { defaultValue: 'Blockers:' })}{' '}
              </span>
              <span>{entry.blockers.join(' | ')}</span>
            </div>
          )}
          {entry.nextWakeupNote && (
            <div>
              <span className="font-medium text-muted-foreground">
                {t('botMemoryToolsBadge.wakeupNote', { defaultValue: 'Next wakeup:' })}{' '}
              </span>
              <span>{entry.nextWakeupNote}</span>
            </div>
          )}
          {entry.totalActiveMemories !== undefined && (
            <div className="text-[11px] text-muted-foreground">
              {t('botMemoryToolsBadge.totalActiveMemories', {
                count: entry.totalActiveMemories,
                defaultValue: '{{count}} active memories',
              })}
            </div>
          )}
        </div>
      )}

      {entry.rawOutput && (
        <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
          {entry.rawOutput}
        </pre>
      )}
    </div>
  );
}

/**
 * Renders the Bot/provider avatar + name row and, when the Bot invoked read-only
 * memory or knowledge lookup tools during this turn, an adjacent expandable badge
 * symmetric with the user-side `BotContextBadge`.
 *
 * Used by `MessageComponent` and `ToolGroupContainer`.
 */
export function BotReplyAvatarHeader({
  avatar,
  label,
  memoryEntries,
  isExporting = false,
}: BotReplyAvatarHeaderProps) {
  const { t } = useTranslation('chat');
  // Tracks whether the Bot-side read-only memory lookup drawer under the avatar row is open.
  const [isExpanded, setIsExpanded] = useState(false);

  const entries = memoryEntries && memoryEntries.length > 0 ? memoryEntries : null;
  if (!entries) {
    return (
      <div className="mb-2 flex items-center space-x-3">
        {avatar}
        <div className="text-sm font-medium text-gray-900 dark:text-white">{label}</div>
      </div>
    );
  }

  const hasRunning = entries.some((entry) => entry.status === 'running');
  const hasError = entries.some((entry) => entry.status === 'error');
  const badgeLabel = hasRunning
    ? t('botMemoryToolsBadge.labelRunning', {
        count: entries.length,
        defaultValue: 'Reading memory · {{count}}',
      })
    : t('botMemoryToolsBadge.label', {
        count: entries.length,
        defaultValue: 'Memory lookup · {{count}}',
      });

  const badgeToneClass = hasError
    ? 'border-destructive/35 bg-destructive/5 text-destructive hover:border-destructive/55 hover:bg-destructive/10'
    : 'border-primary/25 bg-primary/5 text-primary hover:border-primary/45 hover:bg-primary/10';

  if (isExporting) {
    return (
      <div className="mb-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {avatar}
          <div className="text-sm font-medium text-gray-900 dark:text-white">{label}</div>
        </div>
        <details className="mt-1.5 max-w-2xl">
          <summary
            className={`inline-flex max-w-full cursor-pointer list-none items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeToneClass}`}
          >
            <BookOpen className="h-3 w-3 flex-shrink-0" aria-hidden />
            <span className="truncate">{badgeLabel}</span>
            <ChevronDownIcon className="h-3 w-3 flex-shrink-0" aria-hidden />
          </summary>
          <div className="mt-1.5 rounded-xl border border-border/70 bg-background/95 text-left shadow-sm dark:bg-gray-900/90">
            <div className="divide-y divide-border/50">
              {entries.map((entry) => (
                <BotMemoryEntryRow key={entry.id} entry={entry} />
              ))}
            </div>
          </div>
        </details>
      </div>
    );
  }

  return (
    <div className="mb-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {avatar}
        <div className="text-sm font-medium text-gray-900 dark:text-white">{label}</div>
        <button
          type="button"
          onClick={() => setIsExpanded((prev) => !prev)}
          aria-expanded={isExpanded}
          title={isExpanded
            ? t('botMemoryToolsBadge.collapseTooltip', { defaultValue: 'Collapse memory lookup details' })
            : t('botMemoryToolsBadge.expandTooltip', { defaultValue: 'Inspect memories & knowledge read by Bot' })}
          className={`inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${badgeToneClass}`}
        >
          <BookOpen className={`h-3 w-3 flex-shrink-0 ${hasRunning ? 'animate-pulse' : ''}`} aria-hidden />
          <span className="truncate">{badgeLabel}</span>
          <ChevronDownIcon
            className={`h-3 w-3 flex-shrink-0 transition-transform duration-150 ${isExpanded ? 'rotate-180' : ''}`}
            aria-hidden
          />
        </button>
      </div>

      {isExpanded && (
        <div
          role="region"
          aria-label={badgeLabel}
          className="mt-2 max-w-2xl rounded-xl border border-border/70 bg-background/95 text-left shadow-sm dark:bg-gray-900/90"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
            <span className="truncate text-[11px] font-medium text-muted-foreground">
              {t('botMemoryToolsBadge.panelTitle', { defaultValue: 'Memories & knowledge read by Bot this turn' })}
            </span>
            <button
              type="button"
              onClick={() => setIsExpanded(false)}
              aria-label={t('botMemoryToolsBadge.collapseTooltip', { defaultValue: 'Collapse memory lookup details' })}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <XIcon className="h-3 w-3" aria-hidden />
            </button>
          </div>
          <div className="max-h-80 divide-y divide-border/50 overflow-y-auto">
            {entries.map((entry) => (
              <BotMemoryEntryRow key={entry.id} entry={entry} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
