import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import {
  clearProviderModelCatalogCache,
  setCachedProviderModelCatalogEntry,
  useProviderModelCatalog,
} from '@/shared/hooks/useProviderModelCatalog';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  clearProviderModelCatalogCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearProviderModelCatalogCache();
});

test('deduplicates concurrent in-flight model catalog requests and propagates shared cache updates live', async () => {
  let resolveFetch!: (response: Response) => void;
  const modelsSpy = vi.spyOn(api.providers, 'models').mockImplementation(
    () => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    }),
  );

  // Two hooks mounting concurrently for the same provider share a single HTTP request.
  const first = renderHook(() => useProviderModelCatalog(['zcode'], true));
  const second = renderHook(() => useProviderModelCatalog(['zcode'], true));

  expect(modelsSpy).toHaveBeenCalledTimes(1);
  expect(first.result.current.loading).toBe(true);
  expect(second.result.current.loading).toBe(true);

  await act(async () => {
    resolveFetch(jsonResponse({
      success: true,
      data: {
        models: {
          DEFAULT: 'GLM-5.3-Flash',
          OPTIONS: [{ value: 'GLM-5.3-Flash', label: 'GLM-5.3-Flash' }],
        },
      },
    }));
  });

  await waitFor(() => expect(first.result.current.catalog.zcode?.DEFAULT).toBe('GLM-5.3-Flash'));
  await waitFor(() => expect(second.result.current.catalog.zcode?.DEFAULT).toBe('GLM-5.3-Flash'));
  expect(first.result.current.loading).toBe(false);
  expect(second.result.current.loading).toBe(false);

  // Publishing an updated catalog from chat (e.g. after adding a custom model) updates mounted consumers live.
  act(() => {
    setCachedProviderModelCatalogEntry('zcode', {
      DEFAULT: 'GLM-5.3-Flash',
      OPTIONS: [
        { value: 'GLM-5.3-Flash', label: 'GLM-5.3-Flash' },
        { value: 'custom-glm', label: 'Custom GLM', isCustom: true },
      ],
    });
  });

  expect(first.result.current.catalog.zcode?.OPTIONS.map((item) => item.value)).toEqual([
    'GLM-5.3-Flash',
    'custom-glm',
  ]);
  expect(second.result.current.catalog.zcode?.OPTIONS.map((item) => item.value)).toEqual([
    'GLM-5.3-Flash',
    'custom-glm',
  ]);
});
