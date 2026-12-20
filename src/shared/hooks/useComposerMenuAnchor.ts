import { useCallback, useEffect, useRef, useState } from 'react';

import type { ComposerMenuAnchor } from '@/shared/types';


const VIEWPORT_MARGIN = 8;
const MENU_GAP = 8;
/** Below this width the popover spans the viewport instead of hugging its trigger. */
const PHONE_MAX_WIDTH = 640;
/** Keeps a phone popover tall even when its trigger sits low on the screen. */
const PHONE_MIN_MENU_HEIGHT = 280;
/** Minimum space above a desktop trigger before flipping the popover below when more room exists downward. */
const DESKTOP_UPWARD_COMFORT_HEIGHT = 320;
const MIN_POPOVER_FLOOR_HEIGHT = 160;

function computeClampedAxisPlacement(
  rawOffset: number,
  clearance: number,
  viewportCap: number,
  isPhoneViewport: boolean,
): { offset: number; maxHeight: number } {
  const desiredMaxHeight = isPhoneViewport
    ? Math.max(MIN_POPOVER_FLOOR_HEIGHT, Math.min(PHONE_MIN_MENU_HEIGHT, clearance))
    : Math.max(MIN_POPOVER_FLOOR_HEIGHT, clearance);
  const maxHeight = viewportCap > 0 ? Math.min(desiredMaxHeight, viewportCap) : desiredMaxHeight;
  const offset = viewportCap > 0
    ? Math.min(rawOffset, Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - maxHeight))
    : rawOffset;
  return { offset, maxHeight };
}

/**
 * Positions a composer popover relative to its trigger and right-aligned to it.
 *
 * Defaults to anchoring above (`right`/`bottom`) so bottom-docked composer menus
 * grow upward without frame-one measurement flicker. When a trigger sits high in
 * the viewport (such as a scrolled task dispatch form) and more vertical room is
 * available below than above, flips to downward anchoring (`right`/`top`).
 */
export function useComposerMenuAnchor(
  isOpen: boolean,
  onClose: () => void,
  preferredWidth = 320,
) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // Holds the latest viewport-relative placement box for the active popover portal.
  const [anchor, setAnchor] = useState<ComposerMenuAnchor | null>(null);
  // Tracks whether the viewport is below the phone breakpoint so callers can switch to a bottom sheet without a second resize listener.
  const [isPhone, setIsPhone] = useState(() => (
    typeof window !== 'undefined' ? window.innerWidth < PHONE_MAX_WIDTH : false
  ));

  const updateAnchor = useCallback(() => {
    const nextIsPhone = window.innerWidth < PHONE_MAX_WIDTH;
    setIsPhone(nextIsPhone);

    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }

    const right = nextIsPhone
      ? VIEWPORT_MARGIN
      : Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.right);
    const maxWidth = nextIsPhone
      ? window.innerWidth - VIEWPORT_MARGIN * 2
      : Math.max(200, Math.min(preferredWidth, window.innerWidth - right - VIEWPORT_MARGIN));

    const hasTriggerLayout = rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.bottom > 0;
    const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
    const spaceBelow = window.innerHeight - rect.bottom - MENU_GAP - VIEWPORT_MARGIN;
    const upwardComfortHeight = nextIsPhone ? PHONE_MIN_MENU_HEIGHT : DESKTOP_UPWARD_COMFORT_HEIGHT;
    const shouldPlaceBelow =
      hasTriggerLayout && spaceAbove < upwardComfortHeight && spaceBelow > spaceAbove;
    const viewportCap = Math.max(0, window.innerHeight - VIEWPORT_MARGIN * 2);

    if (shouldPlaceBelow) {
      const rawTop = Math.max(VIEWPORT_MARGIN, rect.bottom + MENU_GAP);
      const clearanceBelow = Math.max(0, window.innerHeight - rawTop - VIEWPORT_MARGIN);
      const { offset: top, maxHeight } = computeClampedAxisPlacement(
        rawTop,
        clearanceBelow,
        viewportCap,
        nextIsPhone,
      );
      setAnchor({
        right,
        top,
        maxHeight,
        maxWidth,
      });
      return;
    }

    if (!hasTriggerLayout) {
      setAnchor({
        right,
        bottom: window.innerHeight - rect.top + MENU_GAP,
        maxHeight: nextIsPhone
          ? Math.max(MIN_POPOVER_FLOOR_HEIGHT, Math.min(PHONE_MIN_MENU_HEIGHT, spaceAbove))
          : Math.max(MIN_POPOVER_FLOOR_HEIGHT, spaceAbove),
        maxWidth,
      });
      return;
    }

    const rawBottom = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + MENU_GAP);
    const clearanceAbove = Math.max(0, window.innerHeight - rawBottom - VIEWPORT_MARGIN);
    const { offset: bottom, maxHeight } = computeClampedAxisPlacement(
      rawBottom,
      clearanceAbove,
      viewportCap,
      nextIsPhone,
    );

    setAnchor({
      right,
      bottom,
      maxHeight,
      maxWidth,
    });
  }, [preferredWidth]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        onClose();
      }
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    updateAnchor();

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [isOpen, onClose, updateAnchor]);

  return { triggerRef, menuRef, anchor, isPhone, updateAnchor };
}
