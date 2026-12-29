import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, Check, ChevronDown, Download, FolderInput, Info, Loader2, RotateCw, Trash2, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import type { AsrModelOption, AsrModelStatus } from '@/shared/types';
import { Button } from '@/shared/ui';
import { cn, sizeMiB } from '@/shared/utils';

type ModelSelectProps = {
  id: string;
  labelId: string;
  options: AsrModelOption[];
  value: string;
  activeModelId?: string;
  activeStatus?: AsrModelStatus['status'];
  activeSwitchInProgress: boolean;
  disabled: boolean;
  onChange: (modelId: string) => void;
};

/** Used by LocalAsrSettingsCard and VoiceSettingsTab in the settings module to pick a local voice model. */
export function VoiceModelSelect({
  id,
  labelId,
  options,
  value,
  activeModelId,
  activeStatus,
  activeSwitchInProgress,
  disabled,
  onChange,
}: ModelSelectProps) {
  const { t } = useTranslation('settings');
  // Controls whether the custom model picker dropdown panel is open.
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isOpen = open && !disabled;
  const selected = options.find((option) => option.modelId === value) ?? options[0];
  const isLiveOption = (option: AsrModelOption) =>
    option.modelId === activeModelId && (activeStatus === 'ready' || activeStatus === 'error' || activeSwitchInProgress);
  const selectedIsLive = selected ? isLiveOption(selected) : false;
  const selectedNeedsDownload = selected ? !selected.cached && !selectedIsLive : false;

  const selectedIndex = Math.max(0, options.findIndex((option) => option.modelId === value));
  useEffect(() => {
    if (!isOpen) return;
    optionRefs.current[selectedIndex]?.focus();
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
  }, [isOpen, selectedIndex]);

  const closeAndFocusTrigger = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      // Prevent closing the parent Settings modal when only dismissing this dropdown.
      event.preventDefault();
      event.stopPropagation();
      closeAndFocusTrigger();
      return;
    }
    const items = optionRefs.current.filter((item): item is HTMLButtonElement => Boolean(item));
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  if (!selected) return null;

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={`${id}-listbox`}
        aria-labelledby={`${labelId} ${id}`}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          } else if (event.key === 'Escape' && isOpen) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
        }}
        className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span className="flex min-w-0 items-center gap-2">
          {selectedIsLive && (
            activeStatus === 'error'
              ? <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-destructive" />
              : <Check size={15} aria-hidden="true" className="shrink-0 text-teal-600 dark:text-teal-400" />
          )}
          <span className="truncate font-medium">{selected.label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground sm:gap-2 sm:text-xs">
          <span className="flex items-center gap-0.5 sm:gap-1">
            {selectedNeedsDownload && <Download size={12} aria-hidden="true" />}
            {t('voiceSettings.asrDownloadSize', { size: sizeMiB(selected.downloadBytes) })}
          </span>
          <ChevronDown
            size={16}
            aria-hidden="true"
            className={cn('text-muted-foreground transition-transform motion-reduce:transition-none', isOpen && 'rotate-180')}
          />
        </span>
      </button>

      {isOpen && (
        <div
          id={`${id}-listbox`}
          role="listbox"
          aria-labelledby={labelId}
          onKeyDown={handleListKeyDown}
          className="mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-lg md:absolute md:left-0 md:right-0 md:top-full md:z-30"
        >
          {options.map((option, index) => {
            const isSelected = option.modelId === selected.modelId;
            const isLive = isLiveOption(option);
            const needsDownload = !option.cached && !isLive;
            return (
              <button
                key={option.modelId}
                ref={(node) => { optionRefs.current[index] = node; }}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onChange(option.modelId);
                  closeAndFocusTrigger();
                }}
                className={cn(
                  'flex min-h-10 w-full items-center gap-1.5 rounded-lg px-2 py-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:gap-2 sm:text-sm',
                  isSelected ? 'bg-accent/70 text-foreground' : 'text-foreground/90 hover:bg-muted/60',
                )}
              >
                <span className="flex w-4 shrink-0 items-center justify-center" aria-hidden="true">
                  {isLive
                    ? (activeStatus === 'error'
                      ? <span className="size-2 rounded-full bg-destructive" />
                      : <Check size={15} className="text-teal-600 dark:text-teal-400" />)
                    : isSelected
                      ? <span className="size-1.5 rounded-full bg-primary" />
                      : null}
                </span>
                <span className={cn(
                  'min-w-0 flex-1 truncate',
                  isLive ? 'font-medium text-teal-700 dark:text-teal-300' : isSelected ? 'font-medium' : '',
                  isLive && activeStatus === 'error' && 'text-destructive dark:text-destructive',
                )}>
                  {option.label}
                </span>
                <span className="flex shrink-0 items-center gap-0.5 text-[11px] tabular-nums text-muted-foreground sm:gap-1 sm:text-xs">
                  {needsDownload && <Download size={12} aria-hidden="true" />}
                  {t('voiceSettings.asrDownloadSize', { size: sizeMiB(option.downloadBytes) })}
                </span>
                {isLive && <span className="sr-only">({t('voiceSettings.asrState.' + (activeSwitchInProgress ? 'ready' : activeStatus))})</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}


/** Used by LocalAsrSettingsCard and VoiceSettingsTab in the settings module to display model title and live status. */
export function VoiceModelHeader({Icon,title,status,showHeaderModel,active,activeSwitchInProgress,liveModelLabel,statusText,children}:{
 Icon:LucideIcon;title:string;status?:AsrModelStatus['status'];showHeaderModel:boolean;active:boolean;activeSwitchInProgress:boolean;liveModelLabel:string|null;statusText:string;children?:ReactNode;
}) {
 return (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-teal-600/10 text-teal-700 dark:text-teal-300">
                <Icon size={23} strokeWidth={1.7} aria-hidden="true"/>
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold">{title}</p>
                {showHeaderModel && (
                  <p role="status" className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    {active && !activeSwitchInProgress ? (
                      <Loader2 size={12} aria-hidden="true" className="shrink-0 text-teal-600 motion-safe:animate-spin dark:text-teal-400" />
                    ) : (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full',
                          status === 'error' ? 'bg-destructive' : 'bg-teal-600 dark:bg-teal-400',
                        )}
                      />
                    )}
                    <span className="truncate font-medium text-foreground/85">{liveModelLabel ?? statusText}</span>
                    {liveModelLabel && <span className="sr-only">{statusText}</span>}
                  </p>
                )}
              </div>
            </div>
            {children}
          </div>
 );
}

/** Used by LocalAsrSettingsCard and VoiceSettingsTab in the settings module to display download and warmup progress. */
export function VoiceModelProgress({status,bytes,total}:{status?:AsrModelStatus['status'];bytes:number|null;total:number|null}) {
 const {t}=useTranslation('settings');
 const percentage=total!==null&&total>0&&bytes!==null?Math.min(100,Math.floor(bytes/total*100)):null;
 const modelSize=total!==null?`${sizeMiB(total)} MiB`:t('voiceSettings.asrUnknownSize');
 const statusText=status?t('voiceSettings.asrState.'+status):t('voiceSettings.asrUnavailableShort');
 return <>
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
              {status === 'warming' && (
                <p className="flex items-center gap-2 rounded-lg border border-border/70 bg-background/60 p-3 text-sm text-muted-foreground">
                  <Loader2 size={15} aria-hidden="true" className="shrink-0 motion-safe:animate-spin"/>
                  {t('voiceSettings.asrWarming')}
                </p>
              )}

 </>;
}

/** Used by LocalAsrSettingsCard and VoiceSettingsTab in the settings module to render model install, switch, retry, and cancel actions. */
export function VoiceModelActions({available,status,different,target,busy,modelBusy,active,downloadLabel='voiceSettings.asrAction.enable',allowCachedActivation=false,action}:{
 available:boolean;status?:AsrModelStatus['status'];different:boolean;target?:Pick<AsrModelOption,'cached'>|null;busy:boolean;modelBusy?:boolean;active:boolean;downloadLabel?:string;allowCachedActivation?:boolean;action:(name:'enable'|'retry'|'cancel')=>unknown;
}) {
 const {t}=useTranslation('settings');
 return <>
              {available && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy} onClick={() => void action('enable')} >{allowCachedActivation && target?.cached?<ArrowLeftRight/>:<Download/>}{t(allowCachedActivation && target?.cached?'voiceSettings.asrSwitch':downloadLabel)}</Button>}
              {status === 'ready' && different && (
                <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy || modelBusy} onClick={() => void action('enable')}>
                  {target?.cached ? <ArrowLeftRight/> : <Download/>}
                  {t(target?.cached ? 'voiceSettings.asrSwitch' : 'voiceSettings.asrDownloadAndSwitch')}
                </Button>
              )}
              {status === 'error' && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy} onClick={() => void action('retry')}><RotateCw/>{t('voiceSettings.asrAction.retry')}</Button>}
              {active && <Button type="button" size="lg" variant="outline" className="w-full rounded-lg" disabled={busy} onClick={() => void action('cancel')}><X/>{t(status === 'warming' ? 'voiceSettings.asrAction.cancelWarmup' : 'voiceSettings.asrAction.cancel')}</Button>}

 </>;
}

