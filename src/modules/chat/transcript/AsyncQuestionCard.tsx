import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AsyncQuestion } from '@/shared/types';

type AsyncQuestionCardProps = {
  question: AsyncQuestion;
  /** The answer this question got, when the transcript records one. */
  answer?: string;
  /** True while an answer for this question is on its way; the choices are disabled so a second click cannot double-answer. */
  answering?: boolean;
  onAnswer: (question: AsyncQuestion, answer: string) => void;
  /** Compact strip styling, for the pending bar above the composer. */
  compact?: boolean;
  /** Hides the question locally (bar only); the transcript card keeps it. */
  onSkip?: () => void;
};

/**
 * One question an engine asked mid-turn and kept working through
 * (`request_user_input_async`): its title, the suggested answers as one-tap
 * buttons, and a free-text answer behind "Other". Rendered by the transcript
 * under the reply that asked, and by the composer's pending bar for a question
 * the stream has scrolled away.
 */
export const AsyncQuestionCard = ({ question, answer, answering = false, onAnswer, compact = false, onSkip }: AsyncQuestionCardProps) => {
  const { t } = useTranslation('chat');
  // Whether the free-text answer is being typed instead of picking a suggestion.
  const [otherActive, setOtherActive] = useState(false);
  const [otherText, setOtherText] = useState('');

  const options = Array.isArray(question.options) ? question.options : [];
  const answered = Boolean(answer);
  const disabled = answered || answering;

  const submitOther = () => {
    const text = otherText.trim();
    if (text) {
      onAnswer(question, text);
    }
  };

  return (
    <div
      className={`rounded-lg border border-border/70 bg-muted/40 ${compact ? 'px-3 py-2' : 'px-3 py-2.5'}`}
      data-testid={`async-question-${question.id}`}
    >
      <div className="flex items-start gap-2">
        <span aria-hidden className={`mt-0.5 flex-shrink-0 font-semibold text-blue-600 dark:text-blue-400 ${compact ? 'text-xs' : 'text-sm'}`}>?</span>
        <div className="min-w-0 flex-1">
          <p className={`whitespace-pre-wrap break-words font-medium text-foreground ${compact ? 'line-clamp-3 text-xs' : 'text-sm'}`}>
            {question.title}
          </p>

          {answered ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
                {answer}
              </span>
              <span className="text-[10px] text-muted-foreground">
                {t('asyncQuestion.answered', { defaultValue: 'Answered' })}
              </span>
            </div>
          ) : (
            <div className="mt-2 space-y-1.5">
              {options.map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={disabled}
                  onClick={() => onAnswer(question, option)}
                  className="flex w-full items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:border-blue-300 hover:bg-blue-50/60 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:border-blue-700 dark:hover:bg-blue-900/20"
                >
                  <span className="flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center rounded-full border-[1.5px] border-gray-300 dark:border-gray-600" aria-hidden />
                  <span className="min-w-0 flex-1 break-words">{option}</span>
                </button>
              ))}

              {otherActive ? (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={otherText}
                    autoFocus
                    disabled={disabled}
                    onChange={(event) => setOtherText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        submitOther();
                      }
                    }}
                    placeholder={t('asyncQuestion.otherPlaceholder', { defaultValue: 'Type your answer' })}
                    className="min-w-0 flex-1 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-blue-400 disabled:opacity-50"
                  />
                  <button
                    type="button"
                    disabled={disabled || !otherText.trim()}
                    onClick={submitOther}
                    className="flex-shrink-0 rounded-md bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t('asyncQuestion.send', { defaultValue: 'Answer' })}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setOtherActive(true)}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('asyncQuestion.other', { defaultValue: 'Other…' })}
                </button>
              )}
            </div>
          )}
        </div>
        {onSkip && !answered && (
          <button
            type="button"
            onClick={onSkip}
            title={t('asyncQuestion.skip', { defaultValue: 'Skip' })}
            aria-label={t('asyncQuestion.skip', { defaultValue: 'Skip' })}
            className="flex-shrink-0 rounded p-1 text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:opacity-100"
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
};
