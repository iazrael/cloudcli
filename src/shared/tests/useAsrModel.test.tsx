import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useAsrModel } from '@/shared/hooks/useAsrModel';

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

test('poll failure keeps placeholder metadata while disabling new recording and recovers when host responds', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const fetchModel = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ready', modelId: 'm1', label: 'Zipformer', bytes: 10, totalBytes: 10, language: 'zh-en', license: 'Apache-2.0', source: 'https://example.com' }), { status: 200 }))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ready', modelId: 'm1', label: 'Zipformer', bytes: 10, totalBytes: 10, language: 'zh-en', license: 'Apache-2.0', source: 'https://example.com' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchModel);

    const { result } = renderHook(() => useAsrModel(true, false));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current?.status).toBe('ready');
    expect(result.current?.modelId).toBe('m1');

    // Second poll fails: keep placeholder metadata, but mark status error so new recording is disabled.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(result.current).not.toBeNull();
    expect(result.current?.modelId).toBe('m1');
    expect(result.current?.status).toBe('error');
    expect(result.current?.error).toBe('status-unavailable');

    // Third poll succeeds: recover to ready.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(result.current?.status).toBe('ready');
    expect(result.current?.error).toBeUndefined();
  } finally {
    warn.mockRestore();
  }
});
