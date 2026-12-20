import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';

const save = vi.hoisted(() => vi.fn());
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilitiesMap: () => ({ capabilities: {} }),
}));
vi.mock('@/shared/api', () => ({
  api: { providers: { setSessionActiveModel: save } },
  authenticatedFetch: async (url: string) => {
    if (url.endsWith('/active-model')) {
      return Response.json({ success: true, data: { model: url.includes('/two/') ? 'other' : 'original' } });
    }
    if (url.endsWith('/active-effort')) return Response.json({ success: true, data: { effort: 'high' } });
    return Response.json({ success: true, data: { models: {
      DEFAULT: 'other',
      OPTIONS: ['original', 'next', 'last', 'other'].map(value => ({ value, label: value, effort: { values: [{ value: 'high' }] } })),
    } } });
  },
}));

beforeEach(() => {
  localStorage.clear();
  save.mockReset();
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
