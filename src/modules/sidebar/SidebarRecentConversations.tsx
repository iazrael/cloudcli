import { Loader2, MessageSquare, Pin } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { MouseEvent } from 'react';
import type { TFunction } from 'i18next';

import { SessionOriginIcon } from '@/modules/sidebar/SessionOriginIcon';
import { Button, LLMProviderLogo, Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { ProjectSession, RecentConversationListItem, SessionRowActions } from '@/shared/types';
import { formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import SessionOptions from '@/modules/sidebar/SessionOptions';

type SidebarRecentConversationsProps = {
  /** Selects pinned-section styling and test ids versus the paginated recent feed. */
  listKind?: 'recent' | 'pinned';
  /** When true, hides sessions that already appear in the dedicated pinned section above. */
  excludePinned?: boolean;
  /** Authoritative set of pinned session ids from SessionPinsContext for deduplication. */
  pinnedSessionIds?: ReadonlySet<string>;
  conversations: RecentConversationListItem[];
  total: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  hasError: boolean;
  selectedSession: ProjectSession | null;
  currentTime: Date;
  /**
   * The same row state and callbacks the Projects list hands its rows, so a
   * conversation can be renamed, copied, forked or archived from here too.
   */
  sessionActions: SessionRowActions;
  onConversationSelect: (
    projectId: string | null,
    sessionId: string,
    provider: string,
  ) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  t: TFunction;
};

function RecentConversationSkeleton() {
  return (
    <div className="space-y-1 px-1 pt-1" aria-label="Loading recent conversations">
      {Array.from({ length: 8 }).map((_, index) => (
        <div key={index} className="flex items-center gap-2 rounded-lg px-2 py-2.5">
          <div className="h-7 w-7 animate-pulse rounded-md bg-muted" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="h-3 animate-pulse rounded bg-muted" style={{ width: `${72 - index * 3}%` }} />
            <div className="h-2.5 w-1/2 animate-pulse rounded bg-muted/70" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Rendered by SidebarContent and SidebarPinnedSessions to list cross-project recent or pinned sessions. */
export default function SidebarRecentConversations({
  listKind = 'recent',
  excludePinned = false,
  pinnedSessionIds,
  conversations,
  total,
  hasMore,
  isLoading,
  isLoadingMore,
  hasError,
  selectedSession,
  currentTime,
  sessionActions,
  onConversationSelect,
  onLoadMore,
  onRetry,
  t,
}: SidebarRecentConversationsProps) {
  const isPinnedList = listKind === 'pinned';
  const visibleConversations = !isPinnedList && excludePinned
    ? conversations.filter((conversation) => (
      !(pinnedSessionIds ? pinnedSessionIds.has(conversation.sessionId) : Boolean(conversation.isPinned))
    ))
    : conversations;
  const displayTotal = !isPinnedList && excludePinned && pinnedSessionIds
    ? Math.max(visibleConversations.length, total - pinnedSessionIds.size)
    : total;
  // Ported from upstream #1784: once the load-more row scrolls into view, the
  // next page loads without a click.
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  // Latest onLoadMore, so a new callback identity does not rebuild the observer.
  const onLoadMoreRef = useRef(onLoadMore);
  // The list length when a page was last requested by scrolling. A page that
  // added nothing (e.g. all duplicates) leaves it unchanged, which stops the
  // automatic loading instead of requesting the same page in a loop.
  const autoLoadedAtLengthRef = useRef<number | null>(null);
  const canAutoLoadMore = hasMore && !isLoading && !isLoadingMore && !hasError;
  const conversationCount = conversations.length;

  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);

  // A full reload starts a new list, which may again have the stopped length.
  useEffect(() => {
    if (isLoading) {
      autoLoadedAtLengthRef.current = null;
    }
  }, [isLoading]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (
      !canAutoLoadMore
      || !sentinel
      || autoLoadedAtLengthRef.current === conversationCount
      || typeof IntersectionObserver === 'undefined'
    ) {
      return undefined;
    }

    // Re-created after each page (the loading flag and length change), so a
    // sentinel that is still visible after a short page loads the next one.
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) {
        return;
      }
      observer.disconnect();
      autoLoadedAtLengthRef.current = conversationCount;
      onLoadMoreRef.current();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canAutoLoadMore, conversationCount]);

  if (!isPinnedList && isLoading && visibleConversations.length === 0) {
    return <RecentConversationSkeleton />;
  }

  if (!isPinnedList && hasError && visibleConversations.length === 0) {
    return (
      <div className="px-4 py-10 text-center">
        <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          {t('recent.loadFailed', 'Could not load recent conversations')}
        </p>
        <Button variant="ghost" size="sm" className="mt-2" onClick={onRetry}>
          {t('buttons.retry', { ns: 'common', defaultValue: 'Try again' })}
        </Button>
      </div>
    );
  }

  if (visibleConversations.length === 0) {
    // When every loaded conversation is already shown in the pinned section
    // above: if no more pages exist, omit the contradicting empty state; if
    // more pages exist, fall through so the load-more sentinel can fetch page 2.
    if (isPinnedList || (excludePinned && conversations.length > 0 && !hasMore)) {
      return null;
    }
    if (!excludePinned || conversations.length === 0) {
      return (
        <div className="px-4 py-10 text-center">
          <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" />
          <p className="text-sm font-medium text-foreground">
            {t('recent.emptyTitle', 'No conversations yet')}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('recent.emptyDescription', 'Your most recently updated conversations will appear here.')}
          </p>
        </div>
      );
    }
  }

  return (
    <div
      className="px-1 pt-1"
      data-testid={isPinnedList ? 'pinned-conversations-list' : 'recent-conversations-list'}
    >
      <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5">
        <span className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
          {isPinnedList && <Pin className="h-3 w-3 flex-shrink-0" />}
          {isPinnedList
            ? t('pinned.title', 'Pinned sessions')
            : t('recent.title', 'Recent conversations')}
        </span>
        <span className="text-[10px] tabular-nums text-muted-foreground/70">{displayTotal}</span>
      </div>

      <div className="space-y-0.5">
        {visibleConversations.map((conversation) => {
          const isRowPinned = isPinnedList
            || (pinnedSessionIds ? pinnedSessionIds.has(conversation.sessionId) : Boolean(conversation.isPinned));
          const isSelected = String(selectedSession?.id ?? '') === conversation.sessionId;
          const age = formatCompactAge(conversation.lastActivity, currentTime);
          const hasBackgroundWork = sessionActions.backgroundSessionIds.has(conversation.sessionId);
          const isProcessing = sessionActions.activeSessions.has(conversation.sessionId) && !hasBackgroundWork;
          const showAttentionIndicator =
            sessionActions.attentionSessionIds.has(conversation.sessionId) && !isSelected;
          // Resolved per row so a keystroke in one rename does not redraw the rest.
          const rename = sessionActions.activeRename;
          const sessionRename =
            rename?.target === 'session' && rename.id === conversation.sessionId ? rename : null;

          const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
              return;
            }
            event.preventDefault();
            onConversationSelect(
              conversation.projectId,
              conversation.sessionId,
              conversation.provider,
            );
          };

          return (
            <div key={conversation.sessionId} className="group relative">
              {/*
                * Only the amber "needs attention" dot, and the spinner below. The
                * Projects row also has a green dot for a session touched recently,
                * which carries no information in a list ordered by recency.
                */}
              {showAttentionIndicator && (
                <div className="absolute left-0 top-1/2 -translate-x-1 -translate-y-1/2 transform">
                  <Tooltip
                    content={t('tooltips.attentionRequiredIndicator', { defaultValue: 'Session needs attention' })}
                    position="right"
                  >
                    <div
                      role="status"
                      aria-label={t('tooltips.attentionRequiredIndicator', { defaultValue: 'Session needs attention' })}
                      className="h-2 w-2 animate-pulse rounded-full bg-amber-500"
                    />
                  </Tooltip>
                </div>
              )}

              <a
                href={`/session/${conversation.sessionId}`}
                onClick={handleClick}
                data-testid={isPinnedList ? 'pinned-conversation-row' : 'recent-conversation-row'}
                className={cn(
                  'flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 pr-11 text-left transition-colors',
                  sessionRename !== null && 'hidden',
                  isSelected
                    ? 'bg-primary/10 text-foreground'
                    : 'text-foreground hover:bg-accent/60',
                )}
              >
                <span className={cn(
                  'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md',
                  isSelected ? 'bg-primary/10' : 'bg-muted/60',
                )}>
                  <LLMProviderLogo provider={conversation.provider} className="h-3.5 w-3.5" />
                </span>

                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1 text-[13px] font-normal leading-4">
                    {isRowPinned && (
                      <Pin aria-label={t('sessions.pinned')} className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{conversation.sessionTitle}</span>
                  </span>
                  <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] leading-3 text-muted-foreground">
                    {conversation.botId ? (
                      <span
                        data-testid="recent-conversation-bot-badge"
                        className="inline-flex min-w-0 items-center gap-1 rounded bg-primary/10 px-1 py-0.5 font-medium text-primary"
                      >
                        <SessionOriginIcon session={conversation} t={t} compact />
                        <span className="truncate">{conversation.projectDisplayName}</span>
                      </span>
                    ) : (
                      <span className="truncate">{conversation.projectDisplayName}</span>
                    )}
                    {isProcessing ? (
                      <>
                        <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                        <Tooltip content={t('tooltips.processingSessionIndicator', 'Processing session')} position="top">
                          <Loader2 className="h-3 w-3 flex-shrink-0 animate-spin" />
                        </Tooltip>
                      </>
                    ) : hasBackgroundWork ? (
                      // No spinner: nothing is responding. The purple of the
                      // workflow and agent cards says what is still running.
                      <>
                        <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                        <Tooltip content={t('tooltips.backgroundWorkIndicator', 'Background work running')} position="top">
                          <span
                            role="status"
                            aria-label={t('tooltips.backgroundWorkIndicator', 'Background work running')}
                            className="h-2 w-2 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400"
                          />
                        </Tooltip>
                      </>
                    ) : age && (
                      <>
                        <span className="flex-shrink-0 text-muted-foreground/40">·</span>
                        <time className="flex-shrink-0 tabular-nums" dateTime={conversation.lastActivity ?? undefined}>
                          {age}
                        </time>
                      </>
                    )}
                  </span>
                </span>
              </a>

              <SessionOptions
                className="absolute right-2 top-1/2 -translate-y-1/2 transform"
                sessionId={conversation.sessionId}
                sessionName={conversation.sessionTitle}
                provider={conversation.provider}
                projectId={conversation.projectId}
                isProcessing={isProcessing}
                isEditing={sessionRename !== null}
                renameDraft={sessionRename?.draft ?? ''}
                onRenameDraftChange={sessionActions.onRenameDraftChange}
                onStartEditingSession={sessionActions.onStartEditingSession}
                onCancelEditingSession={sessionActions.onCancelEditingSession}
                onSaveEditingSession={sessionActions.onSaveEditingSession}
                onDeleteSession={sessionActions.onDeleteSession}
          onArchiveSession={sessionActions.onArchiveSession}
                // The fork path reads only the id, provider and owning project,
                // which is all a recents row knows about the session.
                onFork={sessionActions.onForkSession
                  ? () => sessionActions.onForkSession?.({
                    id: conversation.sessionId,
                    summary: conversation.sessionTitle,
                    __provider: conversation.provider,
                    __projectId: conversation.projectId ?? undefined,
                  })
                  : undefined}
                isPinned={isRowPinned}
                onSetPinned={sessionActions.onSetSessionPinned}
                t={t}
              />
            </div>
          );
        })}
      </div>

      {!isPinnedList && hasMore && (
        // Kept as a button (upstream #1784): a fallback where scrolling cannot
        // trigger the load (no IntersectionObserver, a failed page) and for
        // keyboard users; the sentinel above makes it automatic on scroll.
        <div ref={loadMoreSentinelRef} data-testid="recent-conversations-load-more">
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 h-8 w-full text-xs text-muted-foreground"
            onClick={onLoadMore}
            disabled={isLoadingMore}
          >
            {isLoadingMore
              ? t('recent.loadingMore', 'Loading more...')
              : t('recent.loadMore', 'Load older conversations')}
          </Button>
        </div>
      )}
    </div>
  );
}
