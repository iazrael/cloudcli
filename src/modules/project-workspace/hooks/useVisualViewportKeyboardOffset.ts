import { useEffect } from 'react';

import { recordViewportSample } from '@/shared/diagnostics/viewportDiagnostics';

/** Smallest viewport shrinkage treated as a visible keyboard; anything less is layout noise. */
const MIN_KEYBOARD_HEIGHT_PX = 150;

/** Ignore pinch-zoomed viewports where visualViewport.height shrinks from zoom rather than a keyboard. */
const MAX_UNZOOMED_SCALE = 1.05;

/** Follow-up sync ticks after focusin to catch iOS Safari settling keyboard geometry past 400ms. */
const FOCUS_IN_RESYNC_DELAYS_MS = [50, 180, 380, 550] as const;

/** Wait for iOS to finish its keyboard-hide animation before re-syncing after focus loss. */
const FOCUS_OUT_RESYNC_DELAYS_MS = [50, 220, 450] as const;

/** Follow-up sync ticks when returning from background/BFCache while iOS restores full-screen bounds. */
const RESUME_RESYNC_DELAYS_MS = [50, 200, 450] as const;

/** Grace window during keyboard dismissal / app resume where transient shrunk heights cannot lower the unfocused baseline. */
const LAYOUT_RECOVERY_GUARD_MS = 600;

/** Max attempts to reset stale document scrollY per keyboard-open session (prevents scroll-fight loops). */
const MAX_SCROLL_RESET_ATTEMPTS = 3;

/** Cooldown between scrollTo(0, 0) attempts so same-tick resize+scroll bursts count as one attempt. */
const SCROLL_RESET_COOLDOWN_MS = 80;

function isIosWebKitDevice(): boolean {
  return typeof window !== 'undefined' && Boolean(window.CSS?.supports?.('-webkit-touch-callout', 'none'));
}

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

function readLayoutViewportHeight(): number {
  const clientHeight = document.documentElement.clientHeight;
  return clientHeight > 0 ? clientHeight : window.innerHeight;
}

function createFixedViewportProbe(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.body) {
    return null;
  }
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.dataset.keyboardViewportProbe = 'true';
  el.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;pointer-events:none;visibility:hidden;z-index:-1;';
  document.body.appendChild(el);
  return el;
}

/**
 * Keeps fixed workspace surfaces pinned cleanly to the visible canvas while a
 * mobile virtual keyboard is open.
 *
 * Handles both iOS Safari keyboard geometry models observed on real devices:
 *
 * 1. `interactive-widget=resizes-content` (iOS 27 Safari): the browser shrinks
 *    `documentElement.clientHeight` to the real canvas above the keyboard and
 *    floating address pill (e.g. 695 → 345px). In non-PWA Safari, the pre-resize
 *    focus pan leaves `scrollY` clamped to `adjustedContentInset.bottom` (98px)
 *    instead of 0, shifting `WKContentView` up to `[-98, 247]` so anything placed
 *    below `vy = 247` (`layout_y > 345`) is hard-clipped behind bare scroll-view
 *    background. Once WebKit's fixed containing block settles, reset `scrollY` to 0
 *    (bounded to avoid scroll-fight loops) to restore the full `[0, 345]` canvas,
 *    and cap height to `fix0Bottom` whenever a negative `fix0Top` persists so the
 *    composer never extends past `WKContentView`'s bottom edge.
 *
 * 2. Classic iOS 15–18 Safari (layout viewport stays 695px while
 *    `visualViewport.height` shrinks to 345px): lock height to
 *    `visualViewport.height` and track `offsetTop` / `-fixedProbe.top`.
 */
