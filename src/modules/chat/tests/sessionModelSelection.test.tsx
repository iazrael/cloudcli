import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';

const save = vi.hoisted(() => vi.fn());
const savePermissionMode = vi.hoisted(() => vi.fn(async () => new Response(null, { status: 200 })));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilitiesMap: () => ({ capabilities: {} }),
}));
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      setSessionActiveModel: save,
      setSessionActivePermissionMode: savePermissionMode,
    },
    user: {
      savePreferences: vi.fn(async () => new Response(null, { status: 204 })),
    },
  },
  authenticatedFetch: async (url: string) => {
    if (url.endsWith('/sessions/live-one/models')) return Response.json({success: true, data: {
      models: { DEFAULT: 'live-model', OPTIONS: [{ value: 'live-model', label: 'Live', effort: {values:[{value:'deep'}]} }] },
    }});
    if (url.endsWith('/sessions/live-two/models')) return Response.json({success: true, data: {models: null}});
    if (url.includes('/sessions/live-') && url.endsWith('/active-model')) return Response.json({success: true, data: {source:'default'}});
    if (url.endsWith('/active-model')) {
      if (url.includes('/bot-default/')) {
        return Response.json({
          success: true,
          data: { model: 'original', permissionMode: 'default' },
        });
      }
      if (url.includes('/bot-accept/')) {
        return Response.json({
          success: true,
          data: { model: 'original', permissionMode: 'acceptEdits' },
        });
      }
      return Response.json({ success: true, data: { model: url.includes('/two/') ? 'other' : 'original' } });
    }
    if (url.endsWith('/sessions/live-one/active-effort')) return Response.json({ success: true, data: { effort: 'deep' } });
    if (url.endsWith('/active-effort')) return Response.json({ success: true, data: { effort: 'high' } });
    return Response.json({ success: true, data: { models: {
      DEFAULT: 'other',
      OPTIONS: ['original', 'next', 'last', 'other'].map(value => ({ value, label: value, effort: { values: [{ value: 'high' }] } })),
    } } });
  },
}));

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  save.mockReset();
  savePermissionMode.mockClear();
});

afterEach(() => {
  resetUserPreferences();
});

async function startSelection() {
  const { result, rerender } = renderHook((id: string) => useChatProviderState({
    selectedSession: { id, __provider: 'claude' }, selectedProject: null,
  }), { initialProps: 'one' });
  await waitFor(() => expect(result.current.currentProviderModel).toBe('original'));
  let finish!: (value: Response) => void;
  save.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  let first!: Promise<unknown>;
  act(() => { first = result.current.selectProviderModel('claude', 'next', 'one'); });
  expect(result.current.currentProviderModel).toBe('next');
  return { result, rerender, first, finish };
}

test('shows the latest pick while saving in order and rolls back only the failed pick', async () => {
  const { result, first, finish } = await startSelection();
  save.mockResolvedValueOnce(Response.json({ success: false }));
  let last!: Promise<unknown>;
  act(() => { last = result.current.selectProviderModel('claude', 'last', 'one'); });
  expect(result.current.currentProviderModel).toBe('last');
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish(Response.json({ success: true, data: { model: 'next' } }));
    await first;
    await expect(last).rejects.toThrow();
  });
  expect(result.current.currentProviderModel).toBe('next');
  expect(localStorage.getItem('claude-model')).toBe('next');
  expect(result.current.modelSaveFailed).toBe(true);
});

test('failed save restores the session without changing the default or concurrent effort', async () => {
  const { result, first, finish } = await startSelection();
  await act(async () => {
    await result.current.selectProviderEffort('claude', 'high', 'one');
    finish(Response.json({ success: false }));
    await expect(first).rejects.toThrow();
  });
  expect(result.current.currentProviderModel).toBe('original');
  expect(result.current.currentProviderEffort).toBe('high');
  expect(result.current.providerModels.claude).toBe('other');
});

test('a late save cannot change the next session', async () => {
  const { result, rerender, first, finish } = await startSelection();
  rerender('two');
  await waitFor(() => expect(result.current.currentProviderModel).toBe('other'));
  await act(async () => {
    finish(Response.json({ success: true }));
    await first;
  });
  expect(result.current.currentProviderModel).toBe('other');
});

