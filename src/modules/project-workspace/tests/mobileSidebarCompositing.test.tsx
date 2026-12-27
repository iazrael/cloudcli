import { act, fireEvent, render } from '@testing-library/react';
import { createContext, useContext, useRef } from 'react';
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

import { useSidebarSwipeToOpen } from '@/modules/project-workspace/hooks/useSidebarSwipeToOpen';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';

function SwipeHarness({ onOpen }: { onOpen: () => void }) {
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
    <div ref={containerRef} className="hidden">
      <button ref={backdropRef} type="button" aria-label="backdrop" />
      <div ref={drawerRef} data-testid="drawer" />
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
    const root = container.firstElementChild as HTMLDivElement;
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

    fireEvent.touchStart(window, {
      touches: [{ identifier: 1, clientX: 10, clientY: 200 }],
    });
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
});
