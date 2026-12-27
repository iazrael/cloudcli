import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiErrorMessage } from '@/shared/api';

type GlobalBackup = {
  gitName: string | null;
  gitEmail: string | null;
  savedAt: string;
};

type GitConfigResponse = {
  gitName?: string;
  gitEmail?: string;
  canManageGlobal?: boolean;
  globalBackup?: GlobalBackup | null;
  error?: unknown;
};

type SaveStatus = 'success' | 'error' | null;

async function readErrorFromResponse(response: Response): Promise<string | null> {
  try {
    return readApiErrorMessage(await response.json());
  } catch {
    return null;
  }
}

export function useGitSettings() {
  const [gitName, setGitName] = useState('');
  const [gitEmail, setGitEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(null);
  // Tracks whether the signed-in account is the host owner allowed to mutate ~/.gitconfig.
  const [canManageGlobal, setCanManageGlobal] = useState(true);
  // Holds the server-reported error message from save, apply-global, or restore-global so failures never fail silently.
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // The pre-apply global identity captured server-side; its presence enables restore.
  const [globalBackup, setGlobalBackup] = useState<GlobalBackup | null>(null);
  // Disable global writes while unsaved edits and the backup are persisted.
  const [isApplying, setIsApplying] = useState(false);
  // Keep the restore button busy until the saved identity has been reloaded.
  const [isRestoring, setIsRestoring] = useState(false);
  const clearStatusTimerRef = useRef<number | null>(null);
  const savedIdentityRef = useRef<{ gitName: string; gitEmail: string }>({ gitName: '', gitEmail: '' });

  const scheduleSuccessReset = useCallback(() => {
    if (clearStatusTimerRef.current !== null) {
      window.clearTimeout(clearStatusTimerRef.current);
    }
    clearStatusTimerRef.current = window.setTimeout(() => {
      setSaveStatus(null);
      clearStatusTimerRef.current = null;
    }, 3000);
  }, []);

  const loadGitConfig = useCallback(async () => {
    try {
      setIsLoading(true);
      const response = await api.user.gitConfig();
      if (!response.ok) {
        return;
      }

      const data = await response.json() as GitConfigResponse;
      const nextName = data.gitName || '';
      const nextEmail = data.gitEmail || '';
      savedIdentityRef.current = { gitName: nextName, gitEmail: nextEmail };
      setGitName(nextName);
      setGitEmail(nextEmail);
      setCanManageGlobal(data.canManageGlobal ?? true);
      setGlobalBackup(data.globalBackup ?? null);
    } catch (error) {
      console.error('Error loading git config:', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const saveGitConfig = useCallback(async () => {
    try {
      setIsSaving(true);
      setErrorMessage(null);
      const trimmedName = gitName.trim();
      const trimmedEmail = gitEmail.trim();
      const response = await api.user.updateGitConfig(trimmedName, trimmedEmail);

      if (response.ok) {
        savedIdentityRef.current = { gitName: trimmedName, gitEmail: trimmedEmail };
        setSaveStatus('success');
        scheduleSuccessReset();
        return;
      }

      const message = await readErrorFromResponse(response);
      console.error('Failed to save git config:', message);
      setErrorMessage(message);
      setSaveStatus('error');
    } catch (error) {
      console.error('Error saving git config:', error);
      setErrorMessage(error instanceof Error ? error.message : null);
      setSaveStatus('error');
    } finally {
      setIsSaving(false);
    }
  }, [gitEmail, gitName, scheduleSuccessReset]);

  const handleGlobalResponse = useCallback(async (response: Response) => {
    if (!response.ok) {
      setErrorMessage(await readErrorFromResponse(response));
      setSaveStatus('error');
      return;
    }
    await loadGitConfig();
    setSaveStatus('success');
    scheduleSuccessReset();
  }, [loadGitConfig, scheduleSuccessReset]);

  // Opt-in: persists any unsaved form edits first, then overwrites the host's
  // global git config after the server captures the previous values.
  const applyGlobal = useCallback(async () => {
    try {
      setIsApplying(true);
      setErrorMessage(null);
      const trimmedName = gitName.trim();
      const trimmedEmail = gitEmail.trim();
      const hasUnsavedChanges =
        trimmedName !== savedIdentityRef.current.gitName
        || trimmedEmail !== savedIdentityRef.current.gitEmail
        || !savedIdentityRef.current.gitName
        || !savedIdentityRef.current.gitEmail;
      if (hasUnsavedChanges) {
        const saveResponse = await api.user.updateGitConfig(trimmedName, trimmedEmail);
        if (!saveResponse.ok) {
          setErrorMessage(await readErrorFromResponse(saveResponse));
          setSaveStatus('error');
          return;
        }
        savedIdentityRef.current = { gitName: trimmedName, gitEmail: trimmedEmail };
      }
      const response = await api.user.applyGitConfigGlobal();
      await handleGlobalResponse(response);
    } catch (error) {
      console.error('Error applying global git config:', error);
      setErrorMessage(error instanceof Error ? error.message : null);
      setSaveStatus('error');
    } finally {
      setIsApplying(false);
    }
  }, [gitEmail, gitName, handleGlobalResponse]);

  const restoreGlobal = useCallback(async () => {
    try {
      setIsRestoring(true);
      setErrorMessage(null);
      const response = await api.user.restoreGitConfigGlobal();
      await handleGlobalResponse(response);
    } catch (error) {
      console.error('Error restoring global git config:', error);
      setErrorMessage(error instanceof Error ? error.message : null);
      setSaveStatus('error');
    } finally {
      setIsRestoring(false);
    }
  }, [handleGlobalResponse]);

  useEffect(() => {
    void loadGitConfig();
  }, [loadGitConfig]);

  useEffect(() => () => {
    if (clearStatusTimerRef.current !== null) {
      window.clearTimeout(clearStatusTimerRef.current);
    }
  }, []);

  return {
    gitName,
    setGitName,
    gitEmail,
    setGitEmail,
    isLoading,
    isSaving,
    saveStatus,
    errorMessage,
    saveGitConfig,
    canManageGlobal,
    globalBackup,
    isApplying,
    isRestoring,
    applyGlobal,
    restoreGlobal,
  };
}
