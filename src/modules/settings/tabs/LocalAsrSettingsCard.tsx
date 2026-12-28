import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, Check, ChevronDown, Download, FolderInput, Info, Loader2, Mic, RotateCw, Trash2, X } from 'lucide-react';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api } from '@/shared/api';
import { notifyAsrModelChanged, useAsrModel } from '@/shared/hooks/useAsrModel';
import type { AsrModelOption, AsrModelStatus } from '@/shared/types';
import { Button, useConfirmDialog } from '@/shared/ui';
import { cn } from '@/shared/utils';

type ModelAction = 'enable' | 'retry' | 'import' | 'cancel' | 'disable' | 'remove' | 'enable-punctuation' | 'disable-punctuation';

type AsrModelSelectProps = {
  id: string;
  labelId: string;
  options: AsrModelOption[];
  value: string;
  activeModelId?: string;
  activeStatus?: AsrModelStatus['status'];
  activeSwitchInProgress: boolean;
  disabled: boolean;
  onChange: (modelId: string) => void;
  inline?: boolean;
};

function sizeMiB(bytes: number): string {
  return (bytes / 1048576).toFixed(1);
}

export function AsrModelSelect({
  id,
  labelId,
  options,
  value,
  activeModelId,
  activeStatus,
  activeSwitchInProgress,
  disabled,
  onChange,
  inline=false,
}: AsrModelSelectProps) {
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

  useEffect(() => {
    if (!isOpen) return;
    const selectedIndex = Math.max(0, options.findIndex((option) => option.modelId === value));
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
  }, [isOpen, options, value]);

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
          className={cn(!inline && "absolute left-0 right-0 top-full z-30","mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-lg")}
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
  const percentage = total !== null && bytes !== null ? Math.min(100, Math.floor(bytes / total * 100)) : null;
  const safeSource = target?.source && /^https:\/\//i.test(target.source) ? target.source : null;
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
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-teal-600/10 text-teal-700 dark:text-teal-300">
                <Mic size={23} strokeWidth={1.7} aria-hidden="true"/>
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold">{t('voiceSettings.asrLocalRecognition')}</p>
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
            <SettingsToggle
              checked={toggleChecked}
              onChange={handleToggle}
              ariaLabel={t('voiceSettings.asrTitle')}
              disabled={busy || !secureOrigin || !model || status === 'unsupported'}
            />
          </div>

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
                  <AsrModelSelect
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
              {available && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy} onClick={() => void action('enable')}><Download/>{t('voiceSettings.asrAction.enable')}</Button>}
              {status === 'ready' && different && (
                <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy || model?.active} onClick={() => void action('enable')}>
                  {target?.cached ? <ArrowLeftRight/> : <Download/>}
                  {t(target?.cached ? 'voiceSettings.asrSwitch' : 'voiceSettings.asrDownloadAndSwitch')}
                </Button>
              )}
              {status === 'error' && <Button type="button" size="lg" className="w-full rounded-lg" disabled={busy} onClick={() => void action('retry')}><RotateCw/>{t('voiceSettings.asrAction.retry')}</Button>}
              {active && <Button type="button" size="lg" variant="outline" className="w-full rounded-lg" disabled={busy} onClick={() => void action('cancel')}><X/>{t(status === 'warming' ? 'voiceSettings.asrAction.cancelWarmup' : 'voiceSettings.asrAction.cancel')}</Button>}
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
          <details className="group border-t border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-b-xl px-4 py-2 text-sm text-muted-foreground hover:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring group-open:rounded-b-none [&::-webkit-details-marker]:hidden">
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
