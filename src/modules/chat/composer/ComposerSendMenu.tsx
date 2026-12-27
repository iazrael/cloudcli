import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronUpIcon, Clock, HourglassIcon, MessageSquarePlusIcon, MessagesSquareIcon, SendIcon, SquareIcon } from 'lucide-react';

import { useComposerMenuAnchor } from '@/shared/hooks/useComposerMenuAnchor';
import { Button } from '@/shared/ui/Button';
import { cn } from '@/shared/utils';
import {
  ComposerMenuItem,
  ComposerMenuSeparator,
  ComposerMenuSurface,
} from '@/shared/ui/ComposerMenuPrimitives';
import { ScheduleMessageContent } from '@/modules/chat/composer/ScheduleMessagePopover';

const isApplePlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

// Same symbol the OS shows on its own menus; no textual word to translate, so
// this stays out of i18n (unlike the row's label and description).
const SIDE_QUESTION_SHORTCUT = isApplePlatform ? '⌥↵' : 'Alt+↵';

export type ComposerSendMenuState = 'responding' | 'background' | 'idle';
export type ComposerSendMenuChoice = 'queue' | 'steer' | 'sideQuestion' | 'stop' | 'send';

type ComposerSendMenuProps = {
  /** Whether a turn is still being written, or only background work runs; `idle` means neither. */
  state: ComposerSendMenuState;
  /** Queue and Send anyway need text or an attachment; Stop never does. */
  hasInput: boolean;
  /** Side question cannot carry attachments, so it needs non-whitespace text on its own; defaults to `hasInput` so existing callers and tests, which never had attachment-only input, keep working. */
  hasText?: boolean;
  /** Whether the viewed session can currently be interrupted. Only gates the Stop row (`state === 'responding'`); "Send anyway" over background work does not stop anything, so it keeps the existing background-state rule regardless. Defaults to true so existing callers and tests, which never had a non-interruptible turn, keep working. */
  canAbortSession?: boolean;
  /** False until the capability matrix has loaded, or for a provider it does not list; the side-question row is left out rather than offered and then refused. */
  supportsSideQuestions?: boolean;
  /** Same gate for the Steer row: whether the provider can take a message into the turn being written. Only `responding` has a turn to steer, so the row never shows for background work. */
  supportsSteering?: boolean;
  /** Mirrors the composer's "send with Ctrl+Enter" setting, so Queue's hint names the key that actually sends; defaults to false, Enter-to-send, like the composer's own default. */
  sendByCtrlEnter?: boolean;
  /** Schedule-send handlers; the row (and its form view) only render when both are provided, so callers without scheduled send keep the old row set. */
  onScheduleMessage?: (scheduledFor: Date) => void;
  /** Creates a task bound to the current session instead of a one-off message. */
  onScheduleTask?: (schedule: {
    cronExpression?: string;
    runAt?: string;
    timezone: string;
    /** Days before the bound session is rotated; omitted never rotates. */
    rotateAfterDays?: number;
  }) => void;
  /** The menu only lists scheduled send for a schedulable draft; dimmed otherwise. */
  canSchedule?: boolean;
  /** Whether the engine also schedules inside its own session (drives the form hint). */
  supportsNativeScheduling?: boolean;
  /** Whether the scheduled-tasks feature is on; hides the recurring half when off. */
  recurringEnabled?: boolean;
  /** `attached` renders the trigger as a narrow strip flush with the send button's right edge (the composer joins them into one control); default `standalone` keeps the round icon button. */
  variant?: 'standalone' | 'attached';
  /** Disables opening the menu (for example while voice dictation owns the composer). */
  disabled?: boolean;
  /** Extra classes for the trigger, e.g. the caller's responsive visibility. */
  className?: string;
  onSelect: (choice: ComposerSendMenuChoice) => void;
};

/**
 * One `<kbd>` styling, shared by every row's hint instead of repeated three
 * times: hidden unless the pointer is fine and can hover, same as the
 * side-question hint had before the other rows got one.
 */
function ShortcutHint({ children }: { children: string }) {
  return (
    <kbd className="hidden rounded border border-border/60 px-1 text-[10px] text-muted-foreground/70 [@media(hover:hover)_and_(pointer:fine)]:inline-block">
      {children}
    </kbd>
  );
}

/**
 * ChatComposer uses this menu beside the send button at every screen width.
 * The destructive choice (Stop, or Send anyway over background work) is last
 * and red, as in the background-send dialog, so a tap on the first row can
 * never stop or override anything; with nothing running (`idle`) there is
 * nothing to stop, so that row drops out entirely.
 */
