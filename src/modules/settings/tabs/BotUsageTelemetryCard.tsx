import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, readApiPayload } from '@/shared/api';
import type { BotMetricsResponse, BotMetricsWindowDays } from '@/shared/types';
import { Button } from '@/shared/ui';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';

const WINDOW_OPTIONS: readonly BotMetricsWindowDays[] = [7, 30, 90];

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return `${(value * 100).toFixed(1)}%`;
}

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return `${value}ms`;
}

/**
 * Module-private read-only card rendered inside `DiagnosticsSettingsTab` showing
 * strictly local-only Bot feature usage telemetry aggregated in `auth.db`.
 */
export default function BotUsageTelemetryCard() {
  const { t } = useTranslation('settings');
  // Stores the latest `/api/bots/metrics` snapshot for the selected day window.
  const [metrics, setMetrics] = useState<BotMetricsResponse | null>(null);
  // Tracks the selected rolling day window (7 / 30 / 90 days).
  const [days, setDays] = useState<BotMetricsWindowDays>(30);
  // Reflects loading state during initial load and manual refreshes.
  const [isLoading, setIsLoading] = useState(true);
  // Holds error copy if fetching local Bot metrics fails.
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (selectedDays: BotMetricsWindowDays) => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setError(null);
    try {
      const response = await api.bots.getMetrics({ days: selectedDays });
      const data = await readApiPayload<{ metrics: BotMetricsResponse }>(
        response,
        t('botTelemetry.loadError'),
      );
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setMetrics(data.metrics);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setError(err instanceof Error ? err.message : t('botTelemetry.loadError'));
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  return (
    <SettingsSection title={t('botTelemetry.title')} description={t('botTelemetry.description')}>
      <SettingsCard className="space-y-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            {t('botTelemetry.localOnlyBadge')}
          </span>
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-md border border-border/70 bg-muted/30 p-0.5 text-xs">
              {WINDOW_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setDays(option)}
                  className={`rounded px-2 py-1 font-medium transition-colors ${
                    days === option
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('botTelemetry.windowDays', { days: option })}
                </button>
              ))}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load(days)}
              disabled={isLoading}
              className="h-8 gap-1.5 text-xs"
            >
              {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {t('botTelemetry.refresh')}
            </Button>
          </div>
        </div>

        {error ? (
          <p className="text-xs text-destructive">{t('botTelemetry.loadErrorDetail', { error })}</p>
        ) : !metrics ? (
          <p className="text-xs text-muted-foreground">{t('botTelemetry.loading')}</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
            {/* Dream consolidation */}
            <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/15 p-3">
              <div className="font-medium text-foreground">{t('botTelemetry.dreamSection')}</div>
              <div className="grid grid-cols-2 gap-1 text-muted-foreground">
                <span>{t('botTelemetry.dreamAdoption')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.adoption.dreamEnabledBots}/{metrics.adoption.activeBots} ({formatPercent(metrics.adoption.dreamEnabledRate)})
                </span>
                <span>{t('botTelemetry.dreamTriggers')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.dream.triggers.scheduled} / {metrics.dream.triggers.manual}
                </span>
                <span>{t('botTelemetry.dreamOutcomes')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.dream.outcomes.completed} · {metrics.dream.outcomes.skipped} · {metrics.dream.outcomes.failed}
                </span>
                <span>{t('botTelemetry.dreamProposals')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.dream.outcomes.proposalApplied}/{metrics.dream.outcomes.proposalCreated} ({t('botTelemetry.dismissedShort', { count: metrics.dream.outcomes.proposalDismissed })})
                </span>
                <span>{t('botTelemetry.dreamSafetyBlocked')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.dream.outcomes.safetyBlocked}
                </span>
              </div>
            </div>

            {/* Agenda & autonomous checks */}
            <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/15 p-3">
              <div className="font-medium text-foreground">{t('botTelemetry.agendaSection')}</div>
              <div className="grid grid-cols-2 gap-1 text-muted-foreground">
                <span>{t('botTelemetry.agendaAdoption')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.adoption.agendaEnabledBots}/{metrics.adoption.activeBots} ({formatPercent(metrics.adoption.agendaEnabledRate)})
                </span>
                <span>{t('botTelemetry.agendaItems')}</span>
                <span className="text-right font-medium text-foreground">
                  +{metrics.agenda.items.created} / ✓{metrics.agenda.items.completed} / ×{metrics.agenda.items.dropped}
                </span>
                <span>{t('botTelemetry.agendaCheckRuns')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.agenda.checks.runs}
                </span>
                <span>{t('botTelemetry.agendaEffectiveRate')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.agenda.checks.effectiveFindingRate)}
                </span>
                <span>{t('botTelemetry.agendaSilentDeferRate')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.agenda.checks.silentDeferRate)}
                </span>
              </div>
            </div>

            {/* Memory recall & undo */}
            <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/15 p-3">
              <div className="font-medium text-foreground">{t('botTelemetry.memorySection')}</div>
              <div className="grid grid-cols-2 gap-1 text-muted-foreground">
                <span>{t('botTelemetry.recallWarm')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.memory.recall.warm.hitRate)} ({metrics.memory.recall.warm.hit}/{metrics.memory.recall.warm.total})
                </span>
                <span>{t('botTelemetry.recallAuto')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.memory.recall.auto.hitRate)} ({metrics.memory.recall.auto.hit}/{metrics.memory.recall.auto.total})
                </span>
                <span>{t('botTelemetry.recallTimeout')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.memory.recall.warm.timeout + metrics.memory.recall.auto.timeout}
                </span>
                <span>{t('botTelemetry.memoryWrites')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.memory.writes.autoConsolidator} / {metrics.memory.writes.mcpAgent} / {metrics.memory.writes.dream}
                </span>
                <span>{t('botTelemetry.undoRate')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.memory.undo.autoConsolidatorUndoRate)} ({metrics.memory.undo.total})
                </span>
              </div>
            </div>

            {/* Retrieval: Embedding & external knowledge base */}
            <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/15 p-3">
              <div className="font-medium text-foreground">{t('botTelemetry.retrievalSection')}</div>
              <div className="grid grid-cols-2 gap-1 text-muted-foreground">
                <span>{t('botTelemetry.embeddingStatus')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.retrieval.embedding.enabled
                    ? (metrics.retrieval.embedding.model || t('botTelemetry.enabled'))
                    : t('botTelemetry.disabled')}
                </span>
                <span>{t('botTelemetry.embeddingDegraded')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.retrieval.embedding.queryDegradedRate)} · {formatMs(metrics.retrieval.embedding.queryAvgMs)}
                </span>
                <span>{t('botTelemetry.externalMemoryStatus')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.retrieval.externalMemory.configured
                    ? t('botTelemetry.configured')
                    : t('botTelemetry.notConfigured')}
                </span>
                <span>{t('botTelemetry.externalMemoryDegraded')}</span>
                <span className="text-right font-medium text-foreground">
                  {formatPercent(metrics.retrieval.externalMemory.recall.degradedRate)} · {formatMs(metrics.retrieval.externalMemory.recall.avgMs)}
                </span>
                <span>{t('botTelemetry.manualInvalidates')}</span>
                <span className="text-right font-medium text-foreground">
                  {metrics.memory.userManualInvalidates}
                </span>
              </div>
            </div>
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
