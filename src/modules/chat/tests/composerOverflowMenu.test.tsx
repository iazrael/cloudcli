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
    onCompactContext: vi.fn(),
    canCompactContext: true,
    onClearContext: vi.fn(),
    canClearContext: true,
    isTurnRunning: false,
  };
}

function openPanel() {
  fireEvent.click(screen.getByRole('button', { name: 'input.moreTools' }));
}

describe('ComposerOverflowMenu', () => {
  it('renders the trigger closed, then the four rows in order (attachments, commands, separator, compact-context, clear-context)', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} />);

    expect(screen.queryByText('input.attachFiles')).toBeNull();
    expect(screen.queryByText('input.showAllCommands')).toBeNull();
    expect(screen.queryByText('misc.compactContext')).toBeNull();
    expect(screen.queryByText('misc.clearContext')).toBeNull();

    openPanel();

    expect(screen.getByText('input.attachFiles')).toBeTruthy();
    expect(screen.getByText('input.showAllCommands')).toBeTruthy();
    expect(screen.getByText('97')).toBeTruthy();
    expect(screen.getByText('misc.compactContext')).toBeTruthy();
    expect(screen.getByText('misc.clearContext')).toBeTruthy();

    const attachments = screen.getByRole('menuitem', { name: 'input.attachFiles' });
    // The command row's accessible name includes its trailing count badge.
    const commands = screen.getByRole('menuitem', { name: /input\.showAllCommands/ });
    const separator = screen.getByRole('separator');
    const compactContext = screen.getByRole('menuitem', { name: 'misc.compactContext' });
    const clearContext = screen.getByRole('menuitem', { name: 'misc.clearContext' });
    expect(attachments.compareDocumentPosition(commands) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(commands.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(separator.compareDocumentPosition(compactContext) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(compactContext.compareDocumentPosition(clearContext) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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

  it('compacts the context from the panel', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    const compactRow = screen.getByRole('menuitem', { name: 'misc.compactContext' });
    expect(compactRow).toHaveProperty('disabled', false);
    fireEvent.click(compactRow);
    expect(props.onCompactContext).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('misc.compactContext')).toBeNull();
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

  it('disables compact-context and clear-context rows while a turn is running', () => {
    const props = { ...makeProps(), isTurnRunning: true };
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    expect(screen.getByRole('menuitem', { name: 'misc.compactContext' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'misc.clearContext' })).toHaveProperty('disabled', true);
  });

  it('disables compact-context when canCompactContext is false without disabling clear-context', () => {
    const props = { ...makeProps(), canCompactContext: false };
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    expect(screen.getByRole('menuitem', { name: 'misc.compactContext' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'misc.clearContext' })).toHaveProperty('disabled', false);
  });

  it('disables clear-context when canClearContext is false without disabling compact-context', () => {
    const props = { ...makeProps(), canClearContext: false };
    render(<ComposerOverflowMenu {...props} />);
    openPanel();
    const clearRow = screen.getByRole('menuitem', { name: 'misc.clearContext' });
    expect(clearRow).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'misc.compactContext' })).toHaveProperty('disabled', false);
    fireEvent.click(clearRow);
    expect(props.onClearContext).not.toHaveBeenCalled();
  });

  it('drops context rows and separator when neither compact nor clear is available', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} onCompactContext={undefined} onClearContext={undefined} />);
    openPanel();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.queryByText('misc.compactContext')).toBeNull();
    expect(screen.queryByText('misc.clearContext')).toBeNull();
    expect(screen.getByText('input.attachFiles')).toBeTruthy();
    expect(screen.getByText('input.showAllCommands')).toBeTruthy();
  });

  it('drops the clear-context row while keeping compact-context and separator when only compact is available', () => {
    const props = makeProps();
    render(<ComposerOverflowMenu {...props} onClearContext={undefined} />);
    openPanel();
    expect(screen.getByRole('separator')).toBeTruthy();
    expect(screen.getByText('misc.compactContext')).toBeTruthy();
    expect(screen.queryByText('misc.clearContext')).toBeNull();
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
