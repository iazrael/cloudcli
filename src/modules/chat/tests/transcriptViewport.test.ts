import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';
import type { VirtualizerHandle } from 'virtua';

import { useTranscriptViewport } from '@/modules/chat/hooks/useTranscriptViewport';

/**
 * Behavior contract for the transcript viewport.
 *
 * The scroll *stabilization* this replaced (rAF settle loops, height-diff
 * compensation, boundary hysteresis) is gone: virtua owns it, and it is
 * verified against a real layout engine by
 * scripts/perf/chat-scroll-up-stability.mjs, not here — jsdom has no layout,
 * so any assertion about pixels would be asserting the mock.
 *
 * What IS this hook's own logic, and is pinned here: when older history is
 * requested, that concurrent requests collapse into one, and when the
 * scroll-to-bottom affordance appears.
 */

/** A virtualizer positioned `offsetFromTop` into a list of `scrollSize` px. */
function fakeVirtualizer(geometry: {
  scrollSize: number;
  viewportSize: number;
}): VirtualizerHandle & { scrollToIndexCalls: Array<[number, unknown]> } {
  const scrollToIndexCalls: Array<[number, unknown]> = [];
  return {
    ...geometry,
    scrollOffset: 0,
    cache: {} as VirtualizerHandle['cache'],
    findItemIndex: () => 0,
    getItemOffset: () => 0,
    getItemSize: () => 0,
    scrollToIndex: (index: number, opts?: unknown) => {
      scrollToIndexCalls.push([index, opts]);
    },
    scrollTo: () => undefined,
    scrollBy: () => undefined,
    scrollToIndexCalls,
  };
}

type ViewportOptions = Parameters<typeof useTranscriptViewport>[0];
type ViewportOverrides = Partial<Omit<ViewportOptions, 'onLoadOlder'>>;
type LoadOlder = ReturnType<typeof vi.fn<() => Promise<boolean>>>;

function setup(overrides: ViewportOverrides & { onLoadOlder?: LoadOlder } = {}) {
  const onLoadOlder: LoadOlder = overrides.onLoadOlder ?? vi.fn(() => Promise.resolve(true));
  const rendered = renderHook((props: ViewportOverrides) =>
    useTranscriptViewport({
      isActive: true,
      hasMoreMessages: true,
      allMessagesLoaded: false,
      tailSignal: 0,
      rowCount: 50,
      resetSignal: 0,
      hasActivityIndicator: false,
      ...overrides,
      ...props,
      onLoadOlder,
    }),
  { initialProps: {} as ViewportOverrides });

  const virtualizer = fakeVirtualizer({ scrollSize: 10000, viewportSize: 800 });
  // The hook writes to this ref through the Virtualizer's `ref` prop in the app.
  (rendered.result.current.virtualizerRef as { current: VirtualizerHandle | null }).current =
    virtualizer;
  // The scroll container, so input events can be attributed to the pane.
  const pane = document.createElement('div');
  document.body.appendChild(pane);
  (rendered.result.current.scrollRef as { current: HTMLDivElement | null }).current = pane;

  return { ...rendered, onLoadOlder, virtualizer, pane };
}

test('older history is requested two viewports before the top edge, not at it', () => {
  const { result, onLoadOlder } = setup();

  // 2.5 viewports from the top: still reading, nothing to fetch yet.
  act(() => result.current.handleScroll(2000));
  assert.equal(onLoadOlder.mock.calls.length, 0, 'prefetching this early would fetch the whole history');

  // Inside two viewports (1600px): the rows are close enough that they must be
  // loaded and measured before the reader arrives at them.
  act(() => result.current.handleScroll(1500));
  assert.equal(onLoadOlder.mock.calls.length, 1);
});

test('scroll events during an in-flight page do not stack up requests', async () => {
  let resolveLoad: (loaded: boolean) => void = () => undefined;
  const onLoadOlder = vi.fn(() => new Promise<boolean>((resolve) => { resolveLoad = resolve; }));
  const { result } = setup({ onLoadOlder });

  act(() => result.current.handleScroll(100));
  act(() => result.current.handleScroll(80));
  act(() => result.current.handleScroll(60));
  assert.equal(onLoadOlder.mock.calls.length, 1, 'one page per scroll burst');

  await act(async () => { resolveLoad(true); });
});

test('no history is requested once the transcript is fully loaded', () => {
  const { result, onLoadOlder } = setup({ hasMoreMessages: false });
  act(() => result.current.handleScroll(0));
  assert.equal(onLoadOlder.mock.calls.length, 0);

  const loaded = setup({ allMessagesLoaded: true });
  act(() => loaded.result.current.handleScroll(0));
  assert.equal(loaded.onLoadOlder.mock.calls.length, 0);
});

