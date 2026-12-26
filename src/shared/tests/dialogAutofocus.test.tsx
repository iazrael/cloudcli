import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Dialog, DialogContent } from '@/shared/ui/Dialog';

/**
 * Pins open-focus behavior per input device. A programmatic focus() on a text
 * field outside a user gesture leaves iOS Safari with a hidden keyboard that
 * pops on the first subsequent touch, so touch-primary devices park focus on
 * the dialog panel instead, while pointer devices keep autofocusing the first
 * focusable element (the command palette relies on it for typing).
 */

const renderDialog = () => render(
  <Dialog open>
    <DialogContent>
      <input aria-label="search" />
      <button type="button">confirm</button>
    </DialogContent>
  </Dialog>,
);

// Autofocus is applied in a rAF callback, so wait one frame before asserting.
const nextFrame = () => act(async () => {
  await new Promise(requestAnimationFrame);
});

const setPointerFine = (fine: boolean) => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('pointer: fine') ? fine : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
};

describe('DialogContent open autofocus', () => {
  it('focuses the first focusable element on pointer devices', async () => {
    const restore = setPointerFine(true);
    try {
      renderDialog();
      await nextFrame();

      expect(document.activeElement).toBe(screen.getByLabelText('search'));
    } finally {
      restore();
    }
  });

  it('parks focus on the panel when the first focusable is a text field on touch devices', async () => {
    const restore = setPointerFine(false);
    try {
      renderDialog();
      await nextFrame();

      expect(document.activeElement).toBe(screen.getByRole('dialog'));
    } finally {
      restore();
    }
  });

  it('still focuses a leading button on touch devices', async () => {
    const restore = setPointerFine(false);
    try {
      render(
        <Dialog open>
          <DialogContent>
            <button type="button">confirm</button>
            <input aria-label="search" />
          </DialogContent>
        </Dialog>,
      );
      await nextFrame();

      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm' }));
    } finally {
      restore();
    }
  });

  it('wraps Shift+Tab from the focused panel to the last focusable element', async () => {
    const restore = setPointerFine(false);
    try {
      renderDialog();
      await nextFrame();

      fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });

      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm' }));
    } finally {
      restore();
    }
  });

  // Plain Tab from the panel relies on native traversal (the trap only
  // intercepts Shift+Tab at the panel), which jsdom cannot synthesize, so it
  // has no test here — in a browser the tabindex=-1 panel is skipped and the
  // first focusable child receives focus.
});
