import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';

import { api, readApiErrorMessage } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import { useBotsList } from '@/shared/hooks/useBotsList';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import { usePaletteOps } from '@/modules/command-palette';
import { useOptionalSessionPins } from '@/modules/sidebar/context/SessionPinsContext';
import type { ArchivedProjectListItem, ArchivedSessionListItem, ConversationProjectResult, ConversationSearchResults, LLMProvider, Project, ProjectSession, ProjectSortOrder, RecentConversationListItem, SearchProgress, ActiveSidebarRename, PendingSidebarDeletion, ServerEvent, SessionTitleSearchResult, SessionUpsertedEvent, SessionWithProvider, SidebarBotsListState, SidebarSearchMode, SidebarSessionSelection } from '@/shared/types';
import {
  filterProjects,
  getAllSessions,
  sortProjects,
} from '@/modules/sidebar/utils/sidebarProjectFormatting';
import {
  clearLegacyStarredProjectIds,
  readLegacyStarredProjectIds,
  readProjectSortOrder,
} from '@/modules/sidebar/utils/sidebarStoredPreferences';


const EXPANDED_PROJECTS_STORAGE_KEY = 'cloudcli-expanded-projects';

/** Read browser-local project expansion, tolerating missing or invalid storage. */
function readExpandedProjects(): Set<string> | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY) ?? 'null');
    return Array.isArray(saved)
      ? new Set(saved.filter((id): id is string => typeof id === 'string'))
      : null;
  } catch {
    return null;
  }
}

type ArchivedSessionsApiPayload = {
  success?: boolean;
  data?: {
    sessions?: ArchivedSessionListItem[];
  };
};

type ArchivedProjectsApiPayload = {
  success?: boolean;
  data?: {
    projects?: ArchivedProjectListItem[];
  };
};

type RecentConversationsApiPayload = {
  success?: boolean;
  data?: {
    conversations?: RecentConversationListItem[];
    total?: number;
    hasMore?: boolean;
  };
};

type UseSidebarControllerArgs = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeSessions: ReadonlySet<string>;
  /** The busy sessions only running background work; unlike the rest of `activeSessions` they can be deleted. */
  backgroundSessionIds: ReadonlySet<string>;
  isLoading: boolean;
  isMobile: boolean;
  t: TFunction;
  onRefresh: () => Promise<void> | void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: ProjectSession) => void;
  onSessionDelete?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, summary: string) => Promise<boolean>;
  onLoadMoreSessions?: (projectId: string) => Promise<void> | void;
  // `projectId` is the DB-assigned identifier; callbacks use that post-migration.
  onProjectDelete?: (projectId: string) => void;
  setSidebarVisible: (visible: boolean) => void;
  sidebarVisible: boolean;
  keepProjectsExpanded?: boolean;
  /** Optional WebSocket event subscriber for real-time recent-conversations updates. */
  subscribe?: (listener: (event: ServerEvent) => void) => () => void;
};

const sortRecentConversationsDesc = (
  conversations: RecentConversationListItem[],
): RecentConversationListItem[] => {
  const activityTime = (item: RecentConversationListItem) =>
    new Date(item.lastActivity ?? 0).getTime() || 0;
  return [...conversations].sort(
    (a, b) => activityTime(b) - activityTime(a) || b.sessionId.localeCompare(a.sessionId),
  );
};

const collectSessionAliasIds = (upsert: SessionUpsertedEvent): Set<string> => {
  const aliasIds = new Set<string>([upsert.sessionId]);
  if (typeof upsert.providerSessionId === 'string' && upsert.providerSessionId) {
    aliasIds.add(upsert.providerSessionId);
  }
  return aliasIds;
};

const applySessionUpsertToRecentConversations = (
  previous: RecentConversationListItem[],
  upsert: SessionUpsertedEvent,
): { conversations: RecentConversationListItem[]; inserted: boolean; changed: boolean } => {
  const aliasIds = collectSessionAliasIds(upsert);

  const existing = previous.find((item) => aliasIds.has(item.sessionId)) ?? null;

  if (upsert.metadataOnly) {
    if (!existing) {
      return { conversations: previous, inserted: false, changed: false };
    }

    const nextTitle = upsert.session.summary?.trim();
    const hasPinFlag = typeof upsert.session.isPinned === 'boolean';
    const hasBotId = 'botId' in upsert.session;
    const hasImChannelType = 'imChannelType' in upsert.session;
    const hasScheduledJobId = 'scheduledJobId' in upsert.session;

    let changed = false;
    const next: RecentConversationListItem[] = [];
    for (const item of previous) {
      if (!aliasIds.has(item.sessionId)) {
        next.push(item);
        continue;
      }
      if (item !== existing) {
        changed = true;
        continue;
      }

      const updated: RecentConversationListItem = {
        ...item,
        sessionId: upsert.sessionId,
        ...(nextTitle ? { sessionTitle: nextTitle } : {}),
        ...(hasPinFlag ? { isPinned: upsert.session.isPinned } : {}),
        ...(hasBotId ? { botId: upsert.session.botId ?? null } : {}),
        ...(hasImChannelType ? { imChannelType: upsert.session.imChannelType ?? null } : {}),
        ...(hasScheduledJobId ? { scheduledJobId: upsert.session.scheduledJobId ?? null } : {}),
      };
      if (
        updated.sessionId !== item.sessionId
        || updated.sessionTitle !== item.sessionTitle
        || updated.isPinned !== item.isPinned
        || updated.botId !== item.botId
        || updated.imChannelType !== item.imChannelType
        || updated.scheduledJobId !== item.scheduledJobId
      ) {
        changed = true;
        next.push(updated);
      } else {
        next.push(item);
      }
    }

    return { conversations: changed ? next : previous, inserted: false, changed };
  }

  const nextItem: RecentConversationListItem = {
    sessionId: upsert.sessionId,
    provider: upsert.provider,
    projectId: upsert.project?.projectId ?? existing?.projectId ?? null,
    projectDisplayName: upsert.project?.displayName ?? existing?.projectDisplayName ?? '',
    sessionTitle: upsert.session.summary?.trim() || existing?.sessionTitle || upsert.sessionId,
    lastActivity: upsert.session.lastActivity || existing?.lastActivity || upsert.timestamp,
    isPinned: typeof upsert.session.isPinned === 'boolean' ? upsert.session.isPinned : existing?.isPinned,
    botId: 'botId' in upsert.session ? (upsert.session.botId ?? null) : (existing?.botId ?? null),
    imChannelType: 'imChannelType' in upsert.session
      ? (upsert.session.imChannelType ?? null)
      : (existing?.imChannelType ?? null),
    scheduledJobId: 'scheduledJobId' in upsert.session
      ? (upsert.session.scheduledJobId ?? null)
      : (existing?.scheduledJobId ?? null),
  };

  const remaining = previous.filter((item) => !aliasIds.has(item.sessionId));
  return {
    conversations: sortRecentConversationsDesc([nextItem, ...remaining]),
    inserted: !existing,
    changed: true,
  };
};

