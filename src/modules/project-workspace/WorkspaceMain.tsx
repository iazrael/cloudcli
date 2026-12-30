import { RefreshCw, X } from 'lucide-react';
import React, { useCallback, useEffect, type Dispatch, type SetStateAction, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatInterface } from '@/modules/chat';
import { FileTree } from '@/modules/file-tree';
import { StandaloneShell } from '@/modules/standalone-shell';
import { GitPanel } from '@/modules/git-panel';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel, useBrowserUseEnabled } from '@/modules/browser-use';
import { ExecutionsPanel } from '@/modules/executions';
import { ScheduledJobsPanel } from '@/modules/scheduled-jobs';
import { useWorkspaceTaskSources } from '@/shared/context/WorkspaceTaskSourcesContext';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import type { AppTab, DirectoryRevealRequest, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SettingsMainTab } from '@/shared/types';
import { hardReloadPage } from '@/shared/utils';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { useOptionalProjectActions } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { useLargeFileOpenGuard } from '@/modules/project-workspace/hooks/useLargeFileOpenGuard';
import { EditorSidebar, useEditorSidebar } from '@/modules/code-editor';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';

// Only the mounted scheduled panel subscribes to paginated project rows.
// Chat/header keep a metadata-only selection and do not wake on session churn.
function WorkspaceScheduledPanel({ project, onNavigateToSession }: {
  project: Project;
  onNavigateToSession: WorkspaceMainProps['onNavigateToSession'];
}) {
  const actions = useOptionalProjectActions();
  const page = actions?.projects.find((row) => row.projectId === project.projectId) ?? project;
  return (
    <ScheduledJobsPanel
      projectId={project.projectId}
      projectPath={project.fullPath}
      sessions={page.sessions}
      hasMoreSessions={page.sessionMeta?.hasMore}
      onNavigateToSession={onNavigateToSession}
      onNavigateToMessageSession={(message) => onNavigateToSession(message.sessionId)}
    />
  );
}

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  /** Opens a blank new session in a project — used by the chat to take a quote into one. */
  onNewSession: (project: Project) => void;
  /** The session id the route names, so the composer never mistakes "not resolved yet" for "brand-new chat". */
  routeSessionId?: string | null;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
  /** True once the running server serves a newer build commit than this loaded page. */
  updateReloadAvailable?: boolean;
};