export function useVisualViewportKeyboardOffset() {
  useEffect(() => {
    const visualViewport = window.visualViewport;
    if (!visualViewport) {
      return undefined;
    }

    const root = document.documentElement;
    const fixedProbe = createFixedViewportProbe();

    let lastViewportWidth = window.innerWidth;
    let unfocusedLayoutHeight = readLayoutViewportHeight();
    let layoutRecoveryUntil = -Infinity;
    let isLifecycleBlurring = false;
    let scrollResetAttempts = 0;
    let lastScrollResetAt = -Infinity;

    const clearKeyboardViewport = () => {
      scrollResetAttempts = 0;
      lastScrollResetAt = -Infinity;
      root.style.setProperty('--keyboard-height', '0px');
      root.style.removeProperty('--visual-viewport-top');
      root.style.removeProperty('--visual-viewport-height');
      delete root.dataset.keyboardOpen;
    };

    const updateViewportGeometry = (trigger: string) => {
      const currentWidth = window.innerWidth;
      const docClientHeight = readLayoutViewportHeight();
      const active = getActiveElement();
      const editableFocused = isEditableElement(active);

      const scale = typeof visualViewport.scale === 'number' && Number.isFinite(visualViewport.scale)
        ? visualViewport.scale
        : 1;

      if (Math.abs(currentWidth - lastViewportWidth) > 20) {
        lastViewportWidth = currentWidth;
        layoutRecoveryUntil = -Infinity;
        unfocusedLayoutHeight = Math.max(docClientHeight, window.innerHeight);
      }

      // If no editable element has focus, the virtual keyboard cannot be open.
      // Refresh the unfocused baseline height and clear any keyboard offset.
      if (!editableFocused) {
        if (root.dataset.keyboardOpen === 'true') {
          layoutRecoveryUntil = Math.max(layoutRecoveryUntil, Date.now() + LAYOUT_RECOVERY_GUARD_MS);
        }
        if (scale <= MAX_UNZOOMED_SCALE && docClientHeight > 0) {
          unfocusedLayoutHeight = Date.now() < layoutRecoveryUntil
            ? Math.max(unfocusedLayoutHeight, docClientHeight)
            : docClientHeight;
        }
        clearKeyboardViewport();
        recordViewportSample(trigger);
        return;
      }

      if (scale > MAX_UNZOOMED_SCALE) {
        clearKeyboardViewport();
        recordViewportSample(trigger);
        return;
      }

      const layoutShrunk = Math.max(0, unfocusedLayoutHeight - docClientHeight);
      const visualShrunk = Math.max(0, Math.max(docClientHeight, window.innerHeight) - visualViewport.height);
      let probeRect = fixedProbe ? fixedProbe.getBoundingClientRect() : null;
      let fix0Top = probeRect ? probeRect.top : 0;
      let fix0Bottom = probeRect ? probeRect.bottom : 0;
      const fix0Height = probeRect ? probeRect.height : 0;

      const isClassicVisualShrink =
        visualShrunk >= MIN_KEYBOARD_HEIGHT_PX && layoutShrunk < MIN_KEYBOARD_HEIGHT_PX;
      const isLayoutResizedKeyboard = layoutShrunk >= MIN_KEYBOARD_HEIGHT_PX;

      // During iOS 27's `resizes-content` keyboard animation, `documentElement.clientHeight`
      // drops to the final height (~190ms) before WebKit shrinks the `position: fixed`
      // containing block (`fix0Height` stays at the full pre-keyboard height) while the
      // compositor pans the view upward. Clamping the shell to `top: 0; height: docClientHeight`
      // during that transient moves it out of the panned view, causing a ~99ms white flash
      // followed by a double jump. Hold off until WebKit's fixed containing block catches up.
      if (isLayoutResizedKeyboard && fix0Height > docClientHeight + 10) {
        recordViewportSample(trigger);
        return;
      }

      // In non-PWA iOS 27 Safari with `resizes-content`, the focus animation scrolls
      // `WKScrollView` (e.g. scrollY=350) and once `fixed` settles to `docClientHeight`
      // (345px), Safari clamps `scrollY` to `adjustedContentInset.bottom` (98px) instead
      // of 0. Resetting scrollY back to 0 slides `WKContentView` back to `[0, docClientHeight]`
      // so the full canvas above the floating address pill is paintable.
      const now = Date.now();
      if (
        isLayoutResizedKeyboard
        && (fix0Top < -0.5 || window.scrollY > 0)
        && scrollResetAttempts < MAX_SCROLL_RESET_ATTEMPTS
        && now - lastScrollResetAt >= SCROLL_RESET_COOLDOWN_MS
      ) {
        scrollResetAttempts += 1;
        lastScrollResetAt = now;
        window.scrollTo(0, 0);
        probeRect = fixedProbe ? fixedProbe.getBoundingClientRect() : null;
        fix0Top = probeRect ? probeRect.top : 0;
        fix0Bottom = probeRect ? probeRect.bottom : 0;
      }

      const hasFixedTopDrift = fix0Top < -1;
      const isKeyboardOpen =
        isLayoutResizedKeyboard
        || isClassicVisualShrink
        || (hasFixedTopDrift && (layoutShrunk > 0 || visualShrunk > 0 || window.scrollY > 0));

      if (!isKeyboardOpen) {
        clearKeyboardViewport();
        recordViewportSample(trigger);
        return;
      }

      // When `resizes-content` still has a scrolled fixed block (`fix0Top < 0`),
      // `WKContentView` only paints `[0, docClientHeight]` in layout coords — on screen
      // `[fix0Top, fix0Bottom]`. Cap height to `fix0Bottom` so `visibleTop + visibleHeight`
      // never overflows `docClientHeight` and gets clipped behind bare background color.
      const rawLayoutHeight = Math.max(docClientHeight, visualViewport.height);
      const paintableLayoutHeight =
        !isClassicVisualShrink && probeRect && fix0Height > 0 && fix0Top < -0.5 && fix0Bottom > 0
          ? Math.min(rawLayoutHeight, Math.round(fix0Bottom))
          : rawLayoutHeight;

      const visibleHeight = isClassicVisualShrink
        ? Math.max(0, Math.round(visualViewport.height))
        : Math.max(0, Math.round(paintableLayoutHeight));

      // Compensate the actual negative shift applied to native `fixed; top: 0`
      // so the shell's screen top stays pinned at 0 even during Safari pans.
      const visibleTop = isClassicVisualShrink
        ? Math.max(0, Math.round(-fix0Top), Math.round(visualViewport.offsetTop))
        : fix0Top < -0.5
          ? Math.round(-fix0Top)
          : 0;

      const keyboardHeight = Math.max(0, Math.round(Math.max(layoutShrunk, visualShrunk)));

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
      scrollResetAttempts = 0;
      lastScrollResetAt = -Infinity;
      updateViewportGeometry('focusin');
      for (const delayMs of FOCUS_IN_RESYNC_DELAYS_MS) {
        focusTimers.push(setTimeout(() => updateViewportGeometry(`focusin-${delayMs}ms`), delayMs));
      }
    };

    const handleFocusOut = () => {
      if (isLifecycleBlurring) {
        return;
      }
      clearFocusTimers();
      if (root.dataset.keyboardOpen === 'true') {
        layoutRecoveryUntil = Math.max(layoutRecoveryUntil, Date.now() + LAYOUT_RECOVERY_GUARD_MS);
      }
      for (const delayMs of FOCUS_OUT_RESYNC_DELAYS_MS) {
        focusTimers.push(setTimeout(() => {
          updateViewportGeometry(`focusout-${delayMs}ms`);
          if (delayMs >= 200 && !isEditableElement(getActiveElement()) && window.scrollY !== 0) {
            window.scrollTo(0, 0);
          }
        }, delayMs));
      }
    };

    const blurFocusedEditableOnMobileLifecycle = () => {
      const active = getActiveElement();
      if (
        isEditableElement(active)
        && active instanceof HTMLElement
        && (root.dataset.keyboardOpen === 'true' || isIosWebKitDevice())
      ) {
        isLifecycleBlurring = true;
        try {
          active.blur();
        } finally {
          isLifecycleBlurring = false;
        }
      }
    };

    // iOS always dismisses the system keyboard when suspending a PWA or tab to the
    // background, often without blurring `document.activeElement` or firing a closing
    // resize. Release keyboard state immediately on suspend and resync across the
    // foreground restore animation so the shell never stays trapped at half-screen.
    const handleSuspend = (trigger: string) => {
      clearFocusTimers();
      if (root.dataset.keyboardOpen === 'true' || isIosWebKitDevice()) {
        layoutRecoveryUntil = Math.max(layoutRecoveryUntil, Date.now() + LAYOUT_RECOVERY_GUARD_MS);
      }
      blurFocusedEditableOnMobileLifecycle();
      clearKeyboardViewport();
      recordViewportSample(trigger);
    };

    const handleResume = (trigger: string) => {
      clearFocusTimers();
      layoutRecoveryUntil = Math.max(layoutRecoveryUntil, Date.now() + LAYOUT_RECOVERY_GUARD_MS);
      if (isIosWebKitDevice()) {
        blurFocusedEditableOnMobileLifecycle();
      }
      updateViewportGeometry(trigger);
      if (!isEditableElement(getActiveElement()) && window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      for (const delayMs of RESUME_RESYNC_DELAYS_MS) {
        focusTimers.push(setTimeout(() => {
          updateViewportGeometry(`${trigger}-${delayMs}ms`);
          if (!isEditableElement(getActiveElement()) && window.scrollY !== 0) {
            window.scrollTo(0, 0);
          }
        }, delayMs));
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleSuspend('visibility-hidden');
      } else {
        handleResume('resume');
      }
    };
    const handlePageHide = () => handleSuspend('pagehide');
    const handlePageShow = () => handleResume('pageshow');

    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      clearFocusTimers();
      visualViewport.removeEventListener('resize', handleVvResize);
      visualViewport.removeEventListener('scroll', handleVvScroll);
      window.removeEventListener('resize', handleWinResize);
      window.removeEventListener('scroll', handleWinScroll);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      fixedProbe?.remove();
      root.style.removeProperty('--keyboard-height');
      root.style.removeProperty('--visual-viewport-top');
      root.style.removeProperty('--visual-viewport-height');
      delete root.dataset.keyboardOpen;
    };
  }, []);
}
