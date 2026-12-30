import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/modules/chat', () => ({ ChatInterface: () => <div data-testid="chat" /> }));
vi.mock('@/modules/file-tree', () => ({ FileTree: () => null }));
vi.mock('@/modules/standalone-shell', () => ({ StandaloneShell: () => null }));
vi.mock('@/modules/git-panel', () => ({ GitPanel: () => null }));
vi.mock('@/modules/plugins', () => ({ PluginTabContent: () => null }));
vi.mock('@/modules/browser-use', () => ({ BrowserUsePanel: () => null, useBrowserUseEnabled: () => false }));
vi.mock('@/modules/executions', () => ({ ExecutionsPanel: () => null, useExecutionEnabled: () => false }));
vi.mock('@/modules/scheduled-jobs', () => ({ ScheduledJobsPanel: () => null, useScheduledJobsEnabled: () => false }));
vi.mock('@/shared/context/WorkspaceTaskSourcesContext', () => ({
  useWorkspaceTaskSources: () => ({ executionEnabled: false, scheduledEnabled: false, pendingMessages: { messages: [], loading: false, refresh: vi.fn(), cancel: vi.fn() } }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => undefined }));
vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({
    showRawParameters: false,
    showThinking: false,
    sendByCtrlEnter: false,
    showTerminalTab: false,
  }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Set<string>(),
  useSessionProtectionActions: () => ({ markSessionProcessing: vi.fn(), markSessionIdle: vi.fn() }),
}));
vi.mock('@/modules/project-workspace/hooks/useFileOpenResolver', () => ({
  useFileOpenResolver: () => ({
    selectedFile: null,
    setSelectedFile: vi.fn(),
    handleFileOpen: vi.fn(),
    resolvedFileOpen: vi.fn(),
  }),
}));
vi.mock('@/modules/project-workspace/hooks/useLargeFileOpenGuard', () => ({
  useLargeFileOpenGuard: () => ({
    openWithGuard: vi.fn(async () => true),
    largeFileModal: null,
  }),
}));
vi.mock('@/modules/code-editor', () => ({
  EditorSidebar: () => null,
  useEditorSidebar: () => ({
    editorExpanded: false,
    editorWidth: 400,
    setEditorExpanded: vi.fn(),
    isResizing: false,
    handleResizeStart: vi.fn(),
  }),
}));
vi.mock('@/modules/project-workspace/WorkspaceHeader', () => ({
  default: () => <header data-testid="workspace-header" />,
}));
vi.mock('@/modules/project-workspace/WorkspaceStateView', () => ({
  default: () => null,
}));
vi.mock('@/modules/project-workspace/WorkspaceErrorBoundary', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));

import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import type { Project } from '@/shared/types';

const PROJECT = {
  projectId: 'proj-1',
  name: 'cloudcli',
  displayName: 'cloudcli',
  fullPath: '/repo/cloudcli',
  path: '/repo/cloudcli',
  sessions: [],
} as unknown as Project;

function renderWorkspace(isMobile: boolean, updateReloadAvailable: boolean) {
  return render(
    <WorkspaceMain
      selectedProject={PROJECT}
      selectedSession={null}
      activeTab="chat"
      setActiveTab={vi.fn()}
      ws={null}
      sendMessage={() => undefined}
      isMobile={isMobile}
      onMenuClick={() => undefined}
      isLoading={false}
      onNavigateToSession={() => undefined}
      onNewSession={() => undefined}
      onSessionEstablished={() => undefined}
      onShowSettings={() => undefined}
      externalMessageUpdate={0}
      newSessionTrigger={0}
      onProjectSelect={() => undefined}
      onProjectsRefresh={() => undefined}
      onRenameSession={async () => true}
      updateReloadAvailable={updateReloadAvailable}
    />,
  );
}

describe('WorkspaceMain mobile reload banner', () => {
  it('shows the reload strip on mobile, reloads on click, and can be dismissed', () => {
    const replaceSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, href: 'http://localhost:3030/session/s1', replace: replaceSpy },
    });
    try {
      renderWorkspace(true, true);
      expect(screen.getByText('versionUpdate.reloadBanner')).toBeTruthy();

      fireEvent.click(screen.getByText('versionUpdate.buttons.reloadNow'));
      expect(replaceSpy).toHaveBeenCalledOnce();
      expect(replaceSpy.mock.calls[0][0]).toContain('_hardReload=');

      fireEvent.click(screen.getByLabelText('versionUpdate.buttons.close'));
      expect(screen.queryByText('versionUpdate.reloadBanner')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('stays hidden on desktop where the sidebar footer carries the entry', () => {
    renderWorkspace(false, true);
    expect(screen.queryByText('versionUpdate.reloadBanner')).toBeNull();
  });
});
