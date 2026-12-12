import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';

import type * as UiPreferencesContext from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { AsyncQuestionCard } from '@/modules/chat/transcript/AsyncQuestionCard';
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
const QUESTION_TITLE = '请在网页点「I agree」，完成后告诉我。';
const ANSWER = '我已在网页确认';

describe('MessageComponent async questions', () => {
  it('a question-only row renders the card alone; the body does not repeat the question', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'assistant',
            id: 'assistant-1',
            content: QUESTION_TITLE,
            timestamp: '2026-12-12T02:15:01Z',
            asyncQuestions: [
              { id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] },
            ],
          }}
          prevMessage={null}
          provider="codex"
          createDiff={createDiff}
          onAnswerAsyncQuestion={vi.fn()}
        />
      </I18nextProvider>,
    );

    // The card carries the question; the body, being exactly the question, is suppressed.
    expect(screen.getAllByText(QUESTION_TITLE).length).toBe(1);
    const option = screen.getByRole('button', { name: ANSWER }) as HTMLButtonElement;
    expect(option.disabled).toBe(false);
  });

  it('prose written around the question keeps the body beside the card', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'assistant',
            id: 'assistant-1',
            content: `先核对现状。\n\n${QUESTION_TITLE}`,
            timestamp: '2026-12-12T02:15:01Z',
            asyncQuestions: [
              { id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] },
            ],
          }}
          prevMessage={null}
          provider="codex"
          createDiff={createDiff}
          onAnswerAsyncQuestion={vi.fn()}
        />
      </I18nextProvider>,
    );

    // The row says more than the question, so the body stays and the card adds the buttons.
    expect(screen.getAllByText(QUESTION_TITLE).length).toBe(2);
    expect(screen.getByRole('button', { name: ANSWER })).toBeTruthy();
  });

  it('the user row shows only the answer when the card is the row directly above', () => {
    const askRow = {
      type: 'assistant',
      id: 'assistant-1',
      content: QUESTION_TITLE,
      timestamp: '2026-12-12T02:15:01Z',
      asyncQuestions: [
        { id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] },
      ],
    } as ChatMessage;
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'user',
            id: 'user-1',
            content: ANSWER,
            timestamp: '2026-12-12T02:17:33Z',
            answeredQuestions: [
              { id: QUESTION_ID, question: QUESTION_TITLE, answer: ANSWER },
            ],
          }}
          prevMessage={askRow}
          provider="codex"
          createDiff={createDiff}
        />
      </I18nextProvider>,
    );

    // Adjacency pairs the answer with the folded card; the envelope never reaches the page.
    expect(screen.getByText(ANSWER)).toBeTruthy();
    expect(screen.queryByText(QUESTION_TITLE)).toBeNull();
  });

  it('the user row quotes the question when other rows separate it from the card', () => {
    const proseRow = {
      type: 'assistant',
      id: 'assistant-2',
      content: 'Meanwhile, the turn carried on working.',
      timestamp: '2026-12-12T02:16:10Z',
    } as ChatMessage;
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'user',
            id: 'user-1',
            content: ANSWER,
            timestamp: '2026-12-12T02:17:33Z',
            answeredQuestions: [
              { id: QUESTION_ID, question: QUESTION_TITLE, answer: ANSWER },
            ],
          }}
          prevMessage={proseRow}
          provider="codex"
          createDiff={createDiff}
        />
      </I18nextProvider>,
    );

    // A short answer floating mid-stream cannot name its question; the quote does.
    expect(screen.getByText(ANSWER)).toBeTruthy();
    expect(screen.getByText(QUESTION_TITLE)).toBeTruthy();
  });

  it('an in-flight answer disables the choices so a second click cannot double-answer', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'assistant',
            id: 'assistant-1',
            content: QUESTION_TITLE,
            timestamp: '2026-12-12T02:15:01Z',
            asyncQuestions: [
              { id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] },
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

    const option = screen.getByRole('button', { name: ANSWER }) as HTMLButtonElement;
    expect(option.disabled).toBe(true);
  });

  it('an answered question collapses to one line and expands read-only on tap', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <MessageComponent
          message={{
            type: 'assistant',
            id: 'assistant-1',
            content: QUESTION_TITLE,
            timestamp: '2026-12-12T02:15:01Z',
            asyncQuestions: [
              { id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] },
            ],
          }}
          prevMessage={null}
          provider="codex"
          createDiff={createDiff}
          asyncQuestionAnswers={new Map([[QUESTION_ID, ANSWER]])}
          onAnswerAsyncQuestion={vi.fn()}
        />
      </I18nextProvider>,
    );

    const card = within(screen.getByTestId(`async-question-${QUESTION_ID}`));

    // Collapsed: the title on one line with the answered label; no pick chip and no tappable options.
    expect(screen.getAllByText(QUESTION_TITLE).length).toBe(1);
    expect(screen.queryByText(ANSWER)).toBeNull();
    expect(card.queryByRole('button', { name: ANSWER })).toBeNull();

    // Expanded: the row drops its truncated copy, so the full question below is
    // the only one; the picked option reads as picked and stays read-only.
    fireEvent.click(card.getByRole('button', { expanded: false }));
    expect(screen.getAllByText(QUESTION_TITLE).length).toBe(1);
    expect(card.getByText(ANSWER)).toBeTruthy();
    expect(card.getByText(ANSWER).closest('[data-picked]')).toBeTruthy();
    expect(card.queryByRole('button', { name: ANSWER })).toBeNull();
  });
});

describe('AsyncQuestionCard answered states', () => {
  it('defaultExpanded mounts expanded, for the static export where the fold cannot be clicked', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <AsyncQuestionCard
          question={{ id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] }}
          answer={ANSWER}
          onAnswer={vi.fn()}
          defaultExpanded
        />
      </I18nextProvider>,
    );

    expect(screen.getAllByText(QUESTION_TITLE).length).toBe(1);
    expect(screen.getByText(ANSWER)).toBeTruthy();
  });
});
