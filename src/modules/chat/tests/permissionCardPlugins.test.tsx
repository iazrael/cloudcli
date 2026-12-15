import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { PendingPermissionRequest, Plugin } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import { approvalNoteStatusStore } from '@/modules/chat/utils/approvalNoteStatusStore';

const mockState = vi.hoisted(() => ({
  plugins: [] as Plugin[],
  respondPermission: vi.fn(),
  loadModule: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false }),
}));

vi.mock('@/modules/project-workspace', () => ({ useOptionalProjectActions: () => null }));
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      respondPermission: (...args: unknown[]) => mockState.respondPermission(...args),
    },
    plugins: {
      rpc: vi.fn(),
      asset: vi.fn(),
    },
  },
  readApiJson: async (res: Response) => res.json(),
}));

vi.mock('@/modules/plugins/context/PluginsContext', () => ({
  useOptionalPlugins: () => mockState.plugins,
}));

vi.mock('@/modules/plugins/permission-cards/loadPermissionCardModule', () => ({
  loadPermissionCardModule: (...args: unknown[]) => mockState.loadModule(...args),
  invalidatePermissionCardModules: vi.fn(),
}));

const approvalNotesPlugin: Plugin = {
  name: 'antigravity-approval-notes',
  displayName: 'Antigravity Approval Notes',
  version: '1.0.0',
  description: 'Notes on approval cards',
  author: 'test',
  icon: 'icon.svg',
  type: 'module',
  slot: 'permission-card',
  permissionCardProviders: ['antigravity'],
  entry: 'dist/index.js',
  server: null,
  permissions: [],
  enabled: true,
  serverRunning: false,
  dirName: 'cloudcli-plugin-antigravity-approval-notes',
  repoUrl: null,
};

const makeRequest = (overrides: Partial<PendingPermissionRequest> = {}): PendingPermissionRequest => ({
  requestId: 'acp_perm_1',
  toolName: 'run_command',
  input: { CommandLine: 'pwd', BypassSandbox: true },
  context: {},
  sessionId: 'sess-ag-1',
  receivedAt: new Date('2026-12-09T00:00:00Z'),
  ...overrides,
});

afterEach(() => {
  mockState.plugins = [];
  mockState.respondPermission.mockReset();
  mockState.loadModule.mockReset();
  approvalNoteStatusStore.clearForTesting();
});

