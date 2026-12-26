import { useEffect, useState } from 'react';
import { BookMarked, CheckCircle2, KeyRound, Loader2, PlugZap, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api, readApiPayload } from '@/shared/api';
import type {
  BotExternalMemoryStatusView,
  TestBotExternalMemoryResult,
} from '@/shared/types';
import { Button, HelpTip } from '@/shared/ui';

/**
 * Rendered inside `BotMemorySettingsTab`'s "Retrieval & Knowledge" sub-tab to surface
 * secret-masked QMD / HTTP external knowledge base status and run connectivity probes.
 */
export function BotExternalMemorySection() {
  const { t } = useTranslation('settings');

  // Read-only external knowledge base status fetched from `/api/bots/settings/external-memory`.
  const [status, setStatus] = useState<BotExternalMemoryStatusView | null>(null);
  // Tracks initial fetch state while reading server external memory configuration.
  const [isLoading, setIsLoading] = useState(true);
  // Disables the probe button while a live connectivity test is running.
  const [isTesting, setIsTesting] = useState(false);
  // Latest live connectivity test outcome banner.
  const [testResult, setTestResult] = useState<TestBotExternalMemoryResult | null>(null);
  // Error text if the status endpoint itself fails to load.
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.bots.getExternalMemoryStatus();
        const data = await readApiPayload<{ status: BotExternalMemoryStatusView }>(
          response,
          t('botExternalMemory.loadError'),
        );
        if (!cancelled) {
          setStatus(data.status);
          setLoadError(null);
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : t('botExternalMemory.loadError'));
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const handleTest = async () => {
    setIsTesting(true);
    setTestResult(null);
    try {
      const response = await api.bots.testExternalMemory();
      const data = await readApiPayload<{ result: TestBotExternalMemoryResult }>(
        response,
        t('botExternalMemory.testFailed'),
      );
      setTestResult(data.result);
    } catch (error) {
      setTestResult({
        ok: false,
        provider: 'none',
        latencyMs: 0,
        error: error instanceof Error ? error.message : t('botExternalMemory.testFailed'),
      });
    } finally {
      setIsTesting(false);
    }
  };

  const hasAnyConfigured = Boolean(status?.qmd.configured || status?.httpBridge.configured);

  return (
    <section className="rounded-xl border border-border/75 bg-card">
      <div className="divide-y divide-border/60">
        <div className="flex items-center justify-between gap-3 p-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                hasAnyConfigured
                  ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  : 'border-border/60 bg-muted/60 text-muted-foreground'
              }`}
            >
              <BookMarked className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-sm font-semibold text-foreground">
                  {t('botExternalMemory.sectionTitle')}
                </h3>
                <HelpTip content={`${t('botExternalMemory.sectionDescription')} ${t('botExternalMemory.envManagedNote')}`} />
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isTesting || !hasAnyConfigured}
            onClick={() => void handleTest()}
            className="h-8 shrink-0 gap-1.5 text-xs"
          >
            {isTesting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <PlugZap className="h-3.5 w-3.5" />
            )}
            {t('botExternalMemory.testButton')}
          </Button>
        </div>

        {isLoading ? (
          <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t('botExternalMemory.loading')}</span>
          </div>
        ) : loadError ? (
          <div className="p-4 text-xs text-destructive">{loadError}</div>
        ) : (
          <div className="space-y-3 p-4 text-xs">
            {/* QMD daemon status */}
            <div className="space-y-2 rounded-lg border border-border/70 bg-muted/15 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <span>{t('botExternalMemory.qmdTitle')}</span>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    status?.qmd.configured
                      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'bg-muted text-muted-foreground'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      status?.qmd.configured ? 'bg-emerald-500' : 'bg-muted-foreground/50'
                    }`}
                  />
                  {status?.qmd.configured
                    ? t('botExternalMemory.configuredBadge')
                    : t('botExternalMemory.notConfiguredBadge')}
                </span>
              </div>

              {status?.qmd.configured ? (
                <div className="space-y-1.5 text-muted-foreground">
                  <div className="truncate font-mono text-[11px] text-foreground">
                    {status.qmd.url}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span>
                      {t('botExternalMemory.searchModeLabel', { mode: status.qmd.searchMode })}
                    </span>
                    <span>·</span>
                    <span>
                      {t('botExternalMemory.timeoutLabel', { ms: status.qmd.timeoutMs })}
                    </span>
                    <span>·</span>
                    <span>
                      {t('botExternalMemory.discountLabel', { value: status.qmd.scoreDiscount })}
                    </span>
                    {status.qmd.hasApiKey && (
                      <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
                        <KeyRound className="h-2.5 w-2.5" />
                        {t('botExternalMemory.apiKeyConfigured')}
                      </span>
                    )}
                  </div>
                  {status.qmd.collections.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <span className="text-[11px]">{t('botExternalMemory.collectionsLabel')}</span>
                      {status.qmd.collections.map((collection) => (
                        <span
                          key={collection}
                          className="rounded-full border border-border bg-background px-2 py-0.5 font-mono text-[10px] text-foreground"
                        >
                          {collection}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-[11px] text-muted-foreground">{t('botExternalMemory.qmdHint')}</p>
              )}
            </div>

            {/* Generic HTTP Bridge status (only show detail card when configured) */}
            {status?.httpBridge.configured && (
              <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/15 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{t('botExternalMemory.httpBridgeTitle')}</span>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    {t('botExternalMemory.configuredBadge')}
                  </span>
                </div>
                <div className="truncate font-mono text-[11px] text-foreground">
                  {status.httpBridge.url}
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <span>{t('botExternalMemory.timeoutLabel', { ms: status.httpBridge.timeoutMs })}</span>
                  {status.httpBridge.hasApiKey && (
                    <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
                      <KeyRound className="h-2.5 w-2.5" />
                      {t('botExternalMemory.apiKeyConfigured')}
                    </span>
                  )}
                </div>
              </div>
            )}

            {testResult && (
              <div
                role="status"
                className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                  testResult.ok
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-destructive/40 bg-destructive/10 text-destructive'
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0" />
                ) : (
                  <XCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                )}
                <span>
                  {testResult.ok
                    ? t('botExternalMemory.testSuccess', {
                        provider: testResult.provider.toUpperCase(),
                        latencyMs: testResult.latencyMs,
                        hits: testResult.hitsCount ?? 0,
                      })
                    : t('botExternalMemory.testErrorDetail', {
                        error: testResult.error || t('botExternalMemory.testFailed'),
                      })}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
