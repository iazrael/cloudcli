import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import type { VoiceInputState } from '@/shared/types';
import { VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';

type Props = {
  state: VoiceInputState;
  text: string;
  waveformRef: RefObject<HTMLDivElement>;
  onCancel: () => void;
  /** True while the hold gesture sits in the slide-cancel zone; swaps the transcript view for the release-to-cancel state. */
  cancelZone: boolean;
};

/** ChatComposer's integrated, non-editable voice view occupies the textarea area. */
export default function VoiceInputSurface({ state, text, waveformRef, onCancel, cancelZone }: Props) {
  const { t } = useTranslation('chat');
  const transcript = useRef<HTMLDivElement>(null);
  // Re-runs when cancelZone flips back so the remounted transcript stays pinned to the newest line.
  useLayoutEffect(() => {
    const el = transcript.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, cancelZone]);
  // Isolated display timer; neither the transcript nor the surrounding chat re-renders each second.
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
    <div className="voice-surface" ref={waveformRef} data-voice-state={state} data-cancel-zone={cancelZone ? 'true' : undefined}>
      {cancelZone ? (
        <div className="voice-cancel-zone" role="status">
          <span className="voice-cancel-badge" aria-hidden="true"><X className="size-6" strokeWidth={2.2} /></span>
          <span className="text-sm font-medium">{t('voice.slideCancelHint', {defaultValue:'Release to cancel'})}</span>
        </div>
      ) : (
        <>
          <div role="status" className="sr-only">{status}</div>
          <div ref={transcript} className="voice-transcript text-sm" aria-label={t('voice.input')} tabIndex={0}>
            {text || <span className="text-sm text-muted-foreground">{state === 'recording' ? t('voice.waitingForSpeech', {defaultValue:'Speak now…'}) : status}</span>}
          </div>
          <div className="voice-control-row">
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground" aria-label={timerText}>{timerText}</span>
            <div className="voice-history" aria-hidden="true">
              {Array.from({ length: VOICE_WAVE_HISTORY_SIZE }, (_, i) => (
                <i key={i} style={{ '--wave': `var(--wave-${i}, 0)` } as CSSProperties} />
              ))}
            </div>
            {state === 'finalizing' && <span className="shrink-0 text-xs text-muted-foreground">{t('voice.transcribing')}</span>}
          </div>
          {state !== 'finalizing' && (
            <button type="button" className="composer-corner-action text-xs underline" aria-label={t('voice.cancel')} title={t('voice.cancel')} onClick={onCancel}>
              {t('voice.cancelShort', {defaultValue:'Cancel'})}
            </button>
          )}
        </>
      )}
    </div>
  );
}
