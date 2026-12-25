import { CalendarClock, ChevronDown, AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { describeSchedule } from '@/modules/scheduled-jobs';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';

type ReceiptProps = {
  result: { content?: unknown; toolUseResult?: unknown };
  failed: boolean;
  onViewTasks?: () => void;
};

/** ToolRenderer shows the creation snapshot, independent of later edits or deletion. */
export function ScheduledTaskReceipt({ result, failed, onViewTasks }: ReceiptProps) {
  const { t, i18n } = useTranslation('scheduled');
  const data = parseToolPayload(result.toolUseResult ?? result.content);
  const payload = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  const task = payload.task && typeof payload.task === 'object' ? payload.task as Record<string, unknown> : null;
  const error = typeof payload.error === 'string' ? payload.error : null;
  if (failed || error) {
    return (
      <div className="my-1.5 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs">
        <AlertCircle className="h-4 w-4 shrink-0 text-red-500" />
        <div className="min-w-0 break-words">
          <strong>{t('receipt.failed')}</strong>
          <p>{error || String(result.content ?? '')}</p>
        </div>
      </div>
    );
  }
  if (!task || typeof task.id !== 'string' || typeof task.name !== 'string') {
    return <pre className="whitespace-pre-wrap break-words text-xs">{String(result.content ?? JSON.stringify(data))}</pre>;
  }

  const timezone = typeof task.timezone === 'string' ? task.timezone : undefined;
  let schedule = '';
  if (typeof task.runAt === 'string') {
    let when = task.runAt;
    try {
      when = new Intl.DateTimeFormat(i18n.language, {
        dateStyle: 'medium', timeStyle: 'short', timeZone: timezone,
      }).format(new Date(task.runAt));
    } catch (error) {
      console.warn('Cannot format task schedule, showing original timestamp', error);
    }
    schedule = t('job.onceAt', { when });
  } else if (typeof task.cronExpression === 'string') {
    const description = describeSchedule(task.cronExpression);
    schedule = t(description.key, description.params);
  }

  return (
    <details className="group my-1.5 min-w-0 overflow-hidden rounded-lg border border-border bg-muted/30 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <CalendarClock className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium group-open:whitespace-normal group-open:break-words">{task.name}</span>
          <span className="block break-words text-muted-foreground">{[schedule, timezone].filter(Boolean).join(' · ')}</span>
        </span>
        <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">{t('receipt.created')}</span>
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground group-open:rotate-180" />
      </summary>
      <div className="space-y-2 border-t border-border px-3 py-2">
        {typeof task.prompt === 'string' && (
          <div>
            <p className="text-muted-foreground">{t('receipt.prompt')}</p>
            <p className="whitespace-pre-wrap break-words">{task.prompt}</p>
          </div>
        )}
        {onViewTasks && <button type="button" onClick={onViewTasks} className="py-1 font-medium text-primary underline">{t('receipt.view')}</button>}
      </div>
    </details>
  );
}
