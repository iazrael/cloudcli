import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import ComposerOverflowMenu from '@/modules/chat/composer/ComposerOverflowMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      if (options?.defaultValue) return options.defaultValue;
      return key;
    },
  }),
}));

function makeProps() {
  return {
    onOpenAttachmentPicker: vi.fn(),
    slashCommandsCount: 97,
    onToggleCommandMenu: vi.fn(),
    onClearContext: vi.fn(),
    isTurnRunning: false,
  };
}

function openPanel() {
  fireEvent.click(screen.getByRole('button', { name: 'input.moreTools' }));
}

describe('ComposerOverflowMenu', () => {
  it('renders the trigger closed, then the three rows in order (attachments, commands, clear-context)', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} />);

    expect(screen.queryByText('input.attachFiles')).toBeNull();
    expect(screen.queryByText('input.showAllCommands')).toBeNull();
    expect(screen.queryByText('misc.clearContext')).toBeNull();

    openPanel();

    expect(screen.getByText('input.attachFiles')).toBeTruthy();
    expect(screen.getByText('input.showAllCommands')).toBeTruthy();
    expect(screen.getByText('97')).toBeTruthy();
    expect(screen.getByText('misc.clearContext')).toBeTruthy();

    const attachments = screen.getByRole('menuitem', { name: 'input.attachFiles' });
    // The command row's accessible name includes its trailing count badge.
    const commands = screen.getByRole('menuitem', { name: /input\.showAllCommands/ });
    const clearContext = screen.getByRole('menuitem', { name: 'misc.clearContext' });
    expect(attachments.compareDocumentPosition(commands) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(commands.compareDocumentPosition(clearContext) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('carries no badge on the trigger itself', () => {
    render(<ComposerOverflowMenu {...makeProps()} />);
    const trigger = screen.getByRole('button', { name: 'input.moreTools' });
    expect(trigger.textContent).toBe('');
  });

  it('opens the attachment picker from the first row and closes the panel', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    fireEvent.click(screen.getByRole('menuitem', { name: 'input.attachFiles' }));
    expect(props.onOpenAttachmentPicker).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('input.attachFiles')).toBeNull();
  });

  it('opens the command menu from the panel', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    fireEvent.click(screen.getByRole('menuitem', { name: /input\.showAllCommands/ }));
    expect(props.onToggleCommandMenu).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('input.showAllCommands')).toBeNull();
  });

  it('clears the context from the panel', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    const clearRow = screen.getByRole('menuitem', { name: 'misc.clearContext' });
    expect(clearRow).toHaveProperty('disabled', false);
    fireEvent.click(clearRow);
    expect(props.onClearContext).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('misc.clearContext')).toBeNull();
  });

  it('disables the clear-context row while a turn is running', () => {
    const props = { ...makeProps(), isTurnRunning: true };
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    expect(screen.getByRole('menuitem', { name: 'misc.clearContext' })).toHaveProperty('disabled', true);
  });

  it('drops the clear-context row entirely without onClearContext', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} onClearContext={undefined} />);
    openPanel();
    expect(screen.queryByText('misc.clearContext')).toBeNull();
    expect(screen.getByText('input.attachFiles')).toBeTruthy();
    expect(screen.getByText('input.showAllCommands')).toBeTruthy();
  });

  it('closes on outside pointer down', () => {
    render(<ComposerOverflowMenu {...makeProps()} />);
    openPanel();
    fireEvent(document, new Event('pointerdown', { bubbles: true }));
    expect(screen.queryByText('input.showAllCommands')).toBeNull();
  });

  it('closes on Escape and refocuses the trigger', () => {
    render(<ComposerOverflowMenu {...makeProps()} />);
    const trigger = screen.getByRole('button', { name: 'input.moreTools' });
    openPanel();
    expect(screen.getByText('input.showAllCommands')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('input.showAllCommands')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

it('moves clear-input into mobile overflow and blocks it during voice capture', () => {
  const onClearInput = vi.fn();
  const props = makeProps();
  const {rerender} = render(<ComposerOverflowMenu {...props} onClearInput={onClearInput} clearInputDisabled />);
  openPanel();
  const blocked = screen.getByRole('menuitem', {name:'Clear input'});
  expect((blocked as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(blocked);
  expect(onClearInput).not.toHaveBeenCalled();
  rerender(<ComposerOverflowMenu {...props} onClearInput={onClearInput} clearInputDisabled={false} />);
  fireEvent.click(screen.getByRole('menuitem', {name:'Clear input'}));
  expect(onClearInput).toHaveBeenCalledTimes(1);
});
