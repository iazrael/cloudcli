import type { AnsweredQuestion, AsyncQuestion, ChatMessage } from '@/shared/types';

/** One question the engine asked mid-turn and nobody has answered yet, with the row that asked it. */
export type OpenAsyncQuestion = AsyncQuestion & {
  /** The id of the assistant row that asked, so a reply can be traced back to its card. */
  sourceMessageId: string;
};

/** The answer one question got, for the cards that show what was picked. */
export type AnsweredAsyncQuestion = AnsweredQuestion & {
  /** The id of the user row that answered it, in case a caller needs the row. */
  sourceMessageId: string;
};

export type AsyncQuestionState = {
  /** Every question asked so far, oldest first, with the row that asked it. */
  asked: OpenAsyncQuestion[];
  /** The answers the transcript records, keyed by question id. */
  answers: Map<string, AnsweredAsyncQuestion>;
};

/**
 * Collects the mid-turn questions a transcript carries and what was answered.
 *
 * Everything is derived from the rows themselves: an assistant row's
 * `asyncQuestions` asks, a user row's `answeredQuestions` answers. No state of
 * its own, so a reload, a fork or a replay cannot desynchronize the cards from
 * what the conversation actually said.
 */
export function collectAsyncQuestions(messages: ChatMessage[]): AsyncQuestionState {
  const asked: OpenAsyncQuestion[] = [];
  const answers = new Map<string, AnsweredAsyncQuestion>();
  for (const message of messages) {
    if (message.type === 'assistant' && Array.isArray(message.asyncQuestions)) {
      for (const question of message.asyncQuestions) {
        // Rows come from transcripts, so the entries are not assumed: one
        // without an identity or a title cannot be answered or shown.
        if (question && typeof question.id === 'string' && question.id
          && typeof question.title === 'string' && question.title) {
          asked.push({ ...question, options: Array.isArray(question.options) ? question.options : [], sourceMessageId: String(message.id || '') });
        }
      }
    } else if (message.type === 'user' && Array.isArray(message.answeredQuestions)) {
      for (const answer of message.answeredQuestions) {
        if (answer && typeof answer.id === 'string' && answer.id) {
          answers.set(answer.id, { ...answer, sourceMessageId: String(message.id || '') });
        }
      }
    }
  }
  return { asked, answers };
}

/**
 * True when an assistant row's content is exactly the questions it asked, so
 * the transcript can skip the body and let the card carry the question. The
 * server strips the option bullets only when the row's text is exactly what
 * the tool assembled; comparing against that same stripped form keeps prose
 * written around a question (which the server leaves alone) rendering as a
 * body beside the card.
 */
export function isQuestionOnlyRow(message: ChatMessage): boolean {
  if (message.type !== 'assistant' || !Array.isArray(message.asyncQuestions) || message.asyncQuestions.length === 0) {
    return false;
  }
  const assembled = message.asyncQuestions.map((question) => question.title.trim()).join('\n\n');
  return assembled !== '' && String(message.content || '').trim() === assembled;
}
