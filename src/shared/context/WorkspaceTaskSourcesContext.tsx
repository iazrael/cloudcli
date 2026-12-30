import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ScheduledMessage } from '@/shared/types';

type PendingMessageFeed = {
  messages: ScheduledMessage[];
  loading: boolean;
  refresh: () => Promise<void>;
  cancel: (id: string) => Promise<void>;
};
type TaskSources = {
  executionEnabled: boolean;
  scheduledEnabled: boolean;
  pendingMessages: PendingMessageFeed;
};
const TaskSourcesContext = createContext<TaskSources | null>(null);

/** Owns the shared global task facts for the authenticated project workspace.
 * The workspace region, sidebar and scheduled panels consume the same result
 * instead of independently requesting the two switches and pending list.
 * Session-scoped scheduled history and execution feeds remain separate.
 */
export function WorkspaceTaskSourcesProvider({ children }: { children: ReactNode }) {
  // Only a successful server response can expose either feature switch.
  const [executionEnabled, setExecutionEnabled] = useState(false);
  const [scheduledEnabled, setScheduledEnabled] = useState(false);
  // This is the user's global pending list, not the chat session's history.
  const [messages, setMessages] = useState<ScheduledMessage[]>([]);
  // Stays true only through the current initial read, even on failure.
  const [loading, setLoading] = useState(true);
  const { subscribe } = useWebSocket();
  const latestRequest = useRef(0);

  useEffect(() => {
    // The switches have distinct response shapes and independent failures,
    // and settings events for one must not supersede the other.
    let executionVersion = 0;
    let scheduledVersion = 0;
    const readExecution = async () => {
      const request = ++executionVersion;
      try {
        const response = await api.executions.settings();
        if (!response.ok) throw new Error(String(response.status));
        const settings = await response.json();
        if (request === executionVersion) setExecutionEnabled(settings.enabled === true);
      } catch (error) {
        console.warn('[Execution] Settings unavailable', error);
        if (request === executionVersion) setExecutionEnabled(false);
      }
    };
    const readScheduled = async () => {
      const request = ++scheduledVersion;
      try {
        const response = await api.scheduledJobs.settings();
        const data = await response.json();
        if (request === scheduledVersion) setScheduledEnabled(Boolean(
          response.ok && data?.success !== false && data?.data?.settings?.enabled,
        ));
      } catch {
        if (request === scheduledVersion) setScheduledEnabled(false);
      }
    };
    void readExecution();
    void readScheduled();
    window.addEventListener('executionSettingsChanged', readExecution);
    window.addEventListener('scheduledJobsSettingsChanged', readScheduled);
    return () => {
      executionVersion++;
      scheduledVersion++;
      window.removeEventListener('executionSettingsChanged', readExecution);
      window.removeEventListener('scheduledJobsSettingsChanged', readScheduled);
    };
  }, []);

  const refresh = useCallback(async () => {
    // Ordering prevents an older pre-cancel result resurrecting a row.
    const request = ++latestRequest.current;
    try {
      const payload = await readApiJson<{ data: ScheduledMessage[] }>(await api.scheduledMessages.list());
      if (request === latestRequest.current) setMessages(Array.isArray(payload.data) ? payload.data : []);
    } catch (error) {
      console.error('Failed to load pending scheduled messages:', error);
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => { latestRequest.current++; };
  }, [refresh]);
  useEffect(() => subscribe((event) => {
    if (event.kind === 'scheduled_messages_changed' || event.kind === 'websocket_reconnected') void refresh();
  }), [refresh, subscribe]);

  const cancel = useCallback(async (id: string) => {
    await readApiJson(await api.scheduledMessages.cancel(id));
    await refresh();
  }, [refresh]);

  const value = useMemo<TaskSources>(() => ({
    executionEnabled, scheduledEnabled, pendingMessages: { messages, loading, refresh, cancel },
  }), [executionEnabled, scheduledEnabled, messages, loading, refresh, cancel]);

  return <TaskSourcesContext.Provider value={value}>{children}</TaskSourcesContext.Provider>;
}

/** Consumed by workspace, sidebar Tasks Hub, and scheduled job panel. */
export function useWorkspaceTaskSources(): TaskSources {
  const value = useContext(TaskSourcesContext);
  if (!value) throw new Error('useWorkspaceTaskSources requires WorkspaceTaskSourcesProvider');
  return value;
}