test('the prepend shift is armed with the request and disarmed once rendered', async () => {
  let resolveLoad: (loaded: boolean) => void = () => undefined;
  const onLoadOlder = vi.fn(() => new Promise<boolean>((resolve) => { resolveLoad = resolve; }));
  const { result, rerender } = setup({ onLoadOlder });

  assert.equal(result.current.shiftOnPrepend, false, 'appends must not shift');

  act(() => result.current.handleScroll(0));
  assert.equal(
    result.current.shiftOnPrepend,
    true,
    'must be committed before the rows arrive, or virtua treats the prepend as an append',
  );

  // The page settles and its rows land as a larger row count.
  await act(async () => { resolveLoad(true); });
  rerender({ rowCount: 70 });
  assert.equal(result.current.shiftOnPrepend, false, 'a later append must not be shifted');
});

test('the scroll-to-bottom affordance tracks the pin state', () => {
  const { result, virtualizer, pane } = setup();
  assert.equal(result.current.isUserScrolledUp, false, 'a fresh transcript starts pinned');

  // The user scrolls up: 10000 + 12 - 5000 - 800 = 4212px from the bottom.
  pane.dispatchEvent(new Event('touchmove', { bubbles: true }));
  act(() => result.current.handleScroll(5000));
  assert.equal(result.current.isUserScrolledUp, true);

  // Within the 60px threshold of the bottom (10000 + 12 - 9160 - 800 = 52).
  act(() => result.current.handleScroll(9160));
  assert.equal(result.current.isUserScrolledUp, false);

  act(() => result.current.stickToBottom());
  assert.equal(result.current.isUserScrolledUp, false);
  assert.deepEqual(
    virtualizer.scrollToIndexCalls.at(-1),
    [49, { align: 'end', offset: 12 }],
    'sticking addresses the last row by index and clears the wrapper bottom padding',
  );
});

test('a scroll the user did not make never releases the bottom pin', () => {
  const { result, virtualizer, rerender } = setup({ rowCount: 7 });

  // A live session replays its turn: the stick lands on the first rows, and
  // its scroll event arrives a frame later, after more rows have grown the
  // list, so it reads as 4200px from the bottom with no input at all.
  act(() => result.current.handleScroll(5000));
  assert.equal(result.current.isUserScrolledUp, false, 'a stale scroll event is not the user scrolling up');

  rerender({ rowCount: 40, tailSignal: 1 });
  assert.deepEqual(
    virtualizer.scrollToIndexCalls.at(-1),
    [39, { align: 'end', offset: 12 }],
    'the rows that land after it are still followed',
  );
});

test('the activity tab clearance is fed to virtua and re-sticks while pinned', () => {
  const { virtualizer, rerender, pane, result } = setup({ rowCount: 7 });

  rerender({ hasActivityIndicator: true });
  assert.deepEqual(
    virtualizer.scrollToIndexCalls.at(-1),
    [6, { align: 'end', offset: 48 }],
    'the floating activity tab hides behind wrapper padding unless virtua scrolls past it',
  );

  rerender({ hasActivityIndicator: false });
  assert.deepEqual(virtualizer.scrollToIndexCalls.at(-1), [6, { align: 'end', offset: 12 }]);

  // A reader who scrolled up keeps their position when the indicator toggles.
  pane.dispatchEvent(new Event('touchmove', { bubbles: true }));
  act(() => result.current.handleScroll(5000));
  const callsBeforeToggle = virtualizer.scrollToIndexCalls.length;
  rerender({ hasActivityIndicator: true });
  assert.equal(virtualizer.scrollToIndexCalls.length, callsBeforeToggle);
});

test('a scrollbar drag keeps attributing scrolls after its input window has expired', () => {
  const { result, pane } = setup();
  const nowSpy = vi.spyOn(performance, 'now');
  try {
    // The user grabs the scrollbar at t=10s and holds the thumb still: no
    // scroll and no further input events arrive. The drag's first scroll then
    // lands 600ms later — past the 500ms window — and must still unpin,
    // because the held gesture is the user's.
    nowSpy.mockReturnValue(10_000);
    pane.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    nowSpy.mockReturnValue(10_600);
    act(() => result.current.handleScroll(5000));
    assert.equal(result.current.isUserScrolledUp, true, 'a held scrollbar drag is the user scrolling up');

    // Releasing the pointer ends the gesture. Back at the bottom (distance 0
    // pins from any scroll), a stale scroll past the window can no longer unpin.
    pane.dispatchEvent(new Event('pointerup', { bubbles: true }));
    act(() => result.current.handleScroll(9200));
    assert.equal(result.current.isUserScrolledUp, false, 'back at the bottom pins again');
    nowSpy.mockReturnValue(11_200);
    act(() => result.current.handleScroll(5000));
    assert.equal(result.current.isUserScrolledUp, false, 'after release, a scroll without input cannot unpin');
  } finally {
    nowSpy.mockRestore();
  }
});

test('a search jump centers the row and releases the bottom pin', () => {
  const { result, virtualizer } = setup();

  act(() => result.current.scrollToRow(12));

  assert.deepEqual(virtualizer.scrollToIndexCalls.at(-1), [12, { align: 'center' }]);
  assert.equal(
    result.current.isUserScrolledUp,
    true,
    'the jump owns the viewport; the next append must not yank it to the bottom',
  );
});