export default function ComposerSendMenu({
  state,
  hasInput,
  hasText = hasInput,
  supportsSideQuestions = false,
  supportsSteering = false,
  canAbortSession = true,
  sendByCtrlEnter = false,
  onScheduleMessage,
  onScheduleTask,
  canSchedule = false,
  supportsNativeScheduling = false,
  recurringEnabled = false,
  variant = 'standalone',
  disabled = false,
  className,
  onSelect,
}: ComposerSendMenuProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  // Which half is open; reset when the menu closes so it always reopens on the list.
  const [view, setView] = useState<'menu' | 'schedule'>('menu');
  const close = useCallback(() => {
    setIsOpen(false);
    setView('menu');
  }, []);
  useEffect(() => {
    if (disabled && isOpen) {
      close();
    }
  }, [close, disabled, isOpen]);
  const { triggerRef, menuRef, anchor, isPhone, updateAnchor } = useComposerMenuAnchor(isOpen, close, 320);

  // Lock background scroll while the mobile bottom sheet is open so dragging
  // inside the form does not scroll the chat transcript behind it.
  useEffect(() => {
    if (!isOpen || !isPhone) {
      return;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen, isPhone]);

  const triggerLabel = t('sendMenu.trigger', { defaultValue: 'Send options' });
  const select = (choice: ComposerSendMenuChoice) => {
    close();
    onSelect(choice);
  };

  const lastLabel = state === 'responding'
    ? t('sendMenu.stop.label', { defaultValue: 'Stop' })
    : t('sendMenu.sendAnyway.label', { defaultValue: 'Send anyway' });
  const lastDescription = state === 'responding'
    ? t('sendMenu.stop.description', { defaultValue: 'End the response being written' })
    : t('sendMenu.sendAnyway.description', { defaultValue: 'Send now; this stops the background work' });
  const lastChoice: ComposerSendMenuChoice = state === 'responding' ? 'stop' : 'send';
  const queueDescription = state === 'responding'
    ? t('sendMenu.queue.descriptionResponding', { defaultValue: 'Send when this turn ends' })
    : t('sendMenu.queue.descriptionBackground', { defaultValue: 'Send when the background work ends' });
  // Enter only queues while a turn is written; during background work it
  // opens the "send anyway?" confirm dialog instead, so Queue gets no hint
  // there, matching that row's own description above.
  const queueShortcut = state === 'responding'
    ? (sendByCtrlEnter ? (isApplePlatform ? '⌘↵' : 'Ctrl+↵') : '↵')
    : null;
  // Esc stops a running turn; background work has no key for Send anyway,
  // so the last row's hint follows the same gate as Queue's.
  const lastShortcut = state === 'responding' ? 'esc' : null;

  const menuBody = view === 'schedule' && onScheduleMessage && onScheduleTask ? (
    <div className={isPhone ? 'w-full' : undefined} style={!isPhone && anchor ? { width: Math.min(320, anchor.maxWidth) } : undefined}>
      <ScheduleMessageContent
        onSchedule={onScheduleMessage}
        onScheduleTask={onScheduleTask}
        supportsNativeScheduling={supportsNativeScheduling}
        recurringEnabled={recurringEnabled}
        onDone={close}
        onBack={() => setView('menu')}
      />
    </div>
  ) : (
    <div className={isPhone ? 'px-1.5 pb-2' : undefined}>
      {state !== 'idle' && (
        <ComposerMenuItem
          role="menuitem"
          icon={<HourglassIcon className="h-4 w-4" />}
          disabled={!hasInput}
          isSelected={false}
          label={t('sendMenu.queue.label', { defaultValue: 'Queue' })}
          description={queueDescription}
          trailing={queueShortcut ? <ShortcutHint>{queueShortcut}</ShortcutHint> : undefined}
          onSelect={() => select('queue')}
        />
      )}
      {state === 'responding' && supportsSteering && (
        // Right under Queue: both send the message to this session, and
        // differ only in when it is read. The first row stays Queue, so a
        // tap that lands early still does the safe thing.
        <ComposerMenuItem
          role="menuitem"
          icon={<MessageSquarePlusIcon className="h-4 w-4" />}
          disabled={!hasInput}
          isSelected={false}
          label={t('sendMenu.steer.label', { defaultValue: 'Steer' })}
          description={t('sendMenu.steer.description', { defaultValue: 'Send into this turn; read at the next tool call' })}
          trailing={<ShortcutHint>{isApplePlatform ? '⇧⌘↵' : 'Ctrl+Shift+↵'}</ShortcutHint>}
          onSelect={() => select('steer')}
        />
      )}
      {supportsSideQuestions && (
        <ComposerMenuItem
          role="menuitem"
          icon={<MessagesSquareIcon className="h-4 w-4" />}
          disabled={!hasText}
          isSelected={false}
          label={t('sendMenu.sideQuestion.label', { defaultValue: 'Side question' })}
          description={t('sendMenu.sideQuestion.description', { defaultValue: 'Ask on the side now; the session never sees it' })}
          trailing={<ShortcutHint>{SIDE_QUESTION_SHORTCUT}</ShortcutHint>}
          onSelect={() => select('sideQuestion')}
        />
      )}
      {onScheduleMessage && onScheduleTask && (
        <ComposerMenuItem
          role="menuitem"
          icon={<Clock className="h-4 w-4" />}
          label={t('sendMenu.schedule.label', { defaultValue: 'Schedule send' })}
          description={t('sendMenu.schedule.description', { defaultValue: 'Send later as a new message' })}
          isSelected={false}
          disabled={!canSchedule}
          onSelect={() => setView('schedule')}
        />
      )}
      {state !== 'idle' && (
        <>
          <ComposerMenuSeparator />
          <ComposerMenuItem
            // Background state keeps its own input-only rule: "Send anyway"
            // does not stop anything. Only Stop (`responding`) depends on
            // whether the session can actually be interrupted — matching the
            // activity indicator's own Stop button, which hides for the same
            // `canInterrupt: false` case. `idle` has neither a turn to stop
            // nor background work to override, so the whole block drops out.
            // Icons echo the submit button's own two shapes: the stop square
            // while a turn runs, the send arrow for sending right now.
            icon={state === 'responding' ? <SquareIcon className="h-4 w-4" /> : <SendIcon className="h-4 w-4" />}
            disabled={state === 'background' ? !hasInput : !canAbortSession}
            isSelected={false}
            role="menuitem"
            label={lastLabel}
            description={lastDescription}
            trailing={lastShortcut ? <ShortcutHint>{lastShortcut}</ShortcutHint> : undefined}
            onSelect={() => select(lastChoice)}
            destructive
          />
        </>
      )}
    </div>
  );

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="default"
        size="icon"
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        aria-haspopup={isPhone ? 'dialog' : 'menu'}
        aria-expanded={isOpen}
        aria-label={triggerLabel}
        title={triggerLabel}
        className={cn(
          variant === 'attached'
            // Sits flush against the send button's right edge: square corners on
            // that side, one hairline divider, narrow width so the pair reads as
            // a single split control.
            ? 'h-10 w-7 shrink-0 rounded-l-none border-l border-l-primary-foreground/30 px-0'
            : 'h-10 w-10 shrink-0 rounded-lg',
          className,
        )}
      >
        <ChevronUpIcon className={variant === 'attached' ? 'h-4 w-4' : 'h-5 w-5'} />
      </Button>

      {isOpen && (isPhone || anchor) && createPortal(
        isPhone ? (
          <div className="fixed inset-0 z-[100]">
            <div
              aria-hidden="true"
              data-sheet-backdrop="true"
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                close();
              }}
              onClick={close}
              className="fixed inset-0 animate-dialog-overlay-show bg-black/50 motion-reduce:animate-none"
            />
            <div
              ref={menuRef}
              role="dialog"
              aria-modal="true"
              aria-label={triggerLabel}
              className="fixed inset-x-0 bottom-0 z-[100] flex max-h-[82dvh] animate-bottom-sheet-content-show flex-col rounded-t-2xl border-t border-border bg-popover pb-safe-area-inset-bottom text-popover-foreground shadow-2xl motion-reduce:animate-none"
            >
              <div className="flex shrink-0 justify-center pb-1.5 pt-2.5">
                <div
                  aria-hidden="true"
                  className="h-1 w-9 rounded-full bg-muted-foreground/30"
                />
              </div>
              <div role="menu" aria-label={triggerLabel} className="overflow-y-auto overscroll-contain">
                {menuBody}
              </div>
            </div>
          </div>
        ) : anchor ? (
          <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={triggerLabel}>
            {menuBody}
          </ComposerMenuSurface>
        ) : null,
        document.body,
      )}
    </>
  );
}
