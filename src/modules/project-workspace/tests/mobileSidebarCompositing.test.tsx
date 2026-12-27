import { act, fireEvent, render } from '@testing-library/react';
import { createContext, useContext, useRef } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

type MockSidebarContextValue = {
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  sidebarSharedProps: Record<string, unknown>;
};

const MockSidebarStateContext = createContext<MockSidebarContextValue>({
  sidebarOpen: false,
  setSidebarOpen: () => undefined,
  sidebarSharedProps: {},
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectSidebarState: () => useContext(MockSidebarStateContext),
}));

vi.mock('@/modules/sidebar', () => ({
  Sidebar: () => <div data-testid="sidebar-stub" />,
}));

vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({ sidebarVisible: true }),
}));

vi.mock('@/shared/hooks/useSidebarWidth', () => ({
  SIDEBAR_WIDTH_KEYBOARD_STEP: 16,
  SIDEBAR_WIDTH_MAX: 480,
  SIDEBAR_WIDTH_MIN: 220,
  useSidebarWidth: () => ({
    width: 280,
    setWidth: vi.fn(),
    resetWidth: vi.fn(),
  }),
}));

import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { useSidebarSwipeToOpen } from '@/modules/project-workspace/hooks/useSidebarSwipeToOpen';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';

function SwipeHarness({
  onOpen,
  children,
}: {
  onOpen: () => void;
  children?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  useSidebarSwipeToOpen({
    enabled: true,
    onOpen,
    containerRef,
    backdropRef,
    drawerRef,
  });
  return (
    <div>
      <div ref={containerRef} className="hidden">
        <button ref={backdropRef} type="button" aria-label="backdrop" />
        <div ref={drawerRef} data-testid="drawer" />
      </div>
      {children}
    </div>
  );
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

function renderSidebarRegion(sidebarOpen: boolean) {
  const value: MockSidebarContextValue = {
    sidebarOpen,
    setSidebarOpen: vi.fn(),
    sidebarSharedProps: {},
  };
  return (
    <MockSidebarStateContext.Provider value={value}>
      <ProjectSidebarRegion
        isMobile={true}
        selfUpdate={{
          status: null,
          updateAvailable: false,
          deployConfigured: false,
          isUpdating: false,
          reloadAvailable: false,
          isChecking: false,
          checkNow: async () => null,
          reload: async () => null,
        }}
      />
    </MockSidebarStateContext.Provider>
  );
}

describe('ProjectSidebarRegion mobile compositing teardown & swipe wake-up', () => {
  test('rests at display:none (hidden) when closed, stays mounted across 180ms close transition, and drops back to hidden', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(renderSidebarRegion(false));
    const root = container.firstElementChild as HTMLElement;
    const backdrop = root.querySelector('button') as HTMLButtonElement;

    // Closed at mount: completely torn down with `hidden` and relative/absolute backdrop (not viewport-fixed).
    expect(root.className).toContain('hidden');
    expect(backdrop.className).toContain('absolute inset-0');
    expect(backdrop.className).not.toContain('fixed');

    // Opening switches immediately to flex + visible.
    rerender(renderSidebarRegion(true));
    expect(root.className).toContain('flex');
    expect(root.className).not.toContain('hidden');

    // Closing keeps flex during the 180ms slide-out animation, then drops to hidden to destroy WebKit layers.
    rerender(renderSidebarRegion(false));
    expect(root.className).toContain('flex');
    act(() => {
      vi.advanceTimersByTime(190);
    });
    expect(root.className).toContain('hidden');
  });

  test('wakes a display:none drawer container synchronously on horizontal left-edge swipe lock', () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    const { container, getByTestId } = render(<SwipeHarness onOpen={onOpen} />);
    const root = (container.firstElementChild as HTMLDivElement).firstElementChild as HTMLDivElement;
    const drawer = getByTestId('drawer');

    // Simulate display:none returning 0 width until container.style.display === 'flex'.
    vi.spyOn(drawer, 'getBoundingClientRect').mockImplementation(() => ({
      width: root.style.display === 'flex' ? 300 : 0,
      height: 700,
      top: 0,
      left: 0,
      right: root.style.display === 'flex' ? 300 : 0,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));

    const startDispatched = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(startDispatched, 'touches', {
      value: [{ identifier: 1, clientX: 10, clientY: 200 }],
    });
    window.dispatchEvent(startDispatched);
    // Synchronous preventDefault on touchstart blocks iOS WebKit's native edge-back swipe.
    expect(startDispatched.defaultPrevented).toBe(true);
    expect(root.style.display).toBe('');

    fireEvent.touchMove(window, {
      touches: [{ identifier: 1, clientX: 160, clientY: 202 }],
    });
    expect(root.style.display).toBe('flex');
    expect(drawer.style.transform).toBe('translateX(-50%)');

    fireEvent.touchEnd(window, {
      changedTouches: [{ identifier: 1, clientX: 160, clientY: 202 }],
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(210);
    });
    expect(root.style.display).toBe('');
  });

  test('leaves non-edge touchstart uncanceled, restores short left-edge taps, and avoids double-firing custom touchend controls', () => {
    const onOpen = vi.fn();
    const onPlainButtonClick = vi.fn();
    const onCustomTouchButton = vi.fn();
    const { getByTestId } = render(
      <SwipeHarness onOpen={onOpen}>
        <button type="button" data-testid="plain-btn" onClick={onPlainButtonClick}>
          <svg data-testid="plain-btn-icon" />
        </button>
        <button
          type="button"
          data-testid="custom-touch-btn"
          onClick={onCustomTouchButton}
          onTouchEnd={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onCustomTouchButton();
          }}
        />
        <input type="text" data-testid="edge-input" />
      </SwipeHarness>,
    );

    // Non-edge touchstart (> 24px) is never preventDefault'd so normal scrolling works unimpeded.
    const midScreenTouch = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(midScreenTouch, 'touches', {
      value: [{ identifier: 1, clientX: 80, clientY: 200 }],
    });
    window.dispatchEvent(midScreenTouch);
    expect(midScreenTouch.defaultPrevented).toBe(false);

    // Stationary tap on an SVG child inside a plain button at x=12 restores synthetic click once.
    const icon = getByTestId('plain-btn-icon');
    fireEvent.touchStart(icon, {
      touches: [{ identifier: 2, clientX: 12, clientY: 28 }],
    });
    fireEvent.touchEnd(icon, {
      changedTouches: [{ identifier: 2, clientX: 13, clientY: 29 }],
    });
    expect(onPlainButtonClick).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();

    // Stationary tap on a control that handles touchend itself (like MobileMenuButton) fires once, not twice.
    const customBtn = getByTestId('custom-touch-btn');
    fireEvent.touchStart(customBtn, {
      touches: [{ identifier: 3, clientX: 14, clientY: 28 }],
    });
    fireEvent.touchEnd(customBtn, {
      changedTouches: [{ identifier: 3, clientX: 14, clientY: 28 }],
    });
    expect(onCustomTouchButton).toHaveBeenCalledTimes(1);

    // Stationary tap on a text input near the left edge restores focus.
    const edgeInput = getByTestId('edge-input') as HTMLInputElement;
    fireEvent.touchStart(edgeInput, {
      touches: [{ identifier: 4, clientX: 10, clientY: 120 }],
    });
    fireEvent.touchEnd(edgeInput, {
      changedTouches: [{ identifier: 4, clientX: 10, clientY: 120 }],
    });
    expect(document.activeElement).toBe(edgeInput);
  });

  test('restores file picker clicks only when the native tap was suppressed', () => {
    const onClick = vi.fn((event) => event.preventDefault());
    const { getByTestId } = render(
      <SwipeHarness onOpen={vi.fn()}>
        <input type="file" data-testid="file" onClick={onClick} />
      </SwipeHarness>,
    );
    const input = getByTestId('file');
    const touch = { identifier: 5, clientX: 12, clientY: 100 };
    fireEvent.touchStart(input, { touches: [touch], cancelable: false });
    fireEvent.touchEnd(input, { changedTouches: [touch] });
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.touchStart(input, { touches: [touch] });
    fireEvent.touchEnd(input, { changedTouches: [touch] });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  test('leaves native clicks alone after a non-cancelable start', () => {
    const onClick = vi.fn();
    const { getByRole } = render(
      <SwipeHarness onOpen={vi.fn()}>
        <button type="button" onClick={onClick}>Tap</button>
      </SwipeHarness>,
    );
    const button = getByRole('button', { name: 'Tap' });
    const touch = { identifier: 6, clientX: 12, clientY: 100 };
    fireEvent.touchStart(button, { touches: [touch], cancelable: false });
    fireEvent.touchEnd(button, { changedTouches: [touch] });
    expect(onClick).not.toHaveBeenCalled();
  });

  test('cleans up a cancelled drag even when another edge tap starts during snap-back', () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<SwipeHarness onOpen={vi.fn()} />);
    const drawer = getByTestId('drawer');
    vi.spyOn(drawer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 700));
    const start = { identifier: 7, clientX: 10, clientY: 100 };
    const moved = { ...start, clientX: 80 };
    fireEvent.touchStart(window, { touches: [start] });
    fireEvent.touchMove(window, { touches: [moved] });
    fireEvent.touchCancel(window, { changedTouches: [moved] });
    expect(drawer.parentElement?.style.display).toBe('flex');

    fireEvent.touchStart(window, { touches: [start] });
    fireEvent.touchEnd(window, { changedTouches: [start] });
    vi.advanceTimersByTime(210);
    expect(drawer.parentElement?.style.display).toBe('');
  });

  test('leaves the dialog backdrop outside the edge gesture', () => {
    const { getByRole } = render(
      <SwipeHarness onOpen={vi.fn()}>
        <Dialog open>
          <DialogContent>Dialog</DialogContent>
        </Dialog>
      </SwipeHarness>,
    );
    const backdrop = getByRole('dialog').previousElementSibling!;
    expect(fireEvent.touchStart(backdrop, {
      touches: [{ identifier: 8, clientX: 10, clientY: 100 }],
    })).toBe(true);
  });

  test('intercepts left-edge swipes in capture phase even above containers that stop touch propagation and cancels child hold state', () => {
    const onOpen = vi.fn();
    const onChildTouchCancel = vi.fn();
    const onChildTouchEnd = vi.fn();
    const { getByTestId } = render(
      <SwipeHarness onOpen={onOpen}>
        <div data-testid="terminal-like-pane" />
      </SwipeHarness>,
    );

    const drawer = getByTestId('drawer');
    vi.spyOn(drawer, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 700,
      top: 0,
      left: 0,
      right: 300,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const pane = getByTestId('terminal-like-pane');
    pane.addEventListener('touchstart', (e) => e.stopPropagation(), { capture: true });
    pane.addEventListener('touchmove', (e) => e.stopPropagation(), { capture: true });
    pane.addEventListener('touchend', (e) => {
      e.stopPropagation();
      onChildTouchEnd();
    }, { capture: true });
    pane.addEventListener('touchcancel', onChildTouchCancel, { capture: true });

    fireEvent.touchStart(pane, {
      touches: [{ identifier: 9, clientX: 8, clientY: 240 }],
    });
    fireEvent.touchMove(pane, {
      touches: [{ identifier: 9, clientX: 180, clientY: 242 }],
    });
    expect(onChildTouchCancel).toHaveBeenCalledTimes(1);

    fireEvent.touchEnd(pane, {
      changedTouches: [{ identifier: 9, clientX: 180, clientY: 242 }],
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onChildTouchEnd).not.toHaveBeenCalled();
  });
});
