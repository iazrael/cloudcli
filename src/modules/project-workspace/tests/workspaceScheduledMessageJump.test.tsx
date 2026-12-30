import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';
import { WorkspaceTaskSourcesProvider } from '@/shared/context/WorkspaceTaskSourcesContext';
import { api } from '@/shared/api';
import type { Project, ScheduledMessage } from '@/shared/types';

/**
 * Regression guard: the workspace Scheduled tab's delayed-message cards must
 * jump to their conversation. The tasks hub wires onNavigateToMessageSession,
 * but this call site originally forgot it, leaving the cards dead there.
 */

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));

// WorkspaceHeader observes the tab bar with ResizeObserver; jsdom has none.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({
    showRawParameters: false,
    showThinking: true,
    sendByCtrlEnter: false,
    showTerminalTab: true,
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: vi.fn(),
    markSessionIdle: vi.fn(),
  }),
}));

vi.mock('@/modules/chat', () => ({ ChatInterface: () => null }));
vi.mock('@/modules/file-tree', () => ({ FileTree: () => null }));
vi.mock('@/modules/standalone-shell', () => ({ StandaloneShell: () => null }));
vi.mock('@/modules/git-panel', () => ({ GitPanel: () => null }));
vi.mock('@/modules/plugins', () => ({
  PluginTabContent: () => null,
  usePlugins: () => ({ plugins: [] }),
}));
vi.mock('@/modules/browser-use', () => ({
  BrowserUsePanel: () => null,
  useBrowserUseEnabled: () => false,
}));
vi.mock('@/modules/executions', () => ({
  ExecutionsPanel: () => null,
  useExecutionEnabled: () => false,
}));
vi.mock('@/modules/code-editor', () => ({
  EditorSidebar: () => null,
  useEditorSidebar: () => ({
    editingFile: null,
    editorWidth: 600,
    editorExpanded: false,
    hasManualWidth: false,
    resizeHandleRef: { current: null },
    handleFileOpen: vi.fn(),
    handleCloseEditor: vi.fn(),
    handleToggleEditorExpand: vi.fn(),
    handleResizeStart: vi.fn(),
    handleUnsavedChangesChange: vi.fn(),
    dialog: null,
  }),
}));
vi.mock('@/modules/command-palette', () => ({
  usePaletteOpsRegister: () => undefined,
}));
vi.mock('@/modules/project-workspace/hooks/useFileOpenResolver', () => ({
  useFileOpenResolver: () => vi.fn(),
}));
vi.mock('@/modules/project-workspace/hooks/useLargeFileOpenGuard', () => ({
  useLargeFileOpenGuard: () => ({ openWithGuard: vi.fn(), guardDialog: null }),
}));

function okResponse(data: unknown): Response {
  return { ok: true, json: async () => ({ success: true, data }) } as unknown as Response;
}

const PROJECT: Project = {
  projectId: 'proj-1',
  name: 'a',
  displayName: 'Workspace A',
  fullPath: '/workspace/a',
  path: '/workspace/a',
  sessions: [],
};

const PENDING_MESSAGE: ScheduledMessage = {
  id: 'msg-1',
  sessionId: 'sess-9',
  content: 'remind me later',
  options: {},
  scheduledFor: '2026-12-28T09:00:00.000Z',
  status: 'pending',
  failureReason: null,
  projectPath: '/workspace/a',
  provider: 'claude',
  sessionTitle: 'Thread 9',
  createdAt: '2026-12-27T00:00:00.000Z',
};

test('the workspace Scheduled tab delayed-message card jumps to its conversation', async () => {
  vi.spyOn(api.executions, 'settings').mockImplementation(async () => okResponse({}));
  vi.spyOn(api.scheduledJobs, 'settings').mockImplementation(
    async () => okResponse({ settings: { enabled: true } }),
  );
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([]));
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse([PENDING_MESSAGE]));
  const onNavigateToSession = vi.fn();

  render(
    <WorkspaceMain
      selectedProject={PROJECT}
      selectedSession={null}
      activeTab="scheduled"
      setActiveTab={vi.fn()}
      ws={null}
      sendMessage={() => undefined}
      isMobile={false}
      onMenuClick={() => undefined}
      isLoading={false}
      onNavigateToSession={onNavigateToSession}
      onNewSession={() => undefined}
      onSessionEstablished={() => undefined}
      onShowSettings={() => undefined}
      externalMessageUpdate={0}
      newSessionTrigger={0}
      onProjectSelect={() => undefined}
      onProjectsRefresh={() => undefined}
      onRenameSession={async () => true}
    />, { wrapper: WorkspaceTaskSourcesProvider },
  );

  const cardButton = await screen.findByRole('button', {
    name: /messages\.openSession|打开会话|Open conversation/i,
  });
  fireEvent.click(cardButton);

  await waitFor(() => assert.equal(onNavigateToSession.mock.calls.length, 1));
  assert.equal(onNavigateToSession.mock.calls[0][0], 'sess-9');
});
