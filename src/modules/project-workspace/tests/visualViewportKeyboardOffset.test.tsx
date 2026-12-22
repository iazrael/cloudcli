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

test('replays real iOS 27 non-PWA Safari frames when Safari resists scrollTo(0, 0) (caps height to paintable fix0.bottom)', () => {
  // Start unfocused at the real iPhone 393x695 baseline.
  blurInput();
  let docClientHeight = 695;
  let probeTop = 0;
  let probeHeight = 695;
  const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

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
  // Hold off to avoid clamping the shell out of the panned viewport (white flash) or scrolling mid-animation.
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
  assert.equal(scrollToSpy.mock.calls.length, 0);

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

  // #70: settled non-PWA keyboard — Safari clamps scrollY=98 (fix0=[-98, 247]) and resists scrollTo(0, 0).
  // Height must stay capped to fix0.bottom (247px) so top+height (98+247=345) never overflows WKContentView.
  act(() => {
    window.innerHeight = 247;
    docClientHeight = 345;
    viewport.height = 247;
    viewport.offsetTop = 98;
    probeTop = -98;
    probeHeight = 345;
    viewport.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('scroll'));
    viewport.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '98px');
  assert.equal(readViewportHeightVar(), '247px');
  // Same-tick resize+scroll burst only consumes a single scroll reset attempt.
  assert.equal(scrollToSpy.mock.calls.length, 1);

  // #0: momentum scroll drift — fix0=[-168, 177] keeps shell inside paintable [168, 345]
  act(() => {
    vi.advanceTimersByTime(100);
    viewport.offsetTop = 168;
    probeTop = -168;
    viewport.dispatchEvent(new Event('scroll'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '168px');
  assert.equal(readViewportHeightVar(), '177px');
  assert.equal(scrollToSpy.mock.calls.length, 2);

  // #108: accessory/bar settles — vv.height=322, fix0=[-23, 322]
  act(() => {
    vi.advanceTimersByTime(100);
    window.innerHeight = 322;
    viewport.height = 322;
    viewport.offsetTop = 23;
    probeTop = -23;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '23px');
  assert.equal(readViewportHeightVar(), '322px');
  assert.equal(scrollToSpy.mock.calls.length, 3);

  // Further scroll events in the same keyboard session must not keep firing scrollTo(0, 0).
  act(() => {
    vi.advanceTimersByTime(200);
    viewport.dispatchEvent(new Event('scroll'));
  });
  assert.equal(scrollToSpy.mock.calls.length, 3);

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
  scrollToSpy.mockRestore();
});

test('replays real iOS 27 non-PWA Safari frames when scrollTo(0, 0) succeeds (restores full 345px canvas)', () => {
  blurInput();
  let docClientHeight = 695;
  let probeTop = 0;
  let probeHeight = 695;
  let currentScrollY = 0;

  Object.defineProperty(window, 'innerWidth', { value: 393, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 695, configurable: true, writable: true });
  Object.defineProperty(window, 'scrollY', {
    get: () => currentScrollY,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, 'clientHeight', {
    get: () => docClientHeight,
    configurable: true,
  });
  viewport.height = 695;
  viewport.offsetTop = 0;

  const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation((...args: unknown[]) => {
    const nextY = typeof args[1] === 'number' ? args[1] : 0;
    currentScrollY = nextY;
    probeTop = -nextY;
    viewport.offsetTop = nextY;
  });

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

  // Focus textarea, then replay exact v2.31.0 diagnostic trace (#03 -> #07 -> #15):
  focusInput();

  // #03 (+180ms): transient frame while fixed block is still 695 tall
  act(() => {
    window.innerHeight = 345;
    docClientHeight = 345;
    currentScrollY = 350;
    viewport.height = 345;
    viewport.offsetTop = 350;
    probeTop = -350;
    probeHeight = 695;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), false);
  assert.equal(scrollToSpy.mock.calls.length, 0);

  // #07 (+343ms): fixed block settles to 345 with leftover scrollY=98 (fix0=[-98, 247]).
  // scrollTo(0, 0) slides WKContentView back to [0, 345], unlocking the full 345px canvas.
  act(() => {
    window.innerHeight = 247;
    docClientHeight = 345;
    currentScrollY = 98;
    viewport.height = 247;
    viewport.offsetTop = 98;
    probeTop = -98;
    probeHeight = 345;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(scrollToSpy.mock.calls.length, 1);
  assert.deepEqual(scrollToSpy.mock.calls[0], [0, 0]);
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportTopVar(), '0px');
  assert.equal(readViewportHeightVar(), '345px');

  scrollToSpy.mockRestore();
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

test('backgrounding iOS PWA with keyboard open blurs the input and prevents half-screen lock on lagged resume', () => {
  let visibility: DocumentVisibilityState = 'visible';
  let docClientHeight = 793;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.stubGlobal('CSS', {
    supports: (prop: string, val: string) => prop === '-webkit-touch-callout' && val === 'none',
  });
  Object.defineProperty(window, 'innerWidth', { value: 393, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 793, configurable: true, writable: true });
  Object.defineProperty(document.documentElement, 'clientHeight', {
    get: () => docClientHeight,
    configurable: true,
  });
  viewport.height = 793;
  viewport.offsetTop = 0;

  try {
    renderHook(() => useVisualViewportKeyboardOffset());

    // Keyboard opens in iOS PWA (classic visualViewport shrink: layout stays 793, vv shrinks to 377).
    act(() => {
      viewport.height = 377;
      viewport.offsetTop = 416;
      viewport.dispatchEvent(new Event('resize'));
    });
    assert.equal(isKeyboardOpenAttr(), true);
    assert.equal(readViewportTopVar(), '416px');
    assert.equal(readViewportHeightVar(), '377px');

    // User swipes home without manually blurring textarea.
    act(() => {
      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.notEqual(document.activeElement, activeInputElement);
    assert.equal(isKeyboardOpenAttr(), false);
    assert.equal(readViewportHeightVar(), '');
    assert.equal(readKeyboardVar(), '0px');

    // User reopens PWA while WebKit's visual/layout viewport metrics are still temporarily lagged at 377px.
    act(() => {
      docClientHeight = 377;
      window.innerHeight = 377;
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(isKeyboardOpenAttr(), false);
    assert.equal(readViewportHeightVar(), '');

    // WebKit finishes restoring full-screen height 200ms later, and subsequent focus still uses 793px baseline.
    act(() => {
      docClientHeight = 793;
      window.innerHeight = 793;
      viewport.height = 793;
      viewport.offsetTop = 0;
      vi.advanceTimersByTime(250);
    });
    assert.equal(isKeyboardOpenAttr(), false);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

test('focusout mid-animation shrunk frame does not overwrite the full-screen unfocusedLayoutHeight baseline', () => {
  blurInput();
  let docClientHeight = 695;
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
    top: 0,
    bottom: docClientHeight,
    left: 0,
    right: 393,
    width: 393,
    height: docClientHeight,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });

  // Open keyboard under resizes-content (695 -> 345).
  focusInput();
  act(() => {
    docClientHeight = 345;
    window.innerHeight = 345;
    viewport.height = 345;
    viewport.dispatchEvent(new Event('resize'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportHeightVar(), '345px');

  // Input blurs, and at +50ms the keyboard close animation has not restored docClientHeight yet (still 345).
  blurInput();
  act(() => {
    document.dispatchEvent(new Event('focusout'));
    vi.advanceTimersByTime(60);
  });
  assert.equal(isKeyboardOpenAttr(), false);

  // User immediately taps back into the input at +100ms while docClientHeight is still 345:
  // unfocusedLayoutHeight must still be 695 (not overwritten with 345), so keyboard-open is still recognized.
  focusInput();
  act(() => {
    document.dispatchEvent(new Event('focusin'));
  });
  assert.equal(isKeyboardOpenAttr(), true);
  assert.equal(readViewportHeightVar(), '345px');
  assert.equal(readKeyboardVar(), '350px');
});
