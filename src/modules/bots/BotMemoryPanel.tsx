import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Activity, AlertTriangle, Archive, ArrowUpRight, Ban, BellRing, BookOpen, Bot, Check, CheckCircle2, ChevronDown, ChevronRight, Clock, ExternalLink, Hourglass, Info, Loader2, MessageSquareQuote, MoonStar, RefreshCw, RotateCcw, Search, Target, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { ActionMenu, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type {
  BotActivityEntry,
  BotActivityType,
  BotAgendaItem,
  BotMemoryCategory,
  BotSummary } from '@/shared/types';
import { useBotActivity } from '@/modules/bots/hooks/useBotActivity';
import { useBotAgenda } from '@/modules/bots/hooks/useBotAgenda';
import { useBotDetail } from '@/modules/bots/hooks/useBotDetail';
import { useBotKnowledge } from '@/modules/bots/hooks/useBotKnowledge';
import { useBotMemory } from '@/modules/bots/hooks/useBotMemory';
import { useBotMemoryCandidates } from '@/modules/bots/hooks/useBotMemoryCandidates';

type BotMemoryPanelProps = {
  botId: string;
  /** Optional already-loaded Bot summary so the header renders without flashing. */
  initialBot?: BotSummary | null;
  onClose: () => void;
  onNavigateToSession?: (sessionId: string) => void;
  /** Quotes a read-only agenda item directly into the chat composer so the user can instruct the Bot in conversation. */
  onQuoteAgendaItem?: (quoteText: string) => void;
};

type PanelTab = 'workbench' | 'memory' | 'activity';

function formatTokensCompact(tokens: number | null | undefined): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
    return '';
  }
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${Math.round(tokens)}`;
}

function formatCostUsdCompact(costUsd: number | null | undefined): string {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd <= 0) {
    return '';
  }
  return costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`;
}

