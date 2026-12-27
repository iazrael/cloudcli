import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Mic, Square, Loader2, CircleAlert, History, X } from 'lucide-react';

import '@/modules/chat/composer/voice-input.css';
import type { VoiceInputState } from '@/shared/types';

// WeChat-style slide-to-cancel: crossing the enter threshold only arms the visual
// state; the cancel itself fires on release inside the zone. The lower exit
// threshold is hysteresis so jitter around the boundary cannot flicker the state.
const CANCEL_SLIDE_ENTER_PX = 72;
const CANCEL_SLIDE_EXIT_PX = 48;
// Holding past this threshold after entering `recording` turns release into finish;
// releasing earlier (or during a normal mobile `connecting` warm-up) keeps recording in hands-free tap mode.
const HOLD_RELEASE_THRESHOLD_MS = 300;
// Only when a press is held for >=1.2s into a stalled `connecting` setup do we treat release as an aborted hold.
const CONNECTING_ABORT_HOLD_MS = 1200;

type Props = {
  state: VoiceInputState;
  disabled?: boolean;
  meterRef?: RefObject<HTMLSpanElement>;
  error?: string | null;
  onStart: () => void;
  onFinish: () => void;
  onCancel: () => void;
  onToggle: () => void;
  /** Reports whether the held gesture sits in the slide-cancel zone, so VoiceInputSurface can show the release-to-cancel view. */
  onCancelZoneChange?: (inZone: boolean) => void;
  /** Reports whether an initial press has crossed the hold-to-send threshold, so VoiceInputSurface only shows "Release to send" once releasing will actually send. */
  onGestureHoldChange?: (holding: boolean) => void;
};

/** ChatComposer's single voice action supports tap-toggle, hold-release, and a
 * WeChat-style upward slide into a cancel zone (release inside it cancels).
 * Keyboard and assistive click share tap-toggle. */
export default function VoiceInputButton({state,disabled = false,meterRef,error,onStart,onFinish,onCancel,onToggle,onCancelZoneChange,onGestureHoldChange}: Props) {
  const {t} = useTranslation('chat');
  const pointer = useRef<{id:number;started:number;recordingAt:number | null;y:number;startedIdle:boolean;inZone:boolean} | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const onGestureHoldChangeRef = useRef(onGestureHoldChange);
  onGestureHoldChangeRef.current = onGestureHoldChange;
  // Mirrors pointer.current.inZone so the button keeps its cancel look while the zone is armed.
  const [inZone, setInZone] = useState(false);
  const clearHoldTimer = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };
  const setZone = (zone: boolean) => {
    setInZone(zone);
    onCancelZoneChange?.(zone);
  };
  const releasePointer = () => {
    clearHoldTimer();
    pointer.current = null;
    setZone(false);
    onGestureHoldChangeRef.current?.(false);
  };
  const active = state === 'connecting' || state === 'recording';
  const isDisabled = disabled || state === 'finalizing';
  const prevActiveRef = useRef(active);
  useLayoutEffect(() => {
    const current = pointer.current;
    if (state === 'recording' && current && current.startedIdle && current.recordingAt === null) {
      current.recordingAt = performance.now();
      const pointerId = current.id;
      clearHoldTimer();
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null;
        if (pointer.current?.id === pointerId && pointer.current.startedIdle) {
          onGestureHoldChangeRef.current?.(true);
        }
      }, HOLD_RELEASE_THRESHOLD_MS);
    }
  }, [state]);
  useEffect(() => {
    const failedOrSettled = Boolean(error) || isDisabled || (prevActiveRef.current && !active);
    prevActiveRef.current = active;
    if (failedOrSettled) {
      clearHoldTimer();
      onGestureHoldChangeRef.current?.(false);
    }
  }, [active, error, isDisabled]);
  useEffect(() => () => clearHoldTimer(), []);
  const label = inZone ? t('voice.cancel') : active ? t('voice.stopRecording') : state === 'finalizing' ? t('voice.transcribing') : state === 'uncertain' ? t('voice.checkStatus') : t('voice.startHint');
  return (
    <button
      type="button"
      title={label}
      data-voice-state={inZone ? 'cancelled' : state === 'idle' && error ? 'error' : state}
      aria-busy={state === 'connecting' || state === 'finalizing'}
      aria-label={label}
      aria-pressed={active}
      className="voice-action relative inline-flex h-10 w-10 shrink-0 touch-none select-none items-center justify-center rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      disabled={isDisabled}
      onPointerDown={event => {
        if (isDisabled || event.button !== 0 || !event.isPrimary) return;
        // A fresh primary press can follow an interrupted hold whose end was never delivered.
        event.currentTarget.setPointerCapture?.(event.pointerId);
        clearHoldTimer();
        setZone(false);
        onGestureHoldChangeRef.current?.(false);
        const startedIdle = state === 'idle';
        pointer.current = {
          id: event.pointerId,
          started: performance.now(),
          recordingAt: state === 'recording' ? performance.now() : null,
          y: event.clientY,
          startedIdle,
          inZone: false,
        };
        if (startedIdle) {
          onStart();
        }
      }}
      onPointerMove={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId || !(active || current.startedIdle)) return;
        const rise = current.y - event.clientY;
        const zone = rise >= CANCEL_SLIDE_ENTER_PX ? true : rise < CANCEL_SLIDE_EXIT_PX ? false : current.inZone;
        if (zone !== current.inZone) {current.inZone = zone; setZone(zone);}
      }}
      onPointerCancel={event => {
        if (pointer.current?.id === event.pointerId) releasePointer();
      }}
      onLostPointerCapture={event => {
        // System pointer steals (iOS permission prompts, edge gestures) only end the gesture;
        // the recording itself survives and a follow-up tap on the button still finishes it.
        if (pointer.current?.id === event.pointerId) releasePointer();
      }}
      onPointerUp={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId) return;
        releasePointer();
        if (current.inZone) {onCancel(); return;}
        if (!current.startedIdle) onToggle();
        else if (current.recordingAt !== null) {
          if (performance.now() - current.recordingAt >= HOLD_RELEASE_THRESHOLD_MS) onFinish();
        } else if (performance.now() - current.started >= CONNECTING_ABORT_HOLD_MS) {
          onFinish();
        }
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
      {inZone ? <X className="relative size-5"/> : state === 'recording' ? <Square className="relative size-5 fill-current" /> :
        state === 'connecting' || state === 'finalizing' ? <Loader2 className="relative size-5 motion-safe:animate-spin" /> :
          state === 'uncertain' ? <History className="relative size-5" /> : error ? <CircleAlert className="relative size-5" /> : <Mic className="relative size-5" strokeWidth={2.3} />}
    </button>
  );
}
