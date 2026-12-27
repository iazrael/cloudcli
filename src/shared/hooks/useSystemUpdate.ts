import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { BUILD_INFO } from '@/shared/constants';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { SystemUpdateController, SystemUpdateStatus } from '@/shared/types';
import { isDifferentBuildCommit } from '@/shared/utils';

/** Matches the server's fetch throttle (25 min), so each poll sees fresh refs. */
const STATUS_POLL_MS = 30 * 60 * 1000;

/** Fast enough to detect completion soon after a deploy even when the modal is closed. */
const JOB_POLL_MS = 2000;

/**
 * Tracks `/api/system/update/status` for the workspace shell, sidebar update
 * banner and version modal. Keeps polling at job speed while an update runs,
 * re-checks on tab visibility and WebSocket reconnect, and exposes
 * `reloadAvailable` once the server serves a newer build commit than this page.
 */
export function useSystemUpdate(): SystemUpdateController {
  // Latest server answer; kept on a failed request so a restarting server does
  // not make the job progress vanish mid-update.
  const [status, setStatus] = useState<SystemUpdateStatus | null>(null);
  // A user-requested check forces a `git fetch`, which can take seconds; the
  // flag disables the button meanwhile.
  const [isChecking, setIsChecking] = useState(false);
  const { subscribe } = useWebSocket();

  const reload = useCallback(async (refresh = false): Promise<SystemUpdateStatus | null> => {
    try {
      const response = await api.system.updateStatus(refresh);
      if (!response.ok) return null;
      const data = (await response.json()) as SystemUpdateStatus;
      setStatus(data);
      return data;
    } catch {
      console.warn('[SystemUpdate] Cannot load update status.');
      return null;
    }
  }, []);

  const checkNow = useCallback(async () => {
    setIsChecking(true);
    try {
      return await reload(true);
    } finally {
      setIsChecking(false);
    }
  }, [reload]);

  useEffect(() => {
    // Initial status fetch; state updates happen after awaiting the response.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
    const interval = window.setInterval(() => void reload(), STATUS_POLL_MS);
    // Coming back to the tab re-reads the status, so a finished deploy or a
    // push made elsewhere shows up without waiting for the next poll. Cheap:
    // the server still throttles the actual `git fetch`.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [reload]);

  useEffect(() => subscribe((event) => {
    if (event.kind === 'websocket_reconnected') {
      void reload();
    }
  }), [subscribe, reload]);

  const job = status?.job;
  const isUpdating = job?.state === 'running' || job?.state === 'restarting';
  const updateAvailable = Boolean(status?.supported && status.availableMode);
  const reloadAvailable = !isUpdating && isDifferentBuildCommit(status?.builtCommit, BUILD_INFO.commit);

  // Follow an active update job even after the modal closes so the reload
  // prompt appears promptly once the restarted server comes back.
  useEffect(() => {
    if (!isUpdating) return;
    const interval = window.setInterval(() => void reload(), JOB_POLL_MS);
    return () => window.clearInterval(interval);
  }, [isUpdating, reload]);

  return {
    status,
    updateAvailable,
    deployConfigured: Boolean(status?.deployConfigured),
    isUpdating,
    reloadAvailable,
    isChecking,
    checkNow,
    reload,
  };
}
