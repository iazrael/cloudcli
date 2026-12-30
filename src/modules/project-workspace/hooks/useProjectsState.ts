import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { api } from '@/shared/api';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import { setProjectsForSpokenNames } from '@/shared/spokenSessionNames';
import { getPageTitle, setPageTitle } from '@/shared/utils';
import type { ServerEvent,
  AppTab,
  LLMProvider,
  LoadingProgress,
  Project,
  ProjectSession,
  IsSessionProcessing,
  SessionRemovedEvent,
  SessionUpsertedEvent,
} from '@/shared/types';
import { mergeProjectSelectionMetadata } from '@/modules/project-workspace/utils/projectSelectionMetadata';
import { mergeSessionSelectionMetadata } from '@/modules/project-workspace/utils/sessionSelectionMetadata';
import {
  countLoadedProjectSessions,
  getProjectSessions,
  mergeExpandedSessionPages,
  mergeSessionProviderLists,
  projectsHaveChanges,
  removeSessionFromProject,
  removeSessionIdsFromProject,
  serialize,
} from '@/modules/project-workspace/utils/projectsMerge';
import { readSelectedProvider } from '@/shared/selectedProvider';

type UseProjectsStateArgs = {
  sessionId?: string;
  navigate: NavigateFunction;
  /** Subscription to the unified websocket event stream. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  isMobile: boolean;
  isSessionProcessing: IsSessionProcessing;
};

/**
 * Shape of the per-session sidebar delta (`kind: session_upserted`). It carries
 * everything needed to upsert one session row in place — no full project-list
 * snapshot is ever pushed.
 *
 * Produced on the wire by exactly one builder,
 * `server/modules/websocket/services/session-upsert-broadcast.service.ts`,
 * which both the on-disk sessions watcher and the chat run registry go through.
 * The shape itself is the shared wire contract, so both sides read the same
 * fields.
 */

type FetchProjectsOptions = {
  showLoadingState?: boolean;
};

type RegisterOptimisticSessionArgs = {
  sessionId: string;
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
};

/**
 * Shape of `GET /api/providers/sessions/:sessionId` — the authoritative
 * session → owning-project resolution used when a `/session/<id>` URL points
 * at a session that is not present in the paginated project payloads.
 */
type SessionDetailsApiPayload = {
  data?: {
    sessionId?: string;
    provider?: string;
    summary?: string;
    createdAt?: string | null;
    lastActivity?: string | null;
    botId?: string | null;
    project?: {
      projectId?: string;
      path?: string;
      fullPath?: string;
      displayName?: string;
      isStarred?: boolean;
    } | null;
  };
};

type ProjectSessionPage = Pick<Project, 'sessions' | 'sessionMeta'>;

// Title-only WS frames preserve list order/activity; confirmed local renames
// additionally update off-page ancestor context without reordering the list.
const renameSessionInProject = (
  project: Project, ids: ReadonlySet<string>, summary: string, includeAncestors = false,
): Project => {
  let changed = false;
  const sessions = (project.sessions ?? []).map((session) => {
    let next = session;
    if (ids.has(String(session.id)) && session.summary !== summary) next = { ...next, summary };
    if (includeAncestors && session.forkAncestors?.some((ancestor) => ids.has(ancestor.id) && ancestor.summary !== summary)) {
      next = { ...next, forkAncestors: session.forkAncestors.map((ancestor) =>
        ids.has(ancestor.id) ? { ...ancestor, summary } : ancestor) };
    }
    changed ||= next !== session;
    return next;
  });
  return changed ? { ...project, sessions } : project;
};

// A project's immutable page is indexed once; route/selection lookups do
// not rescan every session when an unrelated project receives a delta.
const projectSessionIndexes = new WeakMap<ProjectSession[], Map<string, ProjectSession>>();
function findSession(projects: readonly Project[], id: string) {
  for (const project of projects) {
    const sessions = project.sessions;
    if (!sessions?.length) continue;
    let index = projectSessionIndexes.get(sessions);
    if (!index) {
      index = new Map();
      for (const session of sessions) {
        if (!index.has(session.id)) index.set(session.id, session);
      }
      projectSessionIndexes.set(sessions, index);
    }
    const session = index.get(id);
    if (session) return { project, session };
  }
  return null;
}

type SessionIntent = {
  id: string;
  /** Explicit user selection has its own transient search/row hints. */
  pick: object;
  hint?: Partial<ProjectSession>;
  hintRow?: ProjectSession;
  /** A title-only server frame has extra metadata but may not change sidebar order. */
  titleFrameMetadata?: Partial<ProjectSession>;
  /** Only genuinely unloaded/archived sessions need a standalone descriptor. */
  detached?: ProjectSession;
};

const DEFAULT_PROVIDER: LLMProvider = 'claude';

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : DEFAULT_PROVIDER;
};

type WorkspaceCatalog = {
  projects: Project[];
  projectSelection: { id: string; detached?: Project } | null;
  sessionIntent: SessionIntent | null;
  // Memoized, read-only projections of this same immutable snapshot. Only
  // deriveCatalog writes these; no event updates a separate selected row.
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
};

const projectMetadata = (project: Project): Project => ({
  projectId: project.projectId, displayName: project.displayName, fullPath: project.fullPath,
  path: project.path, isStarred: project.isStarred,
});

const workspaceSessionMetadata = (session: ProjectSession): ProjectSession => {
  const { lastActivity: _activity, messageCount: _count, forkAncestors: _ancestors, ...metadata } = session;
  return metadata;
};

/** Canonical pages and selection intent advance in one React state transaction.
 * No projection cache or fallback is mutated during a speculative render.
 */
