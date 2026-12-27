import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

import {
  SWIPE_EDGE_ZONE_PX,
  computeSwipeProgress,
  isSwipeEdgeOrigin,
  isSwipeInsideOverlay,
  lockSwipeDirection,
  shouldOpenOnRelease,
} from '@/modules/project-workspace/utils/sidebarSwipeGesture';

/** Upper bound for env(safe-area-inset-left); anything past this is never a left-edge swipe. */
const MAX_SAFE_AREA_PX = 60;

/** Snap animation duration; matches the drawer's transition-transform duration-150 class. */
const SNAP_TRANSITION_CSS = '150ms ease-out';

/** Grace period covering the snap animation before inline styles are cleared. */
const SNAP_CLEANUP_DELAY_MS = 200;

/** Minimum interval between velocity samples taken during the drag. */
const VELOCITY_SAMPLE_INTERVAL_MS = 50;

/** Maximum touch travel (px) that still qualifies as a stationary tap for synthetic click/focus restoration. */
const TAP_SLOP_PX = 8;

/** Maximum press duration (ms) for a stationary left-edge touch to synthesize a tap instead of counting as a hold. */
const TAP_MAX_DURATION_MS = 350;

const INTERACTIVE_TAP_SELECTOR =
  'button, a[href], input, textarea, select, summary, label, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="switch"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

type SwipeGestureState = {
  touchId: number | null;
  startX: number;
  startY: number;
  startTime: number;
  suppressedTap: boolean;
  startClockMs: number;
  lastX: number;
  lastTime: number;
  startTarget: EventTarget | null;
  drawerWidthPx: number;
  locked: boolean;
  cancelled: boolean;
};

type PendingTapCandidate = {
  event: TouchEvent;
  target: Element;
};

function findTouch(touchList: TouchList, touchId: number): Touch | undefined {
  return Array.from(touchList).find((touch) => touch.identifier === touchId);
}

function isDisabledElement(element: HTMLElement): boolean {
  if (element.getAttribute('aria-disabled') === 'true') {
    return true;
  }
  return (
    (element instanceof HTMLButtonElement ||
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement) &&
    element.disabled
  );
}

/**
 * Restores native tap activation (focus or click) when `touchstart.preventDefault()`
 * suppressed WebKit's post-touch click synthesis on a control near the left edge,
 * unless the target already handled `touchend` itself.
 */
function activateTappedElement(rawTarget: Element): void {
  if (!rawTarget.isConnected) {
    return;
  }
  const interactive = rawTarget.closest<HTMLElement>(INTERACTIVE_TAP_SELECTOR);
  const target = interactive ?? (rawTarget instanceof HTMLElement ? rawTarget : null);
  if (!target || !target.isConnected || isDisabledElement(target)) {
    return;
  }
  if (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable ||
    (target instanceof HTMLInputElement &&
      !['button', 'file', 'image', 'color', 'checkbox', 'radio', 'submit', 'reset'].includes(target.type))
  ) {
    target.focus();
    return;
  }
  target.click();
}

/**
 * env()/constant() custom properties are not resolved by getComputedStyle on :root,
 * so measure the real inset through a throwaway probe element's padding.
 */
function measureSafeAreaLeft(): number {
  const probe = document.createElement('div');
  probe.style.position = 'fixed';
  probe.style.visibility = 'hidden';
  probe.style.paddingLeft = 'var(--safe-area-inset-left, 0px)';
  document.body.appendChild(probe);
  const px = Number.parseFloat(window.getComputedStyle(probe).paddingLeft);
  probe.remove();
  return Number.isFinite(px) ? px : 0;
}

type UseSidebarSwipeToOpenParams = {
  /** Only attach listeners while the mobile drawer is closed; swipe must never fight the open drawer. */
  enabled: boolean;
  onOpen: () => void;
  containerRef: RefObject<HTMLDivElement | null>;
  backdropRef: RefObject<HTMLButtonElement | null>;
  drawerRef: RefObject<HTMLDivElement | null>;
};

/**
 * Left-edge swipe-to-open gesture for the mobile sidebar drawer.
 *
 * Drag progress is applied imperatively (refs, zero React state) so a 60fps gesture
 * never re-renders the sidebar tree; React state is only touched once, via onOpen,
 * after the release decision. Listeners live on window: touches inside the open
 * drawer never reach it because the drawer panel stops touch propagation.
 */
