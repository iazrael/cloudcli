/**
 * Non-preemptive transactional outbox dispatcher for `execution_callbacks`.
 *
 * Batches ready callbacks per coordinator session after a short debounce
 * window, refuses to preempt any busy coordinator session, transitions rows
 * through `pending -> claimed -> sending -> delivered` (or `needs_review` if
 * delivery outcome is unknown after a crash), and delivers structured plain
 * text via `runDetachedChatTurn` so all six engines work uniformly.
 *
 * Consumers: `execution.module.ts`.
 */

import { randomUUID } from 'node:crypto';

import { executionsDb } from '@/modules/database/index.js';
import type { ExecutionCallbackRow } from '@/shared/types.js';

const DEFAULT_DEBOUNCE_MS = 2_000;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;

type CallbackDispatcherDependencies = {
  isCoordinatorBusy(sessionId: string): boolean;
  isCoordinatorArchivedOrMissing(sessionId: string): boolean;
  deliverMessage(input: {
    coordinatorSessionId: string;
    userId: number | null;
    content: string;
  }): Promise<{ started: boolean; busy?: boolean; error: string | null }>;
  getCoordinatorUserId(sessionId: string): number | null;
  debounceMs?: number;
  leaseMs?: number;
  pollIntervalMs?: number;
};

function formatCallbackDigest(rows: ExecutionCallbackRow[]): string {
  const payloads = rows.map((row) => {
    try {
      return JSON.parse(row.payload_json) as Record<string, unknown>;
    } catch (error) {
      console.warn('[Execution] Invalid stored callback payload', error instanceof Error ? error.name : 'unknown');
      return { raw: row.payload_json };
    }
  });
  return [
    `[CloudCLI Execution Callback] ${payloads.length} 条编排任务事件已就绪：`,
    '```json',
    JSON.stringify(payloads.length === 1 ? payloads[0] : payloads, null, 2),
    '```',
    '请根据上述客观结果决定下一步操作（审阅、返工 `task_continue`、受控合并 `task_merge` 或清理 `task_cleanup`）。',
  ].join('\n');
}

/** Creates the non-preemptive callback outbox dispatcher. */
export function createExecutionCallbackDispatcher(dependencies: CallbackDispatcherDependencies) {
  const ownerId = `exec-cb-${randomUUID()}`;
  const debounceMs = dependencies.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const leaseMs = dependencies.leaseMs ?? DEFAULT_LEASE_MS;
  const pollIntervalMs = dependencies.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let timer: NodeJS.Timeout | null = null;
  const delivering = new Set<string>();

  const drainOnce = async (): Promise<number> => {
    const nowMs = Date.now();
    const debounceCutoffIso = new Date(nowMs - debounceMs).toISOString();
    const ready = executionsDb.listPendingCallbacksReady(nowMs, debounceCutoffIso);
    const coordinators = [...new Set(ready.map((row) => row.coordinator_session_id))];
    let deliveredCount = 0;
    await Promise.all(coordinators.map(async (coordinatorSessionId) => {
      if (delivering.has(coordinatorSessionId)) return;
      delivering.add(coordinatorSessionId);
      try {
        if (dependencies.isCoordinatorArchivedOrMissing(coordinatorSessionId)) {
          const staleIds = ready
            .filter((row) => row.coordinator_session_id === coordinatorSessionId)
            .map((row) => row.callback_id);
          executionsDb.updateCallbackStatus(staleIds, 'cancelled', {
            lastError: '总控会话已归档或不存在',
          });
          return;
        }
        if (dependencies.isCoordinatorBusy(coordinatorSessionId)) {
          return;
        }
        const claimed = executionsDb.claimPendingCallbacksForCoordinator(
          coordinatorSessionId,
          ownerId,
          Date.now() + leaseMs,
        );
        if (claimed.length === 0) return;

        const ids = claimed.map((row) => row.callback_id);
        const primaryId = ids[0];
        if (ids.length > 1) {
          executionsDb.updateCallbackStatus(ids.slice(1), 'claimed', {
            leaseOwner: ownerId,
            leaseExpiresAtMs: Date.now() + leaseMs,
            coalescedIntoId: primaryId,
          });
        }

        // Re-check right before entering `sending` to keep preemption zero.
        if (dependencies.isCoordinatorBusy(coordinatorSessionId)) {
          executionsDb.updateCallbackStatus(ids, 'pending', {
            leaseOwner: null,
            leaseExpiresAtMs: null,
          });
          return;
        }

        executionsDb.updateCallbackStatus(ids, 'sending', {
          leaseOwner: ownerId,
          leaseExpiresAtMs: Date.now() + leaseMs,
        });

        try {
          const content = formatCallbackDigest(claimed);
          const result = await dependencies.deliverMessage({
            coordinatorSessionId,
            userId: dependencies.getCoordinatorUserId(coordinatorSessionId),
            content,
          });
          if (result.busy) {
            executionsDb.updateCallbackStatus(ids, 'pending', {
              leaseOwner: null,
              leaseExpiresAtMs: null,
              lastError: result.error,
            });
            return;
          }
          if (!result.started) {
            executionsDb.updateCallbackStatus(ids, 'needs_review', {
              leaseOwner: null,
              leaseExpiresAtMs: null,
              lastError: result.error ?? '回投未启动',
            });
            return;
          }
          executionsDb.updateCallbackStatus(ids, result.error ? 'reply_failed' : 'delivered', {
            leaseOwner: null,
            leaseExpiresAtMs: null,
            lastError: result.error,
          });
          deliveredCount += ids.length;
        } catch (error) {
          executionsDb.updateCallbackStatus(ids, 'needs_review', {
            leaseOwner: null,
            leaseExpiresAtMs: null,
            lastError: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        delivering.delete(coordinatorSessionId);
      }
    }));
    return deliveredCount;
  };

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        void drainOnce().catch((error) => {
          console.error('[ExecutionCallbacks] Drain tick failed', error);
        });
      }, pollIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    nudge() {
      const nudgeTimer = setTimeout(() => {
        void drainOnce().catch((error) => {
          console.error('[ExecutionCallbacks] Nudge drain failed', error);
        });
      }, Math.min(debounceMs + 50, 2500));
      nudgeTimer.unref?.();
    },
    drainOnce,
  };
}
