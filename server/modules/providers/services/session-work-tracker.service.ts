import type { SessionWork } from '@/shared/types.js';
import { sessionsDb, sessionWorkDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

/** How often work that no event announced is looked for. */
const RECONCILE_INTERVAL_MS = 2_000;

/**
 * Sessions whose work ends with this process. A session busy in the user's own
 * Claude CLI is not listed: that process survives a server restart.
 *
 * Only a run is certain: its start and end pass through the registry, so it is
 * recorded the moment either happens. Background work and the engine's own
 * turns can end without an event, and a crash before the next look at them
 * leaves their record open although they finished.
 */
function listWork(): SessionWork[] {
  const runningIds = new Set(chatRunRegistry.listRunningRuns().map((run) => run.sessionId));
  const sessionIds = new Set(runningIds);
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
  return [...sessionIds].sort().map((sessionId) => ({ sessionId, certain: runningIds.has(sessionId) }));
}

/**
 * Marks the sessions the previous server process was killed in the middle of,
 * then keeps recording which ones this process is working on. Their history
 * shows a notice where the work stopped (`sessions.service.ts`); without it a
 * session killed with the server looks like it stopped by itself.
 *
 * The record is written on the event that starts or ends work, so a reply that
 * finished just before a crash is not reported as interrupted. The timer only
 * finds work that changed without an event.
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
      const work = listWork();
      const next = JSON.stringify(work);
      if (next === recorded) {
        return;
      }
      sessionWorkDb.setOpenWork(work);
      recorded = next;
    } catch (error) {
      console.error('[SessionWork] Could not record the working sessions:', error);
    }
  };

  chatRunRegistry.setWorkChangeListener(record);
  const timer = setInterval(record, RECONCILE_INTERVAL_MS);
  timer.unref();
  return {
    stop: () => {
      chatRunRegistry.setWorkChangeListener(null);
      clearInterval(timer);
      record();
    },
  };
}
