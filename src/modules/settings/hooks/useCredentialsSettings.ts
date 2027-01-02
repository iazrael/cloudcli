import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

import { api } from '@/shared/api';
import { useConfirmDialog } from '@/shared/ui';
import type { ApiKeyItem, CreatedApiKey, GithubCredentialItem } from '@/shared/types';
import { copyTextToClipboard } from '@/shared/utils';

type RawApiKeyItem = Omit<ApiKeyItem, 'id' | 'is_active'> & {
  id: string | number;
  is_active: boolean | number;
};

type RawGithubCredentialItem = Omit<GithubCredentialItem, 'id' | 'is_active'> & {
  id: string | number;
  is_active: boolean | number;
};

type ApiKeysResponse = {
  apiKeys?: RawApiKeyItem[];
  success?: boolean;
  error?: string;
  apiKey?: CreatedApiKey;
};

type GithubCredentialsResponse = {
  credentials?: RawGithubCredentialItem[];
  success?: boolean;
  error?: string;
};

type ToggleCredentialArgs = {
  id: string;
  inFlightRef: { current: Set<string> };
  setInFlightIds: Dispatch<SetStateAction<string[]>>;
  request: () => Promise<Response>;
  errorLabel: string;
  fallbackError: string;
};

const normalizeApiKey = (item: RawApiKeyItem): ApiKeyItem => ({
  ...item,
  id: String(item.id),
  is_active: Boolean(item.is_active),
});

const normalizeGithubCredential = (item: RawGithubCredentialItem): GithubCredentialItem => ({
  ...item,
  id: String(item.id),
  is_active: Boolean(item.is_active),
});

type UseCredentialsSettingsArgs = {
  confirmDeleteApiKeyText: string;
  confirmDeleteGithubCredentialText: string;
};

const getApiError = (payload: { error?: string } | undefined, fallback: string) => (
  payload?.error || fallback
);