/** Rendered by ProjectMainRegion to show the selected project's active tab: chat, files, shell, git, browser or a plugin. */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onNewSession,
  routeSessionId = null,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
  updateReloadAvailable = false,
}: WorkspaceMainProps) {
  const { t } = useTranslation('common');
  // Lets mobile users dismiss the top reload strip without hiding the sidebar footer entry.
  const [reloadBannerDismissed, setReloadBannerDismissed] = useState(false);
  const preferences = useUiPreferences();
  const { showRawParameters, showThinking, sendByCtrlEnter } = preferences;
  // Wiring the session-activity map in here is what makes the composer's
  // activity indicator and the send→stop button reflect an in-flight run:
  // ChatInterface treats both as optional, and without them the chat pane has
  // no local source of "this session is processing".
  const processingSessions = useProcessingSessions();
  const { markSessionProcessing, markSessionIdle } = useSessionProtectionActions();

  const browserUseEnabled = useBrowserUseEnabled();
  const { executionEnabled, scheduledEnabled: scheduledJobsEnabled, pendingMessages: scheduledMessagesFeed } = useWorkspaceTaskSources();
  const openScheduledTasks = useCallback(() => setActiveTab('scheduled'), [setActiveTab]);
  // Waiting delayed messages bound to this workspace's conversations; they are
  // not gated by the scheduled-jobs switch, so the pill badge counts them even
  // while that feature is off.
  const pendingScheduledMessagesCount = selectedProject
    ? scheduledMessagesFeed.messages.filter((message) => message.projectPath === selectedProject.fullPath).length
    : 0;
  const { showTerminalTab } = useUiPreferences();

  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);
  // Tracks which project's built-in Shell tab has been visited so switching
  // back to Chat keeps its live xterm buffer and socket mounted without
  // pre-spawning background PTYs for projects whose Shell tab was never opened.
  const [openedShellProjectKey, setOpenedShellProjectKey] = useState<string | null>(null);

  const shouldShowBrowserTab = browserUseEnabled;
  const shouldShowShellTab = showTerminalTab;
  const currentProjectShellKey = selectedProject
    ? (selectedProject.fullPath || selectedProject.path || selectedProject.projectId)
    : null;

  if (
    activeTab === 'shell' &&
    shouldShowShellTab &&
    currentProjectShellKey &&
    openedShellProjectKey !== currentProjectShellKey
  ) {
    setOpenedShellProjectKey(currentProjectShellKey);
  }

  // The editor hook owns its own discard-unsaved-changes dialog; render it
  // next to the large-file guard dialog below.
  const {
    editingFile,
    editorWidth,
    editorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    handleToggleEditorExpand,
    handleResizeStart,
    handleUnsavedChangesChange,
    dialog: sidebarDialog,
  } = useEditorSidebar({
    selectedProject,
    isMobile,
  });

  // Chat, git and command-palette opens only carry a path, so they pass the
  // size probe and its confirmation first; the file tree knows the size from
  // its nodes and keeps handling its own ask.
  const { openWithGuard, guardDialog } = useLargeFileOpenGuard(selectedProject, handleFileOpen);

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(selectedProject, openWithGuard);

  useEffect(() => {
    if (!shouldShowBrowserTab && activeTab === 'browser') {
      setActiveTab('chat');
    }
  }, [shouldShowBrowserTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!shouldShowShellTab && activeTab === 'shell') {
      setActiveTab('chat');
    }
  }, [shouldShowShellTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!executionEnabled && activeTab === 'executions') setActiveTab('chat');
  }, [executionEnabled, activeTab, setActiveTab]);

  useEffect(() => {
    if (!scheduledJobsEnabled && activeTab === 'scheduled') {
      setActiveTab('chat');
    }
  }, [scheduledJobsEnabled, activeTab, setActiveTab]);

  // Stable so React.memo(ChatInterface) can bail out: an inline arrow here made
  // every WorkspaceMain render re-render the whole chat tree, including during
  // an editor-divider drag.
  const openFile = useCallback(async (filePath: string) => {
    if (await openWithGuard(filePath)) {
      setActiveTab('files');
    }
  }, [openWithGuard, setActiveTab]);

  // Opens the editor side panel in place, keeping the current tab (e.g. chat).
  const openFileInEditor = useCallback((filePath: string, line?: number | null) => {
    resolvedFileOpen(filePath, undefined, line);
  }, [resolvedFileOpen]);

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    setActiveTab('files');
    setRevealDirectory({ path: directoryPath });
  }, [setActiveTab]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  return (
    <div className="flex h-full flex-col">
      <WorkspaceHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        selectedProject={selectedProject}
        selectedSession={selectedSession}
        shouldShowBrowserTab={shouldShowBrowserTab}
        shouldShowExecutionTab={executionEnabled}
        shouldShowScheduledTab={scheduledJobsEnabled}
        scheduledMessagesCount={pendingScheduledMessagesCount}
        shouldShowShellTab={shouldShowShellTab}
        isMobile={isMobile}
        onMenuClick={onMenuClick}
        onRenameSession={onRenameSession}
      />

      {isMobile && updateReloadAvailable && !reloadBannerDismissed && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-blue-200/70 bg-blue-50/90 px-3 py-1.5 text-xs text-blue-800 dark:border-blue-800/50 dark:bg-blue-950/60 dark:text-blue-200"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <RefreshCw className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
            <span className="truncate font-medium">{t('versionUpdate.reloadBanner')}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={hardReloadPage}
              className="rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white active:bg-blue-700"
            >
              {t('versionUpdate.buttons.reloadNow')}
            </button>
            <button
              type="button"
              onClick={() => setReloadBannerDismissed(true)}
              aria-label={t('versionUpdate.buttons.close')}
              className="rounded p-1 text-blue-600/80 hover:bg-blue-100 dark:text-blue-300/80 dark:hover:bg-blue-900/50"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-h-0 min-w-[200px] flex-col overflow-hidden ${editorExpanded ? 'hidden' : ''} flex-1`}>
          <div className={`h-full ${activeTab === 'chat' ? 'block' : 'hidden'}`}>
            <WorkspaceErrorBoundary showDetails>
              <ChatInterface
                isActive={activeTab === 'chat'}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
                ws={ws}
                sendMessage={sendMessage}
                onFileOpen={openWithGuard}
                onNavigateToSession={onNavigateToSession}
                onStartNewSession={onNewSession}
                routeSessionId={routeSessionId}
                onSessionEstablished={onSessionEstablished}
                onSessionProcessing={markSessionProcessing}
                onSessionIdle={markSessionIdle}
                processingSessions={processingSessions}
                onShowSettings={onShowSettings}
                showRawParameters={showRawParameters}
                showThinking={showThinking}
                sendByCtrlEnter={sendByCtrlEnter}
                externalMessageUpdate={externalMessageUpdate}
                newSessionTrigger={newSessionTrigger}
                scheduledJobsEnabled={scheduledJobsEnabled}
                onViewTasks={openScheduledTasks}
              />
            </WorkspaceErrorBoundary>
          </div>

          {activeTab === 'files' && (
            <div className="h-full overflow-hidden">
              <FileTree
                selectedProject={selectedProject}
                onFileOpen={handleFileOpen}
                revealDirectory={revealDirectory}
              />
            </div>
          )}

          {shouldShowShellTab &&
            Boolean(currentProjectShellKey) &&
            (activeTab === 'shell' || openedShellProjectKey === currentProjectShellKey) && (
              <div
                className={`h-full w-full overflow-hidden ${
                  activeTab === 'shell' ? 'block' : 'hidden'
                }`}
              >
                <StandaloneShell
                  key={currentProjectShellKey}
                  project={selectedProject}
                  mode="interactive"
                  showHeader={false}
                  isActive={activeTab === 'shell'}
                />
              </div>
            )}

          {activeTab === 'git' && (
            <div className="h-full overflow-hidden">
              <GitPanel
                selectedProject={selectedProject}
                isMobile={isMobile}
                onFileOpen={openWithGuard}
                onProjectSelect={onProjectSelect}
                onProjectsRefresh={onProjectsRefresh}
              />
            </div>
          )}

          {shouldShowBrowserTab && activeTab === 'browser' && (
            <div className="h-full overflow-hidden">
              <BrowserUsePanel isVisible={activeTab === 'browser'} onShowSettings={onShowSettings} />
            </div>
          )}

          {scheduledJobsEnabled && activeTab === 'scheduled' && (
            <div className="h-full overflow-hidden">
              <WorkspaceScheduledPanel project={selectedProject} onNavigateToSession={onNavigateToSession} />
            </div>
          )}

          {executionEnabled && activeTab === 'executions' && (
            <div className="h-full overflow-hidden">
              <ExecutionsPanel
                key={selectedProject.fullPath}
                projectPath={selectedProject.fullPath}
                onSelectSession={(targetSessionId) => onNavigateToSession(targetSessionId)}
              />
            </div>
          )}

          {activeTab.startsWith('plugin:') && (
            <div className="h-full overflow-hidden">
              <PluginTabContent
                pluginName={activeTab.replace('plugin:', '')}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
              />
            </div>
          )}
        </div>

        <EditorSidebar
          editingFile={editingFile}
          isMobile={isMobile}
          editorExpanded={editorExpanded}
          editorWidth={editorWidth}
          hasManualWidth={hasManualWidth}
          resizeHandleRef={resizeHandleRef}
          onResizeStart={handleResizeStart}
          onCloseEditor={handleCloseEditor}
          onToggleEditorExpand={handleToggleEditorExpand}
          onUnsavedChangesChange={handleUnsavedChangesChange}
          projectPath={selectedProject.path || selectedProject.fullPath}
          fillSpace={activeTab === 'files'}
        />
      </div>

      {guardDialog}
      {sidebarDialog}
    </div>
  );
}

export default React.memo(WorkspaceMain);
