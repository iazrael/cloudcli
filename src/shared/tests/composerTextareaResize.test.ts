import assert from 'node:assert/strict';

import { afterEach, describe, test, vi } from 'vitest';

import { resizeComposerTextarea } from '@/shared/utils';

function createMeasuredTextarea(metrics: {
  scrollHeight: number;
  clientHeight: number;
  scrollTop?: number;
  maxHeight?: string;
  lineHeight?: string;
  borderTopWidth?: string;
  borderBottomWidth?: string;
  boxSizing?: string;
  fullscreen?: boolean;
}) {
  const textarea = document.createElement('textarea');
  if (metrics.fullscreen) {
    textarea.dataset.fullscreenEditor = 'true';
  }
  let currentScrollTop = metrics.scrollTop ?? 0;

  Object.defineProperty(textarea, 'scrollHeight', {
    get: () => metrics.scrollHeight,
    configurable: true,
  });
  Object.defineProperty(textarea, 'clientHeight', {
    get: () => metrics.clientHeight,
    configurable: true,
  });
  Object.defineProperty(textarea, 'scrollTop', {
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = value;
    },
    configurable: true,
  });

  vi.spyOn(window, 'getComputedStyle').mockReturnValue({
    lineHeight: metrics.lineHeight ?? '24px',
    maxHeight: metrics.maxHeight ?? '300px',
    paddingTop: '8px',
    paddingBottom: '8px',
    borderTopWidth: metrics.borderTopWidth ?? '0px',
    borderBottomWidth: metrics.borderBottomWidth ?? '0px',
    boxSizing: metrics.boxSizing ?? 'border-box',
  } as CSSStyleDeclaration);

  return textarea;
}

describe('resizeComposerTextarea', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('keeps short 1-2 line input unexpanded even with vertical padding', () => {
    // 2 lines (48px) + 16px vertical padding = 64px total height; still <= 2 lines.
    const textarea = createMeasuredTextarea({ scrollHeight: 64, clientHeight: 64 });
    const result = resizeComposerTextarea(textarea);

    assert.equal(result.expanded, false);
    assert.equal(result.skipped, false);
    assert.equal(textarea.style.height, '64px');
  });

  test('marks input expanded once content exceeds two lines', () => {
    // 3 lines (72px) + 16px vertical padding = 88px total height.
    const textarea = createMeasuredTextarea({ scrollHeight: 88, clientHeight: 64 });
    const result = resizeComposerTextarea(textarea);

    assert.equal(result.expanded, true);
    assert.equal(result.skipped, false);
    assert.equal(textarea.style.height, '88px');
  });

  test('skips auto-collapse measurement and preserves scrollTop once pinned at maxHeight', () => {
    const textarea = createMeasuredTextarea({
      scrollHeight: 960,
      clientHeight: 300,
      scrollTop: 420,
      maxHeight: '300px',
    });
    textarea.style.height = '300px';

    const heightSetter = vi.spyOn(textarea.style, 'height', 'set');
    const result = resizeComposerTextarea(textarea, 24);

    assert.equal(result.skipped, true);
    assert.equal(result.expanded, true);
    assert.equal(heightSetter.mock.calls.length, 0);
    assert.equal(textarea.scrollTop, 420);
  });

  test('clamps measured height to maxHeight and restores scrollTop when re-measuring', () => {
    const textarea = createMeasuredTextarea({
      scrollHeight: 450,
      clientHeight: 200,
      scrollTop: 120,
      maxHeight: '300px',
    });

    const result = resizeComposerTextarea(textarea, 24);

    assert.equal(result.skipped, false);
    assert.equal(result.expanded, true);
    assert.equal(textarea.style.height, '300px');
    assert.equal(textarea.scrollTop, 120);
  });

  test('skips mutating inline height while in fullscreen editor mode', () => {
    const textarea = createMeasuredTextarea({
      scrollHeight: 600,
      clientHeight: 600,
      fullscreen: true,
    });
    textarea.style.height = '';

    const heightSetter = vi.spyOn(textarea.style, 'height', 'set');
    const result = resizeComposerTextarea(textarea, 24);

    assert.equal(result.skipped, true);
    assert.equal(heightSetter.mock.calls.length, 0);
    assert.equal(textarea.style.height, '');
  });

  test('includes vertical border in border-box height and maxHeight ceiling check', () => {
    const shortTextarea = createMeasuredTextarea({
      scrollHeight: 64,
      clientHeight: 64,
      borderTopWidth: '1px',
      borderBottomWidth: '1px',
      boxSizing: 'border-box',
    });
    const shortResult = resizeComposerTextarea(shortTextarea, 24);
    assert.equal(shortResult.expanded, false);
    assert.equal(shortTextarea.style.height, '66px');

    const cappedTextarea = createMeasuredTextarea({
      scrollHeight: 960,
      clientHeight: 298,
      scrollTop: 310,
      maxHeight: '300px',
      borderTopWidth: '1px',
      borderBottomWidth: '1px',
      boxSizing: 'border-box',
    });
    cappedTextarea.style.height = '300px';

    const heightSetter = vi.spyOn(cappedTextarea.style, 'height', 'set');
    const cappedResult = resizeComposerTextarea(cappedTextarea, 24);
    assert.equal(cappedResult.skipped, true);
    assert.equal(cappedResult.expanded, true);
    assert.equal(heightSetter.mock.calls.length, 0);
    assert.equal(cappedTextarea.scrollTop, 310);
  });

  test('clamps mobile 3-line ceiling (88px) and desktop 6-line ceiling (160px) while keeping expanded true', () => {
    // Mobile 3-line ceiling: 3 * 24px + 16px vertical padding = 88px.
    // Entering line 4 clamps to 88px and keeps the fullscreen trigger visible.
    const mobileTextarea = createMeasuredTextarea({
      scrollHeight: 112,
      clientHeight: 64,
      maxHeight: '88px',
    });
    const mobileResult = resizeComposerTextarea(mobileTextarea, 24);
    assert.equal(mobileResult.expanded, true);
    assert.equal(mobileResult.skipped, false);
    assert.equal(mobileTextarea.style.height, '88px');

    // Once pinned at 88px on mobile, further input takes the fast path without dropping expanded.
    const mobilePinned = createMeasuredTextarea({
      scrollHeight: 240,
      clientHeight: 88,
      scrollTop: 96,
      maxHeight: '88px',
    });
    mobilePinned.style.height = '88px';
    const mobilePinnedResult = resizeComposerTextarea(mobilePinned, 24);
    assert.equal(mobilePinnedResult.skipped, true);
    assert.equal(mobilePinnedResult.expanded, true);
    assert.equal(mobilePinned.scrollTop, 96);

    // Desktop 6-line ceiling: 6 * 24px + 16px vertical padding = 160px.
    const desktopTextarea = createMeasuredTextarea({
      scrollHeight: 208,
      clientHeight: 136,
      maxHeight: '160px',
    });
    const desktopResult = resizeComposerTextarea(desktopTextarea, 24);
    assert.equal(desktopResult.expanded, true);
    assert.equal(desktopResult.skipped, false);
    assert.equal(desktopTextarea.style.height, '160px');
  });
});
