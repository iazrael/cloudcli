import { useCallback, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Archive,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  Info,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { ActionMenu, Button } from '@/shared/ui';
import { cn, getSessionOwnName } from '@/shared/utils';
import type {
  BotSummary,
  OpenBotSessionResponse,
  Project,
  ProjectSession,
  SessionWithProvider,
  SidebarBotsListState,
} from '@/shared/types';
import { BotDeleteConfirmDialog } from '@/modules/bots/BotDeleteConfirmDialog';
import { BotFormModal } from '@/modules/bots/BotFormModal';
import { useBotsList } from '@/modules/bots/hooks/useBotsList';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type SidebarBotsListProps = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  searchFilter: string;
  activeSessions: ReadonlySet<string>;
  onOpenBotSession: (project: Project, session: SessionWithProvider) => void;
  onProjectsRefresh: () => Promise<void> | void;
  /**
   * Optional persistent state owned by `useSidebarController` so switching sidebar
   * tabs keeps the loaded Bot list, filters, and expanded cards alive. When omitted
   * (e.g. isolated component tests), the list falls back to internal state + `useBotsList`.
   */
  botsState?: SidebarBotsListState;
  /**
   * Optional custom renderer for each Bot-bound session row so SidebarContent can
   * reuse SidebarSessionItem (rename, archive, delete, pin, copy ID) without
   * introducing a cross-module import from bots into sidebar.
   */
  renderSessionItem?: (params: {
    project: Project;
    session: SessionWithProvider;
    bot: BotSummary;
    isCurrentSession: boolean;
    isRunning: boolean;
  }) => ReactNode;
};

function getSessionActivityMs(session: SessionWithProvider): number {
  const raw = session.lastActivity || session.updated_at || session.created_at || session.createdAt || '';
  const ts = new Date(String(raw)).getTime();
  return Number.isNaN(ts) ? 0 : ts;
}

function resolveFallbackBotSessionLabel(session: SessionWithProvider, fallbackLabel: string): string {
  const ownName = getSessionOwnName(session).trim();
  if (!ownName || ownName === 'Untitled Session') {
    return fallbackLabel;
  }
  return ownName;
}

/**
 * Used by SidebarContent when the sidebar's top mode tab is set to `bots`.
 * Renders the dedicated project-grouped Bot list with search, conditional project
 * dropdown filter, compact create/configure modal, status actions, and expandable
 * Bot-bound sessions.
 */