describe('PermissionRequestsBanner with permission-card plugins', () => {
  it('mounts enabled Antigravity plugin alongside native Deny/Allow once buttons and skips non-Antigravity providers', async () => {
    mockState.plugins = [approvalNotesPlugin];
    mockState.loadModule.mockResolvedValue({
      renderPermissionCard: (container: HTMLElement, _ctx: unknown, host: { submitDecision: (d: unknown) => Promise<unknown> }) => {
        const btn = document.createElement('button');
        btn.textContent = '同意并说明';
        btn.addEventListener('click', () => {
          void host.submitDecision({ allow: true, note: '仅执行本次', requireNote: true });
        });
        container.appendChild(btn);
        return { destroy: () => btn.remove() };
      },
    });
    mockState.respondPermission.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          ok: true,
          requestId: 'acp_perm_1',
          sessionId: 'sess-ag-1',
          provider: 'antigravity',
          status: 'accepted',
          decisionCommitted: true,
          noteAccepted: true,
          noteStage: 'accepted_by_engine',
          noteTiming: 'after_tool',
          noteId: 'acp_note_1',
        },
      }),
    });

    const onDismiss = vi.fn();
    const nativeDecision = vi.fn();
    const view = render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        sessionId="sess-ag-1"
        pendingPermissionRequests={[makeRequest()]}
        handlePermissionDecision={nativeDecision}
        handleGrantToolPermission={vi.fn()}
        onDismissPermissionRequest={onDismiss}
      />,
    );

    expect(screen.getByText('Deny')).toBeTruthy();
    expect(screen.getByText('Allow once')).toBeTruthy();
    const allowWithNote = await screen.findByText('同意并说明');
    fireEvent.click(allowWithNote);

    await waitFor(() => {
      expect(mockState.respondPermission).toHaveBeenCalledWith('acp_perm_1', {
        allow: true,
        note: '仅执行本次',
        requireNote: true,
        message: undefined,
        updatedInput: undefined,
        rememberEntry: undefined,
      });
      expect(onDismiss).toHaveBeenCalledWith('acp_perm_1');
    });
    expect(nativeDecision).not.toHaveBeenCalled();

    // Non-Antigravity provider must not mount the Antigravity-scoped plugin.
    view.rerender(
      <PermissionRequestsBanner
        provider="claude"
        providerLabel="Claude"
        sessionId="sess-cl-1"
        pendingPermissionRequests={[makeRequest({ requestId: 'cl_1', sessionId: 'sess-cl-1' })]}
        handlePermissionDecision={nativeDecision}
        handleGrantToolPermission={vi.fn()}
      />,
    );
    expect(screen.queryByText('同意并说明')).toBeNull();
    expect(screen.getByText('Allow once')).toBeTruthy();
  });

  it('keeps pending card open and native buttons clickable on pre-commit delivery failure, and unmounts when disabled', async () => {
    mockState.plugins = [approvalNotesPlugin];
    mockState.loadModule.mockResolvedValue({
      renderPermissionCard: (container: HTMLElement, _ctx: unknown, host: { submitDecision: (d: unknown) => Promise<{ decisionCommitted: boolean }> }) => {
        const btn = document.createElement('button');
        btn.textContent = '触发失败';
        btn.addEventListener('click', () => {
          void host.submitDecision({ allow: true, note: '保留说明', requireNote: true });
        });
        container.appendChild(btn);
        return { destroy: () => btn.remove() };
      },
    });
    mockState.respondPermission.mockRejectedValue(new Error('Network down'));

    const onDismiss = vi.fn();
    const nativeDecision = vi.fn();
    const view = render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        sessionId="sess-ag-1"
        pendingPermissionRequests={[makeRequest()]}
        handlePermissionDecision={nativeDecision}
        handleGrantToolPermission={vi.fn()}
        onDismissPermissionRequest={onDismiss}
      />,
    );

    const failBtn = await screen.findByText('触发失败');
    await act(async () => {
      fireEvent.click(failBtn);
    });

    expect(onDismiss).not.toHaveBeenCalled();
    // Native Allow once button remains enabled and functional.
    fireEvent.click(screen.getByText('Allow once'));
    expect(nativeDecision).toHaveBeenCalledWith('acp_perm_1', { allow: true });

    // Disabling the plugin immediately unmounts its slot while preserving native controls.
    mockState.plugins = [{ ...approvalNotesPlugin, enabled: false }];
    view.rerender(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        sessionId="sess-ag-1"
        pendingPermissionRequests={[makeRequest()]}
        handlePermissionDecision={nativeDecision}
        handleGrantToolPermission={vi.fn()}
        onDismissPermissionRequest={onDismiss}
      />,
    );
    expect(screen.queryByText('触发失败')).toBeNull();
    expect(screen.getByText('Allow once')).toBeTruthy();
    expect(screen.getByText('Deny')).toBeTruthy();
  });

  it('transitions queued_after_cards to terminal cancelled without regression and maps cancelled receipts accurately', async () => {
    approvalNoteStatusStore.applyEvent({
      noteId: 'note-stop-1',
      requestId: 'acp_perm_1',
      sessionId: 'sess-ag-stop',
      provider: 'antigravity',
      allow: true,
      stage: 'queued_after_cards',
      timing: 'after_pending_cards',
      noteText: '排队中被停止的说明',
      toolName: 'run_command',
      timestamp: '2026-12-10T00:00:00Z',
    });
    approvalNoteStatusStore.dismiss('sess-ag-stop', 'note-stop-1');
    expect(approvalNoteStatusStore.getForSession('sess-ag-stop')).toHaveLength(0);

    // Terminal cancelled re-surfaces even if previously dismissed, and stale replays cannot overwrite it.
    approvalNoteStatusStore.applyEvent({
      noteId: 'note-stop-1',
      requestId: 'acp_perm_1',
      sessionId: 'sess-ag-stop',
      provider: 'antigravity',
      allow: true,
      stage: 'cancelled',
      timing: 'after_pending_cards',
      noteText: '排队中被停止的说明',
      toolName: 'run_command',
      code: 'TURN_CANCELLED',
      error: 'The Antigravity turn was stopped before the note was delivered.',
      timestamp: '2026-12-10T00:00:01Z',
    });
    approvalNoteStatusStore.applyEvent({
      noteId: 'note-stop-1',
      requestId: 'acp_perm_1',
      sessionId: 'sess-ag-stop',
      provider: 'antigravity',
      allow: true,
      stage: 'queued_after_cards',
      timing: 'after_pending_cards',
      noteText: '排队中被停止的说明',
      toolName: 'run_command',
      timestamp: '2026-12-10T00:00:02Z',
    });
    expect(approvalNoteStatusStore.getForSession('sess-ag-stop')[0]?.stage).toBe('cancelled');

    // PermissionRequestsBanner preserves noteStage: 'cancelled' from committed receipts instead of mapping to 'failed'.
    mockState.plugins = [approvalNotesPlugin];
    mockState.loadModule.mockResolvedValue({
      renderPermissionCard: (container: HTMLElement, _ctx: unknown, host: { submitDecision: (d: unknown) => Promise<unknown> }) => {
        const btn = document.createElement('button');
        btn.textContent = '拒绝并说明';
        btn.addEventListener('click', () => {
          void host.submitDecision({ allow: false, note: '停止前取消的说明', requireNote: true });
        });
        container.appendChild(btn);
        return { destroy: () => btn.remove() };
      },
    });
    mockState.respondPermission.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          ok: false,
          requestId: 'acp_perm_cancel',
          sessionId: 'sess-ag-cancel',
          provider: 'antigravity',
          status: 'cancelled',
          decisionCommitted: true,
          noteAccepted: false,
          noteStage: 'cancelled',
          noteTiming: null,
          noteId: 'acp_note_cancel',
          code: 'TURN_CANCELLED',
          error: 'The Antigravity turn was stopped before the note was delivered.',
        },
      }),
    });

    const onDismiss = vi.fn();
    render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        sessionId="sess-ag-cancel"
        pendingPermissionRequests={[makeRequest({ requestId: 'acp_perm_cancel', sessionId: 'sess-ag-cancel' })]}
        handlePermissionDecision={vi.fn()}
        handleGrantToolPermission={vi.fn()}
        onDismissPermissionRequest={onDismiss}
      />,
    );

    fireEvent.click(await screen.findByText('拒绝并说明'));
    await waitFor(() => {
      expect(onDismiss).toHaveBeenCalledWith('acp_perm_cancel');
      expect(approvalNoteStatusStore.getForSession('sess-ag-cancel')[0]?.stage).toBe('cancelled');
    });
  });
});