/**
 * The server's reason for a refused archive or delete (for example, work still
 * running in the conversation), or null when the body names none. The generic
 * "please retry" text alone hides why retrying would not help.
 */
function readSessionDeleteFailure(responseText: string): string | null {
  try {
    return readApiErrorMessage(JSON.parse(responseText));
  } catch {
    return null;
  }
}

/** Used by Sidebar to coordinate project navigation, expansion and session actions. */
export function useSidebarController({
  projects,
  selectedProject,
  selectedSession,
  activeSessions,
  backgroundSessionIds,
  isLoading,
  isMobile,
  t,
  onRefresh,
  onProjectSelect,
  onSessionSelect,
  onSessionDelete,
  onRenameSession,
  onLoadMoreSessions,
  onProjectDelete,
  setSidebarVisible,
  sidebarVisible,
  keepProjectsExpanded = false,
  subscribe,
}: UseSidebarControllerArgs) {
  const paletteOps = usePaletteOps();
  const sessionPins = useOptionalSessionPins();
  // Remember whether a saved set existed before the first persistence effect.
  const restoredExpandedProjects = useRef<Set<string> | null>(null);
  // Project expansion is browser-local; the opt-in preference follows the user.
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => {
    const saved = keepProjectsExpanded ? readExpandedProjects() : null;
    restoredExpandedProjects.current = saved;
    return saved ?? new Set();
  });
  // Detect preference hydration as well as a live toggle without overwriting saved groups.
  const previousKeepProjectsExpanded = useRef(keepProjectsExpanded);
  // Distinguish the initial restored selection from subsequent navigation.
  const selectionExpansion = useRef<{ seenSelection: boolean; projectId?: string }>({ seenSelection: false });
  useEffect(() => {
    const wasEnabled = previousKeepProjectsExpanded.current;
    previousKeepProjectsExpanded.current = keepProjectsExpanded;
    if (!keepProjectsExpanded) {
      if (wasEnabled && expandedProjects.size > 1) {
        const retainedId = selectedProject?.projectId && expandedProjects.has(selectedProject.projectId)
          ? selectedProject.projectId
          : [...expandedProjects][0];
        setExpandedProjects(new Set([retainedId]));
      }
      return;
    }
    if (!wasEnabled) {
      const saved = readExpandedProjects();
      restoredExpandedProjects.current = saved;
      if (saved) {
        setExpandedProjects(saved);
        return;
      }
    }
    // Wait for project loading before discarding IDs absent from the database list.
    if (!isLoading) {
      const projectIds = new Set(projects.map((project) => project.projectId));
      const retained = new Set([...expandedProjects].filter((id) => projectIds.has(id)));
      if (retained.size !== expandedProjects.size) {
        setExpandedProjects(retained);
        return;
      }
    }
    try {
      localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...expandedProjects]));
    } catch (error) {
      console.warn('[Sidebar] Failed to remember expanded projects:', error);
    }
  }, [expandedProjects, keepProjectsExpanded, selectedProject?.projectId, projects, isLoading]);
  // Running groups start expanded and remember manual collapses independently of Projects.
  const [collapsedRunningProjects, setCollapsedRunningProjects] = useState<Set<string>>(new Set());
  // The one rename the sidebar has open, as a single value so a project and a
  // session cannot both be mid-rename. See ActiveSidebarRename.
  const [activeRename, setActiveRename] = useState<ActiveSidebarRename | null>(null);
  const [showNewProject, setShowNewProject] = useState(false);
  const [initialSessionsLoaded, setInitialSessionsLoaded] = useState<Set<string>>(new Set());
  const [currentTime, setCurrentTime] = useState(new Date());
  const [projectSortOrder, setProjectSortOrder] = useState<ProjectSortOrder>('name');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');
  const [deletingProjects, setDeletingProjects] = useState<Set<string>>(new Set());
  // The one delete confirmation the sidebar has open. One value because the
  // project and session dialogs are portalled at the same z-index and would
  // otherwise stack. See PendingSidebarDeletion.
  const [pendingDeletion, setPendingDeletion] = useState<PendingSidebarDeletion | null>(null);
  // The one session list currently in bulk-selection mode, with the rows ticked
  // in it. It lives here rather than in the list component because the delete it
  // feeds runs from this hook, and because holding a single selection is what
  // keeps a bulk delete from spanning two projects. See SidebarSessionSelection.
  const [sessionSelection, setSessionSelection] = useState<SidebarSessionSelection | null>(null);
  // The ids a bulk delete has sent and not yet heard back about. A ref, not
  // state: nothing renders from it, it only stops a second confirmation of the
  // same rows (still on screen until the first settles) from sending them again.
  const sessionIdsBeingDeletedRef = useRef<Set<string>>(new Set());
  const [showVersionModal, setShowVersionModal] = useState(false);
  const [searchMode, setSearchMode] = useState<SidebarSearchMode>('projects');
  const [conversationResults, setConversationResults] = useState<ConversationSearchResults | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<SearchProgress | null>(null);
  const [archivedProjects, setArchivedProjects] = useState<ArchivedProjectListItem[]>([]);
  const [archivedSessions, setArchivedSessions] = useState<ArchivedSessionListItem[]>([]);
  const [isArchivedSessionsLoading, setIsArchivedSessionsLoading] = useState(false);
  const [recentConversations, setRecentConversations] = useState<RecentConversationListItem[]>([]);
  const [recentConversationsTotal, setRecentConversationsTotal] = useState(0);
  const [recentConversationsHasMore, setRecentConversationsHasMore] = useState(false);
  const [isRecentConversationsLoading, setIsRecentConversationsLoading] = useState(false);
  const [isLoadingMoreRecentConversations, setIsLoadingMoreRecentConversations] = useState(false);
  const [recentConversationsError, setRecentConversationsError] = useState(false);
  // Tracks whether the initial recent-conversations fetch settled (data or error) so the
  // Conversations tab's New Session button waits before guessing a fallback project.
  const [hasRecentConversationsSettled, setHasRecentConversationsSettled] = useState(false);
  // Persists whether archived Bots are shown across sidebar tab switches.
  const [botsIncludeArchived, setBotsIncludeArchived] = useState(false);
  // Persists which Bot session groups are expanded across sidebar tab switches.
  const activeBotId = selectedSession?.botId ?? null;
  const [botsExpandedIds, setBotsExpandedIds] = useState<Set<string>>(() => (
    activeBotId ? new Set([activeBotId]) : new Set()
  ));
  const prevActiveBotIdRef = useRef<string | null>(activeBotId);
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [optimisticStarByProjectId, setOptimisticStarByProjectId] = useState<Map<string, boolean>>(new Map());
  const [loadingMoreProjects, setLoadingMoreProjects] = useState<Set<string>>(new Set());
  const loadingMoreProjectsRef = useRef<Set<string>>(new Set());
  const searchSeqRef = useRef(0);
  const recentConversationsSeqRef = useRef(0);
  const recentConversationsRef = useRef<RecentConversationListItem[]>(recentConversations);
  recentConversationsRef.current = recentConversations;
  const recentConversationsHasMoreRef = useRef(recentConversationsHasMore);
  recentConversationsHasMoreRef.current = recentConversationsHasMore;
  const projectsRef = useRef<Project[]>(projects);
  projectsRef.current = projects;
  // Mirrors archived project ids for the WS session_upserted handler without
  // resubscribing whenever archived projects finish loading.
  const archivedProjectIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    archivedProjectIdsRef.current = new Set(archivedProjects.map((project) => project.projectId));
  }, [archivedProjects]);
  const eventSourceRef = useRef<EventSource | null>(null);
  const starToggleSequenceByProjectRef = useRef<Map<string, number>>(new Map());
  const migrationStartedRef = useRef(false);
  const onRefreshRef = useRef(onRefresh);

  const {
    bots,
    loading: isBotsLoading,
    error: botsError,
    reload: reloadBots,
  } = useBotsList({
    includeArchived: botsIncludeArchived,
    enabled: searchMode === 'bots',
  });

  useEffect(() => {
    if (activeBotId === prevActiveBotIdRef.current) {
      return;
    }
    prevActiveBotIdRef.current = activeBotId;
    if (!activeBotId) {
      return;
    }
    setBotsExpandedIds((previous) => {
      if (previous.has(activeBotId)) {
        return previous;
      }
      const next = new Set(previous);
      next.add(activeBotId);
      return next;
    });
  }, [activeBotId]);

  const botsListState = useMemo<SidebarBotsListState>(() => ({
    bots,
    loading: isBotsLoading,
    error: botsError,
    reload: reloadBots,
    includeArchived: botsIncludeArchived,
    onIncludeArchivedChange: setBotsIncludeArchived,
    expandedBotIds: botsExpandedIds,
    onExpandedBotIdsChange: setBotsExpandedIds,
  }), [
    bots,
    botsError,
    botsExpandedIds,
    botsIncludeArchived,
    isBotsLoading,
    reloadBots,
  ]);

  const isSidebarCollapsed = !isMobile && !sidebarVisible;
  const activeSessionIds = activeSessions;
  const runningSessionsCount = activeSessionIds.size;

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 60000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setInitialSessionsLoaded(new Set());
  }, [projects]);

  useEffect(() => {
    // Auto-expand only when the selected project identity changes.
    // Depending on the full `selectedProject` object (or `selectedSession`) causes
    // websocket-driven list refreshes to re-open projects users manually collapsed.
    const selectedProjectId = selectedProject?.projectId;
    if (selectionExpansion.current.projectId === selectedProjectId) return;
    const isInitialSelection = !selectionExpansion.current.seenSelection;
    selectionExpansion.current.projectId = selectedProjectId;
    if (!selectedProjectId) return;
    selectionExpansion.current.seenSelection = true;
    // A saved set is authoritative on reload, including an intentionally empty set.
    if (isInitialSelection && keepProjectsExpanded && restoredExpandedProjects.current !== null) return;

    setExpandedProjects((prev) => {
      if (prev.has(selectedProjectId)) {
        return prev;
      }
      const next = keepProjectsExpanded ? new Set(prev) : new Set<string>();
      next.add(selectedProjectId);
      return next;
    });
  }, [selectedProject?.projectId, keepProjectsExpanded]);

  useEffect(() => {
    if (projects.length > 0 && !isLoading) {
      const loadedProjects = new Set<string>();
      projects.forEach((project) => {
        if (project.sessions && project.sessions.length >= 0) {
          loadedProjects.add(project.projectId);
        }
      });
      setInitialSessionsLoaded(loadedProjects);
    }
  }, [projects, isLoading]);

  // The sort order used to be polled once a second (plus a `storage` listener
  // for other tabs) because nothing announced a change. The preference store
  // notifies on every write and on every hydrate, so both are unnecessary.
  useEffect(() => {
    const loadSortOrder = () => {
      setProjectSortOrder(readProjectSortOrder());
    };

    loadSortOrder();
    return subscribeToUserPreferences(loadSortOrder);
  }, []);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  const fetchArchivedSessions = useCallback(async () => {
    setIsArchivedSessionsLoading(true);

    try {
      const [archivedProjectsResponse, archivedSessionsResponse] = await Promise.all([
        api.archivedProjects(),
        api.getArchivedSessions(),
      ]);

      if (!archivedProjectsResponse.ok) {
        throw new Error(`Failed to load archived projects: ${archivedProjectsResponse.status}`);
      }

      if (!archivedSessionsResponse.ok) {
        throw new Error(`Failed to load archived sessions: ${archivedSessionsResponse.status}`);
      }

      const archivedProjectsPayload = (await archivedProjectsResponse.json()) as ArchivedProjectsApiPayload;
      const archivedSessionsPayload = (await archivedSessionsResponse.json()) as ArchivedSessionsApiPayload;
      const nextProjects = Array.isArray(archivedProjectsPayload.data?.projects) ? archivedProjectsPayload.data.projects : [];
      const archivedProjectIds = new Set(nextProjects.map((project) => project.projectId));
      const nextStandaloneSessions = Array.isArray(archivedSessionsPayload.data?.sessions)
        ? archivedSessionsPayload.data.sessions.filter((session) => !session.projectId || !archivedProjectIds.has(session.projectId))
        : [];

      archivedProjectIdsRef.current = archivedProjectIds;
      setArchivedProjects(nextProjects);
      setArchivedSessions(nextStandaloneSessions);
    } catch (error) {
      console.error('[Sidebar] Failed to load archived sessions:', error);
    } finally {
      setIsArchivedSessionsLoading(false);
    }
  }, []);

  const fetchRecentConversationsPage = useCallback(async (
    offset: number,
    append: boolean,
    options: { silent?: boolean } = {},
  ) => {
    const requestSequence = ++recentConversationsSeqRef.current;
    if (append) {
      setIsLoadingMoreRecentConversations(true);
    } else if (!options.silent) {
      setIsRecentConversationsLoading(true);
    }
    setRecentConversationsError(false);

    try {
      const response = await api.recentConversations({ limit: 40, offset });
      if (!response.ok) {
        throw new Error(`Failed to load recent conversations: ${response.status}`);
      }

      const payload = (await response.json()) as RecentConversationsApiPayload;
      const conversations = Array.isArray(payload.data?.conversations)
        ? payload.data.conversations
        : [];

      if (requestSequence !== recentConversationsSeqRef.current) {
        return;
      }

      const previous = recentConversationsRef.current;
      const nextConversations = !append
        ? conversations
        : (() => {
          const existingIds = new Set(previous.map((conversation) => conversation.sessionId));
          return [
            ...previous,
            ...conversations.filter((conversation) => !existingIds.has(conversation.sessionId)),
          ];
        })();
      const nextHasMore = Boolean(payload.data?.hasMore);
      recentConversationsRef.current = nextConversations;
      recentConversationsHasMoreRef.current = nextHasMore;
      setRecentConversations(nextConversations);
      setRecentConversationsTotal(Number(payload.data?.total ?? conversations.length));
      setRecentConversationsHasMore(nextHasMore);
    } catch (error) {
      if (requestSequence !== recentConversationsSeqRef.current) {
        return;
      }
      console.error('[Sidebar] Failed to load recent conversations:', error);
      setRecentConversationsError(true);
    } finally {
      if (requestSequence === recentConversationsSeqRef.current) {
        setIsRecentConversationsLoading(false);
        setIsLoadingMoreRecentConversations(false);
        setHasRecentConversationsSettled(true);
      }
    }
  }, []);

  const reloadRecentConversations = useCallback(() => {
    void fetchRecentConversationsPage(0, false);
  }, [fetchRecentConversationsPage]);

  const loadMoreRecentConversations = useCallback(() => {
    if (isLoadingMoreRecentConversations || !recentConversationsHasMore) {
      return;
    }
    void fetchRecentConversationsPage(recentConversations.length, true);
  }, [
    fetchRecentConversationsPage,
    isLoadingMoreRecentConversations,
    recentConversations.length,
    recentConversationsHasMore,
  ]);

  useEffect(() => {
    if (migrationStartedRef.current) {
      return;
    }

    const legacyStarredProjectIds = readLegacyStarredProjectIds();
    if (legacyStarredProjectIds.length === 0) {
      return;
    }

    migrationStartedRef.current = true;

    const migrateLegacyStars = async () => {
      try {
        await api.migrateLegacyProjectStars(legacyStarredProjectIds);
        await onRefreshRef.current();
      } catch (error) {
        console.error('[Sidebar] Failed to migrate legacy starred projects:', error);
      } finally {
        clearLegacyStarredProjectIds();
      }
    };

    void migrateLegacyStars();
  }, [onRefresh]);

  useEffect(() => {
    void fetchArchivedSessions();
  }, [fetchArchivedSessions]);

  useEffect(() => {
    if (searchMode !== 'conversations' || debouncedSearchQuery.length >= 2) {
      return;
    }

    reloadRecentConversations();
  }, [debouncedSearchQuery, reloadRecentConversations, searchMode]);

  // Keep the Conversations feed synchronized via WebSocket deltas without polling.
  // Only active while the unfiltered Conversations tab is open; switching back
  // from another tab or clearing a search already triggers a fresh page load.
  useEffect(() => {
    if (!subscribe || searchMode !== 'conversations' || debouncedSearchQuery.length >= 2) {
      return;
    }

    const handleEvent = (event: ServerEvent) => {
      if (event.kind === 'websocket_reconnected') {
        void fetchRecentConversationsPage(0, false, { silent: true });
        return;
      }

      if (event.kind === 'session_removed') {
        const removedIds = Array.isArray(event.sessionIds)
          ? new Set(event.sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
          : null;
        if (!removedIds || removedIds.size === 0) {
          return;
        }

        const current = recentConversationsRef.current;
        const next = current.filter((conversation) => !removedIds.has(conversation.sessionId));
        const removedCount = current.length - next.length;
        if (removedCount === 0) {
          return;
        }

        recentConversationsRef.current = next;
        setRecentConversations(next);
        setRecentConversationsTotal((previous) => (
          recentConversationsHasMoreRef.current
            ? Math.max(next.length, previous - removedCount)
            : next.length
        ));
        return;
      }

      if (event.kind !== 'session_upserted') {
        return;
      }

      if (!event.sessionId || !event.session) {
        return;
      }

      const upsertProjectId = event.project?.projectId ?? null;
      if (upsertProjectId && archivedProjectIdsRef.current.has(upsertProjectId)) {
        return;
      }

      const current = recentConversationsRef.current;
      const { conversations: next, inserted, changed } = applySessionUpsertToRecentConversations(current, event);
      if (!changed) {
        return;
      }

      recentConversationsRef.current = next;
      setRecentConversations(next);
      if (inserted) {
        if (!recentConversationsHasMoreRef.current) {
          setRecentConversationsTotal(next.length);
        } else {
          const aliasIds = collectSessionAliasIds(event);
          const alreadyLoadedInProjects = projectsRef.current.some((project) =>
            (project.sessions ?? []).some((session) => aliasIds.has(String(session.id))),
          );
          setRecentConversationsTotal((previous) => (
            alreadyLoadedInProjects ? Math.max(previous, next.length) : previous + 1
          ));
        }
      }
    };

    return subscribe(handleEvent);
  }, [debouncedSearchQuery, fetchRecentConversationsPage, searchMode, subscribe]);

  // The Conversations list is only fetched when its tab opens, while `projects`
  // is patched the moment a session is renamed from the workspace header. Fold
  // those title changes into the rows already loaded, or a header rename would
  // leave the highlighted conversation on its old name. The loaded rows are
  // returned as-is when no session carries a different custom name, so
  // unrelated `projects` updates do not re-render the list, and an empty
  // summary never overwrites the id the server shows for an unnamed session.
  const recentConversationsWithCurrentTitles = useMemo(() => {
    if (recentConversations.length === 0) {
      return recentConversations;
    }

    // Trimmed, because that is how the server derives a row's `sessionTitle`.
    const summaryBySessionId = new Map<string, string>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        const summary = typeof session.summary === 'string' ? session.summary.trim() : '';
        if (summary) {
          summaryBySessionId.set(session.id, summary);
        }
      }
    }

    let changed = false;
    const next = recentConversations.map((conversation) => {
      const summary = summaryBySessionId.get(conversation.sessionId);
      if (summary === undefined || summary === conversation.sessionTitle) {
        return conversation;
      }
      changed = true;
      return { ...conversation, sessionTitle: summary };
    });
    return changed ? next : recentConversations;
  }, [projects, recentConversations]);

  useEffect(() => {
    if (searchMode !== 'archived') {
      return;
    }

    // Refresh archive contents when the archived tab opens so restore actions
    // and background synchronizer updates are reflected without a full reload.
    void fetchArchivedSessions();
  }, [fetchArchivedSessions, searchMode]);

  useEffect(() => {
    setOptimisticStarByProjectId((previous) => {
      if (previous.size === 0) {
        return previous;
      }

      const next = new Map(previous);
      let changed = false;

      for (const [projectId, optimisticValue] of previous.entries()) {
        const project = projects.find((candidate) => candidate.projectId === projectId);
        if (!project) {
          next.delete(projectId);
          changed = true;
          continue;
        }

        if (Boolean(project.isStarred) === optimisticValue) {
          next.delete(projectId);
          changed = true;
        }
      }

      return changed ? next : previous;
    });
  }, [projects]);

  // Debounce search text updates so both project filtering and conversation
  // SSE requests avoid running on every keypress.
  useEffect(() => {
    const timeout = setTimeout(() => {
      setDebouncedSearchQuery(searchFilter.trim());
    }, 300);

    return () => {
      clearTimeout(timeout);
    };
  }, [searchFilter]);

  // Debounced conversation search with SSE streaming
  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    const query = debouncedSearchQuery;
    if (searchMode !== 'conversations' || query.length < 2) {
      searchSeqRef.current += 1;
      setConversationResults(null);
      setSearchProgress(null);
      setIsSearching(false);
      return;
    }

    setIsSearching(true);
    setConversationResults(null);
    setSearchProgress(null);
    const seq = ++searchSeqRef.current;

    if (seq !== searchSeqRef.current) {
      return;
    }

    const url = api.searchConversationsUrl(query);
    const es = new EventSource(url);
    eventSourceRef.current = es;

    const accumulated: ConversationProjectResult[] = [];
    let titleResults: SessionTitleSearchResult[] = [];
    let totalMatches = 0;

    es.addEventListener('title-results', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { titleResults: SessionTitleSearchResult[] };
        titleResults = Array.isArray(data.titleResults) ? data.titleResults : [];
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('result', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as {
          projectResult: ConversationProjectResult;
          totalMatches: number;
          scannedProjects: number;
          totalProjects: number;
        };
        accumulated.push(data.projectResult);
        totalMatches = data.totalMatches;
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('progress', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { totalMatches: number; scannedProjects: number; totalProjects: number };
        totalMatches = data.totalMatches;
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('done', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    es.addEventListener('error', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [debouncedSearchQuery, searchMode]);

  // All sidebar state keys (expanded, starred, loading, etc.) use the DB
  // `projectId` as their identifier after the migration.
  const toggleProject = useCallback(
    (projectId: string) => {
      // Collapsing or expanding takes the ticked rows off screen, so the
      // selection they belong to is dropped with them.
      setSessionSelection(null);

      if (searchMode === 'running') {
        setCollapsedRunningProjects((prev) => {
          const next = new Set(prev);
          if (!next.delete(projectId)) {
            next.add(projectId);
          }
          return next;
        });
        return;
      }

      setExpandedProjects((prev) => {
        const next = keepProjectsExpanded ? new Set(prev) : new Set<string>();
        if (prev.has(projectId)) {
          next.delete(projectId);
        } else {
          next.add(projectId);
        }
        return next;
      });
    },
    [searchMode, keepProjectsExpanded],
  );

  const isProjectExpanded = useCallback(
    (projectId: string) =>
      searchMode === 'running'
        ? !collapsedRunningProjects.has(projectId)
        : expandedProjects.has(projectId),
    [collapsedRunningProjects, expandedProjects, searchMode],
  );

  const handleSessionClick = useCallback(
    (session: SessionWithProvider, projectId: string) => {
      // Tag the session with its owning projectId so downstream handlers
      // can correlate it with the selectedProject in the app state.
      onSessionSelect({ ...session, __projectId: projectId });
    },
    [onSessionSelect],
  );

  const resolveProjectStarState = useCallback(
    (projectId: string): boolean => {
      if (optimisticStarByProjectId.has(projectId)) {
        return Boolean(optimisticStarByProjectId.get(projectId));
      }

      return projects.some((project) => project.projectId === projectId && Boolean(project.isStarred));
    },
    [optimisticStarByProjectId, projects],
  );

  const toggleStarProject = useCallback((projectId: string) => {
    const previousStarState = resolveProjectStarState(projectId);
    const optimisticStarState = !previousStarState;
    const latestSequence = (starToggleSequenceByProjectRef.current.get(projectId) ?? 0) + 1;
    starToggleSequenceByProjectRef.current.set(projectId, latestSequence);

    setOptimisticStarByProjectId((previous) => {
      const next = new Map(previous);
      next.set(projectId, optimisticStarState);
      return next;
    });

    const updateStar = async () => {
      try {
        const response = await api.toggleProjectStar(projectId);
        if (!response.ok) {
          const payload = (await response.json()) as { error?: string | { message?: string } };
          const errorPayload = payload.error;
          const message =
            typeof errorPayload === 'string'
              ? errorPayload
              : errorPayload && typeof errorPayload === 'object' && errorPayload.message
                ? errorPayload.message
                : t('messages.updateProjectError');
          throw new Error(message);
        }

        const payload = (await response.json()) as { isStarred?: boolean };
        const isLatestSequence = starToggleSequenceByProjectRef.current.get(projectId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        setOptimisticStarByProjectId((previous) => {
          const next = new Map(previous);
          next.set(projectId, Boolean(payload.isStarred));
          return next;
        });
      } catch (error) {
        const isLatestSequence = starToggleSequenceByProjectRef.current.get(projectId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        setOptimisticStarByProjectId((previous) => {
          const next = new Map(previous);
          next.set(projectId, previousStarState);
          return next;
        });
        console.error('[Sidebar] Failed to toggle project star:', error);
        alert(t('messages.updateProjectError'));
      }
    };

    void updateStar();
  }, [resolveProjectStarState, t]);

  const isProjectStarred = useCallback(
    (projectId: string) => resolveProjectStarState(projectId),
    [resolveProjectStarState],
  );

  const getProjectSessions = useCallback((project: Project) => getAllSessions(project), []);

  const loadMoreSessionsForProject = useCallback(async (projectId: string) => {
    if (!onLoadMoreSessions) {
      return;
    }

    if (loadingMoreProjectsRef.current.has(projectId)) return;
    loadingMoreProjectsRef.current.add(projectId);
    setLoadingMoreProjects((previous) => {
      const next = new Set(previous);
      next.add(projectId);
      return next;
    });

    try {
      await onLoadMoreSessions(projectId);
    } catch (error) {
      console.error('[Sidebar] Failed to load more sessions:', error);
      alert(t('messages.refreshError'));
    } finally {
      loadingMoreProjectsRef.current.delete(projectId);
      setLoadingMoreProjects((previous) => {
        const next = new Set(previous);
        next.delete(projectId);
        return next;
      });
    }
  }, [onLoadMoreSessions, t]);

  const projectsWithResolvedStarState = useMemo(() => {
    if (optimisticStarByProjectId.size === 0) {
      return projects;
    }

    return projects.map((project) => {
      const optimisticStarState = optimisticStarByProjectId.get(project.projectId);
      if (optimisticStarState === undefined) {
        return project;
      }

      const currentStarState = Boolean(project.isStarred);
      if (currentStarState === optimisticStarState) {
        return project;
      }

      return {
        ...project,
        isStarred: optimisticStarState,
      };
    });
  }, [optimisticStarByProjectId, projects]);

  const sortedProjects = useMemo(
    () => sortProjects(projectsWithResolvedStarState, projectSortOrder),
    [projectSortOrder, projectsWithResolvedStarState],
  );

  const runningProjects = useMemo(() => {
    if (activeSessionIds.size === 0) {
      return [];
    }

    return sortedProjects.reduce<Project[]>((acc, project) => {
      const sessions = (project.sessions ?? []).filter((session) => activeSessionIds.has(String(session.id)));
      const runningCount = sessions.length;

      if (runningCount === 0) {
        return acc;
      }

      acc.push({
        ...project,
        sessions,
        sessionMeta: {
          ...project.sessionMeta,
          total: runningCount,
          hasMore: false,
        },
      });
      return acc;
    }, []);
  }, [activeSessionIds, sortedProjects]);

  const filteredProjects = useMemo(
    () => filterProjects(searchMode === 'running' ? runningProjects : sortedProjects, debouncedSearchQuery),
    [debouncedSearchQuery, runningProjects, searchMode, sortedProjects],
  );

  const filteredArchivedSessions = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch) {
      return archivedSessions;
    }

    return archivedSessions.filter((session) => {
      const searchableFields = [
        session.sessionTitle,
        session.projectDisplayName,
        session.projectPath ?? '',
        session.provider,
      ];

      return searchableFields.some((value) => value.toLowerCase().includes(normalizedSearch));
    });
  }, [archivedSessions, debouncedSearchQuery]);

  const filteredArchivedProjects = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch) {
      return archivedProjects;
    }

    return archivedProjects.filter((project) => {
      const projectMatches = [
        project.displayName,
        project.fullPath || '',
      ].some((value) => value.toLowerCase().includes(normalizedSearch));

      if (projectMatches) {
        return true;
      }

      return getAllSessions(project).some((session) => {
        const sessionSummary =
          typeof session.summary === 'string' ? session.summary : '';

        return [
          sessionSummary,
          session.__provider,
        ].some((value) => value.toLowerCase().includes(normalizedSearch));
      });
    });
  }, [archivedProjects, debouncedSearchQuery]);

  // Keyed by projectId so the rename survives display-name mutations that arrive
  // while the input is open.
  const startEditingProject = useCallback((project: Project) => {
    setActiveRename({ target: 'project', id: project.projectId, draft: project.displayName });
  }, []);

  const startEditingSession = useCallback(
    (projectId: string, sessionId: string, initialName: string) => {
      setActiveRename({ target: 'session', id: sessionId, projectId, draft: initialName });
    },
    [],
  );

  const updateRenameDraft = useCallback((draft: string) => {
    setActiveRename((previous) => (previous ? { ...previous, draft } : previous));
  }, []);

  const cancelRename = useCallback(() => {
    setActiveRename(null);
  }, []);

  const saveProjectName = useCallback(
    // `projectId` is the DB primary key; the rename API resolves the path
    // through the `projects` table before writing the new display name.
    async (projectId: string, nextName: string) => {
      try {
        const response = await api.renameProject(projectId, nextName);
        if (response.ok) {
          await paletteOps.refreshProjects();
        } else {
          console.error('Failed to rename project');
        }
      } catch (error) {
        console.error('Error renaming project:', error);
      } finally {
        setActiveRename(null);
      }
    },
    [paletteOps],
  );

  const showDeleteSessionConfirmation = useCallback(
    (
      sessionId: string,
      sessionTitle: string,
      options: { isArchived?: boolean } = {},
    ) => {
      setPendingDeletion({
        kind: 'session',
        sessionId,
        sessionTitle,
        isArchived: Boolean(options.isArchived),
      });
    },
    [],
  );

  // 归档 = 同一端点的软删(isArchived=1);行可从归档列表恢复,不需要确认。
  const archiveSession = useCallback(async (sessionId: string) => {
    try {
      const response = await api.deleteSession(sessionId, false);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to archive session:', {
          status: response.status,
          error: errorText,
        });
        alert(readSessionDeleteFailure(errorText) ?? t('messages.deleteSessionFailed'));
        return;
      }
      onSessionDelete?.(sessionId);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT));
      }
      setRecentConversations((previous) => {
        const remaining = previous.filter((conversation) => conversation.sessionId !== sessionId);
        if (remaining.length !== previous.length) {
          setRecentConversationsTotal((total) => Math.max(0, total - 1));
        }
        return remaining;
      });
      await fetchArchivedSessions();
    } catch (error) {
      console.error('[Sidebar] Error archiving session:', error);
      alert(t('messages.deleteSessionError'));
    }
  }, [fetchArchivedSessions, onSessionDelete, t]);

  // Only the dialog's "delete permanently" button calls this; archiving has its
  // own action. It takes no argument so a button's click event can never be
  // read as the hard-delete flag (it once reached the server as `force=[object Object]`).
  const confirmDeleteSession = useCallback(async () => {
    if (pendingDeletion?.kind !== 'session') {
      return;
    }

    const { sessionId } = pendingDeletion;
    setPendingDeletion(null);

    try {
      const response = await api.deleteSession(sessionId, true);

      if (response.ok) {
        onSessionDelete?.(sessionId);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT));
        }
        // Same gap as rename: nothing refetched the recents feed, so the row the
        // user just archived stayed in the list. Archiving keeps the session, so
        // only the non-archived total moves.
        setRecentConversations((previous) => {
          const remaining = previous.filter((conversation) => conversation.sessionId !== sessionId);
          if (remaining.length !== previous.length) {
            setRecentConversationsTotal((total) => Math.max(0, total - 1));
          }
          return remaining;
        });
        await fetchArchivedSessions();
      } else {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to delete session:', {
          status: response.status,
          error: errorText,
        });
        alert(readSessionDeleteFailure(errorText) ?? t('messages.deleteSessionFailed'));
      }
    } catch (error) {
      console.error('[Sidebar] Error deleting session:', error);
      alert(t('messages.deleteSessionError'));
    }
  }, [fetchArchivedSessions, onSessionDelete, pendingDeletion, t]);

  const setProjectSessionSelection = useCallback((selection: SidebarSessionSelection) => {
    setSessionSelection(selection);
    // Selecting replaces the row's controls, so an open rename would be left
    // hanging behind the checkboxes with no way to save it.
    setActiveRename(null);
  }, []);

  const toggleSessionSelected = useCallback((projectId: string, sessionId: string) => {
    setSessionSelection((previous) => {
      // A row of another project starts that project's selection from scratch;
      // one selection at a time is what keeps a bulk delete inside one list.
      const sessionIds = new Set(previous?.projectId === projectId ? previous.sessionIds : []);
      if (!sessionIds.delete(sessionId)) {
        sessionIds.add(sessionId);
      }
      return { projectId, sessionIds };
    });
  }, []);

  const cancelSessionSelection = useCallback(() => {
    setSessionSelection(null);
  }, []);

  // Takes the ids instead of reading `sessionSelection`, so it stays referentially
  // stable: it is handed to every memoized project row, and re-creating it on each
  // tick of the selection would re-render all of them.
  const showDeleteSelectedSessionsConfirmation = useCallback((sessionIds: string[]) => {
    if (sessionIds.length === 0) {
      return;
    }

    setPendingDeletion({ kind: 'sessions', sessionIds });
  }, []);

  const confirmDeleteSessions = useCallback(async (hardDelete = false) => {
    if (pendingDeletion?.kind !== 'sessions') {
      return;
    }

    const selectionProjectId = sessionSelection?.projectId ?? null;
    setPendingDeletion(null);
    // Leaving selection mode as soon as the dialog is accepted takes the
    // "Delete N sessions" button away while the requests are out, so the same
    // rows cannot be confirmed twice.
    setSessionSelection(null);

    // The ids were resolved when the dialog opened, so they are checked again
    // now: a session that started a response since then is left alone (the rule
    // the rows apply), and one an earlier confirmation is still deleting is not
    // sent twice. Neither is a failure — nothing was attempted for them.
    const deletingIds = sessionIdsBeingDeletedRef.current;
    const sessionIds = pendingDeletion.sessionIds.filter(
      (sessionId) =>
        !deletingIds.has(sessionId) &&
        !(activeSessions.has(sessionId) && !backgroundSessionIds.has(sessionId)),
    );
    if (sessionIds.length === 0) {
      return;
    }
    sessionIds.forEach((sessionId) => deletingIds.add(sessionId));

    // One request per id: the endpoint deletes a single session, and settling
    // them all means one failure does not hide the sessions that did go.
    const outcomes = await Promise.allSettled(
      sessionIds.map(async (sessionId) => {
        const response = await api.deleteSession(sessionId, hardDelete);
        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`status ${response.status}: ${errorText}`);
        }
        return sessionId;
      }),
    );
    sessionIds.forEach((sessionId) => deletingIds.delete(sessionId));

    const deletedSessionIds: string[] = [];
    const failedSessionIds: string[] = [];
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        deletedSessionIds.push(outcome.value);
      } else {
        failedSessionIds.push(sessionIds[index]);
        console.error('[Sidebar] Failed to delete session:', {
          sessionId: sessionIds[index],
          error: outcome.reason,
        });
      }
    });

    if (deletedSessionIds.length > 0) {
      const deletedIdSet = new Set(deletedSessionIds);
      deletedSessionIds.forEach((sessionId) => onSessionDelete?.(sessionId));
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT));
      }
      // Same bookkeeping as the single delete, batched: the recents feed is not
      // refetched here, so the rows that just went are pruned from it by hand.
      // Counted outside the updater so both updaters stay pure: React may run an
      // updater twice, which would take the rows off the total twice.
      const removed = recentConversations.filter((conversation) => deletedIdSet.has(conversation.sessionId)).length;
      setRecentConversations((previous) =>
        previous.filter((conversation) => !deletedIdSet.has(conversation.sessionId)),
      );
      if (removed > 0) {
        setRecentConversationsTotal((total) => Math.max(0, total - removed));
      }
      await fetchArchivedSessions();
    }

    if (failedSessionIds.length > 0) {
      // The rows that could not be deleted come back ticked, ready to retry —
      // unless another selection was started while the requests were out.
      if (selectionProjectId) {
        setSessionSelection(
          (current) => current ?? { projectId: selectionProjectId, sessionIds: new Set(failedSessionIds) },
        );
      }
      alert(
        t('messages.deleteSessionsPartialFailure', {
          count: failedSessionIds.length,
          total: sessionIds.length,
        }),
      );
    }
  }, [activeSessions, backgroundSessionIds, fetchArchivedSessions, onSessionDelete, pendingDeletion, recentConversations, sessionSelection, t]);

  const requestProjectDelete = useCallback(
    (project: Project) => {
      setPendingDeletion({
        kind: 'project',
        project,
        sessionCount: getProjectSessions(project).length,
        isArchived: false,
      });
    },
    [getProjectSessions],
  );

  // Archived rows offer no archive-only option in the dialog, so this variant
  // only ever leads to the permanent-delete confirmation.
  const requestArchivedProjectDelete = useCallback(
    (project: ArchivedProjectListItem) => {
      setPendingDeletion({
        kind: 'project',
        project,
        sessionCount: getAllSessions(project).length,
        isArchived: true,
      });
    },
    [],
  );

  const confirmDeleteProject = useCallback(async (deleteData = false) => {
    if (pendingDeletion?.kind !== 'project') {
      return;
    }

    const { project } = pendingDeletion;

    setPendingDeletion(null);
    // Track in-flight deletes by projectId so the UI can disable actions
    // even if the project object is rebuilt while the request is flying.
    setDeletingProjects((prev) => new Set([...prev, project.projectId]));

    try {
      const response = await api.deleteProject(project.projectId, deleteData);

      if (response.ok) {
        onProjectDelete?.(project.projectId);
        // Deleting an archived project must also collapse its card in the
        // archive view; the active-list cleanup stays in onProjectDelete.
        await Promise.all([
          fetchArchivedSessions(),
          sessionPins ? sessionPins.refreshPins() : Promise.resolve(),
        ]);
      } else {
        const data = (await response.json()) as { error?: string | { message?: string } };
        const err = data.error;
        const message =
          typeof err === 'string' ? err : err && typeof err === 'object' && err.message ? err.message : t('messages.deleteProjectFailed');
        alert(message);
      }
    } catch (error) {
      console.error('Error deleting project:', error);
      alert(t('messages.deleteProjectError'));
    } finally {
      setDeletingProjects((prev) => {
        const next = new Set(prev);
        next.delete(project.projectId);
        return next;
      });
    }
  }, [pendingDeletion, onProjectDelete, fetchArchivedSessions, sessionPins, t]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      onProjectSelect(project);
    },
    [onProjectSelect],
  );

  const openArchivedSession = useCallback((session: ArchivedSessionListItem) => {
    const activeProject = session.projectId
      ? projects.find((candidate) => candidate.projectId === session.projectId)
      : null;
    const archivedProject = session.projectId
      ? archivedProjects.find((candidate) => candidate.projectId === session.projectId)
      : null;
    const matchingProject = activeProject ?? archivedProject ?? null;
    const sessionPayload: ProjectSession = {
      id: session.sessionId,
      summary: session.sessionTitle,
      __provider: session.provider,
      __projectId: matchingProject?.projectId ?? session.projectId ?? undefined,
    };

    // Archived sessions still need a selected project context. Active projects
    // come from the normal sidebar list, while archived-project sessions resolve
    // through the archive payload loaded by this controller.
    if (matchingProject) {
      handleProjectSelect(matchingProject);
    }

    onSessionSelect(sessionPayload);
  }, [archivedProjects, handleProjectSelect, onSessionSelect, projects]);

  const restoreArchivedProject = useCallback(async (projectId: string) => {
    try {
      const response = await api.restoreProject(projectId);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to restore project:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.restoreProjectFailed', 'Failed to restore project. Please try again.'));
        return;
      }

      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
        sessionPins ? sessionPins.refreshPins() : Promise.resolve(),
      ]);
    } catch (error) {
      console.error('[Sidebar] Error restoring project:', error);
      alert(t('messages.restoreProjectError', 'Error restoring project. Please try again.'));
    }
  }, [fetchArchivedSessions, onRefresh, sessionPins, t]);

  const restoreArchivedSession = useCallback(async (sessionId: string) => {
    try {
      const response = await api.restoreSession(sessionId);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to restore session:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.restoreSessionFailed', 'Failed to restore session. Please try again.'));
        return;
      }

      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
        sessionPins ? sessionPins.refreshPins() : Promise.resolve(),
      ]);
    } catch (error) {
      console.error('[Sidebar] Error restoring session:', error);
      alert(t('messages.restoreSessionError', 'Error restoring session. Please try again.'));
    }
  }, [fetchArchivedSessions, onRefresh, sessionPins, t]);

  const refreshProjects = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
        sessionPins ? sessionPins.refreshPins() : Promise.resolve(),
        searchMode === 'conversations'
          ? fetchRecentConversationsPage(0, false)
          : searchMode === 'bots'
            ? reloadBots()
            : Promise.resolve(),
      ]);
    } finally {
      setIsRefreshing(false);
    }
  }, [fetchArchivedSessions, fetchRecentConversationsPage, onRefresh, reloadBots, searchMode, sessionPins]);

  const updateSessionSummary = useCallback(
    // `_projectId` and `_provider` are preserved for compatibility with
    // existing sidebar callback signatures; backend rename only needs sessionId.
    async (_projectId: string, sessionId: string, summary: string, _provider: LLMProvider) => {
      const trimmed = summary.trim();
      if (!trimmed) {
        setActiveRename(null);
        return;
      }
      try {
        let renamed = false;
        if (onRenameSession) {
          renamed = await onRenameSession(sessionId, trimmed);
        } else {
          const response = await api.renameSession(sessionId, trimmed);
          if (response.ok) {
            renamed = true;
            await onRefresh();
          } else {
            console.error('[Sidebar] Failed to rename session:', response.status);
          }
        }

        if (renamed) {
          // Keep the Conversations feed in step in place so pages loaded past
          // the first are not discarded.
          setRecentConversations((previous) => previous.map((conversation) => (
            conversation.sessionId === sessionId
              ? { ...conversation, sessionTitle: trimmed }
              : conversation
          )));
        } else {
          alert(t('messages.renameSessionFailed'));
        }
      } catch (error) {
        console.error('[Sidebar] Error renaming session:', error);
        alert(t('messages.renameSessionError'));
      } finally {
        setActiveRename(null);
      }
    },
    [onRefresh, onRenameSession, t],
  );

  /**
   * Pins or unpins a session through SessionPinsContext (serialized writes and
   * recoverable sidebar error banner). Projects and other devices receive the
   * updated pin state over the `session_upserted` WebSocket delta without a
   * full `/api/projects` refresh.
   */
  const setSessionPinned = useCallback(
    async (sessionId: string, isPinned: boolean) => {
      let ok = false;
      if (sessionPins) {
        ok = await sessionPins.setSessionPinned(sessionId, isPinned);
      } else {
        try {
          const response = await api.setSessionPinned(sessionId, isPinned);
          ok = response.ok;
          if (!response.ok) {
            console.error('[Sidebar] Failed to pin session:', response.status);
          }
        } catch (error) {
          console.error('[Sidebar] Error pinning session:', error);
        }
      }

      if (!ok) {
        return;
      }

      setRecentConversations((previous) => previous.map((conversation) => (
        conversation.sessionId === sessionId ? { ...conversation, isPinned } : conversation
      )));
    },
    [sessionPins],
  );

  /**
   * Branches a session and opens the copy.
   *
   * The new row arrives over the websocket as a `session_upserted`, so nothing
   * is refetched here — the sidebar already has it by the time this navigates.
   */
  const forkSession = useCallback(
    async (session: SessionWithProvider) => {
      try {
        const response = await api.forkSession(session.id);
        const payload = await response.json();
        const forkedSessionId = payload?.data?.sessionId;
        if (!response.ok || typeof forkedSessionId !== 'string') {
          throw new Error(payload?.message || `HTTP ${response.status}`);
        }

        onSessionSelect({
          id: forkedSessionId,
          summary: payload.data.sessionName,
          __provider: session.__provider,
          __projectId: session.__projectId,
        } as ProjectSession);
      } catch (error) {
        console.error('[Sidebar] Error forking session:', error);
        // Sonner toast, same channel as the per-message fork entry, so both
        // fork paths fail the same way instead of one popping a blocking alert.
        toast.error(t('messages.forkSessionError'));
      }
    },
    [onSessionSelect, t],
  );

  const collapseSidebar = useCallback(() => {
    setSidebarVisible(false);
  }, [setSidebarVisible]);

  const expandSidebar = useCallback(() => {
    setSidebarVisible(true);
  }, [setSidebarVisible]);

  // Wrapped rather than reset from an effect: leaving the Projects tab hides the
  // ticked rows, and a selection left behind would come back with the tab.
  const changeSearchMode = useCallback((mode: SidebarSearchMode) => {
    setSessionSelection(null);
    setSearchMode(mode);
  }, []);

  return {
    isSidebarCollapsed,
    isProjectExpanded,
    activeRename,
    showNewProject,
    initialSessionsLoaded,
    currentTime,
    isRefreshing,
    searchFilter,
    deletingProjects,
    loadingMoreProjects,
    pendingDeletion,
    showVersionModal,
    filteredProjects,
    sortedProjects,
    runningSessionsCount,
    archivedProjects: filteredArchivedProjects,
    archivedSessions: filteredArchivedSessions,
    archivedSessionsCount: archivedProjects.length + archivedSessions.length,
    isArchivedSessionsLoading,
    recentConversations: recentConversationsWithCurrentTitles,
    recentConversationsTotal,
    recentConversationsHasMore,
    isRecentConversationsLoading,
    isLoadingMoreRecentConversations,
    recentConversationsError,
    hasRecentConversationsSettled,
    reloadRecentConversations,
    loadMoreRecentConversations,
    botsListState,
    toggleProject,
    handleSessionClick,
    forkSession,
    setSessionPinned,
    toggleStarProject,
    isProjectStarred,
    getProjectSessions,
    loadMoreSessionsForProject,
    startEditingProject,
    startEditingSession,
    updateRenameDraft,
    cancelRename,
    saveProjectName,
    showDeleteSessionConfirmation,
    confirmDeleteSession,
    archiveSession,
    sessionSelection,
    setProjectSessionSelection,
    toggleSessionSelected,
    cancelSessionSelection,
    showDeleteSelectedSessionsConfirmation,
    confirmDeleteSessions,
    requestProjectDelete,
    requestArchivedProjectDelete,
    confirmDeleteProject,
    handleProjectSelect,
    openArchivedSession,
    restoreArchivedProject,
    restoreArchivedSession,
    refreshProjects,
    updateSessionSummary,
    collapseSidebar,
    expandSidebar,
    setShowNewProject,
    searchMode,
    setSearchMode: changeSearchMode,
    conversationResults,
    isSearching,
    searchProgress,
    clearConversationResults: useCallback(() => {
      searchSeqRef.current += 1;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults(null);
    }, []),
    setSearchFilter,
    setPendingDeletion,
    setShowVersionModal,
  };
}
