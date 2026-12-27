import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, Clock } from 'lucide-react';

import { cn, readLocalDateTimeInputValue, toLocalDateTimeInputValue } from '@/shared/utils';
import { SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS } from '@/shared/constants';
import { useComposerMenuAnchor } from '@/shared/hooks/useComposerMenuAnchor';
import {
  ComposerMenuHeading,
  ComposerMenuSeparator,
  ComposerMenuSurface,
} from '@/shared/ui/ComposerMenuPrimitives';
import {
  buildCronExpression,
  readLocalTimezone,
  type ScheduleChoiceId,
} from '@/modules/scheduled-jobs';

type ScheduleMessageContentProps = {
  onSchedule: (scheduledFor: Date) => void;
  /** Creates a task bound to the current session instead of a one-off message. */
  onScheduleTask: (schedule: {
    cronExpression?: string;
    runAt?: string;
    timezone: string;
    /** Days before the bound session is rotated; omitted never rotates. */
    rotateAfterDays?: number;
  }) => void;
  /** Whether the engine also schedules inside its own session (drives the hint). */
  supportsNativeScheduling: boolean;
  /** Whether the scheduled-tasks feature is on; when off the content is one-off only. */
  recurringEnabled: boolean;
  /** Called after a schedule is committed; the host closes its surface. */
  onDone: () => void;
  /** Optional back handler when embedded inside ComposerSendMenu's two-step view; merged into the top bar. */
  onBack?: () => void;
};

/** Offsets people actually mean when they say "later". */
const QUICK_OFFSETS_MINUTES = [30, 2 * 60, 5 * 60, 24 * 60];

/** The task half's options: the cron presets, plus a single one-off instant. */
const TASK_CHOICES: ScheduleChoiceId[] = ['once', 'daily', 'weekdays', 'weekly', 'hourly', 'custom'];

// 16px (`text-base`) on phones matches the iOS select rule in index.css and
// prevents Safari focus zoom; desktop stays compact at 12px (`sm:text-xs`).
const SELECT_FIELD_CLASS =
  'block h-10 w-full min-w-0 rounded-lg border border-border/60 bg-background px-2.5 text-base text-foreground sm:h-8 sm:rounded-md sm:px-2 sm:text-xs';
// iOS Safari top-aligns `::-webkit-date-and-time-value` inside a fixed-height
// `appearance-none` date/time input. Put the height, border, and flex centering
// on a wrapper so the height-auto input centers vertically and stays inside its
// track without overflowing.
const DATE_TIME_WRAPPER_CLASS =
  'flex h-10 w-full min-w-0 items-center rounded-lg border border-border/60 bg-background px-2.5 transition-colors focus-within:border-primary sm:h-8 sm:rounded-md sm:px-2';
const DATE_TIME_INPUT_CLASS =
  'w-full min-w-0 max-w-full appearance-none border-0 bg-transparent p-0 text-base leading-none tabular-nums text-foreground outline-none [&::-webkit-date-and-time-value]:m-0 sm:text-xs';
const TEXT_FIELD_CLASS =
  'block h-10 w-full min-w-0 rounded-lg border border-border/60 bg-background px-2.5 font-mono text-base text-foreground sm:h-8 sm:rounded-md sm:px-2 sm:text-xs';

