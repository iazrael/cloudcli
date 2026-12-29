import { useEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Volume2 } from 'lucide-react';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useVoiceConfig } from '@/modules/settings/hooks/useVoiceConfig';
import LocalAsrSettingsCard from '@/modules/settings/tabs/LocalAsrSettingsCard';
import { VoiceModelHeader, VoiceModelSelect, VoiceModelProgress, VoiceModelActions, VoiceModelMore } from '@/modules/settings/tabs/LocalVoiceModel';
import { api } from '@/shared/api';
import { voicePlayer } from '@/shared/localSpeechPlayer';
import { Button, useConfirmDialog } from '@/shared/ui';
import { sizeMiB } from '@/shared/utils';
import { VOICE_CONFIG_SYNC_EVENT } from '@/shared/voiceConfig';

import type { AsrModelOption, AsrModelStatus } from '@/shared/types';
type Option = AsrModelOption & { sids:number[]; limitedEnglish?:boolean; extraImportDirectory?:string };
type Status = Option & { phase: AsrModelStatus['status']; bytes: number; total: number; catalog:Option[];pendingModel?:Option;switchError?:boolean;busy?:boolean;activeReady?:boolean };
/** Used by the settings module to configure local ASR and TTS voice models independently. */
export default function VoiceSettingsTab() {
  const { t } = useTranslation('settings');
  const { config, update } = useVoiceConfig();
  const { confirm, dialog } = useConfirmDialog({
    wrapperClassName: 'z-[10000]',
    contentClassName: 'w-[calc(100%-2rem)]',
    escapeLayer: true,
  });
  // Latest host-reported local TTS status snapshot, polled and updated after actions.
  const [model, setModel] = useState<Status | null>(null);
  // Translation key for the most recent host/action error banner shown in this card.
  const [error, setError] = useState('');
  // Disables model mutation controls while a local TTS command request is in flight.
  const [busy, setBusy] = useState(false);
  // User-picked candidate model id before confirming download, switch, or removal.
  const [selectedId, setSelectedId] = useState<string>();
  // Tracks which model id was last attempted so switch/install failures scope to that model.
  const [attemptedId, setAttemptedId] = useState<string>();
  const revision=useRef(0);
  const actionLock=useRef(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const id=revision.current;
        const res = await api.voice.ttsStatus();
        if (!res.ok) throw Error();
        const value: Status = await res.json();
        if (active) {
          if(id===revision.current) {setModel(value); if(value.pendingModel) setAttemptedId(value.pendingModel.modelId);}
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
  const target=model?.pendingModel??model?.catalog?.find(o=>o.modelId===selectedId)??model;
  const different=target?.modelId!==model?.modelId;
  const action = async (name: string) => {
    if(actionLock.current) return;
    actionLock.current=true;
    if(name!=='cancel') voicePlayer.stop();
    revision.current++;
    setBusy(true);
    setError('');
    try {
      if(name==='enable'||name==='retry'||name==='import')setAttemptedId(target?.modelId);
      const r = await api.voice.ttsAction(name === 'enable' || name === 'retry' ? 'download' : name, target?.modelId);
      if (!r.ok) {
        const result = await r.json().catch(()=>null);
        throw Error(result?.error === 'busy' ? 'asrBusy' : result?.error==='origin-required' ? 'asrOriginRequired' : r.status === 403 ? 'asrOwnerRequired' : 'asrError');
      }
      revision.current++;
      setModel(await r.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'asrError');
    } finally {
      actionLock.current=false;
      setBusy(false);
    }
  };
  const status=model?.phase;
  const activeReady=model?.activeReady ?? status==='ready';
  const downloading=status==='downloading'||status==='warming';
  const failureId=model?.pendingModel?.modelId??attemptedId??model?.modelId;
  const failed=Boolean(target?.modelId===failureId&&(status==='error'||(model?.switchError&&different)));
  const headerStatus=activeReady?'ready':status==='error'&&!failed?'missing':status;
  const liveLabel=activeReady?model?.label:downloading?target?.label:failed?target?.label:null;
  const statusText=t('voiceSettings.asrState.'+(headerStatus??'missing'));
  const remove=async()=>{
    if(await confirm({title:t('voiceSettings.asrConfirmRemove'),description:t('voiceSettings.asrConfirmRemoveDescription',{model:target?.label}),confirmLabel:t('voiceSettings.asrAction.remove'),danger:true})){
      voicePlayer.stop();
      await action('remove');
    }
  };
  const sample = () => {
    voicePlayer.unlock();
    void voicePlayer.read(model?.limitedEnglish?'这次任务已结束，可以查看结果。':t('voiceSettings.reportSample')).then((ok) => {
      if (!ok) setError('asrError');
    });
  };
  return (
    <div className="space-y-8">
      <LocalAsrSettingsCard />
      <section className="space-y-3">
        <h3 className="text-base font-semibold">{t('voiceSettings.reportTitle')}</h3>
        <SettingsCard>
          <div className="space-y-4 p-4">
            <VoiceModelHeader Icon={Volume2} title={t('voiceSettings.reportLocalSynthesis')} status={headerStatus}
              showHeaderModel={Boolean(model&&(activeReady||downloading||failed))}
              active={downloading} activeSwitchInProgress={downloading&&activeReady}
              liveModelLabel={liveLabel??null} statusText={statusText}/>
            {!model && !error && <p className="text-sm text-muted-foreground">{t('voiceSettings.asrUnavailable')}</p>}
            {status==='unsupported' && <p className="text-sm text-muted-foreground">{t('voiceSettings.asrUnavailable')}</p>}
            {model?.catalog && target && status!=='unsupported' && <>
              <div className="space-y-1.5">
                <label id="tts-model-label" htmlFor="tts-model-choice" className="text-xs font-medium text-muted-foreground">{t('voiceSettings.asrModel')}</label>
                <VoiceModelSelect id="tts-model-choice" labelId="tts-model-label" options={model.catalog}
                  value={target.modelId} activeModelId={activeReady?model.modelId:failed?target.modelId:undefined}
                  activeStatus={headerStatus} activeSwitchInProgress={downloading&&activeReady}
                  disabled={busy||downloading||!!model.busy} onChange={setSelectedId}/>
              </div>
              {target.limitedEnglish && !downloading && <p className="text-xs text-amber-600 dark:text-amber-400">{t('voiceSettings.reportMatchaLimit')}</p>}
              <VoiceModelProgress status={status} bytes={Number.isFinite(model.bytes)?model.bytes:null} total={model.total>0?model.total:null}/>
              {failed && !error && <p role="alert" className="text-sm text-destructive">{t(activeReady?'voiceSettings.asrSwitchFailed':'voiceSettings.asrErrorHint')}</p>}
              <VoiceModelActions available={!failed&&(status==='missing'||status==='error')} status={failed&&!activeReady&&!downloading?'error':headerStatus==='missing'?'missing':status} different={different} target={target}
                busy={busy} modelBusy={model.busy} active={downloading} downloadLabel="voiceSettings.reportDownload" allowCachedActivation action={action}/>
              {activeReady && !different && !downloading && <div className="flex min-w-0 items-center gap-2">
                <label htmlFor="tts-speaker" className="shrink-0 text-sm text-muted-foreground">{t('voiceSettings.reportVoice')}</label>
                <select id="tts-speaker" className="min-h-10 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" value={model.sids.includes(config.sid)?config.sid:model.sids[0]} onChange={e=>update({sid:Number(e.target.value)})}>
                  {model.sids.map(sid=><option key={sid} value={sid}>{sid===0?t('voiceSettings.reportSingleVoice'):t('voiceSettings.'+(sid<50?'reportFemale':'reportMale'))+' · '+sid}</option>)}
                </select><Button variant="outline" className="min-h-10 rounded-lg" onClick={sample}>{t('voiceSettings.reportPreview')}</Button>
              </div>}
            </>}
            {error && <p role="alert" className="text-sm text-destructive">{t('voiceSettings.'+error)}</p>}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5">
              <span className="text-sm font-medium">{t('voiceSettings.reportAuto')}</span>
              <SettingsToggle checked={config.auto} onChange={auto=>update({auto})} ariaLabel={t('voiceSettings.reportAuto')}/>
            </div>
          </div>
          {target && status!=='unsupported' && <VoiceModelMore target={target} busy={busy||downloading}
            allowImport={!target.cached} allowRemove={Boolean(target.cached)} action={action} remove={remove}
            extraImport={target.extraImportDirectory&&<p className="break-all text-xs text-muted-foreground">Vocos: {target.extraImportDirectory}</p>}>
            <p className="text-xs text-muted-foreground">{t('voiceSettings.reportInstalledSize',{size:sizeMiB(target.totalBytes)})}</p>
            {target.modelId==='kokoro-int8-multi-lang-v1_1' && <p className="text-xs text-muted-foreground">{t('voiceSettings.reportInt8Hint')}</p>}
          </VoiceModelMore>}

          {dialog}

        </SettingsCard>
      </section>
    </div>
  );
}
