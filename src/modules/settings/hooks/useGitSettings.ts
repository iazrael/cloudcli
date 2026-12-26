import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';

type GlobalBackup = {
  gitName: string | null;
  gitEmail: string | null;
  savedAt: string;
};

type GitConfigResponse = {
  gitName?: string;
  gitEmail?: string;
  globalBackup?: GlobalBackup | null;
  error?: string;
};

type SaveStatus = 'success' | 'error' | null;

export function useGitSettings() {
  const [gitName, setGitName] = useState('');
  const [gitEmail, setGitEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(null);
  // The pre-apply global identity captured server-side; its presence enables restore.
  const [globalBackup, setGlobalBackup] = useState<GlobalBackup | null>(null);
  const [isApplying, setIsApplying] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const clearStatusTimerRef = useRef<number | null>(null);

  const loadGitConfig = useCallback(async () => {
    try {
      setIsLoading(true);
      const response = await api.user.gitConfig();
      if (!response.ok) {
        return;
      }

      const data = await response.json() as GitConfigResponse;
      setGitName(data.gitName || '');
      setGitEmail(data.gitEmail || '');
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
      const response = await api.user.updateGitConfig(gitName, gitEmail);

      if (response.ok) {
        setSaveStatus('success');
        clearStatusTimerRef.current = window.setTimeout(() => {
          setSaveStatus(null);
          clearStatusTimerRef.current = null;
        }, 3000);
        return;
      }

      const data = await response.json() as GitConfigResponse;
      console.error('Failed to save git config:', data.error);
      setSaveStatus('error');
    } catch (error) {
      console.error('Error saving git config:', error);
      setSaveStatus('error');
    } finally {
      setIsSaving(false);
    }
  }, [gitEmail, gitName]);

  // Opt-in: overwrites the host's global git config after the server captured
  // the previous values, so this action is always reversible.
  const applyGlobal = useCallback(async () => {
    try {
      setIsApplying(true);
      const response = await api.user.applyGitConfigGlobal();
      if (!response.ok) {
        setSaveStatus('error');
        return;
      }
      await loadGitConfig();
      setSaveStatus('success');
    } catch (error) {
      console.error('Error applying global git config:', error);
      setSaveStatus('error');
    } finally {
      setIsApplying(false);
    }
  }, [loadGitConfig]);

  const restoreGlobal = useCallback(async () => {
    try {
      setIsRestoring(true);
      const response = await api.user.restoreGitConfigGlobal();
      if (!response.ok) {
        setSaveStatus('error');
        return;
      }
      await loadGitConfig();
    } catch (error) {
      console.error('Error restoring global git config:', error);
      setSaveStatus('error');
    } finally {
      setIsRestoring(false);
    }
  }, [loadGitConfig]);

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
    saveGitConfig,
    globalBackup,
    isApplying,
    isRestoring,
    applyGlobal,
    restoreGlobal,
  };
}
