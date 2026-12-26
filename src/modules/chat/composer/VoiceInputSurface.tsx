import { useLayoutEffect, useRef } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import type { VoiceInputState } from '@/shared/types';
import { VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';

type Props = {
  state: VoiceInputState;
  text: string;
  waveformRef: RefObject<HTMLDivElement>;
  onCancel: () => void;
};

/** ChatComposer's integrated, non-editable voice view occupies the textarea area. */
export default function VoiceInputSurface({ state, text, waveformRef, onCancel }: Props) {
  const { t } = useTranslation('chat');
  const transcript = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = transcript.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  const status = state === 'connecting' ? t('voice.connecting') :
    state === 'finalizing' ? t('voice.transcribing') : t('voice.recording');

  return (
    <div className="voice-surface" ref={waveformRef} data-voice-state={state}>
      <div className="voice-history" aria-hidden="true">
        {Array.from({ length: VOICE_WAVE_HISTORY_SIZE }, (_, i) => (
          <i key={i} style={{ '--wave': `var(--wave-${i}, 0)` } as CSSProperties} />
        ))}
      </div>
      <div className="flex shrink-0 items-start justify-between gap-2">
        <div role="status" className="text-xs font-semibold">{status}</div>
        {state !== 'finalizing' && (
          <button type="button" className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={onCancel}>
            {t('voice.cancel')}
          </button>
        )}
      </div>
      <div ref={transcript} className="voice-transcript text-[15px] font-medium" aria-label={t('voice.input')} tabIndex={0}>
        {text || <span className="text-sm font-normal text-muted-foreground">{state === 'recording' ? t('voice.waitingForSpeech', {defaultValue:'Speak now…'}) : ''}</span>}
      </div>
      {state === 'recording' && <div className="shrink-0 text-[11px] text-muted-foreground">{t('voice.gestureHint', {defaultValue:'Hold and release to send · Slide up to cancel'})}</div>}
    </div>
  );
}
