import { useCallback, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  Ban,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Info,
  Loader2,
  Pencil,
  RefreshCw,
  Search,
  Target,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { BOT_WORKING_STATE_MAX_BYTES } from '@/shared/constants';
import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { ActionMenu, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type {
  BotMemoryCategory,
  BotMemoryTier,
  BotPatchWorkingStatePayload,
  BotSummary,
} from '@/shared/types';
import { BotFollowups } from '@/modules/bots/BotFollowups';
import { useBotDetail } from '@/modules/bots/hooks/useBotDetail';
import { useBotMemory } from '@/modules/bots/hooks/useBotMemory';
import {
  dispatchBotsChanged,
  formatMultilineList,
  measureWorkingStateBytes,
  parseMultilineList,
  readBotApiErrorMessage,
} from '@/modules/bots/utils/workingStateBytes';

type BotMemoryPanelProps = {
  botId: string;
  /** Optional already-loaded Bot summary so the header renders without flashing. */
  initialBot?: BotSummary | null;
  onClose: () => void;
  onNavigateToSession?: (sessionId: string) => void;
  /** Sends a structured workbench-refresh prompt into the active conversation so the Bot updates L1 via MCP. */
  onAskBotUpdateWorkbench?: () => void;
};

type PanelTab = 'workbench' | 'memory';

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

/**
 * Used by ChatInterface to dock the Bot's L1 Workbench and L2/L3 Memory Ledger
 * alongside the active conversation (collapsible inline side panel on wide viewports,
 * slide-over drawer on narrow viewports).
 */
export function BotMemoryPanel({
  botId,
  initialBot = null,
  onClose,
  onNavigateToSession,
  onAskBotUpdateWorkbench,
}: BotMemoryPanelProps) {
  const { t } = useTranslation('bots');
  const { bot: loadedBot, reload: reloadBot } = useBotDetail(botId);
  const bot = loadedBot ?? initialBot;

  // Active sub-tab inside the docked panel (`workbench` for L1, `memory` for L2/L3 ledger).
  const [activeTab, setActiveTab] = useState<PanelTab>('workbench');
  // Toggles between the default read-only living dashboard and low-frequency manual textarea editing.
  const [isEditingWorkbench, setIsEditingWorkbench] = useState(false);
  // Local unsaved L1 draft keyed by `${bot.botId}:${bot.updatedAt}`; resets automatically when server state advances.
  const [workbenchDraft, setWorkbenchDraft] = useState<{
    key: string;
    goalsText: string;
    blockersText: string;
    wakeupNote: string;
  } | null>(null);
  // True while persisting L1 workbench changes via `PATCH /api/bots/:botId/working-state`.
  const [savingWorkbench, setSavingWorkbench] = useState(false);
  // Error banner for workbench save failures.
  const [workbenchError, setWorkbenchError] = useState<string | null>(null);
  // Transient confirmation badge after saving the L1 workbench.
  const [workbenchSaved, setWorkbenchSaved] = useState(false);

  // Live text inside the memory search box before submission.
  const [searchDraft, setSearchDraft] = useState('');
  // Committed query sent to `GET /api/bots/:botId/memory`.
  const [committedQuery, setCommittedQuery] = useState('');
  // Active tier filter (`all`, `semantic`, or `episodic`).
  const [tierFilter, setTierFilter] = useState<BotMemoryTier | 'all'>('all');
  // Active category filter (`all`, `decision`, `experience`, `preference`, `observation`).
  const [categoryFilter, setCategoryFilter] = useState<BotMemoryCategory | 'all'>('all');
  // Whether invalidated ledger entries should also be displayed for audit.
  const [includeInvalidated, setIncludeInvalidated] = useState(false);
  // Informational notice after invalidating a memory or rebuilding the FTS5 index.
  const [memoryNotice, setMemoryNotice] = useState<string | null>(null);

  const isReadOnly = Boolean(bot && bot.status !== 'active');
  const serverDraftKey = bot ? `${bot.botId}:${bot.updatedAt}` : '';
  const baseGoalsText = bot ? formatMultilineList(bot.workingState.activeGoals) : '';
  const baseBlockersText = bot ? formatMultilineList(bot.workingState.blockers) : '';
  const baseWakeupNote = bot ? bot.workingState.nextWakeupNote : '';
  const activeDraft = workbenchDraft?.key === serverDraftKey ? workbenchDraft : null;
  const goalsText = activeDraft ? activeDraft.goalsText : baseGoalsText;
  const blockersText = activeDraft ? activeDraft.blockersText : baseBlockersText;
  const wakeupNote = activeDraft ? activeDraft.wakeupNote : baseWakeupNote;

  const updateWorkbenchField = (patch: Partial<{ goalsText: string; blockersText: string; wakeupNote: string }>) => {
    if (isReadOnly) {
      return;
    }
    setWorkbenchError(null);
    setWorkbenchDraft({
      key: serverDraftKey,
      goalsText: patch.goalsText ?? goalsText,
      blockersText: patch.blockersText ?? blockersText,
      wakeupNote: patch.wakeupNote ?? wakeupNote,
    });
  };

  const panelRef = useRef<HTMLElement | null>(null);
  useTopEscapeLayer(panelRef, true, onClose);

  const draftWorkingState = useMemo(() => ({
    activeGoals: parseMultilineList(goalsText),
    blockers: parseMultilineList(blockersText),
    nextWakeupNote: wakeupNote.trim(),
  }), [blockersText, goalsText, wakeupNote]);

  const usedBytes = useMemo(
    () => measureWorkingStateBytes(draftWorkingState),
    [draftWorkingState],
  );
  const byteRatio = Math.min(100, Math.round((usedBytes / BOT_WORKING_STATE_MAX_BYTES) * 100));
  const isOverByteLimit = usedBytes > BOT_WORKING_STATE_MAX_BYTES;
  const isNearByteLimit = !isOverByteLimit && usedBytes >= Math.floor(BOT_WORKING_STATE_MAX_BYTES * 0.8);

  const persistWorkingState = useCallback(async (
    patch: BotPatchWorkingStatePayload,
    options: { closeEditOnSuccess?: boolean } = {},
  ) => {
    if (isReadOnly) {
      return;
    }
    setSavingWorkbench(true);
    setWorkbenchError(null);
    setWorkbenchSaved(false);
    try {
      const response = await api.bots.patchWorkingState(botId, patch);
      if (!response.ok) {
        setWorkbenchError(await readBotApiErrorMessage(response, `HTTP ${response.status}`));
        return;
      }
      dispatchBotsChanged(botId);
      setWorkbenchDraft(null);
      await reloadBot();
      if (options.closeEditOnSuccess) {
        setIsEditingWorkbench(false);
      }
      setWorkbenchSaved(true);
      window.setTimeout(() => setWorkbenchSaved(false), 2500);
    } catch (err) {
      setWorkbenchError(err instanceof Error ? err.message : 'Failed to save workbench.');
    } finally {
      setSavingWorkbench(false);
    }
  }, [botId, isReadOnly, reloadBot]);

  const handleSaveWorkbench = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (isReadOnly || isOverByteLimit) {
      return;
    }
    await persistWorkingState(draftWorkingState, { closeEditOnSuccess: true });
  }, [draftWorkingState, isOverByteLimit, isReadOnly, persistWorkingState]);

  const handleCompleteGoal = useCallback((indexToRemove: number) => {
    if (!bot || isReadOnly || savingWorkbench) {
      return;
    }
    const nextGoals = bot.workingState.activeGoals.filter((_, idx) => idx !== indexToRemove);
    // Patch only `activeGoals` so concurrent MCP updates to blockers or wakeup notes are never overwritten.
    void persistWorkingState({ activeGoals: nextGoals });
  }, [bot, isReadOnly, persistWorkingState, savingWorkbench]);

  const handleResolveBlocker = useCallback((indexToRemove: number) => {
    if (!bot || isReadOnly || savingWorkbench) {
      return;
    }
    const nextBlockers = bot.workingState.blockers.filter((_, idx) => idx !== indexToRemove);
    // Patch only `blockers` so concurrent MCP updates to goals or wakeup notes are never overwritten.
    void persistWorkingState({ blockers: nextBlockers });
  }, [bot, isReadOnly, persistWorkingState, savingWorkbench]);

  const {
    records,
    total,
    hasMore,
    loading: memoryLoading,
    loadingMore,
    error: memoryError,
    invalidatingId,
    rebuilding,
    loadMore,
    invalidateRecord,
    rebuildIndex,
  } = useBotMemory({
    botId,
    query: committedQuery,
    tier: tierFilter,
    category: categoryFilter,
    includeInvalidated,
    enabled: Boolean(botId),
  });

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
      setMemoryNotice(t('notices.memoryInvalidatedHint'));
    }
  };

  const handleRebuild = async () => {
    const indexedCount = await rebuildIndex();
    if (indexedCount !== null) {
      setMemoryNotice(t('notices.indexRebuilt', { count: indexedCount }));
    }
  };

  const handleJumpToSession = (targetSessionId: string) => {
    onNavigateToSession?.(targetSessionId);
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
        <div role="tablist" className="grid grid-cols-2 rounded-lg bg-muted/60 p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'workbench'}
            onClick={() => setActiveTab('workbench')}
            className={cn(
              'rounded-md px-2.5 py-1.5 text-xs font-medium transition-all',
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
              'flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-all',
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
          isEditingWorkbench && !isReadOnly ? (
            <form onSubmit={handleSaveWorkbench} className="space-y-4">
              {/* Live 2048-byte budget bar while manually editing */}
              <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/25 p-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium tabular-nums text-foreground">
                    {t('drawer.byteUsage', { used: usedBytes, max: BOT_WORKING_STATE_MAX_BYTES })}
                  </span>
                  <span
                    className={cn(
                      'font-medium tabular-nums',
                      isOverByteLimit
                        ? 'text-red-600 dark:text-red-400'
                        : isNearByteLimit
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-emerald-600 dark:text-emerald-400',
                    )}
                  >
                    {byteRatio}%
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    role="progressbar"
                    aria-valuenow={usedBytes}
                    aria-valuemin={0}
                    aria-valuemax={BOT_WORKING_STATE_MAX_BYTES}
                    className={cn(
                      'h-full rounded-full transition-all duration-150',
                      isOverByteLimit
                        ? 'bg-red-500'
                        : isNearByteLimit
                          ? 'bg-amber-500'
                          : 'bg-emerald-500',
                    )}
                    style={{ width: `${byteRatio}%` }}
                  />
                </div>
                {isOverByteLimit && (
                  <p className="text-[11px] text-red-600 dark:text-red-400">
                    {t('drawer.byteOverLimit', { max: BOT_WORKING_STATE_MAX_BYTES })}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bot-l1-goals" className="block text-xs font-medium text-foreground">
                  {t('drawer.activeGoalsLabel')}
                </label>
                <textarea
                  id="bot-l1-goals"
                  value={goalsText}
                  disabled={isReadOnly}
                  onChange={(event) => updateWorkbenchField({ goalsText: event.target.value })}
                  placeholder={t('drawer.activeGoalsPlaceholder')}
                  rows={4}
                  className="w-full resize-y rounded-md border border-input bg-muted/35 px-2.5 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70 dark:bg-muted/30"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bot-l1-blockers" className="block text-xs font-medium text-foreground">
                  {t('drawer.blockersLabel')}
                </label>
                <textarea
                  id="bot-l1-blockers"
                  value={blockersText}
                  disabled={isReadOnly}
                  onChange={(event) => updateWorkbenchField({ blockersText: event.target.value })}
                  placeholder={t('drawer.blockersPlaceholder')}
                  rows={3}
                  className="w-full resize-y rounded-md border border-input bg-muted/35 px-2.5 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70 dark:bg-muted/30"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bot-l1-wakeup" className="block text-xs font-medium text-foreground">
                  {t('drawer.nextWakeupNoteLabel')}
                </label>
                <textarea
                  id="bot-l1-wakeup"
                  value={wakeupNote}
                  disabled={isReadOnly}
                  onChange={(event) => updateWorkbenchField({ wakeupNote: event.target.value })}
                  placeholder={t('drawer.nextWakeupNotePlaceholder')}
                  rows={3}
                  className="w-full resize-y rounded-md border border-input bg-muted/35 px-2.5 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70 dark:bg-muted/30"
                />
              </div>

              {workbenchError && (
                <div className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                  {workbenchError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={savingWorkbench}
                  onClick={() => {
                    setWorkbenchDraft(null);
                    setWorkbenchError(null);
                    setIsEditingWorkbench(false);
                  }}
                >
                  {t('actions.cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={isReadOnly || savingWorkbench || isOverByteLimit}
                >
                  {savingWorkbench ? t('actions.saving') : t('drawer.saveWorkbench')}
                </Button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              {/* Auto-maintenance caption + low-frequency secondary actions */}
              {!isReadOnly && (
                <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/25 px-2.5 py-1.5">
                  <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                    {t('drawer.autoSyncHint')}
                  </span>
                  <div className="flex flex-shrink-0 items-center gap-1">
                    {onAskBotUpdateWorkbench && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={savingWorkbench}
                        onClick={() => {
                          onAskBotUpdateWorkbench();
                          onClose();
                        }}
                        className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        <RefreshCw className="h-3 w-3" />
                        <span>{t('drawer.askBotUpdateWorkbench')}</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setWorkbenchError(null);
                        setIsEditingWorkbench(true);
                      }}
                      className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>{t('drawer.manualEditAction')}</span>
                    </Button>
                  </div>
                </div>
              )}

              {bot && !isReadOnly && <BotFollowups key={botId} botId={botId} goals={bot.workingState.activeGoals} />}

              {/* Active Goals living list */}
              <section className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-medium text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Target className="h-3.5 w-3.5 text-primary" />
                    {t('drawer.dashboardGoalsTitle')}
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {bot?.workingState.activeGoals.length ?? 0}
                  </span>
                </div>
                {(bot?.workingState.activeGoals.length ?? 0) === 0 ? (
                  <p className="rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                    {t('drawer.emptyGoals')}
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {bot?.workingState.activeGoals.map((goal, index) => (
                      <li
                        key={`${index}-${goal}`}
                        className="flex items-start justify-between gap-2 rounded-lg border border-border/70 bg-card/70 px-3 py-2 text-xs text-foreground"
                      >
                        <span className="min-w-0 flex-1 leading-relaxed">{goal}</span>
                        {!isReadOnly && (
                          <button
                            type="button"
                            disabled={savingWorkbench}
                            onClick={() => handleCompleteGoal(index)}
                            aria-label={t('drawer.completeGoalAria', { goal })}
                            title={t('drawer.completeGoalTooltip')}
                            className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-emerald-500/15 hover:text-emerald-600 disabled:opacity-40 dark:hover:text-emerald-400"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Blockers list */}
              <section className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-medium text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                    {t('drawer.dashboardBlockersTitle')}
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {bot?.workingState.blockers.length ?? 0}
                  </span>
                </div>
                {(bot?.workingState.blockers.length ?? 0) === 0 ? (
                  <p className="rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                    {t('drawer.emptyBlockers')}
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {bot?.workingState.blockers.map((blocker, index) => (
                      <li
                        key={`${index}-${blocker}`}
                        className="flex items-start justify-between gap-2 rounded-lg border border-amber-300/60 bg-amber-50/60 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/50 dark:bg-amber-950/25 dark:text-amber-200"
                      >
                        <span className="min-w-0 flex-1 leading-relaxed">{blocker}</span>
                        {!isReadOnly && (
                          <button
                            type="button"
                            disabled={savingWorkbench}
                            onClick={() => handleResolveBlocker(index)}
                            aria-label={t('drawer.resolveBlockerAria', { blocker })}
                            title={t('drawer.resolveBlockerTooltip')}
                            className="flex-shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
                          >
                            {t('drawer.resolveBlockerAction')}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Next Wakeup Note */}
              <section className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{t('drawer.nextWakeupNoteLabel')}</span>
                </div>
                {bot?.workingState.nextWakeupNote ? (
                  <blockquote className="rounded-lg border-l-2 border-primary/50 bg-muted/30 px-3 py-2 text-xs leading-relaxed text-foreground">
                    {bot.workingState.nextWakeupNote}
                  </blockquote>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                    {t('drawer.emptyWakeupNote')}
                  </p>
                )}
              </section>

              {workbenchError && (
                <div className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                  {workbenchError}
                </div>
              )}

              {workbenchSaved && (
                <div className="inline-flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
                  <Check className="h-3.5 w-3.5" />
                  {t('drawer.workbenchSaved')}
                </div>
              )}

              {/* Subtle 2048-byte footer; expands to prominent warning bar only at >= 80% */}
              {isNearByteLimit || isOverByteLimit ? (
                <div className="space-y-1.5 rounded-lg border border-amber-300/70 bg-amber-50/60 p-2.5 dark:border-amber-800/60 dark:bg-amber-950/25">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium tabular-nums text-foreground">
                      {t('drawer.byteUsage', { used: usedBytes, max: BOT_WORKING_STATE_MAX_BYTES })}
                    </span>
                    <span
                      className={cn(
                        'font-medium tabular-nums',
                        isOverByteLimit
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-amber-600 dark:text-amber-400',
                      )}
                    >
                      {byteRatio}%
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      role="progressbar"
                      aria-valuenow={usedBytes}
                      aria-valuemin={0}
                      aria-valuemax={BOT_WORKING_STATE_MAX_BYTES}
                      className={cn(
                        'h-full rounded-full transition-all duration-150',
                        isOverByteLimit ? 'bg-red-500' : 'bg-amber-500',
                      )}
                      style={{ width: `${byteRatio}%` }}
                    />
                  </div>
                </div>
              ) : (
                <p className="pt-1 text-right text-[11px] tabular-nums text-muted-foreground/75">
                  {t('drawer.byteFooterCompact', {
                    percent: byteRatio,
                    used: usedBytes,
                    max: BOT_WORKING_STATE_MAX_BYTES,
                  })}
                </p>
              )}
            </div>
          )
        ) : (
          <div className="space-y-3">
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

            {/* Filters & rebuild */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(['all', 'semantic', 'episodic'] as const).map((tier) => {
                const isActiveTier = tierFilter === tier;
                return (
                  <button
                    key={tier}
                    type="button"
                    aria-pressed={isActiveTier}
                    onClick={() => setTierFilter(tier)}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                      isActiveTier
                        ? 'border-primary/40 bg-primary/10 text-primary'
                        : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {isActiveTier && memoryLoading && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    <span>
                      {tier === 'all'
                        ? t('drawer.filterAllTiers')
                        : tier === 'semantic'
                          ? t('drawer.tierSemantic')
                          : t('drawer.tierEpisodic')}
                    </span>
                  </button>
                );
              })}
            </div>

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
                  onClick={() => setMemoryNotice(null)}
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
                        record.invalidated
                          ? 'border-border/50 bg-muted/35 opacity-70'
                          : 'border-border/80 bg-card',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            {t(`drawer.category${record.category[0].toUpperCase()}${record.category.slice(1)}`)}
                          </span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {record.tier === 'semantic' ? t('drawer.tierSemantic') : t('drawer.tierEpisodic')}
                          </span>
                          <span className="text-[10px] text-muted-foreground">
                            {t('drawer.importance', { value: record.importance })}
                          </span>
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

                      {record.whenCondition && (
                        <p className="text-[11px] text-muted-foreground">
                          {t('drawer.whenCondition', { value: record.whenCondition })}
                        </p>
                      )}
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
        )}
      </div>
    </aside>
  );
}
