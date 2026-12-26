/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Sources:
 *   - src/frontend/src/hooks/useMobileKeyboard.ts
 *   - src/frontend/src/hooks/useVisualViewport.ts
 *
 * Local adaptations for CloudCLI:
 *   - Computes `obscuredBottomPx` relative to the Shell root element's actual bounding box
 *     against `visualViewport.offsetTop + visualViewport.height` so the TouchBar lifts cleanly
 *     inside fixed modals while avoiding double-offsets when WorkspaceMain already resized the layout.
 *   - Resyncs on document `focusin`/`focusout` and `visibilitychange` for reliable iOS Safari / PWA recovery.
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

import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

type MobileKeyboardState = {
  keyboardOpen: boolean;
  keyboardHeight: number;
  /** Pixels of the Shell container's bottom currently covered by the visual viewport / OS keyboard. */
  obscuredBottomPx: number;
};

// Software keyboards are >= ~200px tall. Smaller shrinks are browser chrome transitions.
const KEYBOARD_THRESHOLD_PX = 120;

function isEditableElementFocused(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  const el = document.activeElement as HTMLElement | null;
  if (!el) {
    return false;
  }
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}

export function useMobileKeyboard(
  containerRef?: RefObject<HTMLElement | null>,
): MobileKeyboardState {
  // Tracks whether the mobile OS virtual keyboard is currently visible and how much bottom space it covers.
  const [state, setState] = useState<MobileKeyboardState>({
    keyboardOpen: false,
    keyboardHeight: 0,
    obscuredBottomPx: 0,
  });

  const baseHeightRef = useRef(
    typeof window !== 'undefined'
      ? (window.visualViewport?.height ?? window.innerHeight)
      : 0,
  );

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const vv = window.visualViewport ?? null;

    const readCurrentHeight = () => vv?.height ?? window.innerHeight;
    const readCurrentWidth = () => vv?.width ?? window.innerWidth;
    const readOffsetTop = () => vv?.offsetTop ?? 0;

    baseHeightRef.current = Math.max(readCurrentHeight(), window.innerHeight);
    let baseWidth = readCurrentWidth();
    let rotating = false;
    let rotationTimer: ReturnType<typeof setTimeout> | undefined;
    let rafId = 0;

    const commitState = (next: MobileKeyboardState) => {
      setState((prev) =>
        prev.keyboardOpen === next.keyboardOpen &&
        prev.keyboardHeight === next.keyboardHeight &&
        prev.obscuredBottomPx === next.obscuredBottomPx
          ? prev
          : next,
      );
    };

    const evaluate = () => {
      rafId = 0;
      if (rotating) {
        return;
      }

      const currentHeight = readCurrentHeight();
      const layoutFullHeight = Math.max(baseHeightRef.current, window.innerHeight);
      const focused = isEditableElementFocused();

      if (!focused) {
        if (currentHeight > baseHeightRef.current) {
          baseHeightRef.current = currentHeight;
        }
        commitState({ keyboardOpen: false, keyboardHeight: 0, obscuredBottomPx: 0 });
        return;
      }

      if (currentHeight > baseHeightRef.current) {
        baseHeightRef.current = currentHeight;
      }

      const rootKeyboardOpen =
        typeof document !== 'undefined' &&
        document.documentElement.dataset.keyboardOpen === 'true';
      const diff = Math.max(0, Math.round(layoutFullHeight - currentHeight));
      const isOpen = diff > KEYBOARD_THRESHOLD_PX || rootKeyboardOpen;

      let obscuredBottomPx = 0;
      if (isOpen && vv && containerRef?.current) {
        const rect = containerRef.current.getBoundingClientRect();
        const visibleBottom = readOffsetTop() + currentHeight;
        obscuredBottomPx = Math.max(0, Math.round(rect.bottom - visibleBottom));
      }

      commitState({
        keyboardOpen: isOpen,
        keyboardHeight: isOpen ? Math.max(diff, obscuredBottomPx) : 0,
        obscuredBottomPx: isOpen ? obscuredBottomPx : 0,
      });
    };

    const scheduleEvaluate = () => {
      if (!rafId) {
        rafId = window.requestAnimationFrame(evaluate);
      }
    };

    const startRotation = () => {
      rotating = true;
      commitState({ keyboardOpen: false, keyboardHeight: 0, obscuredBottomPx: 0 });
      clearTimeout(rotationTimer);
      rotationTimer = setTimeout(() => {
        baseHeightRef.current = Math.max(readCurrentHeight(), window.innerHeight);
        baseWidth = readCurrentWidth();
        rotating = false;
        evaluate();
      }, 500);
    };

    const onViewportResize = () => {
      if (Math.abs(readCurrentWidth() - baseWidth) > 20) {
        startRotation();
        return;
      }
      scheduleEvaluate();
    };

    const onFocusOut = () => {
      // Allow focus transfer between controls to settle before clearing keyboard state.
      window.setTimeout(scheduleEvaluate, 40);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        commitState({ keyboardOpen: false, keyboardHeight: 0, obscuredBottomPx: 0 });
      } else {
        window.setTimeout(scheduleEvaluate, 80);
      }
    };

    vv?.addEventListener('resize', onViewportResize);
    vv?.addEventListener('scroll', scheduleEvaluate);
    window.addEventListener('resize', onViewportResize);
    window.addEventListener('orientationchange', startRotation);
    document.addEventListener('focusin', scheduleEvaluate);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('visibilitychange', onVisibilityChange);

    const rootObserver =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(scheduleEvaluate)
        : null;
    rootObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-keyboard-open'],
    });

    const orientation = window.screen?.orientation;
    orientation?.addEventListener?.('change', startRotation);

    evaluate();

    return () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      clearTimeout(rotationTimer);
      rootObserver?.disconnect();
      vv?.removeEventListener('resize', onViewportResize);
      vv?.removeEventListener('scroll', scheduleEvaluate);
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', startRotation);
      document.removeEventListener('focusin', scheduleEvaluate);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      orientation?.removeEventListener?.('change', startRotation);
    };
  }, [containerRef]);

  return state;
}
