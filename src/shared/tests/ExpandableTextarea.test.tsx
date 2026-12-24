import assert from 'node:assert/strict';

import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, test, vi } from 'vitest';

import { ExpandableTextarea } from '@/shared/ui/ExpandableTextarea';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

/** Controlled harness so typed/cleared text flows through the same props the form uses. */
function Harness() {
  const [value, setValue] = useState('');
  return (
    <ExpandableTextarea
      value={value}
      onChange={(event) => setValue(event.target.value)}
      aria-label="prompt"
    />
  );
}

/** jsdom lays textareas out at zero height, so pin the metrics the auto-sizer reads. */
function pinContentLines(textarea: HTMLTextAreaElement, lines: number) {
  Object.defineProperty(textarea, 'scrollHeight', { get: () => lines * 24, configurable: true });
  Object.defineProperty(textarea, 'clientHeight', { get: () => lines * 24, configurable: true });
}

const expandTrigger = () => screen.queryByRole('button', { name: 'Fullscreen editor' });
const fullscreenShell = () => document.querySelector('[data-fullscreen-shell="true"]');

describe('ExpandableTextarea', () => {
  test('renders as a plain field without an expand trigger while content is short', () => {
    render(<Harness />);

    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 1);
    fireEvent.change(textarea, { target: { value: 'one line' } });

    assert.equal(textarea.value, 'one line');
    assert.equal(expandTrigger(), null);
    assert.equal(textarea.style.height, '24px');
  });

  test('shows the expand trigger and keeps the typed value once content exceeds two lines', () => {
    render(<Harness />);

    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 3);
    fireEvent.change(textarea, { target: { value: 'l1\nl2\nl3' } });

    assert.equal(textarea.value, 'l1\nl2\nl3');
    assert.ok(expandTrigger(), 'the trigger appears above two lines');
  });

  test('enters fullscreen, leaves via the header button, and keeps the draft', () => {
    render(<Harness />);

    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 3);
    fireEvent.change(textarea, { target: { value: 'l1\nl2\nl3' } });

    fireEvent.click(expandTrigger() as HTMLButtonElement);
    assert.ok(fullscreenShell(), 'entering fullscreen mounts the overlay shell');
    assert.equal(textarea.dataset.fullscreenEditor, 'true');

    const exit = screen.getByRole('button', { name: 'Exit fullscreen' });
    fireEvent.click(exit);
    assert.equal(fullscreenShell(), null);
    assert.equal(textarea.dataset.fullscreenEditor, undefined);
    assert.equal(textarea.value, 'l1\nl2\nl3', 'the draft survives the round trip');
  });

  test('Esc leaves fullscreen', () => {
    render(<Harness />);

    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 3);
    fireEvent.change(textarea, { target: { value: 'l1\nl2\nl3' } });
    fireEvent.click(expandTrigger() as HTMLButtonElement);
    assert.ok(fullscreenShell());

    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(fullscreenShell(), null);
  });

  test('the expand trigger disappears again once the draft shrinks below two lines', () => {
    render(<Harness />);

    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 3);
    fireEvent.change(textarea, { target: { value: 'l1\nl2\nl3' } });
    assert.ok(expandTrigger());

    pinContentLines(textarea, 1);
    fireEvent.change(textarea, { target: { value: 'short' } });
    assert.equal(expandTrigger(), null);
  });
});
