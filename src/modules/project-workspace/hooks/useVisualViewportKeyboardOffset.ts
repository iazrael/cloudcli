import { useEffect } from 'react';

import { recordViewportSample } from '@/shared/diagnostics/viewportDiagnostics';

/** Smallest visual-viewport shrinkage treated as a visible keyboard; anything less is layout noise. */
const MIN_KEYBOARD_HEIGHT_PX = 150;

/** Ignore pinch-zoomed viewports where visualViewport.height shrinks from zoom rather than a keyboard. */
const MAX_UNZOOMED_SCALE = 1.05;

/** Follow-up sync ticks after focusin to catch iOS Safari shifting visualViewport.offsetTop silently. */
const FOCUS_IN_RESYNC_DELAYS_MS = [50, 180, 380] as const;

/** Wait for iOS to finish its keyboard-hide animation before re-syncing after focus loss. */
const FOCUS_OUT_RESYNC_DELAY_MS = 350;

function getActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function isEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLInputElement) {
    const nonTextInputTypes = new Set(['button', 'checkbox', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);
    return !nonTextInputTypes.has(element.type.toLowerCase()) && !element.readOnly && !element.disabled;
  }
  if (element instanceof HTMLTextAreaElement) {
    return !element.readOnly && !element.disabled;
  }
  if (element instanceof HTMLElement && element.isContentEditable) {
    return true;
  }
  return false;
}

/**
 * Keeps fixed workspace surfaces pinned to the live visual viewport while an
 * iOS virtual keyboard is open.
 *
 * Pinning only `bottom` by `--keyboard-height` broke on iOS Safari whenever
 * Safari panned `visualViewport.offsetTop` or disagreed between
 * `window.innerHeight` and the fixed containing block (floating address bar /
 * keyboard accessory bar), clipping the top header off-screen and leaving a
 * blank band between the composer and the keyboard.
 *
 * Instead, while an editable element is focused and the visual viewport is
 * shrunk by a keyboard, we publish the exact visible rectangle
 * (`--visual-viewport-top`, `--visual-viewport-height`, `data-keyboard-open`)
 * so fixed shells track `[offsetTop, offsetTop + height]` directly.
 */
export function useVisualViewportKeyboardOffset() {
  useEffect(() => {
    const visualViewport = window.visualViewport;
    if (!visualViewport) {
      return undefined;
    }

    const root = document.documentElement;

    const clearKeyboardViewport = () => {
      root.style.setProperty('--keyboard-height', '0px');
      root.style.removeProperty('--visual-viewport-top');
      root.style.removeProperty('--visual-viewport-height');
      delete root.dataset.keyboardOpen;
    };

    const updateViewportGeometry = (trigger: string) => {
      // If no editable element has focus, the iOS virtual keyboard cannot be open.
      // Prevent stale viewport measurements or initial load glitches from resizing the shell.
      const active = getActiveElement();
      if (!isEditableElement(active)) {
        clearKeyboardViewport();
        recordViewportSample(trigger);
        return;
      }

      const scale = typeof visualViewport.scale === 'number' && Number.isFinite(visualViewport.scale)
        ? visualViewport.scale
        : 1;
      if (scale > MAX_UNZOOMED_SCALE) {
        clearKeyboardViewport();
        recordViewportSample(trigger);
        return;
      }

      const shrunkHeight = window.innerHeight - visualViewport.height;
      if (shrunkHeight < MIN_KEYBOARD_HEIGHT_PX) {
        clearKeyboardViewport();
        recordViewportSample(trigger);
        return;
      }

      const visibleTop = Math.max(0, Math.round(visualViewport.offsetTop));
      const visibleHeight = Math.max(0, Math.round(visualViewport.height));
      const keyboardHeight = Math.max(0, Math.round(shrunkHeight));

      root.style.setProperty('--keyboard-height', `${keyboardHeight}px`);
      root.style.setProperty('--visual-viewport-top', `${visibleTop}px`);
      root.style.setProperty('--visual-viewport-height', `${visibleHeight}px`);
      root.dataset.keyboardOpen = 'true';
      recordViewportSample(trigger);
    };

    updateViewportGeometry('mount');

    const handleVvResize = () => updateViewportGeometry('vv-resize');
    const handleVvScroll = () => updateViewportGeometry('vv-scroll');
    const handleWinResize = () => updateViewportGeometry('win-resize');
    const handleWinScroll = () => updateViewportGeometry('win-scroll');

    visualViewport.addEventListener('resize', handleVvResize);
    visualViewport.addEventListener('scroll', handleVvScroll);
    window.addEventListener('resize', handleWinResize);
    window.addEventListener('scroll', handleWinScroll, { passive: true });

    let focusTimers: ReturnType<typeof setTimeout>[] = [];

    const clearFocusTimers = () => {
      for (const timer of focusTimers) {
        clearTimeout(timer);
      }
      focusTimers = [];
    };

    const handleFocusIn = () => {
      clearFocusTimers();
      updateViewportGeometry('focusin');
      for (const delayMs of FOCUS_IN_RESYNC_DELAYS_MS) {
        focusTimers.push(setTimeout(() => updateViewportGeometry(`focusin-${delayMs}ms`), delayMs));
      }
    };

    const handleFocusOut = () => {
      clearFocusTimers();
      // Tick 1 (50ms): clear if focus didn't move to another editable control
      focusTimers.push(setTimeout(() => {
        updateViewportGeometry('focusout-50ms');
      }, 50));

      // Tick 2 (350ms): after iOS keyboard slide-down animation settles,
      // force clear and repair any lingering window scroll
      focusTimers.push(setTimeout(() => {
        updateViewportGeometry('focusout-350ms');
        if (!isEditableElement(getActiveElement()) && window.scrollY !== 0) {
          window.scrollTo(0, 0);
        }
      }, FOCUS_OUT_RESYNC_DELAY_MS));
    };

    // When returning from background (app switch, screen unlock) or BFCache restore,
    // iOS hides the virtual keyboard without a resize event. Resync immediately.
    const handleResume = () => {
      clearFocusTimers();
      updateViewportGeometry('resume');
    };

    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('pageshow', handleResume);

    return () => {
      clearFocusTimers();
      visualViewport.removeEventListener('resize', handleVvResize);
      visualViewport.removeEventListener('scroll', handleVvScroll);
      window.removeEventListener('resize', handleWinResize);
      window.removeEventListener('scroll', handleWinScroll);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('pageshow', handleResume);
      root.style.removeProperty('--keyboard-height');
      root.style.removeProperty('--visual-viewport-top');
      root.style.removeProperty('--visual-viewport-height');
      delete root.dataset.keyboardOpen;
    };
  }, []);
}
