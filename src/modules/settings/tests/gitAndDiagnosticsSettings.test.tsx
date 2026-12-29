import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { initI18n } from '@/modules/i18n';
import DiagnosticsSettingsTab from '@/modules/settings/tabs/DiagnosticsSettingsTab';
import GitSettingsTab from '@/modules/settings/tabs/git-settings/GitSettingsTab';
import {
  clearVoiceDiagnostics,
  readVoiceDiagnostics,
  recordVoiceDiagnostic,
} from '@/shared/diagnostics/voiceDiagnostics';

await initI18n();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('GitSettingsTab and DiagnosticsSettingsTab', () => {
  beforeEach(() => {
    clearVoiceDiagnostics();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearVoiceDiagnostics();
  });

  test('saves unsaved form edits before applying global git config so stale DB values are never applied', async () => {
    const calls: string[] = [];
    let dbState = {
      gitName: 'Old Name',
      gitEmail: 'old@example.com',
      canManageGlobal: true,
      globalBackup: null as { gitName: string | null; gitEmail: string | null; savedAt: string } | null,
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      const method = options?.method ?? 'GET';
      if (url === '/api/user/git-config' && method === 'GET') {
        calls.push('get');
        return json({ success: true, ...dbState });
      }
      if (url === '/api/user/git-config' && method === 'POST') {
        const body = JSON.parse(String(options?.body ?? '{}')) as { gitName: string; gitEmail: string };
        calls.push(`save:${body.gitName}:${body.gitEmail}`);
        dbState = { ...dbState, gitName: body.gitName, gitEmail: body.gitEmail };
        return json({ success: true, gitName: body.gitName, gitEmail: body.gitEmail });
      }
      if (url === '/api/user/git-config/apply-global' && method === 'POST') {
        calls.push(`apply:${dbState.gitName}:${dbState.gitEmail}`);
        dbState = {
          ...dbState,
          globalBackup: { gitName: 'Host', gitEmail: 'host@example.com', savedAt: '2026-12-26T00:00:00.000Z' },
        };
        return json({ success: true });
      }
      return json({}, 404);
    }));

    render(<GitSettingsTab />);
    const nameInput = await screen.findByDisplayValue('Old Name');
    const emailInput = screen.getByDisplayValue('old@example.com');

    fireEvent.change(nameInput, { target: { value: 'New Name' } });
    fireEvent.change(emailInput, { target: { value: 'new@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Write to global git config' }));

    await waitFor(() => {
      expect(calls).toEqual([
        'get',
        'save:New Name:new@example.com',
        'apply:New Name:new@example.com',
        'get',
      ]);
    });
    expect(screen.getByDisplayValue('New Name')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore global config' })).toBeTruthy();
  });

  test('renders server error alert on apply-global failure and hides global section for non-owners', async () => {
    let canManageGlobal = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      const method = options?.method ?? 'GET';
      if (url === '/api/user/git-config' && method === 'GET') {
        return json({
          success: true,
          gitName: 'Alice',
          gitEmail: 'alice@example.com',
          canManageGlobal,
          globalBackup: null,
        });
      }
      if (url === '/api/user/git-config/apply-global' && method === 'POST') {
        return json({ success: false, error: { code: 'GIT_GLOBAL_APPLY_FAILED', message: 'Failed to lock ~/.gitconfig' } }, 500);
      }
      return json({}, 404);
    }));

    const first = render(<GitSettingsTab />);
    await screen.findByDisplayValue('Alice');
    fireEvent.click(screen.getByRole('button', { name: 'Write to global git config' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Failed to lock ~/.gitconfig');
    first.unmount();

    canManageGlobal = false;
    render(<GitSettingsTab />);
    await screen.findByDisplayValue('Alice');
    expect(screen.queryByRole('button', { name: 'Write to global git config' })).toBeNull();
  });

  test('DiagnosticsSettingsTab clear action resets recorded voiceTrace events', async () => {
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
      const method = options?.method ?? 'GET';
      if (url === '/api/im-channels/health' && method === 'GET') {
        return json({ health: { status: 'ready', autoConnectEnabled: true }, metrics: null });
      }
      if (url === '/api/diagnostics/runs' && method === 'DELETE') {
        return json({ success: true });
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    recordVoiceDiagnostic('mic_ready', { elapsedMs: 42 });
    expect(readVoiceDiagnostics().length).toBe(1);

    render(<DiagnosticsSettingsTab />);
    // Let both independent metrics cards settle before exercising the clear action.
    await screen.findByText('IM metrics unavailable (IM database inactive).');
    await screen.findByText(/Failed to load telemetry:/);
    fireEvent.click(screen.getByRole('button', { name: /Clear/i }));

    await screen.findByText(/^Cleared\. Reproduce the problem/);
    expect(readVoiceDiagnostics().length).toBe(0);
    expect(fetchMock).toHaveBeenCalledWith('/api/diagnostics/runs', expect.objectContaining({ method: 'DELETE' }));
  });
});
