import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { SystemUpdateController, SystemUpdateStatus } from '@/shared/types';

/** Matches the server's fetch throttle (25 min), so each poll sees fresh refs. */
const STATUS_POLL_MS = 30 * 60 * 1000;

/**
 * Used by the sidebar module (update banner + version modal) to learn whether
 * this git checkout can pull new commits or rebuild past its running build.
 * Polls `/api/system/update/status`; `reload` lets the version modal poll
 * faster while an update job runs. Installs that cannot update themselves
 * report `supported: false`, and nothing here is offered for them.
 */
export function useSystemUpdate(): SystemUpdateController {
  // Latest server answer; kept on a failed request so a restarting server does
  // not make the job progress vanish mid-update.
  const [status, setStatus] = useState<SystemUpdateStatus | null>(null);
  // A user-requested check forces a `git fetch`, which can take seconds; the
  // flag disables the button meanwhile.
  const [isChecking, setIsChecking] = useState(false);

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
    void reload();
    const interval = setInterval(() => void reload(), STATUS_POLL_MS);
    // Coming back to the tab re-reads the status, so a push made elsewhere (or
    // a commit made here) shows up without waiting for the next poll. Cheap:
    // the server still throttles the actual `git fetch`.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [reload]);

  const job = status?.job;
  const isUpdating = job?.state === 'running' || job?.state === 'restarting';
  const updateAvailable = Boolean(status?.supported && status.availableMode);

  return { status, updateAvailable, deployConfigured: Boolean(status?.deployConfigured), isUpdating, isChecking, checkNow, reload };
}
