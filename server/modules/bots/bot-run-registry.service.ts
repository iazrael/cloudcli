/**
 * Process-local single-flight mutual exclusion lock and FIFO queue per `botId`.
 *
 * V1 enforces at most one active turn per Bot across all entry channels
 * (manual interactive chat, scheduled jobs including `new`-mode sessions,
 * and execution callback deliveries) so concurrent runs never corrupt the
 * Bot's fixed-size L1 `working_state_json`.
 *
 * - `tryAcquire`: non-blocking single-flight admission (rejects/skips immediately
 *   when the Bot is already busy or has queued exclusive work).
 * - `runExclusive`: FIFO queued mutual exclusion per `botId` while allowing
 *   distinct `botId`s to execute concurrently.
 *
 * Consumers: `bots-runtime.service.ts`, `server/index.ts`, and Batch 2a tests.
 */

import { randomUUID } from 'node:crypto';

import type { BotRunSource } from '@/shared/types.js';

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAX_LEASE_MS = 2 * 60 * 60_000;

function readPositiveEnvMs(envName: string, fallback: number): number {
    const raw = process.env[envName];
    if (!raw) {
        return fallback;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export type ActiveBotRun = {
    botId: string;
    sessionId: string;
    runToken: string;
    source: BotRunSource;
    startedAt: number;
    lastActivityAt: number;
    expiresAt: number;
};

export type BotRunLease = {
    readonly botId: string;
    readonly sessionId: string;
    readonly runToken: string;
    readonly source: BotRunSource;
    updateSessionId(sessionId: string): void;
    heartbeat(): void;
    release(): void;
};

export type BotLeaseExpiredReason = 'idle_timeout' | 'max_lease';

export type BotRunRegistryOptions = {
    idleTimeoutMs?: number;
    maxLeaseMs?: number;
    onLeaseExpired?: (run: ActiveBotRun, reason: BotLeaseExpiredReason) => void;
};

export type BotRunRegistry = {
    tryAcquire(
        botId: string,
        input: { sessionId: string; source: BotRunSource },
    ): BotRunLease | null;
    runExclusive<T>(
        botId: string,
        input: { sessionId: string; source: BotRunSource },
        task: (lease: BotRunLease) => Promise<T> | T,
    ): Promise<T>;
    heartbeat(botId: string, runToken: string): void;
    getActiveRun(botId: string): ActiveBotRun | null;
    isBotRunning(botId: string): boolean;
    getQueueDepth(botId: string): number;
    onReleased(listener: (botId: string) => void): () => void;
    onLeaseExpired(listener: (run: ActiveBotRun, reason: BotLeaseExpiredReason) => void): () => void;
    clearAll(): void;
};

type QueuedBotWaiter = {
    input: { sessionId: string; source: BotRunSource };
    resolve: (lease: BotRunLease) => void;
};

/**
 * Creates an isolated per-Bot single-flight registry (exported factory for tests).
 */
export function createBotRunRegistry(options: BotRunRegistryOptions = {}): BotRunRegistry {
    const idleTimeoutMs = Math.max(
        1,
        options.idleTimeoutMs ?? readPositiveEnvMs('CLOUDCLI_BOT_LEASE_IDLE_MS', DEFAULT_IDLE_TIMEOUT_MS),
    );
    const maxLeaseMs = Math.max(
        1,
        options.maxLeaseMs ?? readPositiveEnvMs('CLOUDCLI_BOT_LEASE_MAX_MS', DEFAULT_MAX_LEASE_MS),
    );
    const activeByBotId = new Map<string, ActiveBotRun>();
    const timersByBotId = new Map<string, ReturnType<typeof setTimeout>>();
    const waitQueuesByBotId = new Map<string, QueuedBotWaiter[]>();
    const releaseListeners = new Set<(botId: string) => void>();
    const leaseExpiredListeners = new Set<(run: ActiveBotRun, reason: BotLeaseExpiredReason) => void>();
    if (options.onLeaseExpired) {
        leaseExpiredListeners.add(options.onLeaseExpired);
    }

    const clearTimer = (botId: string): void => {
        const timer = timersByBotId.get(botId);
        if (timer) {
            clearTimeout(timer);
            timersByBotId.delete(botId);
        }
    };

    const notifyReleased = (botId: string): void => {
        for (const listener of releaseListeners) {
            try {
                listener(botId);
            } catch (error) {
                console.warn('[BotRunRegistry] Release listener failed:', error);
            }
        }
    };

    const notifyLeaseExpired = (run: ActiveBotRun, reason: BotLeaseExpiredReason): void => {
        const snapshot: ActiveBotRun = { ...run };
        for (const listener of leaseExpiredListeners) {
            try {
                listener(snapshot, reason);
            } catch (error) {
                console.warn('[BotRunRegistry] Lease-expired listener failed:', error);
            }
        }
    };

    const createLease = (
        botId: string,
        input: { sessionId: string; source: BotRunSource },
    ): BotRunLease => {
        const now = Date.now();
        const runToken = randomUUID();
        const hardDeadline = now + maxLeaseMs;
        const entry: ActiveBotRun = {
            botId,
            sessionId: input.sessionId,
            runToken,
            source: input.source,
            startedAt: now,
            lastActivityAt: now,
            expiresAt: Math.min(now + idleTimeoutMs, hardDeadline),
        };
        activeByBotId.set(botId, entry);

        let released = false;

        const scheduleWatchdog = (): void => {
            clearTimer(botId);
            if (released) {
                return;
            }
            const currentNow = Date.now();
            const delayMs = Math.max(0, entry.expiresAt - currentNow);
            const reason: BotLeaseExpiredReason = entry.expiresAt >= hardDeadline ? 'max_lease' : 'idle_timeout';
            const timer = setTimeout(() => {
                timersByBotId.delete(botId);
                const current = activeByBotId.get(botId);
                if (released || current?.runToken !== runToken) {
                    return;
                }
                const expiredSnapshot: ActiveBotRun = { ...entry };
                console.error('[BotRunRegistry] Force-releasing expired Bot run lease:', {
                    botId,
                    sessionId: entry.sessionId,
                    source: entry.source,
                    reason,
                    startedAt: entry.startedAt,
                    lastActivityAt: entry.lastActivityAt,
                    expiresAt: entry.expiresAt,
                });
                releaseInternal();
                notifyLeaseExpired(expiredSnapshot, reason);
            }, delayMs);
            timer.unref?.();
            timersByBotId.set(botId, timer);
        };

        const releaseInternal = (): void => {
            if (released) {
                return;
            }
            released = true;
            clearTimer(botId);
            const current = activeByBotId.get(botId);
            if (current?.runToken !== runToken) {
                return;
            }
            // Direct synchronous handoff to the next FIFO waiter leaves zero
            // empty-slot microtask window where `tryAcquire` could cut in line.
            const queue = waitQueuesByBotId.get(botId);
            const next = queue?.shift();
            if (queue && queue.length === 0) {
                waitQueuesByBotId.delete(botId);
            }
            if (next) {
                const nextLease = createLease(botId, next.input);
                next.resolve(nextLease);
                return;
            }
            activeByBotId.delete(botId);
            notifyReleased(botId);
        };

        const heartbeatInternal = (): void => {
            if (released) {
                return;
            }
            const current = activeByBotId.get(botId);
            if (current?.runToken !== runToken) {
                return;
            }
            const currentNow = Date.now();
            entry.lastActivityAt = currentNow;
            entry.expiresAt = Math.min(currentNow + idleTimeoutMs, hardDeadline);
            scheduleWatchdog();
        };

        scheduleWatchdog();

        return {
            botId,
            get sessionId(): string {
                return entry.sessionId;
            },
            runToken,
            source: input.source,
            updateSessionId(nextSessionId: string): void {
                if (released) {
                    return;
                }
                const current = activeByBotId.get(botId);
                if (current?.runToken === runToken) {
                    entry.sessionId = nextSessionId;
                }
            },
            heartbeat: heartbeatInternal,
            release: releaseInternal,
        };
    };

    const acquireQueued = (
        botId: string,
        input: { sessionId: string; source: BotRunSource },
    ): Promise<BotRunLease> => {
        const existingQueue = waitQueuesByBotId.get(botId);
        if (!activeByBotId.has(botId) && (!existingQueue || existingQueue.length === 0)) {
            return Promise.resolve(createLease(botId, input));
        }

        return new Promise<BotRunLease>((resolve) => {
            const queue = waitQueuesByBotId.get(botId);
            if (queue) {
                queue.push({ input, resolve });
            } else {
                waitQueuesByBotId.set(botId, [{ input, resolve }]);
            }
        });
    };

    return {
        tryAcquire(botId, input) {
            const queue = waitQueuesByBotId.get(botId);
            if (activeByBotId.has(botId) || (queue && queue.length > 0)) {
                return null;
            }
            return createLease(botId, input);
        },

        async runExclusive<T>(
            botId: string,
            input: { sessionId: string; source: BotRunSource },
            task: (lease: BotRunLease) => Promise<T> | T,
        ): Promise<T> {
            const lease = await acquireQueued(botId, input);
            try {
                return await task(lease);
            } finally {
                lease.release();
            }
        },

        heartbeat(botId, runToken) {
            const current = activeByBotId.get(botId);
            if (!current || current.runToken !== runToken) {
                return;
            }
            const currentNow = Date.now();
            const hardDeadline = current.startedAt + maxLeaseMs;
            current.lastActivityAt = currentNow;
            current.expiresAt = Math.min(currentNow + idleTimeoutMs, hardDeadline);
            clearTimer(botId);
            const delayMs = Math.max(0, current.expiresAt - currentNow);
            const reason: BotLeaseExpiredReason = current.expiresAt >= hardDeadline ? 'max_lease' : 'idle_timeout';
            const timer = setTimeout(() => {
                timersByBotId.delete(botId);
                const latest = activeByBotId.get(botId);
                if (!latest || latest.runToken !== runToken) {
                    return;
                }
                const expiredSnapshot: ActiveBotRun = { ...latest };
                console.error('[BotRunRegistry] Force-releasing expired Bot run lease:', {
                    botId,
                    sessionId: latest.sessionId,
                    source: latest.source,
                    reason,
                    startedAt: latest.startedAt,
                    lastActivityAt: latest.lastActivityAt,
                    expiresAt: latest.expiresAt,
                });
                const queue = waitQueuesByBotId.get(botId);
                const next = queue?.shift();
                if (queue && queue.length === 0) {
                    waitQueuesByBotId.delete(botId);
                }
                if (next) {
                    next.resolve(createLease(botId, next.input));
                } else {
                    activeByBotId.delete(botId);
                    notifyReleased(botId);
                }
                notifyLeaseExpired(expiredSnapshot, reason);
            }, delayMs);
            timer.unref?.();
            timersByBotId.set(botId, timer);
        },

        getActiveRun(botId) {
            const active = activeByBotId.get(botId);
            return active ? { ...active } : null;
        },

        isBotRunning(botId) {
            return activeByBotId.has(botId);
        },

        getQueueDepth(botId) {
            return waitQueuesByBotId.get(botId)?.length ?? 0;
        },

        onReleased(listener) {
            releaseListeners.add(listener);
            return () => {
                releaseListeners.delete(listener);
            };
        },

        onLeaseExpired(listener) {
            leaseExpiredListeners.add(listener);
            return () => {
                leaseExpiredListeners.delete(listener);
            };
        },

        clearAll() {
            for (const timer of timersByBotId.values()) {
                clearTimeout(timer);
            }
            timersByBotId.clear();
            activeByBotId.clear();
            const pending = [...waitQueuesByBotId.entries()];
            waitQueuesByBotId.clear();
            for (const [botId, queue] of pending) {
                for (const waiter of queue) {
                    waiter.resolve(createLease(botId, waiter.input));
                }
                clearTimer(botId);
                activeByBotId.delete(botId);
            }
        },
    };
}

export const botRunRegistry = createBotRunRegistry();
