import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { notifyAsrModelChanged, useAsrModel } from '@/shared/hooks/useAsrModel';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('composer polls frequently only while the local model is preparing', async () => {
  let status = 'warming';
  const fetchModel = vi.fn(async () => new Response(JSON.stringify({status}),{status:200}));
  vi.stubGlobal('fetch',fetchModel);
  const {result} = renderHook(()=>useAsrModel(true,false));
  await waitFor(()=>expect(result.current?.status).toBe('warming'));
  status = 'ready';
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1100));});
  expect(result.current?.status).toBe('ready');
  expect(fetchModel).toHaveBeenCalledTimes(2);
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1100));});
  expect(fetchModel).toHaveBeenCalledTimes(2);
});

test('poll failure keeps ready placeholder with transient status-unavailable flag, avoids error on non-ready, and recovers on next ok poll', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const fetchModel = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ready', modelId: 'm1', label: 'Zipformer', bytes: 10, totalBytes: 10, language: 'zh-en', license: 'Apache-2.0', source: 'https://example.com' }), { status: 200 }))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ready', modelId: 'm1', label: 'Zipformer', bytes: 10, totalBytes: 10, language: 'zh-en', license: 'Apache-2.0', source: 'https://example.com' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchModel);

    const { result, unmount } = renderHook(() => useAsrModel(true, false));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current?.status).toBe('ready');
    expect(result.current?.modelId).toBe('m1');

    // Second poll fails: keep status='ready' so active recordings are not cancelled and settings does not claim corruption,
    // while flagging error='status-unavailable' so Composer disables new recording.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(result.current).not.toBeNull();
    expect(result.current?.modelId).toBe('m1');
    expect(result.current?.status).toBe('ready');
    expect(result.current?.error).toBe('status-unavailable');

    // Third poll succeeds: clear transient flag.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(result.current?.status).toBe('ready');
    expect(result.current?.error).toBeUndefined();
    unmount();

    // Non-ready status must not be turned into 'error' on transient poll failure.
    const disabledFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'disabled', modelId: 'm1', bytes: 0, totalBytes: 10, language: 'zh-en', license: 'Apache-2.0', source: 'https://example.com' }), { status: 200 }))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', disabledFetch);
    const nonReady = renderHook(() => useAsrModel(true, false));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(nonReady.result.current?.status).toBe('disabled');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(nonReady.result.current?.status).toBe('disabled');
    expect(nonReady.result.current?.error).toBeUndefined();
    nonReady.unmount();
  } finally {
    warn.mockRestore();
  }
});

test('notifyAsrModelChanged with status applies immediately and discards stale in-flight GET', async () => {
  let resolveStale!: (value: Response) => void;
  const stale = new Promise<Response>((resolve) => { resolveStale = resolve; });
  const fetchModel = vi.fn().mockReturnValueOnce(stale);
  vi.stubGlobal('fetch', fetchModel);

  const { result } = renderHook(() => useAsrModel(true, true));
  act(() => {
    notifyAsrModelChanged({
      status: 'downloading',
      modelId: 'm1',
      bytes: 10,
      totalBytes: 100,
      language: 'zh-en',
      license: 'Apache-2.0',
      source: 'https://example.com',
    });
  });
  expect(result.current?.status).toBe('downloading');

  await act(async () => {
    resolveStale(new Response(JSON.stringify({
      status: 'ready',
      modelId: 'm1',
      bytes: 100,
      totalBytes: 100,
      language: 'zh-en',
      license: 'Apache-2.0',
      source: 'https://example.com',
    }), { status: 200 }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(result.current?.status).toBe('downloading');
});
