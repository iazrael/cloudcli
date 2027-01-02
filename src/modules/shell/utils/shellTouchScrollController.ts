/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Sources:
 *   - src/frontend/src/hooks/useXTerm.ts
 *   - src/frontend/src/components/TerminalPane/TerminalPane.tsx
 *
 * Local adaptations for CloudCLI:
 *   - Centralizes xterm private `_core._renderService` cell-dimension access in one helper with safe fallback.
 *   - Fully intercepts capture-phase touch sequences (`touchstart`/`touchmove`/`touchend`/`touchcancel`) so xterm never receives orphaned sub-threshold `touchmove` events.
 *   - Updates `wasAtBottom` synchronously (0ms) on user scroll while throttling React UI indicator updates.
 *
 * MIT License
 * Copyright (c) 2025 TermBeam Contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import type { Terminal } from '@xterm/xterm';

import { resolveTerminalLinkAtClientPoint } from '@/modules/shell/utils/shellTerminalLinks';
import { DEFAULT_TERMINAL_FONT_SIZE } from '@/shared/constants';
import type { ShellTouchScrollController } from '@/shared/types';
import { isTouchCapableEnvironment } from '@/shared/utils';

const MIN_TERMINAL_FONT_SIZE = 8;
const MAX_TERMINAL_FONT_SIZE = 32;

const TOUCH_FOCUS_GUARD_MS = 700;
const TAP_THRESHOLD_PX = 10;
const SCROLL_CLAIM_PX = 4;
const LONG_PRESS_MOVE_LIMIT_PX = 8;
const LONG_PRESS_DELAY_MS = 550;
const PINCH_ZOOM_THROTTLE_MS = 50;
const SCROLL_UI_THROTTLE_MS = 80;

type XtermWithPrivateCore = Terminal & {
  _core?: {
    _renderService?: {
      clear?: () => void;
      dimensions?: {
        css?: {
          cell?: {
            width?: number;
            height?: number;
          };
        };
      };
    };
  };
};

export function clampTerminalFontSize(raw: unknown): number {
  const num =
    typeof raw === 'number' && Number.isFinite(raw)
      ? Math.round(raw)
      : DEFAULT_TERMINAL_FONT_SIZE;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, num));
}

export function isSmallTouchScreen(): boolean {
  return isTouchCapableEnvironment() && typeof window !== 'undefined' && window.innerWidth < 768;
}

/**
 * Single isolated boundary accessing xterm's private `_core._renderService` cell
 * dimensions to utilize full mobile width without scrollbar reservation.
 * Returns `false` if unavailable so callers fall back cleanly to `FitAddon.fit()`.
 */
export function fitSmallTouchTerminalCellGrid(terminal: Terminal): boolean {
  if (!isSmallTouchScreen()) {
    return false;
  }

  const renderService = (terminal as XtermWithPrivateCore)._core?._renderService;
  const cell = renderService?.dimensions?.css?.cell;
  const el = terminal.element;
  if (
    !cell ||
    typeof cell.width !== 'number' ||
    cell.width <= 0 ||
    typeof cell.height !== 'number' ||
    cell.height <= 0 ||
    !el?.parentElement
  ) {
    return false;
  }

  const parentStyle = window.getComputedStyle(el.parentElement);
  const parentH = Number.parseInt(parentStyle.height, 10);
  const parentW = Math.max(0, Number.parseInt(parentStyle.width, 10));
  const elStyle = window.getComputedStyle(el);
  const availH =
    parentH -
    (Number.parseInt(elStyle.paddingTop, 10) || 0) -
    (Number.parseInt(elStyle.paddingBottom, 10) || 0);
  const availW =
    parentW -
    (Number.parseInt(elStyle.paddingLeft, 10) || 0) -
    (Number.parseInt(elStyle.paddingRight, 10) || 0);

  if (availW <= 0 || availH <= 0) {
    return false;
  }

  const cols = Math.max(2, Math.floor(availW / cell.width));
  const rows = Math.max(1, Math.floor(availH / cell.height));
  if (terminal.rows !== rows || terminal.cols !== cols) {
    renderService?.clear?.();
    terminal.resize?.(cols, rows);
  }
  return true;
}

