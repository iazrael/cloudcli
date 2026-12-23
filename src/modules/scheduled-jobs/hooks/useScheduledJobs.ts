import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ScheduledJob } from '@/shared/types';

type ScheduledJobFilter = {
  /** Jobs bound to one conversation, for the composer's banner. */
  sessionId?: string | null;
  /** Jobs belonging to one workspace, for the Scheduled tab. */
  projectPath?: string | null;
  /** Jobs across every workspace, for the global Tasks Hub. */
  allProjects?: boolean;
  /** Pause fetching when the consuming panel is closed or inactive. Defaults to true. */
  enabled?: boolean;
};

type ScheduledJobDraft = {
  name: string;
  prompt: string;
  sessionMode: 'reuse' | 'new';
  sessionId?: string;
  /** Reuse jobs only; omitted or null never rotates. */
  rotateAfterDays?: number | null;
  provider?: string;
  projectPath?: string;
  options?: unknown;
  /** A cron expression, or `runAt` for a one-off — exactly one of the two. */
  cronExpression?: string;
  runAt?: string;
  timezone: string;
};

type ScheduledJobPatch = {
  name?: string;
  prompt?: string;
  options?: unknown;
  cronExpression?: string;
  timezone?: string;
  /** ISO instant to re-arm as a one-off; null returns the job to its cron. */
  runAt?: string | null;
  sessionMode?: 'reuse' | 'new';
  sessionId?: string | null;
  /** Reuse jobs only; null turns rotation off. */
  rotateAfterDays?: number | null;
  enabled?: boolean;
};

/**
 * The scheduled jobs for one scope, plus the mutations the composer and the
 * Scheduled tab share.
 *
 * The server owns the schedule and announces every change with a
 * `scheduled_jobs_changed` frame (including jobs an agent created or deleted
 * over MCP, from any session); the list refetches on that frame, after a
 * reconnect, and when the scope changes.
 *
 * Used by the chat composer (session scope) and the Scheduled workspace tab
 * (project scope).
 */
export function useScheduledJobs(filter: ScheduledJobFilter) {
  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the last load failed, so the panel can say so instead of showing an
  // empty list that looks like "no jobs".
  const [error, setError] = useState<string | null>(null);

  const enabled = filter.enabled ?? true;
  const scopeKey = `${filter.allProjects ? 'all' : ''}|${filter.sessionId ?? ''}|${filter.projectPath ?? ''}`;
  // A caller with neither a session, a workspace, nor `allProjects` has no scope
  // to show: an accidental unfiltered request from the composer banner must not
  // paint another project's tasks onto a brand-new session.
  const hasScope = Boolean(filter.allProjects || filter.sessionId || filter.projectPath);
  const canLoad = enabled && hasScope;
  // Which scope the jobs on screen belong to; a fetch that resolves after the
  // user moved on must not paint the old scope's jobs over the new one.
  const activeScopeRef = useRef(scopeKey);
  const { subscribe } = useWebSocket();

  const refresh = useCallback(async () => {
    if (!canLoad) {
      return;
    }
    try {
      const response = await api.scheduledJobs.list({
        sessionId: filter.sessionId ?? undefined,
        projectPath: filter.projectPath ?? undefined,
      });
      const payload = await readApiJson<{ data: ScheduledJob[] }>(response);
      if (activeScopeRef.current !== scopeKey) {
        return;
      }
      setJobs(Array.isArray(payload.data) ? payload.data : []);
      setError(null);
    } catch (caught) {
      if (activeScopeRef.current !== scopeKey) {
        return;
      }
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (activeScopeRef.current === scopeKey) {
        setLoading(false);
      }
    }
    // `scopeKey` encodes the filter's contents, so a caller passing an inline
    // object does not refetch on every render.
    // eslint-disable-next-line react/exhaustive-deps
  }, [scopeKey, canLoad]);

  useEffect(() => {
    activeScopeRef.current = scopeKey;
    setJobs([]);
    if (!canLoad) {
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    void refresh();
  }, [refresh, scopeKey, canLoad]);

  // The frame carries no job data, so every scope just refetches its own list.
  // A reconnect refetches too: changes made while the socket was down were
  // announced to nobody.
  useEffect(() => subscribe((event) => {
    if (event.kind === 'scheduled_jobs_changed' || event.kind === 'websocket_reconnected') {
      void refresh();
    }
  }), [subscribe, refresh]);

  const createJob = useCallback(async (draft: ScheduledJobDraft) => {
    const response = await api.scheduledJobs.create(draft);
    const payload = await readApiJson<{ data: ScheduledJob }>(response);
    await refresh();
    return payload.data;
  }, [refresh]);

  const updateJob = useCallback(async (id: string, patch: ScheduledJobPatch) => {
    const response = await api.scheduledJobs.update(id, patch);
    const payload = await readApiJson<{ data: ScheduledJob }>(response);
    await refresh();
    return payload.data;
  }, [refresh]);

  const removeJob = useCallback(async (id: string) => {
    await readApiJson(await api.scheduledJobs.remove(id));
    await refresh();
  }, [refresh]);

  const runNow = useCallback(async (id: string) => {
    await readApiJson(await api.scheduledJobs.runNow(id));
  }, []);

  return { jobs, loading, error, refresh, createJob, updateJob, removeJob, runNow };
}
