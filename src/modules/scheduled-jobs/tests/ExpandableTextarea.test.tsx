import assert from 'node:assert/strict';

import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, test, vi } from 'vitest';

import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { ExpandableTextarea } from '@/modules/scheduled-jobs/ExpandableTextarea';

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
    const activeFullscreenTextarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    assert.equal(activeFullscreenTextarea.dataset.fullscreenEditor, 'true');

    const exit = screen.getByRole('button', { name: 'Exit fullscreen' });
    fireEvent.click(exit);
    assert.equal(fullscreenShell(), null);
    const activeCompactTextarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    assert.equal(activeCompactTextarea.dataset.fullscreenEditor, undefined);
    assert.equal(activeCompactTextarea.value, 'l1\nl2\nl3', 'the draft survives the round trip');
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

  test('portals fullscreen layer to document.body and claims Escape inside a host modal', () => {
    const onCloseModal = vi.fn();

    function ModalHost() {
      const dialogRef = useRef<HTMLDivElement | null>(null);
      const [value, setValue] = useState('l1\nl2\nl3');
      useTopEscapeLayer(dialogRef, true, onCloseModal);
      return (
        <div ref={dialogRef} role="dialog" aria-modal="true" data-escape-layer="true">
          <div className="overflow-hidden">
            <ExpandableTextarea
              fullscreenTitle="Prompt"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              aria-label="prompt"
            />
          </div>
        </div>
      );
    }

    render(<ModalHost />);
    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 3);
    fireEvent.input(textarea);

    fireEvent.click(expandTrigger() as HTMLButtonElement);
    const shell = fullscreenShell();
    assert.ok(shell);
    assert.equal(shell?.parentElement, document.body, 'portals outside modal overflow/backdrop-filter');
    assert.ok(shell?.textContent?.includes('Prompt'), 'shows custom fullscreen title');

    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(fullscreenShell(), null, 'Escape exits fullscreen');
    assert.equal(onCloseModal.mock.calls.length, 0, 'Escape does not dismiss the host modal');
  });

  test('preserves caret selection across fullscreen enter and exit', () => {
    render(<Harness />);
    const textarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    pinContentLines(textarea, 3);
    fireEvent.change(textarea, { target: { value: 'line1\nline2\nline3' } });
    textarea.setSelectionRange(3, 8);

    fireEvent.click(expandTrigger() as HTMLButtonElement);
    const fullscreenTextarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    assert.equal(fullscreenTextarea.selectionStart, 3);
    assert.equal(fullscreenTextarea.selectionEnd, 8);

    fullscreenTextarea.setSelectionRange(6, 11);
    fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen' }));
    const compactTextarea = screen.getByRole('textbox', { name: 'prompt' }) as HTMLTextAreaElement;
    assert.equal(compactTextarea.selectionStart, 6);
    assert.equal(compactTextarea.selectionEnd, 11);
  });
});