/** Used by LocalAsrSettingsCard and VoiceSettingsTab in the settings module to show model metadata, offline import, and removal controls. */
export function VoiceModelMore({target,license,allowImport,allowRemove,busy,action,remove,children,extraImport}:{
 target?:Partial<AsrModelOption>|null;license?:string;allowImport:boolean;allowRemove:boolean;busy:boolean;action:(name:'import')=>unknown;remove:()=>unknown;children?:ReactNode;extraImport?:ReactNode;
}) {
 const {t}=useTranslation('settings');
 const safeSource=target?.source && /^https:\/\//i.test(target.source)?target.source:null;
 return (
          <details className="group border-t border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-b-xl px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring group-open:rounded-b-none [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-2"><Info size={15} aria-hidden="true"/>{t('voiceSettings.asrMore')}</span>
              <ChevronDown size={16} className="transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true"/>
            </summary>
            <div className="space-y-3 border-t border-border p-4">
              <dl className="space-y-2 text-xs text-muted-foreground">
                <div><dt className="font-medium text-foreground">{t('voiceSettings.asrModel')}</dt><dd className="break-all">{target?.modelId}</dd></div>
                <div className="flex flex-wrap gap-2">{license && <div><dt className="sr-only">{t('voiceSettings.asrLicense')}</dt><dd>{license}</dd></div>}<div><dt className="sr-only">{t('voiceSettings.asrRevision')}</dt><dd title={target?.revision}>{target?.revision?.slice(0, 12)}</dd></div></div>
                <div><dt className="font-medium text-foreground">{t('voiceSettings.asrSource')}</dt><dd className="break-all">{safeSource ? <a href={safeSource} target="_blank" rel="noreferrer" className="text-primary underline">{target?.source}</a> : target?.source}</dd></div>
              </dl>
              {children}
              {(allowImport || allowRemove) && (
                <div className="grid gap-2">
                  {allowImport && <>
                    <Button type="button" variant="outline" size="lg" className="justify-start" disabled={busy} onClick={() => void action('import')}><FolderInput/>{t('voiceSettings.asrAction.import')}</Button>
                    {target?.importDirectory && <p className="break-all text-xs text-muted-foreground">{t('voiceSettings.asrImportPath')} {target.importDirectory}</p>}
                    {extraImport}
                  </>}
                  {allowRemove && <Button type="button" variant="ghost" size="lg" className="justify-start text-destructive" disabled={busy} onClick={() => void remove()}><Trash2/>{t('voiceSettings.asrAction.remove')}</Button>}
                </div>
              )}
            </div>
          </details>
 );
}
