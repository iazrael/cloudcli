import { sessionsDb, sessionWorkDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

/** A restart can miss work that started less than this long before it. */
const TRACK_INTERVAL_MS = 2_000;

/**
 * Sessions whose work ends with this process. A session busy in the user's own
 * Claude CLI is not listed: that process survives a server restart.
 */
function listWorkingSessionIds(): string[] {
  const sessionIds = new Set(chatRunRegistry.listRunningRuns().map((run) => run.sessionId));
  for (const { runtime } of providerRegistry.listProviders()) {
    for (const { sessionId } of runtime.listBackgroundWork?.() ?? []) {
      sessionIds.add(sessionId);
    }
    for (const { engineSessionId } of runtime.listEngineTurns?.() ?? []) {
      const session = sessionsDb.getSessionByProviderSessionId(engineSessionId);
      if (session) {
        sessionIds.add(session.session_id);
      }
    }
  }
  return [...sessionIds].sort();
}

/**
 * Marks the sessions the previous server process was killed in the middle of,
 * then keeps recording which ones this process is working on. Their history
 * shows a notice where the work stopped (`sessions.service.ts`); without it a
 * session killed with the server looks like it stopped by itself.
 *
 * Used by the server entrypoint, right after the database opens and before
 * anything can start work. Call `stop` before shutdown closes the engines, so
 * the work they lose stays on record.
 */
export function startSessionWorkTracking(): { stop: () => void } {
  try {
    const interrupted = sessionWorkDb.interruptOpenWork(new Date().toISOString());
    if (interrupted > 0) {
      console.warn(`[SessionWork] The last server stop interrupted work in ${interrupted} session(s)`);
    }
  } catch (error) {
    // Only the notices are lost, which must not keep the server from starting.
    console.error('[SessionWork] Could not mark the interrupted sessions:', error);
  }

  let recorded = '';
  const record = () => {
    try {
      const sessionIds = listWorkingSessionIds();
      const next = sessionIds.join('\n');
      if (next === recorded) {
        return;
      }
      sessionWorkDb.setOpenWork(sessionIds);
      recorded = next;
    } catch (error) {
      console.error('[SessionWork] Could not record the working sessions:', error);
    }
  };

  const timer = setInterval(record, TRACK_INTERVAL_MS);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      record();
    },
  };
}