function deriveCatalog(previous: WorkspaceCatalog, next: WorkspaceCatalog): WorkspaceCatalog {
  if (previous === next) return previous;
  let { projectSelection, sessionIntent } = next;
  const projectId = projectSelection?.id;
  const knownProject = projectId ? next.projects.find((project) => project.projectId === projectId) : undefined;
  const project = knownProject || (projectSelection && (
    previous.selectedProject?.projectId === projectSelection.id ? previous.selectedProject : projectSelection.detached
  ));
  const selectedProject = project
    ? previous.selectedProject?.projectId === project.projectId
      ? mergeProjectSelectionMetadata(previous.selectedProject, project) : projectMetadata(project)
    : null;
  if (knownProject && projectSelection?.detached) projectSelection = { id: projectSelection.id };
  const selectedRow = sessionIntent && findSession(next.projects, sessionIntent.id);
  const row = selectedRow?.session ?? sessionIntent?.detached
    ?? (previous.selectedSession?.id === sessionIntent?.id ? previous.selectedSession : null);
  const incoming: ProjectSession | null = row && sessionIntent ? {
    ...workspaceSessionMetadata(row),
    ...(selectedRow ? { __projectId: row.__projectId ?? selectedRow.project.projectId, __provider: getSessionProvider(row) } : {}),
    ...(sessionIntent.hintRow === selectedRow?.session ? sessionIntent.hint : {}),
    ...sessionIntent.titleFrameMetadata,
  } : null;
  const selectedSession = incoming && previous.selectedSession?.id === incoming.id
    && previous.sessionIntent?.pick === sessionIntent?.pick
      ? mergeSessionSelectionMetadata(previous.selectedSession, incoming)
      : incoming;
  if (selectedRow && sessionIntent && (sessionIntent.detached || (sessionIntent.hintRow && sessionIntent.hintRow !== selectedRow.session))) {
    const { detached: _detached, hintRow, hint, ...intent } = sessionIntent;
    sessionIntent = { ...intent, ...(hintRow === selectedRow.session ? { hintRow, hint } : {}) };
  }
  return { ...next, projectSelection, sessionIntent, selectedProject, selectedSession };
}

const mergeProjectSessionPage = (
  existingProject: Project,
  sessionsPage: ProjectSessionPage,
): Project => {
  const mergedProject: Project = {
    ...existingProject,
    sessions: mergeSessionProviderLists(existingProject.sessions ?? [], sessionsPage.sessions ?? []),
  };

  const totalSessions = Number(sessionsPage.sessionMeta?.total ?? existingProject.sessionMeta?.total ?? 0);
  mergedProject.sessionMeta = {
    ...existingProject.sessionMeta,
    ...sessionsPage.sessionMeta,
    total: totalSessions,
    hasMore: countLoadedProjectSessions(mergedProject) < totalSessions,
  };

  return mergedProject;
};

const getSessionAliasIds = (event: SessionUpsertedEvent): Set<string> => {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') {
      return;
    }

    const trimmed = value.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  };

  add(event.sessionId);
  add(event.providerSessionId);
  add(event.session?.id);

  return ids;
};

/**
 * Upserts one session into a project's normalized session list.
 *
 * Existing rows are updated in place (summary/lastActivity changes from the
 * watcher); new rows are prepended since the watcher only fires for sessions
 * with fresh activity. `sessionMeta.total` grows only on insert.
 */
const upsertSessionIntoProject = (project: Project, event: SessionUpsertedEvent): Project => {
  const sessions = project.sessions ?? [];
  const aliasIds = getSessionAliasIds(event);
  const normalizedSession: ProjectSession = {
    ...event.session,
    id: event.sessionId,
    __provider: event.provider,
  };
  const existingIndex = sessions.findIndex((session) => aliasIds.has(String(session.id)));

  let nextSessions: ProjectSession[];
  let inserted = false;
  if (existingIndex >= 0) {
    let changed = false;
    nextSessions = [];

    for (const [index, session] of sessions.entries()) {
      if (index === existingIndex) {
        const updated = { ...session, ...normalizedSession };
        // Never let a later upsert that carries an empty summary blank out a
        // title we already have. Fresh sessions momentarily broadcast an empty
        // custom_name before the disk indexer fills it in, which would
        // otherwise flash the row back to the "New session" placeholder.
        if (!normalizedSession.summary?.trim() && session.summary?.trim()) {
          updated.summary = session.summary;
        }
        if (serialize(session) !== serialize(updated)) {
          changed = true;
        }
        nextSessions.push(updated);
        continue;
      }

      if (aliasIds.has(String(session.id))) {
        changed = true;
        continue;
      }

      nextSessions.push(session);
    }

    if (!changed) {
      return project;
    }
  } else {
    nextSessions = [normalizedSession, ...sessions];
    inserted = true;
  }

  const next: Project = { ...project, sessions: nextSessions };
  if (inserted) {
    // A session already carried as an ancestor context of a loaded fork is
    // not a new row to count — the upsert just gives it a live row.
    const wasAncestor = sessions.some((session) => session.forkAncestors?.some((ancestor) => aliasIds.has(ancestor.id)));
    const total = Number(project.sessionMeta?.total ?? 0) + (wasAncestor ? 0 : 1);
    next.sessionMeta = {
      ...project.sessionMeta,
      total,
      hasMore: countLoadedProjectSessions(next) < total,
    };
  }

  return next;
};

const projectFromRegistration = (project: Project): Project => ({
  projectId: project.projectId,
  path: project.path || project.fullPath,
  fullPath: project.fullPath || project.path || '',
  displayName: project.displayName,
  isStarred: project.isStarred,
  sessions: project.sessions ?? [],
  sessionMeta: project.sessionMeta ?? { hasMore: false, total: countLoadedProjectSessions(project) },
});

const VALID_TABS: Set<string> = new Set(['chat', 'files', 'shell', 'git', 'browser', 'scheduled', 'executions']);

const isValidTab = (tab: string): tab is AppTab => {
  return VALID_TABS.has(tab) || tab.startsWith('plugin:');
};

