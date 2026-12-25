import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Mic, Square, Loader2 } from 'lucide-react';

import { PromptInputButton } from '@/modules/chat/composer/PromptInput';
import type { VoiceInputState } from '@/shared/types';

type Props = {
  state: VoiceInputState;
  onStart: () => void;
  onFinish: () => void;
  onCancel: () => void;
  onToggle: () => void;
};

/** ChatComposer's single voice action supports tap-toggle, hold-release, and
 * upward slide cancellation. Keyboard and assistive click share tap-toggle. */
export default function VoiceInputButton({state,onStart,onFinish,onCancel,onToggle}: Props) {
  const {t} = useTranslation('chat');
  const pointer = useRef<{id:number;started:number;y:number;startedIdle:boolean;cancelled:boolean} | null>(null);
  const active = state === 'connecting' || state === 'recording';
  const label = active ? t('voice.stopRecording') : state === 'finalizing' ? t('voice.transcribing') : state === 'uncertain' ? t('voice.checkStatus') : t('voice.startHint');
  return (
    <PromptInputButton
      tooltip={{content:label}}
      aria-label={label}
      aria-pressed={active}
      className="touch-none select-none"
      disabled={state === 'finalizing'}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || pointer.current) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        pointer.current = {id:event.pointerId, started:performance.now(),y:event.clientY, startedIdle:state === 'idle',cancelled:false};
        if (state === 'idle') onStart();
      }}
      onPointerMove={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId || current.cancelled) return;
        if (current.y - event.clientY > 56) {
          current.cancelled = true;
          onCancel();
        }
      }}
      onPointerCancel={event => {
        if (pointer.current?.id === event.pointerId) {pointer.current = null; onCancel();}
      }}
      onLostPointerCapture={event => {
        if (pointer.current?.id === event.pointerId) {pointer.current = null; onCancel();}
      }}
      onPointerUp={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId) return;
        pointer.current = null;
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
      {active ? <Square className="text-red-500"/> : state === 'finalizing' || state === 'uncertain' ? <Loader2 className="animate-spin"/> : <Mic/>}
    </PromptInputButton>
  );
}
