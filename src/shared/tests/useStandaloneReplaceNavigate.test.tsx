import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const mockRawNavigate = vi.fn();

vi.mock('react-router-dom', () => ({
  useNavigate: () => mockRawNavigate,
}));

import { useStandaloneReplaceNavigate } from '@/shared/hooks/useStandaloneReplaceNavigate';

const originalMatchMedia = window.matchMedia;

function setStandaloneMatchMedia(matches: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(display-mode: standalone)' ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

afterEach(() => {
  mockRawNavigate.mockReset();
  window.matchMedia = originalMatchMedia;
  Reflect.deleteProperty(window.navigator, 'standalone');
});

describe('useStandaloneReplaceNavigate', () => {
  test('preserves normal push navigation in regular browser tabs unless replace is requested', () => {
    setStandaloneMatchMedia(false);
    const { result } = renderHook(() => useStandaloneReplaceNavigate());

    result.current('/session/abc');
    expect(mockRawNavigate).toHaveBeenCalledWith('/session/abc');

    result.current('/session/def', { replace: true });
    expect(mockRawNavigate).toHaveBeenLastCalledWith('/session/def', { replace: true });
  });

  test('forces replace navigation in standalone PWA display mode and iOS navigator.standalone', () => {
    setStandaloneMatchMedia(true);
    const { result } = renderHook(() => useStandaloneReplaceNavigate());

    result.current('/session/abc');
    expect(mockRawNavigate).toHaveBeenCalledWith('/session/abc', { replace: true });

    result.current('/session/def', { replace: false, state: { from: 'palette' } });
    expect(mockRawNavigate).toHaveBeenLastCalledWith('/session/def', {
      replace: true,
      state: { from: 'palette' },
    });

    setStandaloneMatchMedia(false);
    Object.defineProperty(window.navigator, 'standalone', {
      configurable: true,
      value: true,
    });
    result.current('/');
    expect(mockRawNavigate).toHaveBeenLastCalledWith('/', { replace: true });
  });
});
