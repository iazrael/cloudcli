import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, test, vi } from 'vitest';

import { ActionMenu, type ActionMenuItem } from '@/shared/ui/ActionMenu';

const makeItems = (count: number, onSelect = vi.fn()): ActionMenuItem[] =>
  Array.from({ length: count }, (_, index) => ({
    key: `item-${index}`,
    label: `Action ${index}`,
    onSelect,
  }));

const ORIGINAL_INNER_HEIGHT = window.innerHeight;
const ORIGINAL_INNER_WIDTH = window.innerWidth;
const ORIGINAL_GET_BOUNDING_CLIENT_RECT = HTMLElement.prototype.getBoundingClientRect;

afterEach(() => {
  window.innerHeight = ORIGINAL_INNER_HEIGHT;
  window.innerWidth = ORIGINAL_INNER_WIDTH;
  HTMLElement.prototype.getBoundingClientRect = ORIGINAL_GET_BOUNDING_CLIENT_RECT;
});

describe('ActionMenu portal positioning and scroll lifecycle', () => {
  test('clamps an overflowing portal menu inside the viewport, stays open on internal scroll, and closes on page scroll', () => {
    window.innerHeight = 360;
    window.innerWidth = 800;
    HTMLElement.prototype.getBoundingClientRect = () => ({
      top: 40,
      bottom: 72,
      left: 100,
      right: 140,
      width: 40,
      height: 32,
      x: 100,
      y: 40,
      toJSON: () => {},
    });

    render(
      <ActionMenu
        label="Actions"
        portal
        items={makeItems(12)}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    const menu = screen.getByRole('menu');
    assert.equal(menu.style.top, '8px');
    assert.equal(menu.style.maxHeight, '344px');
    assert.equal(menu.style.left, '8px');
    assert.match(menu.className, /overflow-y-auto/);

    // Scrolling inside the overflowing menu keeps it open.
    fireEvent.scroll(menu);
    assert.ok(screen.getByRole('menu'));

    // Scrolling the outer page closes the floating portal menu.
    fireEvent.scroll(document);
    assert.equal(screen.queryByRole('menu'), null);
  });

  test('caps a flipped-above portal menu maxHeight above the trigger top', () => {
    window.innerHeight = 400;
    window.innerWidth = 800;
    HTMLElement.prototype.getBoundingClientRect = () => ({
      top: 340,
      bottom: 376,
      left: 300,
      right: 340,
      width: 40,
      height: 36,
      x: 300,
      y: 340,
      toJSON: () => {},
    });

    render(
      <ActionMenu
        label="More"
        portal
        items={makeItems(3)}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const menu = screen.getByRole('menu');
    const top = Number.parseFloat(menu.style.top);
    const maxHeight = Number.parseFloat(menu.style.maxHeight);

    assert.ok(top >= 8, `expected top (${top}) >= 8`);
    assert.ok(top + maxHeight <= 340 - 6 + 0.01, `expected menu bottom (${top + maxHeight}) <= trigger top - 6`);
  });

  test('clamps right-edge portal menus horizontally and restores focus on Escape', () => {
    window.innerHeight = 600;
    window.innerWidth = 400;
    HTMLElement.prototype.getBoundingClientRect = () => ({
      top: 20,
      bottom: 52,
      left: 360,
      right: 398,
      width: 38,
      height: 32,
      x: 360,
      y: 20,
      toJSON: () => {},
    });

    render(
      <ActionMenu
        label="Overflow"
        portal
        items={makeItems(2)}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Overflow' });
    fireEvent.click(trigger);

    const menu = screen.getByRole('menu');
    const left = Number.parseFloat(menu.style.left);
    assert.ok(left <= 400 - 260 - 8 + 0.01, `expected left (${left}) clamped within viewport right edge`);

    fireEvent.keyDown(document, { key: 'Escape' });
    assert.equal(screen.queryByRole('menu'), null);
    assert.equal(document.activeElement, trigger);
  });
});
