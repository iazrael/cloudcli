import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  TouchEvent as ReactTouchEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useProjectSidebarState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useSidebarSwipeToOpen } from '@/modules/project-workspace/hooks/useSidebarSwipeToOpen';
import { Sidebar } from '@/modules/sidebar';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import {
  SIDEBAR_WIDTH_KEYBOARD_STEP,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  useSidebarWidth,
} from '@/shared/hooks/useSidebarWidth';
import type { ProjectWorkspaceShellProps, SystemUpdateController } from '@/shared/types';

/** Keeps the mobile drawer mounted during its 150ms close animation before dropping to `display: none`. */
const MOBILE_DRAWER_CLOSE_TRANSITION_MS = 180;

type ProjectSidebarRegionProps = Pick<ProjectWorkspaceShellProps, 'isMobile'> & {
  /** Shared self-update controller owned by ProjectWorkspaceShell. */
  selfUpdate: SystemUpdateController;
};

/** Rendered by ProjectWorkspaceShell to host the sidebar module, docked on desktop and as a drawer on mobile. */
function ProjectSidebarRegion({
  isMobile,
  selfUpdate,
}: ProjectSidebarRegionProps) {
  const { t } = useTranslation('common');
  const { sidebarOpen, setSidebarOpen, sidebarSharedProps } = useProjectSidebarState();
  // Retains layout display solely across the 150ms close animation; once settled closed,
  // dropping to `hidden` (`display: none`) tears down iOS WebKit CABackdropLayer / sticky compositing layers.
  const [isMobileClosing, setIsMobileClosing] = useState(false);
  const wasMobileSidebarOpenRef = useRef(sidebarOpen);

  useEffect(() => {
    if (!isMobile) {
      wasMobileSidebarOpenRef.current = false;
      setIsMobileClosing(false);
      return undefined;
    }
    if (sidebarOpen) {
      wasMobileSidebarOpenRef.current = true;
      setIsMobileClosing(false);
      return undefined;
    }
    if (!wasMobileSidebarOpenRef.current) {
      return undefined;
    }
    wasMobileSidebarOpenRef.current = false;
    setIsMobileClosing(true);
    const timer = window.setTimeout(() => {
      setIsMobileClosing(false);
    }, MOBILE_DRAWER_CLOSE_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [isMobile, sidebarOpen]);
  const { width: sidebarWidth, setWidth: setSidebarWidth, resetWidth: resetSidebarWidth } = useSidebarWidth();
  // Hide sidebar leaves a 48px icon rail behind, which sizes itself — the stored
  // width and the drag handle only apply while the full sidebar is on screen.
  const { sidebarVisible } = useUiPreferences();
  const isSidebarResizable = !isMobile && sidebarVisible;
  // Drag origin; null while no resize is in progress.
  const resizeOriginRef = useRef<{ pointerX: number; width: number } | null>(null);
  const resizeFrameRef = useRef<number | null>(null);
  const pendingWidthRef = useRef<number>(sidebarWidth);

  // Refs for the mobile drawer so the edge-swipe gesture can drive transform/opacity imperatively.
  const containerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  const openSidebar = useCallback(() => {
    setSidebarOpen(true);
  }, [setSidebarOpen]);

  // Left-edge swipe only exists while the mobile drawer is closed; desktop never enables it.
  useSidebarSwipeToOpen({
    enabled: isMobile && !sidebarOpen,
    onOpen: openSidebar,
    containerRef,
    backdropRef,
    drawerRef,
  });

  const handleBackdropClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setSidebarOpen(false);
  }, [setSidebarOpen]);

  const handleBackdropTouch = useCallback((event: ReactTouchEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSidebarOpen(false);
  }, [setSidebarOpen]);

  // Sidebar resizing (desktop only). Pointer capture keeps the drag alive when
  // the cursor leaves the 4px handle, and the width is only written to storage
  // once the pointer is released.
  const handleResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeOriginRef.current = { pointerX: event.clientX, width: sidebarWidth };
    pendingWidthRef.current = sidebarWidth;
    document.body.style.userSelect = 'none';
  }, [sidebarWidth]);

  const handleResizeMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOriginRef.current;
    if (!origin) return;

    pendingWidthRef.current = origin.width + (event.clientX - origin.pointerX);
    if (resizeFrameRef.current !== null) return;
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      setSidebarWidth(pendingWidthRef.current, false);
    });
  }, [setSidebarWidth]);

  const handleResizeEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizeOriginRef.current) return;
    resizeOriginRef.current = null;

    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
      resizeFrameRef.current = null;
    }
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.style.userSelect = '';
    setSidebarWidth(pendingWidthRef.current);
  }, [setSidebarWidth]);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSidebarWidth(sidebarWidth - SIDEBAR_WIDTH_KEYBOARD_STEP);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSidebarWidth(sidebarWidth + SIDEBAR_WIDTH_KEYBOARD_STEP);
    } else if (event.key === 'Home') {
      event.preventDefault();
      resetSidebarWidth();
    }
  }, [resetSidebarWidth, setSidebarWidth, sidebarWidth]);

  // Going mobile or collapsing mid-drag unmounts the separator, so the pointerup
  // that would have ended the drag never arrives: the body stays unselectable, and
  // the live origin would make a plain hover resize the sidebar once it is back.
  useEffect(() => {
    if (isSidebarResizable) return;
    resizeOriginRef.current = null;
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
      resizeFrameRef.current = null;
    }
    document.body.style.userSelect = '';
  }, [isSidebarResizable]);

  // A drag interrupted by an unmount must not leave the page unselectable.
  useEffect(() => () => {
    if (resizeFrameRef.current !== null) window.cancelAnimationFrame(resizeFrameRef.current);
    document.body.style.userSelect = '';
  }, []);

  if (!isMobile) {
    return (
      <div
        className="relative h-full flex-shrink-0 border-r border-border/50"
        style={isSidebarResizable ? { width: sidebarWidth } : undefined}
      >
        <Sidebar {...sidebarSharedProps} selfUpdate={selfUpdate} />
        {isSidebarResizable && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('versionUpdate.ariaLabels.resizeSidebar')}
            aria-valuenow={sidebarWidth}
            aria-valuemin={SIDEBAR_WIDTH_MIN}
            aria-valuemax={SIDEBAR_WIDTH_MAX}
            tabIndex={0}
            className="absolute inset-y-0 -right-0.5 z-10 w-1 cursor-col-resize hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
            onPointerDown={handleResizeStart}
            onPointerMove={handleResizeMove}
            onPointerUp={handleResizeEnd}
            onPointerCancel={handleResizeEnd}
            onDoubleClick={resetSidebarWidth}
            onKeyDown={handleResizeKeyDown}
          />
        )}
      </div>
    );
  }

  const showMobileDrawerShell = sidebarOpen || isMobileClosing;

  return (
    <div
      ref={containerRef}
      aria-hidden={!sidebarOpen || undefined}
      className={`fixed inset-0 z-50 transition-opacity duration-150 ease-out ${
        showMobileDrawerShell ? 'flex' : 'hidden'
      } ${
        sidebarOpen ? 'visible opacity-100' : 'pointer-events-none invisible opacity-0'
      }`}
    >
      <button
        ref={backdropRef}
        type="button"
        tabIndex={sidebarOpen ? 0 : -1}
        className="absolute inset-0 bg-background/60 backdrop-blur-sm transition-opacity duration-150 ease-out"
        onClick={handleBackdropClick}
        onTouchStart={handleBackdropTouch}
        aria-label={t('versionUpdate.ariaLabels.closeSidebar')}
      />
      <div
        ref={drawerRef}
        className={`relative h-full w-[85vw] max-w-sm transform border-r border-border/40 bg-card transition-transform duration-150 ease-out sm:w-80 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
        onClick={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
      >
        <Sidebar {...sidebarSharedProps} selfUpdate={selfUpdate} />
      </div>
    </div>
  );
}

export default memo(ProjectSidebarRegion);
