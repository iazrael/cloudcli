import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { ExecutionCallbackItem, ExecutionTaskView } from '@/shared/types';

type UseExecutionTasksOptions = {
  coordinatorSessionId?: string | null;
  projectPath?: string | null;
  enabled?: boolean;
};

/** Used by ExecutionTaskStrip and ExecutionsPanel to load and subscribe to orchestration tasks. */
export function useExecutionTasks(options: UseExecutionTasksOptions) {
  const { coordinatorSessionId, projectPath, enabled = true } = options;
  // Loaded orchestration tasks matching the active coordinator session or project scope.
  const [tasks, setTasks] = useState<ExecutionTaskView[]>([]);
  // Callbacks stuck in needs_review after a restart so users can retry or dismiss them explicitly.
  const [needsReviewCallbacks, setNeedsReviewCallbacks] = useState<ExecutionCallbackItem[]>([]);
  // Tracks in-flight refreshes so panels can show a subtle loading indicator without hiding rows.
  const [isLoading, setIsLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!enabled || (!coordinatorSessionId && !projectPath)) {
      setTasks([]);
      setNeedsReviewCallbacks([]);
      return;
    }
    setIsLoading(true);
    try {
      const [tasksRes, callbacksRes] = await Promise.all([
        api.executions.list({
          ...(coordinatorSessionId ? { coordinatorSessionId } : {}),
          ...(projectPath ? { projectPath } : {}),
          limit: 50,
        }),
        api.executions.callbacks({
          status: 'needs_review',
          ...(coordinatorSessionId ? { coordinatorSessionId } : {}),
        }),
      ]);
      if (tasksRes.ok) {
        const data = await tasksRes.json() as { tasks?: ExecutionTaskView[] };
        setTasks(Array.isArray(data.tasks) ? data.tasks : []);
      }
      if (callbacksRes.ok) {
        const data = await callbacksRes.json() as { callbacks?: ExecutionCallbackItem[] };
        setNeedsReviewCallbacks(Array.isArray(data.callbacks) ? data.callbacks : []);
      }
    } catch {
      // Keep the previous snapshot on transient network hiccups.
    } finally {
      setIsLoading(false);
    }
  }, [coordinatorSessionId, projectPath, enabled]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    const handleChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ coordinatorSessionId?: string; sessionId?: string }>).detail;
      if (coordinatorSessionId && detail?.coordinatorSessionId && detail.coordinatorSessionId !== coordinatorSessionId) {
        return;
      }
      void refresh();
    };
    window.addEventListener('executionTasksChanged', handleChanged);
    return () => window.removeEventListener('executionTasksChanged', handleChanged);
  }, [coordinatorSessionId, enabled, refresh]);

  return {
    tasks,
    needsReviewCallbacks,
    isLoading,
    refresh,
  };
}
