import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ExecutionCallbackItem, ExecutionTaskView } from '@/shared/types';

type UseExecutionTasksOptions = {
  coordinatorSessionId?: string | null;
  projectPath?: string | null;
  enabled?: boolean;
  allProjects?: boolean;
};

/** Used by ExecutionTaskStrip and ExecutionsPanel to load and subscribe to orchestration tasks. */
export function useExecutionTasks(options: UseExecutionTasksOptions) {
  const { coordinatorSessionId, projectPath, allProjects = false, enabled = true } = options;
  // Loaded orchestration tasks matching the active coordinator session or project scope.
  const [tasks, setTasks] = useState<ExecutionTaskView[]>([]);
  // Callbacks stuck in needs_review after a restart so users can retry or dismiss them explicitly.
  const [needsReviewCallbacks, setNeedsReviewCallbacks] = useState<ExecutionCallbackItem[]>([]);
  // Tracks in-flight refreshes so panels can show a subtle loading indicator without hiding rows.
  const [isLoading, setIsLoading] = useState(false);

  // A failed fetch must leave the global entry available for retry.
  const [loadFailed, setLoadFailed] = useState(false);

  // Only the newest request for the mounted session may update the list.
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    if (!enabled || (!allProjects && !coordinatorSessionId && !projectPath)) {
      setIsLoading(false);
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
      if (request !== generation.current) return;
      setLoadFailed(!tasksRes.ok || !callbacksRes.ok);
      if (tasksRes.ok) {
        const data = await tasksRes.json() as { tasks?: ExecutionTaskView[] };
        if (request !== generation.current) return;
        setTasks(Array.isArray(data.tasks) ? data.tasks : []);
      }
      if (callbacksRes.ok) {
        const data = await callbacksRes.json() as { callbacks?: ExecutionCallbackItem[] };
        if (request !== generation.current) return;
        setNeedsReviewCallbacks(Array.isArray(data.callbacks) ? data.callbacks : []);
      }
    } catch (error) {
      if (request === generation.current) setLoadFailed(true);
      console.warn('[ExecutionTasks] Refresh failed', error);
    } finally {
      if (request === generation.current) setIsLoading(false);
    }
  }, [allProjects, coordinatorSessionId, projectPath, enabled]);

  useEffect(() => {
    setTasks([]);
    setNeedsReviewCallbacks([]);
    void refresh();
    return () => { generation.current += 1; };
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    let frame: number | undefined;
    const handleChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ coordinatorSessionId?: string; sessionId?: string }>).detail;
      if (coordinatorSessionId && detail?.coordinatorSessionId && detail.coordinatorSessionId !== coordinatorSessionId) {
        return;
      }
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        void refresh();
      });
    };
    window.addEventListener('executionTasksChanged', handleChanged);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('executionTasksChanged', handleChanged);
    };
  }, [coordinatorSessionId, enabled, refresh]);

  return {
    tasks,
    needsReviewCallbacks,
    isLoading,
    loadFailed,
    refresh,
  };
}
