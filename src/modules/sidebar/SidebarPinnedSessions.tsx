import { AlertCircle } from 'lucide-react';
import type { TFunction } from 'i18next';

import { useOptionalSessionPins } from '@/modules/sidebar/context/SessionPinsContext';
import SidebarRecentConversations from '@/modules/sidebar/SidebarRecentConversations';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { ProjectSession, SessionRowActions } from '@/shared/types';

type SidebarPinnedSessionsProps = {
  /** True in Conversations view (without search) to show pinned rows; false in Projects view so only errors render. */
  showSessions: boolean;
  selectedSession: ProjectSession | null;
  currentTime: Date;
  sessionActions: SessionRowActions;
  onConversationSelect: (
    projectId: string | null,
    sessionId: string,
    provider: string,
  ) => void;
  t: TFunction;
};

const NOOP = () => {};

/**
 * Used by SidebarContent at the top of the scroll area to render the dedicated
 * cross-project pinned sessions section (in Conversations view) and the
 * recoverable pin error banner (in both Conversations and Projects views).
 */
export default function SidebarPinnedSessions({
  showSessions,
  selectedSession,
  currentTime,
  sessionActions,
  onConversationSelect,
  t,
}: SidebarPinnedSessionsProps) {
  const sessionPins = useOptionalSessionPins();
  if (!sessionPins) {
    return null;
  }

  const { pinnedConversations, hasError, refreshPins } = sessionPins;
  const shouldRenderList = showSessions && pinnedConversations.length > 0;

  if (!hasError && !shouldRenderList) {
    return null;
  }

  return (
    <section
      aria-label={t('pinned.title', 'Pinned sessions')}
      data-testid="sidebar-pinned-section"
      className={cn(
        shouldRenderList ? 'mb-2 border-b border-border/60 pb-2' : 'mb-2 px-1',
      )}
    >
      {hasError && (
        <div
          role="alert"
          data-testid="pinned-sessions-error"
          className={cn(
            'mx-1 flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive',
            shouldRenderList && 'mb-2',
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="leading-snug">
              {t('pinned.error', 'Could not load or save session pins. Please try again.')}
            </span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 flex-shrink-0 px-2 text-[11px] text-destructive hover:bg-destructive/15 hover:text-destructive"
            onClick={() => {
              void refreshPins();
            }}
          >
            {t('buttons.retry', { ns: 'common', defaultValue: 'Try again' })}
          </Button>
        </div>
      )}

      {shouldRenderList && (
        <SidebarRecentConversations
          listKind="pinned"
          conversations={pinnedConversations}
          total={pinnedConversations.length}
          hasMore={false}
          isLoading={false}
          isLoadingMore={false}
          hasError={false}
          selectedSession={selectedSession}
          currentTime={currentTime}
          sessionActions={sessionActions}
          onConversationSelect={onConversationSelect}
          onLoadMore={NOOP}
          onRetry={NOOP}
          t={t}
        />
      )}
    </section>
  );
}
