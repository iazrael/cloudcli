import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';

/**
 * Regression guards for the iOS Safari keyboard viewport geometry:
 * - While a virtual keyboard is open, fixed shells track `[offsetTop, offsetTop + height]`
 *   directly via `--visual-viewport-top`, `--visual-viewport-height`, and `data-keyboard-open`.
 * - Non-zero `offsetTop` (iOS panning the focused composer) must keep the shell aligned
 *   to the live visual viewport instead of clipping the header or leaving a blank band.
 * - Without a focused editable element (or after blur/background resume), everything resets.
 */

const LAYOUT_HEIGHT = 900;

class FakeVisualViewport extends EventTarget {
  height = LAYOUT_HEIGHT;
  offsetTop = 0;
  scale = 1;
}

function readKeyboardVar(): string {
  return document.documentElement.style.getPropertyValue('--keyboard-height');
}

function readViewportTopVar(): string {
  return document.documentElement.style.getPropertyValue('--visual-viewport-top');
}

function readViewportHeightVar(): string {
  return document.documentElement.style.getPropertyValue('--visual-viewport-height');
}

function isKeyboardOpenAttr(): boolean {
  return document.documentElement.dataset.keyboardOpen === 'true';
}

let viewport: FakeVisualViewport;
let activeInputElement: HTMLInputElement | null = null;

function focusInput() {
  if (!activeInputElement) {
    activeInputElement = document.createElement('input');
    document.body.appendChild(activeInputElement);
  }
  activeInputElement.focus();
}

function blurInput() {
  if (activeInputElement) {
    activeInputElement.blur();
    if (activeInputElement.parentNode) {
      activeInputElement.parentNode.removeChild(activeInputElement);
    }
    activeInputElement = null;
  }
}

function resetRootVars() {
  document.documentElement.style.removeProperty('--keyboard-height');
  document.documentElement.style.removeProperty('--visual-viewport-top');
  document.documentElement.style.removeProperty('--visual-viewport-height');
  delete document.documentElement.dataset.keyboardOpen;
}

beforeEach(() => {
  vi.useFakeTimers();
  viewport = new FakeVisualViewport();
  Object.defineProperty(window, 'innerHeight', {
    value: LAYOUT_HEIGHT,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'visualViewport', {
    value: viewport,
    configurable: true,
    writable: true,
  });
  resetRootVars();
  focusInput();
});

afterEach(() => {
  vi.useRealTimers();
  blurInput();
  resetRootVars();
});

test('resize shrinking the visual viewport publishes the live viewport rect when an input is focused', () => {
  renderHook(() => useVisualViewportKeyboardOffset());
  assert.equal(readKeyboardVar(), '0px');
  assert.equal(isKeyboardOpenAttr(), false);

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(readKeyboardVar(), '350px');
  assert.equal(readViewportTopVar(), '0px');
  assert.equal(readViewportHeightVar(), '550px');
  assert.equal(isKeyboardOpenAttr(), true);
});

test('viewport shrinking without any focused editable element stays closed (prevents page load blank bug)', () => {
  blurInput();
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(readKeyboardVar(), '0px');
  assert.equal(readViewportHeightVar(), '');
  assert.equal(isKeyboardOpenAttr(), false);
});

test('a restored visual viewport clears the keyboard viewport state', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.dispatchEvent(new Event('resize'));
  });
  act(() => {
    viewport.height = LAYOUT_HEIGHT;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(readKeyboardVar(), '0px');
  assert.equal(readViewportTopVar(), '');
  assert.equal(readViewportHeightVar(), '');
  assert.equal(isKeyboardOpenAttr(), false);
});

test('focusout clears keyboard state even when iOS never fires the closing resize', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), true);

  // Input blurs and keyboard closes silently: geometry stays unchanged or delayed.
  blurInput();
  act(() => {
    document.dispatchEvent(new Event('focusout'));
    vi.advanceTimersByTime(500);
  });
  assert.equal(readKeyboardVar(), '0px');
  assert.equal(isKeyboardOpenAttr(), false);
});

test('visibilitychange / pageshow clears stale state when resuming without focus', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), true);

  // User switched to another app, iOS closed keyboard in background, resumed back
  blurInput();
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(readKeyboardVar(), '0px');
  assert.equal(isKeyboardOpenAttr(), false);
});

test('small viewport differences below the keyboard threshold stay closed', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 100;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(readKeyboardVar(), '0px');
  assert.equal(isKeyboardOpenAttr(), false);
});

test('non-zero offsetTop with an open keyboard keeps the shell pinned to the shifted visual viewport', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  // iOS Safari opens a 350px keyboard and pans the visual viewport down by 200px.
  act(() => {
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.offsetTop = 200;
    viewport.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '200px');
  assert.equal(readViewportHeightVar(), '550px');
  assert.equal(readKeyboardVar(), '350px');

  // Even when Safari pans all the way to offsetTop === keyboardHeight, the keyboard is still open.
  act(() => {
    viewport.offsetTop = 350;
    viewport.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '350px');
  assert.equal(readViewportHeightVar(), '550px');
});

test('focusin follow-up resync catches silent iOS Safari offsetTop shifts without a scroll event', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.height = LAYOUT_HEIGHT - 380;
    viewport.offsetTop = 0;
    document.dispatchEvent(new Event('focusin'));
  });
  assert.equal(readViewportTopVar(), '0px');

  // iOS shifts offsetTop silently during its focus animation without firing visualViewport.scroll.
  viewport.offsetTop = 124;
  act(() => {
    vi.advanceTimersByTime(200);
  });
  assert.equal(readViewportTopVar(), '124px');
  assert.equal(readViewportHeightVar(), '520px');
});

test('pinch-zoomed visual viewport is not treated as an open keyboard', () => {
  renderHook(() => useVisualViewportKeyboardOffset());

  act(() => {
    viewport.scale = 1.5;
    viewport.height = LAYOUT_HEIGHT - 350;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), false);
  assert.equal(readKeyboardVar(), '0px');
});