function formatQuickOffsetTime(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * The schedule form itself — quick offsets, a custom instant, and the recurring
 * task half — shared by the desktop ScheduleMessagePopover and ComposerSendMenu's
 * schedule view. State lives here, so a closed surface forgets its draft form
 * and the next open seeds a fresh "+1 hour".
 */
export function ScheduleMessageContent({
  onSchedule,
  onScheduleTask,
  supportsNativeScheduling,
  recurringEnabled,
  onDone,
  onBack,
}: ScheduleMessageContentProps) {
  const { t } = useTranslation('chat');
  const { t: tScheduled } = useTranslation('scheduled');
  // Seeded an hour out, because a picker that opens on "now" is never what
  // scheduling means.
  const [customValue, setCustomValue] = useState(() => toLocalDateTimeInputValue(new Date(Date.now() + 3_600_000)));
  // Which half of the content is showing: a one-off send or a scheduled task.
  const [mode, setMode] = useState<'once' | 'recurring'>('once');
  const [choice, setChoice] = useState<ScheduleChoiceId>('daily');
  const [time, setTime] = useState('09:00');
  const [customCron, setCustomCron] = useState('');
  // The task half's one-off instant, in the browser's zone.
  const [onceValue, setOnceValue] = useState(() => toLocalDateTimeInputValue(new Date(Date.now() + 3_600_000)));
  // How old this session may get before a recurring task moves to a fresh one;
  // 0 (the default) keeps reusing it forever.
  const [rotateAfterDays, setRotateAfterDays] = useState(0);

  const commit = (scheduledFor: Date) => {
    onSchedule(scheduledFor);
    onDone();
  };

  const commitTask = () => {
    if (choice === 'once') {
      const runAt = readLocalDateTimeInputValue(onceValue);
      if (!runAt) {
        return;
      }
      onScheduleTask({ runAt: runAt.toISOString(), timezone: readLocalTimezone() });
      onDone();
      return;
    }
    const cronExpression = buildCronExpression(choice, { time, customExpression: customCron });
    if (cronExpression.split(/\s+/).length !== 5) {
      return;
    }
    // A one-off fires once, so only a recurring task carries a rotation period.
    onScheduleTask({
      cronExpression,
      timezone: readLocalTimezone(),
      ...(rotateAfterDays ? { rotateAfterDays } : {}),
    });
    onDone();
  };

  // A hand-written expression must look like cron before the button enables;
  // the presets always build a valid five-field one, and `once` needs a date.
  const taskValid = choice === 'once'
    ? Boolean(readLocalDateTimeInputValue(onceValue))
    : choice !== 'custom' || customCron.trim().split(/\s+/).length === 5;

  // With the feature off, the content keeps its original one-off behavior.
  const showRecurring = recurringEnabled && mode === 'recurring';
  const needsTimeInput = choice !== 'custom' && choice !== 'hourly' && choice !== 'once';

  return (
    <>
      {recurringEnabled ? (
        <div className="flex items-center gap-2 px-3 pb-3 pt-1 sm:px-2.5 sm:pb-2 sm:pt-1">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={t('schedule.heading')}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-7 sm:w-7"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}
          <div className="flex flex-1 rounded-lg bg-muted/70 p-0.5">
            {(['once', 'recurring'] as const).map((candidate) => (
              <button
                key={candidate}
                type="button"
                onClick={() => setMode(candidate)}
                className={cn(
                  'flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-all sm:py-1',
                  mode === candidate
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {candidate === 'once' ? tScheduled('composer.once') : tScheduled('composer.recurring')}
              </button>
            ))}
          </div>
        </div>
      ) : onBack ? (
        <div className="flex items-center gap-1.5 px-3 pb-2 pt-1 sm:px-2.5 sm:pb-1.5">
          <button
            type="button"
            onClick={onBack}
            aria-label={t('schedule.heading')}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-7 sm:w-7"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="text-xs font-medium text-muted-foreground sm:text-[11px]">{t('schedule.heading')}</span>
        </div>
      ) : (
        <ComposerMenuHeading>{t('schedule.heading')}</ComposerMenuHeading>
      )}

      {!showRecurring ? (
        <>
          <div className="grid grid-cols-2 gap-2 px-3 pb-3 sm:gap-1.5 sm:px-2.5 sm:pb-2.5">
            {QUICK_OFFSETS_MINUTES.map((minutes) => (
              <button
                key={minutes}
                type="button"
                onClick={() => commit(new Date(Date.now() + minutes * 60_000))}
                className="flex flex-col items-start rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 sm:py-2"
              >
                <span className="text-sm font-medium leading-tight text-foreground sm:text-xs">
                  {t(`schedule.in.${minutes}`)}
                </span>
                <span className="mt-0.5 text-xs tabular-nums text-muted-foreground sm:text-[11px]">
                  {formatQuickOffsetTime(minutes)}
                </span>
              </button>
            ))}
          </div>

          <ComposerMenuSeparator />
          <div className="px-3 pb-3 pt-2 sm:px-2.5 sm:pb-2 sm:pt-1.5">
            <label className="block text-xs font-medium text-muted-foreground sm:text-[11px]" htmlFor="schedule-at">
              {t('schedule.customLabel')}
            </label>
            <div className={cn('mt-1.5 sm:mt-1', DATE_TIME_WRAPPER_CLASS)}>
              <input
                id="schedule-at"
                type="datetime-local"
                value={customValue}
                onChange={(event) => setCustomValue(event.target.value)}
                className={cn(DATE_TIME_INPUT_CLASS, 'text-left [&::-webkit-date-and-time-value]:text-left')}
              />
            </div>
            <button
              type="button"
              onClick={() => {
                const parsed = readLocalDateTimeInputValue(customValue);
                if (parsed) commit(parsed);
              }}
              className="mt-2.5 h-10 w-full rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 sm:mt-2 sm:h-8 sm:rounded-md sm:text-xs"
            >
              {t('schedule.confirm')}
            </button>
          </div>
        </>
      ) : (
        <div className="space-y-3 px-3 pb-3 sm:space-y-2 sm:px-2.5 sm:pb-2">
          <div
            className={cn(
              needsTimeInput
                ? 'grid grid-cols-[minmax(0,1fr)_minmax(0,7.5rem)] gap-2 sm:grid-cols-[minmax(0,1fr)_6.25rem]'
                : 'block',
            )}
          >
            <select
              value={choice}
              onChange={(event) => setChoice(event.target.value as ScheduleChoiceId)}
              className={SELECT_FIELD_CLASS}
            >
              {TASK_CHOICES.map((option) => (
                <option key={option} value={option}>{tScheduled(`form.preset.${option}`)}</option>
              ))}
            </select>

            {needsTimeInput && (
              <div className={DATE_TIME_WRAPPER_CLASS}>
                <input
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                  className={cn(DATE_TIME_INPUT_CLASS, 'text-center [&::-webkit-date-and-time-value]:text-center')}
                />
              </div>
            )}
          </div>

          {choice === 'once' && (
            <div className={DATE_TIME_WRAPPER_CLASS}>
              <input
                type="datetime-local"
                value={onceValue}
                onChange={(event) => setOnceValue(event.target.value)}
                className={cn(DATE_TIME_INPUT_CLASS, 'text-left [&::-webkit-date-and-time-value]:text-left')}
              />
            </div>
          )}

          {choice === 'custom' && (
            <input
              type="text"
              value={customCron}
              onChange={(event) => setCustomCron(event.target.value)}
              placeholder={tScheduled('form.cronPlaceholder')}
              className={TEXT_FIELD_CLASS}
            />
          )}

          {choice !== 'once' && (
            <label className="block">
              <span className="block text-xs font-medium text-muted-foreground sm:text-[11px]">
                {tScheduled('form.rotateSession')}
              </span>
              <select
                value={rotateAfterDays}
                onChange={(event) => setRotateAfterDays(Number(event.target.value))}
                className={cn('mt-1.5 sm:mt-1', SELECT_FIELD_CLASS)}
              >
                {SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    {days === 0 ? tScheduled('form.rotateNever') : tScheduled('form.rotateEvery', { count: days })}
                  </option>
                ))}
              </select>
            </label>
          )}

          <p className="text-xs leading-relaxed text-muted-foreground/80 sm:text-[11px] sm:leading-snug">
            {choice === 'once'
              ? tScheduled('form.onceHint')
              : rotateAfterDays
                ? tScheduled('form.sessionRotateHint', { count: rotateAfterDays })
                : tScheduled('composer.recurringHint')}
          </p>

          {supportsNativeScheduling && (
            <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs leading-snug text-amber-700 dark:text-amber-400 sm:rounded-md sm:px-2 sm:py-1.5 sm:text-[11px]">
              {tScheduled('composer.nativeSchedulingHint')}
            </p>
          )}

          <button
            type="button"
            onClick={commitTask}
            disabled={!taskValid}
            className="h-10 w-full rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 sm:h-8 sm:rounded-md sm:text-xs"
          >
            {tScheduled('composer.recurringCreate')}
          </button>
        </div>
      )}
    </>
  );
}

type ScheduleMessagePopoverProps = {
  disabled: boolean;
  onSchedule: (scheduledFor: Date) => void;
  /** Creates a task bound to the current session instead of a one-off message. */
  onScheduleTask: (schedule: {
    cronExpression?: string;
    runAt?: string;
    timezone: string;
    /** Days before the bound session is rotated; omitted never rotates. */
    rotateAfterDays?: number;
  }) => void;
  /** Whether the engine also schedules inside its own session (drives the hint). */
  supportsNativeScheduling: boolean;
  /** Whether the scheduled-tasks feature is on; when off the popover is one-off only. */
  recurringEnabled: boolean;
};

/**
 * Rendered by chat's ChatComposer beside the send button (desktop) so the
 * message in the box can be sent later — once, or as a scheduled task bound to
 * this session. The mobile composer reaches the same form through the
 * send-options menu beside the submit button instead of this trigger.
 */
export function ScheduleMessagePopover({
  disabled,
  onSchedule,
  onScheduleTask,
  supportsNativeScheduling,
  recurringEnabled,
}: ScheduleMessagePopoverProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  // Portalled and anchored like the model and permission menus: the composer
  // sits inside the scrolling transcript's stacking context, so a popover
  // positioned inside it is clipped by the message pane.
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  const ariaLabel = t('schedule.trigger');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        title={ariaLabel}
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-muted-foreground transition-colors',
          disabled ? 'cursor-not-allowed opacity-40' : 'hover:bg-muted hover:text-foreground',
          isOpen && 'text-foreground',
        )}
      >
        <Clock className="h-4 w-4" />
      </button>

      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={ariaLabel}>
          <ScheduleMessageContent
            onSchedule={onSchedule}
            onScheduleTask={onScheduleTask}
            supportsNativeScheduling={supportsNativeScheduling}
            recurringEnabled={recurringEnabled}
            onDone={close}
          />
        </ComposerMenuSurface>,
        document.body,
      )}
    </>
  );
}
