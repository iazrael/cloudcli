import { ArrowUp, CircleAlert, History, Loader2, Mic, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import '@/modules/chat/composer/voice-input.css';
import type { VoiceInputState } from '@/shared/types';
import { cn } from '@/shared/utils';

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

export type VoiceButtonMode = 'primary' | 'secondary' | 'dock';

type Props = {
  state: VoiceInputState;
  /** Visual role in the composer footer: sole bottom-right hero (`primary`), subtle linear icon beside Send/Stop (`secondary`), or active right-hand dock send anchor (`dock`). */
  mode?: VoiceButtonMode;
  disabled?: boolean;
  /** Plays a gentle horizontal head-shake when an empty recording settles without speech. */
  shake?: boolean;
  meterRef?: RefObject<HTMLSpanElement>;
  error?: string | null;
  onStart: () => void;
  onFinish: () => void;
  onCancel: () => void;
  onToggle: () => void;
  /** Reports whether the held gesture sits in the slide-cancel zone, so VoiceInputSurface can show the release-to-cancel cue. */
  onCancelZoneChange?: (inZone: boolean) => void;
  /** Streams continuous 0..1 upward slide progress directly to a DOM sink without triggering React re-renders. */
  onCancelProgressChange?: (progress: number) => void;
  /** Reports whether an initial press has crossed the hold-to-send threshold. */
  onGestureHoldChange?: (holding: boolean) => void;
};

/** ChatComposer's persistent voice control: stays mounted in one footer slot across
 * empty-draft primary hero, typing/running secondary linear icon, and active recording dock
 * so pointer capture survives seamlessly across hold-release and upward slide-to-cancel. */
export default function VoiceInputButton({
  state,
  mode,
  disabled = false,
  shake = false,
  meterRef,
  error,
  onStart,
  onFinish,
  onCancel,
  onToggle,
  onCancelZoneChange,
  onCancelProgressChange,
  onGestureHoldChange,
}: Props) {
  const { t } = useTranslation('chat');
  const pointer = useRef<{ id: number; started: number; recordingAt: number | null; y: number; startedIdle: boolean; inZone: boolean } | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const onGestureHoldChangeRef = useRef(onGestureHoldChange);
  onGestureHoldChangeRef.current = onGestureHoldChange;
  const onCancelProgressChangeRef = useRef(onCancelProgressChange);
  onCancelProgressChangeRef.current = onCancelProgressChange;
  // Mirrors pointer.current.inZone so the button keeps its cancel look while the zone is armed.
  const [inZone, setInZone] = useState(false);
  // Tracks active pointer press so the dock button renders physical hold tension immediately on touch.
  const [isPressed, setIsPressed] = useState(false);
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
    setIsPressed(false);
    setZone(false);
    onCancelProgressChangeRef.current?.(0);
    onGestureHoldChangeRef.current?.(false);
  };
  const active = state === 'connecting' || state === 'recording';
  const dockActive = active || state === 'finalizing';
  const effectiveMode: VoiceButtonMode = dockActive ? 'dock' : (mode ?? 'primary');
  const isDisabled = disabled || state === 'finalizing';
  const isSoftEmptyError = error === 'empty' || error === 'empty_audio';
  const hasHardError = Boolean(error && !isSoftEmptyError);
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
    const failedOrSettled = isDisabled || (prevActiveRef.current && !active);
    prevActiveRef.current = active;
    if (failedOrSettled) {
      clearHoldTimer();
      setIsPressed(false);
      onCancelProgressChangeRef.current?.(0);
      onGestureHoldChangeRef.current?.(false);
    }
  }, [active, isDisabled]);
  useEffect(() => () => clearHoldTimer(), []);
  const label = inZone
    ? t('voice.cancel')
    : active
      ? t('voice.stopRecording')
      : state === 'finalizing'
        ? t('voice.transcribing')
        : state === 'uncertain'
          ? t('voice.checkStatus')
          : t('voice.startHint');
  return (
    <button
      type="button"
      title={label}
      data-voice-mode={effectiveMode}
      data-voice-state={inZone ? 'cancelled' : state === 'idle' && hasHardError ? 'error' : state}
      data-voice-pressed={isPressed ? 'true' : undefined}
      data-voice-shake={shake ? 'true' : undefined}
      aria-busy={state === 'connecting' || state === 'finalizing'}
      aria-label={label}
      aria-pressed={active}
      className={cn(
        'voice-action relative inline-flex shrink-0 touch-none select-none items-center justify-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        effectiveMode === 'secondary' ? 'h-9 w-9' : 'h-10 w-10',
      )}
      disabled={isDisabled}
      onPointerDown={event => {
        if (isDisabled || event.button !== 0 || !event.isPrimary) return;
        // A fresh primary press can follow an interrupted hold whose end was never delivered.
        event.currentTarget.setPointerCapture?.(event.pointerId);
        clearHoldTimer();
        setIsPressed(true);
        setZone(false);
        onCancelProgressChangeRef.current?.(0);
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
        const progress = Math.min(1, Math.max(0, rise / CANCEL_SLIDE_ENTER_PX));
        onCancelProgressChangeRef.current?.(progress);
        const zone = rise >= CANCEL_SLIDE_ENTER_PX ? true : rise < CANCEL_SLIDE_EXIT_PX ? false : current.inZone;
        if (zone !== current.inZone) {
          current.inZone = zone;
          setZone(zone);
        }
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
        if (current.inZone) { onCancel(); return; }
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
      </span>
      {inZone ? (
        <X className="relative size-5" strokeWidth={2.3} />
      ) : state === 'finalizing' ? (
        <Loader2 className="relative size-5 motion-safe:animate-spin" />
      ) : active ? (
        <ArrowUp className="voice-dock-arrow relative size-5" strokeWidth={2.5} />
      ) : state === 'uncertain' ? (
        <History className="relative size-[18px]" />
      ) : hasHardError ? (
        <CircleAlert className="relative size-[18px]" />
      ) : (
        <Mic
          className={effectiveMode === 'secondary' ? 'relative size-[18px]' : 'relative size-5'}
          strokeWidth={effectiveMode === 'secondary' ? 2 : 2.25}
        />
      )}
    </button>
  );
}
