import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AsyncQuestionCard } from '@/modules/chat/transcript/AsyncQuestionCard';
import type { OpenAsyncQuestion } from '@/modules/chat/utils/asyncQuestions';
import type { AsyncQuestion } from '@/shared/types';

type AsyncQuestionBarProps = {
  /** Mid-turn questions nobody has answered yet, oldest first. */
  questions: OpenAsyncQuestion[];
  /** Question ids whose answer is still on its way; their choices are disabled. */
  answeringIds?: ReadonlySet<string>;
  /** Sends one answer into the conversation; absent where no sender is wired (viewer-only surfaces). */
  onAnswer?: (question: AsyncQuestion, answer: string) => void;
};

/**
 * The pending-question bar above the composer: a turn that keeps working keeps
 * producing rows, so the transcript cards its questions were asked on scroll
 * away. One card per still-open question lives here, where the stream cannot
 * push it out of view. A question dismissed here stays on its transcript card.
 */
export const AsyncQuestionBar = ({ questions, answeringIds, onAnswer }: AsyncQuestionBarProps) => {
  const { t } = useTranslation('chat');
  // Questions the user dismissed here, locally: the bar is a convenience, not
  // a record, so skipping one must not hide it in the transcript.
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const visible = questions.filter((question) => !dismissedIds.has(question.id));
  if (visible.length === 0) {
    return null;
  }

  return (
    <div className="chat-content-width mx-auto mb-3 w-full rounded-xl border border-blue-200/70 bg-blue-50/40 px-3 py-2 dark:border-blue-800/40 dark:bg-blue-900/10">
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-blue-600/80 dark:text-blue-300/80">
        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-500" aria-hidden />
        <span>{t('asyncQuestion.barTitle', { defaultValue: 'Waiting for your answer' })}</span>
      </div>
      <div className="space-y-2">
        {visible.map((question) => (
          <AsyncQuestionCard
            key={question.id}
            question={question}
            answering={answeringIds?.has(question.id) ?? false}
            compact
            onAnswer={onAnswer ?? (() => {})}
            onSkip={() => setDismissedIds((current) => new Set(current).add(question.id))}
          />
        ))}
      </div>
    </div>
  );
};
