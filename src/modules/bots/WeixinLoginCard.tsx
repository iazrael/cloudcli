import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import qrcode from 'qrcode-generator';

import { ImPlatformIcon } from '@/shared/ui';
import { api } from '@/shared/api';
import { Button, Input } from '@/shared/ui';

type Snapshot = { id: string; phase: 'starting'|'qr'|'scanned'|'pin'|'verified'|'failed'; qr?: string; pinRetry?: boolean };
type Props = {
  botId: string;
  connectionId?: string;
  autoStart?: boolean;
  onClose?: () => void;
  onSaved: () => Promise<void>;
};

function cancelChallenge(botId: string, id: string) {
  void api.imChannels.cancelWeixin(botId, id).catch(() => {
    console.warn('[IM] Could not cancel Weixin login challenge.');
  });
}

function qrImage(content: string | undefined) {
  if (!content || content.length > 8192) return undefined;
  try {
    const code = qrcode(0, 'M');
    code.addData(content);
    code.make();
    return code.createDataURL(4, 16);
  } catch {
    console.warn('[IM] Could not render Weixin QR code.');
    return undefined;
  }
}

function mapWeixinErrorKey(code: unknown): string {
  if (code === 'IM_WEIXIN_PACKAGE_UNAVAILABLE' || code === 'IM_WEIXIN_PACKAGE_INCOMPATIBLE') return 'wxMissing';
  if (code === 'IM_WEIXIN_OWNER_MISMATCH') return 'wxOwnerMismatch';
  if (code === 'IM_WEIXIN_CONNECTION_CONFLICT') return 'wxConflict';
  if (code === 'IM_WEIXIN_STORE_UNSUPPORTED') return 'wxStoreUnsupported';
  if (code === 'IM_WEIXIN_CHALLENGE_GONE') return 'wxExpired';
  return 'wxError';
}

/**
 * Private, ephemeral owner-only WeChat QR/PIN authorization card.
 * Consumers: `BotImChannelsTab` in `src/modules/bots/`.
 */
