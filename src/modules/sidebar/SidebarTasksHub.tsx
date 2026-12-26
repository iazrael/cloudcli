import { useEffect, useRef } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CalendarClock, Clock, Workflow, X } from 'lucide-react';

import { Button } from '@/shared/ui';
import { ExecutionTaskPanel, type useExecutionTasks } from '@/modules/executions';
import { ScheduledJobsPanel } from '@/modules/scheduled-jobs';
import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { cn } from '@/shared/utils';
import type { Project, SidebarTasksHubTab } from '@/shared/types';

type SidebarTasksHubDialogProps = {
  open: boolean;
  activeTab: SidebarTasksHubTab;
  onTabChange: (tab: SidebarTasksHubTab) => void;
  onClose: () => void;
  projects: Project[];
  scheduledEnabled: boolean;
  executionEnabled: boolean;
  executionFeed: ReturnType<typeof useExecutionTasks>;
  pendingApprovalsCount: number;
  /** Composer messages waiting for their send time, shown on the scheduled tab. */
  pendingScheduledMessagesCount: number;
  onNavigateToSession: (sessionId: string, projectPath?: string, provider?: string) => void;
};

/** Used by Sidebar to render the global Tasks Hub modal combining all scheduled tasks and orchestration tasks. */
export function SidebarTasksHubDialog({
  open,
  activeTab,
  onTabChange,
  onClose,
  projects,
  scheduledEnabled,
  executionEnabled,
  executionFeed,
  pendingApprovalsCount,
  pendingScheduledMessagesCount,
  onNavigateToSession,
}: SidebarTasksHubDialogProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // Tracks whether the in-flight click's mousedown started on the backdrop, so a
  // text selection dragged from the panel onto the backdrop never closes the hub.
  const backdropMouseDownRef = useRef(false);

  // Focus the dialog container itself on open: the container is tabIndex={-1}, so
  // focus lands on a non-interactive element instead of the close button, and
  // Escape/Tab keyboard handling keeps working from inside the hub.
  useEffect(() => {
    if (!open) {
      return;
    }
    dialogRef.current?.focus();
  }, [open]);

  // Escape closes the hub only while it is the topmost Escape-dismissible layer
  // (overlays such as UnifiedModelPicker and ConfirmDialog claim Escape first).
  useTopEscapeLayer(dialogRef, open, onClose);

  if (!open) {
    return null;
  }

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    backdropMouseDownRef.current = event.target === event.currentTarget;
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const startedOnBackdrop = backdropMouseDownRef.current;
    backdropMouseDownRef.current = false;
    if (startedOnBackdrop && event.target === event.currentTarget) {
      onClose();
    }
  };

  // Same visual language as the Settings modal: blurred backdrop, centered card on
  // desktop, fullscreen sheet on mobile. Backdrop stays at z-50 so nested portals
  // (UnifiedModelPicker, ConfirmDialog) that mount after it keep stacking on top.
  const modal = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm md:p-4"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        data-escape-layer="true"
        aria-label={t('sidebar:tasksHub.title')}
        tabIndex={-1}
        className="flex h-full w-full flex-col overflow-hidden border border-border bg-background pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-foreground shadow-2xl outline-none md:h-[90vh] md:max-w-4xl md:rounded-xl"
      >
        <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
          <div className="order-1 mr-auto flex min-w-0 items-center gap-2">
            <CalendarClock className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <h2 className="truncate text-sm font-semibold">{t('sidebar:tasksHub.title')}</h2>
          </div>

          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            aria-label={t('common:buttons.close')}
            className="order-2 h-8 w-8 flex-shrink-0 touch-manipulation p-0 text-muted-foreground hover:text-foreground active:bg-accent/50 sm:order-3"
          >
            <X className="h-4 w-4" />
          </Button>

          <div
            role="tablist"
            aria-label={t('sidebar:tasksHub.title')}
            className="order-3 grid w-full grid-cols-2 items-center rounded-lg bg-muted/60 p-0.5 sm:order-2 sm:inline-flex sm:w-auto"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'scheduled'}
              onClick={() => onTabChange('scheduled')}
              className={cn(
                'inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                activeTab === 'scheduled'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Clock className="h-3.5 w-3.5" />
              <span>{t('sidebar:tasksHub.scheduledTab')}</span>
              {pendingScheduledMessagesCount > 0 && (
                <span className="rounded-full bg-sky-600 px-1.5 text-[10px] font-semibold leading-4 tabular-nums text-white">
                  <span className="sr-only">{t('sidebar:tasksHub.pendingMessages')}</span>
                  {pendingScheduledMessagesCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'executions'}
              onClick={() => {
                onTabChange('executions');
                void executionFeed.refresh();
              }}
              className={cn(
                'inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                activeTab === 'executions'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Workflow className="h-3.5 w-3.5" />
              <span>{t('sidebar:tasksHub.executionsTab')}</span>
              {pendingApprovalsCount > 0 && (
                <span className="rounded-full bg-orange-600 px-1.5 text-[10px] font-semibold leading-4 tabular-nums text-white">
                  <span className="sr-only">{t('common:execution.waiting_approval')}</span>
                  {pendingApprovalsCount}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {activeTab === 'scheduled' ? (
            <ScheduledJobsPanel
              allProjects
              projects={projects}
              allowCreate={false}
              embedded
              paused={!scheduledEnabled}
              onNavigateToJobSession={(sessionId, job) => {
                onNavigateToSession(sessionId, job.projectPath, job.provider);
                onClose();
              }}
              onNavigateToMessageSession={(message) => {
                onNavigateToSession(message.sessionId, message.projectPath ?? undefined, message.provider ?? undefined);
                onClose();
              }}
            />
          ) : (
            <ExecutionTaskPanel
              feed={executionFeed}
              projects={projects}
              managementMode
              showHeader={false}
              paused={!executionEnabled}
              onSelectSession={(sessionId, task) => {
                onNavigateToSession(sessionId, task?.projectPath, task?.provider);
                onClose();
              }}
            />
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