export function SidebarBotsList({
  projects,
  selectedProject,
  selectedSession,
  searchFilter,
  activeSessions,
  onOpenBotSession,
  onProjectsRefresh,
  botsState,
  renderSessionItem,
}: SidebarBotsListProps) {
  const { t } = useTranslation('bots');

  // Local fallback project filter when `botsState` is not provided by a persistent parent.
  const [localProjectFilter, setLocalProjectFilter] = useState<string>('all');
  // Local fallback archive toggle when `botsState` is not provided by a persistent parent.
  const [localIncludeArchived, setLocalIncludeArchived] = useState(false);
  // Local fallback expanded Bot ids when `botsState` is not provided by a persistent parent.
  const activeBotId = selectedSession?.botId ?? null;
  const [prevActiveBotId, setPrevActiveBotId] = useState<string | null>(activeBotId);
  const [localExpandedBotIds, setLocalExpandedBotIds] = useState<Set<string>>(() => (
    activeBotId ? new Set([activeBotId]) : new Set()
  ));
  if (!botsState && activeBotId !== prevActiveBotId) {
    setPrevActiveBotId(activeBotId);
    if (activeBotId && !localExpandedBotIds.has(activeBotId)) {
      const next = new Set(localExpandedBotIds);
      next.add(activeBotId);
      setLocalExpandedBotIds(next);
    }
  }
  // Modal state for creating (null bot) or configuring an existing Bot.
  const [formState, setFormState] = useState<{ open: boolean; bot: BotSummary | null }>({
    open: false,
    bot: null,
  });
  // Archived Bot currently open in the permanent-deletion confirmation dialog.
  const [deleteTargetBot, setDeleteTargetBot] = useState<BotSummary | null>(null);
  // Bot id currently executing an open-session or lifecycle mutation.
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  // Transient status notice (e.g. disabled scheduled task count or L0 save reminder).
  const [notice, setNotice] = useState<string | null>(null);
  // Transient action error message displayed above the list.
  const [actionError, setActionError] = useState<string | null>(null);

  const localBotsList = useBotsList({
    includeArchived: localIncludeArchived,
    enabled: !botsState,
  });

  const bots = botsState ? botsState.bots : localBotsList.bots;
  const loading = botsState ? botsState.loading : localBotsList.loading;
  const error = botsState ? botsState.error : localBotsList.error;
  const reload = botsState ? botsState.reload : localBotsList.reload;
  const includeArchived = botsState ? botsState.includeArchived : localIncludeArchived;
  const setIncludeArchived = botsState
    ? botsState.onIncludeArchivedChange
    : setLocalIncludeArchived;
  const projectFilter = botsState ? botsState.projectFilter : localProjectFilter;
  const setProjectFilter = botsState
    ? botsState.onProjectFilterChange
    : setLocalProjectFilter;
  const expandedBotIds = botsState ? botsState.expandedBotIds : localExpandedBotIds;
  const setExpandedBotIds = botsState
    ? botsState.onExpandedBotIdsChange
    : setLocalExpandedBotIds;

  const projectByPath = useMemo(() => {
    const map = new Map<string, Project>();
    for (const project of projects) {
      map.set(project.fullPath, project);
      if (project.path) {
        map.set(project.path, project);
      }
    }
    return map;
  }, [projects]);

  const projectsWithBots = useMemo(() => {
    const counts = new Map<string, { projectPath: string; displayName: string; count: number }>();
    for (const bot of bots) {
      const existing = counts.get(bot.projectPath);
      if (existing) {
        existing.count += 1;
      } else {
        const project = projectByPath.get(bot.projectPath);
        counts.set(bot.projectPath, {
          projectPath: bot.projectPath,
          displayName: project?.displayName || bot.projectPath.split('/').filter(Boolean).pop() || bot.projectPath,
          count: 1,
        });
      }
    }
    return Array.from(counts.values());
  }, [bots, projectByPath]);

  const effectiveProjectFilter = projectFilter !== 'all'
    && projectsWithBots.some((entry) => entry.projectPath === projectFilter)
    ? projectFilter
    : 'all';

  const sessionsByBotId = useMemo(() => {
    const map = new Map<string, SessionWithProvider[]>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        if (!session.botId) {
          continue;
        }
        const resolved: SessionWithProvider = {
          ...session,
          __provider: session.__provider ?? session.provider ?? 'claude',
          __projectId: session.__projectId ?? project.projectId,
        };
        const existing = map.get(session.botId);
        if (existing) {
          existing.push(resolved);
        } else {
          map.set(session.botId, [resolved]);
        }
      }
    }
    for (const list of map.values()) {
      list.sort(
        (a, b) => Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned))
          || getSessionActivityMs(b) - getSessionActivityMs(a),
      );
    }
    return map;
  }, [projects]);

  const filteredBots = useMemo(() => {
    const scoped = effectiveProjectFilter === 'all'
      ? bots
      : bots.filter((bot) => bot.projectPath === effectiveProjectFilter);
    const query = searchFilter.trim().toLowerCase();
    if (!query) {
      return scoped;
    }
    return scoped.filter((bot) => {
      const projectName = projectByPath.get(bot.projectPath)?.displayName ?? '';
      return (
        bot.name.toLowerCase().includes(query)
        || projectName.toLowerCase().includes(query)
        || bot.workingState.activeGoals.some((goal) => goal.toLowerCase().includes(query))
        || bot.workingState.blockers.some((blocker) => blocker.toLowerCase().includes(query))
      );
    });
  }, [bots, effectiveProjectFilter, projectByPath, searchFilter]);

  const groupedByProject = useMemo(() => {
    const groups = new Map<string, { projectPath: string; displayName: string; project: Project | null; bots: BotSummary[] }>();
    for (const bot of filteredBots) {
      const project = projectByPath.get(bot.projectPath) ?? null;
      const key = bot.projectPath;
      const existing = groups.get(key);
      if (existing) {
        existing.bots.push(bot);
      } else {
        groups.set(key, {
          projectPath: bot.projectPath,
          displayName: project?.displayName || bot.projectPath.split('/').filter(Boolean).pop() || bot.projectPath,
          project,
          bots: [bot],
        });
      }
    }
    return Array.from(groups.values());
  }, [filteredBots, projectByPath]);

  const expandBot = useCallback((botId: string) => {
    setExpandedBotIds((prev) => {
      if (prev.has(botId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(botId);
      return next;
    });
  }, [setExpandedBotIds]);

  const toggleBotExpanded = useCallback((botId: string) => {
    setExpandedBotIds((prev) => {
      const next = new Set(prev);
      if (next.has(botId)) {
        next.delete(botId);
      } else {
        next.add(botId);
      }
      return next;
    });
  }, [setExpandedBotIds]);

  const handleOpenSession = useCallback(async (bot: BotSummary, reuseLatest: boolean) => {
    setActionError(null);
    setBusyBotId(bot.botId);
    expandBot(bot.botId);
    try {
      const response = await api.bots.openSession(bot.botId, { reuseLatest });
      if (!response.ok) {
        setActionError(await readBotApiErrorMessage(response, `HTTP ${response.status}`));
        return;
      }
      const payload = (await response.json()) as { data?: OpenBotSessionResponse };
      const opened = payload.data;
      if (!opened) {
        return;
      }
      const targetProject: Project = projectByPath.get(bot.projectPath) ?? {
        projectId: bot.projectPath,
        displayName: bot.projectPath.split('/').filter(Boolean).pop() || bot.projectPath,
        fullPath: bot.projectPath,
        path: bot.projectPath,
      };
      const targetSession: SessionWithProvider = {
        id: opened.sessionId,
        summary: opened.sessionName,
        provider: opened.provider,
        __provider: opened.provider,
        __projectId: targetProject.projectId,
        botId: opened.botId,
      };
      // Seed per-session permission mode locally when absent so the first turn inherits
      // the Bot's configured permission immediately instead of falling back to global defaults.
      if (opened.permissionMode && typeof localStorage !== 'undefined') {
        const storageKey = `permissionMode-${opened.sessionId}`;
        if (!localStorage.getItem(storageKey)) {
          localStorage.setItem(storageKey, opened.permissionMode);
        }
      }
      onOpenBotSession(targetProject, targetSession);
      if (!opened.reused) {
        dispatchBotsChanged(bot.botId);
        void onProjectsRefresh();
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to open Bot session.');
    } finally {
      setBusyBotId(null);
    }
  }, [expandBot, onOpenBotSession, onProjectsRefresh, projectByPath]);

  const handleLifecycleAction = useCallback(async (bot: BotSummary, action: 'resume' | 'archive') => {
    setActionError(null);
    setBusyBotId(bot.botId);
    try {
      const response = action === 'resume'
        ? await api.bots.resume(bot.botId)
        : await api.bots.archive(bot.botId);
      if (!response.ok) {
        setActionError(await readBotApiErrorMessage(response, `HTTP ${response.status}`));
        return;
      }
      const payload = (await response.json()) as {
        data?: { disabledJobCount?: number };
      };
      const disabledCount = Number(payload.data?.disabledJobCount ?? 0);
      if (action === 'archive' && disabledCount > 0) {
        setNotice(t('notices.archivedWithJobs', { count: disabledCount }));
      }
      dispatchBotsChanged(bot.botId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusyBotId(null);
    }
  }, [t]);

  const activeProjectEntry = effectiveProjectFilter === 'all'
    ? null
    : projectsWithBots.find((entry) => entry.projectPath === effectiveProjectFilter) ?? null;

  const projectFilterLabel = activeProjectEntry
    ? `${activeProjectEntry.displayName} (${activeProjectEntry.count})`
    : t('sidebar.allProjectsCount', {
        count: bots.length,
        defaultValue: `${t('sidebar.allProjects')} (${bots.length})`,
      });

  const showProjectFilter = projectsWithBots.length > 1;
  const untitledSessionLabel = t('sidebar.untitledSession', { defaultValue: 'New conversation' });

  return (
    <div className="space-y-2 px-2 pb-3">
      {/* Compact single-row toolbar: conditional project dropdown + archive toggle + New Bot */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="min-w-0 flex-1">
          {showProjectFilter && (
            <ActionMenu
              label={projectFilterLabel}
              ariaLabel={t('sidebar.filterByProject', { defaultValue: 'Filter Bots by project' })}
              icon={Folder}
              align="left"
              portal
              variant="outline"
              size="sm"
              triggerClassName="h-7 max-w-full gap-1.5 rounded-lg border-border/70 px-2 text-xs font-medium text-foreground"
              menuClassName="w-56 rounded-xl p-1 shadow-xl"
              items={[
                {
                  key: 'all',
                  label: t('sidebar.allProjectsCount', {
                    count: bots.length,
                    defaultValue: `${t('sidebar.allProjects')} (${bots.length})`,
                  }),
                  icon: effectiveProjectFilter === 'all' ? Check : Folder,
                  onSelect: () => setProjectFilter('all'),
                },
                ...projectsWithBots.map((entry) => ({
                  key: entry.projectPath,
                  label: `${entry.displayName} (${entry.count})`,
                  icon: effectiveProjectFilter === entry.projectPath ? Check : Folder,
                  onSelect: () => setProjectFilter(entry.projectPath),
                })),
              ]}
            />
          )}
        </div>

        <div className="flex flex-shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={includeArchived}
            aria-label={t('sidebar.showArchived')}
            title={t('sidebar.showArchived')}
            onClick={() => setIncludeArchived(!includeArchived)}
            className={cn(
              'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors',
              includeArchived
                ? 'border-primary/35 bg-primary/10 text-primary'
                : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
            )}
          >
            <Archive className="h-3 w-3 flex-shrink-0" />
            <span>{t('sidebar.archivedShort', { defaultValue: 'Archived' })}</span>
          </button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setFormState({ open: true, bot: null })}
            className="h-7 gap-1 rounded-lg border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t('sidebar.newBot')}</span>
          </Button>
        </div>
      </div>

      {notice && (
        <div className="flex items-start justify-between gap-1.5 rounded-lg border border-blue-200 bg-blue-50/80 px-2.5 py-2 text-[11px] text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/35 dark:text-blue-300">
          <div className="flex items-start gap-1.5">
            <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-blue-600/70 hover:text-blue-800 dark:text-blue-300"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {actionError && (
        <div className="flex items-start justify-between gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-2 text-[11px] text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)}>
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {loading && bots.length === 0 ? (
        <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          {t('sidebar.loading')}
        </div>
      ) : error ? (
        <div className="rounded-xl border border-border/70 bg-card/60 px-3 py-5 text-center">
          <p className="text-xs text-muted-foreground">{t('sidebar.loadError')}</p>
          <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">{error}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void reload()}
            className="mt-3 h-7 gap-1 text-xs"
          >
            <RefreshCw className="h-3 w-3" />
            {t('sidebar.retry')}
          </Button>
        </div>
      ) : groupedByProject.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 py-7 text-center">
          <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-lg border border-border/70 bg-background shadow-sm">
            <Bot className="h-4 w-4 text-muted-foreground" />
          </div>
          <h3 className="text-xs font-medium text-foreground">
            {bots.length > 0 ? t('sidebar.noMatchesTitle') : t('sidebar.emptyTitle')}
          </h3>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {bots.length > 0 ? t('sidebar.noMatchesDescription') : t('sidebar.emptyDescription')}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {groupedByProject.map((group) => (
            <section key={group.projectPath} className="space-y-1.5">
              <div className="flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
                <span className="truncate" title={group.projectPath}>{group.displayName}</span>
                <span className="text-[10px] tabular-nums opacity-70">{group.bots.length}</span>
              </div>

              <div className="space-y-1.5">
                {group.bots.map((bot) => {
                  const botSessions = sessionsByBotId.get(bot.botId) ?? [];
                  const isActiveBot = selectedSession?.botId === bot.botId;
                  const isExpanded = expandedBotIds.has(bot.botId);
                  const isBusy = busyBotId === bot.botId;
                  const firstBlocker = bot.workingState.blockers[0];
                  const firstGoal = bot.workingState.activeGoals[0];
                  const summaryLine = firstBlocker
                    ? `${t('sidebar.blockerPrefix')} ${firstBlocker}`
                    : firstGoal
                      ? `${t('sidebar.goalPrefix')} ${firstGoal}`
                      : t('sidebar.noGoal');

                  return (
                    <div
                      key={bot.botId}
                      className={cn(
                        'overflow-hidden rounded-xl border transition-colors',
                        isActiveBot
                          ? 'border-primary/40 bg-primary/[0.04] shadow-sm'
                          : 'border-border/70 bg-card/60 hover:border-border',
                      )}
                    >
                      <div className="flex items-start gap-2 p-2.5">
                        <button
                          type="button"
                          onClick={() => toggleBotExpanded(bot.botId)}
                          aria-label={bot.name}
                          aria-expanded={isExpanded}
                          className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                        </button>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            if (bot.status === 'active') {
                              void handleOpenSession(bot, true);
                            } else {
                              toggleBotExpanded(bot.botId);
                            }
                          }}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                              {isBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Bot className="h-3 w-3" />}
                            </span>
                            <span className="truncate text-xs font-semibold text-foreground">
                              {bot.name}
                            </span>
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-medium',
                                bot.status === 'active'
                                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-muted text-muted-foreground',
                              )}
                            >
                              <span
                                className={cn(
                                  'h-1.5 w-1.5 rounded-full',
                                  bot.status === 'active'
                                    ? 'bg-emerald-500'
                                    : 'bg-muted-foreground',
                                )}
                              />
                              {t(`status.${bot.status}`)}
                            </span>
                          </div>

                          <p
                            className={cn(
                              'mt-1 truncate text-[11px]',
                              firstBlocker ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground',
                            )}
                            title={summaryLine}
                          >
                            {summaryLine}
                          </p>

                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                            <span className="rounded bg-muted/70 px-1.5 py-0.5">
                              {getProviderDisplayName(bot.defaultProvider)}
                            </span>
                            {bot.scheduledJobCount > 0 && (
                              <span
                                className={cn(
                                  'inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 tabular-nums',
                                  bot.enabledScheduledJobCount > 0
                                    ? 'bg-primary/10 text-primary'
                                    : 'bg-muted/70 text-muted-foreground',
                                )}
                              >
                                <Clock className="h-2.5 w-2.5" />
                                {t('sidebar.jobsActiveRatio', {
                                  enabled: bot.enabledScheduledJobCount,
                                  total: bot.scheduledJobCount,
                                })}
                              </span>
                            )}
                          </div>
                        </button>

                        <ActionMenu
                          label={t('sidebar.moreActions')}
                          ariaLabel={t('sidebar.moreActions')}
                          icon={MoreHorizontal}
                          iconOnly
                          portal
                          variant="ghost"
                          size="sm"
                          className="flex-none"
                          triggerClassName="h-6 w-6 rounded-md p-0 text-muted-foreground hover:bg-accent hover:text-foreground"
                          items={[
                            ...(bot.status === 'active'
                              ? [
                                  {
                                    key: 'open-chat',
                                    label: t('actions.openChat'),
                                    icon: MessageSquare,
                                    onSelect: () => void handleOpenSession(bot, true),
                                  },
                                  {
                                    key: 'new-chat',
                                    label: t('actions.newChat'),
                                    icon: Plus,
                                    onSelect: () => void handleOpenSession(bot, false),
                                  },
                                ]
                              : []),
                            {
                              key: 'configure',
                              label: t('actions.configure'),
                              icon: Settings2,
                              onSelect: () => setFormState({ open: true, bot }),
                            },
                            ...(bot.status === 'active'
                              ? [
                                  {
                                    key: 'archive',
                                    label: t('actions.archive'),
                                    icon: Archive,
                                    onSelect: () => void handleLifecycleAction(bot, 'archive'),
                                  },
                                ]
                              : [
                                  {
                                    key: 'resume',
                                    label: t('actions.resume'),
                                    icon: Play,
                                    onSelect: () => void handleLifecycleAction(bot, 'resume'),
                                  },
                                  {
                                    key: 'delete',
                                    label: t('actions.delete'),
                                    icon: Trash2,
                                    isDanger: true,
                                    showDividerBefore: true,
                                    onSelect: () => setDeleteTargetBot(bot),
                                  },
                                ]),
                          ]}
                        />
                      </div>

                      {isExpanded && (
                        <div className="space-y-1 border-t border-border/50 bg-background/60 px-2.5 py-2">
                          {bot.status === 'active' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleOpenSession(bot, false)}
                              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
                            >
                              <Plus className="h-3.5 w-3.5 flex-shrink-0" />
                              <span>{t('sidebar.newSession')}</span>
                            </button>
                          )}

                          {botSessions.length === 0 ? (
                            <p className="px-2 py-1 text-[11px] text-muted-foreground">
                              {t('sidebar.noSessions')}
                            </p>
                          ) : (
                            botSessions.map((session) => {
                              const isCurrentSession = selectedSession?.id === session.id;
                              const isRunning = activeSessions.has(session.id);
                              const targetProject = group.project ?? {
                                projectId: session.__projectId || group.projectPath,
                                displayName: group.displayName,
                                fullPath: group.projectPath,
                                path: group.projectPath,
                              };
                              if (renderSessionItem) {
                                return (
                                  <div key={session.id}>
                                    {renderSessionItem({
                                      project: targetProject,
                                      session,
                                      bot,
                                      isCurrentSession,
                                      isRunning,
                                    })}
                                  </div>
                                );
                              }
                              return (
                                <button
                                  key={session.id}
                                  type="button"
                                  onClick={() => onOpenBotSession(targetProject, session)}
                                  className={cn(
                                    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                                    isCurrentSession
                                      ? 'bg-primary/10 font-medium text-foreground'
                                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                                  )}
                                >
                                  {isRunning ? (
                                    <Loader2 className="h-3 w-3 flex-shrink-0 animate-spin text-emerald-500" />
                                  ) : (
                                    <MessageSquare className="h-3 w-3 flex-shrink-0 opacity-70" />
                                  )}
                                  <span className="min-w-0 flex-1 truncate">
                                    {resolveFallbackBotSessionLabel(session, untitledSessionLabel)}
                                  </span>
                                </button>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      <BotFormModal
        isOpen={formState.open}
        bot={formState.bot}
        projects={projects}
        existingBots={bots}
        defaultProjectPath={
          effectiveProjectFilter !== 'all'
            ? effectiveProjectFilter
            : selectedProject?.fullPath ?? projects[0]?.fullPath
        }
        onClose={() => setFormState({ open: false, bot: null })}
        onProjectCreated={() => {
          void onProjectsRefresh();
        }}
        onSaved={(savedBot, { isNew }) => {
          if (isNew && savedBot.status === 'active') {
            void handleOpenSession(savedBot, true);
          }
        }}
      />

      <BotDeleteConfirmDialog
        bot={deleteTargetBot}
        onClose={() => setDeleteTargetBot(null)}
        onDeleted={(_deletedBot, { deletedJobCount }) => {
          setActionError(null);
          setNotice(
            deletedJobCount > 0
              ? t('notices.deletedWithJobs', { count: deletedJobCount })
              : t('notices.deleted'),
          );
          void onProjectsRefresh();
        }}
      />
    </div>
  );
}
