import { useCallback, useEffect, useRef, useState } from 'react';

import type { ComposerMenuAnchor } from '@/shared/types';


const VIEWPORT_MARGIN = 8;
const MENU_GAP = 8;
/** Below this width the popover spans the viewport instead of hugging its trigger. */
const PHONE_MAX_WIDTH = 640;
/** Keeps a phone popover tall even when its trigger sits low on the screen. */
const PHONE_MIN_MENU_HEIGHT = 280;

/**
 * Positions a composer popover above its trigger and right-aligned to it.
 *
 * Anchoring with `right`/`bottom` rather than `left`/`top` lets the menu grow
 * upward and leftward without measuring itself first, so it never paints in the
 * wrong spot for a frame. On phones the popover spans the viewport width and
 * gains a taller floor, so the model list fits without a cramped 320px strip.
 */
export function useComposerMenuAnchor(
  isOpen: boolean,
  onClose: () => void,
  preferredWidth = 320,
) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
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
    const availableHeight = rect.top - MENU_GAP - VIEWPORT_MARGIN;
    // A taller floor on phones, but never taller than the space above the
    // trigger, so a short (landscape) viewport cannot clip the menu's top.
    setAnchor({
      right,
      bottom: window.innerHeight - rect.top + MENU_GAP,
      maxHeight: nextIsPhone
        ? Math.max(160, Math.min(PHONE_MIN_MENU_HEIGHT, availableHeight))
        : Math.max(160, availableHeight),
      maxWidth: nextIsPhone
        ? window.innerWidth - VIEWPORT_MARGIN * 2
        : Math.max(200, Math.min(preferredWidth, window.innerWidth - right - VIEWPORT_MARGIN)),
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
