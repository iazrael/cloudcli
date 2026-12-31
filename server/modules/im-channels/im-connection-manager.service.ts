/**
 * Platform-neutral IM connection lifecycle manager.
 *
 * Guarantees:
 * - Serializes start/stop/reload operations per `connectionId` so old transports
 *   finish `stop()` before a replacement starts.
 * - Delegates all platform-specific transport construction, error formatting,
 *   and connectivity reporting semantics to `im-platform-registry.service.ts`.
 * - Enforces `installMode === 'npm'` (or explicit `CLOUDCLI_ENABLE_IM=1`) auto-connect
 *   guard so local `npm run dev` never steals production IM connections.
 *
 * Consumers: `server/modules/im-channels/` services and tests.
 */

import type { ImInboundEvent } from '@/shared/types.js';

import type { ImCredentialsService } from './im-credentials.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import {
  getImPlatformDriver,
  type ImOutboundEditInput,
  type ImOutboundSendInput,
  type ImOutboundSendResult,
  type ImPlatformDriverOverridesMap,
  type ImPlatformTransport,
  type ImReactionInput,
} from './im-platform-registry.service.js';

export type {
  ImOutboundEditInput,
  ImOutboundSendInput,
  ImOutboundSendResult,
  ImPlatformTransport,
  ImReactionInput,
};

/**
 * Determines whether external IM connections may auto-connect on server startup.
 * Local `npm run dev` (`installMode === 'git'`) stays opt-in via `CLOUDCLI_ENABLE_IM=1`
 * so development instances never steal production IM shards.
 *
 * Consumers: `im-connection-manager.service.ts` and unit tests.
 */
export function isImAutoConnectEnabled(installMode: 'git' | 'npm'): boolean {
  if (process.env.CLOUDCLI_DISABLE_IM === '1' || process.env.CLOUDCLI_DISABLE_IM === 'true') {
    return false;
  }
  if (process.env.NODE_ENV === 'test') {
    return false;
  }
  if (process.env.CLOUDCLI_SMOKE_DEV === '1') {
    return false;
  }
  if (process.env.CLOUDCLI_ENABLE_IM === '1' || process.env.CLOUDCLI_ENABLE_IM === 'true') {
    return true;
  }
  return installMode === 'npm';
}

