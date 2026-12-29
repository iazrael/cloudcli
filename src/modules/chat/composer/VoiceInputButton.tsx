import { ArrowUp, CircleAlert, History, Loader2, Mic, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import '@/modules/chat/composer/voice-input.css';
import type { VoiceButtonMode, VoiceInputState, VoiceStartTrigger } from '@/shared/types';
import { cn } from '@/shared/utils';

// Omnidirectional slide-to-cancel (up, left toward `✕`, or natural right-thumb upper-left arc):
// crossing the enter threshold arms the cancel state; releasing inside the zone fires cancel.
// The lower exit threshold provides hysteresis so boundary jitter cannot flicker the state.
const CANCEL_SLIDE_ENTER_PX = 56;
const CANCEL_SLIDE_EXIT_PX = 36;
// Sustained press duration before blooming the floating orb and dual acoustic rings,
// placed slightly past HOLD_RELEASE_THRESHOLD_MS so tap-to-record gestures never flash the hold aura.
const HOLD_VISUAL_DELAY_MS = 340;
// Dragging halfway toward cancel before 340ms wakes the floating hold orb so deliberate slide feedback stays responsive
// without letting normal thumb roll on a tap trigger it.
const HOLD_SLIDE_WAKE_PX = 28;
// Total physical press duration from pointerdown/touchstart that turns release into send (`onFinish`);
// crisp taps shorter than 300ms keep recording in hands-free tap mode.
const HOLD_RELEASE_THRESHOLD_MS = 300;
// Only when a press is held for >=1.2s into a stalled `connecting` setup do we treat release as an aborted hold.
const CONNECTING_ABORT_HOLD_MS = 1200;
// Subtle rubber-band finger-follow offset while dragging the pressed orb toward cancel.
const MAX_DRAG_OFFSET_PX = 14;
const DRAG_FOLLOW_FACTOR = 0.22;

type ActiveGesture = {
  id: number;
  started: number;
  x: number;
  y: number;
  startedIdle: boolean;
  inZone: boolean;
  holdArmed: boolean;
  visualBloomed: boolean;
};

type Props = {
  state: VoiceInputState;
  /** Visual role in the composer footer: sole bottom-right hero (`primary`), subtle linear icon beside Send/Stop (`secondary`), or active right-hand dock send anchor (`dock`). */
  mode?: VoiceButtonMode;
  disabled?: boolean;
  /** Plays a gentle horizontal head-shake when an empty recording settles without speech. */
  shake?: boolean;
  meterRef?: RefObject<HTMLSpanElement>;
  error?: string | null;
  onStart: (trigger?: VoiceStartTrigger) => void;
  onFinish: () => void;
  onCancel: () => void;
  onToggle: () => void;
  /** Reports whether the held gesture sits in the slide-cancel zone, so VoiceInputSurface can show the release-to-cancel cue. */
  onCancelZoneChange?: (inZone: boolean) => void;
  /** Streams continuous 0..1 slide-to-cancel progress directly to a DOM sink without triggering React re-renders. */
  onCancelProgressChange?: (progress: number) => void;
  /** Reports whether an initial press has crossed the hold-to-send threshold while recording. */
  onGestureHoldChange?: (holding: boolean) => void;
};

/** ChatComposer's persistent voice control: stays mounted in one 40x40 footer slot across
 * empty-draft primary hero, typing/running secondary linear icon, and active recording dock
 * while locking iOS touch scroll so hold-to-send and left/up slide-to-cancel stay reliable. */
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
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pointer = useRef<ActiveGesture | null>(null);
  const activeTouchIdRef = useRef<number | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const holdVisualTimerRef = useRef<number | null>(null);

  const active = state === 'connecting' || state === 'recording';
  const dockActive = active || state === 'finalizing';
  const effectiveMode: VoiceButtonMode = dockActive ? 'dock' : (mode ?? 'primary');
  const isDisabled = disabled || state === 'finalizing';
  const isSoftEmptyError = error === 'empty' || error === 'empty_audio';
  const hasHardError = Boolean(error && !isSoftEmptyError);

  const stateRef = useRef(state);
  const activeRef = useRef(active);
  const isDisabledRef = useRef(isDisabled);
  const onStartRef = useRef(onStart);
  const onFinishRef = useRef(onFinish);
  const onCancelRef = useRef(onCancel);
  const onToggleRef = useRef(onToggle);
  const onCancelZoneChangeRef = useRef(onCancelZoneChange);
  const onGestureHoldChangeRef = useRef(onGestureHoldChange);
  const onCancelProgressChangeRef = useRef(onCancelProgressChange);

  useLayoutEffect(() => {
    stateRef.current = state;
    activeRef.current = active;
    isDisabledRef.current = isDisabled;
    onStartRef.current = onStart;
    onFinishRef.current = onFinish;
    onCancelRef.current = onCancel;
    onToggleRef.current = onToggle;
    onCancelZoneChangeRef.current = onCancelZoneChange;
    onGestureHoldChangeRef.current = onGestureHoldChange;
    onCancelProgressChangeRef.current = onCancelProgressChange;
  });

  // Mirrors pointer.current.inZone so the button renders its crimson cancel state while armed.
  const [inZone, setInZone] = useState(false);
  // Tracks immediate physical contact for subtle inward press depression without flashing the large hold aura on taps.
  const [isPressed, setIsPressed] = useState(false);
  // Blooms the 58px floating orb and dual acoustic rings only once a press is sustained into an active hold.
  const [isHoldBloomed, setIsHoldBloomed] = useState(false);

  const clearHoldTimer = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (holdVisualTimerRef.current !== null) {
      window.clearTimeout(holdVisualTimerRef.current);
      holdVisualTimerRef.current = null;
    }
  };

  const clearAmbientSelection = () => {
    if (typeof window === 'undefined') return;
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
    try {
      const selection = window.getSelection?.();
      if (selection && selection.rangeCount > 0) {
        selection.removeAllRanges();
      }
    } catch {
      // Selection APIs may throw in restricted WebViews; ignore safely.
    }
  };

  const resetButtonDragStyles = () => {
    const el = buttonRef.current;
    if (!el) return;
    el.style.setProperty('--cancel-progress', '0');
    el.style.setProperty('--drag-x', '0px');
    el.style.setProperty('--drag-y', '0px');
  };

  const setZone = (zone: boolean) => {
    setInZone(zone);
    onCancelZoneChangeRef.current?.(zone);
  };

  const releasePointer = () => {
    clearHoldTimer();
    pointer.current = null;
    setIsPressed(false);
    setIsHoldBloomed(false);
    setZone(false);
    resetButtonDragStyles();
    onCancelProgressChangeRef.current?.(0);
    onGestureHoldChangeRef.current?.(false);
  };

  const scheduleHoldSendTimer = (gesture: ActiveGesture, delayMs: number) => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
    }
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      if (pointer.current === gesture && gesture.startedIdle && !gesture.holdArmed && stateRef.current === 'recording') {
        gesture.holdArmed = true;
        onGestureHoldChangeRef.current?.(true);
      }
    }, delayMs);
  };

  const scheduleHoldVisualTimer = (gesture: ActiveGesture, delayMs: number) => {
    if (holdVisualTimerRef.current !== null) {
      window.clearTimeout(holdVisualTimerRef.current);
    }
    holdVisualTimerRef.current = window.setTimeout(() => {
      holdVisualTimerRef.current = null;
      if (pointer.current === gesture && gesture.startedIdle && !gesture.visualBloomed && stateRef.current === 'recording') {
        gesture.visualBloomed = true;
        clearAmbientSelection();
        setIsHoldBloomed(true);
      }
    }, delayMs);
  };

  const beginGesture = (pointerId: number, clientX: number, clientY: number, trigger: VoiceStartTrigger) => {
    clearHoldTimer();
    clearAmbientSelection();
    setIsPressed(true);
    setIsHoldBloomed(false);
    setZone(false);
    resetButtonDragStyles();
    onCancelProgressChangeRef.current?.(0);
    onGestureHoldChangeRef.current?.(false);
    const currentState = stateRef.current;
    const startedIdle = currentState === 'idle';
    const gesture: ActiveGesture = {
      id: pointerId,
      started: performance.now(),
      x: clientX,
      y: clientY,
      startedIdle,
      inZone: false,
      holdArmed: false,
      visualBloomed: false,
    };
    pointer.current = gesture;
    if (startedIdle) {
      scheduleHoldSendTimer(gesture, HOLD_RELEASE_THRESHOLD_MS);
      scheduleHoldVisualTimer(gesture, HOLD_VISUAL_DELAY_MS);
      onStartRef.current(trigger);
    }
  };

  const updateGestureMove = (clientX: number, clientY: number) => {
    const current = pointer.current;
    if (!current || !(activeRef.current || current.startedIdle)) return;
    const rise = Math.max(0, current.y - clientY);
    const slideLeft = Math.max(0, current.x - clientX);
    const distance = Math.hypot(rise, slideLeft);
    if (distance >= HOLD_SLIDE_WAKE_PX && !current.visualBloomed && stateRef.current === 'recording') {
      current.visualBloomed = true;
      if (holdVisualTimerRef.current !== null) {
        window.clearTimeout(holdVisualTimerRef.current);
        holdVisualTimerRef.current = null;
      }
      clearAmbientSelection();
      setIsHoldBloomed(true);
    }
    const progress = Math.min(1, Math.max(0, distance / CANCEL_SLIDE_ENTER_PX));
    const el = buttonRef.current;
    if (el) {
      el.style.setProperty('--cancel-progress', progress.toFixed(3));
      el.style.setProperty('--drag-x', `${(-Math.min(MAX_DRAG_OFFSET_PX, slideLeft * DRAG_FOLLOW_FACTOR)).toFixed(2)}px`);
      el.style.setProperty('--drag-y', `${(-Math.min(MAX_DRAG_OFFSET_PX, rise * DRAG_FOLLOW_FACTOR)).toFixed(2)}px`);
    }
    onCancelProgressChangeRef.current?.(progress);
    const zone = distance >= CANCEL_SLIDE_ENTER_PX
      ? true
      : distance < CANCEL_SLIDE_EXIT_PX
        ? false
        : current.inZone;
    if (zone !== current.inZone) {
      current.inZone = zone;
      setZone(zone);
    }
  };

  const settleGesture = () => {
    const current = pointer.current;
    activeTouchIdRef.current = null;
    if (!current) return false;
    const heldMs = performance.now() - current.started;
    const currentState = stateRef.current;
    releasePointer();
    if (current.inZone) {
      onCancelRef.current();
      return true;
    }
    if (!current.startedIdle) {
      onToggleRef.current();
      return true;
    }
    if (currentState === 'recording') {
      if (heldMs >= HOLD_RELEASE_THRESHOLD_MS) {
        onFinishRef.current();
      }
    } else if (heldMs >= CONNECTING_ABORT_HOLD_MS) {
      onFinishRef.current();
    }
    return true;
  };

  const prevActiveRef = useRef(active);
  useLayoutEffect(() => {
    const current = pointer.current;
    if (state === 'recording' && current && current.startedIdle) {
      const elapsed = performance.now() - current.started;
      if (!current.holdArmed) {
        if (elapsed >= HOLD_RELEASE_THRESHOLD_MS) {
          if (holdTimerRef.current !== null) {
            window.clearTimeout(holdTimerRef.current);
            holdTimerRef.current = null;
          }
          current.holdArmed = true;
          onGestureHoldChangeRef.current?.(true);
        } else if (holdTimerRef.current === null) {
          scheduleHoldSendTimer(current, HOLD_RELEASE_THRESHOLD_MS - elapsed);
        }
      }
      if (!current.visualBloomed) {
        if (elapsed >= HOLD_VISUAL_DELAY_MS) {
          if (holdVisualTimerRef.current !== null) {
            window.clearTimeout(holdVisualTimerRef.current);
            holdVisualTimerRef.current = null;
          }
          current.visualBloomed = true;
          clearAmbientSelection();
          setIsHoldBloomed(true);
        } else if (holdVisualTimerRef.current === null) {
          scheduleHoldVisualTimer(current, HOLD_VISUAL_DELAY_MS - elapsed);
        }
      }
    }
  }, [state]);

  useEffect(() => {
    const failedOrSettled = isDisabled || (prevActiveRef.current && !active);
    prevActiveRef.current = active;
    if (failedOrSettled) {
      activeTouchIdRef.current = null;
      clearHoldTimer();
      pointer.current = null;
      setIsPressed(false);
      setIsHoldBloomed(false);
      setInZone(false);
      resetButtonDragStyles();
      onCancelZoneChangeRef.current?.(false);
      onCancelProgressChangeRef.current?.(0);
      onGestureHoldChangeRef.current?.(false);
    }
  }, [active, isDisabled]);

  // Native non-passive touch listeners block iOS WebKit's long-press text-selection magnifier loupe
  // and page scroll pan, while window-level move/end/cancel tracking guarantees touch release is never
  // lost when SVG icons swap or the secondary mic shifts into the right-edge dock slot.
  useEffect(() => {
    const el = buttonRef.current;
    if (!el) return undefined;

    const findTouch = (list: ArrayLike<Touch> | undefined, id: number): Touch | null => {
      if (!list) return null;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item && item.identifier === id) return item;
      }
      return null;
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (isDisabledRef.current) return;
      if (event.cancelable) {
        event.preventDefault();
      }
      clearAmbientSelection();
      const first = event.changedTouches?.[0];
      if (!first) return;
      activeTouchIdRef.current = first.identifier;
      if (!pointer.current) {
        beginGesture(-1, first.clientX, first.clientY, 'touchstart');
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      const touchId = activeTouchIdRef.current;
      if (touchId === null) {
        if (pointer.current && event.target instanceof Node && el.contains(event.target) && event.cancelable) {
          event.preventDefault();
        }
        return;
      }
      const tracked = findTouch(event.changedTouches, touchId) ?? findTouch(event.touches, touchId);
      if (!tracked) return;
      if (event.cancelable) {
        event.preventDefault();
      }
      updateGestureMove(tracked.clientX, tracked.clientY);
    };

    const handleTouchEnd = (event: TouchEvent) => {
      const touchId = activeTouchIdRef.current;
      if (touchId === null) return;
      const ended = findTouch(event.changedTouches, touchId);
      const disappearedFromTouches = Boolean(event.touches) && findTouch(event.touches, touchId) === null;
      if (!ended && !disappearedFromTouches) return;
      if (ended) {
        updateGestureMove(ended.clientX, ended.clientY);
      }
      const handled = settleGesture();
      if (handled && event.cancelable) {
        event.preventDefault();
      }
    };

    const handleTouchCancel = (event: TouchEvent) => {
      const touchId = activeTouchIdRef.current;
      if (touchId === null) return;
      const cancelled = findTouch(event.changedTouches, touchId);
      const disappearedFromTouches = Boolean(event.touches) && findTouch(event.touches, touchId) === null;
      if (!cancelled && !disappearedFromTouches) return;
      activeTouchIdRef.current = null;
      releasePointer();
    };

    const handleWindowBlur = (event: FocusEvent) => {
      if (event.target !== window) return;
      if (activeTouchIdRef.current !== null || pointer.current !== null) {
        activeTouchIdRef.current = null;
        releasePointer();
      }
    };

    el.addEventListener('touchstart', handleTouchStart, { passive: false });
    window.addEventListener('touchmove', handleTouchMove, { passive: false });
    window.addEventListener('touchend', handleTouchEnd, { passive: false });
    window.addEventListener('touchcancel', handleTouchCancel, { passive: true });
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchCancel);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, []);

  useEffect(() => () => clearHoldTimer(), []);

  const label = inZone
    ? t('voice.cancel')
    : state === 'connecting'
      ? t('voice.connecting')
      : state === 'recording'
        ? t('voice.stopRecording')
        : state === 'finalizing'
          ? t('voice.transcribing')
          : state === 'uncertain'
            ? t('voice.checkStatus')
            : t('voice.startHint');

  return (
    <button
      ref={buttonRef}
      type="button"
      title={label}
      data-voice-mode={effectiveMode}
      data-voice-state={inZone ? 'cancelled' : state === 'idle' && hasHardError ? 'error' : state}
      data-voice-pressed={isPressed ? 'true' : undefined}
      data-voice-holding={isHoldBloomed ? 'true' : undefined}
      data-voice-shake={shake ? 'true' : undefined}
      aria-busy={state === 'connecting' || state === 'finalizing'}
      aria-label={label}
      aria-pressed={state === 'recording'}
      className={cn(
        'voice-action relative inline-flex h-10 w-10 shrink-0 touch-none select-none items-center justify-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
      )}
      disabled={isDisabled}
      onContextMenu={event => {
        // Suppress mobile long-press context menu on the voice trigger.
        event.preventDefault();
      }}
      onPointerDown={event => {
        if (isDisabled || event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        if (activeTouchIdRef.current !== null && pointer.current?.id === -1) {
          pointer.current.id = event.pointerId;
          return;
        }
        // A fresh primary press can follow an interrupted hold whose end was never delivered.
        beginGesture(event.pointerId, event.clientX, event.clientY, 'pointerdown');
      }}
      onPointerMove={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId) return;
        updateGestureMove(event.clientX, event.clientY);
      }}
      onPointerCancel={event => {
        // On mobile touch (iOS Safari / Android Chrome), dock layout transitions or slight drift
        // outside the 40px button can fire pointercancel while the finger is still physically down;
        // let the native window touchmove/touchend/touchcancel listeners keep owning the hold gesture.
        if (activeTouchIdRef.current !== null) return;
        if (pointer.current?.id === event.pointerId) {
          releasePointer();
        }
      }}
      onLostPointerCapture={event => {
        // On iOS touch, moving outside the 40px button or dock layout transitions can drop pointer capture
        // while the finger is still down (`activeTouchIdRef.current !== null`); native touchmove/touchend owns it.
        if (activeTouchIdRef.current !== null) return;
        if (pointer.current?.id === event.pointerId) releasePointer();
      }}
      onPointerUp={event => {
        const current = pointer.current;
        if (!current || current.id !== event.pointerId) return;
        updateGestureMove(event.clientX, event.clientY);
        settleGesture();
      }}
      onClick={event => {
        event.preventDefault();
        // Pointer/touch gestures were already handled. Keyboard/AT clicks have no pointer count.
        if (event.detail === 0) onToggle();
      }}
    >
      <span ref={meterRef} className="voice-meter" aria-hidden="true">
        <span className="voice-halo-pulse" />
        <span className="voice-halo-outer" />
        <span className="voice-halo" />
        {isHoldBloomed && !isDisabled && (
          <span
            className="voice-hold-hud"
            data-cancel-zone={inZone ? 'true' : undefined}
            aria-hidden="true"
          >
            <span className="voice-hold-hud-content">
              {inZone ? (
                <X className="size-3.5 shrink-0" strokeWidth={2.6} />
              ) : (
                <span className="voice-hold-hud-bars">
                  <i />
                  <i />
                  <i />
                </span>
              )}
              <span>
                {inZone
                  ? t('voice.releaseToCancel', { defaultValue: 'Release to cancel' })
                  : t('voice.releaseToSend', { defaultValue: 'Release to send' })}
              </span>
            </span>
            <span className="voice-hold-hud-caret" />
          </span>
        )}
      </span>
      {inZone ? (
        <X className="voice-action-icon relative z-[2] size-5" strokeWidth={2.35} />
      ) : state === 'connecting' || state === 'finalizing' ? (
        <Loader2 className="voice-action-icon relative z-[2] size-5 motion-safe:animate-spin" />
      ) : state === 'recording' ? (
        <ArrowUp className="voice-action-icon voice-dock-arrow relative z-[2] size-5" strokeWidth={2.5} />
      ) : state === 'uncertain' ? (
        <History className="voice-action-icon relative z-[2] size-[18px]" />
      ) : hasHardError ? (
        <CircleAlert className="voice-action-icon relative z-[2] size-[18px]" />
      ) : (
        <Mic
          className="voice-action-icon voice-mic-glyph relative z-[2] size-5"
          strokeWidth={2.15}
        />
      )}
    </button>
  );
}
