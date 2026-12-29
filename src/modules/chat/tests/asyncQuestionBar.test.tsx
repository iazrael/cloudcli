import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { AsyncQuestionBar } from '@/modules/chat/composer/AsyncQuestionBar';
import type { OpenAsyncQuestion } from '@/modules/chat/utils/asyncQuestions';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      if (options?.defaultValue) return options.defaultValue;
      return key;
    },
  }),
}));

const QUESTION: OpenAsyncQuestion = {
  id: '["request_user_input_async","call-1",0]',
  title: 'Confirm on the page, then tell me.',
  options: ['Confirmed', 'Skipped for now'],
  sourceMessageId: 'assistant-1',
};

describe('AsyncQuestionBar', () => {
  it('renders the open question with one-tap answers and an Other input', () => {
    const onAnswer = vi.fn();
    render(<AsyncQuestionBar questions={[QUESTION]} onAnswer={onAnswer} />);

    expect(screen.getByText('Confirm on the page, then tell me.')).toBeTruthy();
    expect(screen.getByText('Waiting for your answer')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirmed' }));
    expect(onAnswer).toHaveBeenCalledWith(QUESTION, 'Confirmed');
  });

  it('the Other path sends the typed text', () => {
    const onAnswer = vi.fn();
    render(<AsyncQuestionBar questions={[QUESTION]} onAnswer={onAnswer} />);

    fireEvent.click(screen.getByRole('button', { name: 'Other…' }));
    const input = screen.getByPlaceholderText('Type your answer') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Done offline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(onAnswer).toHaveBeenCalledWith(QUESTION, 'Done offline');
  });

  it('skip hides the question here only, and an answering question cannot be tapped again', () => {
    const onAnswer = vi.fn();
    const { unmount } = render(
      <AsyncQuestionBar questions={[QUESTION]} onAnswer={onAnswer} answeringIds={new Set([QUESTION.id])} />,
    );

    const confirmed = screen.getByRole('button', { name: 'Confirmed' }) as HTMLButtonElement;
    expect(confirmed.disabled).toBe(true);
    fireEvent.click(confirmed);
    expect(onAnswer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTitle('Skip'));
    expect(screen.queryByText('Confirm on the page, then tell me.')).toBeNull();

    // Dismissing is local to the bar: a fresh mount of the bar (another tab,
    // a reload) shows the question again.
    unmount();
    render(<AsyncQuestionBar questions={[QUESTION]} onAnswer={onAnswer} />);
    expect(screen.getByText('Confirm on the page, then tell me.')).toBeTruthy();
  });

  it('folds to its title row and keeps an in-progress Other draft when reopened', () => {
    const onAnswer = vi.fn();
    const second: OpenAsyncQuestion = {
      id: '["request_user_input_async","call-1",1]',
      title: 'Second open question',
      options: ['Yes', 'No'],
      sourceMessageId: 'assistant-1',
    };
    render(<AsyncQuestionBar questions={[QUESTION, second]} onAnswer={onAnswer} />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Other…' })[0]);
    const input = screen.getByPlaceholderText('Type your answer') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Partial note' } });

    const collapseButton = screen.getByRole('button', { name: 'Collapse' });
    expect(collapseButton.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(collapseButton);

    const expandButton = screen.getByRole('button', { name: 'Expand' });
    expect(expandButton.getAttribute('aria-expanded')).toBe('false');
    expect(expandButton.textContent).toContain('Waiting for your answer (2)');
    expect(input.closest('.hidden')).toBeTruthy();

    fireEvent.click(expandButton);
    expect(input.closest('.hidden')).toBeNull();
    expect(input.value).toBe('Partial note');

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(onAnswer).toHaveBeenCalledWith(QUESTION, 'Partial note');
  });
});
