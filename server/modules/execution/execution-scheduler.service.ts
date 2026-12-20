type QueuedJob = {
  id: string;
  taskId: string;
  provider: string;
  run: () => Promise<void>;
  onStarted?: () => void;
};

/** In-memory FIFO scheduler enforcing global and per-provider capacity limits. */
export class ExecutionScheduler {
  private readonly queue: QueuedJob[] = [];
  private readonly activeById = new Map<string, { taskId: string; provider: string }>();
  private readonly activeCountByProvider = new Map<string, number>();

  constructor(private readonly globalLimit: () => number, private readonly capacity: (provider: string) => number | null) {}

  /** Enqueues a job and returns its 0-based queue position (0 means started immediately). */
  enqueue(job: QueuedJob): number {
    this.queue.push(job);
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
  getProviderStats(provider: string): { maxConcurrency: number | null; active: number; queued: number } {
    return {
      maxConcurrency: this.capacity(provider),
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
    if (this.activeById.size >= this.globalLimit()) return false;
    const providerLimit = this.capacity(job.provider) ?? Infinity;
    return (this.activeCountByProvider.get(job.provider) ?? 0) < providerLimit;
  }

  drain(): void {
    let idx = 0;
    while (idx < this.queue.length) {
      const job = this.queue[idx];
      if (!this.canStart(job)) {
        idx += 1;
        continue;
      }
      this.queue.splice(idx, 1);
      this.activeById.set(job.id, { taskId: job.taskId, provider: job.provider });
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
