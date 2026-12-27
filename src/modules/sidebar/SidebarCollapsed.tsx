import { CalendarClock, Settings, Sparkles, PanelLeftOpen, AlertTriangle, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';

import { hardReloadPage } from '@/shared/utils';

type SidebarCollapsedProps = {
  onExpand: () => void;
  onShowSettings: () => void;
  showTasksHub?: boolean;
  pendingApprovalsCount?: number;
  /** Composer messages waiting for their send time, shown as a second badge. */
  pendingScheduledMessagesCount?: number;
  onOpenTasksHub?: () => void;
  updateAvailable: boolean;
  reloadAvailable?: boolean;
  restartRequired: boolean;
  onShowVersionModal: () => void;
  t: TFunction;
};

/** Rendered by Sidebar instead of SidebarContent when the panel is collapsed to its icon rail. */
export default function SidebarCollapsed({
  onExpand,
  onShowSettings,
  showTasksHub = false,
  pendingApprovalsCount = 0,
  pendingScheduledMessagesCount = 0,
  onOpenTasksHub,
  updateAvailable,
  reloadAvailable = false,
  restartRequired,
  onShowVersionModal,
  t,
}: SidebarCollapsedProps) {
  return (
    <div className="flex h-full w-12 flex-col items-center gap-1 bg-background/80 py-3 backdrop-blur-sm">
      {/* Expand button with brand logo */}
      <button
        onClick={onExpand}
        className="group flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent/80"
        aria-label={t('common:versionUpdate.ariaLabels.showSidebar')}
        title={t('common:versionUpdate.ariaLabels.showSidebar')}
      >
        <PanelLeftOpen className="h-4 w-4 text-muted-foreground transition-colors group-hover:text-foreground" />
      </button>

      <div className="nav-divider my-1 w-6" />

      {showTasksHub && onOpenTasksHub && (
        <button
          type="button"
          onClick={onOpenTasksHub}
          aria-haspopup="dialog"
          aria-label={t('tooltips.openTasksHub')}
          title={t('tooltips.openTasksHub')}
          className="group relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent/80"
        >
          <CalendarClock className="h-4 w-4 text-muted-foreground transition-colors group-hover:text-foreground" />
          {pendingApprovalsCount > 0 && (
            <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-orange-600 px-1 text-[10px] font-semibold tabular-nums leading-none text-white">
              <span className="sr-only">{t('common:execution.waiting_approval')}</span>
              {pendingApprovalsCount}
            </span>
          )}
          {pendingScheduledMessagesCount > 0 && (
            <span className="absolute -left-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-sky-600 px-1 text-[10px] font-semibold tabular-nums leading-none text-white">
              <span className="sr-only">{t('tasksHub.pendingMessages')}</span>
              {pendingScheduledMessagesCount}
            </span>
          )}
        </button>
      )}
      {/* Settings */}
      <button
        onClick={onShowSettings}
        className="group flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent/80"
        aria-label={t('actions.settings')}
        title={t('actions.settings')}
      >
        <Settings className="h-4 w-4 text-muted-foreground transition-colors group-hover:text-foreground" />
      </button>

      {/* Restart-required indicator */}
      {restartRequired && (
        <div
          className="relative flex h-8 w-8 items-center justify-center rounded-lg"
          aria-label={t('version.restartRequired')}
          title={t('version.restartRequired')}
        >
          <AlertTriangle className="h-4 w-4 text-amber-500" />
          <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
        </div>
      )}

      {/* Reload-ready or update indicator */}
      {reloadAvailable ? (
        <button
          onClick={hardReloadPage}
          className="relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent/80"
          aria-label={t('version.reloadReady')}
          title={t('version.reloadReady')}
        >
          <RefreshCw className="h-4 w-4 text-blue-500" />
          <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
        </button>
      ) : updateAvailable && (
        <button
          onClick={onShowVersionModal}
          className="relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent/80"
          aria-label={t('common:versionUpdate.ariaLabels.updateAvailable')}
          title={t('common:versionUpdate.ariaLabels.updateAvailable')}
        >
          <Sparkles className="h-4 w-4 text-blue-500" />
          <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
        </button>
      )}
    </div>
  );
}
