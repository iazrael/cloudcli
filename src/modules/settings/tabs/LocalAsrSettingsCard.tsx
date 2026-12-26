import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, CircleAlert, Download, FolderInput, Info, Loader2, Mic, Pause, RotateCw, Trash2, X } from 'lucide-react';

import SettingsCard from '@/modules/settings/SettingsCard';
import { api } from '@/shared/api';
import { notifyAsrModelChanged, useAsrModel } from '@/shared/hooks/useAsrModel';
import type { AsrModelStatus } from '@/shared/types';
import { Button, useConfirmDialog } from '@/shared/ui';
import { cn } from '@/shared/utils';

type ModelAction = 'enable' | 'retry' | 'import' | 'cancel' | 'disable' | 'remove' | 'enable-punctuation' | 'disable-punctuation';
const stateAppearance = {
  disabled: { icon: Mic, color: 'bg-muted text-muted-foreground' },
  missing: { icon: Download, color: 'bg-muted text-muted-foreground' },
  downloading: { icon: Download, color: 'bg-primary/10 text-primary' },
  warming: { icon: Loader2, color: 'bg-primary/10 text-primary' },
  ready: { icon: Check, color: 'bg-teal-500/10 text-teal-700 dark:text-teal-300' },
  error: { icon: CircleAlert, color: 'bg-destructive/10 text-destructive' },
  unsupported: { icon: Info, color: 'bg-muted text-muted-foreground' },
} satisfies Record<AsrModelStatus['status'], {icon: typeof Mic; color: string}>;

function sizeMiB(bytes: number): string {
  return (bytes / 1048576).toFixed(1);
}

