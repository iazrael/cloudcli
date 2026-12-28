import { useCallback, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type {
  LLMProvider,
  ProviderAuthStatus,
  ProviderAuthStatusMap,
  ProviderAuthSubscriptionOverride,
} from '@/shared/types';

const CLI_PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode', 'zcode', 'antigravity'];

// Module-level cache of the last successful probe per provider so remounted
// dialogs (e.g. Settings) start with the real installed set instead of
// flashing all 6 providers while probes are in flight.
const cachedProviderAuthStatus: Partial<Record<LLMProvider, ProviderAuthStatus>> = {};

/** Clears the module-level provider auth cache; intended for unit test isolation. */
export function resetProviderAuthStatusCache(): void {
  for (const provider of CLI_PROVIDERS) {
    delete cachedProviderAuthStatus[provider];
  }
}

const createInitialProviderAuthStatus = (loading = true) => ({
  // Optimistic until the first check lands: pickers filter on `installed`, so a
  // pessimistic default hid every provider whose probe was still running and
  // let the empty state auto-switch the selection to whichever answered first.
  installed: true,
  authenticated: false,
  email: null,
  method: null,
  error: null,
  loginCommand: null,
  loading,
});

const createInitialProviderAuthStatusFor = (
  provider: LLMProvider,
  loading: boolean,
): ProviderAuthStatus => (
  cachedProviderAuthStatus[provider]
    ? {
      ...cachedProviderAuthStatus[provider]!,
      // Preserve the installed-set optimization, but not account evidence
      // from an old Settings dialog: login may have changed meanwhile.
      ...(provider === 'antigravity' && cachedProviderAuthStatus[provider]?.antigravityAccount
        ? { antigravityAccount: { state: 'unknown' }, email: null }
        : {}),
    }
    : createInitialProviderAuthStatus(loading)
);

const createInitialProviderAuthStatusMap = (loading = true): ProviderAuthStatusMap => ({
  claude: createInitialProviderAuthStatusFor('claude', loading),
  cursor: createInitialProviderAuthStatusFor('cursor', loading),
  codex: createInitialProviderAuthStatusFor('codex', loading),
  opencode: createInitialProviderAuthStatusFor('opencode', loading),
  zcode: createInitialProviderAuthStatusFor('zcode', loading),
  antigravity: createInitialProviderAuthStatusFor('antigravity', loading),
});

type ProviderAuthStatusPayload = {
  installed?: boolean;
  authenticated?: boolean;
  email?: string | null;
  method?: string | null;
  error?: string | null;
  loginCommand?: string | null;
  subscriptionOverride?: ProviderAuthSubscriptionOverride | null;
  installedVersion?: string | null;
  antigravityAccount?: ProviderAuthStatus['antigravityAccount'];
};

type ProviderAuthStatusApiResponse = {
  success: boolean;
  data: ProviderAuthStatusPayload;
};

const FALLBACK_STATUS_ERROR = 'Failed to check authentication status';
const FALLBACK_UNKNOWN_ERROR = 'Unknown error';

const toErrorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : FALLBACK_UNKNOWN_ERROR
);

const toProviderAuthStatus = (
  payload: ProviderAuthStatusPayload,
  fallbackError: string | null = null,
): ProviderAuthStatus => ({
  installed: payload.installed !== false,
  authenticated: Boolean(payload.authenticated),
  email: payload.email ?? null,
  method: payload.method ?? null,
  error: payload.error ?? fallbackError,
  loginCommand: payload.loginCommand ?? null,
  loading: false,
  // Only the Claude provider ever sends this, and only while a key is bypassing
  // a valid subscription login; keep the key absent otherwise so the shape
  // matches the initial/error statuses above.
  ...(payload.subscriptionOverride ? { subscriptionOverride: payload.subscriptionOverride } : {}),
  // Servers older than this field leave it out; keep it absent rather than
  // claiming the version is unknown.
  ...(payload.installedVersion !== undefined ? { installedVersion: payload.installedVersion } : {}),
  ...(payload.antigravityAccount ? { antigravityAccount: payload.antigravityAccount } : {}),
});

type UseProviderAuthStatusOptions = {
  initialLoading?: boolean;
};

export function useProviderAuthStatus(
  { initialLoading = true }: UseProviderAuthStatusOptions = {},
) {
  const [providerAuthStatus, setProviderAuthStatus] = useState<ProviderAuthStatusMap>(() => (
    createInitialProviderAuthStatusMap(initialLoading)
  ));

  const antigravityStatusRevision = useRef(0);

  const setProviderLoading = useCallback((provider: LLMProvider) => {
    setProviderAuthStatus((previous) => ({
      ...previous,
      [provider]: {
        ...previous[provider],
        loading: true,
        error: null,
      },
    }));
  }, []);

  const setProviderStatus = useCallback((provider: LLMProvider, status: ProviderAuthStatus) => {
    setProviderAuthStatus((previous) => ({
      ...previous,
      [provider]: status,
    }));
  }, []);

  const checkProviderAuthStatus = useCallback(async (provider: LLMProvider): Promise<ProviderAuthStatus> => {
    const revision = provider === 'antigravity' ? ++antigravityStatusRevision.current : 0;
    const current = () => provider !== 'antigravity' || revision === antigravityStatusRevision.current;
    setProviderLoading(provider);

    try {
      const response = await api.providers.authStatus(provider);

      if (!response.ok) {
        const status: ProviderAuthStatus = {
          installed: cachedProviderAuthStatus[provider]?.installed ?? true,
          authenticated: false,
          email: null,
          method: null,
          loginCommand: null,
          loading: false,
          error: FALLBACK_STATUS_ERROR,
        };
        if (current()) setProviderStatus(provider, status);
        return status;
      }

      const payload = (await response.json()) as ProviderAuthStatusApiResponse;
      const status = toProviderAuthStatus(payload.data);
      if (current()) {
        cachedProviderAuthStatus[provider] = status;
        setProviderStatus(provider, status);
      }
      return status;
    } catch (caughtError) {
      console.error(`Error checking ${provider} auth status:`, caughtError);
      const status: ProviderAuthStatus = {
        installed: cachedProviderAuthStatus[provider]?.installed ?? true,
        authenticated: false,
        email: null,
        method: null,
        loginCommand: null,
        loading: false,
        error: toErrorMessage(caughtError),
      };
      if (current()) setProviderStatus(provider, status);
      return status;
    }
  }, [setProviderLoading, setProviderStatus]);

  const refreshProviderAuthStatuses = useCallback(async (providers: LLMProvider[] = CLI_PROVIDERS) => {
    await Promise.all(providers.map((provider) => checkProviderAuthStatus(provider)));
  }, [checkProviderAuthStatus]);

  return {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  };
}
