import { useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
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
  // Tracks whether the bar is folded to its title row so the user can read the chat behind it, especially on mobile.
  const [collapsed, setCollapsed] = useState(false);

  const visible = questions.filter((question) => !dismissedIds.has(question.id));
  if (visible.length === 0) {
    return null;
  }

  return (
    <div className="chat-content-width mx-auto mb-3 w-full rounded-xl border border-blue-200/70 bg-blue-50/40 px-3 py-2 dark:border-blue-800/40 dark:bg-blue-900/10">
      {collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-expanded={false}
          aria-label={t('agentPrompts.expand', { defaultValue: 'Expand' })}
          title={t('agentPrompts.expand', { defaultValue: 'Expand' })}
          className="flex w-full items-center gap-1.5 text-left text-[11px] font-medium uppercase tracking-wide text-blue-600/80 dark:text-blue-300/80"
        >
          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-500" aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            {t('asyncQuestion.barTitle', { defaultValue: 'Waiting for your answer' })}
            {visible.length > 1 ? ` (${visible.length})` : ''}
          </span>
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-blue-600/80">
            <ChevronDownIcon className="h-4 w-4 rotate-180 transition-transform" aria-hidden />
          </span>
        </button>
      ) : (
        <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wide text-blue-600/80 dark:text-blue-300/80">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-500" aria-hidden />
            <span className="truncate">{t('asyncQuestion.barTitle', { defaultValue: 'Waiting for your answer' })}</span>
            {visible.length > 1 && <span className="shrink-0 tabular-nums">({visible.length})</span>}
          </div>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            aria-expanded={true}
            aria-label={t('agentPrompts.collapse', { defaultValue: 'Collapse' })}
            title={t('agentPrompts.collapse', { defaultValue: 'Collapse' })}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-blue-600/80 transition-colors hover:bg-blue-100/70 dark:text-blue-300/80 dark:hover:bg-blue-900/40"
          >
            <ChevronDownIcon className="h-4 w-4 transition-transform" aria-hidden />
          </button>
        </div>
      )}
      <div className={collapsed ? 'hidden' : 'space-y-2'}>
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