export function useCredentialsSettings({
  confirmDeleteApiKeyText,
  confirmDeleteGithubCredentialText,
}: UseCredentialsSettingsArgs) {
  // In-app confirmation for the two destructive deletes; the consumer renders
  // the returned `dialog` element once.
  const { confirm, dialog } = useConfirmDialog();
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  const [githubCredentials, setGithubCredentials] = useState<GithubCredentialItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [showNewKeyForm, setShowNewKeyForm] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');

  const [showNewGithubForm, setShowNewGithubForm] = useState(false);
  const [newGithubName, setNewGithubName] = useState('');
  const [newGithubToken, setNewGithubToken] = useState('');
  const [newGithubDescription, setNewGithubDescription] = useState('');

  const [showToken, setShowToken] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<CreatedApiKey | null>(null);
  // Tracks in-flight toggle requests per table (IDs come from separate SQLite tables)
  // so each row's switch disables while saving without blocking other rows.
  const [togglingApiKeyIds, setTogglingApiKeyIds] = useState<string[]>([]);
  const [togglingGithubCredentialIds, setTogglingGithubCredentialIds] = useState<string[]>([]);
  // Synchronous re-entry guards paired with the React state above so rapid same-tick
  // clicks cannot dispatch duplicate toggle requests before the disabled state renders.
  const togglingApiKeyIdsRef = useRef<Set<string>>(new Set());
  const togglingGithubCredentialIdsRef = useRef<Set<string>>(new Set());
  // Monotonically increasing fetch counter so slower earlier refreshes never overwrite newer data.
  const fetchSeqRef = useRef(0);

  const fetchData = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    try {
      const [apiKeysResponse, credentialsResponse] = await Promise.all([
        api.settings.apiKeys(),
        api.settings.credentials('github_token'),
      ]);

      const [apiKeysPayload, credentialsPayload] = await Promise.all([
        apiKeysResponse.json() as Promise<ApiKeysResponse>,
        credentialsResponse.json() as Promise<GithubCredentialsResponse>,
      ]);

      if (seq !== fetchSeqRef.current) {
        return;
      }

      setApiKeys((apiKeysPayload.apiKeys || []).map(normalizeApiKey));
      setGithubCredentials((credentialsPayload.credentials || []).map(normalizeGithubCredential));
    } catch (error) {
      if (seq === fetchSeqRef.current) {
        console.error('Error fetching settings:', error);
      }
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const runToggle = useCallback(async ({
    id,
    inFlightRef,
    setInFlightIds,
    request,
    errorLabel,
    fallbackError,
  }: ToggleCredentialArgs) => {
    const normalizedId = String(id);
    if (inFlightRef.current.has(normalizedId)) {
      return;
    }

    inFlightRef.current.add(normalizedId);
    setInFlightIds((prev) => (prev.includes(normalizedId) ? prev : [...prev, normalizedId]));
    try {
      const response = await request();

      if (!response.ok) {
        const payload = await response.json() as { error?: string };
        console.error(errorLabel, getApiError(payload, fallbackError));
        return;
      }

      await fetchData();
    } catch (error) {
      console.error(errorLabel, error);
    } finally {
      inFlightRef.current.delete(normalizedId);
      setInFlightIds((prev) => prev.filter((item) => item !== normalizedId));
    }
  }, [fetchData]);

  const createApiKey = useCallback(async () => {
    if (!newKeyName.trim()) {
      return;
    }

    try {
      const response = await api.settings.createApiKey(newKeyName.trim());

      const payload = await response.json() as ApiKeysResponse;
      if (!response.ok || !payload.success) {
        console.error('Error creating API key:', getApiError(payload, 'Failed to create API key'));
        return;
      }

      if (payload.apiKey) {
        setNewlyCreatedKey(payload.apiKey);
      }
      setNewKeyName('');
      setShowNewKeyForm(false);
      await fetchData();
    } catch (error) {
      console.error('Error creating API key:', error);
    }
  }, [fetchData, newKeyName]);

  const deleteApiKey = useCallback(async (keyId: string) => {
    if (!(await confirm({ title: confirmDeleteApiKeyText, danger: true }))) {
      return;
    }

    try {
      const response = await api.settings.deleteApiKey(keyId);

      if (!response.ok) {
        const payload = await response.json() as ApiKeysResponse;
        console.error('Error deleting API key:', getApiError(payload, 'Failed to delete API key'));
        return;
      }

      await fetchData();
    } catch (error) {
      console.error('Error deleting API key:', error);
    }
  }, [confirm, confirmDeleteApiKeyText, fetchData]);

  const toggleApiKey = useCallback(async (keyId: string, isActive: boolean) => {
    await runToggle({
      id: keyId,
      inFlightRef: togglingApiKeyIdsRef,
      setInFlightIds: setTogglingApiKeyIds,
      request: () => api.settings.toggleApiKey(keyId, !isActive),
      errorLabel: 'Error toggling API key:',
      fallbackError: 'Failed to toggle API key',
    });
  }, [runToggle]);

  const createGithubCredential = useCallback(async () => {
    if (!newGithubName.trim() || !newGithubToken.trim()) {
      return;
    }

    try {
      const response = await api.settings.createCredential({
        credentialName: newGithubName.trim(),
        credentialType: 'github_token',
        credentialValue: newGithubToken,
        description: newGithubDescription.trim(),
      });

      const payload = await response.json() as GithubCredentialsResponse;
      if (!response.ok || !payload.success) {
        console.error('Error creating GitHub credential:', getApiError(payload, 'Failed to create GitHub credential'));
        return;
      }

      setNewGithubName('');
      setNewGithubToken('');
      setNewGithubDescription('');
      setShowNewGithubForm(false);
      setShowToken((prev) => ({ ...prev, new: false }));
      await fetchData();
    } catch (error) {
      console.error('Error creating GitHub credential:', error);
    }
  }, [fetchData, newGithubDescription, newGithubName, newGithubToken]);

  const deleteGithubCredential = useCallback(async (credentialId: string) => {
    if (!(await confirm({ title: confirmDeleteGithubCredentialText, danger: true }))) {
      return;
    }

    try {
      const response = await api.settings.deleteCredential(credentialId);

      if (!response.ok) {
        const payload = await response.json() as GithubCredentialsResponse;
        console.error('Error deleting GitHub credential:', getApiError(payload, 'Failed to delete GitHub credential'));
        return;
      }

      await fetchData();
    } catch (error) {
      console.error('Error deleting GitHub credential:', error);
    }
  }, [confirm, confirmDeleteGithubCredentialText, fetchData]);

  const toggleGithubCredential = useCallback(async (credentialId: string, isActive: boolean) => {
    await runToggle({
      id: credentialId,
      inFlightRef: togglingGithubCredentialIdsRef,
      setInFlightIds: setTogglingGithubCredentialIds,
      request: () => api.settings.toggleCredential(credentialId, !isActive),
      errorLabel: 'Error toggling GitHub credential:',
      fallbackError: 'Failed to toggle GitHub credential',
    });
  }, [runToggle]);

  const copyToClipboard = useCallback(async (text: string, id: string) => {
    try {
      await copyTextToClipboard(text);
      setCopiedKey(id);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch (error) {
      console.error('Failed to copy to clipboard:', error);
    }
  }, []);

  const dismissNewlyCreatedKey = useCallback(() => {
    setNewlyCreatedKey(null);
  }, []);

  const cancelNewApiKeyForm = useCallback(() => {
    setShowNewKeyForm(false);
    setNewKeyName('');
  }, []);

  const cancelNewGithubForm = useCallback(() => {
    setShowNewGithubForm(false);
    setNewGithubName('');
    setNewGithubToken('');
    setNewGithubDescription('');
    setShowToken((prev) => ({ ...prev, new: false }));
  }, []);

  const toggleNewGithubTokenVisibility = useCallback(() => {
    setShowToken((prev) => ({ ...prev, new: !prev.new }));
  }, []);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  return {
    dialog,
    apiKeys,
    githubCredentials,
    loading,
    showNewKeyForm,
    setShowNewKeyForm,
    newKeyName,
    setNewKeyName,
    showNewGithubForm,
    setShowNewGithubForm,
    newGithubName,
    setNewGithubName,
    newGithubToken,
    setNewGithubToken,
    newGithubDescription,
    setNewGithubDescription,
    showToken,
    copiedKey,
    newlyCreatedKey,
    togglingApiKeyIds,
    togglingGithubCredentialIds,
    createApiKey,
    deleteApiKey,
    toggleApiKey,
    createGithubCredential,
    deleteGithubCredential,
    toggleGithubCredential,
    copyToClipboard,
    dismissNewlyCreatedKey,
    cancelNewApiKeyForm,
    cancelNewGithubForm,
    toggleNewGithubTokenVisibility,
  };
}
