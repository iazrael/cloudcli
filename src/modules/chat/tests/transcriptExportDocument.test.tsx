import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import type { ChatMessage } from '@/shared/types';
import type * as UiPreferencesContext from '@/shared/context/UiPreferencesContext';
import { TranscriptExportDocument } from '@/modules/chat/export/TranscriptExportDocument';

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

const askRow = {
  type: 'assistant',
  id: 'assistant-1',
  content: QUESTION_TITLE,
  timestamp: '2026-12-12T02:15:01Z',
  asyncQuestions: [{ id: QUESTION_ID, title: QUESTION_TITLE, options: [ANSWER] }],
} as ChatMessage;

const answerRow = {
  type: 'user',
  id: 'user-1',
  content: ANSWER,
  timestamp: '2026-12-12T02:17:33Z',
  answeredQuestions: [{ id: QUESTION_ID, question: QUESTION_TITLE, answer: ANSWER }],
} as ChatMessage;

describe('TranscriptExportDocument answered questions', () => {
  it('renders an answered question as answered and expanded, not as an open card', () => {
    render(
      <TranscriptExportDocument
        messages={[askRow, answerRow]}
        createDiff={createDiff}
        provider="codex"
      />,
    );

    // The answers are derived from the rows themselves, so the card knows it
    // was answered even though no live handler is passed into the export.
    // Expanded by default (the fold needs JS a document does not have); the
    // expanded detail is the question's only copy.
    expect(screen.getAllByText(QUESTION_TITLE).length).toBe(1);
    expect(screen.getByText(/Answered|已回答/)).toBeTruthy();
    // The options render read-only, not as clickable open-card buttons.
    expect(screen.queryByRole('button', { name: ANSWER })).toBeNull();
    // The answer shows in the bubble and again in the read-only option list.
    expect(screen.getAllByText(ANSWER).length).toBeGreaterThanOrEqual(2);
  });
});
