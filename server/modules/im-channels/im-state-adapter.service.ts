/**
 * Thin `chat` SDK `StateAdapter` backed by `im.db`'s `im_sdk_state` table.
 *
 * Scopes every key by `connectionId` so multiple IM connections share `im.db`
 * safely without cross-connection state collisions. Does NOT own business
 * durability (which belongs to `im_inbox` and `im_outbox`).
 *
 * Consumers: `im-connection-manager.service.ts` and unit tests.
 */

import { randomUUID } from 'node:crypto';

import type { Lock, QueueEntry, StateAdapter } from 'chat';

import type { ImDatabaseService } from './im-database.service.js';

/**
 * SQLite-backed `StateAdapter` implementation scoped to one IM connection.
 * Consumers: `im-connection-manager.service.ts`.
 */
export class SqliteImStateAdapter implements StateAdapter {
  private readonly db: ImDatabaseService;
  private readonly namespacePrefix: string;

  constructor(db: ImDatabaseService, connectionId: string) {
    this.db = db;
    this.namespacePrefix = `conn:${connectionId}`;
  }

  private ns(kind: string): string {
    return `${this.namespacePrefix}:${kind}`;
  }

  async connect(): Promise<void> {
    // Lifecycle owned by ImDatabaseService.
  }

  async disconnect(): Promise<void> {
    // Lifecycle owned by ImDatabaseService.
  }

  async subscribe(threadId: string): Promise<void> {
    this.db.sdkStateSet(this.ns('sub'), threadId, '1', null);
  }

  async unsubscribe(threadId: string): Promise<void> {
    this.db.sdkStateDelete(this.ns('sub'), threadId);
  }

  async isSubscribed(threadId: string): Promise<boolean> {
    return this.db.sdkStateGet(this.ns('sub'), threadId) === '1';
  }

  async acquireLock(threadId: string, ttlMs: number): Promise<Lock | null> {
    const token = randomUUID();
    const expiresAt = Date.now() + Math.max(1, ttlMs);
    const lock: Lock = { threadId, token, expiresAt };
    const acquired = this.db.sdkStateSetIfNotExists(
      this.ns('lock'),
      threadId,
      JSON.stringify(lock),
      expiresAt,
    );
    return acquired ? lock : null;
  }

  async releaseLock(lock: Lock): Promise<void> {
    const raw = this.db.sdkStateGet(this.ns('lock'), lock.threadId);
    if (!raw) {
      return;
    }
    try {
      const current = JSON.parse(raw) as Lock;
      if (current.token === lock.token) {
        this.db.sdkStateDelete(this.ns('lock'), lock.threadId);
      }
    } catch (error) {
      console.warn('[IM] Cannot read lock during release', this.namespacePrefix, error instanceof Error ? error.name : 'unknown');
      this.db.sdkStateDelete(this.ns('lock'), lock.threadId);
    }
  }

  async extendLock(lock: Lock, ttlMs: number): Promise<boolean> {
    const raw = this.db.sdkStateGet(this.ns('lock'), lock.threadId);
    if (!raw) {
      return false;
    }
    try {
      const current = JSON.parse(raw) as Lock;
      if (current.token !== lock.token) {
        return false;
      }
      const nextExpiresAt = Date.now() + Math.max(1, ttlMs);
      const updated: Lock = { ...current, expiresAt: nextExpiresAt };
      this.db.sdkStateSet(this.ns('lock'), lock.threadId, JSON.stringify(updated), nextExpiresAt);
      return true;
    } catch (error) {
      console.warn('[IM] Could not renew lock', this.namespacePrefix, error instanceof Error ? error.name : 'unknown');
      return false;
    }
  }

  async forceReleaseLock(threadId: string): Promise<void> {
    this.db.sdkStateDelete(this.ns('lock'), threadId);
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const raw = this.db.sdkStateGet(this.ns('kv'), key);
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch (error) {
      console.warn('[IM] Invalid cached SDK state', this.namespacePrefix, error instanceof Error ? error.name : 'unknown');
      return null;
    }
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    const expiresAt = typeof ttlMs === 'number' && ttlMs > 0 ? Date.now() + ttlMs : null;
    this.db.sdkStateSet(this.ns('kv'), key, JSON.stringify(value), expiresAt);
  }

  async setIfNotExists(key: string, value: unknown, ttlMs?: number): Promise<boolean> {
    const expiresAt = typeof ttlMs === 'number' && ttlMs > 0 ? Date.now() + ttlMs : null;
    return this.db.sdkStateSetIfNotExists(this.ns('kv'), key, JSON.stringify(value), expiresAt);
  }

  async delete(key: string): Promise<void> {
    this.db.sdkStateDelete(this.ns('kv'), key);
  }

  async appendToList(
    key: string,
    value: unknown,
    options?: { maxLength?: number; ttlMs?: number },
  ): Promise<void> {
    const current = await this.getList<unknown>(key);
    current.push(value);
    const trimmed = typeof options?.maxLength === 'number' && options.maxLength > 0 && current.length > options.maxLength
      ? current.slice(current.length - options.maxLength)
      : current;
    const expiresAt = typeof options?.ttlMs === 'number' && options.ttlMs > 0
      ? Date.now() + options.ttlMs
      : null;
    this.db.sdkStateSet(this.ns('list'), key, JSON.stringify(trimmed), expiresAt);
  }

  async getList<T = unknown>(key: string): Promise<T[]> {
    const raw = this.db.sdkStateGet(this.ns('list'), key);
    if (!raw) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch (error) {
      console.warn('[IM] Invalid cached list', this.namespacePrefix, error instanceof Error ? error.name : 'unknown');
      return [];
    }
  }

  async enqueue(threadId: string, entry: QueueEntry, maxSize: number): Promise<number> {
    const current = await this.getQueue(threadId);
    current.push(entry);
    const bounded = maxSize > 0 && current.length > maxSize
      ? current.slice(current.length - maxSize)
      : current;
    this.db.sdkStateSet(this.ns('queue'), threadId, JSON.stringify(bounded), null);
    return bounded.length;
  }

  async dequeue(threadId: string): Promise<QueueEntry | null> {
    const current = await this.getQueue(threadId);
    if (current.length === 0) {
      return null;
    }
    const next = current.shift() ?? null;
    if (current.length === 0) {
      this.db.sdkStateDelete(this.ns('queue'), threadId);
    } else {
      this.db.sdkStateSet(this.ns('queue'), threadId, JSON.stringify(current), null);
    }
    return next;
  }

  async queueDepth(threadId: string): Promise<number> {
    return (await this.getQueue(threadId)).length;
  }

  async setMax(key: string, value: number, ttlMs?: number): Promise<void> {
    const existing = await this.get<number>(key);
    const next = typeof existing === 'number' && existing > value ? existing : value;
    await this.set(key, next, ttlMs);
  }

  private async getQueue(threadId: string): Promise<QueueEntry[]> {
    const raw = this.db.sdkStateGet(this.ns('queue'), threadId);
    if (!raw) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as QueueEntry[]) : [];
    } catch (error) {
      console.warn('[IM] Invalid cached queue', this.namespacePrefix, error instanceof Error ? error.name : 'unknown');
      return [];
    }
  }
}
