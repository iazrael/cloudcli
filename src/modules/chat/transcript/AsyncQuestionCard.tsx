import { useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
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
  /** Mount expanded, for the static transcript export where the fold cannot be clicked. Used by MessageComponent. */
  defaultExpanded?: boolean;
};

/**
 * One question an engine asked mid-turn and kept working through
 * (`request_user_input_async`): its title, the suggested answers as one-tap
 * buttons, and a free-text answer behind "Other". Rendered by the transcript
 * under the reply that asked, and by the composer's pending bar for a question
 * the stream has scrolled away. Once the transcript records an answer the card
 * collapses to one line (the answer itself lives in the user bubble below);
 * tapping expands the full question and its options read-only.
 */
export const AsyncQuestionCard = ({ question, answer, answering = false, onAnswer, compact = false, onSkip, defaultExpanded = false }: AsyncQuestionCardProps) => {
  const { t } = useTranslation('chat');
  // Whether the free-text answer is being typed instead of picking a suggestion.
  const [otherActive, setOtherActive] = useState(false);
  const [otherText, setOtherText] = useState('');
  // Whether an answered card shows its full question and options; unanswered
  // cards are always interactive, so the fold only ever applies to them.
  const [expanded, setExpanded] = useState(defaultExpanded);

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
          {answered ? (
            <>
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                aria-expanded={expanded}
                title={t('asyncQuestion.answered', { defaultValue: 'Answered' })}
                className="-mx-1 flex w-full items-center gap-2 rounded px-1 py-1 text-left transition-colors hover:bg-muted/60"
              >
                {/* Collapsed, the row is the question (truncated); expanded, the
                    full question below is the only copy, so the row keeps just
                    the state label and the toggle. */}
                {expanded ? (
                  <span className="min-w-0 flex-1" />
                ) : (
                  <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{question.title}</span>
                )}
                <span className="flex-shrink-0 text-[10px] text-muted-foreground">
                  {t('asyncQuestion.answered', { defaultValue: 'Answered' })}
                </span>
                <ChevronDownIcon aria-hidden className={`h-3 w-3 flex-shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-180' : ''}`} />
              </button>
              {expanded && (
                <div className="mt-2">
                  <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                    {question.title}
                  </p>
                  {options.length > 0 && (
                    <div className="mt-2 space-y-1.5">
                      {options.map((option) => {
                        // The pick reads as filled; a free-text answer names no
                        // option and leaves the list unmarked.
                        const picked = option === answer;
                        return (
                          <div
                            key={option}
                            data-picked={picked || undefined}
                            className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                              picked
                                ? 'border-blue-200 bg-blue-50/60 text-foreground dark:border-blue-800/60 dark:bg-blue-900/20'
                                : 'border-border/60 bg-background/60 text-muted-foreground'
                            }`}
                          >
                            <span
                              aria-hidden
                              className={`flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center rounded-full border-[1.5px] ${
                                picked
                                  ? 'border-blue-600 bg-blue-600 dark:border-blue-400 dark:bg-blue-400'
                                  : 'border-gray-300 dark:border-gray-600'
                              }`}
                            >
                              {picked && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                            </span>
                            <span className="min-w-0 flex-1 break-words">{option}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <p className={`whitespace-pre-wrap break-words font-medium text-foreground ${compact ? 'line-clamp-3 text-xs' : 'text-sm'}`}>
                {question.title}
              </p>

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
            </>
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
