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

export type ActiveBotRun = {
    botId: string;
    sessionId: string;
    runToken: string;
    source: BotRunSource;
    startedAt: number;
};

export type BotRunLease = {
    readonly botId: string;
    readonly sessionId: string;
    readonly runToken: string;
    readonly source: BotRunSource;
    updateSessionId(sessionId: string): void;
    release(): void;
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
    getActiveRun(botId: string): ActiveBotRun | null;
    isBotRunning(botId: string): boolean;
    getQueueDepth(botId: string): number;
    onReleased(listener: (botId: string) => void): () => void;
    clearAll(): void;
};

type QueuedBotWaiter = {
    input: { sessionId: string; source: BotRunSource };
    resolve: (lease: BotRunLease) => void;
};

/**
 * Creates an isolated per-Bot single-flight registry (exported factory for tests).
 */
export function createBotRunRegistry(): BotRunRegistry {
    const activeByBotId = new Map<string, ActiveBotRun>();
    const waitQueuesByBotId = new Map<string, QueuedBotWaiter[]>();
    const releaseListeners = new Set<(botId: string) => void>();

    const notifyReleased = (botId: string): void => {
        for (const listener of releaseListeners) {
            try {
                listener(botId);
            } catch (error) {
                console.warn('[BotRunRegistry] Release listener failed:', error);
            }
        }
    };

    const createLease = (
        botId: string,
        input: { sessionId: string; source: BotRunSource },
    ): BotRunLease => {
        const runToken = randomUUID();
        const entry: ActiveBotRun = {
            botId,
            sessionId: input.sessionId,
            runToken,
            source: input.source,
            startedAt: Date.now(),
        };
        activeByBotId.set(botId, entry);

        let released = false;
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
            release(): void {
                if (released) {
                    return;
                }
                released = true;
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
            },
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

        clearAll() {
            activeByBotId.clear();
            const pending = [...waitQueuesByBotId.entries()];
            waitQueuesByBotId.clear();
            for (const [botId, queue] of pending) {
                for (const waiter of queue) {
                    waiter.resolve(createLease(botId, waiter.input));
                }
                activeByBotId.delete(botId);
            }
        },
    };
}

export const botRunRegistry = createBotRunRegistry();
