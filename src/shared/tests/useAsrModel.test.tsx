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
