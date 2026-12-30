import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { WorkspaceTaskSourcesProvider, useWorkspaceTaskSources } from '@/shared/context/WorkspaceTaskSourcesContext';
import { api } from '@/shared/api';

// The hook only reads `ok` and `json()`, so a plain object stands in for the Response.
const response = (settings: unknown, ok = true) => ({ ok, json: async () => settings }) as unknown as Response;

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));
beforeEach(() => {
  vi.spyOn(api.scheduledJobs, 'settings').mockResolvedValue(response({}));
  vi.spyOn(api.scheduledMessages, 'list').mockResolvedValue(response({ success: true, data: [] }));
});
const useExecutionEnabled = () => useWorkspaceTaskSources().executionEnabled;

const settingsRequests = () => vi.mocked(api.executions.settings).mock.calls.length;

const announceSettingsChange = () => {
  act(() => {
    window.dispatchEvent(new Event('executionSettingsChanged'));
  });
};

test('the workspace entry stays hidden until the server says orchestration is enabled', async () => {
  let answer: (value: Response) => void = () => undefined;
  vi.spyOn(api.executions, 'settings').mockImplementation(() => new Promise<Response>(resolve => { answer = resolve; }));

  const { result } = renderHook(() => useExecutionEnabled(), { wrapper: WorkspaceTaskSourcesProvider });
  assert.equal(result.current, false);

  await act(async () => {
    answer(response({ enabled: true }));
  });
  assert.equal(result.current, true);
});

test('a settings change re-reads the switch, and only the boolean true enables it', async () => {
  vi.spyOn(api.executions, 'settings')
    .mockResolvedValueOnce(response({ enabled: true }))
    .mockResolvedValueOnce(response({ enabled: 'true' }))
    .mockResolvedValueOnce(response({ enabled: true }))
    .mockResolvedValueOnce(response({ enabled: false }));

  const { result } = renderHook(() => useExecutionEnabled(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(result.current, true));

  announceSettingsChange();
  await waitFor(() => assert.equal(result.current, false, 'a truthy non-boolean is not an enable switch'));

  announceSettingsChange();
  await waitFor(() => assert.equal(result.current, true));

  announceSettingsChange();
  await waitFor(() => assert.equal(result.current, false));
});

test('a failed settings request hides the entry and says why', async () => {
  vi.spyOn(api.executions, 'settings')
    .mockResolvedValueOnce(response({ enabled: true }))
    .mockResolvedValueOnce(response({}, false));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const { result } = renderHook(() => useExecutionEnabled(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(result.current, true));

  announceSettingsChange();
  await waitFor(() => assert.equal(result.current, false));
  assert.equal(vi.mocked(console.warn).mock.calls.length, 1);
  assert.equal(vi.mocked(console.warn).mock.calls[0]?.[0], '[Execution] Settings unavailable');
});

test('a slow earlier answer does not overwrite a newer one', async () => {
  let answer: (value: Response) => void = () => undefined;
  vi.spyOn(api.executions, 'settings')
    .mockImplementationOnce(() => new Promise<Response>(resolve => { answer = resolve; }))
    .mockResolvedValueOnce(response({ enabled: true }));

  const { result } = renderHook(() => useExecutionEnabled(), { wrapper: WorkspaceTaskSourcesProvider });

  announceSettingsChange();
  await waitFor(() => assert.equal(result.current, true));

  await act(async () => {
    answer(response({ enabled: false }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(result.current, true, 'the first request was answered after the second one');
});

test('unmounting stops listening for settings changes', async () => {
  vi.spyOn(api.executions, 'settings').mockResolvedValue(response({ enabled: true }));

  const { unmount } = renderHook(() => useExecutionEnabled(), { wrapper: WorkspaceTaskSourcesProvider });
  await waitFor(() => assert.equal(settingsRequests(), 1));

  unmount();
  announceSettingsChange();
  assert.equal(settingsRequests(), 1);
});
