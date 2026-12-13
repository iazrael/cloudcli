import assert from 'node:assert/strict';

import { afterEach, describe, test, vi } from 'vitest';

import { resizeComposerTextarea } from '@/modules/chat/utils/composerTextareaResize';

function createMeasuredTextarea(metrics: {
  scrollHeight: number;
  clientHeight: number;
  scrollTop?: number;
  maxHeight?: string;
  lineHeight?: string;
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
});
