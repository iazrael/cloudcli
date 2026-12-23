import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CalendarClock, Clock, Workflow, X } from 'lucide-react';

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
  useTopEscapeLayer(dialogRef, open, onClose);

  if (!open) {
    return null;
  }

  const modal = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      data-escape-layer="true"
      aria-label={t('sidebar:tasksHub.title')}
      className="fixed inset-0 z-50 m-0 h-dvh w-screen bg-background px-0 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-foreground"
    >
      <div className="mx-auto flex h-full max-w-4xl flex-col overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common:buttons.close')}
              className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
            <CalendarClock className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            <h2 className="truncate text-sm font-semibold">{t('sidebar:tasksHub.title')}</h2>
          </div>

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
