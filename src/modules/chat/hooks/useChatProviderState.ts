import { isRetiredProvider } from '@shared/protocol/chatEvents';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, authenticatedFetch } from '@/shared/api';
import { useProviderCapabilitiesMap } from '@/shared/hooks/useProviderCapabilities';
import { setCachedProviderModelCatalogEntry } from '@/shared/hooks/useProviderModelCatalog';
import type { PendingPermissionRequest, PermissionMode,
  ProjectSession,
  LLMProvider,
  Project,
  CustomProviderModelInput,
  ProviderModelActions,
  ProviderModelOption,
  ProviderModelsDefinition } from '@/shared/types';
import { DEFAULT_EFFORT_VALUE, FALLBACK_PROVIDER_EFFORT_VALUES, toProviderEffortOptions } from '@/modules/chat/constants/providerEffort';
import { findCatalogModelOption } from '@/shared/utils';
import { readProviderToolsSettings } from '@/modules/chat/utils/chatStorage';
import { PROVIDER_FALLBACK_CATALOG, PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import { readSelectedProvider } from '@/shared/selectedProvider';

// Typed views over the shared fallback catalog (whose literal file must stay
// import-free for the cross-tree parity test to compile it from the server
// tree). The parity test pins these values to the backend capability catalog.
const FALLBACK_DEFAULT_MODEL = Object.fromEntries(
  Object.entries(PROVIDER_FALLBACK_CATALOG).map(([provider, entry]) => [provider, entry.defaultModel]),
) as Record<LLMProvider, string>;

const FALLBACK_PERMISSION_MODES = Object.fromEntries(
  Object.entries(PROVIDER_FALLBACK_CATALOG).map(([provider, entry]) => [provider, entry.permissionModes]),
) as Record<LLMProvider, PermissionMode[]>;

const PROVIDERS: LLMProvider[] = [...PROVIDER_FALLBACK_ORDER];

type UseChatProviderStateArgs = {
  selectedSession: ProjectSession | null;
  selectedProject: Project | null;
  newSessionTrigger?: number;
}

type ProviderModelsApiResponse = {
  success?: boolean;
  data?: {
    models?: ProviderModelsDefinition;
  };
};

type ProviderModelMutationApiResponse = {
  success?: boolean;
  data?: {
    model?: ProviderModelOption;
    models?: ProviderModelsDefinition;
  };
  error?: {
    message?: string;
  };
};

type SessionSelectionApiResponse = {
  success?: boolean;
  data?: {
    provider?: LLMProvider;
    sessionId?: string | null;
    model?: string | null;
    effort?: string | null;
    permissionMode?: string | null;
    /**
     * `session` and `provider` are real answers for this session; `default`
     * means the backend had nothing recorded and returned the catalog default,
     * which the composer replaces with the user's per-provider selection.
     */
    source?: 'session' | 'provider' | 'default';
  };
};

type SessionProviderSelection = {
  provider: LLMProvider;
  sessionId: string;
  model: string | null;
  effort: string | null;
};

const getSessionSelectionKey = (provider: LLMProvider, sessionId: string): string => (
  `${provider}:${sessionId}`
);

export function useChatProviderState({
  selectedSession,
  selectedProject,
  newSessionTrigger = 0,
}: UseChatProviderStateArgs) {
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  // Server-persisted permission mode reported by `/active-model` for the open session,
  // scoped by sessionId so late capabilities loads never clobber a Bot session's mode.
  const [serverSessionPermissionMode, setServerSessionPermissionMode] = useState<{
    sessionId: string;
    mode: string;
  } | null>(null);
  const [pendingPermissionRequests, setPendingPermissionRequests] = useState<PendingPermissionRequest[]>([]);
  const [provider, setCurrentProvider] = useState<LLMProvider>(() => {
    const preference = readSelectedProvider();
    if (isRetiredProvider(preference)) return preference;

    // Keep the active engine this browser last used for chat across reloads.
    const lastChatProvider = localStorage.getItem('selected-provider');
    return PROVIDERS.find(id => id === lastChatProvider) ?? preference;
  });
  const setProvider = useCallback((nextProvider: LLMProvider) => {
    setCurrentProvider(nextProvider);
    if (!isRetiredProvider(nextProvider)) localStorage.setItem('selected-provider', nextProvider);
  }, []);
  // One map for the per-provider default model, mirroring the upstream
  // providerModels API. Each provider keeps its own `<provider>-model`
  // storage key so selections made before the merge still resolve.
  const [providerModels, setProviderModels] = useState<Record<LLMProvider, string>>(() => (
    PROVIDERS.reduce<Record<LLMProvider, string>>((acc, targetProvider) => {
      acc[targetProvider] = localStorage.getItem(`${targetProvider}-model`) || FALLBACK_DEFAULT_MODEL[targetProvider];
      return acc;
    }, {} as Record<LLMProvider, string>)
  ));
  const [providerEfforts, setProviderEfforts] = useState<Partial<Record<LLMProvider, string>>>(() => {
    return PROVIDERS.reduce<Partial<Record<LLMProvider, string>>>((acc, targetProvider) => {
      acc[targetProvider] = localStorage.getItem(`${targetProvider}-effort`) || DEFAULT_EFFORT_VALUE;
      return acc;
    }, {});
  });

  /**
   * Backend-owned capability matrix keyed by provider, via the shared
   * module-level cached fetch point. Drives the permission mode picker (and
   * is the extension point for future per-provider UI differences) so the
   * frontend stays free of hardcoded provider branching. Null while loading
   * or after a failed request; the static fallback catalog covers that
   * window.
   */
  const { capabilities: providerCapabilities } = useProviderCapabilitiesMap();

  const [providerModelCatalog, setProviderModelCatalog] = useState<
    Partial<Record<LLMProvider, ProviderModelsDefinition>>
  >({});
  const [providerModelsLoading, setProviderModelsLoading] = useState(true);
  // Failed providers need their own retry state so another provider's success cannot hide the error.
  const [failedModelProviders, setFailedModelProviders] = useState<LLMProvider[]>([]);
  const providerModelsError = failedModelProviders.includes(provider);

  const providerModelsRequestIdRef = useRef(0);
  const sessionSelectionLoadRequestIdRef = useRef(0);
  // Serialize writes per session so the database also ends on the last click.
  const modelWrites = useRef(new Map<string, Promise<string>>());
  // A later successful pick in another session owns the shared provider default.
  const defaultModelVersions = useRef<Partial<Record<LLMProvider, number>>>({});
  const modelPickId = useRef(0);
  // Overlay the pending pick without replacing the confirmed model or effort.
  const [pendingModels, setPendingModels] = useState<Record<string, string>>({});
  // Limit the failure hint to the conversation whose latest save failed.
  const [failedModelKey, setFailedModelKey] = useState<string | null>(null);
  const sessionEffortMutationIdRef = useRef(0);
  // Keeps unsent per-provider choices inside the current draft conversation;
  // cleared when starting a new session, switching projects, or opening/establishing a session.
  const draftPermissionModesRef = useRef<Partial<Record<LLMProvider, PermissionMode>>>({});
  const selectedProjectKey = selectedProject
    ? (selectedProject.projectId || selectedProject.fullPath || selectedProject.path || null)
    : null;
  const previousNewSessionTriggerRef = useRef(newSessionTrigger);
  const previousProjectKeyRef = useRef(selectedProjectKey);

  const setProviderModel = useCallback((targetProvider: LLMProvider, model: string) => {
    setProviderModels((previous) => (
      previous[targetProvider] === model
        ? previous
        : { ...previous, [targetProvider]: model }
    ));
    localStorage.setItem(`${targetProvider}-model`, model);
  }, []);

  const setStoredProviderEffort = useCallback((targetProvider: LLMProvider, effort: string) => {
    setProviderEfforts((previous) => (
      previous[targetProvider] === effort
        ? previous
        : { ...previous, [targetProvider]: effort }
    ));
    localStorage.setItem(`${targetProvider}-effort`, effort);
  }, []);

  const loadProviderModels = useCallback(async () => {
    const requestId = providerModelsRequestIdRef.current + 1;
    providerModelsRequestIdRef.current = requestId;
    setProviderModelsLoading(true);
    setFailedModelProviders([]);

    // A failed load auto-retries before surfacing an error: fresh installs and
    // page loads that land in a server-restart window would otherwise keep the
    // model menu blank until the whole page is reloaded.
    const retryDelaysMs = [2_000, 8_000];

    const fetchCatalogEntry = async (p: LLMProvider) => {
      const response = await authenticatedFetch(`/api/providers/${p}/models`);
      const body = (await response.json()) as ProviderModelsApiResponse;
      if (!body.success || !body.data?.models) {
        return null;
      }

      if (providerModelsRequestIdRef.current === requestId) {
        const models = body.data.models;
        setCachedProviderModelCatalogEntry(p, models);
        setProviderModelCatalog((previous) => ({ ...previous, [p]: models }));
      }
      return body.data.models;
    };

    let pendingProviders = [...PROVIDERS];
    try {
      for (let attempt = 0; ; attempt++) {
        const results = await Promise.allSettled(pendingProviders.map(fetchCatalogEntry));
        if (providerModelsRequestIdRef.current !== requestId) return;
        const failed: LLMProvider[] = [];
        pendingProviders.forEach((targetProvider, index) => {
          const result = results[index];
          if (result.status !== 'fulfilled' || !result.value) {
            failed.push(targetProvider);
            if (result.status === 'rejected') console.error(`Error loading ${targetProvider} models:`, result.reason);
          }
        });
        // Successful requests publish immediately; retry only the failed providers.
        if (failed.length === 0) return;
        if (attempt >= retryDelaysMs.length) {
          setFailedModelProviders(failed);
          return;
        }
        pendingProviders = failed;
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
        if (providerModelsRequestIdRef.current !== requestId) return;
      }
    } finally {
      if (providerModelsRequestIdRef.current === requestId) {
        setProviderModelsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadProviderModels();
  }, [loadProviderModels]);

  const getPermissionModesForProvider = useCallback((targetProvider: LLMProvider): PermissionMode[] => {
    const capabilityModes = providerCapabilities?.[targetProvider]?.permissionModes;
    if (capabilityModes && capabilityModes.length > 0) {
      return capabilityModes as PermissionMode[];
    }
    return FALLBACK_PERMISSION_MODES[targetProvider] ?? ['default'];
  }, [providerCapabilities]);

  const getDefaultPermissionModeForProvider = useCallback((targetProvider: LLMProvider): PermissionMode => {
    const modes = getPermissionModesForProvider(targetProvider);
    const capabilityDefault = providerCapabilities?.[targetProvider]?.defaultPermissionMode as PermissionMode | undefined;
    if (capabilityDefault && modes.includes(capabilityDefault)) {
      return capabilityDefault;
    }
    return modes[0] ?? 'default';
  }, [getPermissionModesForProvider, providerCapabilities]);

  const getConfiguredPermissionModeForProvider = useCallback((targetProvider: LLMProvider): PermissionMode => {
    const configuredMode = readProviderToolsSettings(targetProvider).permissionMode;
    return getPermissionModesForProvider(targetProvider).includes(configuredMode as PermissionMode)
      ? configuredMode as PermissionMode
      : getDefaultPermissionModeForProvider(targetProvider);
  }, [getDefaultPermissionModeForProvider, getPermissionModesForProvider]);

  const getSupportsEffortForProvider = useCallback((targetProvider: LLMProvider): boolean => {
    const capabilitySupport = providerCapabilities?.[targetProvider]?.supportsEffort;
    if (typeof capabilitySupport === 'boolean') {
      return capabilitySupport;
    }
    return Boolean(FALLBACK_PROVIDER_EFFORT_VALUES[targetProvider]?.length);
  }, [providerCapabilities]);

  const getModelOption = useCallback((
    targetProvider: LLMProvider,
    model: string,
  ): ProviderModelOption | null => {
    const definition = providerModelCatalog[targetProvider];
    if (!definition) {
      return null;
    }

    return findCatalogModelOption(definition.OPTIONS, model);
  }, [providerModelCatalog]);

  const getEffortOptionsForModel = useCallback((
    targetProvider: LLMProvider,
    model: string,
  ): NonNullable<ProviderModelOption['effort']>['values'] => {
    if (!getSupportsEffortForProvider(targetProvider)) {
      return [];
    }

    const option = getModelOption(targetProvider, model);
    if (option) {
      return option.effort?.values ?? [];
    }

    return toProviderEffortOptions(FALLBACK_PROVIDER_EFFORT_VALUES[targetProvider] ?? []);
  }, [getModelOption, getSupportsEffortForProvider]);

  const getAllowedEffortValues = useCallback((
    targetProvider: LLMProvider,
    model: string,
  ): string[] => (
    getEffortOptionsForModel(targetProvider, model).map((value) => value.value)
  ), [getEffortOptionsForModel]);

  const reconcileStoredEffort = useCallback((
    targetProvider: LLMProvider,
    model: string,
    currentEffort: string,
  ): string => {
    const allowedValues = getAllowedEffortValues(targetProvider, model);
    if (allowedValues.length === 0) {
      return DEFAULT_EFFORT_VALUE;
    }

    if (currentEffort === DEFAULT_EFFORT_VALUE || !currentEffort) {
      return DEFAULT_EFFORT_VALUE;
    }

    if (allowedValues.includes(currentEffort)) {
      return currentEffort;
    }

    return DEFAULT_EFFORT_VALUE;
  }, [getAllowedEffortValues]);

  // One reconciliation pass over every provider: when a catalog arrives,
  // resolve each stored model against it (falling back to the catalog
  // default) instead of running one near-identical effect per provider.
  useEffect(() => {
    setProviderModels((previous) => {
      let changed = false;
      const next = { ...previous };

      for (const targetProvider of PROVIDERS) {
        const definition = providerModelCatalog[targetProvider];
        if (!definition || (targetProvider === 'antigravity' && definition.DEFAULT === 'default')) {
          continue;
        }

        const stored = localStorage.getItem(`${targetProvider}-model`);
        const current = previous[targetProvider];
        const storedOption = findCatalogModelOption(definition.OPTIONS, stored);
        const currentOption = current !== FALLBACK_DEFAULT_MODEL[targetProvider]
          ? findCatalogModelOption(definition.OPTIONS, current)
          : null;
        const resolved = (storedOption ?? currentOption)?.value ?? definition.DEFAULT;

        if (resolved !== current) {
          next[targetProvider] = resolved;
          localStorage.setItem(`${targetProvider}-model`, resolved);
          changed = true;
        }
      }

      return changed ? next : previous;
    });
  }, [providerModelCatalog]);

  useEffect(() => {
    const nextEfforts: Partial<Record<LLMProvider, string>> = {};
    let hasUpdates = false;

    for (const targetProvider of PROVIDERS) {
      // ACP discovery can fail for a single model. Validate before sending,
      // but never erase the user's choice because its levels were unavailable.
      if (targetProvider === 'antigravity') continue;
      const currentEffort = providerEfforts[targetProvider] ?? DEFAULT_EFFORT_VALUE;
      const nextEffort = reconcileStoredEffort(targetProvider, providerModels[targetProvider], currentEffort);
      if (nextEffort === currentEffort) {
        continue;
      }

      nextEfforts[targetProvider] = nextEffort;
      localStorage.setItem(`${targetProvider}-effort`, nextEffort);
      hasUpdates = true;
    }

    if (hasUpdates) {
      setProviderEfforts((previous) => ({ ...previous, ...nextEfforts }));
    }
  }, [providerEfforts, providerModels, reconcileStoredEffort]);

  const resolvedServerSessionMode = selectedSession?.id
    && serverSessionPermissionMode?.sessionId === selectedSession.id
    ? (serverSessionPermissionMode.mode as PermissionMode)
    : null;

  useEffect(() => {
    const triggerChanged = previousNewSessionTriggerRef.current !== newSessionTrigger;
    const projectChanged = previousProjectKeyRef.current !== selectedProjectKey;
    if (triggerChanged || projectChanged || selectedSession?.id) {
      previousNewSessionTriggerRef.current = newSessionTrigger;
      previousProjectKeyRef.current = selectedProjectKey;
      draftPermissionModesRef.current = {};
    }

    const validModes = getPermissionModesForProvider(provider);
    const sessionSavedMode = selectedSession?.id
      ? (localStorage.getItem(`permissionMode-${selectedSession.id}`) as PermissionMode | null)
      : null;
    const draftMode = selectedSession?.id ? null : draftPermissionModesRef.current[provider];
    const savedMode = [sessionSavedMode, resolvedServerSessionMode, draftMode].find(
      (mode): mode is PermissionMode => Boolean(mode && validModes.includes(mode)),
    );
    // For Bot sessions without a local per-session pick yet, stay fail-safe at `default`
    // until `/active-model` restores the server-persisted Bot session permission mode, so
    // a global provider `bypassPermissions` setting never leaks into a newly opened Bot chat.
    const fallbackMode = selectedSession?.botId && validModes.includes('default')
      ? ('default' as PermissionMode)
      : getConfiguredPermissionModeForProvider(provider);
    setPermissionMode(savedMode ?? fallbackMode);
  }, [
    selectedSession?.id,
    selectedSession?.botId,
    selectedProjectKey,
    resolvedServerSessionMode,
    provider,
    newSessionTrigger,
    getConfiguredPermissionModeForProvider,
    getPermissionModesForProvider,
  ]);

  useEffect(() => subscribeToUserPreferences(() => {
    if (selectedSession?.id || draftPermissionModesRef.current[provider]) {
      return;
    }
    setPermissionMode(getConfiguredPermissionModeForProvider(provider));
  }), [getConfiguredPermissionModeForProvider, provider, selectedSession?.id]);

  useEffect(() => {
    const owner = selectedSession?.__provider ?? selectedSession?.provider;
    if (!owner || owner === provider) {
      return;
    }

    setProvider(owner);
  }, [provider, selectedSession, setProvider]);

  // Permission prompts belong to a session, not to the transient provider
  // selection that is synchronized after navigation.
  useEffect(() => {
    setPendingPermissionRequests((previous) =>
      previous.filter((request) => !request.sessionId || request.sessionId === selectedSession?.id),
    );
  }, [selectedSession?.id]);

  const selectPermissionMode = useCallback((nextMode: PermissionMode) => {
    if (isRetiredProvider(selectedSession?.__provider ?? selectedSession?.provider ?? provider)) return;
    setPermissionMode(nextMode);

    if (selectedSession?.id) {
      const targetSessionId = selectedSession.id;
      const targetProvider = selectedSession.__provider ?? selectedSession.provider ?? provider;
      localStorage.setItem(`permissionMode-${targetSessionId}`, nextMode);
      setServerSessionPermissionMode({ sessionId: targetSessionId, mode: nextMode });
      // Persist immediately to `sessions.permission_mode` so switching devices before
      // sending the next message still restores this session's chosen permission mode.
      if (typeof api?.providers?.setSessionActivePermissionMode === 'function') {
        void api.providers.setSessionActivePermissionMode(targetProvider, targetSessionId, nextMode)
          .catch((error: unknown) => {
            console.warn('[Permissions] Failed to persist session permission mode:', error);
          });
      }
      return;
    }

    draftPermissionModesRef.current[provider] = nextMode;
  }, [provider, selectedSession?.__provider, selectedSession?.provider, selectedSession?.id]);

  const persistPermissionModeForSession = useCallback((sessionId: string) => {
    localStorage.setItem(`permissionMode-${sessionId}`, permissionMode);
    draftPermissionModesRef.current = {};
  }, [permissionMode]);

  const cyclePermissionMode = useCallback(() => {
    const modes = getPermissionModesForProvider(provider);

    const currentIndex = modes.indexOf(permissionMode);
    const nextIndex = (currentIndex + 1) % modes.length;
    selectPermissionMode(modes[nextIndex]);
  }, [permissionMode, provider, getPermissionModesForProvider, selectPermissionMode]);

  const availablePermissionModes = useMemo(
    () => getPermissionModesForProvider(provider),
    [getPermissionModesForProvider, provider],
  );

  const resolvePermissionModeForProvider = useCallback((
    targetProvider: LLMProvider,
    requestedMode: PermissionMode | string,
  ): PermissionMode => {
    const validModes = getPermissionModesForProvider(targetProvider);
    return validModes.includes(requestedMode as PermissionMode)
      ? requestedMode as PermissionMode
      : getDefaultPermissionModeForProvider(targetProvider);
  }, [getDefaultPermissionModeForProvider, getPermissionModesForProvider]);

  /** Model and reasoning effort recorded for the open session by the backend. */
  const [sessionSelection, setSessionSelection] = useState<SessionProviderSelection | null>(null);
  const selectedSessionId = selectedSession?.id?.trim() || null;
  const selectedSessionProvider = selectedSession?.__provider ?? selectedSession?.provider ?? provider;
  const selectedSessionKey = selectedSessionId
    ? getSessionSelectionKey(selectedSessionProvider, selectedSessionId)
    : null;
  const selectedSessionKeyRef = useRef<string | null>(selectedSessionKey);
  selectedSessionKeyRef.current = selectedSessionKey;

  // A resident ACP engine may expose a different selection for each
  // conversation. Do not put that view in the global catalog/localStorage.
  const [liveCatalog, setLiveCatalog] = useState<{ key: string; data: ProviderModelsDefinition } | null>(null);
  const liveCatalogRequest = useRef(0);
  const agyDefaults = providerModelCatalog.antigravity;
  const reloadSessionCatalog = useCallback(async () => {
    const request = ++liveCatalogRequest.current;
    if (!selectedSessionId || selectedSessionProvider !== 'antigravity' || !selectedSessionKey) return;
    try {
      const response = await api.providers.sessionModels('antigravity', selectedSessionId);
      const body = await response.json() as ProviderModelsApiResponse;
      if (selectedSessionKeyRef.current !== selectedSessionKey || request !== liveCatalogRequest.current) return;
      setLiveCatalog(body.success && body.data?.models ? { key: selectedSessionKey, data: body.data.models } : null);
    } catch {
      console.warn('[Antigravity] Could not load the session model catalog');
      if (selectedSessionKeyRef.current === selectedSessionKey && request === liveCatalogRequest.current) setLiveCatalog(null);
    }
  }, [selectedSessionId, selectedSessionKey, selectedSessionProvider]);
  useEffect(() => {
    let cancelled = false;
    // Catalog mutations replace the global object; re-read the merged session
    // view without writing the scoped choices into the global picker.
    void Promise.resolve().then(() => { if (!cancelled) void reloadSessionCatalog(); });
    return () => { cancelled = true; };
  }, [agyDefaults, reloadSessionCatalog]);
  const sessionCatalog = liveCatalog?.key === selectedSessionKey && provider === selectedSessionProvider
    ? liveCatalog?.data : null;

  const activeSessionSelection = sessionSelection
    && selectedSessionId
    && sessionSelection.sessionId === selectedSessionId
    && sessionSelection.provider === selectedSessionProvider
    ? sessionSelection
    : null;
  const sessionModel = activeSessionSelection?.model ?? null;

  useEffect(() => {
    const requestId = sessionSelectionLoadRequestIdRef.current + 1;
    sessionSelectionLoadRequestIdRef.current = requestId;

    if (!selectedSessionId || isRetiredProvider(selectedSessionProvider)) {
      setSessionSelection(null);
      setServerSessionPermissionMode(null);
      return;
    }

    let cancelled = false;
    const targetProvider = selectedSessionProvider;
    const targetSessionKey = getSessionSelectionKey(targetProvider, selectedSessionId);

    const loadSessionSelection = async () => {
      try {
        const response = await authenticatedFetch(
          `/api/providers/${targetProvider}/sessions/${encodeURIComponent(selectedSessionId)}/active-model`,
        );
        const body = (await response.json()) as SessionSelectionApiResponse;
        if (
          cancelled
          || sessionSelectionLoadRequestIdRef.current !== requestId
          || selectedSessionKeyRef.current !== targetSessionKey
        ) {
          return;
        }

        const resolvedModel = body.data?.model?.trim();
        const resolvedEffort = body.data?.effort?.trim() || null;
        const resolvedPermissionMode = body.data?.permissionMode?.trim() || null;
        setSessionSelection({
          provider: targetProvider,
          sessionId: selectedSessionId,
          model: body.success && resolvedModel && body.data?.source !== 'default' ? resolvedModel : null,
          effort: body.success ? resolvedEffort : null,
        });
        setServerSessionPermissionMode(
          body.success && resolvedPermissionMode
            ? { sessionId: selectedSessionId, mode: resolvedPermissionMode }
            : null,
        );
      } catch (error) {
        if (
          !cancelled
          && sessionSelectionLoadRequestIdRef.current === requestId
          && selectedSessionKeyRef.current === targetSessionKey
        ) {
          console.error('Error loading the session model and reasoning effort:', error);
          setSessionSelection({
            provider: targetProvider,
            sessionId: selectedSessionId,
            model: null,
            effort: null,
          });
          setServerSessionPermissionMode(null);
        }
      }
    };

    void loadSessionSelection();
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, selectedSessionProvider]);

  /**
   * Applies a model choice.
   *
   * A globally available pick becomes the per-provider default so the next new chat
   * inherits it, and — when a session is open — is also recorded against that
   * session so reopening it later restores this model.
   */
  const selectProviderModel = useCallback(async (
    targetProvider: LLMProvider,
    model: string,
    sessionId?: string | null,
  ) => {
    const pickId = ++modelPickId.current;
    const normalizedSessionId = sessionId?.trim();
    if (!normalizedSessionId) {
      defaultModelVersions.current[targetProvider] = pickId;
      setProviderModel(targetProvider, model);
      return { scope: 'default' as const, model };
    }

    const key = getSessionSelectionKey(targetProvider, normalizedSessionId);
    setFailedModelKey(null);
    setPendingModels(current => ({ ...current, [key]: model }));

    const save = async () => {
      const response = await api.providers.setSessionActiveModel(targetProvider, normalizedSessionId, model);
      const body = (await response.json()) as SessionSelectionApiResponse;
      if (!response.ok || !body.success) {
        throw new Error('Unable to change the active model for this session.');
      }
      const storedModel = body.data?.model?.trim() || model;
      if ((targetProvider !== 'antigravity' || getModelOption(targetProvider, storedModel))
        && pickId > (defaultModelVersions.current[targetProvider] ?? 0)) {
        defaultModelVersions.current[targetProvider] = pickId;
        setProviderModel(targetProvider, storedModel);
      }
      if (selectedSessionKeyRef.current === key) {
        // A read started before this save must not replace the confirmed value.
        sessionSelectionLoadRequestIdRef.current += 1;
        setSessionSelection(current => ({
          provider: targetProvider,
          sessionId: normalizedSessionId,
          model: storedModel,
          effort: current?.provider === targetProvider && current.sessionId === normalizedSessionId
            ? current.effort
            : body.data?.effort?.trim() || null,
        }));
      }
      return storedModel;
    };

    // A failed predecessor must not cancel the next choice.
    const previous = modelWrites.current.get(key);
    const write = previous ? previous.then(save, save) : save();
    modelWrites.current.set(key, write);
    try {
      return { scope: 'session' as const, model: await write };
    } catch (error) {
      if (modelWrites.current.get(key) === write && selectedSessionKeyRef.current === key) {
        setFailedModelKey(key);
      }
      throw error;
    } finally {
      if (modelWrites.current.get(key) === write) {
        modelWrites.current.delete(key);
        setPendingModels(current => {
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
    }
  }, [getModelOption, setProviderModel]);

  /**
   * Applies an effort choice optimistically and persists it for the open
   * session. Mutation counters keep slower earlier requests from overwriting
   * the latest click.
   */
  const selectProviderEffort = useCallback(async (
    targetProvider: LLMProvider,
    effort: string,
    sessionId?: string | null,
  ) => {
    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    const targetKey = normalizedSessionId ? getSessionSelectionKey(targetProvider, normalizedSessionId) : null;
    const scopedModel = targetKey && targetKey === selectedSessionKey
      ? pendingModels[targetKey] ?? sessionModel ?? sessionCatalog?.DEFAULT ?? providerModels[targetProvider]
      : null;
    if (!normalizedSessionId || targetProvider !== 'antigravity' || (scopedModel
      && getModelOption(targetProvider, scopedModel)?.effort?.values.some(row => row.value === effort))) {
      setStoredProviderEffort(targetProvider, effort);
    }
    if (!normalizedSessionId) {
      return { scope: 'default' as const, effort };
    }

    sessionSelectionLoadRequestIdRef.current += 1;
    const mutationId = sessionEffortMutationIdRef.current + 1;
    sessionEffortMutationIdRef.current = mutationId;
    const targetSessionKey = getSessionSelectionKey(targetProvider, normalizedSessionId);
    const previousSelection = sessionSelection?.provider === targetProvider
      && sessionSelection.sessionId === normalizedSessionId
      ? sessionSelection
      : null;

    setSessionSelection({
      provider: targetProvider,
      sessionId: normalizedSessionId,
      model: previousSelection?.model ?? null,
      effort,
    });

    try {
      const response = await authenticatedFetch(
        `/api/providers/${targetProvider}/sessions/${encodeURIComponent(normalizedSessionId)}/active-effort`,
        {
          method: 'POST',
          body: JSON.stringify({ effort }),
        },
      );
      const body = (await response.json()) as SessionSelectionApiResponse;
      if (!response.ok || !body.success) {
        throw new Error('Unable to change the reasoning effort for this session.');
      }

      const storedEffort = body.data?.effort?.trim() || effort;
      if (
        sessionEffortMutationIdRef.current === mutationId
        && selectedSessionKeyRef.current === targetSessionKey
      ) {
        setSessionSelection((current) => ({
          provider: targetProvider,
          sessionId: normalizedSessionId,
          model: current?.provider === targetProvider && current.sessionId === normalizedSessionId
            ? current.model
            : previousSelection?.model ?? null,
          effort: storedEffort,
        }));
      }

      return { scope: 'session' as const, effort: storedEffort };
    } catch (error) {
      if (
        sessionEffortMutationIdRef.current === mutationId
        && selectedSessionKeyRef.current === targetSessionKey
      ) {
        setSessionSelection((current) => (
          current?.provider === targetProvider
          && current.sessionId === normalizedSessionId
          && current.effort === effort
            ? previousSelection
            : current
        ));
      }
      throw error;
    }
  }, [getModelOption, pendingModels, providerModels, selectedSessionKey, sessionCatalog, sessionModel, sessionSelection, setStoredProviderEffort]);

  // The open session's model wins over the per-provider default, so switching
  // sessions shows (and sends) what each session actually runs with.
  const pendingModel = selectedSessionKey ? pendingModels[selectedSessionKey] : undefined;
  const currentProviderModel = pendingModel ?? sessionModel ?? sessionCatalog?.DEFAULT ?? providerModels[provider];
  const currentProviderEffortOptions = useMemo(() => {
    if (sessionCatalog) {
      const option = findCatalogModelOption(sessionCatalog.OPTIONS, currentProviderModel);
      // ACP advertises levels only for its current model. Before a switch the
      // isolated catalog has already queried the target's own levels.
      if (option?.effort || currentProviderModel === sessionCatalog.DEFAULT || !option) return option?.effort?.values ?? [];
      return getModelOption(provider, currentProviderModel)?.effort?.values ?? [];
    }
    return getEffortOptionsForModel(provider, currentProviderModel);
  }, [currentProviderModel, getEffortOptionsForModel, getModelOption, provider, sessionCatalog]);
  const currentProviderEffort = useMemo(() => {
    const preferred = activeSessionSelection?.effort ?? providerEfforts[provider] ?? DEFAULT_EFFORT_VALUE;
    return currentProviderEffortOptions.some(level => level.value === preferred) ? preferred : DEFAULT_EFFORT_VALUE;
  }, [activeSessionSelection?.effort, currentProviderEffortOptions, provider, providerEfforts]);
  const currentProviderModelOptions = useMemo(
    () => sessionCatalog?.OPTIONS ?? providerModelCatalog[provider]?.OPTIONS ?? [],
    [provider, providerModelCatalog, sessionCatalog],
  );

  // Capability gates for the transcript affordances (edit & resend, fork from
  // here). Server matrix wins once loaded; until then assume supported, since
  // the primary providers (claude, codex) implement both.
  const supportsMessageEditing = providerCapabilities?.[provider]?.supportsMessageEditing ?? true;
  const supportsSteering = providerCapabilities?.[provider]?.supportsSteering ?? false;
  // Context clearing (upstream #1787) ships for claude only; default false,
  // since a clear starts a fresh provider session under the same app session.
  const supportsContextClearing = providerCapabilities?.[provider]?.supportsContextClearing ?? false;
  // Context compaction (`/compact`) is driven by the server capability matrix.
  const supportsCompaction = providerCapabilities?.[provider]?.supportsCompaction ?? false;
  // Side questions default to false, unlike the gates above: asking one
  // spawns a provider process, so the button only appears once the server
  // matrix confirms the runtime can take it.
  const supportsSideQuestions = providerCapabilities?.[provider]?.supportsSideQuestions ?? false;
  const supportsSessionForking = providerCapabilities?.[provider]?.supportsSessionForking ?? true;

  const applyProviderCatalog = useCallback((
    targetProvider: LLMProvider,
    models: ProviderModelsDefinition,
  ) => {
    setCachedProviderModelCatalogEntry(targetProvider, models);
    setProviderModelCatalog((previous) => ({
      ...previous,
      [targetProvider]: models,
    }));
  }, []);

  const readModelMutationResponse = useCallback(async (
    response: Response,
  ): Promise<Required<Pick<NonNullable<ProviderModelMutationApiResponse['data']>, 'model' | 'models'>>> => {
    const body = (await response.json()) as ProviderModelMutationApiResponse;
    if (!response.ok || !body.success || !body.data?.model || !body.data.models) {
      throw new Error(body.error?.message || 'Unable to save this model.');
    }

    return {
      model: body.data.model,
      models: body.data.models,
    };
  }, []);

  const createCustomModel = useCallback(async (
    targetProvider: LLMProvider,
    input: CustomProviderModelInput,
  ) => {
    const response = await authenticatedFetch(`/api/providers/${targetProvider}/models`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const result = await readModelMutationResponse(response);
    applyProviderCatalog(targetProvider, result.models);
  }, [applyProviderCatalog, readModelMutationResponse]);

  const updateCustomModel = useCallback(async (
    targetProvider: LLMProvider,
    existing: ProviderModelOption,
    input: CustomProviderModelInput,
  ) => {
    if (!existing.recordId) {
      throw new Error('This model cannot be edited.');
    }

    const response = await authenticatedFetch(
      `/api/providers/${targetProvider}/models/${existing.recordId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    const result = await readModelMutationResponse(response);
    applyProviderCatalog(targetProvider, result.models);

    if (providerModels[targetProvider] === existing.value) {
      setProviderModel(targetProvider, result.model.value);
    }
    if (provider === targetProvider && sessionModel === existing.value) {
      setSessionSelection((current) => current ? {
        ...current,
        model: result.model.value,
      } : current);
    }
  }, [
    applyProviderCatalog,
    provider,
    providerModels,
    readModelMutationResponse,
    sessionModel,
    setProviderModel,
  ]);

  const removeCustomModel = useCallback(async (
    targetProvider: LLMProvider,
    existing: ProviderModelOption,
  ) => {
    if (!existing.recordId) {
      throw new Error('This model cannot be deleted.');
    }

    const response = await authenticatedFetch(
      `/api/providers/${targetProvider}/models/${existing.recordId}`,
      { method: 'DELETE' },
    );
    const result = await readModelMutationResponse(response);
    applyProviderCatalog(targetProvider, result.models);

    const remainsAvailable = result.models.OPTIONS.some((option) => option.value === existing.value);
    if (!remainsAvailable && providerModels[targetProvider] === existing.value) {
      setProviderModel(targetProvider, result.models.DEFAULT);
    }
    if (!remainsAvailable && provider === targetProvider && sessionModel === existing.value) {
      setSessionSelection((current) => current ? {
        ...current,
        model: result.models.DEFAULT,
      } : current);
    }
  }, [
    applyProviderCatalog,
    provider,
    providerModels,
    readModelMutationResponse,
    sessionModel,
    setProviderModel,
  ]);

  /**
   * Applies the server's catalog for the new flag. A remembered per-provider
   * model that the catalog no longer lists is moved to its `DEFAULT` by the
   * reconciliation effect above; an open session keeps its recorded model.
   */
  const setCustomModelsOnly = useCallback(async (
    targetProvider: LLMProvider,
    enabled: boolean,
  ) => {
    const response = await authenticatedFetch(`/api/providers/${targetProvider}/models/custom-only`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    const body = (await response.json()) as ProviderModelMutationApiResponse;
    if (!response.ok || !body.success || !body.data?.models) {
      throw new Error(body.error?.message || 'Unable to change this setting.');
    }

    applyProviderCatalog(targetProvider, body.data.models);
  }, [applyProviderCatalog]);

  const providerModelActions = useMemo<ProviderModelActions>(() => ({
    create: createCustomModel,
    update: updateCustomModel,
    remove: removeCustomModel,
    setCustomModelsOnly,
  }), [createCustomModel, removeCustomModel, setCustomModelsOnly, updateCustomModel]);

  return {
    provider,
    setProvider,
    supportsMessageEditing,
    supportsSteering,
    supportsContextClearing,
    supportsCompaction,
    supportsSideQuestions,
    supportsSessionForking,
    providerModels,
    setProviderModel,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    modelSaveFailed: failedModelKey !== null && failedModelKey === selectedSessionKey,
    currentProviderModelOptions,

    permissionMode,
    setPermissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    persistPermissionModeForSession,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading: providerModelsLoading && !providerModelCatalog[provider],
    providerModelsError,
    providerModelsReload: loadProviderModels,
    reloadSessionCatalog,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
  };
}
