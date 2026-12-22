import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from '@/shared/api';
import { PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types';

type ProviderModelsApiResponse = {
  success?: boolean;
  data?: {
    models?: ProviderModelsDefinition;
  };
};

// Module-level cache shared across chat (`useChatProviderState`) and non-chat consumers
// (e.g. `BotFormModal`) so model catalogs load once and stay in sync after custom-model edits.
const cachedCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {};
const inFlightByProvider = new Map<LLMProvider, Promise<ProviderModelsDefinition | null>>();
const catalogListeners = new Set<() => void>();

function notifyCatalogListeners(): void {
  for (const listener of catalogListeners) {
    listener();
  }
}

function readCachedSnapshot(providers: readonly LLMProvider[]): Partial<Record<LLMProvider, ProviderModelsDefinition>> {
  const snapshot: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {};
  for (const provider of providers) {
    const entry = cachedCatalog[provider];
    if (entry) {
      snapshot[provider] = entry;
    }
  }
  return snapshot;
}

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
      const response = await api.providers.models(provider);
      const body = (await response.json()) as ProviderModelsApiResponse;
      if (!body.success || !body.data?.models) {
        return null;
      }
      cachedCatalog[provider] = body.data.models;
      notifyCatalogListeners();
      return body.data.models;
    } catch (error) {
      console.warn(`[ModelCatalog] Failed to load models for provider "${provider}":`, error);
      return null;
    } finally {
      inFlightByProvider.delete(provider);
    }
  })();

  inFlightByProvider.set(provider, request);
  return request;
}

/**
 * Publishes an updated provider model catalog into the shared cache and notifies
 * all mounted `useProviderModelCatalog` consumers (e.g. `BotFormModal`).
 * Used by `useChatProviderState` on initial fetch and after custom-model mutations.
 */
export function setCachedProviderModelCatalogEntry(
  provider: LLMProvider,
  models: ProviderModelsDefinition,
): void {
  cachedCatalog[provider] = models;
  notifyCatalogListeners();
}

/**
 * Clears cached provider model catalog entries (for tests or forced reloads).
 * Used by `useProviderModelCatalog` and frontend tests.
 */
export function clearProviderModelCatalogCache(provider?: LLMProvider): void {
  if (provider) {
    delete cachedCatalog[provider];
    inFlightByProvider.delete(provider);
  } else {
    for (const key of Object.keys(cachedCatalog) as LLMProvider[]) {
      delete cachedCatalog[key];
    }
    inFlightByProvider.clear();
  }
  notifyCatalogListeners();
}

type UseProviderModelCatalogResult = {
  catalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  loading: boolean;
  reload: () => Promise<void>;
};

/**
 * Loads `/api/providers/<provider>/models` for the requested subset of providers with
 * module-level caching, in-flight deduplication, and live sync from chat model mutations.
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

  // Local snapshot of fetched catalogs keyed by provider so React re-renders as cache updates land.
  const [catalog, setCatalog] = useState<Partial<Record<LLMProvider, ProviderModelsDefinition>>>(() =>
    readCachedSnapshot(targetProviders),
  );
  // Tracks whether any requested provider catalog is currently being fetched.
  const [loading, setLoading] = useState<boolean>(() => (
    enabled && targetProviders.some((provider) => !cachedCatalog[provider])
  ));

  const fetchMissingProviders = useCallback(async (
    forceRefresh: boolean,
    isCancelled?: () => boolean,
  ) => {
    if (!enabled || targetProviders.length === 0) {
      if (!isCancelled?.()) {
        setLoading(false);
      }
      return;
    }

    if (forceRefresh) {
      for (const provider of targetProviders) {
        delete cachedCatalog[provider];
        inFlightByProvider.delete(provider);
      }
    }

    const missing = targetProviders.filter((provider) => !cachedCatalog[provider]);
    if (missing.length === 0) {
      if (!isCancelled?.()) {
        setCatalog(readCachedSnapshot(targetProviders));
        setLoading(false);
      }
      return;
    }

    if (!isCancelled?.()) {
      setLoading(true);
    }
    await Promise.allSettled(missing.map((provider) => fetchProviderCatalogEntry(provider)));
    if (!isCancelled?.()) {
      setCatalog(readCachedSnapshot(targetProviders));
      setLoading(false);
    }
  }, [enabled, targetProviders]);

  useEffect(() => {
    const handleCacheUpdate = () => {
      setCatalog(readCachedSnapshot(targetProviders));
    };
    catalogListeners.add(handleCacheUpdate);
    return () => {
      catalogListeners.delete(handleCacheUpdate);
    };
  }, [targetProviders]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    void fetchMissingProviders(false, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [enabled, fetchMissingProviders]);

  const reload = useCallback(async () => {
    await fetchMissingProviders(true);
  }, [fetchMissingProviders]);

  return { catalog, loading, reload };
}
