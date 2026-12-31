import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Check, Loader2, RefreshCw } from 'lucide-react';

import { Button, LLMProviderLogo } from '@/shared/ui';
import { api, readApiJson } from '@/shared/api';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import type { ActiveLLMProvider, ProviderAuthStatusMap } from '@/shared/types';
import { cn } from '@/shared/utils';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';

type ScheduledJobsSettings = {
  enabled: boolean;
};

type ScheduledJobsProviderRegistration = {
  provider: string;
  created: boolean;
  error?: string;
};

type ScheduledJobsStatus = {
  enabled: boolean;
  available: boolean;
  mcpServerName: string;
  providers: ScheduledJobsProviderRegistration[] | null;
  message: string;
};

type ScheduledJobsSettingsTabProps = {
  providerAuthStatus?: ProviderAuthStatusMap;
  onRefreshProviders?: () => Promise<void>;
};

const SYNC_FEEDBACK_MS = 2000;

/**
 * Rendered by Settings for the "scheduled" tab: the global switch for recurring
 * tasks and the per-engine MCP registration status for installed providers.
 */
export default function ScheduledJobsSettingsTab({
  providerAuthStatus,
  onRefreshProviders,
}: ScheduledJobsSettingsTabProps) {
  const { t } = useTranslation('settings');
  // Persisted global toggle fetched from `/api/scheduled-jobs/settings`.
  const [settings, setSettings] = useState<ScheduledJobsSettings | null>(null);
  // Server-reported MCP server name and per-provider registration outcomes.
  const [status, setStatus] = useState<ScheduledJobsStatus | null>(null);
  // Tracks initial settings/status hydration so controls show loading placeholders.
  const [isLoading, setIsLoading] = useState(true);
  // Disables the global toggle while saving to prevent overlapping writes.
  const [isSaving, setIsSaving] = useState(false);
  // Disables the re-sync button while MCP registration is running.
  const [isSyncing, setIsSyncing] = useState(false);
  // Briefly confirms a completed manual sync on the button label.
  const [justSynced, setJustSynced] = useState(false);
  // Surfaces load, save, or sync errors inline inside the active card.
  const [error, setError] = useState<string | null>(null);
  const syncFeedbackTimerRef = useRef<number | null>(null);

  const loadSettings = useCallback(async () => {
    const response = await api.scheduledJobs.settings();
    const data = await readApiJson<{ data: { settings: ScheduledJobsSettings } }>(response);
    setSettings(data.data.settings);
  }, []);

  const loadStatus = useCallback(async () => {
    const response = await api.scheduledJobs.status();
    const data = await readApiJson<{ data: ScheduledJobsStatus }>(response);
    setStatus(data.data);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([loadSettings(), loadStatus()])
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : t('scheduledJobsSettings.loadFailed'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loadSettings, loadStatus, t]);

  useEffect(() => () => {
    if (syncFeedbackTimerRef.current !== null) {
      window.clearTimeout(syncFeedbackTimerRef.current);
      syncFeedbackTimerRef.current = null;
    }
  }, []);

  const updateSettings = async (next: Partial<ScheduledJobsSettings>) => {
    setIsSaving(true);
    setError(null);
    try {
      const response = await api.scheduledJobs.saveSettings(next);
      const data = await readApiJson<{ data: { settings: ScheduledJobsSettings } }>(response);
      setSettings(data.data.settings);
      // The workspace shell and composer listen for this instead of polling.
      window.dispatchEvent(new Event('scheduledJobsSettingsChanged'));
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('scheduledJobsSettings.saveFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  const syncMcp = async () => {
    setIsSyncing(true);
    setJustSynced(false);
    setError(null);
    if (syncFeedbackTimerRef.current !== null) {
      window.clearTimeout(syncFeedbackTimerRef.current);
      syncFeedbackTimerRef.current = null;
    }
    try {
      const response = await api.scheduledJobs.syncMcp();
      await readApiJson(response);
      await Promise.all([
        loadStatus(),
        onRefreshProviders
          ? onRefreshProviders().catch((err) => {
              console.warn('[ScheduledJobsSettingsTab] Failed to refresh provider status:', err);
            })
          : Promise.resolve(),
      ]);
      setJustSynced(true);
      syncFeedbackTimerRef.current = window.setTimeout(() => {
        setJustSynced(false);
        syncFeedbackTimerRef.current = null;
      }, SYNC_FEEDBACK_MS);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('scheduledJobsSettings.syncFailed'));
    } finally {
      setIsSyncing(false);
    }
  };

  const enabled = settings?.enabled === true;
  const hasLoadedProviderAuth = Boolean(providerAuthStatus && Object.keys(providerAuthStatus).length > 0);
  const visibleProviders = (status?.providers ?? []).filter((registration) => {
    if (!hasLoadedProviderAuth || !providerAuthStatus) {
      return true;
    }
    const auth = providerAuthStatus[registration.provider as ActiveLLMProvider];
    return auth ? auth.installed : false;
  });
  const hasFailedProvider = visibleProviders.some((registration) => !registration.created);

  return (
    <div className="space-y-6 text-sm">
      <SettingsSection
        title={t('scheduledJobsSettings.sectionTitle')}
        description={t('scheduledJobsSettings.sectionDescription')}
      >
        <SettingsCard divided>
          <SettingsRow
            label={t('scheduledJobsSettings.enableLabel')}
            description={t('scheduledJobsSettings.enableDescription')}
          >
            {isLoading && !settings ? (
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            ) : (
              <SettingsToggle
                checked={enabled}
                onChange={(value) => void updateSettings({ enabled: value })}
                ariaLabel={t('scheduledJobsSettings.enableAriaLabel')}
                disabled={isSaving}
              />
            )}
          </SettingsRow>

          {error && !enabled && (
            <p role="alert" className="px-4 py-3 text-sm text-destructive">
              {error}
            </p>
          )}
        </SettingsCard>
      </SettingsSection>

      {enabled && (
        <SettingsSection
          title={t('scheduledJobsSettings.mcpSectionTitle')}
          description={t('scheduledJobsSettings.mcpDescription')}
        >
          <SettingsCard divided>
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="shrink-0">{t('scheduledJobsSettings.mcpLabel')}</span>
                <span className="truncate font-mono text-foreground/80">
                  {status?.mcpServerName ?? 'cloudcli-scheduled-tasks'}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant={hasFailedProvider ? 'outline' : 'ghost'}
                onClick={() => void syncMcp()}
                disabled={isSyncing}
                className={cn(
                  'h-8 shrink-0 gap-1.5 px-2.5 text-xs',
                  !hasFailedProvider && '-mr-2.5',
                )}
              >
                {isSyncing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : justSynced ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {isSyncing
                  ? t('scheduledJobsSettings.syncing')
                  : justSynced
                    ? t('scheduledJobsSettings.synced')
                    : t('scheduledJobsSettings.syncMcp')}
              </Button>
            </div>

            {isLoading && !status ? (
              <div className="space-y-3 px-4 py-3.5" aria-busy="true">
                <div className="h-5 w-44 animate-pulse rounded bg-muted" />
                <div className="h-5 w-36 animate-pulse rounded bg-muted" />
              </div>
            ) : visibleProviders.length > 0 ? (
              <div className="space-y-3 px-4 py-3.5">
                {visibleProviders.map((registration) => {
                  const displayName = getProviderDisplayName(registration.provider);
                  return (
                    <div key={registration.provider} className="space-y-1">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <LLMProviderLogo provider={registration.provider} className="h-4 w-4 shrink-0" />
                          <span className="truncate text-sm font-medium text-foreground">
                            {displayName}
                          </span>
                        </div>
                        <span
                          className={cn(
                            'inline-flex shrink-0 items-center gap-1.5 text-xs',
                            registration.created
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-destructive',
                          )}
                        >
                          {registration.created ? (
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          {registration.created
                            ? t('scheduledJobsSettings.providerRegistered')
                            : t('scheduledJobsSettings.providerFailed')}
                        </span>
                      </div>
                      {!registration.created && registration.error && (
                        <p className="pl-[26px] text-xs text-destructive/90">
                          {registration.error}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="px-4 py-3.5 text-xs text-muted-foreground">
                {t('scheduledJobsSettings.noInstalledProviders')}
              </p>
            )}

            {error && (
              <p role="alert" className="px-4 py-3 text-sm text-destructive">
                {error}
              </p>
            )}
          </SettingsCard>
        </SettingsSection>
      )}
    </div>
  );
}
