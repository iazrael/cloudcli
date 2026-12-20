import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Workflow } from 'lucide-react';

import { ExecutionTaskPanel } from '@/modules/executions/ExecutionsPanel';
import { useExecutionEnabled } from '@/modules/executions/hooks/useExecutionEnabled';
import { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';

/** Sidebar and its collapsed rail open the same cross-project task list. */
export function ExecutionHub({ collapsed = false }: { collapsed?: boolean }) {
  const { t } = useTranslation('common');
  const enabled = useExecutionEnabled();
  const feed = useExecutionTasks({ allProjects: true });
  // Keep the dialog in the browser top layer above the mobile drawer.
  const [open, setOpen] = useState(false);
  if (!open && !feed.loadFailed && !enabled && !feed.tasks.length && !feed.needsReviewCallbacks.length) return null;

  const approvals = feed.tasks.filter(task => task.approval).length;
  return (
    <>
      <div className={collapsed ? '' : 'px-3 pt-2 md:px-2 md:pt-1.5'}>
        <button
          type="button"
          title={t('execution.heading')}
          aria-haspopup="dialog"
          onClick={() => { setOpen(true); void feed.refresh(); }}
          className={`relative flex items-center rounded-lg text-sm hover:bg-accent md:text-muted-foreground ${collapsed
            ? 'h-8 w-8 justify-center'
            : 'h-10 w-full gap-3 bg-muted/40 px-3.5 md:h-8 md:gap-2 md:bg-transparent md:px-2.5'}`}
        >
          <span className={collapsed ? '' : 'grid h-7 w-7 place-items-center rounded-lg bg-background/80 md:h-auto md:w-auto md:bg-transparent'}>
            <Workflow className="h-4 w-4" />
          </span>
          <span className={collapsed ? 'sr-only' : ''}>{t('execution.heading')}</span>
          {approvals > 0 && (
            <span className={`rounded-full bg-orange-600 px-1.5 text-xs text-white ${collapsed ? 'absolute -right-1 -top-1' : 'ml-auto'}`}>
              <span className="sr-only">{t('execution.waiting_approval')}</span>{approvals}
            </span>
          )}
        </button>
      </div>
      {open && <dialog ref={element => { if (element && !element.open) element.showModal(); }} onClose={() => setOpen(false)} aria-label={t('execution.heading')}
        className="m-0 h-dvh max-h-none w-screen max-w-none bg-background px-0 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)]">
        <div className="mx-auto h-full max-w-4xl">
          <ExecutionTaskPanel feed={feed} paused={!enabled} onClose={() => setOpen(false)} />
        </div>
      </dialog>}
    </>
  );
}
