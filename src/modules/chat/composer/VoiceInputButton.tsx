import { useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Mic, Square, Loader2, CircleAlert, History, X } from 'lucide-react';

import '@/modules/chat/composer/voice-input.css';
import type { VoiceInputState } from '@/shared/types';

type Props = {
  state: VoiceInputState;
  disabled?: boolean;
  meterRef?: RefObject<HTMLSpanElement>;
  error?: string | null;
  onStart: () => void;
  onFinish: () => void;
  onCancel: () => void;
  onToggle: () => void;
};

/** ChatComposer's single voice action supports tap-toggle, hold-release, and
 * upward slide cancellation. Keyboard and assistive click share tap-toggle. */
export default function VoiceInputButton({state,disabled = false,meterRef,error,onStart,onFinish,onCancel,onToggle}: Props) {
  const {t} = useTranslation('chat');
  const pointer = useRef<{id:number;started:number;y:number;startedIdle:boolean;cancelled:boolean} | null>(null);
  // Keeps the cancel gesture visible until the captured pointer is released.
  const [sliding, setSliding] = useState(false);
  const active = state === 'connecting' || state === 'recording';
  const isDisabled = disabled || state === 'finalizing';
  const label = sliding ? t('voice.cancel') : active ? t('voice.stopRecording') : state === 'finalizing' ? t('voice.transcribing') : state === 'uncertain' ? t('voice.checkStatus') : t('voice.startHint');
  return (
    <button
      type="button"
      title={label}
      data-voice-state={sliding ? 'cancelled' : state === 'idle' && error ? 'error' : state}
      aria-busy={state === 'connecting' || state === 'finalizing'}
      aria-label={label}
      aria-pressed={active}
      className="voice-action relative inline-flex h-10 w-10 shrink-0 touch-none select-none items-center justify-center rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      disabled={isDisabled}
      onPointerDown={event => {
        if (isDisabled || event.button !== 0 || !event.isPrimary || pointer.current) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        pointer.current = {id:event.pointerId, started:performance.now(),y:event.clientY, startedIdle:state === 'idle',cancelled:false};
        setSliding(false);
        if (state === 'idle') onStart();
      }}
      onPointerMove={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId || current.cancelled) return;
        if ((active || current.startedIdle) && current.y - event.clientY > 56) {
          current.cancelled = true;
          setSliding(true);
          onCancel();
        }
      }}
      onPointerCancel={event => {
        if (pointer.current?.id === event.pointerId) {pointer.current = null; setSliding(false); onCancel();}
      }}
      onLostPointerCapture={event => {
        if (pointer.current?.id === event.pointerId) {
          pointer.current = null;
          setSliding(false);
          // System permission prompts on iOS PWA steal pointer capture while connecting; do not cancel start.
          if (state === 'recording') onCancel();
        }
      }}
      onPointerUp={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId) return;
        pointer.current = null;
        setSliding(false);
        if (current.cancelled) return;
        if (!current.startedIdle) onToggle();
        else if (performance.now() - current.started >= 300) onFinish();
      }}
      onClick={event => {
        event.preventDefault();
        // Pointer gestures were already handled. Keyboard/AT clicks have no pointer count.
        if (event.detail === 0) onToggle();
      }}
    >
      <span ref={meterRef} className="voice-meter" aria-hidden="true">
        <span className="voice-halo" />
        <span className="voice-bars">{[0, 1, 2, 3, 4].map(i => <i key={i} />)}</span>
      </span>
      {sliding ? <X className="relative size-5"/> : state === 'recording' ? <Square className="relative size-5 fill-current" /> :
        state === 'connecting' || state === 'finalizing' ? <Loader2 className="relative size-5 motion-safe:animate-spin" /> :
          state === 'uncertain' ? <History className="relative size-5" /> : error ? <CircleAlert className="relative size-5" /> : <Mic className="relative size-5" strokeWidth={2.3} />}
    </button>
  );
}
