import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import type { ImHealthStatusResponse, ImLatencySummary } from '@/shared/types';
import { Button } from '@/shared/ui';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';

type WindowKey = '1h' | '24h';

const KNOWN_HEALTH_STATUS_KEYS: Record<string, string> = {
  ready: 'imOpsMetrics.healthStatus.ready',
  disabled_by_env: 'imOpsMetrics.healthStatus.disabled_by_env',
  disabled_error: 'imOpsMetrics.healthStatus.disabled_error',
};

function formatRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return `${(value * 100).toFixed(1)}%`;
}

function formatLatency(summary: ImLatencySummary): string {
  if (summary.sampleCount === 0) {
    return '—';
  }
  const p50 = summary.p50Ms !== null ? `${summary.p50Ms}ms` : '—';
  const p95 = summary.p95Ms !== null ? `${summary.p95Ms}ms` : '—';
  const max = summary.maxMs !== null ? `${summary.maxMs}ms` : '—';
  return `${p50} / ${p95} / ${max} (n=${summary.sampleCount})`;
}

/**
 * Module-private read-only card rendered inside `DiagnosticsSettingsTab` showing
 * local IM channel connection health, realtime queue backlogs, and 1h/24h operational metrics.
 */
export default function ImOpsMetricsCard() {
  const { t } = useTranslation('settings');
  // Stores the latest `/api/im-channels/health` response payload.
  const [payload, setPayload] = useState<ImHealthStatusResponse | null>(null);
  // Tracks the selected rolling time window (1h vs 24h).
  const [windowKey, setWindowKey] = useState<WindowKey>('1h');
  // Indicates an active fetch so the refresh button reflects loading state.
  const [isLoading, setIsLoading] = useState(true);
  // Holds load error copy when `/api/im-channels/health` fails.
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setError(null);
    try {
      const response = await api.imChannels.health();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await readApiJson<ImHealthStatusResponse>(response);
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setPayload(data);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setError(err instanceof Error ? err.message : t('imOpsMetrics.loadError'));
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const metrics = payload?.metrics ?? null;
  const healthStatus = payload?.health.status;
  const healthReason = payload?.health.reason;
  const healthBadgeClass = healthStatus === 'ready'
    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
    : healthStatus === 'disabled_by_env'
      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
      : healthStatus === 'disabled_error'
        ? 'bg-destructive/12 text-destructive'
        : 'bg-muted text-muted-foreground';
  const healthDotClass = healthStatus === 'ready'
    ? 'bg-emerald-500'
    : healthStatus === 'disabled_by_env'
      ? 'bg-amber-500'
      : healthStatus === 'disabled_error'
        ? 'bg-destructive'
        : 'bg-muted-foreground/50';
  const healthStatusLabel = !healthStatus
    ? '—'
    : Object.prototype.hasOwnProperty.call(KNOWN_HEALTH_STATUS_KEYS, healthStatus)
      ? t(KNOWN_HEALTH_STATUS_KEYS[healthStatus])
      : healthStatus;
  const activeWindow = metrics?.windows[windowKey] ?? null;
  const connections = metrics?.realtime.byConnection ?? [];
  const hasAttentionBacklog = Boolean(
    metrics && (
      metrics.realtime.inboxTotal.needsReconciliation > 0
      || metrics.realtime.outboxTotal.uncertain > 0
      || metrics.realtime.outboxTotal.failedPermanent > 0
    ),
  );

  return (
    <SettingsSection title={t('imOpsMetrics.title')} description={t('imOpsMetrics.description')}>
      <SettingsCard className="space-y-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              title={healthReason || undefined}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium ${healthBadgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${healthDotClass}`} />
              {healthStatusLabel}
            </span>
            {hasAttentionBacklog && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3 w-3" />
                {t('imOpsMetrics.backlogAlert')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-md border border-border/70 bg-muted/30 p-0.5 text-xs">
              {(['1h', '24h'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setWindowKey(key)}
                  className={`rounded px-2 py-1 font-medium transition-colors ${
                    windowKey === key
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {key === '1h' ? t('imOpsMetrics.window1h') : t('imOpsMetrics.window24h')}
                </button>
              ))}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={isLoading}
              className="h-8 gap-1.5 text-xs"
            >
              {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {t('imOpsMetrics.refresh')}
            </Button>
          </div>
        </div>

        {error ? (
          <p className="text-xs text-destructive">{t('imOpsMetrics.loadErrorDetail', { error })}</p>
        ) : !metrics ? (
          <p className="text-xs text-muted-foreground">
            {isLoading ? t('imOpsMetrics.loading') : t('imOpsMetrics.unavailable')}
          </p>
        ) : connections.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('imOpsMetrics.emptyConnections')}</p>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5">
                <div className="text-muted-foreground">{t('imOpsMetrics.inboxQueued')}</div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {metrics.realtime.inboxTotal.queued} / {metrics.realtime.inboxTotal.awaitingInstruction}
                </div>
              </div>
              <div
                className={`rounded-lg border p-2.5 ${
                  metrics.realtime.inboxTotal.needsReconciliation > 0
                    ? 'border-amber-500/50 bg-amber-500/10'
                    : 'border-border/70 bg-muted/20'
                }`}
              >
                <div className="text-muted-foreground">{t('imOpsMetrics.needsReconciliation')}</div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {metrics.realtime.inboxTotal.needsReconciliation}
                </div>
              </div>
              <div
                className={`rounded-lg border p-2.5 ${
                  metrics.realtime.outboxTotal.uncertain > 0
                    ? 'border-amber-500/50 bg-amber-500/10'
                    : 'border-border/70 bg-muted/20'
                }`}
              >
                <div className="text-muted-foreground">{t('imOpsMetrics.outboxUncertain')}</div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {metrics.realtime.outboxTotal.uncertain}
                </div>
              </div>
              <div
                className={`rounded-lg border p-2.5 ${
                  metrics.realtime.outboxTotal.failedPermanent > 0
                    ? 'border-destructive/50 bg-destructive/10'
                    : 'border-border/70 bg-muted/20'
                }`}
              >
                <div className="text-muted-foreground">{t('imOpsMetrics.outboxFailedPermanent')}</div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {metrics.realtime.outboxTotal.failedPermanent}
                </div>
              </div>
            </div>

            {activeWindow && (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div className="rounded-lg border border-border/60 p-2.5">
                  <div className="text-muted-foreground">{t('imOpsMetrics.queueWaitLatency')}</div>
                  <div className="mt-1 font-mono text-[11px] text-foreground">
                    {formatLatency(activeWindow.queueWaitLatency)}
                  </div>
                </div>
                <div className="rounded-lg border border-border/60 p-2.5">
                  <div className="text-muted-foreground">{t('imOpsMetrics.turnDurationLatency')}</div>
                  <div className="mt-1 font-mono text-[11px] text-foreground">
                    {formatLatency(activeWindow.turnDurationLatency)}
                  </div>
                </div>
                <div className="rounded-lg border border-border/60 p-2.5">
                  <div className="text-muted-foreground">{t('imOpsMetrics.coalesceRate')}</div>
                  <div className="mt-1 font-medium text-foreground">
                    {formatRate(activeWindow.coalesceRate)} ({activeWindow.inboxMerged}/{activeWindow.inboxAccepted})
                  </div>
                </div>
                <div className="rounded-lg border border-border/60 p-2.5">
                  <div className="text-muted-foreground">{t('imOpsMetrics.supersededRequeued')}</div>
                  <div className="mt-1 font-medium text-foreground">
                    {activeWindow.supersededRequeued} / {activeWindow.supersededTerminal}
                  </div>
                </div>
                <div className="rounded-lg border border-border/60 p-2.5">
                  <div className="text-muted-foreground">{t('imOpsMetrics.outboxRates')}</div>
                  <div className="mt-1 font-medium text-foreground">
                    429 {formatRate(activeWindow.outboxRateLimitRate)} · {t('imOpsMetrics.retryShort')} {formatRate(activeWindow.outboxRetryRate)}
                  </div>
                </div>
                <div className="rounded-lg border border-border/60 p-2.5">
                  <div className="text-muted-foreground">{t('imOpsMetrics.fairnessSkipped')}</div>
                  <div className="mt-1 font-medium text-foreground">{activeWindow.fairnessSkipped}</div>
                </div>
              </div>
            )}

            <div className="divide-y divide-border/60 rounded-lg border border-border/70">
              {connections.map((conn) => (
                <div key={conn.connectionId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          conn.transportActive && conn.status === 'connected'
                            ? 'bg-emerald-500'
                            : conn.status === 'error'
                              ? 'bg-destructive'
                              : 'bg-muted-foreground/50'
                        }`}
                      />
                      <span className="truncate">{conn.displayName}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                        {conn.platform}
                      </span>
                    </div>
                    {conn.lastDisconnectedAt && (
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {t('imOpsMetrics.lastDisconnected', { time: new Date(conn.lastDisconnectedAt).toLocaleString() })}
                      </div>
                    )}
                  </div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    in:{conn.inbox.queued}/{conn.inbox.awaitingInstruction} · out:{conn.outbox.pending}/{conn.outbox.uncertain}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
