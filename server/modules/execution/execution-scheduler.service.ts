/**
 * Tiered concurrency scheduler for execution workers.
 *
 * Separates lightweight shared-process engines (ZCode, OpenCode) from heavy
 * per-session engines (Claude, Codex, Antigravity) while also enforcing a
 * global concurrency ceiling.
 *
 * Consumers: `execution-kernel.service.ts`.
 */

export type ExecutionPoolKind = 'light' | 'heavy';

const LIGHT_PROVIDERS = new Set(['zcode', 'opencode']);

export function resolveProviderPool(provider: string): ExecutionPoolKind {
  return LIGHT_PROVIDERS.has(provider) ? 'light' : 'heavy';
}

export type SchedulerLimits = {
  lightPerProvider: number;
  heavyPerProvider: number;
  global: number;
};

type QueuedJob = {
  id: string;
  taskId: string;
  provider: string;
  pool: ExecutionPoolKind;
  run: () => Promise<void>;
  onStarted?: () => void;
};

/** In-memory FIFO scheduler enforcing global and per-provider tiered limits. */
export class ExecutionScheduler {
  private readonly queue: QueuedJob[] = [];
  private readonly activeById = new Map<string, { taskId: string; provider: string; pool: ExecutionPoolKind }>();
  private readonly activeCountByProvider = new Map<string, number>();

  constructor(private readonly getLimits: () => SchedulerLimits) {}

  /** Enqueues a job and returns its 0-based queue position (0 means started immediately). */
  enqueue(job: Omit<QueuedJob, 'pool'>): number {
    const queued: QueuedJob = { ...job, pool: resolveProviderPool(job.provider) };
    this.queue.push(queued);
    this.drain();
    const index = this.queue.findIndex((entry) => entry.id === job.id);
    return index === -1 ? 0 : index + 1;
  }

  /** Removes a job still waiting in the queue; returns true if removed before start. */
  cancelQueued(taskId: string): boolean {
    const index = this.queue.findIndex((entry) => entry.taskId === taskId);
    if (index === -1) return false;
    this.queue.splice(index, 1);
    return true;
  }

  /** Reports active and queued counts for one provider (used by `task_capabilities`). */
  getProviderStats(provider: string): { pool: ExecutionPoolKind; maxConcurrency: number; active: number; queued: number } {
    const limits = this.getLimits();
    const pool = resolveProviderPool(provider);
    const maxConcurrency = pool === 'light' ? limits.lightPerProvider : limits.heavyPerProvider;
    return {
      pool,
      maxConcurrency,
      active: this.activeCountByProvider.get(provider) ?? 0,
      queued: this.queue.filter((entry) => entry.provider === provider).length,
    };
  }

  /** Total active count across all providers. */
  get activeCount(): number {
    return this.activeById.size;
  }

  /** Total waiting count across all providers. */
  get queuedCount(): number {
    return this.queue.length;
  }

  private canStart(job: QueuedJob): boolean {
    const limits = this.getLimits();
    if (this.activeById.size >= limits.global) return false;
    const providerLimit = job.pool === 'light' ? limits.lightPerProvider : limits.heavyPerProvider;
    return (this.activeCountByProvider.get(job.provider) ?? 0) < providerLimit;
  }

  private drain(): void {
    let idx = 0;
    while (idx < this.queue.length) {
      const job = this.queue[idx];
      if (!this.canStart(job)) {
        idx += 1;
        continue;
      }
      this.queue.splice(idx, 1);
      this.activeById.set(job.id, { taskId: job.taskId, provider: job.provider, pool: job.pool });
      this.activeCountByProvider.set(job.provider, (this.activeCountByProvider.get(job.provider) ?? 0) + 1);
      job.onStarted?.();
      void Promise.resolve()
        .then(() => job.run())
        .catch((error) => {
          console.error(`[ExecutionScheduler] Job ${job.id} threw unexpectedly`, error);
        })
        .finally(() => {
          this.activeById.delete(job.id);
          const next = (this.activeCountByProvider.get(job.provider) ?? 1) - 1;
          if (next <= 0) this.activeCountByProvider.delete(job.provider);
          else this.activeCountByProvider.set(job.provider, next);
          this.drain();
        });
    }
  }
}