export function WeixinLoginCard({ botId, connectionId, autoStart = false, onClose, onSaved }: Props) {
  const { t } = useTranslation('bots');
  // Only the currently open panel retains the short-lived challenge.
  const [snap, setSnap] = useState<Snapshot>();
  // Operation in flight prevents starting or committing twice.
  const [busy, setBusy] = useState(false);
  // A PIN exists in the input only until submission, cancellation, or unmount.
  const [pin, setPin] = useState('');
  // Never render SDK responses, URLs or exception strings as errors.
  const [error, setError] = useState('');
  const gen = useRef(0);
  const active = useRef<string | undefined>(undefined);
  const mutation = useRef(false);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const clear = useCallback(() => {
    gen.current++;
    mutation.current = false;
    setBusy(false);
    const old = active.current; active.current = undefined;
    if (old) cancelChallenge(botId, old);
  }, [botId]);

  const run = useCallback(async (action: 'start'|'pin'|'commit', pinValue = '') => {
    if (mutation.current) return;
    mutation.current = true;
    const generation = ++gen.current;
    setBusy(true); setError('');
    try {
      if (action === 'pin') setPin('');
      const res = action === 'start' ? await api.imChannels.startWeixin(botId, connectionId)
        : action === 'pin' ? await api.imChannels.submitWeixinPin(botId, active.current!, pinValue)
          : await api.imChannels.commitWeixin(botId, active.current!);
      const data = await res.json().catch(() => {
        console.warn('[IM] Invalid Weixin login response.');
        return null;
      });
      if (gen.current !== generation) {
        if (action === 'start' && res.ok && data?.id) cancelChallenge(botId, data.id);
        return;
      }
      if (!res.ok) {
        const code = data?.code ?? data?.error?.code;
        if (action === 'commit' || res.status === 404 || code === 'IM_WEIXIN_CHALLENGE_GONE') {
          active.current = undefined;
          setSnap(undefined);
        }
        setError(mapWeixinErrorKey(code));
        return;
      }
      if (action === 'commit') {
        active.current = undefined; setSnap(undefined); await onSavedRef.current();
      } else {
        active.current = data.id; setSnap(data);
      }
    } catch {
      console.warn('[IM] Weixin login request failed.');
      if (gen.current === generation) setError('wxError');
    } finally { if (gen.current === generation) { mutation.current = false; setBusy(false); } }
  }, [botId, connectionId]);

  useEffect(() => {
    if (autoStart) void run('start');
    return clear;
  }, [autoStart, run, clear]);

  const id = snap?.id;
  const phase = snap?.phase;
  useEffect(() => {
    if (!id || busy || phase === 'verified' || phase === 'failed') return;
    const generation = gen.current;
    const obsolete = () => disposed || mutation.current || generation !== gen.current || active.current !== id;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const res = await api.imChannels.pollWeixin(botId, id!);
        if (obsolete()) return;
        if (!res.ok) throw new Error();
        const next = await res.json() as Snapshot;
        if (obsolete()) return;
        setSnap(next);
        timer = setTimeout(() => void update(), 1000);
      } catch {
        if (!obsolete()) {
          clear(); setBusy(false); setSnap(undefined); setPin(''); setError('wxExpired');
        }
      }
    }
    timer = setTimeout(() => void update(), 700);
    return () => { disposed = true; clearTimeout(timer); };
  }, [id, phase, botId, busy, clear]);

  const handleCancel = () => {
    clear();
    setPin('');
    setSnap(undefined);
    setError('');
    onClose?.();
  };

  const image = phase === 'qr' ? qrImage(snap?.qr) : undefined;
  return (
    <section className="space-y-3 rounded-lg border border-emerald-200/80 bg-emerald-50/40 p-3.5 dark:border-emerald-900/60 dark:bg-emerald-950/20">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200">
          <ImPlatformIcon platform="weixin" />
          <span>{t(connectionId ? 'im.wxReauth' : 'im.wxAdd')}</span>
        </div>
        {(snap || onClose) && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={handleCancel}>
            {t('im.wxCancel')}
          </Button>
        )}
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">{t('im.wxHint')}</p>

      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{t('im.' + error)}</span>
        </div>
      )}

      {!snap ? (
        <div>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run('start')}>
            {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            {t(connectionId ? 'im.wxReauth' : 'im.wxAdd')}
          </Button>
        </div>
      ) : (
        <div className="space-y-3 rounded-lg border border-border/80 bg-background p-3">
          {image ? (
            <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
              <div className="shrink-0 rounded-lg border border-border bg-white p-2.5 shadow-sm">
                <img width={160} height={160} src={image} alt={t('im.wxQrAlt')} className="block" />
              </div>
              <div className="space-y-2 text-xs">
                <p role="status" className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  <span>{t('im.wxState.' + phase)}</span>
                </p>
                <ol className="space-y-1 text-muted-foreground">
                  <li>1. {t('im.wxStep1')}</li>
                  <li>2. {t('im.wxStep2')}</li>
                  <li>3. {t('im.wxStep3')}</li>
                </ol>
              </div>
            </div>
          ) : (
            <p
              role="status"
              className="flex items-center gap-2 text-xs font-medium text-foreground"
            >
              {(phase === 'starting' || phase === 'scanned') && (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
              )}
              {phase === 'verified' && (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              )}
              {phase === 'failed' && (
                <AlertCircle className="h-3.5 w-3.5 text-destructive" />
              )}
              <span>{t('im.wxState.' + phase)}</span>
            </p>
          )}

          {phase === 'pin' && (
            <div className="space-y-2">
              {snap?.pinRetry && (
                <p
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                >
                  {t('im.wxPinRetry')}
                </p>
              )}
              <div className="flex items-center gap-2">
                <Input
                  aria-label={t('im.wxPin')}
                  type="password"
                  inputMode="numeric"
                  maxLength={16}
                  autoComplete="off"
                  placeholder={t('im.wxPin')}
                  value={pin}
                  onChange={e => setPin(e.target.value.replace(/\D/g, ''))}
                  className="h-8 text-xs"
                />
                <Button type="button" size="sm" disabled={!pin || busy} onClick={() => void run('pin', pin)}>
                  {t('im.wxSendPin')}
                </Button>
              </div>
            </div>
          )}

          {phase === 'verified' && (
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" disabled={busy} onClick={() => void run('commit')}>
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                {t('im.wxConfirm')}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
