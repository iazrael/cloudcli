import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';

const request: PendingPermissionRequest = {
  requestId: 'ask_1',
  toolName: 'AskUserQuestion',
  input: {
    questions: [
      {
        header: 'Mode',
        question: 'Which mode should we use?',
        options: [
          { label: 'Fast', description: 'Skip extra checks' },
          { label: 'Strict', description: 'Run every check' },
        ],
      },
      {
        header: 'Scope',
        question: 'Which scope?',
        options: [{ label: 'Client' }, { label: 'Server' }],
      },
    ],
  },
};

describe('AskUserQuestionPanel collapse', () => {
  it('folds to a single header row, ignores shortcuts while folded, and keeps selections when reopened', () => {
    const onDecision = vi.fn();
    render(
      <AskUserQuestionPanel
        request={request}
        providerLabel="Claude"
        onDecision={onDecision}
      />,
    );

    // Select an option on step 1, then open Other and type a draft on step 2.
    fireEvent.click(screen.getByRole('button', { name: /Fast/ }));
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(screen.getByText('Which scope?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Other\.\.\./ }));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Both sides' } });

    // Collapse the panel.
    const collapseButton = screen.getByRole('button', { name: 'Collapse' });
    expect(collapseButton.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(collapseButton);

    const expandButton = screen.getByRole('button', { name: 'Expand' });
    expect(expandButton.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Which scope?')).toBeTruthy();
    expect(screen.getByText('2/2')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Client/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit/ })).toBeNull();

    // Shortcuts must not submit, skip, or select while folded.
    fireEvent.keyDown(expandButton, { key: '1' });
    fireEvent.keyDown(expandButton, { key: 'Enter' });
    fireEvent.keyDown(expandButton, { key: 'Escape' });
    expect(onDecision).not.toHaveBeenCalled();

    // Reopen and verify step, Other draft, and step 1 selection are all intact.
    fireEvent.click(expandButton);
    expect(screen.getByRole('button', { name: 'Collapse' })).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Both sides');

    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    expect(onDecision).toHaveBeenCalledWith('ask_1', {
      allow: true,
      updatedInput: {
        ...(request.input as Record<string, unknown>),
        answers: {
          'Which mode should we use?': 'Fast',
          'Which scope?': 'Both sides',
        },
      },
    });
  });
});
