import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

vi.mock('@/modules/project-workspace', () => ({ useOptionalProjectActions: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

const makeRequest = (overrides: Partial<PendingPermissionRequest> = {}): PendingPermissionRequest => ({
  requestId: 'per_1',
  toolName: 'shell',
  input: { command: 'echo hi' },
  context: {},
  sessionId: 'app-1',
  receivedAt: new Date('2026-10-17T00:00:00Z'),
  ...overrides,
});

const renderBanner = (
  provider: 'claude' | 'opencode',
  requests: PendingPermissionRequest[] = [makeRequest()],
) => render(
  <PermissionRequestsBanner
    provider={provider}
    providerLabel={provider === 'claude' ? 'Claude' : 'OpenCode'}
    pendingPermissionRequests={requests}
    handlePermissionDecision={vi.fn()}
    handleGrantToolPermission={vi.fn()}
  />,
);

describe('PermissionRequestsBanner', () => {
  it('offers the persistent remember button only to Claude, the engine that honours it', () => {
    const claude = renderBanner('claude');
    expect(claude.getByText('Allow & remember')).toBeTruthy();
    claude.unmount();

    const opencode = renderBanner('opencode');
    expect(screen.queryByText('Allow & remember')).toBeNull();
    expect(screen.queryByText('Allow (saved)')).toBeNull();
    expect(opencode.getByText('Allow once')).toBeTruthy();
    expect(opencode.getByText('Deny')).toBeTruthy();
  });

  it('never reads Claude settings for a non-Claude request and allows once per request', () => {
    const decision = vi.fn();
    render(
      <PermissionRequestsBanner
        provider="opencode"
        providerLabel="OpenCode"
        pendingPermissionRequests={[makeRequest()]}
        handlePermissionDecision={decision}
        handleGrantToolPermission={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText('Allow once'));
    expect(decision).toHaveBeenCalledWith('per_1', { allow: true });
  });

  it('shows the target file path and flags reads outside the active workspace', () => {
    render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        workspacePath="/Users/azrael/workspaces/Faye"
        pendingPermissionRequests={[
          makeRequest({
            requestId: 'per_read_outside',
            toolName: 'read_file',
            input: {
              Path: '/Users/azrael/workspaces/Tasks/daily-report/2026-12-06.md',
              StartLine: 1,
              EndLine: 60,
            },
          }),
        ]}
        handlePermissionDecision={vi.fn()}
        handleGrantToolPermission={vi.fn()}
      />,
    );

    expect(screen.getByText('/Users/azrael/workspaces/Tasks/daily-report/2026-12-06.md:1-60')).toBeTruthy();
    expect(screen.getByText('Outside workspace')).toBeTruthy();
  });

  it('does not flag in-workspace files and handles sibling prefix paths accurately', () => {
    const inside = render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        workspacePath="/Users/azrael/workspaces/Faye"
        pendingPermissionRequests={[
          makeRequest({
            requestId: 'per_read_inside',
            toolName: 'read_file',
            input: { Path: '/Users/azrael/workspaces/Faye/reports/2026-12-16.md' },
          }),
        ]}
        handlePermissionDecision={vi.fn()}
        handleGrantToolPermission={vi.fn()}
      />,
    );

    expect(screen.getByText('/Users/azrael/workspaces/Faye/reports/2026-12-16.md')).toBeTruthy();
    expect(screen.queryByText('Outside workspace')).toBeNull();
    inside.unmount();

    // Sibling prefix directory (/Faye2) and parent traversal (/Faye/../Tasks) must still be flagged outside.
    render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        workspacePath="/Users/azrael/workspaces/Faye"
        pendingPermissionRequests={[
          makeRequest({
            requestId: 'per_read_prefix',
            toolName: 'read_file',
            input: { Path: '/Users/azrael/workspaces/Faye2/notes.md' },
          }),
          makeRequest({
            requestId: 'per_read_traversal',
            toolName: 'read_file',
            input: { Path: '/Users/azrael/workspaces/Faye/../Tasks/MEMORY.md' },
          }),
        ]}
        handlePermissionDecision={vi.fn()}
        handleGrantToolPermission={vi.fn()}
      />,
    );

    expect(screen.getAllByText('Outside workspace')).toHaveLength(2);
  });

  it('shows command line and summary for shell tools, and falls back to context.title when input is empty', () => {
    render(
      <PermissionRequestsBanner
        provider="antigravity"
        providerLabel="Antigravity"
        workspacePath="/Users/azrael/workspaces/Faye"
        pendingPermissionRequests={[
          makeRequest({
            requestId: 'per_cmd',
            toolName: 'run_command',
            input: {
              CommandLine: 'ls -1 /Users/azrael/workspaces/Tasks/daily-report/',
              toolSummary: 'Inspect report files',
            },
          }),
          makeRequest({
            requestId: 'per_fallback',
            toolName: 'write_file',
            input: {},
            context: { title: 'File x.txt' },
          }),
        ]}
        handlePermissionDecision={vi.fn()}
        handleGrantToolPermission={vi.fn()}
      />,
    );

    expect(screen.getByText('Inspect report files')).toBeTruthy();
    expect(screen.getByText('ls -1 /Users/azrael/workspaces/Tasks/daily-report/')).toBeTruthy();
    expect(screen.getByText('File x.txt')).toBeTruthy();
  });
});
