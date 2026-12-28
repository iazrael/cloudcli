import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { VOICE_MAX_AUDIO_SECONDS } from '@shared/protocol/voice';
import { VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';
import type { VoiceInputState } from '@/shared/types';

const VOICE_TIME_LIMIT_WARNING_SECONDS = 15;

type Props = {
  state: VoiceInputState;
  waveformRef: RefObject<HTMLDivElement>;
  onCancel: () => void;
  /** True while the held gesture sits in the slide-cancel zone; surfaces the inline release-to-cancel pill. */
  cancelZone: boolean;
  /** True while the user is actively holding the voice button (hold-release mode); false in hands-free tap mode. */
  isHolding?: boolean;
};

/** Left and center stages of ChatComposer's 3-part bottom recording dock:
 * circular `✕` discard button + neutral mic-startup indicator while `connecting`,
 * switching cleanly to tabular `mm:ss` timer + 24 emerald live waveform bars once
 * real PCM frames are flowing in `recording` (with amber pulse during the final 15s).
 * The right-hand `↑` finish anchor is the persistent `VoiceInputButton` mounted beside
 * this surface in `PromptInputFooter`. */
export default function VoiceInputSurface({ state, waveformRef, onCancel, cancelZone, isHolding = false }: Props) {
  const { t } = useTranslation('chat');
  // Isolated display timer; neither the dock nor the surrounding chat re-renders at audio rate.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (state === 'connecting') {
      setElapsed(0);
      return;
    }
    if (state !== 'recording') return;
    const started = performance.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - started) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [state]);
  const timerText = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`;
  const remaining = Math.max(0, VOICE_MAX_AUDIO_SECONDS - elapsed);
  const isTimeLimitWarning = state === 'recording' && remaining <= VOICE_TIME_LIMIT_WARNING_SECONDS;
  const status = state === 'connecting'
    ? t('voice.connecting')
    : state === 'finalizing'
      ? t('voice.transcribing')
      : isTimeLimitWarning
        ? t('voice.timeLimitWarning', { seconds: remaining })
        : t('voice.recording');

  const isConnecting = state === 'connecting';

  return (
    <>
      <div role="status" className="sr-only">{status}</div>
      <div
        className="voice-dock-row voice-inline-row select-none"
        ref={waveformRef}
        data-voice-state={state}
        data-voice-warning={isTimeLimitWarning ? 'true' : undefined}
        data-cancel-zone={cancelZone ? 'true' : undefined}
        data-voice-holding={isHolding ? 'true' : undefined}
      >
        <button
          type="button"
          className="voice-dock-cancel"
          aria-label={t('voice.cancel')}
          title={t('voice.cancel')}
          disabled={state === 'finalizing'}
          onClick={onCancel}
        >
          <X className="relative size-[17px]" strokeWidth={2.2} aria-hidden="true" />
        </button>

        {isConnecting ? (
          <div className="voice-connecting-stage">
            {!cancelZone && (
              <div className="voice-connecting-label" aria-hidden="true">
                <span className="voice-connecting-dot" />
                <span className="truncate text-xs font-medium text-muted-foreground">
                  {t('voice.connecting')}
                </span>
              </div>
            )}
            {cancelZone && (
              <div className="voice-cancel-pill" role="status" data-voice-state={state}>
                <span className="truncate text-xs font-medium">
                  {t('voice.slideCancelHint', { defaultValue: 'Release to cancel' })}
                </span>
              </div>
            )}
          </div>
        ) : (
          <>
            <span
              className={
                isTimeLimitWarning
                  ? 'voice-dock-timer voice-timer-warning shrink-0 select-none text-[13px] font-medium tabular-nums'
                  : 'voice-dock-timer shrink-0 select-none text-[13px] font-medium tabular-nums text-muted-foreground'
              }
              aria-label={timerText}
            >
              {timerText}
            </span>

            <div className="voice-waveform-stage">
              <div className="voice-history" aria-hidden="true">
                {Array.from({ length: VOICE_WAVE_HISTORY_SIZE }, (_, i) => (
                  <i
                    key={i}
                    style={{
                      '--wave': `var(--wave-${i}, 0)`,
                      '--bar-order': VOICE_WAVE_HISTORY_SIZE - 1 - i,
                    } as CSSProperties}
                  />
                ))}
              </div>
              {cancelZone && (
                <div className="voice-cancel-pill" role="status" data-voice-state={state}>
                  <span className="truncate text-xs font-medium">
                    {t('voice.slideCancelHint', { defaultValue: 'Release to cancel' })}
                  </span>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
