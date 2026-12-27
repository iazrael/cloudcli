import { useCallback, useEffect, useState } from 'react';

import { useExecutionEnabled, useExecutionTasks } from '@/modules/executions';
import { useScheduledJobsEnabled } from '@/modules/scheduled-jobs';
import { usePendingScheduledMessages } from '@/shared/hooks/usePendingScheduledMessages';
import { OPEN_TASKS_HUB_EVENT } from '@/shared/constants';
import type { SidebarTasksHubTab } from '@/shared/types';

/**
 * Shared state and event subscription for the sidebar's global Tasks Hub.
 * Mounted once in `Sidebar` so desktop header, mobile header, collapsed rail,
 * and `CommandPalette` all drive one dialog and one execution feed.
 */
export function useSidebarTasksHub() {
  const scheduledEnabled = useScheduledJobsEnabled();
  const executionEnabled = useExecutionEnabled();
  const executionFeed = useExecutionTasks({ allProjects: true });
  // Delayed messages keep their own feed: unlike scheduled jobs they have no
  // global switch, so their waiting count shows on the hub entry and the
  // scheduled tab even while the jobs feature is off.
  const scheduledMessagesFeed = usePendingScheduledMessages();

  // Controls whether the native top-layer Tasks Hub dialog is currently open.
  const [open, setOpen] = useState(false);
  // Tracks which panel is visible inside the hub: scheduled tasks or orchestration tasks.
  const [activeTab, setActiveTab] = useState<SidebarTasksHubTab>('scheduled');

  const pendingApprovalsCount = executionFeed.tasks.filter((task) => task.approval).length;
  const pendingScheduledMessagesCount = scheduledMessagesFeed.messages.length;
  const showTasksHub = open
    || scheduledEnabled
    || executionEnabled
    || pendingScheduledMessagesCount > 0
    || executionFeed.tasks.length > 0
    || executionFeed.needsReviewCallbacks.length > 0
    || executionFeed.loadFailed;

  const openTasksHub = useCallback(() => {
    setActiveTab(pendingApprovalsCount > 0 ? 'executions' : 'scheduled');
    setOpen(true);
    void executionFeed.refresh();
  }, [executionFeed, pendingApprovalsCount]);

  const closeTasksHub = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    const handleOpenEvent = () => {
      openTasksHub();
    };
    window.addEventListener(OPEN_TASKS_HUB_EVENT, handleOpenEvent);
    return () => {
      window.removeEventListener(OPEN_TASKS_HUB_EVENT, handleOpenEvent);
    };
  }, [openTasksHub]);

  return {
    open,
    activeTab,
    setActiveTab,
    scheduledEnabled,
    executionEnabled,
    executionFeed,
    scheduledMessagesFeed,
    pendingApprovalsCount,
    pendingScheduledMessagesCount,
    showTasksHub,
    openTasksHub,
    closeTasksHub,
  };
}
