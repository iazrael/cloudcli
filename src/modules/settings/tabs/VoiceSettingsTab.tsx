import {useState} from 'react';
import type { InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useUiPreferences, useSetUiPreference } from '@/shared/context/UiPreferencesContext';
import { useVoiceConfig } from '@/modules/settings/hooks/useVoiceConfig';

import { api } from '@/shared/api';
import { useAsrModel, notifyAsrModelChanged } from '@/shared/hooks/useAsrModel';

const inputClass =
  'w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';

function Field({ label, ...props }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <input className={inputClass} {...props} />
    </label>
  );
}

/** Rendered by Settings for the "voice" tab, covering local ASR and separate manual TTS preferences. */
export default function VoiceSettingsTab() {
  const { t } = useTranslation('settings');
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  const { config, update } = useVoiceConfig();
  const voiceEnabled = preferences.voiceEnabled;
  const model = useAsrModel(true, true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const action = async (name: string) => {
    setBusy(true);
    setError(false);
    try {
      const response = await api.voice.asrModelAction(name);
      if (!response.ok) throw new Error('ASR model action rejected');
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      notifyAsrModelChanged();
    }
  };
  const button = (name: string) => (
    <button type="button" key={name} disabled={busy} className="rounded border border-border px-3 py-1.5 text-sm disabled:opacity-50"
      onClick={() => void action(name)}>{t('voiceSettings.asrAction.' + name)}</button>
  );

  return (
    <div className="space-y-8">
      <SettingsSection title={t('voiceSettings.asrTitle')} description={t('voiceSettings.asrDescription')}>
        {!model ? <p className="text-sm text-muted-foreground">{t('voiceSettings.asrUnavailable')}</p> : (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <p className="text-sm font-medium">{t('voiceSettings.asrState.' + model.status)}</p>
            <p className="break-words text-xs text-muted-foreground">{model.modelId} · {model.revision?.slice(0,12)} · {model.language} · {model.license}</p>
            <p className="break-all text-xs text-muted-foreground">{model.source}</p>
            <p className="text-xs text-muted-foreground">{t('voiceSettings.asrSize', {downloaded: (model.bytes / 1048576).toFixed(1), total: (model.totalBytes / 1048576).toFixed(1)})}</p>
            {(model.status === 'downloading' || model.status === 'warming') && (
              <progress className="w-full" value={model.bytes} max={Math.max(1,model.totalBytes)} />
            )}
            {model.importDirectory && ['disabled','missing','error'].includes(model.status) && (
              <p className="break-all text-xs text-muted-foreground">{t('voiceSettings.asrImportPath')} {model.importDirectory}</p>
            )}
            <div className="flex flex-wrap gap-2">
              {(['disabled','missing'].includes(model.status)) && [button('enable'),button('import')]}
              {model.status === 'error' && [button('retry'),button('import'),button('disable')]}
              {model.status === 'downloading' && button('cancel')}
              {model.status === 'ready' && button('disable')}
              {['disabled','missing','error'].includes(model.status) && button('remove')}
            </div>
            {(error || model.error) && <p className="text-sm text-destructive">{t('voiceSettings.asrError')}</p>}
          </div>
        )}
      </SettingsSection>
      <SettingsSection title={t('voiceSettings.title')} description={t('voiceSettings.description')}>
        <div className="flex items-center justify-between rounded-lg border border-border p-3">
          <div className="pr-3">
            <div className="text-sm font-medium text-foreground">{t('voiceSettings.enable')}</div>
            <div className="text-xs text-muted-foreground">{t('voiceSettings.enableDescription')}</div>
          </div>
          <SettingsToggle
            checked={voiceEnabled}
            onChange={(v) => setPreference('voiceEnabled', v)}
            ariaLabel={t('voiceSettings.enable')}
          />
        </div>
      </SettingsSection>

      {voiceEnabled && (
        <SettingsSection title={t('voiceSettings.backendTitle')} description={t('voiceSettings.backendDescription')}>
          <div className="space-y-4">
            <Field
              label={t('voiceSettings.baseUrl')}
              placeholder="https://api.openai.com/v1"
              value={config.baseUrl}
              onChange={(e) => update({ baseUrl: e.target.value })}
            />
            <Field
              label={t('voiceSettings.apiKey')}
              type="password"
              autoComplete="off"
              placeholder="sk-…"
              value={config.apiKey}
              onChange={(e) => update({ apiKey: e.target.value })}
            />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field
                label={t('voiceSettings.ttsModel')}
                placeholder="tts-1"
                value={config.ttsModel}
                onChange={(e) => update({ ttsModel: e.target.value })}
              />
              <Field
                label={t('voiceSettings.voice')}
                placeholder="alloy"
                value={config.ttsVoice}
                onChange={(e) => update({ ttsVoice: e.target.value })}
              />
              <Field
                label={t('voiceSettings.format')}
                placeholder="mp3"
                value={config.ttsFormat}
                onChange={(e) => update({ ttsFormat: e.target.value })}
              />
            </div>
            <p className="text-xs text-muted-foreground">{t('voiceSettings.note')}</p>
          </div>
        </SettingsSection>
      )}
    </div>
  );
}