export function useSidebarSwipeToOpen({
  enabled,
  onOpen,
  containerRef,
  backdropRef,
  drawerRef,
}: UseSidebarSwipeToOpenParams): void {
  // Per-gesture bookkeeping lives in a ref: it mutates at touch frequency and must not trigger renders.
  const gestureRef = useRef<SwipeGestureState>({
    touchId: null,
    startX: 0,
    startY: 0,
    startTime: 0,
    suppressedTap: false,
    startClockMs: 0,
    lastX: 0,
    lastTime: 0,
    startTarget: null,
    drawerWidthPx: 0,
    locked: false,
    cancelled: false,
  });
  // Preserve the candidate until child touchend handlers have had a chance to prevent activation.
  const pendingTapRef = useRef<PendingTapCandidate | null>(null);
  // Ignore the cancellation we dispatch to the child while taking over its gesture.
  const syntheticCancelEventRef = useRef<Event | null>(null);
  const cleanupTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const resetInlineStyles = () => {
      const panel = drawerRef.current;
      const backdrop = backdropRef.current;
      const container = containerRef.current;
      if (panel) {
        panel.style.transition = '';
        panel.style.transform = '';
      }
      if (backdrop) {
        backdrop.style.transition = '';
        backdrop.style.opacity = '';
      }
      if (container) {
        container.style.display = '';
        container.style.pointerEvents = '';
        container.style.visibility = '';
        container.style.opacity = '';
      }
    };

    /** Drop any in-flight gesture and clear drag styles; safe to call when no gesture is active. */
    const teardownGesture = () => {
      gestureRef.current.touchId = null;
      gestureRef.current.startTarget = null;
      pendingTapRef.current = null;
      resetInlineStyles();
    };

    const dispatchChildTouchCancel = (target: EventTarget | null, activeTouch: Touch) => {
      if (!(target instanceof Element) || !target.isConnected) {
        return;
      }
      const cancelEvent = new Event('touchcancel', { bubbles: true, cancelable: false });
      Object.defineProperty(cancelEvent, 'touches', { value: [] });
      Object.defineProperty(cancelEvent, 'targetTouches', { value: [] });
      Object.defineProperty(cancelEvent, 'changedTouches', { value: [activeTouch] });
      syntheticCancelEventRef.current = cancelEvent;
      try {
        target.dispatchEvent(cancelEvent);
      } finally {
        syntheticCancelEventRef.current = null;
      }
    };

    const applyProgress = (progress: number) => {
      const panel = drawerRef.current;
      const backdrop = backdropRef.current;
      const container = containerRef.current;
      if (!panel || !backdrop || !container) {
        return;
      }
      container.style.display = 'flex';
      container.style.pointerEvents = 'auto';
      container.style.visibility = 'visible';
      container.style.opacity = '1';
      panel.style.transition = 'none';
      backdrop.style.transition = 'none';
      panel.style.transform = `translateX(${(progress - 1) * 100}%)`;
      // backdrop is bg-background/60, so element opacity 1 is the intended final look.
      backdrop.style.opacity = String(progress);
    };

    const finishGesture = (open: boolean) => {
      const panel = drawerRef.current;
      const backdrop = backdropRef.current;
      const container = containerRef.current;
      if (!panel || !backdrop || !container) {
        if (open) {
          onOpen();
        }
        return;
      }
      panel.style.transition = `transform ${SNAP_TRANSITION_CSS}`;
      backdrop.style.transition = `opacity ${SNAP_TRANSITION_CSS}`;
      container.style.display = 'flex';
      container.style.pointerEvents = open ? 'auto' : 'none';
      container.style.visibility = 'visible';
      container.style.opacity = open ? '1' : '0';
      panel.style.transform = open ? 'translateX(0)' : 'translateX(-100%)';
      backdrop.style.opacity = open ? '1' : '0';
      if (open) {
        onOpen();
      }
      cleanupTimerRef.current = window.setTimeout(() => {
        cleanupTimerRef.current = null;
        resetInlineStyles();
      }, SNAP_CLEANUP_DELAY_MS);
    };

    const handleTouchStart = (event: TouchEvent) => {
      pendingTapRef.current = null;
      const state = gestureRef.current;
      if (event.touches.length !== 1) {
        if (state.touchId !== null && !state.locked) {
          teardownGesture();
        }
        return;
      }
      const [touch] = event.touches;
      if (!touch || touch.clientX > SWIPE_EDGE_ZONE_PX + MAX_SAFE_AREA_PX) {
        return;
      }
      if (drawerRef.current && event.target instanceof Node && drawerRef.current.contains(event.target)) {
        return;
      }
      if (isSwipeInsideOverlay(event.target)) {
        return;
      }
      if (!isSwipeEdgeOrigin(touch.clientX, measureSafeAreaLeft())) {
        return;
      }
      // Preempt iOS WebKit's native UIScreenEdgePanGestureRecognizer on touchstart;
      // waiting until touchmove is too late because WebKit claims edge-back at touchstart.
      if (event.cancelable) {
        event.preventDefault();
      }
      const panel = drawerRef.current;
      state.touchId = touch.identifier;
      state.startX = touch.clientX;
      state.startY = touch.clientY;
      state.startTime = event.timeStamp;
      state.suppressedTap = event.defaultPrevented;
      state.startClockMs = Date.now();
      state.lastX = touch.clientX;
      state.lastTime = event.timeStamp;
      state.startTarget = event.target;
      state.drawerWidthPx = panel ? panel.getBoundingClientRect().width : 0;
      state.locked = false;
      state.cancelled = false;
    };

    const handleTouchMove = (event: TouchEvent) => {
      const state = gestureRef.current;
      if (state.touchId === null || state.cancelled) {
        return;
      }
      if (event.touches.length > 1 && !state.locked) {
        teardownGesture();
        return;
      }
      const touch = findTouch(event.touches, state.touchId);
      if (!touch) {
        return;
      }
      if (!state.locked) {
        const lock = lockSwipeDirection(
          { x: state.startX, y: state.startY },
          { x: touch.clientX, y: touch.clientY },
        );
        if (lock === 'vertical' || lock === 'cancelled') {
          state.cancelled = true;
          return;
        }
        if (lock !== 'horizontal') {
          return;
        }
        // When the closed mobile drawer rests at `display: none`, wake it synchronously on
        // horizontal lock so `getBoundingClientRect().width` measures the live panel width.
        if (state.drawerWidthPx <= 0) {
          const container = containerRef.current;
          const panel = drawerRef.current;
          if (container && panel) {
            container.style.display = 'flex';
            container.style.visibility = 'hidden';
            state.drawerWidthPx = panel.getBoundingClientRect().width;
          }
        }
        if (state.drawerWidthPx <= 0) {
          state.cancelled = true;
          resetInlineStyles();
          return;
        }
        // A tap during snap-back still needs the pending cleanup. Only a new drag supersedes it.
        if (cleanupTimerRef.current !== null) {
          window.clearTimeout(cleanupTimerRef.current);
          cleanupTimerRef.current = null;
        }
        const targetToCancel = state.startTarget;
        state.startTarget = null;
        state.locked = true;
        state.lastX = state.startX;
        state.lastTime = state.startTime;
        dispatchChildTouchCancel(targetToCancel, touch);
      }
      if (event.cancelable) {
        event.preventDefault();
      }
      event.stopPropagation();
      applyProgress(computeSwipeProgress(touch.clientX - state.startX, state.drawerWidthPx));
      if (event.timeStamp - state.lastTime >= VELOCITY_SAMPLE_INTERVAL_MS) {
        state.lastX = touch.clientX;
        state.lastTime = event.timeStamp;
      }
    };

    const handleTouchEndCapture = (event: TouchEvent, allowOpen: boolean) => {
      if (event === syntheticCancelEventRef.current) {
        return;
      }
      const state = gestureRef.current;
      if (state.touchId === null) {
        return;
      }
      const ended = findTouch(event.changedTouches, state.touchId);
      if (!ended) {
        return;
      }
      const {
        locked,
        cancelled,
        startTarget,
        startX,
        startY,
        startTime,
        startClockMs,
        lastX,
        lastTime,
        drawerWidthPx,
      } = state;
      state.touchId = null;
      state.startTarget = null;
      if (!locked) {
        if (allowOpen && state.suppressedTap && !cancelled && startTarget instanceof Element) {
          const movedPx = Math.hypot(ended.clientX - startX, ended.clientY - startY);
          const elapsedMs = Math.max(event.timeStamp - startTime, Date.now() - startClockMs);
          if (movedPx < TAP_SLOP_PX && elapsedMs <= TAP_MAX_DURATION_MS) {
            pendingTapRef.current = { event, target: startTarget };
          }
        }
        return;
      }
      if (event.cancelable) {
        event.preventDefault();
      }
      event.stopPropagation();
      const dtMs = Math.max(1, event.timeStamp - lastTime);
      const velocity = (ended.clientX - lastX) / dtMs;
      const progress = computeSwipeProgress(ended.clientX - startX, drawerWidthPx);
      finishGesture(allowOpen && shouldOpenOnRelease(progress, velocity));
    };

    const handleTouchEndBubble = (event: TouchEvent) => {
      const pending = pendingTapRef.current;
      if (!pending || pending.event !== event) {
        return;
      }
      pendingTapRef.current = null;
      if (event.defaultPrevented) {
        return;
      }
      activateTappedElement(pending.target);
    };

    const handleTouchEndCaptureEvent = (event: TouchEvent) => handleTouchEndCapture(event, true);
    const handleTouchCancelCaptureEvent = (event: TouchEvent) => handleTouchEndCapture(event, false);

    window.addEventListener('touchstart', handleTouchStart, { capture: true, passive: false });
    window.addEventListener('touchmove', handleTouchMove, { capture: true, passive: false });
    window.addEventListener('touchend', handleTouchEndCaptureEvent, { capture: true, passive: false });
    window.addEventListener('touchend', handleTouchEndBubble);
    window.addEventListener('touchcancel', handleTouchCancelCaptureEvent, { capture: true, passive: false });

    return () => {
      window.removeEventListener('touchstart', handleTouchStart, { capture: true });
      window.removeEventListener('touchmove', handleTouchMove, { capture: true });
      window.removeEventListener('touchend', handleTouchEndCaptureEvent, { capture: true });
      window.removeEventListener('touchend', handleTouchEndBubble);
      window.removeEventListener('touchcancel', handleTouchCancelCaptureEvent, { capture: true });
      if (cleanupTimerRef.current !== null) {
        window.clearTimeout(cleanupTimerRef.current);
        cleanupTimerRef.current = null;
      }
      // Never leave inline drag styles behind if the effect tears down mid-gesture.
      teardownGesture();
    };
  }, [enabled, onOpen, containerRef, backdropRef, drawerRef]);
}