function formatDurationCompact(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return '';
  }
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  const sec = durationMs / 1000;
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function formatMemoryTimestamp(recordedAtMs: number): string {
  try {
    return new Date(recordedAtMs).toLocaleString(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatMemoryDate(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    return '';
  }
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatAgendaTime(epochMs: number, timezone: string): string {
  try {
    return new Date(epochMs).toLocaleString(undefined, {
      timeZone: timezone || undefined,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(epochMs).toLocaleString();
  }
}

type MemoryMetaBadgesProps = {
  slotKey?: string;
  validUntilMs?: number;
};

function MemoryMetaBadges({ slotKey, validUntilMs }: MemoryMetaBadgesProps) {
  const { t } = useTranslation('bots');
  if (!slotKey && validUntilMs === undefined) {
    return null;
  }
  return (
    <>
      {slotKey && (
        <span
          className="rounded bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300"
          title={t('drawer.slotKeyTitle', { key: slotKey })}
        >
          {t('drawer.slotKeyBadge', { key: slotKey })}
        </span>
      )}
      {validUntilMs !== undefined && (
        <span
          className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] tabular-nums text-amber-700 dark:text-amber-300"
          title={formatMemoryTimestamp(validUntilMs)}
        >
          {t('drawer.validUntilBadge', { date: formatMemoryDate(validUntilMs) })}
        </span>
      )}
    </>
  );
}

/**
 * Used by ChatInterface to dock the Bot's read-only Workbench Agenda monitor and
 * semantic long-term memory panel alongside the active conversation (collapsible inline side
 * panel on wide viewports, slide-over drawer on narrow viewports).
 */
export function BotMemoryPanel({
  botId,
  initialBot = null,
  onClose,
  onNavigateToSession,
  onQuoteAgendaItem,
}: BotMemoryPanelProps) {
  const { t } = useTranslation('bots');
  const { bot: loadedBot } = useBotDetail(botId);
  const bot = loadedBot ?? initialBot;

  // Active sub-tab inside the docked panel (`workbench`, `memory`, or `activity`).
  const [activeTab, setActiveTab] = useState<PanelTab>('workbench');
  // Active type filter inside the Activity timeline tab.
  const [activityFilter, setActivityFilter] = useState<BotActivityType | 'all'>('all');
  // Live text inside the memory search box before submission.
  const [searchDraft, setSearchDraft] = useState('');
  // Committed query sent to `GET /api/bots/:botId/memory`.
  const [committedQuery, setCommittedQuery] = useState('');
  // Active category filter (`all`, `decision`, `experience`, `preference`, `observation`).
  const [categoryFilter, setCategoryFilter] = useState<BotMemoryCategory | 'all'>('all');
  // Whether invalidated ledger entries should also be displayed for audit.
  const [includeInvalidated, setIncludeInvalidated] = useState(false);
  // Informational notice after invalidating a memory or rebuilding the FTS5 index, scoped per botId.
  const [memoryNoticeEntry, setMemoryNoticeEntry] = useState<{ botId: string; text: string } | null>(null);
  const memoryNotice = memoryNoticeEntry?.botId === botId ? memoryNoticeEntry.text : null;

  const isReadOnly = Boolean(bot && bot.status !== 'active');

  const panelRef = useRef<HTMLElement | null>(null);
  useTopEscapeLayer(panelRef, true, onClose);

  const {
    board: agendaBoard,
    loading: agendaLoading,
    toggling: agendaToggling,
    error: agendaError,
    toggleAutonomousChecks,
  } = useBotAgenda(botId, {
    enabled: Boolean(botId) && activeTab === 'workbench',
    markRead: activeTab === 'workbench',
  });

  const {
    records,
    total,
    hasMore,
    loading: memoryLoading,
    loadingMore,
    error: memoryError,
    invalidatingId,
    undoingOpId,
    rebuilding,
    reload: reloadMemory,
    loadMore,
    invalidateRecord,
    undoOp,
    rebuildIndex,
  } = useBotMemory({
    botId,
    query: committedQuery,
    tier: 'semantic',
    category: categoryFilter,
    includeInvalidated,
    enabled: Boolean(botId),
  });

  const {
    notes: knowledgeNotes,
    archiveNote,
    dreamState,
    dreaming,
    proposalBusy,
    error: knowledgeError,
    openNote,
    loadingNoteSlug,
    selectNote,
    triggerDream,
    applyProposal,
    dismissProposal,
  } = useBotKnowledge(botId, Boolean(botId) && activeTab === 'memory');

  const {
    candidates: memoryCandidates,
    error: candidatesError,
    busyCandidateId,
    busyAction: busyCandidateAction,
    reload: reloadCandidates,
    promoteCandidate,
    dismissCandidate,
  } = useBotMemoryCandidates(botId, Boolean(botId) && activeTab === 'memory');

  const {
    entries: activityEntries,
    summary: activitySummary,
    total: activityTotal,
    hasMore: activityHasMore,
    loading: activityLoading,
    loadingMore: activityLoadingMore,
    error: activityError,
    reload: reloadActivity,
    loadMore: loadMoreActivity,
  } = useBotActivity(botId, activityFilter, Boolean(botId) && activeTab === 'activity');

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    setCommittedQuery(searchDraft.trim());
  };

  const handleInvalidate = async (recordId: string) => {
    if (isReadOnly || memoryLoading) {
      return;
    }
    const ok = await invalidateRecord(recordId);
    if (ok) {
      setMemoryNoticeEntry({ botId, text: t('notices.memoryInvalidatedHint') });
    }
  };

  const handleUndoOp = async (opId: string) => {
    if (isReadOnly || memoryLoading) {
      return;
    }
    const result = await undoOp(opId);
    if (result) {
      setMemoryNoticeEntry({
        botId,
        text: result.action === 'invalidated_upsert'
          ? t('notices.memoryUndoInvalidated')
          : t('notices.memoryUndoRestored'),
      });
    }
  };

  const handlePromoteCandidate = async (candidateId: string) => {
    if (isReadOnly || busyCandidateId) return;
    const ok = await promoteCandidate(candidateId);
    if (ok) {
      await reloadMemory();
      setMemoryNoticeEntry({ botId, text: t('notices.candidatePromoted') });
    }
  };

  const handleDismissCandidate = async (candidateId: string) => {
    if (isReadOnly || busyCandidateId) return;
    const ok = await dismissCandidate(candidateId);
    if (ok) {
      setMemoryNoticeEntry({ botId, text: t('notices.candidateDismissed') });
    }
  };

  const handleApplyDreamProposal = async (proposalId: string) => {
    if (isReadOnly || proposalBusy) return;
    const result = await applyProposal(proposalId);
    if (result) {
      await Promise.all([reloadMemory(), reloadCandidates()]);
      setMemoryNoticeEntry({
        botId,
        text: t('notices.dreamCompleted', {
          summary: result.summary,
          notes: result.stats.knowledgeUpserted,
          retired: result.stats.coreRetired,
        }),
      });
    }
  };

  const handleDismissDreamProposal = async (proposalId: string) => {
    if (isReadOnly || proposalBusy) return;
    const ok = await dismissProposal(proposalId);
    if (ok) {
      setMemoryNoticeEntry({ botId, text: t('notices.dreamProposalDismissed') });
    }
  };

  const handleRebuild = async () => {
    const indexedCount = await rebuildIndex();
    if (indexedCount !== null) {
      setMemoryNoticeEntry({ botId, text: t('notices.indexRebuilt', { count: indexedCount }) });
    }
  };

  const handleRunDream = async () => {
    if (isReadOnly || dreaming) {
      return;
    }
    const result = await triggerDream();
    if (!result) {
      return;
    }
    await Promise.all([reloadMemory(), reloadCandidates()]);
    if (result.status === 'completed') {
      setMemoryNoticeEntry({
        botId,
        text: t('notices.dreamCompleted', {
          summary: result.summary,
          notes: result.stats.knowledgeUpserted,
          retired: result.stats.coreRetired,
        }),
      });
    } else if (result.status === 'pending_review') {
      setMemoryNoticeEntry({ botId, text: t('notices.dreamPendingReview', { summary: result.summary }) });
    } else if (result.status === 'skipped') {
      setMemoryNoticeEntry({ botId, text: t('notices.dreamSkipped', { summary: result.summary }) });
    } else if (result.status === 'preempted') {
      setMemoryNoticeEntry({ botId, text: t('notices.dreamPreempted') });
    }
  };

  const handleJumpToSession = (targetSessionId: string) => {
    onNavigateToSession?.(targetSessionId);
    // Same as quoting: below `lg` the panel is a full-width drawer that would
    // keep covering the conversation just jumped to, so close it.
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1023px)').matches) {
      onClose();
    }
  };

  const handleQuoteItem = (label: string, title: string, detail?: string) => {
    if (!onQuoteAgendaItem) {
      return;
    }
    const cleanDetail = detail?.trim();
    const snippet = cleanDetail
      ? `[${label}] ${title}\n${cleanDetail}`
      : `[${label}] ${title}`;
    onQuoteAgendaItem(snippet);
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1023px)').matches) {
      onClose();
    }
  };

  const timezone = agendaBoard?.settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const waitingItems: BotAgendaItem[] = agendaBoard
    ? agendaBoard.waitingItems
    : (bot?.workingState.blockers ?? []).map((blocker, index) => ({
        id: `fallback-waiting-${index}`,
        botId,
        title: blocker,
        status: 'waiting_user',
        detail: '',
        checkCriteria: '',
        nextCheckAt: null,
        checkIntervalMinutes: 120,
        stopAt: null,
        resolutionNote: '',
        decisionMemoryId: null,
        sourceSessionId: null,
        version: 1,
        failureCount: 0,
        lastError: '',
        remindCount: 0,
        lastRemindedAt: null,
        actionCount: 0,
        maxActions: 3,
        activeActionSessionId: null,
        lastActionAt: null,
        createdAt: 0,
        updatedAt: 0,
        resolvedAt: null,
        events: [],
      }));
  const activeItems: BotAgendaItem[] = agendaBoard
    ? agendaBoard.activeItems
    : (bot?.workingState.activeGoals ?? []).map((goal, index) => ({
        id: `fallback-active-${index}`,
        botId,
        title: goal,
        status: 'active',
        detail: index === 0 ? (bot?.workingState.nextWakeupNote ?? '') : '',
        checkCriteria: '',
        nextCheckAt: null,
        checkIntervalMinutes: 120,
        stopAt: null,
        resolutionNote: '',
        decisionMemoryId: null,
        sourceSessionId: null,
        version: 1,
        failureCount: 0,
        lastError: '',
        remindCount: 0,
        lastRemindedAt: null,
        actionCount: 0,
        maxActions: 3,
        activeActionSessionId: null,
        lastActionAt: null,
        createdAt: 0,
        updatedAt: 0,
        resolvedAt: null,
        events: [],
      }));
  const resolvedItems: BotAgendaItem[] = agendaBoard?.resolvedItems ?? [];

  const renderAgendaCard = (item: BotAgendaItem) => {
    const isWaiting = item.status === 'waiting_user';
    const isClosed = item.status === 'completed' || item.status === 'dropped';
    const badgeLabel = isWaiting
      ? t('agenda.statusWaiting')
      : item.status === 'completed'
        ? t('agenda.statusCompleted')
        : item.status === 'dropped'
          ? t('agenda.statusDropped')
          : item.nextCheckAt
            ? t('agenda.statusMonitoring')
            : t('agenda.statusActive');

    const latestSessionId = item.events.find((entry) => Boolean(entry.sessionId))?.sessionId ?? item.sourceSessionId;

    return (
      <li
        key={item.id}
        className={cn(
          'space-y-1.5 rounded-lg border px-3 py-2.5 text-xs transition-colors',
          isWaiting
            ? 'border-amber-300/70 bg-amber-50/60 text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/25 dark:text-amber-100'
            : isClosed
              ? 'border-border/50 bg-muted/25 text-muted-foreground'
              : 'border-border/75 bg-card/80 text-foreground',
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 flex-1 break-words font-medium leading-relaxed">
            {item.title}
          </span>
          <div className="flex flex-shrink-0 items-center gap-1">
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                isWaiting
                  ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                  : item.status === 'dropped'
                    ? 'bg-muted text-muted-foreground'
                    : item.status === 'completed'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-primary/10 text-primary',
              )}
            >
              {badgeLabel}
            </span>
            {!isReadOnly && onQuoteAgendaItem && (
              <button
                type="button"
                onClick={() => handleQuoteItem(badgeLabel, item.title, isClosed ? item.resolutionNote : item.detail)}
                aria-label={t('agenda.quoteAria', { title: item.title })}
                title={t('agenda.quoteTooltip')}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary"
              >
                <MessageSquareQuote className="h-3.5 w-3.5" />
                <span>{t('agenda.quoteAction')}</span>
              </button>
            )}
          </div>
        </div>

        {!isClosed && item.detail && (
          <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted-foreground">
            {item.detail}
          </p>
        )}

        {isClosed && item.resolutionNote && (
          <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed">
            {item.resolutionNote}
          </p>
        )}

        {!isClosed && item.nextCheckAt && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            <Clock className="h-3 w-3 flex-shrink-0" />
            <span>
              {t('agenda.nextCheckAt', { time: formatAgendaTime(item.nextCheckAt, timezone) })}
            </span>
          </div>
        )}

        {!isClosed && (
          (isWaiting && (item.remindCount > 0 || (agendaBoard?.settings.waitingMaxReminders === 0)))
          || item.actionCount > 0
          || (item.activeActionSessionId && onNavigateToSession)
        ) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
            {isWaiting && agendaBoard && agendaBoard.settings.waitingMaxReminders > 0 && item.remindCount > 0 && (
              <span className="rounded-full bg-muted/70 px-1.5 py-0.5 tabular-nums">
                {t('agenda.remindedProgress', {
                  used: item.remindCount,
                  max: agendaBoard.settings.waitingMaxReminders,
                })}
              </span>
            )}
            {isWaiting && agendaBoard && item.remindCount >= agendaBoard.settings.waitingMaxReminders && (
              <span className="rounded-full bg-muted/70 px-1.5 py-0.5">
                {t('agenda.silentCheckingBadge')}
              </span>
            )}
            {item.actionCount > 0 && (
              <span className="rounded-full bg-primary/10 px-1.5 py-0.5 tabular-nums text-primary">
                {t('agenda.actionCountBadge', {
                  used: item.actionCount,
                  max: item.maxActions,
                })}
              </span>
            )}
            {item.activeActionSessionId && onNavigateToSession && (
              <button
                type="button"
                onClick={() => handleJumpToSession(item.activeActionSessionId as string)}
                className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline"
              >
                <span>{t('agenda.actionSessionJump')}</span>
                <ExternalLink className="h-2.5 w-2.5" />
              </button>
            )}
          </div>
        )}

        {item.lastError && !isClosed && (
          <p className="text-[11px] text-amber-700 dark:text-amber-300">
            {item.lastError}
          </p>
        )}

        {(item.events.length > 0 || (latestSessionId && onNavigateToSession)) && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
            {item.events.length > 0 ? (
              <details className="w-full">
                <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                  {t('agenda.historyCount', { count: item.events.length })}
                </summary>
                <div className="mt-1.5 space-y-1.5">
                  {item.events.map((entry) => (
                    <div
                      key={entry.seq}
                      className="rounded-md bg-muted/50 px-2 py-1.5 text-[11px] text-muted-foreground"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="tabular-nums">{formatAgendaTime(entry.at, timezone)}</span>
                        {entry.sessionId && onNavigateToSession && (
                          <button
                            type="button"
                            onClick={() => handleJumpToSession(entry.sessionId as string)}
                            className="inline-flex items-center gap-0.5 text-primary hover:underline"
                          >
                            <span>{t('drawer.sourceSession')}</span>
                            <ExternalLink className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </div>
                      <p className="mt-0.5 break-words text-foreground/90">{entry.summary}</p>
                    </div>
                  ))}
                </div>
              </details>
            ) : latestSessionId && onNavigateToSession ? (
              <button
                type="button"
                onClick={() => handleJumpToSession(latestSessionId)}
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                <ExternalLink className="h-3 w-3" />
                <span>{t('drawer.sourceSession')}</span>
              </button>
            ) : null}
          </div>
        )}
      </li>
    );
  };

  return (
    <aside
      ref={panelRef}
      data-escape-layer="true"
      aria-label={t('drawer.title')}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-border bg-background shadow-2xl lg:static lg:z-auto lg:w-[360px] lg:max-w-[360px] lg:flex-shrink-0 lg:shadow-none xl:w-[400px] xl:max-w-[400px]"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Bot className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">
              {bot?.name ?? t('drawer.title')}
            </h2>
            <p className="truncate text-[11px] text-muted-foreground">{t('drawer.title')}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('actions.close')}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Segmented switcher */}
      <div className="border-b border-border/60 px-3 py-2">
        <div role="tablist" className="grid grid-cols-3 rounded-lg bg-muted/60 p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'workbench'}
            onClick={() => setActiveTab('workbench')}
            className={cn(
              'rounded-md px-2 py-1.5 text-xs font-medium transition-all',
              activeTab === 'workbench'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t('drawer.tabWorkbench')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'memory'}
            onClick={() => setActiveTab('memory')}
            className={cn(
              'flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-all',
              activeTab === 'memory'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <span>{t('drawer.tabMemory')}</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
              {total}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'activity'}
            onClick={() => setActiveTab('activity')}
            className={cn(
              'flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-all',
              activeTab === 'activity'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Activity className="h-3 w-3" />
            <span>{t('drawer.tabActivity')}</span>
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-3">
        {isReadOnly && (
          <div className="mb-3 flex items-start gap-2 rounded-md border border-amber-200/80 bg-amber-50/80 px-2.5 py-2 text-[11px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
            <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
            <span>{t('drawer.archivedReadOnlyNotice')}</span>
          </div>
        )}
        {bot?.workspaceSyncError && (
          <div
            role="alert"
            className="mb-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium">{t('drawer.workspaceSyncFailedTitle')}</p>
              <p className="text-destructive/85">{t('drawer.workspaceSyncFailedHint')}</p>
            </div>
          </div>
        )}

        {activeTab === 'workbench' ? (
          <div className="space-y-4">
            {/* Read-only monitor status card + master autonomous check circuit breaker */}
            <div className="space-y-2 rounded-xl border border-border/70 bg-muted/20 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  <BellRing className="h-3.5 w-3.5 flex-shrink-0 text-primary" />
                  <span className="truncate">{t('agenda.monitorTitle')}</span>
                  {agendaLoading && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
                </div>
                {!isReadOnly && agendaBoard && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={agendaBoard.settings.enabled}
                    aria-label={t('agenda.autonomousSwitchAria')}
                    disabled={agendaToggling || (!agendaBoard.schedulerEnabled && !agendaBoard.settings.enabled)}
                    onClick={() => void toggleAutonomousChecks(!agendaBoard.settings.enabled)}
                    className={cn(
                      'inline-flex h-6 flex-shrink-0 items-center rounded-full border px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                      agendaBoard.settings.enabled
                        ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {agendaBoard.settings.enabled
                      ? t('agenda.autonomousOn')
                      : t('agenda.autonomousOff')}
                  </button>
                )}
              </div>

              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {agendaBoard && !agendaBoard.schedulerEnabled
                  ? t('agenda.schedulerDisabledHint')
                  : agendaBoard?.settings.enabled
                    ? agendaBoard.settings.nextDueAt
                      ? t('agenda.nextSummary', {
                          time: formatAgendaTime(agendaBoard.settings.nextDueAt, timezone),
                          used: agendaBoard.settings.dailyRuns,
                          limit: agendaBoard.settings.dailyLimit,
                        })
                      : t('agenda.enabledIdleHint')
                    : t('agenda.readOnlyHint')}
              </p>

              {agendaError && (
                <p role="alert" className="text-[11px] text-destructive">
                  {agendaError}
                </p>
              )}
            </div>

            {/* 1. Waiting for User Decision / Blockers */}
            <section className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-medium text-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                  {t('agenda.waitingSectionTitle')}
                </span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {waitingItems.length}
                </span>
              </div>
              {waitingItems.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                  {t('drawer.emptyBlockers')}
                </p>
              ) : (
                <ul className="space-y-2">
                  {waitingItems.map(renderAgendaCard)}
                </ul>
              )}
            </section>

            {/* 2. Active & Monitored Goals */}
            <section className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-medium text-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <Target className="h-3.5 w-3.5 text-primary" />
                  {t('drawer.dashboardGoalsTitle')}
                </span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {activeItems.length}
                </span>
              </div>
              {activeItems.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                  {t('drawer.emptyGoals')}
                </p>
              ) : (
                <ul className="space-y-2">
                  {activeItems.map(renderAgendaCard)}
                </ul>
              )}
            </section>

            {/* 3. Recently Resolved / Dropped (collapsed by default so closed items never clutter the main view) */}
            {resolvedItems.length > 0 && (
              <details className="rounded-xl border border-border/60 bg-muted/15 px-3 py-2">
                <summary className="flex cursor-pointer select-none items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>{t('agenda.resolvedSectionTitle')}</span>
                  </span>
                  <span className="text-[11px] tabular-nums">{resolvedItems.length}</span>
                </summary>
                <ul className="mt-2.5 space-y-2">
                  {resolvedItems.map(renderAgendaCard)}
                </ul>
              </details>
            )}
          </div>
        ) : activeTab === 'memory' ? (
          <div className="space-y-3">
            {/* Dreaming status & manual trigger */}
            <div className="rounded-lg border border-border/75 bg-muted/20 px-3 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <MoonStar className="h-3.5 w-3.5 flex-shrink-0 text-indigo-500 dark:text-indigo-400" />
                    <span>{t('drawer.dreamTitle')}</span>
                    {dreamState?.lastDreamAtMs && (
                      <span className="text-[10px] font-normal tabular-nums text-muted-foreground">
                        · {formatMemoryTimestamp(dreamState.lastDreamAtMs)}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                    {dreamState?.lastStatus === 'failed' && dreamState.lastError
                      ? t('drawer.dreamLastError', { error: dreamState.lastError })
                      : dreamState?.lastSummary
                        ? dreamState.lastSummary
                        : t('drawer.dreamNeverRun')}
                  </p>
                </div>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => void handleRunDream()}
                    disabled={dreaming || rebuilding}
                    className="inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-indigo-300/70 bg-indigo-50/70 px-2.5 py-1 text-[11px] font-medium text-indigo-700 transition-colors hover:bg-indigo-100/80 disabled:opacity-50 dark:border-indigo-700/60 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-950/70"
                  >
                    {dreaming ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <MoonStar className="h-3 w-3" />
                    )}
                    <span>{dreaming ? t('drawer.dreamingAction') : t('drawer.dreamNowAction')}</span>
                  </button>
                )}
              </div>
              {knowledgeError && (
                <p className="mt-1.5 text-[11px] text-destructive">{knowledgeError}</p>
              )}
            </div>

            {/* Pending high-risk dream proposal review card */}
            {dreamState?.pendingProposal && (
              <div className="space-y-2 rounded-lg border border-amber-300/80 bg-amber-50/70 px-3 py-2.5 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-100">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>{t('drawer.dreamProposalTitle')}</span>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed opacity-90">
                      {dreamState.pendingProposal.summary}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1 text-[10px]">
                  {dreamState.pendingProposal.riskReasons.map((reason) => (
                    <span
                      key={reason}
                      className="rounded bg-amber-200/70 px-1.5 py-0.5 font-medium text-amber-900 dark:bg-amber-900/50 dark:text-amber-200"
                    >
                      {t(`drawer.dreamRisk_${reason}`)}
                    </span>
                  ))}
                </div>
                <div className="text-[11px] opacity-85">
                  {t('drawer.dreamProposalStats', {
                    upserted: dreamState.pendingProposal.stats.coreUpserted,
                    retired: dreamState.pendingProposal.stats.coreRetired,
                    deletedNotes: dreamState.pendingProposal.stats.knowledgeDeleted,
                    cleanedEpisodes: dreamState.pendingProposal.stats.episodesCleaned,
                  })}
                </div>
                {dreamState.pendingProposal.retireFactsPreview && dreamState.pendingProposal.retireFactsPreview.length > 0 && (
                  <div className="space-y-1 rounded-md bg-amber-100/60 px-2 py-1.5 text-[11px] dark:bg-amber-950/50">
                    <div className="font-medium">{t('drawer.dreamProposalRetireListTitle')}</div>
                    <ul className="list-disc space-y-0.5 pl-4 opacity-90">
                      {dreamState.pendingProposal.retireFactsPreview.map((item) => (
                        <li key={item.recordId} className="break-words">{item.content}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {dreamState.pendingProposal.promoteCandidatesPreview && dreamState.pendingProposal.promoteCandidatesPreview.length > 0 && (
                  <div className="space-y-1 rounded-md bg-amber-100/60 px-2 py-1.5 text-[11px] dark:bg-amber-950/50">
                    <div className="font-medium">{t('drawer.dreamProposalPromoteListTitle')}</div>
                    <ul className="list-disc space-y-0.5 pl-4 opacity-90">
                      {dreamState.pendingProposal.promoteCandidatesPreview.map((text, idx) => (
                        <li key={idx} className="break-words">{text}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {!isReadOnly && (
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={proposalBusy}
                      onClick={() => void handleApplyDreamProposal(dreamState.pendingProposal!.proposalId)}
                      className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-amber-700 disabled:opacity-50"
                    >
                      <Check className="h-3 w-3" />
                      <span>{t('drawer.dreamProposalApply')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={proposalBusy}
                      onClick={() => void handleDismissDreamProposal(dreamState.pendingProposal!.proposalId)}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-400/70 px-2.5 py-1 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100/70 disabled:opacity-50 dark:border-amber-700 dark:text-amber-200 dark:hover:bg-amber-900/40"
                    >
                      <X className="h-3 w-3" />
                      <span>{t('drawer.dreamProposalDismiss')}</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Topic knowledge notes (.bot/knowledge/*.md) & read-only cold archive */}
            {(knowledgeNotes.length > 0 || archiveNote) && (
              <details className="rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs">
                <summary className="flex cursor-pointer select-none items-center justify-between text-xs font-medium text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <BookOpen className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>{t('drawer.knowledgeNotesTitle')}</span>
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {knowledgeNotes.length + (archiveNote ? 1 : 0)}
                  </span>
                </summary>
                <ul className="mt-2 space-y-1.5">
                  {knowledgeNotes.map((note) => {
                    const isOpen = openNote?.slug === note.slug;
                    const isLoadingNote = loadingNoteSlug === note.slug;
                    return (
                      <li key={note.slug} className="rounded-md border border-border/60 bg-background/80">
                        <button
                          type="button"
                          onClick={() => void selectNote(note.slug)}
                          className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-foreground">{note.title}</div>
                            <div className="truncate text-[10px] text-muted-foreground">{note.relPath}</div>
                          </div>
                          {isLoadingNote ? (
                            <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin text-muted-foreground" />
                          ) : isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                          )}
                        </button>
                        {isOpen && openNote && (
                          <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words border-t border-border/50 bg-muted/25 px-2.5 py-2 font-sans text-[11px] leading-relaxed text-foreground">
                            {openNote.content}
                          </pre>
                        )}
                      </li>
                    );
                  })}
                  {archiveNote && (
                    <li className="rounded-md border border-dashed border-border/70 bg-muted/20">
                      <button
                        type="button"
                        onClick={() => void selectNote(archiveNote.slug)}
                        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 truncate font-medium text-foreground">
                            <Archive className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                            <span className="truncate">{t('drawer.coldArchiveTitle')}</span>
                          </div>
                          <div className="truncate text-[10px] text-muted-foreground">{archiveNote.relPath}</div>
                        </div>
                        {loadingNoteSlug === archiveNote.slug ? (
                          <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin text-muted-foreground" />
                        ) : openNote?.slug === archiveNote.slug ? (
                          <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                        )}
                      </button>
                      {openNote?.slug === archiveNote.slug && (
                        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words border-t border-border/50 bg-muted/25 px-2.5 py-2 font-sans text-[11px] leading-relaxed text-foreground">
                          {openNote.content}
                        </pre>
                      )}
                    </li>
                  )}
                </ul>
              </details>
            )}

            {/* Pending staged memory candidates (.bot/memory-candidates.json) */}
            {(memoryCandidates.length > 0 || candidatesError) && (
              <details className="rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs">
                <summary className="flex cursor-pointer select-none items-center justify-between text-xs font-medium text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Hourglass className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                    <span>{t('drawer.candidatesTitle')}</span>
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {memoryCandidates.length}
                  </span>
                </summary>
                <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t('drawer.candidatesHint')}
                </p>
                {candidatesError && (
                  <p className="mt-1 text-[11px] text-destructive">{candidatesError}</p>
                )}
                {memoryCandidates.length > 0 && (
                  <ul className="mt-2 space-y-1.5">
                    {memoryCandidates.map((cand) => {
                      const isBusy = busyCandidateId === cand.id;
                      return (
                        <li
                          key={cand.id}
                          className="space-y-1.5 rounded-md border border-border/60 bg-background/80 p-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                {t(`drawer.category${cand.category[0].toUpperCase()}${cand.category.slice(1)}`)}
                              </span>
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {t(`drawer.source_${cand.sourceType}`)}
                              </span>
                              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                                {t('drawer.candidateSeenBadge', { count: cand.seenCount })}
                              </span>
                              <MemoryMetaBadges slotKey={cand.slotKey} validUntilMs={cand.validUntilMs} />
                            </div>
                            <span className="text-[10px] tabular-nums text-muted-foreground">
                              {formatMemoryTimestamp(cand.lastSeenAtMs)}
                            </span>
                          </div>
                          <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                            {cand.content}
                          </p>
                          {!isReadOnly && (
                            <div className="flex items-center justify-end gap-1.5 pt-0.5">
                              <button
                                type="button"
                                disabled={Boolean(busyCandidateId)}
                                onClick={() => void handlePromoteCandidate(cand.id)}
                                className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/5 px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
                              >
                                <ArrowUpRight className="h-3 w-3" />
                                <span>
                                  {isBusy && busyCandidateAction === 'promote'
                                    ? t('drawer.candidatePromoting')
                                    : t('drawer.candidatePromoteAction')}
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyCandidateId)}
                                onClick={() => void handleDismissCandidate(cand.id)}
                                className="inline-flex items-center gap-1 rounded border border-border/70 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-700 disabled:opacity-50 dark:hover:border-red-800 dark:hover:bg-red-950/40 dark:hover:text-red-300"
                              >
                                <X className="h-3 w-3" />
                                <span>
                                  {isBusy && busyCandidateAction === 'dismiss'
                                    ? t('drawer.candidateDismissing')
                                    : t('drawer.candidateDismissAction')}
                                </span>
                              </button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </details>
            )}

            {/* Search & rebuild row */}
            <form onSubmit={handleSearchSubmit} className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchDraft}
                  onChange={(event) => setSearchDraft(event.target.value)}
                  placeholder={t('drawer.searchPlaceholder')}
                  className="h-8 pl-8 pr-7 text-xs"
                />
                {searchDraft && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDraft('');
                      setCommittedQuery('');
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
              <Button type="submit" variant="outline" size="sm" className="h-8 px-2.5 text-xs">
                {t('drawer.searchAction')}
              </Button>
            </form>

            {/* Category filter, audit toggle & rebuild */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ActionMenu
                  label={
                    categoryFilter === 'all'
                      ? t('drawer.filterAllCategories')
                      : categoryFilter === 'decision'
                        ? t('drawer.categoryDecision')
                        : categoryFilter === 'experience'
                          ? t('drawer.categoryExperience')
                          : categoryFilter === 'preference'
                            ? t('drawer.categoryPreference')
                            : t('drawer.categoryObservation')
                  }
                  ariaLabel={t('drawer.filterAllCategories')}
                  align="left"
                  variant="outline"
                  size="sm"
                  triggerClassName="h-7 gap-1 px-2 text-[11px] font-normal text-foreground"
                  menuClassName="min-w-[140px]"
                  items={[
                    {
                      key: 'all',
                      label: t('drawer.filterAllCategories'),
                      icon: categoryFilter === 'all' ? Check : undefined,
                      onSelect: () => setCategoryFilter('all'),
                    },
                    {
                      key: 'decision',
                      label: t('drawer.categoryDecision'),
                      icon: categoryFilter === 'decision' ? Check : undefined,
                      onSelect: () => setCategoryFilter('decision'),
                    },
                    {
                      key: 'experience',
                      label: t('drawer.categoryExperience'),
                      icon: categoryFilter === 'experience' ? Check : undefined,
                      onSelect: () => setCategoryFilter('experience'),
                    },
                    {
                      key: 'preference',
                      label: t('drawer.categoryPreference'),
                      icon: categoryFilter === 'preference' ? Check : undefined,
                      onSelect: () => setCategoryFilter('preference'),
                    },
                    {
                      key: 'observation',
                      label: t('drawer.categoryObservation'),
                      icon: categoryFilter === 'observation' ? Check : undefined,
                      onSelect: () => setCategoryFilter('observation'),
                    },
                  ]}
                />
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={includeInvalidated}
                    onChange={(event) => setIncludeInvalidated(event.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-primary"
                  />
                  <span>{t('drawer.includeInvalidated')}</span>
                </label>
              </div>

              <button
                type="button"
                onClick={() => void handleRebuild()}
                disabled={rebuilding}
                className="inline-flex items-center gap-1 rounded-md border border-border/70 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3 w-3', rebuilding && 'animate-spin')} />
                <span>{rebuilding ? t('drawer.rebuildingIndex') : t('drawer.rebuildIndex')}</span>
              </button>
            </div>

            {memoryNotice && (
              <div className="flex items-start justify-between gap-2 rounded-md border border-blue-200 bg-blue-50/75 px-2.5 py-2 text-[11px] text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/35 dark:text-blue-300">
                <div className="flex items-start gap-1.5">
                  <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                  <span>{memoryNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setMemoryNoticeEntry(null)}
                  className="flex-shrink-0 text-blue-600/70 hover:text-blue-800 dark:text-blue-300"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}

            {memoryError && (
              <div className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                {memoryError}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>{t('drawer.memoryCount', { count: total })}</span>
              {memoryLoading && (
                <span role="status" className="inline-flex items-center gap-1 text-primary">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{t('drawer.loadingMemory')}</span>
                </span>
              )}
            </div>

            {memoryLoading && records.length === 0 ? (
              <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                {t('drawer.loadingMemory')}
              </div>
            ) : records.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
                {t('drawer.emptyMemory')}
              </div>
            ) : (
              <div
                aria-busy={memoryLoading}
                className={cn(
                  'space-y-2.5 transition-opacity',
                  memoryLoading && 'pointer-events-none opacity-50',
                )}
              >
                {records.map((record) => {
                  const isInvalidating = invalidatingId === record.recordId;
                  return (
                    <article
                      key={record.recordId}
                      className={cn(
                        'space-y-2 rounded-lg border p-3 text-xs transition-colors',
                        record.invalidated || record.expired
                          ? 'border-border/50 bg-muted/35 opacity-70'
                          : 'border-border/80 bg-card',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            {t(`drawer.category${record.category[0].toUpperCase()}${record.category.slice(1)}`)}
                          </span>
                          {record.sourceType && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {t(`drawer.source_${record.sourceType}`)}
                            </span>
                          )}
                          <span className="text-[10px] text-muted-foreground">
                            {t('drawer.importance', { value: record.importance })}
                          </span>
                          {!record.invalidated && !record.expired && (
                            <span
                              className={cn(
                                'rounded px-1.5 py-0.5 text-[10px] tabular-nums',
                                (record.recallCount ?? 0) > 0
                                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-muted/70 text-muted-foreground',
                              )}
                              title={record.lastRecalledAtMs ? formatMemoryTimestamp(record.lastRecalledAtMs) : undefined}
                            >
                              {(record.recallCount ?? 0) > 0
                                ? t('drawer.recallCountBadge', { count: record.recallCount })
                                : t('drawer.recallZeroBadge')}
                            </span>
                          )}
                          <MemoryMetaBadges
                            slotKey={record.slotKey}
                            validUntilMs={record.expired ? undefined : record.validUntilMs}
                          />
                          {record.expired && (
                            <span
                              className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-red-700 dark:bg-red-900/40 dark:text-red-300"
                              title={record.validUntilMs ? formatMemoryTimestamp(record.validUntilMs) : undefined}
                            >
                              {record.validUntilMs
                                ? t('drawer.expiredAtBadge', { date: formatMemoryDate(record.validUntilMs) })
                                : t('drawer.expiredBadge')}
                            </span>
                          )}
                          {record.invalidated && (
                            <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-900/40 dark:text-red-300">
                              {t('drawer.invalidatedBadge')}
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] tabular-nums text-muted-foreground">
                          {formatMemoryTimestamp(record.recordedAtMs)}
                        </span>
                      </div>

                      <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                        {record.content}
                      </p>

                      {record.evidenceNote && (
                        <p className="text-[11px] text-muted-foreground">
                          {t('drawer.evidenceNote', { value: record.evidenceNote })}
                        </p>
                      )}

                      {record.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {record.tags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
                        {record.sourceSessionId && onNavigateToSession ? (
                          <button
                            type="button"
                            disabled={memoryLoading}
                            onClick={() => handleJumpToSession(record.sourceSessionId as string)}
                            className="inline-flex min-w-0 items-center gap-1 truncate text-[11px] text-primary hover:underline disabled:opacity-50"
                          >
                            <ExternalLink className="h-3 w-3 flex-shrink-0" />
                            <span className="truncate">{t('drawer.sourceSession')}</span>
                          </button>
                        ) : (
                          <span />
                        )}

                        <div className="flex items-center gap-1.5">
                          {record.lastOpId && !isReadOnly && (
                            <button
                              type="button"
                              disabled={undoingOpId === record.lastOpId || memoryLoading}
                              onClick={() => void handleUndoOp(record.lastOpId as string)}
                              className="inline-flex items-center gap-1 rounded border border-border/70 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-primary disabled:opacity-50"
                            >
                              <RotateCcw className="h-3 w-3" />
                              <span>{undoingOpId === record.lastOpId ? t('drawer.undoing') : t('drawer.undoAction')}</span>
                            </button>
                          )}
                          {!record.invalidated && !isReadOnly && (
                            <button
                              type="button"
                              disabled={isInvalidating || memoryLoading}
                              onClick={() => void handleInvalidate(record.recordId)}
                              className="inline-flex items-center gap-1 rounded border border-border/70 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-700 disabled:opacity-50 dark:hover:border-red-800 dark:hover:bg-red-950/40 dark:hover:text-red-300"
                            >
                              <Ban className="h-3 w-3" />
                              <span>{isInvalidating ? t('drawer.invalidating') : t('drawer.invalidateAction')}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}

                {hasMore && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void loadMore()}
                    disabled={loadingMore || memoryLoading}
                    className="w-full text-xs"
                  >
                    {loadingMore ? t('sidebar.loading') : t('drawer.loadMore')}
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {/* Activity filter pills & refresh */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    { key: 'all', label: t('activity.filterAll') },
                    { key: 'dream', label: t('activity.typeDream') },
                    { key: 'consolidation', label: t('activity.typeConsolidation') },
                    { key: 'agenda_check', label: t('activity.typeAgendaCheck') },
                    { key: 'title_generation', label: t('activity.typeTitleGeneration') },
                    { key: 'scheduled_job', label: t('activity.typeScheduledJob') },
                    { key: 'archive', label: t('activity.typeArchive') },
                  ] as const
                ).map(({ key, label }) => {
                  const selected = activityFilter === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setActivityFilter(key)}
                      className={cn(
                        'rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors',
                        selected
                          ? 'border-primary/40 bg-primary/10 text-primary'
                          : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => void reloadActivity()}
                disabled={activityLoading}
                className="inline-flex items-center gap-1 rounded-md border border-border/70 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3 w-3', activityLoading && 'animate-spin')} />
                <span>{t('activity.refresh')}</span>
              </button>
            </div>

            {activityError && (
              <div className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                {activityError}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>{t('activity.totalCount', { count: activityTotal })}</span>
              {activitySummary && (
                <span className="tabular-nums">
                  {t('activity.summary7d', {
                    runs: activitySummary.totalRuns,
                    tokens: formatTokensCompact(activitySummary.totalTokens) || '0',
                  })}
                  {formatCostUsdCompact(activitySummary.totalCostUsd)
                    ? ` · ${formatCostUsdCompact(activitySummary.totalCostUsd)}`
                    : ''}
                </span>
              )}
            </div>

            {activityLoading && activityEntries.length === 0 ? (
              <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                {t('activity.loading')}
              </div>
            ) : activityEntries.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
                {t('activity.empty')}
              </div>
            ) : (
              <div
                aria-busy={activityLoading}
                className={cn(
                  'space-y-2.5 transition-opacity',
                  activityLoading && 'pointer-events-none opacity-50',
                )}
              >
                {activityEntries.map((entry: BotActivityEntry) => {
                  const typeLabel = entry.type === 'dream'
                    ? t('activity.typeDream')
                    : entry.type === 'consolidation'
                      ? t('activity.typeConsolidation')
                      : entry.type === 'agenda_check'
                        ? t('activity.typeAgendaCheck')
                        : entry.type === 'title_generation'
                          ? t('activity.typeTitleGeneration')
                          : entry.type === 'scheduled_job'
                            ? t('activity.typeScheduledJob')
                            : t('activity.typeArchive');
                  const statusClass = entry.status === 'running'
                    ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                    : entry.status === 'completed'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : entry.status === 'failed'
                        ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                        : entry.status === 'preempted'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-muted text-muted-foreground';
                  const statusLabel = entry.status === 'running'
                    ? t('activity.statusRunning')
                    : entry.status === 'completed'
                      ? t('activity.statusCompleted')
                      : entry.status === 'failed'
                        ? t('activity.statusFailed')
                        : entry.status === 'preempted'
                          ? t('activity.statusPreempted')
                          : t('activity.statusSkipped');
                  const durationText = formatDurationCompact(entry.durationMs);
                  const tokensText = formatTokensCompact(entry.usage?.totalTokens);
                  const costText = formatCostUsdCompact(entry.usage?.costUsd);
                  const details = entry.details;
                  const upsertedNotes = Array.isArray(details?.upsertedNotes)
                    ? details.upsertedNotes.filter((item): item is string => typeof item === 'string')
                    : [];
                  const cleanedEpisodes = Array.isArray(details?.cleanedEpisodes)
                    ? details.cleanedEpisodes.filter((item): item is string => typeof item === 'string')
                    : [];
                  const upsertedFacts = Array.isArray(details?.upsertedFacts)
                    ? details.upsertedFacts.filter((item): item is string => typeof item === 'string')
                    : [];
                  const backupDir = typeof details?.backupDir === 'string' ? details.backupDir : null;
                  const hasRichDetails = upsertedNotes.length > 0
                    || cleanedEpisodes.length > 0
                    || upsertedFacts.length > 0
                    || Boolean(backupDir);

                  return (
                    <article
                      key={entry.id}
                      className="space-y-1.5 rounded-lg border border-border/80 bg-card p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            {typeLabel}
                          </span>
                          <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', statusClass)}>
                            {statusLabel}
                          </span>
                          {durationText && (
                            <span className="text-[10px] tabular-nums text-muted-foreground">
                              {durationText}
                            </span>
                          )}
                          {tokensText && (
                            <span className="rounded bg-muted px-1 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                              {tokensText} tok
                            </span>
                          )}
                          {costText && (
                            <span className="rounded bg-muted px-1 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                              {costText}
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] tabular-nums text-muted-foreground">
                          {formatMemoryTimestamp(entry.atMs)}
                        </span>
                      </div>

                      <p className="break-words leading-relaxed text-foreground">{entry.summary}</p>

                      {entry.error && (
                        <p className="break-words text-[11px] text-destructive">{entry.error}</p>
                      )}

                      {(entry.provider || entry.model) && (
                        <div className="text-[10px] text-muted-foreground">
                          {[entry.provider, entry.model].filter(Boolean).join(' · ')}
                        </div>
                      )}

                      {hasRichDetails && (
                        <details className="rounded-md bg-muted/35 px-2 py-1.5 text-[11px] text-muted-foreground">
                          <summary className="cursor-pointer select-none font-medium text-foreground/85">
                            {t('activity.detailsToggle')}
                          </summary>
                          <div className="mt-1.5 space-y-1">
                            {upsertedNotes.length > 0 && (
                              <div>
                                <span className="font-medium text-foreground">{t('activity.detailNotes')}</span>{' '}
                                <span className="font-mono text-[10px]">{upsertedNotes.join(', ')}</span>
                              </div>
                            )}
                            {cleanedEpisodes.length > 0 && (
                              <div>
                                <span className="font-medium text-foreground">{t('activity.detailEpisodes')}</span>{' '}
                                <span className="font-mono text-[10px]">{cleanedEpisodes.join(', ')}</span>
                              </div>
                            )}
                            {upsertedFacts.length > 0 && (
                              <ul className="list-disc space-y-0.5 pl-4">
                                {upsertedFacts.map((fact, idx) => (
                                  <li key={idx} className="break-words">{fact}</li>
                                ))}
                              </ul>
                            )}
                            {backupDir && (
                              <div className="truncate font-mono text-[10px]">
                                {t('activity.detailBackup', { path: backupDir })}
                              </div>
                            )}
                          </div>
                        </details>
                      )}

                      {entry.sessionId && onNavigateToSession && (
                        <div className="border-t border-border/50 pt-1.5">
                          <button
                            type="button"
                            onClick={() => handleJumpToSession(entry.sessionId as string)}
                            className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                          >
                            <ExternalLink className="h-3 w-3" />
                            <span>{t('drawer.sourceSession')}</span>
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}

                {activityHasMore && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void loadMoreActivity()}
                    disabled={activityLoadingMore || activityLoading}
                    className="w-full text-xs"
                  >
                    {activityLoadingMore ? t('sidebar.loading') : t('drawer.loadMore')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
