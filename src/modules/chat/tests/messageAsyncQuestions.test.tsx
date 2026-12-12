import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';

import type * as UiPreferencesContext from '@/shared/context/UiPreferencesContext';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { i18n } from '@/modules/i18n';

// Markdown reads theme preferences through this hook; the real reducer reads
// localStorage, pointless in jsdom. Stub the hook, keep the real module.
vi.mock('@/shared/context/UiPreferencesContext', async (importOriginal) => {
  const actual = await importOriginal<typeof UiPreferencesContext>();
  return {
    ...actual,
    useUiPreferences: () => ({ uiPreferences: { theme: 'light' }, setUiPreferences: () => undefined }),
  };
});

const createDiff = () => [];

const QUESTION_ID = '["request_user_input_async","call-1",0]';

describe('MessageComponent async questions', () => {
  it('the assistant row renders the question as an answerable card, without the options the engine drew into the text', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'assistant',
            id: 'assistant-1',
            content: '请在网页点「I agree」，完成后告诉我。',
            timestamp: '2026-12-12T02:15:01Z',
            asyncQuestions: [
              { id: QUESTION_ID, title: '请在网页点「I agree」，完成后告诉我。', options: ['我已在网页确认'] },
            ],
          }}
          prevMessage={null}
          provider="codex"
          createDiff={createDiff}
          onAnswerAsyncQuestion={vi.fn()}
        />
      </I18nextProvider>,
    );

    // The question text appears twice: the reply body and the card's title.
    expect(screen.getAllByText('请在网页点「I agree」，完成后告诉我。').length).toBeGreaterThanOrEqual(2);
    const option = screen.getByRole('button', { name: '我已在网页确认' }) as HTMLButtonElement;
    expect(option.disabled).toBe(false);
  });

  it('the user row quotes the questions it answers over the answer itself', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'user',
            id: 'user-1',
            content: '我已在网页确认',
            timestamp: '2026-12-12T02:17:33Z',
            answeredQuestions: [
              { id: QUESTION_ID, question: '请在网页点「I agree」，完成后告诉我。', answer: '我已在网页确认' },
            ],
          }}
          prevMessage={null}
          provider="codex"
          createDiff={createDiff}
        />
      </I18nextProvider>,
    );

    // The envelope never reaches the page; the bubble quotes the question over the answer.
    expect(screen.getByText('请在网页点「I agree」，完成后告诉我。')).toBeTruthy();
    expect(screen.getByText('我已在网页确认')).toBeTruthy();
  });

  it('an in-flight answer disables the choices so a second click cannot double-answer', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'assistant',
            id: 'assistant-1',
            content: '请在网页点「I agree」，完成后告诉我。',
            timestamp: '2026-12-12T02:15:01Z',
            asyncQuestions: [
              { id: QUESTION_ID, title: '请在网页点「I agree」，完成后告诉我。', options: ['我已在网页确认'] },
            ],
          }}
          prevMessage={null}
          provider="codex"
          createDiff={createDiff}
          answeringAsyncQuestionIds={new Set([QUESTION_ID])}
          onAnswerAsyncQuestion={vi.fn()}
        />
      </I18nextProvider>,
    );

    const option = screen.getByRole('button', { name: '我已在网页确认' }) as HTMLButtonElement;
    expect(option.disabled).toBe(true);
  });
});
