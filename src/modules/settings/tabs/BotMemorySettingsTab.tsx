import { useEffect, useState } from 'react';
import { CheckCircle2, Cpu, Database, Info, Loader2, RefreshCw, RotateCcw, Sparkles, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import SettingsToggle from '@/modules/settings/SettingsToggle';
import { BotConsolidationSettingsSection } from '@/modules/settings/tabs/BotConsolidationSettingsSection';
import { BotExternalMemorySection } from '@/modules/settings/tabs/BotExternalMemorySection';
import { api, readApiPayload } from '@/shared/api';
import type {
  BotEmbeddingSettingsView,
  FetchBotEmbeddingModelsResult,
  TestBotEmbeddingResult,
} from '@/shared/types';
import { Button, HelpTip } from '@/shared/ui';
import { cn } from '@/shared/utils';

const LOCAL_LOOPBACK = '127.0.0.1';
const OMLX_PRESET = {
  endpointUrl: `http://${LOCAL_LOOPBACK}:8000/v1/embeddings`,
  model: 'bge-m3-mlx-8bit',
  minVectorCosine: '0.42',
  timeoutMs: '8000',
};
const OLLAMA_PRESET = {
  endpointUrl: `http://${LOCAL_LOOPBACK}:11434/v1/embeddings`,
  model: 'bge-m3',
  minVectorCosine: '0.35',
  timeoutMs: '8000',
};

type BotsSettingsSubTab = 'models' | 'retrieval';

/** Rendered by Settings for the "bots" tab, split into Background Models and Retrieval & Knowledge sub-tabs. */
export function BotMemorySettingsTab() {
  const { t } = useTranslation('settings');

  // Active sub-tab inside the global Bots settings page (`models` vs `retrieval`).
  const [subTab, setSubTab] = useState<BotsSettingsSubTab>('models');
  // Persisted/effective server view from `/api/bots/settings/embedding`, needed to show source badges and API key state.
  const [serverSettings, setServerSettings] = useState<BotEmbeddingSettingsView | null>(null);
  // Tracks initial load spinner while fetching current embedding settings.
  const [isLoading, setIsLoading] = useState(true);
  // Draft toggle state for enabling or disabling semantic vector recall before saving.
  const [enabled, setEnabled] = useState(false);
  // Draft HTTP(S) endpoint URL edited in the form.
  const [endpointUrl, setEndpointUrl] = useState('');
  // Draft embedding model identifier edited or picked from `/v1/models`.
  const [model, setModel] = useState('');
  // Draft API key input (empty means keep stored key unless clearApiKey is clicked).
  const [apiKeyInput, setApiKeyInput] = useState('');
  // Explicit flag marking that the user wants to remove the previously persisted API key on save.
  const [clearApiKey, setClearApiKey] = useState(false);
  // Draft minimum cosine similarity string so intermediate decimal typing is preserved cleanly.
  const [minCosineDraft, setMinCosineDraft] = useState('0.3');
  // Draft request timeout string in milliseconds for numeric input validation.
  const [timeoutMsDraft, setTimeoutMsDraft] = useState('8000');
  // Disables save/reset buttons while a PUT or DELETE request is in flight.
  const [isSaving, setIsSaving] = useState(false);
  // Disables the connectivity probe button while `/test` is running.
  const [isTesting, setIsTesting] = useState(false);
  // Disables the model discovery button while `/models` is running.
  const [isFetchingModels, setIsFetchingModels] = useState(false);
  // Optional list of discovered models returned by `/v1/models` for quick selection.
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  // Result banner from the most recent connectivity test probe.
  const [testResult, setTestResult] = useState<TestBotEmbeddingResult | null>(null);
  // Error or confirmation notice for load/save/reset/models operations.
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const applyServerView = (view: BotEmbeddingSettingsView) => {
    setServerSettings(view);
    setEnabled(view.enabled);
    setEndpointUrl(view.endpointUrl);
    setModel(view.model);
    setMinCosineDraft(String(view.minVectorCosine));
    setTimeoutMsDraft(String(view.timeoutMs));
    setApiKeyInput('');
    setClearApiKey(false);
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.bots.getEmbeddingSettings();
        const data = await readApiPayload<{ settings: BotEmbeddingSettingsView }>(
          response,
          t('botMemory.loadError'),
        );
        if (!cancelled) {
          applyServerView(data.settings);
        }
      } catch (error) {
        if (!cancelled) {
          setNotice({
            kind: 'error',
            text: error instanceof Error ? error.message : t('botMemory.loadError'),
          });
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

  const applyPreset = (preset: typeof OMLX_PRESET) => {
    setEnabled(true);
    setEndpointUrl(preset.endpointUrl);
    setModel(preset.model);
    setMinCosineDraft(preset.minVectorCosine);
    setTimeoutMsDraft(preset.timeoutMs);
    setTestResult(null);
    setNotice(null);
  };

  const handleFetchModels = async () => {
    const trimmedUrl = endpointUrl.trim();
    if (!trimmedUrl) {
      setNotice({ kind: 'error', text: t('botMemory.endpointRequired') });
      return;
    }
    setIsFetchingModels(true);
    setNotice(null);
    try {
      const parsedTimeout = Number(timeoutMsDraft);
      const response = await api.bots.fetchEmbeddingModels({
        endpointUrl: trimmedUrl,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        useStoredApiKey: !clearApiKey,
        ...(Number.isFinite(parsedTimeout) && parsedTimeout >= 1000 ? { timeoutMs: Math.round(parsedTimeout) } : {}),
      });
      const data = await readApiPayload<FetchBotEmbeddingModelsResult>(
        response,
        t('botMemory.fetchModelsError'),
      );
      setDiscoveredModels(data.models);
      if (data.models.length === 0) {
        setNotice({ kind: 'error', text: t('botMemory.noModelsFound') });
      }
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botMemory.fetchModelsError'),
      });
    } finally {
      setIsFetchingModels(false);
    }
  };

  const handleTest = async () => {
    const trimmedUrl = endpointUrl.trim();
    const trimmedModel = model.trim();
    if (!trimmedUrl || !trimmedModel) {
      setNotice({ kind: 'error', text: t('botMemory.urlAndModelRequired') });
      return;
    }
    setIsTesting(true);
    setTestResult(null);
    setNotice(null);
    try {
      const parsedTimeout = Number(timeoutMsDraft);
      const response = await api.bots.testEmbeddingSettings({
        endpointUrl: trimmedUrl,
        model: trimmedModel,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        useStoredApiKey: !clearApiKey,
        ...(Number.isFinite(parsedTimeout) && parsedTimeout >= 1000 ? { timeoutMs: Math.round(parsedTimeout) } : {}),
      });
      const data = await readApiPayload<{ result: TestBotEmbeddingResult }>(
        response,
        t('botMemory.testFailed'),
      );
      setTestResult(data.result);
    } catch (error) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        model: trimmedModel,
        error: error instanceof Error ? error.message : t('botMemory.testFailed'),
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = async () => {
    const trimmedUrl = endpointUrl.trim();
    const trimmedModel = model.trim();
    if (enabled && (!trimmedUrl || !trimmedModel)) {
      setNotice({ kind: 'error', text: t('botMemory.urlAndModelRequired') });
      return;
    }
    const minVectorCosine = Number(minCosineDraft);
    if (!Number.isFinite(minVectorCosine) || minVectorCosine < 0 || minVectorCosine > 1) {
      setNotice({ kind: 'error', text: t('botMemory.invalidMinCosine') });
      return;
    }
    const timeoutMs = Number(timeoutMsDraft);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
      setNotice({ kind: 'error', text: t('botMemory.invalidTimeout') });
      return;
    }

    setIsSaving(true);
    setNotice(null);
    try {
      const response = await api.bots.updateEmbeddingSettings({
        enabled,
        endpointUrl: trimmedUrl,
        model: trimmedModel,
        minVectorCosine,
        timeoutMs: Math.round(timeoutMs),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
      });
      const data = await readApiPayload<{ settings: BotEmbeddingSettingsView }>(
        response,
        t('botMemory.saveError'),
      );
      applyServerView(data.settings);
      setNotice({ kind: 'success', text: t('botMemory.saveSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botMemory.saveError'),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetToEnv = async () => {
    setIsSaving(true);
    setNotice(null);
    setTestResult(null);
    try {
      const response = await api.bots.resetEmbeddingSettings();
      const data = await readApiPayload<{ settings: BotEmbeddingSettingsView }>(
        response,
        t('botMemory.resetError'),
      );
      applyServerView(data.settings);
      setNotice({ kind: 'success', text: t('botMemory.resetSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botMemory.resetError'),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const sourceLabel = serverSettings?.source === 'env'
    ? t('botMemory.sourceEnv')
    : serverSettings?.source === 'ui'
      ? t('botMemory.sourceUi')
      : serverSettings?.source === 'disabled'
        ? t('botMemory.sourceDisabled')
        : t('botMemory.sourceNone');

  return (
    <div className="space-y-6 text-sm">
      <div
        role="tablist"
        aria-label={t('tabs.bots')}
        className="inline-flex rounded-lg border border-border bg-muted/40 p-1"
      >
        {(
          [
            { key: 'models', label: t('botsSubTabs.models'), Icon: Cpu },
            { key: 'retrieval', label: t('botsSubTabs.retrieval'), Icon: Database },
          ] as const
        ).map(({ key, label, Icon }) => {
          const selected = subTab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setSubTab(key)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                selected
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {subTab === 'models' ? (
        <div className="space-y-4">
          <BotConsolidationSettingsSection />
          <div className="flex items-start gap-2 rounded-lg border border-border/75 bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-primary" />
            <span>{t('botsSubTabs.perBotAutomationHint')}</span>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {isLoading ? (
            <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t('botMemory.loading')}</span>
            </div>
          ) : (
          <section
            className={cn(
              'rounded-xl border transition-colors duration-200',
              enabled
                ? 'border-primary/35 bg-primary/[0.02] dark:border-primary/30 dark:bg-primary/[0.05]'
                : 'border-border/75 bg-card',
            )}
          >
            <div className="divide-y divide-border/60">
              {/* Header with icon badge, help tip, and switch */}
              <div className="flex items-center justify-between gap-3 p-4">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={cn(
                      'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors',
                      enabled
                        ? 'border-primary/30 bg-primary/12 text-primary'
                        : 'border-border/60 bg-muted/60 text-muted-foreground',
                    )}
                  >
                    <Sparkles className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <h3 className="truncate text-sm font-semibold text-foreground">
                        {t('botMemory.sectionTitle')}
                      </h3>
                      <HelpTip content={`${t('botMemory.sectionDescription')} ${t('botMemory.hotReloadNote')}`} />
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          enabled ? 'bg-emerald-500' : 'bg-muted-foreground/50',
                        )}
                      />
                      <span className="truncate">{sourceLabel}</span>
                    </div>
                  </div>
                </div>
                <SettingsToggle
                  ariaLabel={t('botMemory.enableLabel')}
                  checked={enabled}
                  disabled={isSaving}
                  onChange={setEnabled}
                />
              </div>

              {/* Quick presets strip (always reachable for one-click enable) */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/15 px-4 py-2.5">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t('botMemory.presetsLabel')}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isSaving}
                    onClick={() => applyPreset(OMLX_PRESET)}
                    className="h-7 rounded-lg px-2.5 text-xs"
                  >
                    {t('botMemory.presetOmlx')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isSaving}
                    onClick={() => applyPreset(OLLAMA_PRESET)}
                    className="h-7 rounded-lg px-2.5 text-xs"
                  >
                    {t('botMemory.presetOllama')}
                  </Button>
                </div>
              </div>

              {enabled && (
                <div className="space-y-3.5 p-4">
                  {/* Endpoint URL */}
                  <div className="space-y-1.5">
                    <label htmlFor="bot-embedding-url" className="block text-xs font-medium text-foreground">
                      {t('botMemory.endpointUrlLabel')}
                    </label>
                    <input
                      id="bot-embedding-url"
                      type="url"
                      value={endpointUrl}
                      onChange={(event) => setEndpointUrl(event.target.value)}
                      placeholder={OMLX_PRESET.endpointUrl}
                      disabled={isSaving}
                      className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary"
                    />
                  </div>

                  {/* Model name + discovery */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="bot-embedding-model" className="block text-xs font-medium text-foreground">
                        {t('botMemory.modelLabel')}
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isSaving || isFetchingModels || !endpointUrl.trim()}
                        onClick={() => void handleFetchModels()}
                        className="h-7 gap-1 px-2 text-xs"
                      >
                        {isFetchingModels ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        {t('botMemory.fetchModels')}
                      </Button>
                    </div>
                    <input
                      id="bot-embedding-model"
                      type="text"
                      value={model}
                      onChange={(event) => setModel(event.target.value)}
                      placeholder={OMLX_PRESET.model}
                      disabled={isSaving}
                      className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary"
                    />
                    {discoveredModels.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {discoveredModels.map((item) => (
                          <button
                            key={item}
                            type="button"
                            onClick={() => setModel(item)}
                            className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                              model === item
                                ? 'border-primary bg-primary/10 text-primary'
                                : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
                            }`}
                          >
                            {item}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Optional API Key */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="bot-embedding-apikey" className="block text-xs font-medium text-foreground">
                        {t('botMemory.apiKeyLabel')}
                      </label>
                      {serverSettings?.hasApiKey && !clearApiKey && (
                        <button
                          type="button"
                          disabled={isSaving}
                          onClick={() => {
                            setClearApiKey(true);
                            setApiKeyInput('');
                          }}
                          className="text-xs text-muted-foreground underline hover:text-destructive"
                        >
                          {t('botMemory.clearApiKey')}
                        </button>
                      )}
                    </div>
                    <input
                      id="bot-embedding-apikey"
                      type="password"
                      autoComplete="off"
                      value={apiKeyInput}
                      onChange={(event) => {
                        setApiKeyInput(event.target.value);
                        if (event.target.value) {
                          setClearApiKey(false);
                        }
                      }}
                      placeholder={
                        serverSettings?.hasApiKey && !clearApiKey
                          ? t('botMemory.apiKeyStoredPlaceholder', { preview: serverSettings.apiKeyPreview })
                          : t('botMemory.apiKeyPlaceholder')
                      }
                      disabled={isSaving}
                      className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary"
                    />
                    {clearApiKey && (
                      <p className="text-xs text-amber-600 dark:text-amber-400">
                        {t('botMemory.apiKeyWillClear')}
                      </p>
                    )}
                  </div>

                  {/* Min Cosine & Timeout */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5">
                        <label htmlFor="bot-embedding-cosine" className="block text-xs font-medium text-foreground">
                          {t('botMemory.minCosineLabel')}
                        </label>
                        <HelpTip content={t('botMemory.minCosineHint')} />
                      </div>
                      <input
                        id="bot-embedding-cosine"
                        type="number"
                        min={0}
                        max={1}
                        step={0.01}
                        value={minCosineDraft}
                        onChange={(event) => setMinCosineDraft(event.target.value)}
                        disabled={isSaving}
                        className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm tabular-nums text-foreground outline-none focus:border-primary"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5">
                        <label htmlFor="bot-embedding-timeout" className="block text-xs font-medium text-foreground">
                          {t('botMemory.timeoutLabel')}
                        </label>
                        <HelpTip content={t('botMemory.timeoutHint')} />
                      </div>
                      <input
                        id="bot-embedding-timeout"
                        type="number"
                        min={1000}
                        max={60000}
                        step={500}
                        value={timeoutMsDraft}
                        onChange={(event) => setTimeoutMsDraft(event.target.value)}
                        disabled={isSaving}
                        className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm tabular-nums text-foreground outline-none focus:border-primary"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Footer action bar + test/notice feedback */}
              <div className="space-y-2.5 bg-muted/20 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {enabled && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isSaving || isTesting}
                        onClick={() => void handleTest()}
                        className="h-8 gap-1.5 text-xs"
                      >
                        {isTesting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        {t('botMemory.testConnection')}
                      </Button>
                    )}
                    {(serverSettings?.source === 'ui' || serverSettings?.source === 'disabled') && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isSaving}
                        onClick={() => void handleResetToEnv()}
                        className="h-8 gap-1.5 text-xs text-muted-foreground"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        {t('botMemory.resetToEnv')}
                      </Button>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={isSaving}
                    onClick={() => void handleSave()}
                    className="h-8 gap-1.5 text-xs"
                  >
                    {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {t('botMemory.saveButton')}
                  </Button>
                </div>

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
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    )}
                    <span>
                      {testResult.ok
                        ? t('botMemory.testSuccess', {
                            dimensions: testResult.dimensions ?? 0,
                            latencyMs: testResult.latencyMs,
                          })
                        : t('botMemory.testErrorDetail', {
                            error: testResult.error || t('botMemory.testFailed'),
                          })}
                    </span>
                  </div>
                )}

                {notice && (
                  <p
                    role={notice.kind === 'error' ? 'alert' : 'status'}
                    className={`text-xs ${
                      notice.kind === 'error'
                        ? 'text-destructive'
                        : 'text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {notice.text}
                  </p>
                )}
              </div>
            </div>
          </section>
          )}
          <BotExternalMemorySection />
        </div>
      )}
    </div>
  );
}