/** VoiceSettingsTab's local-only model control; all capability and progress data come from the authenticated host. */
export default function LocalAsrSettingsCard() {
  const { t } = useTranslation('settings');
  const secureOrigin = Boolean(globalThis.isSecureContext);
  const model = useAsrModel(secureOrigin, secureOrigin);
  // Serialize local mutation clicks until the host has acknowledged the action.
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  // An explicit UI selection does not activate/download anything until confirmed.
  const [selectedId, setSelectedId] = useState<string>();
  // Only user-relevant errors are exposed, never raw native exceptions or paths.
  const [error, setError] = useState<'origin-required' | 'owner-required' | 'busy' | 'generic' | null>(null);
  // Match the existing nested Settings modal layer; do not change default Dialog z-index.
  const { confirm, dialog } = useConfirmDialog({
    wrapperClassName: 'z-[10000]',
    contentClassName: 'w-[calc(100%-2rem)]',
    escapeLayer: true,
  });

  const selected = model?.catalog?.find((option) => option.modelId === selectedId);
  const target = model?.pendingModel ?? selected ?? model;
  const different = !!target && target.modelId !== model?.modelId;
  const action = async (name: ModelAction) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await api.voice.asrModelAction(name, ['enable', 'retry', 'import', 'remove'].includes(name) ? target?.modelId : undefined);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as {error?: string} | null;
        const code = body?.error;
        setError(code === 'origin-required' || code === 'owner-required' || code === 'busy' ? code : 'generic');
      }
    } catch {
      setError('generic');
    } finally {
      actionLock.current = false;
      setBusy(false);
      notifyAsrModelChanged();
    }
  };
  const remove = async () => {
    if (await confirm({
      title: t('voiceSettings.asrConfirmRemove'),
      description: t('voiceSettings.asrConfirmRemoveDescription', { model: target?.label ?? target?.modelId }),
      confirmLabel: t('voiceSettings.asrAction.remove'),
      danger: true,
    })) await action('remove');
  };

  const status = model?.status;
  const appearance = status ? stateAppearance[status] : stateAppearance.unsupported;
  const StateIcon = appearance.icon;
  const available = status === 'disabled' || status === 'missing';
  const active = status === 'downloading' || status === 'warming';
  const detailActions = available || status === 'error' || (status === 'ready' && different);
  const totalValue = active ? model?.transferBytes ?? target?.downloadBytes ?? target?.totalBytes : target?.downloadBytes ?? target?.totalBytes;
  const total = totalValue && Number.isFinite(totalValue) && totalValue > 0 ? totalValue : null;
  const bytes = model && Number.isFinite(model.bytes) && model.bytes >= 0 ? model.bytes : null;
  const percentage = total !== null && bytes !== null ? Math.min(100, Math.floor(bytes / total * 100)) : null;
  const safeSource = target?.source && /^https:\/\//i.test(target.source) ? target.source : null;
  const modelSize = total !== null ? `${sizeMiB(total)} MiB` : t('voiceSettings.asrUnknownSize');
  const statusText = status ? t('voiceSettings.asrState.' + status) : t('voiceSettings.asrUnavailableShort');
  return (
    <section aria-labelledby="asr-settings-title" className="space-y-3">
      <h3 id="asr-settings-title" className="text-base font-semibold">{t('voiceSettings.asrTitle')}</h3>
      <SettingsCard className="overflow-hidden">
        <div className="space-y-4 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-teal-600/10 text-teal-700 dark:text-teal-300">
                <Mic size={23} strokeWidth={1.7} aria-hidden="true"/>
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold">{t('voiceSettings.asrLocalRecognition')}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('voiceSettings.asrLanguages')}</p>
              </div>
            </div>
            <span role="status" className={cn('flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-medium', appearance.color)}>
              <StateIcon size={13} aria-hidden="true" className={status === 'warming' ? 'motion-safe:animate-spin' : undefined}/>
              {statusText}
            </span>
          </div>

          {model?.catalog && status !== 'unsupported' && (
            <div className="space-y-1.5">
              <label htmlFor="asr-model-choice" className="text-xs font-medium text-muted-foreground">{t('voiceSettings.asrModel')}</label>
              <select id="asr-model-choice" className="min-h-10 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground" value={target?.modelId ?? model.modelId} disabled={busy || active || model.active} onChange={(event) => setSelectedId(event.target.value)}>
                {model.catalog.map(option => <option key={option.modelId} value={option.modelId}>{option.label} · {t('voiceSettings.asrDownloadSize', { size: sizeMiB(option.downloadBytes) })}</option>)}
              </select>
              {(status === 'ready' || active) && different && <p className="text-xs text-muted-foreground">{t('voiceSettings.asrCurrentModel', { model: model.label ?? model.modelId })}</p>}
            </div>
          )}
          {available && (
            <div className="space-y-1 rounded-lg border border-border/70 bg-background/60 px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm text-muted-foreground">{t('voiceSettings.asrFirstDownload')}</span>
                <span className="shrink-0 text-base font-semibold tabular-nums">{total !== null ? sizeMiB(total) : modelSize} {total !== null && <span className="text-xs font-medium text-muted-foreground">MiB</span>}</span>
              </div>
              <p className="text-xs text-muted-foreground">{t('voiceSettings.asrReuseCache')}</p>
            </div>
          )}
          {status === 'downloading' && (
            <div className="space-y-2.5 rounded-lg border border-border/70 bg-background/60 px-3 py-3">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <span className="text-2xl font-semibold tabular-nums leading-none tracking-tight">
                  {percentage !== null ? <>{percentage}<span className="text-base font-medium">%</span></> : <span className="text-sm">{statusText}</span>}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {bytes !== null ? `${sizeMiB(bytes)} / ${total !== null ? sizeMiB(total) : '—'} MiB` : modelSize}
                </span>
              </div>
              <div role="progressbar" aria-label={t('voiceSettings.asrProgress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage ?? undefined} className="h-2 overflow-hidden rounded-full bg-muted">
                {percentage !== null
                  ? <div className="h-full rounded-full bg-teal-600 motion-safe:transition-[width] motion-safe:duration-300 dark:bg-teal-400" style={{width:`${percentage}%`}}/>
                  : <div className="h-full w-1/3 rounded-full bg-teal-600 motion-safe:animate-pulse dark:bg-teal-400"/>}
              </div>
              {percentage === 100 && <p className="text-xs text-muted-foreground">{t('voiceSettings.asrVerifying')}</p>}
            </div>
          )}
          {status === 'warming' && <p className="rounded-lg border border-border/70 bg-background/60 p-3 text-sm text-muted-foreground">{t('voiceSettings.asrWarming')}</p>}
          {status === 'ready' && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-3">
              <span className="flex items-center gap-2 text-sm font-medium text-teal-700 dark:text-teal-300"><Check size={15} aria-hidden="true"/>{t('voiceSettings.asrReadyHint')}</span>
              <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{model ? t('voiceSettings.asrInstalledSize', { size: sizeMiB(model.totalBytes) }) : modelSize}</span>
            </div>
          )}
          {model?.punctuation && status !== 'unsupported' && (
            <div className="space-y-1.5 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{t('voiceSettings.asrPunctuationTitle')}</p>
                  <p className="text-xs text-muted-foreground">
                    {model.punctuation.status === 'downloading'
                      ? t('voiceSettings.asrPunctuationDownloading', {
                        progress: model.punctuation.downloadBytes > 0
                          ? Math.min(100, Math.floor((model.punctuation.bytes / model.punctuation.downloadBytes) * 100))
                          : 0,
                      })
                      : model.punctuation.status === 'warming'
                        ? t('voiceSettings.asrPunctuationWarming')
                        : t('voiceSettings.asrPunctuationDesc', { size: sizeMiB(model.punctuation.downloadBytes) })}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label={t('voiceSettings.asrPunctuationTitle')}
                  aria-checked={model.punctuation.enabled}
                  disabled={busy || active || Boolean(model.active) || model.punctuation.status === 'downloading' || model.punctuation.status === 'warming'}
                  onClick={() => void action(model.punctuation?.enabled ? 'disable-punctuation' : 'enable-punctuation')}
                  className={cn(
                    'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50',
                    model.punctuation.enabled ? 'bg-teal-600 dark:bg-teal-500' : 'bg-muted',
                  )}
                >
                  <span className={cn(
                    'pointer-events-none inline-block size-5 transform rounded-full bg-white shadow transition-transform',
                    model.punctuation.enabled ? 'translate-x-5' : 'translate-x-0.5',
                  )}/>
                </button>
              </div>
              {model.punctuation.status === 'error' && (
                <p role="alert" className="text-xs text-destructive">{t('voiceSettings.asrPunctuationError')}</p>
              )}
            </div>
          )}
          {status === 'error' && <p className="text-sm text-destructive">{t('voiceSettings.asrErrorHint')}</p>}
          {!secureOrigin && <p className="text-sm text-muted-foreground">{t('voiceSettings.asrHttpsRequired')}</p>}
          {secureOrigin && !model && <p className="text-sm text-muted-foreground">{t('voiceSettings.asrUnavailable')}</p>}
          {status === 'unsupported' && <p className="text-sm text-muted-foreground">
            {t(model?.error === 'unsupported-platform' ? 'voiceSettings.asrUnsupportedPlatform' : model?.error === 'native-addon-missing' ? 'voiceSettings.asrNativeUnavailable' : 'voiceSettings.asrUnavailable')}
          </p>}
          {error && <p role="alert" className="text-sm text-destructive">{t(
            error === 'origin-required'
              ? 'voiceSettings.asrOriginRequired'
              : error === 'owner-required'
                ? 'voiceSettings.asrOwnerRequired'
                : error === 'busy'
                  ? 'voiceSettings.asrBusy'
                  : 'voiceSettings.asrError',
          )}</p>}
          {model?.error && status !== 'unsupported' && <p role="alert" className="text-sm text-destructive">{t(status === 'ready' ? 'voiceSettings.asrSwitchFailed' : 'voiceSettings.asrError')}</p>}
          {available && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy} onClick={() => void action('enable')}><Download/>{t('voiceSettings.asrAction.enable')}</Button>}
          {status === 'error' && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy} onClick={() => void action('retry')}><RotateCw/>{t('voiceSettings.asrAction.retry')}</Button>}
          {active && <Button type="button" size="lg" variant="outline" className="w-full rounded-lg" disabled={busy} onClick={() => void action('cancel')}><X/>{t(status === 'warming' ? 'voiceSettings.asrAction.cancelWarmup' : 'voiceSettings.asrAction.cancel')}</Button>}
          {status === 'ready' && different && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy || model?.active} onClick={() => void action('enable')}><Download/>{t('voiceSettings.asrSwitch')}</Button>}
          {status === 'ready' && <Button type="button" size="lg" variant="outline" className="w-full rounded-lg border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive active:text-destructive" disabled={busy} onClick={() => void action('disable')}><Pause/>{t('voiceSettings.asrAction.disable')}</Button>}
        </div>
        {model && (
          <details className="group border-t border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-2"><Info size={15} aria-hidden="true"/>{t('voiceSettings.asrMore')}</span>
              <ChevronDown size={16} className="transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true"/>
            </summary>
            <div className="space-y-3 border-t border-border p-4">
              <dl className="space-y-2 text-xs text-muted-foreground">
                <div><dt className="font-medium text-foreground">{t('voiceSettings.asrModel')}</dt><dd className="break-all">{target?.modelId}</dd></div>
                <div className="flex flex-wrap gap-2"><div><dt className="sr-only">{t('voiceSettings.asrLicense')}</dt><dd>{model.license}</dd></div><div><dt className="sr-only">{t('voiceSettings.asrRevision')}</dt><dd title={target?.revision}>{target?.revision?.slice(0, 12)}</dd></div></div>
                <div><dt className="font-medium text-foreground">{t('voiceSettings.asrSource')}</dt><dd className="break-all">{safeSource ? <a href={safeSource} target="_blank" rel="noreferrer" className="text-primary underline">{target?.source}</a> : target?.source}</dd></div>
              </dl>
              {detailActions && (
                <div className="grid gap-2">
                  <Button type="button" variant="outline" size="lg" className="justify-start" disabled={busy} onClick={() => void action('import')}><FolderInput/>{t('voiceSettings.asrAction.import')}</Button>
                  {target?.importDirectory && <p className="break-all text-xs text-muted-foreground">{t('voiceSettings.asrImportPath')} {target.importDirectory}</p>}
                  {status === 'error' && <Button type="button" variant="outline" size="lg" className="justify-start border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive active:text-destructive" disabled={busy} onClick={() => void action('disable')}><Pause/>{t('voiceSettings.asrAction.disable')}</Button>}
                  <Button type="button" variant="ghost" size="lg" className="justify-start text-destructive" disabled={busy} onClick={() => void remove()}><Trash2/>{t('voiceSettings.asrAction.remove')}</Button>
                </div>
              )}
            </div>
          </details>
        )}
      </SettingsCard>
      <p className="px-1 text-xs text-muted-foreground">{t('voiceSettings.asrDescription')}</p>
      {dialog}
    </section>
  );
}
