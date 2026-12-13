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

test('replays real iOS 27 Safari resizes-content frames (#60 -> #63 -> #67 -> #70 -> #0 -> #108 -> #115)', () => {
  // Start unfocused at the real iPhone 393x695 baseline.
  blurInput();
  let docClientHeight = 695;
  let probeTop = 0;
  let probeHeight = 695;

  Object.defineProperty(window, 'innerWidth', { value: 393, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 695, configurable: true, writable: true });
  Object.defineProperty(document.documentElement, 'clientHeight', {
    get: () => docClientHeight,
    configurable: true,
  });
  viewport.height = 695;
  viewport.offsetTop = 0;

  renderHook(() => useVisualViewportKeyboardOffset());
  const probe = document.querySelector<HTMLDivElement>('[data-keyboard-viewport-probe="true"]');
  assert.ok(probe);
  probe.getBoundingClientRect = () => ({
    top: probeTop,
    bottom: probeTop + probeHeight,
    left: 0,
    right: 393,
    width: 393,
    height: probeHeight,
    x: 0,
    y: probeTop,
    toJSON: () => ({}),
  });

  // Focus textarea, then replay iOS 27 Safari keyboard frames:
  focusInput();

  // #63: transient mid-animation frame — docClientHeight=345 while fix0.height is still 695.
  // Hold off to avoid clamping the shell out of the panned viewport (white flash).
  act(() => {
    window.innerHeight = 345;
    docClientHeight = 345;
    viewport.height = 345;
    viewport.offsetTop = 310;
    probeTop = -310;
    probeHeight = 695;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), false);

  // #67: fixed containing block catches up to 345 while fix0.top is 0 and vv.offsetTop is stale 211.7
  act(() => {
    window.innerHeight = 247;
    docClientHeight = 345;
    viewport.height = 345;
    viewport.offsetTop = 211.7;
    probeTop = 0;
    probeHeight = 345;
    window.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '0px');
  assert.equal(readViewportHeightVar(), '345px');

  // #70: settled keyboard — innerHeight=247 === vv.height=247, docClientHeight=345, fix0.top=-98
  act(() => {
    window.innerHeight = 247;
    docClientHeight = 345;
    viewport.height = 247;
    viewport.offsetTop = 98;
    probeTop = -98;
    probeHeight = 345;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '98px');
  assert.equal(readViewportHeightVar(), '345px');

  // #0: momentum scroll drift — fix0.top=-168 still restores shell to [0, 345]
  act(() => {
    viewport.offsetTop = 168;
    probeTop = -168;
    viewport.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '168px');
  assert.equal(readViewportHeightVar(), '345px');

  // #108: accessory/bar settles — vv.height=322, fix0.top=-23
  act(() => {
    window.innerHeight = 322;
    viewport.height = 322;
    viewport.offsetTop = 23;
    probeTop = -23;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '23px');
  assert.equal(readViewportHeightVar(), '345px');

  // #115: keyboard dismissed — clears all overrides cleanly
  blurInput();
  act(() => {
    window.innerHeight = 695;
    docClientHeight = 695;
    viewport.height = 695;
    viewport.offsetTop = 0;
    probeTop = 0;
    probeHeight = 695;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), false);
  assert.equal(readViewportTopVar(), '');
  assert.equal(readViewportHeightVar(), '');
  assert.equal(readKeyboardVar(), '0px');
});

test('replays real iOS 27 PWA standalone focus sequence (#100 -> #102 -> #106 -> #107) without transient white flash', () => {
  blurInput();
  let docClientHeight = 793;
  let probeTop = 0;
  let probeHeight = 793;

  Object.defineProperty(window, 'innerWidth', { value: 393, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 793, configurable: true, writable: true });
  Object.defineProperty(document.documentElement, 'clientHeight', {
    get: () => docClientHeight,
    configurable: true,
  });
  viewport.height = 793;
  viewport.offsetTop = 0;

  renderHook(() => useVisualViewportKeyboardOffset());
  const probe = document.querySelector<HTMLDivElement>('[data-keyboard-viewport-probe="true"]');
  assert.ok(probe);
  probe.getBoundingClientRect = () => ({
    top: probeTop,
    bottom: probeTop + probeHeight,
    left: 0,
    right: 393,
    width: 393,
    height: probeHeight,
    x: 0,
    y: probeTop,
    toJSON: () => ({}),
  });

  // #100: focusin before keyboard animates
  focusInput();

  // #102 (+256ms): docClientHeight drops to 377 & vv.offsetTop=368 while fix0 is still 793 tall.
  // Must NOT clamp shell to top:0/height:377 (which left [368, 745] blank for 99ms).
  act(() => {
    window.innerHeight = 377;
    docClientHeight = 377;
    viewport.height = 377;
    viewport.offsetTop = 368;
    probeTop = 0;
    probeHeight = 793;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), false);
  assert.equal(readViewportTopVar(), '');

  // #106 (+355ms): scrollY catches up to 368, fix0 still 793 tall — still mid-transition.
  act(() => {
    probeTop = -368;
    probeHeight = 793;
    window.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), false);
  assert.equal(readViewportTopVar(), '');

  // #107 (+449ms): WebKit finishes resizes-content (fix0 height 377, top 0) — settles cleanly in one step.
  act(() => {
    viewport.offsetTop = 0;
    probeTop = 0;
    probeHeight = 377;
    window.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '0px');
  assert.equal(readViewportHeightVar(), '377px');
});
