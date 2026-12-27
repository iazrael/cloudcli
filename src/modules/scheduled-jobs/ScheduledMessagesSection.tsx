import { useTranslation } from 'react-i18next';
import { Folder, MessageSquare, Send, X } from 'lucide-react';

import type { ScheduledMessage } from '@/shared/types';
import { cn } from '@/shared/utils';

type ScheduledMessagesSectionProps = {
  messages: ScheduledMessage[];
  /** Resolves workspace display names in cross-project views; omitted hides the badge. */
  getProjectLabel?: (projectPath: string) => string;
  /** Opens the message's session in chat; without it rows are plain cards. */
  onOpenSession?: (message: ScheduledMessage) => void;
  onCancel: (message: ScheduledMessage) => void;
};

/**
 * The delayed-messages group at the top of the Scheduled panels (tasks hub and
 * the workspace Scheduled tab): composer messages waiting for their send time,
 * labelled with the conversation they will fire in. Deliberately separate from
 * the recurring job cards below so a long list still reads at a glance.
 */
export function ScheduledMessagesSection({
  messages,
  getProjectLabel,
  onOpenSession,
  onCancel,
}: ScheduledMessagesSectionProps) {
  const { t } = useTranslation('scheduled');

  return (
    <section aria-label={t('messages.heading')}>
      <div className="flex items-center gap-2 pb-1.5">
        <Send className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <h3 className="text-xs font-medium text-muted-foreground">{t('messages.heading')}</h3>
        <span className="rounded-full bg-orange-600 px-1.5 text-[10px] font-semibold tabular-nums leading-4 text-white">
          <span className="sr-only">{t('messages.heading')}</span>
          {messages.length}
        </span>
      </div>
      <ul className="space-y-1.5">
        {messages.map((message) => (
          <li
            key={message.id}
            className="overflow-hidden rounded-lg border border-border bg-card"
          >
            <div className="flex items-start gap-2 p-2.5">
              <Send className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <button
                type="button"
                onClick={onOpenSession ? () => onOpenSession(message) : undefined}
                disabled={!onOpenSession}
                title={message.content}
                aria-label={onOpenSession ? t('messages.openSession') : undefined}
                className={cn(
                  'min-w-0 flex-1 rounded text-left',
                  onOpenSession && 'cursor-pointer transition-colors hover:bg-accent/40',
                )}
              >
                <p className="truncate text-xs text-foreground">{message.content}</p>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                  <span className="whitespace-nowrap">{t('messages.sendAt', { when: new Date(message.scheduledFor).toLocaleString() })}</span>
                  {getProjectLabel && message.projectPath && (
                    <span
                      className="inline-flex max-w-[160px] items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px]"
                      title={message.projectPath}
                    >
                      <Folder className="h-2.5 w-2.5 shrink-0" />
                      <span className="truncate">{getProjectLabel(message.projectPath)}</span>
                    </span>
                  )}
                  <span className="inline-flex max-w-[160px] items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px]">
                    <MessageSquare className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{message.sessionTitle?.trim() || (message.sessionId.length > 8 ? `${message.sessionId.slice(0, 8)}…` : message.sessionId)}</span>
                  </span>
                </div>
              </button>
              <button
                type="button"
                onClick={() => onCancel(message)}
                title={t('messages.cancel')}
                aria-label={t('messages.cancel')}
                className="shrink-0 rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-red-500"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
