import { Clock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api } from '@/shared/api';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import type { ExecutionSettings, ExecutionProviderCapability } from '@/shared/types';
import LLMProviderLogo from '@/shared/ui/LLMProviderLogo';
import { cn } from '@/shared/utils';

// Above 12 slots, segmented pips become too narrow to read cleanly; switch to a continuous fill bar.
const MAX_SEGMENTED_SLOTS = 12;

/** Settings uses this tab for global worker controls. */
export function ExecutionSettingsTab() {
  const { t } = useTranslation('settings');
  // Keep in-progress numeric edits separate from the last server value.
  const [draft, setDraft] = useState<string | null>(null);
  // Fetch engine availability independently so a probe failure never locks settings.
  const [providers, setProviders] = useState<ExecutionProviderCapability[]>([]);
  // Status notice shown after saving or failing to load orchestration settings.
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    void api.executions.capabilities().then(async response => {
      if (!response.ok) throw new Error(String(response.status));
      setProviders((await response.json()).providers);
    }).catch(error => {
      console.warn('[Execution] Capability probe failed', error);
      setNotice(t('execution.loadError'));
    });
  }, [t]);
  // Persisted orchestration settings loaded from `/api/settings/execution`.
  const [settings, setSettings] = useState<ExecutionSettings | null>(null);
  // Disables controls while a PUT request is in flight.
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const response = await api.executions.settings();
        if (!response.ok) throw new Error(t('execution.settingsError'));
        setSettings(await response.json() as ExecutionSettings);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : t('execution.loadError'));
      }
    })();
  }, [t]);

  const save = async (patch: Partial<ExecutionSettings>) => {
    if (!settings) return;
    setIsSaving(true);
    setNotice(null);
    try {
      const response = await api.executions.saveSettings(patch);
      if (!response.ok) {
        const err = await response.json() as { error?: string };
        throw new Error(err.error ?? t('execution.saveError'));
      }
      setSettings(await response.json() as ExecutionSettings);
      window.dispatchEvent(new Event('executionSettingsChanged'));
    } catch (error) {
      console.warn('[Execution] Settings save failed', error);
      setNotice(error instanceof Error && !(error instanceof SyntaxError) ? error.message : t('execution.saveError'));
    } finally {
      setIsSaving(false);
    }
  };

  if (!settings) {
    return <div className="p-4 text-xs text-muted-foreground">{notice ?? t('execution.loading')}</div>;
  }

  const commitLimit = () => {
    if (draft === null) return;
    const limit = Number(draft);
    setDraft(null);
    if (!Number.isInteger(limit) || limit < 1 || limit > 32) {
      setNotice(t('execution.invalid'));
    } else if (limit !== settings.globalConcurrencyLimit) {
      void save({ globalConcurrencyLimit: limit });
    }
  };
  // Whole hours read better from two hours up; the default option is called out so it stays recognisable in any locale.
  const timeoutLabel = (seconds: number): string => {
    const minutes = seconds / 60;
    const hours = minutes / 60;
    const label = hours >= 2 && Number.isInteger(hours)
      ? t('execution.timeoutHours', { hours })
      : t('execution.timeoutMinutes', { minutes });
    return seconds === 1800 ? t('execution.timeoutDefault', { label }) : label;
  };
  const installedProviders = providers.filter(
    item => item.installed && (item.supportsTaskExecution || item.supportsCoordinator),
  );
  const hasQueued = installedProviders.some(item => item.queued > 0);

  return (
    <div className="space-y-6 text-sm">
      <SettingsSection title={t('execution.settings')}>
        <SettingsCard divided>
          <SettingsRow label={t('execution.enable')} description={t('execution.enableInfo')}>
            <SettingsToggle ariaLabel={t('execution.enable')} checked={settings.enabled} disabled={isSaving}
              onChange={enabled => void save({ enabled })} />
          </SettingsRow>
          {installedProviders.length > 0 && (
            <div className={cn('space-y-3 px-4 py-3.5 transition-opacity', !settings.enabled && 'opacity-50')}>
              {installedProviders.map(item => {
                const displayName = getProviderDisplayName(item.provider);
                const max = Math.max(
                  1,
                  Math.min(item.maxConcurrency ?? settings.globalConcurrencyLimit, settings.globalConcurrencyLimit),
                );
                const active = Math.max(0, item.active);
                const isFull = active >= max;
                const fillClass = isFull ? 'bg-amber-500' : 'bg-primary';
                const statusLabel = `${displayName} · ${t('execution.slots', { active, max, queued: item.queued })}`;

                return (
                  <div key={item.provider} className="flex items-center gap-3">
                    <div className="flex w-28 shrink-0 items-center gap-2.5">
                      <LLMProviderLogo provider={item.provider} className="h-4 w-4 shrink-0" />
                      <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label={statusLabel}
                      aria-valuenow={active}
                      aria-valuemin={0}
                      aria-valuemax={max}
                      title={statusLabel}
                      className="flex flex-1 items-center"
                    >
                      {max <= MAX_SEGMENTED_SLOTS ? (
                        <div className="flex h-2 w-full items-center gap-1">
                          {Array.from({ length: max }, (_, index) => (
                            <span
                              key={index}
                              className={cn(
                                'h-full flex-1 rounded-full transition-colors duration-200',
                                index < active ? fillClass : 'bg-foreground/10',
                              )}
                            />
                          ))}
                        </div>
                      ) : (
                        <div className="h-2 w-full overflow-hidden rounded-full bg-foreground/10">
                          <div
                            className={cn('h-full rounded-full transition-[width] duration-200', fillClass)}
                            style={{ width: `${Math.min(100, (active / max) * 100)}%` }}
                          />
                        </div>
                      )}
                    </div>
                    <div
                      className={cn(
                        'flex shrink-0 items-center justify-end gap-1.5 text-xs tabular-nums',
                        hasQueued ? 'w-20' : 'w-10',
                      )}
                    >
                      <span className={active > 0 ? 'font-medium text-foreground' : 'text-muted-foreground'}>
                        {active}/{max}
                      </span>
                      {item.queued > 0 && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400"
                          title={statusLabel}
                        >
                          <Clock className="h-3 w-3" aria-hidden="true" />
                          {item.queued}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {notice && <p role="alert" className="p-3 text-destructive">{notice}</p>}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('execution.security')} className={settings.enabled ? '' : 'opacity-60'}>
        <SettingsCard divided>
          <div className="px-4 py-3 text-muted-foreground">{t('execution.permission')}</div>
          <SettingsRow label={t('execution.postCreate')} description={t('execution.postInfo')}>
            <SettingsToggle ariaLabel={t('execution.postCreate')} checked={settings.allowWorktreePostCreate} disabled={isSaving}
              onChange={allowWorktreePostCreate => void save({ allowWorktreePostCreate })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('execution.concurrency')}>
        <SettingsCard divided>
          <SettingsRow label={t('execution.global')} className="flex-col items-start sm:flex-row sm:items-center">
            <div className="flex max-w-[calc(100vw-6rem)] flex-wrap items-center gap-1">
              {[2, 4, 6, 8, 12].map(limit => (
                <button key={limit} aria-pressed={limit === settings.globalConcurrencyLimit} disabled={isSaving}
                  className="rounded-full border px-2.5 py-1 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  onClick={() => void save({ globalConcurrencyLimit: limit })}>{limit}</button>
              ))}
              <input type="number" min={1} max={32} aria-label={t('execution.global')} disabled={isSaving}
                className="ml-1 w-16 rounded-lg border bg-background px-2 py-1"
                value={draft ?? settings.globalConcurrencyLimit} onChange={event => setDraft(event.target.value)}
                onBlur={commitLimit} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
            </div>
          </SettingsRow>
          <SettingsRow label={t('execution.timeout')}>
            <select aria-label={t('execution.timeout')} className="rounded-lg border bg-background py-1 pl-2 pr-8"
              disabled={isSaving} value={settings.taskTimeoutSec} onChange={event => void save({ taskTimeoutSec: Number(event.target.value) })}>
              {Array.from(new Set([900, 1800, 3600, 7200, 14400, settings.taskTimeoutSec])).map(value => (
                <option key={value} value={value}>{timeoutLabel(value)}</option>
              ))}
            </select>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
