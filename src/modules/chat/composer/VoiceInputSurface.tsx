import { useEffect, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import type { VoiceInputState } from '@/shared/types';
import { VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';
import { VOICE_MAX_AUDIO_SECONDS } from '@shared/protocol/voice';

const VOICE_TIME_LIMIT_WARNING_SECONDS = 15;

type Props = {
  state: VoiceInputState;
  waveformRef: RefObject<HTMLDivElement>;
  onCancel: () => void;
  /** True while the hold gesture sits in the slide-cancel zone; covers the composer body with the release-to-cancel state. */
  cancelZone: boolean;
  /** True while the user is actively holding the voice button (hold-release mode); false in hands-free tap mode. */
  isHolding?: boolean;
};

/** ChatComposer's inline voice strip: timer + live waveform + gesture/limit hints + cancel,
 * rendered under the textarea while a turn is active. Used only by ChatComposer. */
export default function VoiceInputSurface({ state, waveformRef, onCancel, cancelZone, isHolding = false }: Props) {
  const { t } = useTranslation('chat');
  // Isolated display timer; neither the strip nor the surrounding chat re-renders each second.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (state === 'connecting') {
      setElapsed(0);
      return;
    }
    if (state !== 'recording') return;
    const started = performance.now();
    // This view mounts for each new turn with elapsed=0.
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - started) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [state]);
  const timerText = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`;
  const remaining = Math.max(0, VOICE_MAX_AUDIO_SECONDS - elapsed);
  const isTimeLimitWarning = state === 'recording' && remaining <= VOICE_TIME_LIMIT_WARNING_SECONDS;
  const status = state === 'connecting' ? t('voice.connecting') :
    state === 'finalizing' ? t('voice.transcribing') :
      isTimeLimitWarning ? t('voice.timeLimitWarning', { seconds: remaining }) : t('voice.recording');

  return (
    <>
      <div role="status" className="sr-only">{status}</div>
      <div
        className="voice-inline-row"
        ref={waveformRef}
        data-voice-state={state}
        data-voice-warning={isTimeLimitWarning ? 'true' : undefined}
      >
        <span
          className={isTimeLimitWarning ? 'voice-timer-warning shrink-0 text-xs font-medium tabular-nums' : 'shrink-0 text-xs tabular-nums text-muted-foreground'}
          aria-label={timerText}
        >
          {timerText}
        </span>
        <div className="voice-history" aria-hidden="true">
          {Array.from({ length: VOICE_WAVE_HISTORY_SIZE }, (_, i) => (
            <i key={i} style={{ '--wave': `var(--wave-${i}, 0)` } as CSSProperties} />
          ))}
        </div>
        {state === 'connecting' && (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{t('voice.connecting')}</span>
        )}
        {state === 'recording' && (
          <span className={isTimeLimitWarning ? 'voice-timer-warning min-w-0 truncate text-xs font-medium' : 'voice-hint min-w-0 truncate text-xs text-muted-foreground'}>
            {isTimeLimitWarning
              ? t('voice.timeLimitWarning', { seconds: remaining })
              : isHolding
                ? t('voice.gestureHint')
                : t('voice.tapHint')}
          </span>
        )}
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