/**
 * Creates the per-connection IM lifecycle manager.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImConnectionManager(dependencies: {
  db: ImDatabaseService;
  credentials: ImCredentialsService;
  installMode: 'git' | 'npm';
  driverOverrides?: ImPlatformDriverOverridesMap;
}) {
  let stopping = false;
  const activeTransports = new Map<string, ImPlatformTransport>();
  const lifecycleLocks = new Map<string, Promise<void>>();
  let inboundListener: ((event: ImInboundEvent) => ({ accepted: boolean; reason?: string } | void) | Promise<{ accepted: boolean; reason?: string } | void>) | null = null;
  let connectionStartedListener: ((connectionId: string) => void) | null = null;

  const runSerialized = async (connectionId: string, task: () => Promise<void>): Promise<void> => {
    const previous = lifecycleLocks.get(connectionId) ?? Promise.resolve();
    const next = previous.catch(() => {
      console.warn('[IM] Previous connection operation failed, continuing queue:', connectionId);
    }).then(task);
    lifecycleLocks.set(connectionId, next);
    try {
      await next;
    } finally {
      if (lifecycleLocks.get(connectionId) === next) {
        lifecycleLocks.delete(connectionId);
      }
    }
  };

  const stopTransportUnlocked = async (connectionId: string): Promise<void> => {
    const existing = activeTransports.get(connectionId);
    if (!existing) {
      return;
    }
    activeTransports.delete(connectionId);
    try {
      await existing.stop();
    } catch (error) {
      console.warn('[ImConnectionManager] Error stopping transport:', {
        connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const startConnection = async (connectionId: string): Promise<void> => {
    await runSerialized(connectionId, async () => {
      if (stopping) return;
      await stopTransportUnlocked(connectionId);
      if (stopping) return;
      const row = dependencies.db.getConnectionById(connectionId);
      if (!row || row.enabled !== 1) {
        if (row) {
          dependencies.db.setConnectionStatus(connectionId, 'disabled', null);
        }
        return;
      }

      const driver = getImPlatformDriver(row.platform);
      dependencies.db.setConnectionStatus(connectionId, 'connecting', null);
      try {
        if (!driver) {
          throw new Error('Unsupported IM platform.');
        }
        const onInbound = async (event: ImInboundEvent): Promise<{ accepted: boolean; reason?: string } | void> => {
          if (inboundListener) {
            return await inboundListener(event);
          } else if (driver.capabilities.inboundBackpressure === 'throw_to_retry') {
            throw new Error('IM receiver is not ready.');
          }
        };
        let transport: ImPlatformTransport | null = null;
        transport = await driver.createTransport({
          connection: row,
          credentials: dependencies.credentials,
          db: dependencies.db,
          onInbound,
          overrides: dependencies.driverOverrides?.[row.platform],
          onUnexpectedDisconnect: () => {
            // Run full transport shutdown asynchronously under the lifecycle lock so
            // adapter teardown releases active accounts and timers without blocking SDK callbacks.
            queueMicrotask(() => {
              void runSerialized(connectionId, async () => {
                if (activeTransports.get(connectionId) !== transport) return;
                await stopTransportUnlocked(connectionId);
              });
            });
          },
        });
        if (stopping) {
          await transport.stop();
          return;
        }
        await transport.start();
        activeTransports.set(connectionId, transport);
        if (!driver.capabilities.reportsConnectedAsync) {
          dependencies.db.setConnectionStatus(connectionId, 'connected', null);
        }
        connectionStartedListener?.(connectionId);
      } catch (error) {
        const message = driver
          ? driver.formatStartError(error)
          : (error instanceof Error ? error.message : String(error));
        dependencies.db.setConnectionStatus(connectionId, 'error', message);
        console.warn('[ImConnectionManager] Failed to start connection:', {
          connectionId,
          error: message,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  const stopConnection = async (connectionId: string, markDisabled = false): Promise<void> => {
    await runSerialized(connectionId, async () => {
      await stopTransportUnlocked(connectionId);
      if (dependencies.db.isHealthy() && dependencies.db.getConnectionById(connectionId)) {
        dependencies.db.setConnectionStatus(
          connectionId,
          markDisabled ? 'disabled' : 'disconnected',
          null,
        );
      }
    });
  };

  return {
    setInboundListener(listener: ((event: ImInboundEvent) => ({ accepted: boolean; reason?: string } | void) | Promise<{ accepted: boolean; reason?: string } | void>) | null): void {
      inboundListener = listener;
    },

    setConnectionStartedListener(listener: ((connectionId: string) => void) | null): void {
      connectionStartedListener = listener;
    },

    listActiveConnectionIds(): string[] {
      return [...activeTransports.keys()];
    },

    isAutoConnectEnabled(): boolean {
      return isImAutoConnectEnabled(dependencies.installMode);
    },

    startConnection,
    stopConnection,

    async startAllEnabled(): Promise<void> {
      if (!this.isAutoConnectEnabled()) {
        console.info(
          `[ImConnectionManager] Skipping auto-connect (installMode=${dependencies.installMode}, NODE_ENV=${process.env.NODE_ENV ?? ''}); set CLOUDCLI_ENABLE_IM=1 to opt in during local dev.`,
        );
        return;
      }
      const connections = dependencies.db.listAllConnections();
      for (const conn of connections) {
        if (stopping) break;
        // HTTP may have already started or reconfigured this connection.
        if (activeTransports.has(conn.connection_id) || lifecycleLocks.has(conn.connection_id)) continue;
        if (conn.enabled === 1) {
          const started = performance.now();
          await startConnection(conn.connection_id);
          console.info(`[Startup] IM ${conn.platform} connection attempt ${Math.round(performance.now() - started)}ms`);
        }
      }
    },

    async stopAll(): Promise<void> {
      stopping = true;
      // Queue stops behind in-flight starts before shutdown closes im.db.
      const ids = [...new Set([...activeTransports.keys(), ...lifecycleLocks.keys()])];
      await Promise.all(ids.map((id) => stopConnection(id, false)));
    },

    getActiveTransport(connectionId: string): ImPlatformTransport | null {
      return activeTransports.get(connectionId) ?? null;
    },

    async postMessage(connectionId: string, input: ImOutboundSendInput): Promise<ImOutboundSendResult> {
      const transport = activeTransports.get(connectionId);
      if (!transport) {
        return {
          ok: false,
          rateLimited: false,
          permanent: false,
          error: `IM connection "${connectionId}" is not currently connected.`,
        };
      }
      if (input.attachment && !transport.media?.[input.attachment.kind] && !transport.media?.file) {
        return transport.postMessage({
          channelId: input.channelId,
          threadTs: input.threadTs,
          sendId: input.sendId,
          markdown: [input.markdown, '当前渠道无法发送该附件，请在 CloudCLI 中查看。'].filter(Boolean).join('\n'),
        });
      }
      return transport.postMessage(input);
    },

    async editMessage(connectionId: string, input: ImOutboundEditInput): Promise<ImOutboundSendResult> {
      const transport = activeTransports.get(connectionId);
      if (!transport) {
        return {
          ok: false,
          rateLimited: false,
          permanent: false,
          error: `IM connection "${connectionId}" is not currently connected.`,
        };
      }
      return transport.editMessage(input);
    },

    async addReaction(connectionId: string, input: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
      const transport = activeTransports.get(connectionId);
      if (!transport || !transport.addReaction) {
        return {
          ok: false,
          error: `IM connection "${connectionId}" does not support reactions.`,
        };
      }
      return transport.addReaction(input);
    },

    async removeReaction(connectionId: string, input: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
      const transport = activeTransports.get(connectionId);
      if (!transport || !transport.removeReaction) {
        return {
          ok: false,
          error: `IM connection "${connectionId}" does not support reaction removal.`,
        };
      }
      return transport.removeReaction(input);
    },

    async startTyping(connectionId: string, channelId: string): Promise<void> {
      const transport = activeTransports.get(connectionId);
      if (!transport?.startTyping) return;
      await transport.startTyping(channelId);
    },

    async stopTyping(connectionId: string, channelId: string): Promise<void> {
      const transport = activeTransports.get(connectionId);
      if (!transport?.stopTyping) return;
      await transport.stopTyping(channelId);
    },
  };
}

export type ImConnectionManager = ReturnType<typeof createImConnectionManager>;
