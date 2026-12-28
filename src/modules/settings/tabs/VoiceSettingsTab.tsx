import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Volume2, X } from 'lucide-react';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useVoiceConfig } from '@/modules/settings/hooks/useVoiceConfig';
import LocalAsrSettingsCard from '@/modules/settings/tabs/LocalAsrSettingsCard';
import { api } from '@/shared/api';
import { voicePlayer } from '@/shared/localSpeechPlayer';
import { Button, useConfirmDialog } from '@/shared/ui';
import { VOICE_CONFIG_SYNC_EVENT } from '@/shared/voiceConfig';

type Status = { phase: string; bytes: number; total: number };
/** Local voice models, with independent microphone and speaker controls. */
export default function VoiceSettingsTab() {
  const { t } = useTranslation('settings');
  const { config, update } = useVoiceConfig();
  const { confirm, dialog } = useConfirmDialog({
    wrapperClassName: 'z-[10000]',
    contentClassName: 'w-[calc(100%-2rem)]',
    escapeLayer: true,
  });
  const [model, setModel] = useState<Status | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const res = await api.voice.ttsStatus();
        if (!res.ok) throw Error();
        const value: Status = await res.json();
        if (active) {
          setModel(value);
          setError((previous) => (previous === 'asrUnavailable' ? '' : previous));
          timer = setTimeout(refresh, ['downloading', 'warming'].includes(value.phase) ? 600 : 5000);
        }
      } catch {
        if (active) {
          setError('asrUnavailable');
          timer = setTimeout(refresh, 5000);
        }
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    window.dispatchEvent(new Event(VOICE_CONFIG_SYNC_EVENT));
  }, [model?.phase]);
  const action = async (name: string) => {
    setBusy(true);
    setError('');
    try {
      const r = await api.voice.ttsAction(name);
      if (!r.ok) throw Error(r.status === 403 ? 'asrOwnerRequired' : 'asrError');
      setModel(await r.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'asrError');
    } finally {
      setBusy(false);
    }
  };
  const ready = model?.phase === 'ready',
    downloading = model?.phase === 'downloading' || model?.phase === 'warming';
  const sample = () => {
    voicePlayer.unlock();
    void voicePlayer.read(t('voiceSettings.reportSample')).then((ok) => {
      if (!ok) setError('asrError');
    });
  };
  return (
    <div className="space-y-8">
      <LocalAsrSettingsCard />
      <section className="space-y-3">
        <h3 className="text-base font-semibold">{t('voiceSettings.reportTitle')}</h3>
        <SettingsCard className="space-y-4 p-4">
          <div className="flex items-center gap-3">
            <Volume2 className="text-teal-500" />
            <div className="flex-1">
              <b>Kokoro v1.1</b>
              <p className="text-xs text-muted-foreground">FP32 · 347.9 MiB</p>
            </div>
            <span className="text-xs">{t('voiceSettings.asrState.' + (model?.phase ?? 'missing'))}</span>
          </div>
          {downloading && <progress className="w-full accent-teal-500" max={model.total} value={model.bytes} />}
          {!ready && (
            <Button
              disabled={!model || busy || model.phase === 'unsupported'}
              className="w-full"
              onClick={() => void action(downloading ? 'cancel' : 'download')}
            >
              {downloading ? <X /> : <Download />}
              {t(
                'voiceSettings.asrAction.' +
                  (downloading ? 'cancel' : model?.phase === 'error' ? 'retry' : 'enable'),
              )}
            </Button>
          )}
          {ready && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label={t('voiceSettings.reportVoice')}
                className="rounded border bg-background p-2"
                value={config.sid}
                onChange={(e) => update({ sid: Number(e.target.value) })}
              >
                {[3, 24, 58, 77].map((sid) => (
                  <option key={sid} value={sid}>
                    {t('voiceSettings.' + (sid < 50 ? 'reportFemale' : 'reportMale'))} · {sid}
                  </option>
                ))}
              </select>
              <Button variant="outline" onClick={sample}>
                {t('voiceSettings.reportPreview')}
              </Button>
            </div>
          )}
          <div className="flex items-center justify-between border-t pt-3">
            <label>{t('voiceSettings.reportAuto')}</label>
            <SettingsToggle
              checked={config.auto}
              onChange={(auto) => update({ auto })}
              ariaLabel={t('voiceSettings.reportAuto')}
            />
          </div>
          {model && !downloading && model.phase !== 'unsupported' && (
            <details className="border-t pt-2">
              <summary className="min-h-10 cursor-pointer text-sm text-muted-foreground">
                {t('voiceSettings.asrMore')}
              </summary>
              <div className="grid gap-2">
                {!ready && (
                  <Button disabled={busy} variant="outline" onClick={() => void action('import')}>
                    {t('voiceSettings.asrAction.import')}
                  </Button>
                )}
                {ready && (
                  <Button
                    disabled={busy}
                    variant="ghost"
                    className="text-destructive"
                    onClick={async () => {
                      if (
                        await confirm({
                          title: t('voiceSettings.asrConfirmRemove'),
                          description: t('voiceSettings.asrConfirmRemoveDescription', { model: 'Kokoro v1.1' }),
                          confirmLabel: t('voiceSettings.asrAction.remove'),
                          danger: true,
                        })
                      ) {
                        voicePlayer.stop();
                        await action('remove');
                      }
                    }}
                  >
                    {t('voiceSettings.asrAction.remove')}
                  </Button>
                )}
              </div>
            </details>
          )}
          {dialog}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {t('voiceSettings.' + error)}
            </p>
          )}
        </SettingsCard>
      </section>
    </div>
  );
}
