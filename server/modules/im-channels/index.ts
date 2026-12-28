/**
 * Public barrel and composition-root factory for the Bot IM Channels module.
 *
 * Consumers: `server/index.ts` and `server/modules/im-channels/tests/`.
 */

import type express from 'express';

import type { BotsRuntime } from '@/modules/bots/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ImModuleHealthStatus } from '@/shared/types.js';

import { createImChannelsRouter } from './im-channels.routes.js';
import { createImCommandRouter } from './im-command-router.service.js';
import type { ImCommandRouterDependencies } from './im-command-router.service.js';
import { createImConnectionManager } from './im-connection-manager.service.js';
import type { ImAuthTester, ImTransportFactory } from './im-connection-manager.service.js';
import { createImConversationRouter } from './im-conversation-router.service.js';
import { createImCredentialsService } from './im-credentials.service.js';
import { createImDatabaseService } from './im-database.service.js';
import { createImDispatcher } from './im-dispatcher.service.js';

export type ImChannelsModuleDependencies = {
  botsRuntime: BotsRuntime;
  runtime: ProviderRuntimeGateway;
  installMode: 'git' | 'npm';
  mcpPort?: () => number;
  imDatabasePath?: string;
  credentialsFilePath?: string;
  skipRuntimeLock?: boolean;
  transportFactory?: ImTransportFactory;
  loadWeixin?: typeof import('./im-weixin-transport.service.js').loadWeixinPackage;
  testAuth?: ImAuthTester;
  commandRouterDeps?: ImCommandRouterDependencies;
  previewThrottleMs?: number;
  plainMessageDebounceMs?: number;
  plainMessageMaxWaitMs?: number;
  interruptCooldownMs?: number;
  maxAutoInterrupts?: number;
  onBeforePersistConversation?: (sessionId: string) => void;
};

/**
 * Assembled IM Channels module facade wired at `server/index.ts`.
 * Consumers: `server/index.ts` and integration tests.
 */
export function createImChannelsModule(dependencies: ImChannelsModuleDependencies) {
  const db = createImDatabaseService({
    imDatabasePath: dependencies.imDatabasePath,
    skipRuntimeLock: dependencies.skipRuntimeLock,
  });
  const credentials = createImCredentialsService({
    filePath: dependencies.credentialsFilePath,
  });
  const connectionManager = createImConnectionManager({
    db,
    credentials,
    installMode: dependencies.installMode,
    transportFactory: dependencies.transportFactory,
    loadWeixin: dependencies.loadWeixin,
    testAuth: dependencies.testAuth,
  });
  const commandRouter = createImCommandRouter(dependencies.commandRouterDeps);
  const dispatcher = createImDispatcher({
    mcpPort:dependencies.mcpPort,
    commandRouter,
    db,
    connectionManager,
    botsRuntime: dependencies.botsRuntime,
    runtime: dependencies.runtime,
    previewThrottleMs: dependencies.previewThrottleMs,
    interruptCooldownMs: dependencies.interruptCooldownMs,
    maxAutoInterrupts: dependencies.maxAutoInterrupts,
    onBeforePersistConversation: dependencies.onBeforePersistConversation,
  });
  const conversationRouter = createImConversationRouter({
    db,
    connectionManager,
    commandRouter,
    botsRuntime: dependencies.botsRuntime,
    runtime: dependencies.runtime,
    dispatcher,
    plainMessageDebounceMs: dependencies.plainMessageDebounceMs,
    plainMessageMaxWaitMs: dependencies.plainMessageMaxWaitMs,
  });

  connectionManager.setInboundListener(async (event) => {
    const result = await conversationRouter.handleInboundEvent(event);
    // Only explicit permanent policy decisions may drain the Weixin cursor without an inbox row.
    if (event.platform === 'weixin' && !result.accepted && ![
      'duplicate_event','ignored_event','connection_disabled','workspace_mismatch','group_disabled',
      'user_not_authorized','principal_user_inactive','bot_inactive','empty_prompt',
    ].includes(result.reason ?? '')) throw new Error('IM inbox did not accept the event.');
  });

  const getHealthStatus = (): ImModuleHealthStatus => {
    const autoConnectEnabled = connectionManager.isAutoConnectEnabled();
    if (!db.isHealthy()) {
      return {
        status: 'disabled_error',
        reason: db.getInitError() ?? 'IM database not initialized',
        autoConnectEnabled,
      };
    }
    if (!autoConnectEnabled) {
      return {
        status: 'disabled_by_env',
        reason: dependencies.installMode === 'git'
          ? 'Local git dev mode disables IM auto-connect by default (set CLOUDCLI_ENABLE_IM=1 to opt in).'
          : 'IM auto-connect disabled by environment configuration.',
        autoConnectEnabled,
      };
    }
    return {
      status: 'ready',
      autoConnectEnabled,
    };
  };

  const router: express.Router = createImChannelsRouter({
    db,
    credentials,
    connectionManager,
    botsRuntime: dependencies.botsRuntime,
    getHealthStatus,
  });

  return {
    router,
    db,
    credentials,
    connectionManager,
    commandRouter,
    conversationRouter,
    dispatcher,
    getHealthStatus,

    async startup(): Promise<{ ok: boolean; error?: string }> {
      const initResult = db.initialize();
      if (!initResult.ok) {
        return { ok: false, error: initResult.error };
      }
      dispatcher.start();
      dispatcher.recoverAfterRestart();
      // server/index.ts starts network transports only once HTTP is listening.
      return { ok: true };
    },

    async onBotDeactivated(
      botId: string,
      reason: 'archived' | 'deleted' | 'project_archived' | 'project_force_deleted',
    ): Promise<void> {
      if (!db.isHealthy()) {
        return;
      }
      const reasonText = `Bot deactivated (${reason})`;
      const affectedConnections = db.disableConnectionsByBotId(botId, reasonText);
      db.cancelUnlaunchedInboxByBotId(botId, reasonText);
      db.invalidateConversationsByBotId(botId);
      db.cancelPendingOutboxByConnectionIds(
        affectedConnections.map((c) => c.connection_id),
        reasonText,
      );
      await Promise.all(
        affectedConnections.map((c) => connectionManager.stopConnection(c.connection_id, true)),
      );
    },

    onSessionInvalidated(
      sessionId: string,
      reason: 'cleared' | 'archived' | 'deleted',
    ): void {
      if (!db.isHealthy()) {
        return;
      }
      // Preserve DM/thread session mapping on `/clear`; invalidate on archive/delete.
      if (reason === 'archived' || reason === 'deleted') {
        db.invalidateConversationsBySessionId(sessionId);
      }
    },

    async shutdown(): Promise<void> {
      dispatcher.stop();
      await connectionManager.stopAll();
      db.close();
      credentials.clearInMemory();
    },
  };
}

export type ImChannelsModule = ReturnType<typeof createImChannelsModule>;
