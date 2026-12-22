import path from 'node:path';

import { protocolClient } from './zcode-protocol.client.js';

const IDLE_MS = 30 * 60_000;
const CHECK_MS = 5 * 60_000;

type Resident = {
  directory: string;
  appId: string;
  lastActivity: number;
  archived: boolean;
};

/** Tracks the ZCode runtime's subscriptions across turns and fork operations. */
export class ZCodeIdleSessions {
  private readonly residents = new Map<string, Resident>();
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private opening = 0;

  constructor(
    private readonly busy: (id: string, appId: string) => boolean,
    private readonly onReleased: (id: string) => void,
  ) {}

  // The engine resolves a resumed session's real workspace. Until it replies,
  // no directory can safely be assumed disjoint from the new operation.
  async beginOpen(): Promise<void> {
    this.opening++;
    await this.pending;
  }

  endOpen(): void {
    this.opening--;
  }

  track(id: string, directory: string, appId?: string): void {
    this.residents.set(id, {
      directory: path.isAbsolute(directory) ? path.resolve(directory) : '',
      appId: appId ?? this.residents.get(id)?.appId ?? id,
      lastActivity: Date.now(),
      archived: false,
    });
    this.timer ??= setInterval(() => void this.sweep(), CHECK_MS).unref();
  }

  touch(id: string): void {
    const resident = this.residents.get(id);
    if (resident) resident.lastActivity = Date.now();
  }

  forget(id?: string): void {
    for (const key of id ? [id] : this.residents.keys()) {
      if (this.residents.delete(key)) this.onReleased(key);
    }
    if (!this.residents.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  archive(appId: string): Promise<void> {
    for (const resident of this.residents.values()) {
      if (resident.appId === appId) {
        resident.archived = true;
        return this.sweep();
      }
    }
    return Promise.resolve();
  }

  sweep(): Promise<void> {
    this.pending ??= this.checkDirectories().catch((error) => {
      console.warn('[ZCodeRuntime] Idle session check failed:', error);
    }).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async checkDirectories(): Promise<void> {
    const directories = new Set(Array.from(this.residents.values(), (entry) => entry.directory));
    if (directories.has('')) return;
    for (const directory of directories) {
      if (this.opening) return;
      if (directory === path.parse(directory).root) continue;
      let present = false;
      let blocked = false;
      for (const [id, entry] of this.residents) {
        const relative = path.relative(directory, entry.directory);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
        if (!relative) present = true;
        if (this.busy(id, entry.appId)) {
          this.touch(id);
          blocked = true;
        } else if (!entry.archived && Date.now() - entry.lastActivity < IDLE_MS) {
          blocked = true;
        }
      }
      if (!present || blocked) continue;

      // The engine checks its own work and queued commands atomically at
      // admission. A busy directory returns no released ids. Never force-close.
      try {
        // A router timeout only drops the callback. The engine would still be
        // deactivating sessions, so wait for its reply or transport failure.
        const result = await protocolClient.sendRequest<{ released: unknown }>(
          'session/releaseUnderDirectory', { directory }, 0,
        );
        if (!Array.isArray(result?.released) || !result.released.every((id) => typeof id === 'string' && id)) {
          throw new Error('Invalid session/releaseUnderDirectory response');
        }
        for (const id of result.released) this.forget(id);
      } catch (error) {
        console.warn('[ZCodeRuntime] Directory release failed, will retry:', directory, error);
      }
    }
  }
}
