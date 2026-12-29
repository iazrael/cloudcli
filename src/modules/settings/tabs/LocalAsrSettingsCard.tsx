import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Mic } from 'lucide-react';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api } from '@/shared/api';
import { notifyAsrModelChanged, useAsrModel } from '@/shared/hooks/useAsrModel';
import type { AsrModelStatus } from '@/shared/types';
import { useConfirmDialog } from '@/shared/ui';
import { sizeMiB } from '@/shared/utils';
import { VoiceModelHeader, VoiceModelSelect, VoiceModelProgress, VoiceModelActions, VoiceModelMore } from '@/modules/settings/tabs/LocalVoiceModel';

type ModelAction = 'enable' | 'retry' | 'import' | 'cancel' | 'disable' | 'remove' | 'enable-punctuation' | 'disable-punctuation';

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
  // Keeps setup controls expanded after toggling on without starting a download automatically.
  const [expanded, setExpanded] = useState(false);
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
    let nextStatus: AsrModelStatus | undefined;
    try {
      const response = await api.voice.asrModelAction(name, ['enable', 'retry', 'import', 'remove'].includes(name) ? target?.modelId : undefined);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as {error?: string} | null;
        const code = body?.error;
        setError(code === 'origin-required' || code === 'owner-required' || code === 'busy' ? code : 'generic');
      } else {
        const body = await response.json().catch(() => null) as AsrModelStatus | null;
        if (body && typeof body.status === 'string' && typeof body.modelId === 'string') {
          nextStatus = body;
        }
        if (name === 'disable' || name === 'cancel' || name === 'remove') {
          setExpanded(false);
        }
      }
    } catch {
      setError('generic');
    } finally {
      actionLock.current = false;
      // Apply the returned host state before releasing busy so controls do not flash back to idle.
      notifyAsrModelChanged(nextStatus);
      setBusy(false);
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
  const hostActive = status === 'downloading' || status === 'warming' || status === 'ready' || status === 'error' || status === 'missing';
  const toggleChecked = hostActive || (status === 'disabled' && expanded);
  const available = status === 'disabled' || status === 'missing';
  const active = status === 'downloading' || status === 'warming';
  const detailActions = available || status === 'error' || (status === 'ready' && different);
  const totalValue = active ? model?.transferBytes ?? target?.downloadBytes ?? target?.totalBytes : target?.downloadBytes ?? target?.totalBytes;
  const total = totalValue && Number.isFinite(totalValue) && totalValue > 0 ? totalValue : null;
  const bytes = model && Number.isFinite(model.bytes) && model.bytes >= 0 ? model.bytes : null;
  const modelSize = total !== null ? `${sizeMiB(total)} MiB` : t('voiceSettings.asrUnknownSize');
  const statusText = status ? t('voiceSettings.asrState.' + status) : t('voiceSettings.asrUnavailableShort');
  const activeSwitchInProgress = active && different;
  const liveModelLabel = activeSwitchInProgress || status === 'ready' || status === 'error'
    ? (model?.label ?? null)
    : active
      ? (target?.label ?? model?.label ?? null)
      : null;
  const showHeaderModel = Boolean(model && (status === 'ready' || status === 'error' || active));
  const handleToggle = (next: boolean) => {
    if (next) {
      // Only warm up immediately when the selected model is already cached; never auto-download.
      if (target?.cached) {
        void action('enable');
        return;
      }
      setExpanded(true);
      return;
    }
    setExpanded(false);
    if (active) void action('cancel');
    else if (status === 'ready' || status === 'error' || status === 'missing') void action('disable');
  };
  return (
    <section aria-labelledby="asr-settings-title" className="space-y-3">
      <h3 id="asr-settings-title" className="text-base font-semibold">{t('voiceSettings.asrTitle')}</h3>
      <SettingsCard>
        <div className="space-y-4 p-4">
          <VoiceModelHeader Icon={Mic} title={t('voiceSettings.asrLocalRecognition')} status={status} showHeaderModel={showHeaderModel} active={active} activeSwitchInProgress={activeSwitchInProgress} liveModelLabel={liveModelLabel} statusText={statusText}>
            <SettingsToggle checked={toggleChecked} onChange={handleToggle} ariaLabel={t('voiceSettings.asrTitle')} disabled={busy || !secureOrigin || !model || status === 'unsupported'}/>
          </VoiceModelHeader>

          {!secureOrigin && <p className="text-sm text-muted-foreground">{t('voiceSettings.asrHttpsRequired')}</p>}
          {secureOrigin && !model && <p className="text-sm text-muted-foreground">{t('voiceSettings.asrUnavailable')}</p>}
          {status === 'unsupported' && <p className="text-sm text-muted-foreground">
            {t(model?.error === 'unsupported-platform' ? 'voiceSettings.asrUnsupportedPlatform' : model?.error === 'native-addon-missing' ? 'voiceSettings.asrNativeUnavailable' : 'voiceSettings.asrUnavailable')}
          </p>}

          {toggleChecked && (
            <>
              {model?.catalog && (
                <div className="space-y-1.5">
                  <label id="asr-model-choice-label" htmlFor="asr-model-choice" className="text-xs font-medium text-muted-foreground">{t('voiceSettings.asrModel')}</label>
                  <VoiceModelSelect
                    id="asr-model-choice"
                    labelId="asr-model-choice-label"
                    options={model.catalog}
                    value={target?.modelId ?? model.modelId}
                    activeModelId={model.modelId}
                    activeStatus={status}
                    activeSwitchInProgress={activeSwitchInProgress}
                    disabled={busy || active || Boolean(model.active)}
                    onChange={(nextId) => setSelectedId(nextId)}
                  />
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
              <VoiceModelProgress status={status} bytes={bytes} total={total}/>
              {status === 'error' && <p className="text-sm text-destructive">{t('voiceSettings.asrErrorHint')}</p>}
            </>
          )}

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

          {toggleChecked && (
            <>
              <VoiceModelActions available={available} status={status} different={different} target={target} busy={busy} modelBusy={model?.active} active={active} action={action}/>
              {model?.punctuation && (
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
                    <SettingsToggle
                      checked={model.punctuation.enabled}
                      onChange={() => void action(model.punctuation?.enabled ? 'disable-punctuation' : 'enable-punctuation')}
                      ariaLabel={t('voiceSettings.asrPunctuationTitle')}
                      disabled={busy || active || Boolean(model.active) || model.punctuation.status === 'downloading' || model.punctuation.status === 'warming'}
                    />
                  </div>
                  {model.punctuation.status === 'error' && (
                    <p role="alert" className="text-xs text-destructive">{t('voiceSettings.asrPunctuationError')}</p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
        {model && toggleChecked && (
          <VoiceModelMore target={target} license={model.license} allowImport={detailActions} allowRemove={detailActions} busy={busy} action={action} remove={remove}/>
        )}
      </SettingsCard>
      <p className="px-1 text-xs text-muted-foreground">{t('voiceSettings.asrDescription')}</p>
      {dialog}
    </section>
  );
}
