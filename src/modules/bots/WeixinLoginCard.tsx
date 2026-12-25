import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import qrcode from 'qrcode-generator';

import { api } from '@/shared/api';
import { Button, Input } from '@/shared/ui';

type Snapshot = { id: string; phase: 'starting'|'qr'|'scanned'|'pin'|'verified'|'failed'; qr?: string };
type Props = { botId: string; connectionId?: string; onSaved: () => Promise<void> };

function qrImage(content: string | undefined) {
  if (!content || content.length > 2048) return undefined;
  try {
    const code = qrcode(0, 'M');
    code.addData(content);
    code.make();
    return code.createDataURL(4, 16);
  } catch { return undefined; }
}

/** Bot IM settings use this private, ephemeral owner-only QR/PIN flow. */
export function WeixinLoginCard({ botId, connectionId, onSaved }: Props) {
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
  function clear() {
    gen.current++;
    const old = active.current; active.current = undefined;
    if (old) void api.imChannels.cancelWeixin(botId, old).catch(() => {});
  }
  useEffect(() => {
    return () => {
      gen.current++;
      const old = active.current; active.current = undefined;
      if (old) void api.imChannels.cancelWeixin(botId, old).catch(() => {});
    };
  }, [botId, connectionId]);
  const id = snap?.id;
  const phase = snap?.phase;
  useEffect(() => {
    if (!id || phase === 'failed') return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const res = await api.imChannels.pollWeixin(botId, id!);
        if (disposed || active.current !== id) return;
        if (!res.ok) throw new Error();
        const next = await res.json() as Snapshot;
        if (disposed || active.current !== id) return;
        setSnap(next);
        timer = setTimeout(() => void update(), 1000);
      } catch {
        if (!disposed && active.current === id) {
          clear(); setSnap(undefined); setPin(''); setError('wxExpired');
        }
      }
    }
    timer = setTimeout(() => void update(), 700);
    return () => { disposed = true; clearTimeout(timer); };
  }, [id, phase, botId]);
  async function run(action: 'start'|'pin'|'commit') {
    const generation = gen.current;
    setBusy(true); setError('');
    try {
      const value = pin;
      setPin('');
      const res = action === 'start' ? await api.imChannels.startWeixin(botId, connectionId)
        : action === 'pin' ? await api.imChannels.submitWeixinPin(botId, active.current!, value)
          : await api.imChannels.commitWeixin(botId, active.current!);
      const data = await res.json();
      if (gen.current !== generation) {
        if (action === 'start' && res.ok && data.id) void api.imChannels.cancelWeixin(botId, data.id).catch(() => {});
        return;
      }
      if (!res.ok) {
        setError(data?.code === 'IM_WEIXIN_PACKAGE_UNAVAILABLE' || data?.error?.code === 'IM_WEIXIN_PACKAGE_UNAVAILABLE' ? 'wxMissing' : 'wxError');
        return;
      }
      if (action === 'commit') {
        active.current = undefined; setSnap(undefined); await onSaved();
      } else {
        active.current = data.id; setSnap(data);
      }
    } catch { if (gen.current === generation) setError('wxError'); }
    finally { if (gen.current === generation) setBusy(false); }
  }
  const image = phase === 'qr' ? qrImage(snap?.qr) : undefined;
  return <section className="space-y-2 rounded-md border border-border p-3">
    <p className="text-xs text-muted-foreground">{t('im.wxHint')}</p>
    {error && <p role="alert">{t('im.' + error)}</p>}
    {!snap ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run('start')}>
      {t(connectionId ? 'im.wxReauth' : 'im.wxAdd')}</Button> : <>
      <p role="status">{t('im.wxState.' + phase)}</p>
      {image && <img width={196} height={196} src={image} alt={t('im.wxQrAlt')} />}
      {phase === 'pin' && <div className="flex items-center gap-2">
        <Input aria-label={t('im.wxPin')} type="password" inputMode="numeric" maxLength={16} autoComplete="off"
          value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} />
        <Button type="button" size="sm" disabled={!pin || busy} onClick={() => void run('pin')}>{t('im.wxSendPin')}</Button>
      </div>}
      {phase === 'verified' && <Button type="button" size="sm" disabled={busy} onClick={() => void run('commit')}>{t('im.wxConfirm')}</Button>}
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => { clear(); setPin(''); setSnap(undefined); setError(''); }}>
        {t('im.wxCancel')}</Button>
    </>}
  </section>;
}
