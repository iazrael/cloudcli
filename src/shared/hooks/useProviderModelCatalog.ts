import { useCallback, useEffect, useMemo, useState } from 'react';

import { authenticatedFetch } from '@/shared/api';
import { PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types';

type ProviderModelsApiResponse = {
  success?: boolean;
  data?: {
    models?: ProviderModelsDefinition;
  };
};

// Module-level cache shared across non-chat consumers (e.g. Bot creation/edit modal)
// so reopening the modal or switching between Bots renders model catalogs immediately.
const cachedCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {};
const inFlightByProvider = new Map<LLMProvider, Promise<ProviderModelsDefinition | null>>();

function fetchProviderCatalogEntry(provider: LLMProvider): Promise<ProviderModelsDefinition | null> {
  const existing = cachedCatalog[provider];
  if (existing) {
    return Promise.resolve(existing);
  }
  const inFlight = inFlightByProvider.get(provider);
  if (inFlight) {
    return inFlight;
  }

  const request = (async () => {
    try {
      const response = await authenticatedFetch(`/api/providers/${provider}/models`);
      const body = (await response.json()) as ProviderModelsApiResponse;
      if (!body.success || !body.data?.models) {
        return null;
      }
      cachedCatalog[provider] = body.data.models;
      return body.data.models;
    } catch {
      return null;
    } finally {
      inFlightByProvider.delete(provider);
    }
  })();

  inFlightByProvider.set(provider, request);
  return request;
}

/**
 * Clears cached provider model catalog entries (for tests or after custom-model edits).
 * Used by `useProviderModelCatalog` tests and future catalog refresh flows.
 */
export function clearProviderModelCatalogCache(provider?: LLMProvider): void {
  if (provider) {
    delete cachedCatalog[provider];
    inFlightByProvider.delete(provider);
    return;
  }
  for (const key of Object.keys(cachedCatalog) as LLMProvider[]) {
    delete cachedCatalog[key];
  }
  inFlightByProvider.clear();
}

type UseProviderModelCatalogResult = {
  catalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  loading: boolean;
  reload: () => Promise<void>;
};

/**
 * Loads `/api/providers/<provider>/models` for the requested subset of providers with
 * module-level caching and in-flight deduplication.
 *
 * Used by `BotFormModal` (and reusable by other modules that need multi-provider model catalogs).
 */
export function useProviderModelCatalog(
  providers: readonly LLMProvider[] = PROVIDER_FALLBACK_ORDER,
  enabled = true,
): UseProviderModelCatalogResult {
  const providerKey = providers.join(',');
  const targetProviders = useMemo<LLMProvider[]>(
    () => (providerKey ? (providerKey.split(',') as LLMProvider[]) : []),
    [providerKey],
  );

  // Local snapshot of fetched catalogs keyed by provider so React re-renders as each finishes.
  const [catalog, setCatalog] = useState<Partial<Record<LLMProvider, ProviderModelsDefinition>>>(() => {
    const initial: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {};
    for (const provider of targetProviders) {
      const entry = cachedCatalog[provider];
      if (entry) {
        initial[provider] = entry;
      }
    }
    return initial;
  });

  // Tracks whether any requested provider catalog is currently being fetched.
  const [loading, setLoading] = useState<boolean>(() => (
    enabled && targetProviders.some((provider) => !cachedCatalog[provider])
  ));

  const loadAll = useCallback(async (forceRefresh: boolean) => {
    if (!enabled || targetProviders.length === 0) {
      setLoading(false);
      return;
    }
    if (forceRefresh) {
      for (const provider of targetProviders) {
        delete cachedCatalog[provider];
      }
    }

    const missing = targetProviders.filter((provider) => !cachedCatalog[provider]);
    if (missing.length === 0) {
      setCatalog((previous) => {
        const next = { ...previous };
        for (const provider of targetProviders) {
          const entry = cachedCatalog[provider];
          if (entry) {
            next[provider] = entry;
          }
        }
        return next;
      });
      setLoading(false);
      return;
    }

    setLoading(true);
    await Promise.allSettled(
      missing.map(async (provider) => {
        const entry = await fetchProviderCatalogEntry(provider);
        if (entry) {
          setCatalog((previous) => ({ ...previous, [provider]: entry }));
        }
      }),
    );
    setLoading(false);
  }, [enabled, targetProviders]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    const missing = targetProviders.filter((provider) => !cachedCatalog[provider]);
    if (missing.length === 0) {
      return;
    }
    void Promise.allSettled(
      missing.map(async (provider) => {
        const entry = await fetchProviderCatalogEntry(provider);
        if (!cancelled && entry) {
          setCatalog((previous) => ({ ...previous, [provider]: entry }));
        }
      }),
    ).finally(() => {
      if (!cancelled) {
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, targetProviders]);

  const reload = useCallback(async () => {
    await loadAll(true);
  }, [loadAll]);

  return { catalog, loading, reload };
}
