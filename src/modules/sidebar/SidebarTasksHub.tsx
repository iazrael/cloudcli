import { useEffect, useRef } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CalendarClock, Clock, Workflow, X } from 'lucide-react';

import { Button } from '@/shared/ui';
import { ExecutionTaskPanel, type useExecutionTasks } from '@/modules/executions';
import { ScheduledJobsPanel } from '@/modules/scheduled-jobs';
import { cn, isTopEscapeLayer } from '@/shared/utils';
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

  // Escape closes the hub only while it is the topmost layer. Overlays mounted
  // after it — UnifiedModelPicker, ConfirmDialog, action menus, other portaled
  // dialogs — claim Escape first, so dismissing them never also closes the hub.
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      const dialogEl = dialogRef.current;
      if (!dialogEl || !isTopEscapeLayer(dialogEl)) {
        return;
      }
      // isTopEscapeLayer covers data-escape-layer / aria-modal layers; also defer
      // to any dialog portaled after this one that carries neither marker.
      const laterDialogMounted = Array.from(document.querySelectorAll('[role="dialog"]')).some((node) => {
        if (node === dialogEl || dialogEl.contains(node)) {
          return false;
        }
        return Boolean(dialogEl.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      if (laterDialogMounted) {
        return;
      }
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, onClose]);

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
        <div className="flex flex-shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <CalendarClock className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <h2 className="truncate text-sm font-semibold">{t('sidebar:tasksHub.title')}</h2>
          </div>

          <div className="flex flex-shrink-0 items-center gap-1.5">
            <div
              role="tablist"
              aria-label={t('sidebar:tasksHub.title')}
              className="inline-flex items-center rounded-lg bg-muted/60 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'scheduled'}
                onClick={() => onTabChange('scheduled')}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                  activeTab === 'scheduled'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Clock className="h-3.5 w-3.5" />
                <span>{t('sidebar:tasksHub.scheduledTab')}</span>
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
                  'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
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

            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              aria-label={t('common:buttons.close')}
              className="h-10 w-10 touch-manipulation p-0 text-muted-foreground hover:text-foreground active:bg-accent/50"
            >
              <X className="h-5 w-5" />
            </Button>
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
