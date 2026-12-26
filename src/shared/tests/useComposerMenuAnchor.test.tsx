import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { useCallback, useState } from 'react';
import { afterEach, test } from 'vitest';

import { useComposerMenuAnchor } from '@/shared/hooks/useComposerMenuAnchor';

const ORIGINAL_INNER_WIDTH = window.innerWidth;
const ORIGINAL_INNER_HEIGHT = window.innerHeight;

type RectBox = {
  x: number;
  y: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  const box: RectBox = {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
  return {
    ...box,
    toJSON: () => box,
  };
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}

function AnchorHarness({ rect }: { rect: DOMRect }) {
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, anchor, isPhone, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  return (
    <div>
      <button
        ref={(node) => {
          triggerRef.current = node;
          if (node) {
            node.getBoundingClientRect = () => rect;
          }
        }}
        type="button"
        onClick={() => {
          updateAnchor();
          setIsOpen(true);
        }}
      >
        open
      </button>
      {anchor && (
        <output data-testid="anchor-json">
          {JSON.stringify({ ...anchor, isPhone })}
        </output>
      )}
    </div>
  );
}

afterEach(() => {
  setViewport(ORIGINAL_INNER_WIDTH, ORIGINAL_INNER_HEIGHT);
});

test('phone viewport uses available clearance above trigger instead of capping maxHeight at 280px', () => {
  setViewport(390, 844);
  render(<AnchorHarness rect={makeRect(320, 760, 44, 40)} />);

  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  const parsed = JSON.parse(screen.getByTestId('anchor-json').textContent ?? '{}');

  assert.equal(parsed.isPhone, true);
  assert.ok(parsed.maxHeight > 700, `expected maxHeight > 700 on 844px tall phone, got ${parsed.maxHeight}`);
  assert.equal(parsed.maxWidth, 374);
});

test('phone viewport flips below trigger when top clearance is tight and uses clearance below', () => {
  setViewport(390, 844);
  render(<AnchorHarness rect={makeRect(320, 80, 44, 40)} />);

  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  const parsed = JSON.parse(screen.getByTestId('anchor-json').textContent ?? '{}');

  assert.equal(parsed.isPhone, true);
  assert.equal(typeof parsed.top, 'number');
  assert.equal(parsed.bottom, undefined);
  assert.ok(parsed.maxHeight > 650, `expected downward maxHeight > 650, got ${parsed.maxHeight}`);
});
