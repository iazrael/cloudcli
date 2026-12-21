import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';
import { notifySessionInvalidated } from '@/modules/providers/services/sessions.service.js';
import { broadcastSessionRemoved } from '@/modules/websocket/index.js';

/**
 * Auto-archive configuration options.
 * Used by provider.routes and sessionsAutoArchiveService.
 */
export type SessionsAutoArchiveSettings = {
  enabled: boolean;
  retentionDays: number;
};

/**
 * Fallback defaults when configuration has not been set.
 * Used by sessionsAutoArchiveService and its unit tests.
 */
export const DEFAULT_AUTO_ARCHIVE_SETTINGS: SessionsAutoArchiveSettings = {
  enabled: false,
  retentionDays: 1,
};

const CONFIG_KEY = 'sessions_auto_archive_settings';
const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let initialRunTimer: ReturnType<typeof setTimeout> | null = null;
let isArchiveRunning = false;

/**
 * Calculates the cutoff ISO string as a rolling window: exactly
 * retentionDays × 24h before `now`. A session is archived only when its last
 * activity is older than that full duration, regardless of calendar boundaries.
 * Used by sessionsAutoArchiveService and unit tests.
 */
export function calculateCutoffDate(retentionDays: number, now = new Date()): string {
  const safeDays = Math.max(1, Math.floor(retentionDays));
  return new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Service managing automatic archiving of historical sessions.
 * Used by server/index.ts (scheduler lifecycle) and provider.routes.ts (settings & manual trigger).
 */
export const sessionsAutoArchiveService = {
  getSettings(): SessionsAutoArchiveSettings {
    const raw = appConfigDb.get(CONFIG_KEY);
    if (!raw) {
      return { ...DEFAULT_AUTO_ARCHIVE_SETTINGS };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<SessionsAutoArchiveSettings>;
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_AUTO_ARCHIVE_SETTINGS.enabled,
        retentionDays:
          typeof parsed.retentionDays === 'number' && parsed.retentionDays >= 1
            ? Math.floor(parsed.retentionDays)
            : DEFAULT_AUTO_ARCHIVE_SETTINGS.retentionDays,
      };
    } catch {
      return { ...DEFAULT_AUTO_ARCHIVE_SETTINGS };
    }
  },

  updateSettings(partial: Partial<SessionsAutoArchiveSettings>): SessionsAutoArchiveSettings {
    const current = this.getSettings();
    const next: SessionsAutoArchiveSettings = {
      enabled: typeof partial.enabled === 'boolean' ? partial.enabled : current.enabled,
      retentionDays:
        typeof partial.retentionDays === 'number' && partial.retentionDays >= 1
          ? Math.floor(partial.retentionDays)
          : current.retentionDays,
    };

    appConfigDb.set(CONFIG_KEY, JSON.stringify(next));
    return next;
  },


  /**
   * Executes the archive operation using current or provided retention setting.
   * Prevents concurrent runs.
   */
  async runAutoArchive(retentionDaysOverride?: number): Promise<{ archivedCount: number; cutoff: string }> {
    if (isArchiveRunning) {
      return { archivedCount: 0, cutoff: new Date().toISOString() };
    }

    isArchiveRunning = true;
    try {
      const settings = this.getSettings();
      const days = retentionDaysOverride ?? settings.retentionDays;
      const cutoff = calculateCutoffDate(days);

      // The sessions that still have work are skipped: archiving them away
      // would leave that work running against a conversation nobody sees.
      // The admission closes before the check, so no run starts in between
      // the check and the action.
      const candidates = sessionsDb.listSessionsOlderThanCutoff(cutoff);
      const archivedSessionIds: string[] = [];
      for (const sessionId of candidates) {
        providerRuntimeService.closeSessionAdmission(sessionId);
        try {
          if (providerRuntimeService.hasSessionWork(sessionId)) {
            continue;
          }
          // An idle resident process is closed with the conversation.
          providerRuntimeService.releaseSession(sessionId);
          const newlyArchived = sessionsDb.archiveSessionsByIds([sessionId]);
          for (const archivedId of newlyArchived) {
            notifySessionInvalidated(archivedId, 'archived');
          }
          archivedSessionIds.push(...newlyArchived);
        } finally {
          // An archived conversation can be restored, so its admission opens
          // again.
          providerRuntimeService.openSessionAdmission(sessionId);
        }
      }
      if (archivedSessionIds.length < candidates.length) {
        console.log(
          `[SessionsAutoArchive] Skipped ${candidates.length - archivedSessionIds.length} session(s) with work in flight`,
        );
      }
      if (archivedSessionIds.length > 0) {
        console.log(`[SessionsAutoArchive] Archived ${archivedSessionIds.length} session(s) older than ${cutoff}`);
        // Manual runs and the hourly scheduler both land here, so every path
        // that empties the sidebar tells connected clients at once instead of
        // leaving them stale until a full refetch.
        broadcastSessionRemoved(archivedSessionIds);
      }
      return { archivedCount: archivedSessionIds.length, cutoff };
    } finally {
      isArchiveRunning = false;
    }
  },

  /**
   * Starts the background interval scheduler.
   */
  startScheduler(intervalMs = DEFAULT_CHECK_INTERVAL_MS): void {
    if (schedulerTimer) {
      return;
    }

    const checkAndRun = async () => {
      try {
        const settings = this.getSettings();
        if (!settings.enabled) {
          return;
        }
        await this.runAutoArchive();
      } catch (error) {
        console.error('[SessionsAutoArchive] Scheduled check error:', error);
      }
    };

    // Run after a short delay on server startup
    initialRunTimer = setTimeout(() => {
      initialRunTimer = null;
      void checkAndRun();
    }, 10_000);

    schedulerTimer = setInterval(() => {
      void checkAndRun();
    }, intervalMs);

    if (schedulerTimer.unref) {
      schedulerTimer.unref();
    }
    if (initialRunTimer.unref) {
      initialRunTimer.unref();
    }
  },

  /**
   * Stops the background interval scheduler.
   */
  stopScheduler(): void {
    if (initialRunTimer) {
      clearTimeout(initialRunTimer);
      initialRunTimer = null;
    }
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  },
};
