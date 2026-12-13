import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';

import { cn, readLocalDateTimeInputValue, toLocalDateTimeInputValue } from '@/shared/utils';
import { SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS } from '@/shared/constants';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import {
  ComposerMenuHeading,
  ComposerMenuItem,
  ComposerMenuSeparator,
  ComposerMenuSurface,
} from '@/modules/chat/composer/ComposerMenuPrimitives';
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
};

/** Offsets people actually mean when they say "later". */
const QUICK_OFFSETS_MINUTES = [30, 2 * 60, 5 * 60, 24 * 60];

/** The task half's options: the cron presets, plus a single one-off instant. */
const TASK_CHOICES: ScheduleChoiceId[] = ['once', 'daily', 'weekdays', 'weekly', 'hourly', 'custom'];

/**
 * The schedule form itself — quick offsets, a custom instant, and the recurring
 * task half — shared by the desktop ScheduleMessagePopover and the mobile
 * ComposerSendMenu's schedule view. State lives here, so a closed surface
 * forgets its draft form and the next open seeds a fresh "+1 hour".
 */
export function ScheduleMessageContent({
  onSchedule,
  onScheduleTask,
  supportsNativeScheduling,
  recurringEnabled,
  onDone,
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

  return (
    <>
      {recurringEnabled && (
        <div className="flex gap-1 px-2.5 pb-1.5 pt-0.5">
          {(['once', 'recurring'] as const).map((candidate) => (
            <button
              key={candidate}
              type="button"
              onClick={() => setMode(candidate)}
              className={cn(
                'flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                mode === candidate
                  ? 'bg-muted text-foreground'
                  : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              {candidate === 'once' ? tScheduled('composer.once') : tScheduled('composer.recurring')}
            </button>
          ))}
        </div>
      )}

      {!showRecurring ? (
        <>
          <ComposerMenuHeading>{t('schedule.heading')}</ComposerMenuHeading>
          {QUICK_OFFSETS_MINUTES.map((minutes) => (
            <ComposerMenuItem
              key={minutes}
              label={t(`schedule.in.${minutes}`)}
              description={new Date(Date.now() + minutes * 60_000).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}
              isSelected={false}
              onSelect={() => commit(new Date(Date.now() + minutes * 60_000))}
            />
          ))}

          <ComposerMenuSeparator />
          <div className="px-2.5 pb-1.5">
            <label className="block text-[11px] font-medium text-muted-foreground" htmlFor="schedule-at">
              {t('schedule.customLabel')}
            </label>
            <input
              id="schedule-at"
              type="datetime-local"
              value={customValue}
              onChange={(event) => setCustomValue(event.target.value)}
              className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1 text-xs text-foreground"
            />
            <button
              type="button"
              onClick={() => {
                const parsed = readLocalDateTimeInputValue(customValue);
                if (parsed) commit(parsed);
              }}
              className="mt-2 w-full rounded-md bg-primary px-2 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              {t('schedule.confirm')}
            </button>
          </div>
        </>
      ) : (
        <>
          <ComposerMenuHeading>{tScheduled('composer.recurringHeading')}</ComposerMenuHeading>
          <div className="space-y-2 px-2.5 pb-2">
            <select
              value={choice}
              onChange={(event) => setChoice(event.target.value as ScheduleChoiceId)}
              className="w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs text-foreground"
            >
              {TASK_CHOICES.map((option) => (
                <option key={option} value={option}>{tScheduled(`form.preset.${option}`)}</option>
              ))}
            </select>

            {choice !== 'custom' && choice !== 'hourly' && choice !== 'once' && (
              <input
                type="time"
                value={time}
                onChange={(event) => setTime(event.target.value)}
                className="w-full rounded-md border border-border/60 bg-background px-2 py-1 text-xs text-foreground"
              />
            )}

            {choice === 'once' && (
              <input
                type="datetime-local"
                value={onceValue}
                onChange={(event) => setOnceValue(event.target.value)}
                className="w-full rounded-md border border-border/60 bg-background px-2 py-1 text-xs text-foreground"
              />
            )}

            {choice === 'custom' && (
              <input
                type="text"
                value={customCron}
                onChange={(event) => setCustomCron(event.target.value)}
                placeholder={tScheduled('form.cronPlaceholder')}
                className="w-full rounded-md border border-border/60 bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            )}

            {choice !== 'once' && (
              <label className="block">
                <span className="text-[11px] font-medium text-muted-foreground">{tScheduled('form.rotateSession')}</span>
                <select
                  value={rotateAfterDays}
                  onChange={(event) => setRotateAfterDays(Number(event.target.value))}
                  className="mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs text-foreground"
                >
                  {SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS.map((days) => (
                    <option key={days} value={days}>
                      {days === 0 ? tScheduled('form.rotateNever') : tScheduled('form.rotateEvery', { count: days })}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <p className="text-[11px] leading-snug text-muted-foreground/70">
              {choice === 'once'
                ? tScheduled('form.onceHint')
                : rotateAfterDays
                  ? tScheduled('form.sessionRotateHint', { count: rotateAfterDays })
                  : tScheduled('composer.recurringHint')}
            </p>

            {supportsNativeScheduling && (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-snug text-amber-700 dark:text-amber-400">
                {tScheduled('composer.nativeSchedulingHint')}
              </p>
            )}

            <button
              type="button"
              onClick={commitTask}
              disabled={!taskValid}
              className="w-full rounded-md bg-primary px-2 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {tScheduled('composer.recurringCreate')}
            </button>
          </div>
        </>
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
