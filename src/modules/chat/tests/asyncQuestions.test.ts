import { describe, expect, it } from 'vitest';

import { collectAsyncQuestions } from '@/modules/chat/utils/asyncQuestions';
import type { ChatMessage } from '@/shared/types';

const QUESTION_ID = '["request_user_input_async","call-1",0]';
const SECOND_ID = '["request_user_input_async","call-1",1]';

const assistantRow = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  type: 'assistant',
  id: 'assistant-1',
  content: 'Please confirm on the page, then tell me.',
  timestamp: '2026-12-12T02:15:01Z',
  asyncQuestions: [
    { id: QUESTION_ID, title: 'Confirm on the page, then tell me.', options: ['Confirmed'] },
    { id: SECOND_ID, title: 'What deadline should I use?', options: [] },
  ],
  ...overrides,
});

const userAnswerRow = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  type: 'user',
  id: 'user-1',
  content: 'Confirmed',
  timestamp: '2026-12-12T02:17:33Z',
  answeredQuestions: [{ id: QUESTION_ID, question: 'Confirm on the page, then tell me.', answer: 'Confirmed' }],
  ...overrides,
});

describe('collectAsyncQuestions', () => {
  it('collects the questions a transcript asks, with the row that asked each', () => {
    const state = collectAsyncQuestions([assistantRow()]);
    expect(state.asked.map((question) => question.id)).toEqual([QUESTION_ID, SECOND_ID]);
    expect(state.asked[0].sourceMessageId).toBe('assistant-1');
    expect(state.asked[0].options).toEqual(['Confirmed']);
    expect(state.answers.size).toBe(0);
  });

  it('pairs answers with their questions off the user rows', () => {
    const state = collectAsyncQuestions([assistantRow(), userAnswerRow()]);
    expect(state.answers.get(QUESTION_ID)?.answer).toBe('Confirmed');
    expect(state.answers.get(QUESTION_ID)?.sourceMessageId).toBe('user-1');
    // The second question has no answer yet: it stays open.
    expect(state.answers.has(SECOND_ID)).toBe(false);
  });

  it('ignores malformed entries instead of throwing on a bad payload', () => {
    const state = collectAsyncQuestions([
      { type: 'assistant', id: 'a', content: '', timestamp: '', asyncQuestions: [null, { title: 'no id' }, { id: '', title: 'x' }] } as unknown as ChatMessage,
      { type: 'user', id: 'u', content: '', timestamp: '', answeredQuestions: [null, { id: '' }, 'text'] } as unknown as ChatMessage,
    ]);
    expect(state.asked).toEqual([]);
    expect(state.answers.size).toBe(0);
  });

  it('a repeated question keeps the last answer the transcript records', () => {
    const state = collectAsyncQuestions([
      assistantRow(),
      userAnswerRow(),
      userAnswerRow({
        id: 'user-2',
        answeredQuestions: [{ id: QUESTION_ID, question: 'Confirm on the page, then tell me.', answer: 'Confirmed twice' }],
      }),
    ]);
    expect(state.answers.get(QUESTION_ID)?.answer).toBe('Confirmed twice');
    expect(state.answers.get(QUESTION_ID)?.sourceMessageId).toBe('user-2');
  });
});