test('a failed earlier request does not cancel or flag the latest successful pick', async () => {
  const { result, first, finish } = await startSelection();
  save.mockResolvedValueOnce(Response.json({ success: true, data: { model: 'last' } }));
  await act(async () => {
    const last = result.current.selectProviderModel('claude', 'last', 'one');
    finish(Response.json({ success: false }));
    await expect(first).rejects.toThrow();
    await last;
  });
  expect(result.current.currentProviderModel).toBe('last');
  expect(result.current.modelSaveFailed).toBe(false);
  expect(localStorage.getItem('claude-model')).toBe('last');
});

test('Bot sessions inherit server permissionMode instead of leaking global provider bypassPermissions, and composer switches persist to server', async () => {
  // Set the real production preference store key (`claudePermissions.permissionMode`) to bypassPermissions.
  writeUserPreference('claudePermissions', { permissionMode: 'bypassPermissions' });

  // Control check: a regular non-Bot session with no local override DOES inherit the global preference.
  const regularView = renderHook(() => useChatProviderState({
    selectedSession: { id: 'one', __provider: 'claude' },
    selectedProject: null,
  }));
  expect(regularView.result.current.permissionMode).toBe('bypassPermissions');
  regularView.unmount();

  const { result, rerender } = renderHook(
    (id: string) => useChatProviderState({
      selectedSession: { id, __provider: 'claude', botId: 'bot-1' },
      selectedProject: null,
    }),
    { initialProps: 'bot-default' },
  );

  // Immediately fail-safe to default before /active-model settles (never leaks global bypassPermissions).
  expect(result.current.permissionMode).toBe('default');
  await waitFor(() => expect(result.current.currentProviderModel).toBe('original'));
  expect(result.current.permissionMode).toBe('default');

  // Switching to a Bot session whose server-stored permissionMode is acceptEdits restores it cleanly.
  rerender('bot-accept');
  await waitFor(() => expect(result.current.permissionMode).toBe('acceptEdits'));

  // Explicit user switch in the composer persists locally AND syncs to the server immediately.
  act(() => {
    result.current.selectPermissionMode('bypassPermissions');
  });
  expect(result.current.permissionMode).toBe('bypassPermissions');
  expect(localStorage.getItem('permissionMode-bot-accept')).toBe('bypassPermissions');
  expect(savePermissionMode).toHaveBeenCalledWith('claude', 'bot-accept', 'bypassPermissions');
});

test('resident Antigravity capabilities belong only to the open composer; global model library remains unchanged', async () => {
  const { result, rerender } = renderHook((id: string) => useChatProviderState({
    selectedSession: { id, __provider: 'antigravity' }, selectedProject: null,
  }), { initialProps: 'live-one' });
  act(() => { result.current.setProvider('antigravity'); });
  await waitFor(() => expect(result.current.currentProviderModelOptions.map(row => row.value)).toEqual(['live-model']));
  expect(result.current.currentProviderEffortOptions.map(row => row.value)).toEqual(['deep']);
  expect(result.current.providerModelCatalog.antigravity?.DEFAULT).toBe('other');
  expect(localStorage.getItem('antigravity-model')).not.toBe('live-model');
  save.mockResolvedValueOnce(Response.json({ success: true, data: { model: 'live-model' } }));
  await act(async () => { await result.current.selectProviderModel('antigravity', 'live-model', 'live-one'); });
  await act(async () => { await result.current.selectProviderEffort('antigravity', 'deep', 'live-one'); });
  expect(result.current.currentProviderEffort).toBe('deep');
  expect(localStorage.getItem('antigravity-model')).not.toBe('live-model');
  expect(localStorage.getItem('antigravity-effort')).not.toBe('deep');
  rerender('live-two');
  await waitFor(() => expect(result.current.currentProviderModelOptions.map(row => row.value)).toContain('other'));
  expect(result.current.currentProviderModelOptions.map(row => row.value)).not.toContain('live-model');
  expect(result.current.currentProviderModel).toBe('other');
  expect(result.current.currentProviderEffort).not.toBe('deep');
});