const readPersistedTab = (): AppTab => {
  try {
    const stored = localStorage.getItem('activeTab');
    if (stored && isValidTab(stored)) {
      return stored as AppTab;
    }
  } catch {
    // localStorage unavailable
  }
  return 'chat';
};

export function useProjectsState({
  sessionId,
  navigate,
  subscribe,
  isMobile,
  isSessionProcessing,
}: UseProjectsStateArgs) {
  // One immutable workspace catalog owns canonical pages and selection intent.
  const [catalog, setCatalog] = useState<WorkspaceCatalog>(() => ({
    projects: [], projectSelection: null, sessionIntent: null,
    selectedProject: null, selectedSession: null,
  }));
  const { projects, selectedProject, selectedSession } = catalog;
  // External event handlers see only the latest committed snapshot, never
  // data prepared by an interrupted speculative React render.
  const catalogRef = useRef(catalog);
  useLayoutEffect(() => { catalogRef.current = catalog; }, [catalog]);
  const updateCatalog = useCallback((patch: (previous: WorkspaceCatalog) => WorkspaceCatalog) => {
    setCatalog((previous) => deriveCatalog(previous, patch(previous)));
  }, []);
  const setProjects = useCallback((patch: (previous: Project[]) => Project[]) => {
    updateCatalog((previous) => {
      const next = patch(previous.projects);
      return next === previous.projects ? previous : { ...previous, projects: next };
    });
  }, [updateCatalog]);
  // The workspace remains mounted in Projects, Conversations and search views.
  // A conditional sidebar list cannot own the browser's title.
  const pageTitle = getPageTitle(selectedProject, selectedSession);
  const pageTitleIdentity = selectedSession?.id ?? selectedProject?.projectId ?? null;
  const previousPageTitleIdentity = useRef<string | null>(null);
  useEffect(() => {
    setPageTitle(pageTitle, previousPageTitleIdentity.current === pageTitleIdentity);
    previousPageTitleIdentity.current = pageTitleIdentity;
  }, [pageTitle, pageTitleIdentity]);

  const [attentionSessionIds, setAttentionSessionIds] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<AppTab>(readPersistedTab);

  useEffect(() => {
    try {
      localStorage.setItem('activeTab', activeTab);
    } catch {
      // Silently ignore storage errors
    }
  }, [activeTab]);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isLoadingProjects, setIsLoadingProjects] = useState(true);
  const [loadingProgress, setLoadingProgress] = useState<LoadingProgress | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState('agents');
  const [externalMessageUpdate, setExternalMessageUpdate] = useState(0);
  /**
   * `newSessionTrigger` is an explicit, monotonic intent signal for user-driven
   * New Session actions.
   *
   * It exists because `handleNewSession` can be invoked while the app is already in
   * the same visible state (`selectedSession === null`, `activeTab === 'chat'`,
   * route already `/`). In that case, React/router updates are idempotent and no
   * downstream reset logic runs.
   *
   * Usage across the codebase:
   * 1) Produced here in `handleNewSession` via increment (always changes).
   * 2) Returned from this hook and threaded through:
   *    useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface.
   * 3) Consumed in `useChatSessionState` as an effect dependency to forcibly clear
   *    chat-local state (`currentSessionId`, pending draft message, streaming flags,
   *    pending session storage keys, pagination/scroll artifacts).
   *
   * Keeping this signal dedicated avoids coupling resets to unrelated counters/events
   * (for example websocket/project refresh updates) that could cause accidental resets.
   */
  const [newSessionTrigger, setNewSessionTrigger] = useState(0);

  const loadingProgressTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Guards the one-time mount fetch below. `fetchProjects` is stable, so the
   * effect only ever re-runs because StrictMode remounts the tree in
   * development — and each extra run costs a full `/api/projects`, which
   * re-scans every provider transcript on the server and re-broadcasts the
   * sidebar's loading progress. Two overlapping scans finish far enough apart
   * that the progress bar replayed from zero, showing the loading screen twice
   * on every refresh.
   */
  const mountFetchStartedRef = useRef(false);
  /**
   * Ref mirrors for state the websocket subscription handler needs.
   *
   * The subscription is registered once (per `subscribe` identity) and events
   * are dispatched synchronously outside React's render cycle, so the handler
   * must read the latest values through refs instead of stale closures —
   * re-subscribing on every state change would risk missing events.
   */
  const selectProject = useCallback((project: Project | null) => {
    updateCatalog((previous) => {
      if (project?.projectId === previous.projectSelection?.id) return previous;
      return { ...previous, projectSelection: project ? {
        id: project.projectId,
        ...(previous.projects.some((row) => row.projectId === project.projectId) ? {} : { detached: projectMetadata(project) }),
      } : null };
    });
  }, [updateCatalog]);
  const selectSession = useCallback((session: ProjectSession | null) => {
    updateCatalog((previous) => {
      if (!session) return previous.sessionIntent ? { ...previous, sessionIntent: null } : previous;
      const loaded = findSession(previous.projects, session.id)?.session;
      if (!loaded) return { ...previous, sessionIntent: { id: session.id, pick: {}, detached: workspaceSessionMetadata(session) } };
      // A clicked search result can carry a one-shot locator/title hint
      // different from a paginated row. Retain only those differences.
      const hint = Object.fromEntries(Object.entries(session).filter(([key, value]) =>
        key !== 'id' && key !== 'lastActivity' && key !== 'messageCount' && key !== 'forkAncestors'
        && value !== loaded[key],
      ));
      return { ...previous, sessionIntent: {
        id: session.id, pick: {}, ...(Object.keys(hint).length ? { hint, hintRow: loaded } : {}),
      } };
    });
  }, [updateCatalog]);

  // Only off-page descriptors and transient hints need reconciliation. All
  // ordinary selected metadata is derived from an updated canonical page.
  const reconcileSessionIntent = useCallback((ids: ReadonlySet<string>, metadata: Partial<ProjectSession>, canonicalId?: string, titleOnly = false) => {
    updateCatalog((previous) => {
      const current = previous.sessionIntent;
      if (!current || !ids.has(current.id)) return previous;
      if (!current.hint && !current.detached && !current.titleFrameMetadata && !titleOnly && (!canonicalId || canonicalId === current.id)) return previous;
      const view = previous.selectedSession;
      const changed = view && view.id === current.id && mergeSessionSelectionMetadata(view, metadata) !== view;
      const apply = (intent: SessionIntent): WorkspaceCatalog => ({ ...previous, sessionIntent: intent });
      if (canonicalId && canonicalId !== current.id) {
        return apply({ id: canonicalId, pick: current.pick, detached: { ...view, ...workspaceSessionMetadata({ ...metadata, id: canonicalId }), id: canonicalId } });
      }
      if (current.detached && !findSession(previous.projects, current.id)) {
        const detached = mergeSessionSelectionMetadata(current.detached, metadata);
        return detached === current.detached ? previous : apply({ ...current, detached });
      }
      const titleFrameMetadata = { ...current.titleFrameMetadata };
      if (titleOnly && view) {
        if (!changed) return previous;
        const projected = mergeSessionSelectionMetadata(view, metadata);
        const loaded = findSession(previous.projects, current.id)?.session;
        for (const [key, value] of Object.entries(projected)) {
          if (key === 'id' || key === 'summary' || key === 'lastActivity' || key === 'messageCount'
            || key === 'forkAncestors' || key.startsWith('__searchTarget') || !(key in metadata)) continue;
          if (loaded && value !== loaded[key]) titleFrameMetadata[key] = value;
          else delete titleFrameMetadata[key];
        }
      } else {
        // A title rename or partial Bot-unbind does not invalidate unrelated
        // workspace metadata observed from a title-only frame.
        for (const key of Object.keys(titleFrameMetadata)) {
          if (metadata[key] !== undefined) delete titleFrameMetadata[key];
        }
      }
      if (!current.detached && !current.titleFrameMetadata && !Object.keys(titleFrameMetadata).length
        && (!current.hint || !changed)) return previous;
      return apply({
        id: current.id, pick: current.pick,
        ...(!changed && current.hint ? { hint: current.hint, hintRow: current.hintRow } : {}),
        ...(Object.keys(titleFrameMetadata).length ? { titleFrameMetadata } : {}),
      });
    });
  }, [updateCatalog]);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // Chat holds only the viewed session, so the spoken session names read this
  // list to name the run end of any loaded session. Withdrawn on unmount, so a
  // later user never hears an earlier user's session names.
  useEffect(() => {
    setProjectsForSpokenNames(projects);
    return () => setProjectsForSpokenNames([]);
  }, [projects]);
  /** URL session id whose backend lookup already ran (or is in flight) — one attempt per id. */
  const sessionLookupRef = useRef<string | null>(null);
  /**
   * Generation of the newest `/api/projects` request. Several independent
   * triggers call refreshProjectsSilently (a rename, a service-worker
   * notification, the worktrees view), and the server re-synchronizes sessions
   * before responding, so an older response can land last. Applying it would
   * revert the project list and — since the selected projection is derived from the
   * same payload — the workspace header and document title.
   */
  const projectsRequestIdRef = useRef(0);

  useEffect(() => {
    sessionLookupRef.current = null;
  }, [sessionId]);

  const markSessionAttention = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    const viewedSessionId = catalogRef.current.selectedSession?.id ?? sessionId ?? null;
    if (targetSessionId === viewedSessionId) {
      return;
    }

    setAttentionSessionIds((previous) => {
      if (previous.has(targetSessionId)) {
        return previous;
      }

      const next = new Set(previous);
      next.add(targetSessionId);
      return next;
    });
  }, [sessionId]);

  const clearSessionAttention = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    setAttentionSessionIds((previous) => {
      if (!previous.has(targetSessionId)) {
        return previous;
      }

      const next = new Set(previous);
      next.delete(targetSessionId);
      return next;
    });
  }, []);

  const fetchProjects = useCallback(async ({ showLoadingState = true }: FetchProjectsOptions = {}) => {
    // Claimed before the request starts and read again in `finally`, so the
    // loading flag is only ever cleared by the response that actually wrote
    // `projects`.
    const requestId = (projectsRequestIdRef.current += 1);

    try {
      if (showLoadingState) {
        setIsLoadingProjects(true);
      }
      const response = await api.projects();
      const projectData = (await response.json()) as Project[];

      if (projectsRequestIdRef.current !== requestId) {
        return;
      }

      setProjects((prevProjects) => {
        const mergedProjects = mergeExpandedSessionPages(prevProjects, projectData);

        if (prevProjects.length === 0) {
          return mergedProjects;
        }

        return projectsHaveChanges(prevProjects, mergedProjects)
          ? mergedProjects
          : prevProjects;
      });

      // A refresh can settle a clicked hint even when the page rows are otherwise identical.
      const intent = catalogRef.current.sessionIntent;
      if (intent?.hint || intent?.detached || intent?.titleFrameMetadata) {
        const refreshed = findSession(projectData, intent.id);
        if (refreshed) reconcileSessionIntent(new Set([intent.id]), {
          ...refreshed.session, __projectId: refreshed.project.projectId,
        });
      }
    } catch (error) {
      console.error('Error fetching projects:', error);
    } finally {
      // Only the newest request clears the flag, and it clears it whether or not
      // it asked for the spinner, because by now it has written the list.
      //
      // A superseded response must leave the spinner up: it returned above
      // without touching `projects`, so clearing here would render the sidebar's
      // "No projects found" empty state over the still-empty initial list until
      // the newest response lands. Anything that refreshes during the first load
      // — the websocket's reconnect re-sync, a command-palette refresh, React's
      // StrictMode double-mount — supersedes the initial fetch and used to
      // trigger exactly that flash.
      if (projectsRequestIdRef.current === requestId) {
        setIsLoadingProjects(false);
      }
    }
  }, [reconcileSessionIntent, setProjects]);

  const refreshProjectsSilently = useCallback(async () => {
    // Keep chat view stable while still syncing sidebar/session metadata in background.
    await fetchProjects({ showLoadingState: false });
  }, [fetchProjects]);

  const registerOptimisticSession = useCallback(({
    sessionId: newSessionId,
    provider,
    project,
    summary,
  }: RegisterOptimisticSessionArgs) => {
    if (!newSessionId || !project?.projectId) {
      return;
    }

    const now = new Date().toISOString();
    // Left uninferred rather than annotated `ProjectSession`: the wire shape
    // requires a `summary` string, and the annotation would widen the literal
    // back to the optional field and lose that.
    const optimisticSession = {
      id: newSessionId,
      summary: summary ?? '',
      messageCount: 0,
      createdAt: now,
      created_at: now,
      updated_at: now,
      lastActivity: now,
      __provider: provider,
      __projectId: project.projectId,
    };
    // A purely local record that reuses the wire shape to feed
    // `upsertSessionIntoProject`; it is never dispatched onto the socket. The
    // row was created moments ago by `POST /api/providers/sessions` and the
    // provider has not reported an id yet, which the wire shape spells `null`
    // rather than an absent field.
    const upsert: SessionUpsertedEvent = {
      kind: 'session_upserted',
      sessionId: newSessionId,
      providerSessionId: null,
      provider,
      session: optimisticSession,
      project: {
        projectId: project.projectId,
        path: project.path || project.fullPath,
        fullPath: project.fullPath || project.path || '',
        displayName: project.displayName,
        isStarred: Boolean(project.isStarred),
      },
      timestamp: now,
    };

    setProjects((previousProjects) => {
      const existingProject = previousProjects.find((candidate) => candidate.projectId === project.projectId);
      if (!existingProject) {
        return [upsertSessionIntoProject(projectFromRegistration(project), upsert), ...previousProjects];
      }

      const updatedProject = upsertSessionIntoProject(existingProject, upsert);
      if (updatedProject === existingProject) {
        return previousProjects;
      }

      return previousProjects.map((candidate) =>
        candidate.projectId === existingProject.projectId ? updatedProject : candidate,
      );
    });

    selectSession(optimisticSession);
  }, [selectSession, setProjects]);

  const openSettings = useCallback((tab = 'tools') => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  }, []);

  useEffect(() => {
    if (mountFetchStartedRef.current) {
      return;
    }

    mountFetchStartedRef.current = true;
    void fetchProjects();
  }, [fetchProjects]);

  // Auto-select the project when there is only one, so the user lands on the new session page
  useEffect(() => {
    if (!isLoadingProjects && projects.length === 1 && !selectedProject && !sessionId) {
      selectProject(projects[0]);
    }
  }, [isLoadingProjects, projects, selectProject, selectedProject, sessionId]);

  // Realtime sidebar updates. The backend pushes per-session deltas
  // (`session_upserted`) instead of full project snapshots, so each event is
  // a keyed upsert that can never clobber unrelated client state — no
  // "suppress updates while a run is active" protection is needed anymore.
  useEffect(() => {
    const handleEvent = (event: ServerEvent) => {
      // The project list is maintained purely by incremental `session_upserted`
      // deltas, so anything that happened while the socket was down is missing
      // from it until something else forces a refresh. Chat re-syncs itself on
      // this event; the sidebar has to as well.
      if (event.kind === 'websocket_reconnected') {
        void refreshProjectsSilently();
        return;
      }

      // Sessions archived (auto-archive run, single-session archive) or
      // deleted elsewhere leave the active list immediately, mirroring what
      // the initiating client already did locally.
      if (event.kind === 'session_removed') {
        const removal = event as SessionRemovedEvent;
        const removedIds = Array.isArray(removal.sessionIds)
          ? removal.sessionIds.filter((id) => typeof id === 'string' && id)
          : [];
        if (removedIds.length === 0) {
          return;
        }

        const removedIdSet = new Set(removedIds);
        for (const removedId of removedIds) {
          clearSessionAttention(removedId);
        }

        const currentSelectedSession = catalogRef.current.selectedSession;
        if (currentSelectedSession && removedIdSet.has(currentSelectedSession.id)) {
          selectSession(null);
          navigate('/');
        }

        setProjects((previousProjects) => {
          let changed = false;
          const nextProjects = previousProjects.map((project) => {
            let nextProject = project;
            for (const removedId of removedIds) {
              nextProject = removeSessionFromProject(nextProject, removedId);
            }
            if (nextProject !== project) {
              changed = true;
            }
            return nextProject;
          });

          return changed ? nextProjects : previousProjects;
        });
        return;
      }

      if (event.kind === 'loading_progress') {
        if (loadingProgressTimeoutRef.current) {
          clearTimeout(loadingProgressTimeoutRef.current);
          loadingProgressTimeoutRef.current = null;
        }

        setLoadingProgress(event as unknown as LoadingProgress);

        if (event.phase === 'complete') {
          loadingProgressTimeoutRef.current = setTimeout(() => {
            setLoadingProgress(null);
            loadingProgressTimeoutRef.current = null;
          }, 500);
        }

        return;
      }

      // A job-list signal for useScheduledJobs; it belongs to no session.
      if (event.kind === 'scheduled_jobs_changed') {
        return;
      }

      // Orchestration task updates are fetched by useExecutionTasks directly.
      if (event.kind === 'execution_tasks_changed') {
        window.dispatchEvent(new CustomEvent('executionTasksChanged', { detail: event }));
        return;
      }

      // Bot workbench/memory updates (background consolidation or direct Markdown edits).
      if (event.kind === 'bots_changed') {
        window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT, {
          detail: { botId: event.botId, reason: event.reason },
        }));
        return;
      }

      const eventSessionId = typeof event.sessionId === 'string' && event.sessionId
        ? event.sessionId
        : null;
      const viewedSessionId = catalogRef.current.selectedSession?.id ?? sessionId ?? null;

      if (
        eventSessionId
        && eventSessionId !== viewedSessionId
        && event.kind !== 'chat_subscribed'
        && event.kind !== 'session_upserted'
        && event.kind !== 'status'
        && event.kind !== 'stream_end'
        && event.kind !== 'permission_resolved'
        && event.kind !== 'permission_cancelled'
        && event.kind !== 'approval_note_status'
        // A change to the session's scheduled messages is not new activity in it.
        && event.kind !== 'scheduled_messages_changed'
      ) {
        markSessionAttention(eventSessionId);
      }

      if (event.kind !== 'session_upserted') {
        return;
      }

      const upsert = event as SessionUpsertedEvent;
      if (!upsert.sessionId || !upsert.session) {
        return;
      }

      // The page is authoritative. Reconcile only detached / explicit
      // selection hints and title-only metadata intentionally not allowed to
      // affect sidebar order.
      const summary = upsert.session.summary?.trim() ? upsert.session.summary : '';
      reconcileSessionIntent(getSessionAliasIds(upsert), { ...upsert.session, __provider: upsert.provider, __projectId: upsert.project?.projectId }, upsert.metadataOnly ? undefined : upsert.sessionId, upsert.metadataOnly === true);

      if (upsert.metadataOnly) {
        // A name-only update: the sidebar row takes the title and nothing
        // else moves — no transcript re-read, no attention mark, no
        // re-ordering, no navigation.
        if (summary) {
          const aliasIds = getSessionAliasIds(upsert);
          setProjects((previousProjects) => {
            let changed = false;
            const nextProjects = previousProjects.map((project) => {
              const updatedProject = renameSessionInProject(project, aliasIds, summary);
              if (updatedProject !== project) {
                changed = true;
              }
              return updatedProject;
            });
            return changed ? nextProjects : previousProjects;
          });
        }
        return;
      }

      // The transcript of the currently viewed session changed on disk while
      // no run is active here (e.g. edited from another client or the CLI):
      // signal the chat view to reload its messages.
      const currentSelectedSession = catalogRef.current.selectedSession;
      if (
        currentSelectedSession
        && upsert.sessionId === currentSelectedSession.id
        && !isSessionProcessing(upsert.sessionId)
      ) {
        setExternalMessageUpdate((prev) => prev + 1);
      } else {
        markSessionAttention(upsert.sessionId);
      }

      setProjects((previousProjects) => {
        const targetProjectId = upsert.project?.projectId;
        if (!targetProjectId) {
          // No owning project on the delta: update the row in place wherever it
          // currently lives, without any cross-project bookkeeping.
          const existingProject = previousProjects.find((project) =>
            getProjectSessions(project).some((session) => session.id === upsert.sessionId),
          );
          if (!existingProject) {
            return previousProjects;
          }

          const updatedProject = upsertSessionIntoProject(existingProject, upsert);
          if (updatedProject === existingProject) {
            return previousProjects;
          }

          return previousProjects.map((project) =>
            project.projectId === existingProject.projectId ? updatedProject : project,
          );
        }

        // A session can move between projects server-side (worktree
        // reunification re-keys it under the main checkout's project), so the
        // upsert writes the row into the target project and strips stale
        // copies from every other project holding one of its ids.
        const aliasIds = getSessionAliasIds(upsert);
        let changed = false;
        let targetProjectSeen = false;
        const nextProjects = previousProjects.map((project) => {
          if (project.projectId === targetProjectId) {
            targetProjectSeen = true;
            const updatedProject = upsertSessionIntoProject(mergeProjectSelectionMetadata(project, upsert.project ?? project), upsert);
            if (updatedProject !== project) {
              changed = true;
            }
            return updatedProject;
          }

          const strippedProject = removeSessionIdsFromProject(project, aliasIds);
          if (strippedProject !== project) {
            changed = true;
          }
          return strippedProject;
        });

        if (!targetProjectSeen) {
          // First session of a project this client has never seen: create the
          // project entry from the event payload.
          if (!upsert.project) {
            return previousProjects;
          }

          const newProject: Project = {
            projectId: upsert.project.projectId,
            path: upsert.project.path,
            fullPath: upsert.project.fullPath,
            displayName: upsert.project.displayName,
            isStarred: upsert.project.isStarred,
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          } as Project;

          return [...nextProjects, upsertSessionIntoProject(newProject, upsert)];
        }

        return changed ? nextProjects : previousProjects;
      });

      const aliasedSelectedSessionId =
        typeof upsert.providerSessionId === 'string' && upsert.providerSessionId !== upsert.sessionId
          ? upsert.providerSessionId
          : null;
      if (!aliasedSelectedSessionId) {
        return;
      }

      if (sessionId === aliasedSelectedSessionId) {
        navigate(`/session/${upsert.sessionId}`);
      }
    };

    return subscribe(handleEvent);
  }, [clearSessionAttention, isSessionProcessing, markSessionAttention, navigate, reconcileSessionIntent, refreshProjectsSilently, selectSession, sessionId, setProjects, subscribe]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const handleBotsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; reason?: string }>).detail;
      if (detail?.reason !== 'deleted' || !detail.botId) {
        return;
      }
      const deletedBotId = detail.botId;
      // Immediately unbind historical sessions from the deleted Bot so chats stay open
      // as regular project sessions and stale Bot headers/panels unmount right away.
      setProjects((previousProjects) => {
        let changed = false;
        const nextProjects = previousProjects.map((project) => {
          const sessions = project.sessions ?? [];
          if (!sessions.some((item) => item.botId === deletedBotId)) {
            return project;
          }
          changed = true;
          return {
            ...project,
            sessions: sessions.map((item) => (
              item.botId === deletedBotId ? { ...item, botId: null } : item
            )),
          };
        });
        return changed ? nextProjects : previousProjects;
      });
      const selected = catalogRef.current.selectedSession;
      if (selected?.botId === deletedBotId) reconcileSessionIntent(new Set([selected.id]), { botId: null });
    };
    window.addEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    return () => {
      window.removeEventListener(BOTS_CHANGED_EVENT, handleBotsChanged);
    };
  }, [reconcileSessionIntent, setProjects]);

  useEffect(() => {
    return () => {
      if (loadingProgressTimeoutRef.current) {
        clearTimeout(loadingProgressTimeoutRef.current);
        loadingProgressTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    clearSessionAttention(selectedSession?.id ?? sessionId ?? null);
  }, [clearSessionAttention, selectedSession?.id, sessionId]);

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    const match = findSession(projects, sessionId);
    if (match) {
      if (selectedProject?.projectId !== match.project.projectId) selectProject(match.project);
      const normalized = {
        ...match.session, __provider: getSessionProvider(match.session),
        __projectId: match.session.__projectId ?? match.project.projectId,
      };
      if (selectedSession?.id !== sessionId) selectSession(normalized);
      else if (catalogRef.current.sessionIntent?.detached || (catalogRef.current.sessionIntent?.hint && !catalogRef.current.sessionIntent?.titleFrameMetadata)) {
        reconcileSessionIntent(new Set([sessionId]), normalized);
      }
      return;
    }

    if (selectedSession?.id === sessionId) {
      return;
    }

    // Session id is in the URL but not present on any loaded project payload.
    // The payloads are paginated (only each project's first session page is
    // loaded), so this is normal for deep links to older sessions. Never guess
    // the owning project from local state — that used to bind the session to
    // whatever project happened to be selected. Ask the backend instead; one
    // lookup per URL id.
    if (sessionLookupRef.current === sessionId) {
      return;
    }
    sessionLookupRef.current = sessionId;

    void (async () => {
      let details: SessionDetailsApiPayload['data'] | null = null;
      try {
        const response = await api.sessionDetails(sessionId);
        if (response.ok) {
          const payload = (await response.json()) as SessionDetailsApiPayload;
          details = payload.data ?? null;
        }
      } catch (error) {
        console.error(`Error resolving session ${sessionId}:`, error);
      }

      // The user navigated elsewhere while the lookup was in flight.
      if (sessionIdRef.current !== sessionId) {
        return;
      }

      if (!details) {
        // Unknown session id (or lookup failed). Fall back to the legacy
        // behavior: host a placeholder under the currently selected project so
        // chat state stays alive (without a `selectedSession`, chat clears
        // `currentSessionId` and stops reading the session store).
        const fallbackProject = catalogRef.current.selectedProject;
        if (!fallbackProject || catalogRef.current.selectedSession?.id === sessionId) {
          return;
        }

        selectSession({
          id: sessionId,
          __provider: readSelectedProvider(),
          __projectId: fallbackProject.projectId,
          summary: '',
        });
        return;
      }

      // The URL carried a provider-native alias id: swap it for the canonical
      // app-facing id and let this effect re-run against the new URL.
      if (typeof details.sessionId === 'string' && details.sessionId && details.sessionId !== sessionId) {
        navigate(`/session/${details.sessionId}`, { replace: true });
        return;
      }

      const resolvedProjectId = details.project?.projectId;
      if (resolvedProjectId) {
        selectProject(catalogRef.current.projects.find((project) => project.projectId === resolvedProjectId) ?? {
          projectId: resolvedProjectId,
          path: details.project?.path ?? details.project?.fullPath ?? '',
          fullPath: details.project?.fullPath ?? details.project?.path ?? '',
          displayName: details.project?.displayName ?? '',
          isStarred: Boolean(details.project?.isStarred),
        });
      }

      const resolvedSession: ProjectSession = {
        id: sessionId,
        summary: details.summary ?? '',
        createdAt: details.createdAt ?? undefined,
        lastActivity: details.lastActivity ?? undefined,
        __provider:
          typeof details.provider === 'string' && details.provider.trim()
            ? (details.provider as LLMProvider)
            : readSelectedProvider(),
        __projectId: resolvedProjectId,
        botId: details.botId ?? null,
      };

      selectSession(resolvedSession);
    })();
  }, [navigate, sessionId, projects, reconcileSessionIntent, selectProject, selectSession, selectedProject, selectedSession?.id, selectedSession?.__provider]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      selectProject(project);
      selectSession(null);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate, selectProject, selectSession],
  );

  const handleSessionSelect = useCallback(
    (session: ProjectSession) => {
      clearSessionAttention(session.id);
      selectSession(session);

      if (activeTab === 'browser' || activeTab === 'scheduled' || activeTab === 'executions') {
        setActiveTab('chat');
      }

      if (isMobile) {
        // Sessions are tagged with the owning project's DB `projectId` when
        // picked from the sidebar (see useSidebarController); compare against
        // the current selection's `projectId` so we know whether to collapse
        // the sidebar after navigation.
        const sessionProjectId = session.__projectId;
        const currentProjectId = selectedProject?.projectId;

        if (sessionProjectId !== currentProjectId) {
          setSidebarOpen(false);
        }
      }

      navigate(`/session/${session.id}`);
    },
    [activeTab, clearSessionAttention, isMobile, navigate, selectSession, selectedProject?.projectId],
  );

  const handleNewSession = useCallback(
    (project: Project) => {
      selectProject(project);
      selectSession(null);
      setActiveTab('chat');
      setNewSessionTrigger((previous) => previous + 1);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate, selectProject, selectSession],
  );

  const handleSessionDelete = useCallback(
    (sessionIdToDelete: string) => {
      clearSessionAttention(sessionIdToDelete);

      if (catalogRef.current.selectedSession?.id === sessionIdToDelete) {
        selectSession(null);
        navigate('/');
      }

      setProjects((prevProjects) =>
        prevProjects.map((project) => removeSessionFromProject(project, sessionIdToDelete)),
      );
    },
    [clearSessionAttention, navigate, selectSession, setProjects],
  );

  const handleSidebarRefresh = useCallback(async () => {
    await refreshProjectsSilently();
  }, [refreshProjectsSilently]);

  /**
   * Persists a title on the authoritative page row; the workspace derives
   * the same title, and off-page descriptors/hints are reconciled only if
   * needed. The backend also broadcasts a name-only frame so other clients stay in
   * sync; patching locally avoids waiting on the socket round-trip and keeps
   * every session page the sidebar has loaded past the first. The sidebar's
   * Conversations list folds the new title in from `projects` itself.
   *
   * Resolves `false` when the backend refused the rename; transport errors
   * propagate so the caller can tell the two apart, as the sidebar does.
   */
  const renameSession = useCallback(async (sessionIdToRename: string, summary: string): Promise<boolean> => {
    const trimmed = summary.trim();
    if (!trimmed) {
      return false;
    }

    const response = await api.renameSession(sessionIdToRename, trimmed);
    if (!response.ok) {
      console.error('[Workspace] Failed to rename session:', response.status);
      return false;
    }

    const ids = new Set([sessionIdToRename]);
    setProjects((previousProjects) => {
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        const renamedProject = renameSessionInProject(project, ids, trimmed, true);
        if (renamedProject !== project) {
          changed = true;
        }
        return renamedProject;
      });
      return changed ? nextProjects : previousProjects;
    });

    reconcileSessionIntent(ids, { summary: trimmed });

    return true;
  }, [reconcileSessionIntent, setProjects]);

  const loadMoreProjectSessions = useCallback(async (projectId: string) => {
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) {
      return;
    }

    const loadedCount = countLoadedProjectSessions(project);
    const totalCount = Number(project.sessionMeta?.total ?? 0);
    if (totalCount > 0 && loadedCount >= totalCount) {
      return;
    }

    const response = await api.projectSessions(projectId, {
      limit: 20,
      offset: loadedCount,
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string | { message?: string } };
      const errorPayload = payload.error;
      const message =
        typeof errorPayload === 'string'
          ? errorPayload
          : errorPayload && typeof errorPayload === 'object' && errorPayload.message
            ? errorPayload.message
            : `Failed to load more sessions for project ${projectId}`;
      throw new Error(message);
    }

    const sessionsPage = (await response.json()) as ProjectSessionPage;

    setProjects((previousProjects) =>
      previousProjects.map((candidate) => {
        if (candidate.projectId !== projectId) {
          return candidate;
        }

        return mergeProjectSessionPage(candidate, sessionsPage);
      }),
    );
  }, [projects, setProjects]);

  // `projectId` is the DB identifier passed from the sidebar's delete flow
  // after the migration away from folder-derived project names.
  // Both delete handlers compare against the selection *now* (refs), not the one they were created with: callers such
  // as plugin UIs may hold a callback across an await and even outlive their own mount.
  const handleProjectDelete = useCallback(
    (projectId: string) => {
      if (catalogRef.current.selectedProject?.projectId === projectId) {
        selectProject(null);
        selectSession(null);
        navigate('/');
      }

      setProjects((prevProjects) => prevProjects.filter((project) => project.projectId !== projectId));
    },
    [navigate, selectProject, selectSession, setProjects],
  );

  const sidebarSharedProps = useMemo(
    () => ({
      projects,
      selectedProject,
      selectedSession,
      attentionSessionIds,
      onProjectSelect: handleProjectSelect,
      onSessionSelect: handleSessionSelect,
      onNewSession: handleNewSession,
      onSessionDelete: handleSessionDelete,
      onRenameSession: renameSession,
      onLoadMoreSessions: loadMoreProjectSessions,
      onProjectDelete: handleProjectDelete,
      isLoading: isLoadingProjects,
      loadingProgress,
      onRefresh: handleSidebarRefresh,
      onShowSettings: () => setShowSettings(true),
      showSettings,
      settingsInitialTab,
      onCloseSettings: () => setShowSettings(false),
      isMobile,
    }),
    [
      attentionSessionIds,
      handleNewSession,
      handleProjectDelete,
      handleProjectSelect,
      handleSessionDelete,
      loadMoreProjectSessions,
      handleSessionSelect,
      handleSidebarRefresh,
      isLoadingProjects,
      isMobile,
      loadingProgress,
      projects,
      renameSession,
      settingsInitialTab,
      selectedProject,
      selectedSession,
      showSettings,
    ],
  );

  return {
    projects,
    selectedProject,
    selectedSession,
    activeTab,
    sidebarOpen,
    isLoadingProjects,
    loadingProgress,
    showSettings,
    settingsInitialTab,
    externalMessageUpdate,
    newSessionTrigger,
    setActiveTab,
    setSidebarOpen,
    setShowSettings,
    openSettings,
    fetchProjects,
    refreshProjectsSilently,
    registerOptimisticSession,
    sidebarSharedProps,
    handleProjectSelect,
    handleSessionSelect,
    handleNewSession,
    handleSessionDelete,
    loadMoreProjectSessions,
    handleProjectDelete,
    handleSidebarRefresh,
    renameSession,
  };
}
