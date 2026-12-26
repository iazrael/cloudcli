import { useEffect, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import type { VoiceInputState } from '@/shared/types';
import { VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';

type Props = {
  state: VoiceInputState;
  waveformRef: RefObject<HTMLDivElement>;
  onCancel: () => void;
  /** True while the hold gesture sits in the slide-cancel zone; covers the composer body with the release-to-cancel state. */
  cancelZone: boolean;
};

/** ChatComposer's inline voice strip: timer + live waveform + cancel, rendered under the
 * textarea while a turn is active. The dictated text itself lives in the draft textarea,
 * so this view no longer shows subtitles. Used only by ChatComposer. */
export default function VoiceInputSurface({ state, waveformRef, onCancel, cancelZone }: Props) {
  const { t } = useTranslation('chat');
  // Isolated display timer; neither the strip nor the surrounding chat re-renders each second.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (state !== 'recording') return;
    const started = performance.now();
    // This view mounts for each new turn with elapsed=0.
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - started) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [state]);
  const timerText = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`;
  const status = state === 'connecting' ? t('voice.connecting') :
    state === 'finalizing' ? t('voice.transcribing') : t('voice.recording');

  return (
    <>
      <div role="status" className="sr-only">{status}</div>
      <div className="voice-inline-row" ref={waveformRef} data-voice-state={state}>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground" aria-label={timerText}>{timerText}</span>
        <div className="voice-history" aria-hidden="true">
          {Array.from({ length: VOICE_WAVE_HISTORY_SIZE }, (_, i) => (
            <i key={i} style={{ '--wave': `var(--wave-${i}, 0)` } as CSSProperties} />
          ))}
        </div>
        {state === 'finalizing' && <span className="shrink-0 text-xs text-muted-foreground">{t('voice.transcribing')}</span>}
        {state !== 'finalizing' && (
          <button type="button" className="composer-corner-action text-xs underline" aria-label={t('voice.cancel')} title={t('voice.cancel')} onClick={onCancel}>
            {t('voice.cancelShort', {defaultValue:'Cancel'})}
          </button>
        )}
      </div>
      {cancelZone && (
        <div className="voice-cancel-overlay" role="status" data-voice-state={state}>
          <span className="voice-cancel-badge" aria-hidden="true"><X className="size-6" strokeWidth={2.2} /></span>
          <span className="text-sm font-medium">{t('voice.slideCancelHint', {defaultValue:'Release to cancel'})}</span>
        </div>
      )}
    </>
  );
}