type ScrollUiSnapshot = {
  showScrollToBottom: boolean;
  clearUnread: boolean;
  markUnread: boolean;
};

type InstallShellTouchAndScrollOptions = {
  terminalContainer: HTMLDivElement;
  terminal: Terminal;
  helperTextarea: HTMLTextAreaElement | null;
  getFontSize: () => number;
  onPinchFontSize: (nextSize: number) => void;
  onLongPressCopy: () => void;
  onTapLink?: (url: string) => void;
  onTapTerminalWithoutLink?: () => void;
  onScrollUiChange: (update: ScrollUiSnapshot) => void;
};

export function installShellTouchAndScrollController({
  terminalContainer,
  terminal,
  helperTextarea,
  getFontSize,
  onPinchFontSize,
  onLongPressCopy,
  onTapLink,
  onTapTerminalWithoutLink,
  onScrollUiChange,
}: InstallShellTouchAndScrollOptions): ShellTouchScrollController {
  const viewportEl = terminalContainer.querySelector<HTMLElement>('.xterm-viewport');

  let wasAtBottom = true;
  let lastEmittedAtBottom = true;
  let programmaticScroll = false;
  let lastTouchFocusAt = 0;

  let scrollUiThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingUiAtBottom: boolean | null = null;
  let autoScrollRaf: number | null = null;
  let tapMouseTimer: ReturnType<typeof setTimeout> | null = null;

  const inTouchFocusWindow = (): boolean => {
    return (
      isTouchCapableEnvironment() &&
      Date.now() - lastTouchFocusAt < TOUCH_FOCUS_GUARD_MS
    );
  };

  const recordUserTouchFocus = (): void => {
    if (isTouchCapableEnvironment()) {
      lastTouchFocusAt = Date.now();
    }
  };

  const emitScrollUiAtBottom = (atBottom: boolean, force = false): void => {
    if (!force && atBottom === lastEmittedAtBottom) {
      return;
    }
    lastEmittedAtBottom = atBottom;
    onScrollUiChange({
      showScrollToBottom: !atBottom,
      clearUnread: atBottom,
      markUnread: false,
    });
  };

  const scheduleScrollUiUpdate = (atBottom: boolean): void => {
    if (scrollUiThrottleTimer === null) {
      emitScrollUiAtBottom(atBottom);
      scrollUiThrottleTimer = setTimeout(() => {
        scrollUiThrottleTimer = null;
        if (pendingUiAtBottom !== null) {
          const trailing = pendingUiAtBottom;
          pendingUiAtBottom = null;
          emitScrollUiAtBottom(trailing);
        }
      }, SCROLL_UI_THROTTLE_MS);
    } else {
      pendingUiAtBottom = atBottom;
    }
  };

  const computeAtBottom = (source: 'xterm-buffer' | 'combined'): boolean => {
    const activeBuf = terminal.buffer?.active;
    let bufAtBottom = true;
    if (
      activeBuf &&
      typeof activeBuf.viewportY === 'number' &&
      typeof activeBuf.baseY === 'number'
    ) {
      bufAtBottom = activeBuf.viewportY >= activeBuf.baseY;
    }
    if (source === 'xterm-buffer') {
      return bufAtBottom;
    }

    let domAtBottom = true;
    if (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight + 4) {
      const remainingPx =
        viewportEl.scrollHeight - viewportEl.scrollTop - viewportEl.clientHeight;
      domAtBottom = remainingPx <= 8;
    }
    return bufAtBottom && domAtBottom;
  };

  const syncAtBottomImmediately = (atBottom: boolean): void => {
    wasAtBottom = atBottom;
    if (!atBottom && autoScrollRaf !== null) {
      window.cancelAnimationFrame(autoScrollRaf);
      autoScrollRaf = null;
    }
    scheduleScrollUiUpdate(atBottom);
  };

  const handleXtermScroll = (): void => {
    if (programmaticScroll) {
      return;
    }
    syncAtBottomImmediately(computeAtBottom('xterm-buffer'));
  };

  const handleDomViewportScroll = (): void => {
    if (programmaticScroll) {
      return;
    }
    syncAtBottomImmediately(computeAtBottom('combined'));
  };

  const handleWheel = (event: WheelEvent): void => {
    if (programmaticScroll) {
      return;
    }
    const activeBuf = terminal.buffer?.active;
    const hasScrollableHistory =
      Boolean(activeBuf && typeof activeBuf.baseY === 'number' && activeBuf.baseY > 0) ||
      Boolean(viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight + 4);
    if (event.deltaY < 0 && hasScrollableHistory) {
      // Immediately lock off-bottom on upward wheel before the next animation frame can auto-scroll.
      syncAtBottomImmediately(false);
      return;
    }
    syncAtBottomImmediately(computeAtBottom('combined'));
  };

  const notifyOutputReceived = (): void => {
    if (!wasAtBottom) {
      lastEmittedAtBottom = false;
      onScrollUiChange({
        showScrollToBottom: true,
        clearUnread: false,
        markUnread: true,
      });
    }
  };

  const scrollSub = terminal.onScroll?.(handleXtermScroll);
  const writeParsedSub = terminal.onWriteParsed?.(() => {
    if (!wasAtBottom) {
      notifyOutputReceived();
      return;
    }
    if (autoScrollRaf !== null) {
      return;
    }
    autoScrollRaf = window.requestAnimationFrame(() => {
      autoScrollRaf = null;
      if (!wasAtBottom) {
        return;
      }
      const activeBuf = terminal.buffer?.active;
      if (activeBuf && activeBuf.viewportY < activeBuf.baseY) {
        programmaticScroll = true;
        terminal.scrollToBottom?.();
        programmaticScroll = false;
      }
    });
  });

  terminal.element?.addEventListener('wheel', handleWheel, { passive: true });
  viewportEl?.addEventListener('scroll', handleDomViewportScroll, { passive: true });

  let pinchActive = false;
  let pinchStartDist = 0;
  let pinchStartFont = DEFAULT_TERMINAL_FONT_SIZE;
  let pinchThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPinchFontSize: number | null = null;

  let touchTracking = false;
  let scrollClaimed = false;
  let longPressTriggered = false;
  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let lastMoveTime = 0;
  let scrollVelocity = 0;
  let coastRaf = 0;
  let startTarget: Element | null = null;

  const cancelLongPress = (): void => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };

  const cancelCoast = (): void => {
    if (coastRaf) {
      window.cancelAnimationFrame(coastRaf);
      coastRaf = 0;
    }
  };

  const getTouchPairDistance = (touches: TouchList): number => {
    const first = touches[0]!;
    const second = touches[1]!;
    return Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
  };

  const onTouchStart = (event: TouchEvent): void => {
    // Take complete ownership of the touch lifecycle so xterm's internal touch handlers
    // never observe partial or unpaired touchmove events with stale coordinates.
    event.stopPropagation();
    cancelCoast();

    if (event.touches.length === 2) {
      event.preventDefault();
      cancelLongPress();
      touchTracking = false;
      scrollClaimed = false;
      pinchActive = true;
      pinchStartDist = getTouchPairDistance(event.touches);
      pinchStartFont = getFontSize();
      return;
    }

    if (event.touches.length !== 1) {
      cancelLongPress();
      pinchActive = false;
      touchTracking = false;
      return;
    }

    const touch = event.touches[0]!;
    pinchActive = false;
    touchTracking = true;
    scrollClaimed = false;
    longPressTriggered = false;
    startX = touch.clientX;
    startY = touch.clientY;
    lastY = touch.clientY;
    lastMoveTime = performance.now();
    scrollVelocity = 0;
    startTarget = event.target as Element | null;

    cancelLongPress();
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      if (!touchTracking || scrollClaimed || pinchActive) {
        return;
      }
      longPressTriggered = true;
      helperTextarea?.blur();
      onLongPressCopy();
    }, LONG_PRESS_DELAY_MS);
  };

  const onTouchMove = (event: TouchEvent): void => {
    // Always stop propagation to prevent xterm from computing huge jump deltas
    // against stale internal touchstart state on sub-threshold (< 4px) moves.
    event.stopPropagation();

    if (pinchActive && event.touches.length === 2 && pinchStartDist > 0) {
      event.preventDefault();
      const dist = getTouchPairDistance(event.touches);
      const nextSize = clampTerminalFontSize(pinchStartFont * (dist / pinchStartDist));
      if (pinchThrottleTimer === null) {
        onPinchFontSize(nextSize);
        pinchThrottleTimer = setTimeout(() => {
          pinchThrottleTimer = null;
          if (pendingPinchFontSize !== null) {
            const trailingSize = pendingPinchFontSize;
            pendingPinchFontSize = null;
            onPinchFontSize(trailingSize);
          }
        }, PINCH_ZOOM_THROTTLE_MS);
      } else {
        pendingPinchFontSize = nextSize;
      }
      return;
    }

    if (!touchTracking || event.touches.length !== 1 || longPressTriggered) {
      cancelLongPress();
      event.preventDefault();
      return;
    }

    const touch = event.touches[0]!;
    const totalMove = Math.hypot(touch.clientX - startX, touch.clientY - startY);
    if (totalMove > LONG_PRESS_MOVE_LIMIT_PX) {
      cancelLongPress();
    }

    const y = touch.clientY;
    if (!scrollClaimed) {
      if (Math.abs(y - startY) < SCROLL_CLAIM_PX) {
        event.preventDefault();
        return;
      }
      scrollClaimed = true;
      cancelLongPress();
    }

    event.preventDefault();

    const now = performance.now();
    const dt = now - lastMoveTime;
    const dy = lastY - y;

    if (Math.abs(dy) >= 1) {
      const isAlt = terminal.buffer?.active?.type === 'alternate';
      if (isAlt && viewportEl) {
        viewportEl.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: dy,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            bubbles: true,
            cancelable: true,
          }),
        );
      } else if (viewportEl) {
        if (dt > 0) {
          scrollVelocity = dy / dt;
        }
        viewportEl.scrollTop += dy;
        syncAtBottomImmediately(computeAtBottom('combined'));
      }
      lastY = y;
      lastMoveTime = now;
    }
  };

  const runMomentumCoast = (): void => {
    scrollVelocity *= 0.96;
    if (Math.abs(scrollVelocity) < 0.05 || !viewportEl) {
      coastRaf = 0;
      syncAtBottomImmediately(computeAtBottom('combined'));
      return;
    }
    const prevTop = viewportEl.scrollTop;
    viewportEl.scrollTop += scrollVelocity * 16;
    syncAtBottomImmediately(computeAtBottom('combined'));
    if (viewportEl.scrollTop === prevTop) {
      coastRaf = 0;
      return;
    }
    coastRaf = window.requestAnimationFrame(runMomentumCoast);
  };

  const onTouchEnd = (event: TouchEvent): void => {
    event.stopPropagation();
    cancelLongPress();

    if (pinchActive) {
      if (event.touches.length === 0) {
        pinchActive = false;
        if (pinchThrottleTimer !== null) {
          clearTimeout(pinchThrottleTimer);
          pinchThrottleTimer = null;
        }
        if (pendingPinchFontSize !== null) {
          const finalPinchSize = pendingPinchFontSize;
          pendingPinchFontSize = null;
          onPinchFontSize(finalPinchSize);
        }
      }
      event.preventDefault();
      return;
    }

    if (!touchTracking) {
      return;
    }
    touchTracking = false;

    if (longPressTriggered) {
      longPressTriggered = false;
      event.preventDefault();
      return;
    }

    const isAlt = terminal.buffer?.active?.type === 'alternate';
    if (scrollClaimed) {
      event.preventDefault();
      if (!isAlt && Math.abs(scrollVelocity) > 0.15) {
        coastRaf = window.requestAnimationFrame(runMomentumCoast);
      }
      return;
    }

    const changed = event.changedTouches[0];
    if (!changed) {
      return;
    }
    const dx = Math.abs(changed.clientX - startX);
    const dy = Math.abs(changed.clientY - startY);
    if (
      dx < TAP_THRESHOLD_PX &&
      dy < TAP_THRESHOLD_PX &&
      startTarget &&
      terminalContainer.contains(startTarget)
    ) {
      const tappedUrl = onTapLink
        ? resolveTerminalLinkAtClientPoint(terminal, changed.clientX, changed.clientY)
        : null;
      if (tappedUrl && onTapLink) {
        if (tapMouseTimer !== null) {
          clearTimeout(tapMouseTimer);
          tapMouseTimer = null;
        }
        event.preventDefault();
        onTapLink(tappedUrl);
        return;
      }

      onTapTerminalWithoutLink?.();
      lastTouchFocusAt = Date.now();
      terminal.focus?.();
      helperTextarea?.focus({ preventScroll: true });

      const xtermEl = terminal.element;
      if (xtermEl) {
        const tapX = startX;
        const tapY = startY;
        if (tapMouseTimer !== null) {
          clearTimeout(tapMouseTimer);
        }
        tapMouseTimer = setTimeout(() => {
          tapMouseTimer = null;
          if (inTouchFocusWindow()) {
            return;
          }
          if (helperTextarea && document.activeElement !== helperTextarea) {
            return;
          }
          const mouseInit: MouseEventInit = {
            clientX: tapX,
            clientY: tapY,
            button: 0,
            buttons: 1,
            bubbles: true,
            cancelable: true,
          };
          xtermEl.dispatchEvent(new MouseEvent('mousedown', mouseInit));
          xtermEl.dispatchEvent(new MouseEvent('mouseup', { ...mouseInit, buttons: 0 }));
        }, TOUCH_FOCUS_GUARD_MS + 150);
      }

      event.preventDefault();
    }
  };

  const onTouchCancel = (event: TouchEvent): void => {
    event.stopPropagation();
    cancelLongPress();
    cancelCoast();
    if (pinchThrottleTimer !== null) {
      clearTimeout(pinchThrottleTimer);
      pinchThrottleTimer = null;
    }
    pendingPinchFontSize = null;
    pinchActive = false;
    touchTracking = false;
    scrollClaimed = false;
    longPressTriggered = false;
  };

  terminalContainer.addEventListener('touchstart', onTouchStart, {
    capture: true,
    passive: false,
  });
  terminalContainer.addEventListener('touchmove', onTouchMove, {
    capture: true,
    passive: false,
  });
  terminalContainer.addEventListener('touchend', onTouchEnd, {
    capture: true,
    passive: false,
  });
  terminalContainer.addEventListener('touchcancel', onTouchCancel, {
    capture: true,
  });

  const scrollToBottom = (): void => {
    cancelCoast();
    if (autoScrollRaf !== null) {
      window.cancelAnimationFrame(autoScrollRaf);
      autoScrollRaf = null;
    }
    if (scrollUiThrottleTimer !== null) {
      clearTimeout(scrollUiThrottleTimer);
      scrollUiThrottleTimer = null;
    }
    pendingUiAtBottom = null;

    programmaticScroll = true;
    terminal.scrollToBottom?.();
    if (viewportEl) {
      viewportEl.scrollTop = viewportEl.scrollHeight;
    }
    programmaticScroll = false;

    wasAtBottom = true;
    emitScrollUiAtBottom(true, true);
  };

  const dispose = (): void => {
    cancelLongPress();
    cancelCoast();
    if (pinchThrottleTimer !== null) {
      clearTimeout(pinchThrottleTimer);
      pinchThrottleTimer = null;
    }
    if (scrollUiThrottleTimer !== null) {
      clearTimeout(scrollUiThrottleTimer);
      scrollUiThrottleTimer = null;
    }
    if (tapMouseTimer !== null) {
      clearTimeout(tapMouseTimer);
      tapMouseTimer = null;
    }
    if (autoScrollRaf !== null) {
      window.cancelAnimationFrame(autoScrollRaf);
      autoScrollRaf = null;
    }

    terminalContainer.removeEventListener('touchstart', onTouchStart, { capture: true });
    terminalContainer.removeEventListener('touchmove', onTouchMove, { capture: true });
    terminalContainer.removeEventListener('touchend', onTouchEnd, { capture: true });
    terminalContainer.removeEventListener('touchcancel', onTouchCancel, { capture: true });
    terminal.element?.removeEventListener('wheel', handleWheel);
    viewportEl?.removeEventListener('scroll', handleDomViewportScroll);

    scrollSub?.dispose?.();
    writeParsedSub?.dispose?.();
  };

  return {
    isAtBottom: () => wasAtBottom,
    inTouchFocusWindow,
    recordUserTouchFocus,
    notifyOutputReceived,
    scrollToBottom,
    dispose,
  };
}
