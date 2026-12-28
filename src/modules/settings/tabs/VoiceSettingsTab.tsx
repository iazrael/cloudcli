import { useEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Volume2, X, ArrowLeftRight, Loader2, Info, ChevronDown, FolderInput, Trash2 } from 'lucide-react';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useVoiceConfig } from '@/modules/settings/hooks/useVoiceConfig';
import LocalAsrSettingsCard, { AsrModelSelect } from '@/modules/settings/tabs/LocalAsrSettingsCard';
import { api } from '@/shared/api';
import { voicePlayer } from '@/shared/localSpeechPlayer';
import { Button, useConfirmDialog } from '@/shared/ui';
import { VOICE_CONFIG_SYNC_EVENT } from '@/shared/voiceConfig';

import type { AsrModelOption, AsrModelStatus } from '@/shared/types';
type Option = AsrModelOption & { sids:number[]; limitedEnglish?:boolean; extraImportDirectory?:string };
type Status = Option & { phase: AsrModelStatus['status']; bytes: number; total: number; catalog:Option[];pendingModel?:Option;switchError?:boolean;busy?:boolean;activeReady?:boolean };
const size = (n:number) => (n/1048576).toFixed(1);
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
  const [selectedId,setSelectedId] = useState<string>();
  const revision=useRef(0);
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
          if(id===revision.current) setModel(value);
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
    if(busy) return;
    if(name!=='cancel') voicePlayer.stop();
    revision.current++;
    setBusy(true);
    setError('');
    try {
      const r = await api.voice.ttsAction(name, target?.modelId);
      if (!r.ok) throw Error(r.status === 403 ? 'asrOwnerRequired' : 'asrError');
      revision.current++;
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
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-teal-600/10 text-teal-700 dark:text-teal-300"><Volume2 size={23}/></span>
                <div className="min-w-0"><p className="text-sm font-semibold">{t('voiceSettings.reportAuto')}</p><p className="truncate text-xs text-muted-foreground">{model?.label} · {t('voiceSettings.asrState.'+(model?.activeReady?'ready':model?.phase??'missing'))}</p></div>
              </div>
              <SettingsToggle checked={config.auto} onChange={auto=>update({auto})} ariaLabel={t('voiceSettings.reportAuto')}/>
            </div>
            {model?.catalog && target && <>
              <div className="space-y-1.5">
                <label id="tts-model-label" className="text-xs font-medium text-muted-foreground">{t('voiceSettings.asrModel')}</label>
                <AsrModelSelect inline id="tts-model-choice" labelId="tts-model-label" options={model.catalog}
                  value={target.modelId} activeModelId={model.modelId} activeStatus={model.phase}
                  activeSwitchInProgress={downloading && different} disabled={busy||downloading||!!model.busy}
                  onChange={setSelectedId}/>
              </div>
              {target.modelId==='kokoro-int8-multi-lang-v1_1' && <p className="text-xs text-muted-foreground">{t('voiceSettings.reportInt8Hint',{defaultValue:'Smaller model; CPU synthesis may be slower.'})}</p>}
              {downloading && different && <p className="text-xs text-muted-foreground">{target.label} · {t('voiceSettings.asrState.'+model.phase)}</p>}
              {target.limitedEnglish && <p className="text-xs text-amber-600">{t('voiceSettings.reportMatchaLimit',{defaultValue:'Matcha supports Chinese and selected technical terms only; other English text is rejected.'})}</p>}
              {model.phase==='downloading' && <div className="space-y-2.5 rounded-lg border border-border/70 bg-background/60 px-3 py-3">
                <div className="flex justify-between items-end"><span className="text-2xl font-semibold tabular-nums">{Math.min(100,Math.floor(model.bytes/model.total*100))}%</span><span className="text-xs text-muted-foreground">{size(model.bytes)} / {size(model.total)} MiB</span></div>
                <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100,Math.floor(model.bytes/model.total*100))} className="h-2 rounded-full overflow-hidden bg-muted"><div className="h-full rounded-full bg-teal-600 dark:bg-teal-400" style={{width:Math.min(100,model.bytes/model.total*100)+'%'}}/></div>
              </div>}
              {model.phase==='warming' && <p className="flex gap-2 rounded-lg border p-3 text-sm text-muted-foreground"><Loader2 className="animate-spin" size={15}/>{t('voiceSettings.asrWarming')}</p>}
              {downloading ? <Button size="lg" variant="outline" className="w-full rounded-lg" disabled={busy} onClick={()=>void action('cancel')}><X/>{t('voiceSettings.asrAction.cancel')}</Button> :
                (!ready||different) && <Button size="lg" className="w-full rounded-lg" disabled={busy||model.busy||model.phase==='unsupported'} onClick={()=>void action('download')}>{target.cached?<ArrowLeftRight/>:<Download/>}{t(target.cached?'voiceSettings.asrSwitch':different?'voiceSettings.asrDownloadAndSwitch':'voiceSettings.asrAction.enable')}</Button>}
              {model.switchError && <p role="alert" className="text-sm text-destructive">{t('voiceSettings.asrSwitchFailed')}</p>}
              {ready && !different && <div className="flex items-center gap-2">
                <label className="text-sm text-muted-foreground">{t('voiceSettings.reportVoice')}</label>
                <select aria-label={t('voiceSettings.reportVoice')} className="flex-1 min-w-0 rounded-lg border bg-background p-2" value={model.sids.includes(config.sid)? config.sid:model.sids[0]} onChange={e=>update({sid:Number(e.target.value)})}>
                  {model.sids.map(sid=><option key={sid} value={sid}>{sid===0?t('voiceSettings.reportSingleVoice',{defaultValue:'Default voice'}):t('voiceSettings.'+(sid<50?'reportFemale':'reportMale'))+' · '+sid}</option>)}
                </select><Button variant="outline" onClick={sample}>{t('voiceSettings.reportPreview')}</Button>
              </div>}
            </>}
          </div>
          {target && !downloading && model?.phase!=='unsupported' && <details className="group border-t border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-b-xl px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50 [&::-webkit-details-marker]:hidden"><span className="flex gap-2 items-center"><Info size={15}/>{t('voiceSettings.asrMore')}</span><ChevronDown size={16}/></summary>
            <div className="space-y-3 border-t border-border p-4">
              <dl className="space-y-2 text-xs text-muted-foreground"><dt>{target.modelId} · {size(target.totalBytes)} MiB</dt><dd className="break-all"><a href={target.source} target="_blank" rel="noreferrer">{target.source}</a></dd></dl>
              {!target.cached && <><Button variant="outline" size="lg" className="w-full justify-start" disabled={busy} onClick={()=>void action('import')}><FolderInput/>{t('voiceSettings.asrAction.import')}</Button>
                <p className="break-all text-xs text-muted-foreground">{t('voiceSettings.asrImportPath')} {target.importDirectory}</p>
                {target.extraImportDirectory&&<p className="break-all text-xs text-muted-foreground">Vocos: {target.extraImportDirectory}</p>}</>}
              {target.cached && <Button variant="ghost" size="lg" className="w-full justify-start text-destructive" disabled={busy} onClick={async()=>{
                if(await confirm({title:t('voiceSettings.asrConfirmRemove'),description:t('voiceSettings.asrConfirmRemoveDescription',{model:target.label}),confirmLabel:t('voiceSettings.asrAction.remove'),danger:true})){voicePlayer.stop();await action('remove');}
              }}><Trash2/>{t('voiceSettings.asrAction.remove')}</Button>}
            </div>
          </details>}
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
