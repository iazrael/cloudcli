import { assertProviderNotRetired } from '@/shared/index.js';
import { z } from 'zod';

import { botsService } from '@/modules/bots/index.js';
import type { BotsRuntime } from '@/modules/bots/index.js';
import { sessionsDb, userDb } from '@/modules/database/index.js';
import { AppError, IS_PLATFORM, normalizeOptionalCoordinatorProvider } from '@/shared/utils.js';
import type { ImConnectionModelMode, ImConversationRecord, LLMProvider } from '@/shared/types.js';

import { IM_REMOTE_PERMISSION_MODES } from '../../../shared/protocol/im-contracts.js';
import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

import type { ImConnectionManager } from './im-connection-manager.service.js';
import type { ImCredentialsService } from './im-credentials.service.js';
import { mapImConversationRow } from './im-database.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import {
  getDefaultManualImPlatform,
  getImPlatformDriver,
  listRegisteredImPlatformIds,
  type ImPlatformDriverOverridesMap,
} from './im-platform-registry.service.js';

// Preserve the specific retirement error instead of treating this known historical id as a typo.
const activeCoordinator = z.preprocess((value) => {
  assertProviderNotRetired(value);
  return value;
}, z.enum(BOT_COORDINATOR_PROVIDERS));

/** Input contract parsed by im-channels.routes before service dispatch. */
export const createConnectionSchema = z.object({
  platform: z.enum(listRegisteredImPlatformIds()).default(getDefaultManualImPlatform()),
  displayName: z.string().trim().max(80).optional(),
  workspaceId: z.string().trim().max(64).optional(),
  externalInstallationId: z.string().trim().min(1).max(128).optional(),
  botToken: z.string().trim().min(1).max(512),
  appToken: z.string().trim().min(1).max(512),
  signingSecret: z.string().trim().max(256).optional(),
  enabled: z.boolean().optional(),
  remotePermissionMode: z.enum(IM_REMOTE_PERMISSION_MODES).default('bot_default'),
  modelMode: z.enum(['bot_default', 'custom']).default('bot_default'),
  customProvider: activeCoordinator.nullable().optional(),
  customModel: z.string().trim().max(200).nullable().optional(),
  customEffort: z.string().trim().max(64).nullable().optional(),
  approvalTimeoutMs: z.number().int().min(30_000).max(3_600_000).optional(),
  maxQueueDepth: z.number().int().min(1).max(50).optional(),
  inboxTtlMs: z.number().int().min(60_000).max(7_200_000).optional(),
});

/** Input contract parsed by im-channels.routes before service dispatch. */
export const updateConnectionSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  workspaceId: z.string().trim().min(1).max(64).optional(),
  externalInstallationId: z.string().trim().min(1).max(128).optional(),
  botToken: z.string().trim().min(1).max(512).optional(),
  appToken: z.string().trim().min(1).max(512).optional(),
  signingSecret: z.string().trim().max(256).optional(),
  enabled: z.boolean().optional(),
  remotePermissionMode: z.enum(IM_REMOTE_PERMISSION_MODES).optional(),
  modelMode: z.enum(['bot_default', 'custom']).optional(),
  customProvider: activeCoordinator.nullable().optional(),
  customModel: z.string().trim().max(200).nullable().optional(),
  customEffort: z.string().trim().max(64).nullable().optional(),
  approvalTimeoutMs: z.number().int().min(30_000).max(3_600_000).optional(),
  maxQueueDepth: z.number().int().min(1).max(50).optional(),
  inboxTtlMs: z.number().int().min(60_000).max(7_200_000).optional(),
});

/** Input contract parsed by im-channels.routes before service dispatch. */
export const testDraftSchema = z.object({
  platform: z.enum(listRegisteredImPlatformIds()).default(getDefaultManualImPlatform()),
  botToken: z.string().trim().min(1).max(512),
  appToken: z.string().trim().min(1).max(512),
  signingSecret: z.string().trim().max(256).optional(),
});

/** Input contract parsed by im-channels.routes before service dispatch. */
export const createBindingSchema = z.object({
  externalUserId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._:@-]+$/, 'Invalid external user ID format.'),
  scope: z.enum(['dm_only', 'dm_and_allowlisted_channels']).default('dm_only'),
});

/**
 * Coordinates IM connection CRUD, credential lifecycle, and identity bindings through platform drivers.
 * Consumers: `server/modules/im-channels/index.ts` and IM module tests.
 */
export function createImConnectionService(dependencies: {
  db: ImDatabaseService;
  credentials: ImCredentialsService;
  connectionManager: ImConnectionManager;
  botsRuntime: BotsRuntime;
  driverOverrides?: ImPlatformDriverOverridesMap;
}) {
  const requireConnection = (connectionId: string) => {
    const existing = dependencies.db.getConnectionById(connectionId);
    if (!existing) {
      throw new AppError('IM connection not found.', {
        code: 'IM_CONNECTION_NOT_FOUND',
        statusCode: 404,
      });
    }
    return existing;
  };

  // Platform mode supplies a synthetic principal. Never substitute the default IM user.
  const isInstallationOwner = (id: number | undefined): boolean =>
    !IS_PLATFORM && typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    && userDb.isActiveInstallationOwner(id);

  const isOwnerOnlyPlatform = (platform: Parameters<typeof getImPlatformDriver>[0]): boolean =>
    getImPlatformDriver(platform)?.capabilities.accessPolicy !== 'any_user';

  const isVerifiedLoginOnlyPlatform = (platform: Parameters<typeof getImPlatformDriver>[0]): boolean =>
    getImPlatformDriver(platform)?.capabilities.identityManagement !== 'manual';

  const assertCanManagePlatform = (
    platform: Parameters<typeof getImPlatformDriver>[0],
    userId: number | undefined,
  ): void => {
    if (!isOwnerOnlyPlatform(platform) || isInstallationOwner(userId)) {
      return;
    }
    if (IS_PLATFORM || typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
      throw new AppError('Web login required.', { code: 'AUTH_USER_REQUIRED', statusCode: 401 });
    }
    throw new AppError('Only the active installation owner can manage this IM channel.', {
      code: 'IM_FORBIDDEN',
      statusCode: 403,
    });
  };

  const assertBotActive = (botId: string) => {
    const bot = botsService.getBotById(botId);
    if (!bot || bot.status !== 'active') {
      throw new AppError('Target Bot does not exist or is not active.', {
        code: 'BOT_INACTIVE',
        statusCode: 404,
      });
    }
    return bot;
  };

  const platformLabel = (platform: Parameters<typeof getImPlatformDriver>[0]): string =>
    getImPlatformDriver(platform)?.displayName ?? platform;

  return {
    assertAccess(connectionId: string, userId: number | undefined) {
      const row = dependencies.db.getConnectionById(connectionId);
      if (row && isOwnerOnlyPlatform(row.platform) && !isInstallationOwner(userId)) {
        throw new AppError('Connection not found.', { code: 'IM_CONNECTION_NOT_FOUND', statusCode: 404 });
      }
    },

    listVisible(botId: string, userId: number | undefined) {
      const rows = dependencies.db.listConnectionsByBotId(botId);
      if (!rows.some((row) => isOwnerOnlyPlatform(row.platform)) || isInstallationOwner(userId)) return rows;
      return rows.filter((row) => !isOwnerOnlyPlatform(row.platform));
    },

    listVisibleByPrincipal(userId: number | undefined) {
      const rows = dependencies.db.listAllConnections();
      if (!rows.some((row) => isOwnerOnlyPlatform(row.platform)) || isInstallationOwner(userId)) return rows;
      return rows.filter((row) => !isOwnerOnlyPlatform(row.platform));
    },

    listConversations(connectionId: string): ImConversationRecord[] {
      const rows = dependencies.db.listConversationsByConnectionId(connectionId);
      return rows.map((row) => {
        const mapped = mapImConversationRow(row);
        const session = row.status === 'active' ? sessionsDb.getSessionById(row.session_id) : null;
        const sessionProvider = (session && !session.isArchived ? session.provider : null) as LLMProvider | null;
        return {
          ...mapped,
          ...(sessionProvider ? { sessionProvider } : {}),
        };
      });
    },

    unbind(connectionId: string, bindingId: string) {
      const connection = dependencies.db.getConnectionById(connectionId);
      if (connection && isVerifiedLoginOnlyPlatform(connection.platform)) {
        const label = platformLabel(connection.platform);
        throw new AppError(`${label}本人绑定不可手动删除，请直接删除该${label}连接。`, {
          code: 'IM_VERIFIED_IDENTITY_REQUIRED',
          statusCode: 400,
        });
      }
      const deleted = dependencies.db.deleteBinding(connectionId, bindingId);
      if (!deleted) {
        throw new AppError('Identity binding not found.', {
          code: 'IM_BINDING_NOT_FOUND',
          statusCode: 404,
        });
      }
    },

    async create(
      botId: string,
      payload: z.output<typeof createConnectionSchema>,
      userId?: number,
    ) {
      assertCanManagePlatform(payload.platform, userId);
      const bot = assertBotActive(botId);

      const driver = getImPlatformDriver(payload.platform);
      if (!driver) {
        throw new AppError('Unsupported IM platform.', {
          code: 'IM_PLATFORM_UNSUPPORTED',
          statusCode: 400,
        });
      }
      if (isVerifiedLoginOnlyPlatform(payload.platform) || !driver.prepareManualConnectionCreate) {
        throw new AppError(`${driver.displayName}连接只能通过本人验证登录创建。`, {
          code: 'IM_VERIFIED_IDENTITY_REQUIRED',
          statusCode: 400,
        });
      }

      const modelMode: ImConnectionModelMode = payload.modelMode ?? 'bot_default';
      const customProvider = payload.customProvider ?? null;
      if (modelMode === 'custom' && !customProvider) {
        throw new AppError('Channel custom model requires a valid provider.', {
          code: 'INVALID_IM_MODEL_CONFIG',
          statusCode: 400,
        });
      }

      const prepared = await driver.prepareManualConnectionCreate(
        {
          botName: bot.name,
          payload: {
            displayName: payload.displayName,
            workspaceId: payload.workspaceId,
            externalInstallationId: payload.externalInstallationId,
            credentials: {
              botToken: payload.botToken,
              appToken: payload.appToken,
              signingSecret: payload.signingSecret,
            },
          },
        },
        {
          credentials: dependencies.credentials,
          overrides: dependencies.driverOverrides?.[payload.platform],
        },
      );

      let createdRow;
      try {
        createdRow = dependencies.db.createConnection({
          platform: payload.platform,
          displayName: prepared.displayName,
          externalInstallationId: prepared.externalInstallationId,
          workspaceId: prepared.workspaceId,
          botId: bot.botId,
          enabled: payload.enabled ?? true,
          credentialRef: prepared.credentialRef,
          credentialMask: prepared.credentialMask,
          remotePermissionMode: payload.remotePermissionMode,
          modelMode,
          customProvider,
          customModel: payload.customModel?.trim() || null,
          customEffort: payload.customEffort?.trim() || null,
          approvalTimeoutMs: payload.approvalTimeoutMs,
          maxQueueDepth: payload.maxQueueDepth,
          inboxTtlMs: payload.inboxTtlMs,
        });
      } catch (error) {
        dependencies.credentials.deleteCredentials(prepared.credentialRef);
        throw new AppError(
          error instanceof Error && /UNIQUE/i.test(error.message)
            ? `This ${driver.displayName} installation is already bound to another Bot connection.`
            : (error instanceof Error ? error.message : 'Failed to create IM connection.'),
          {
            code: 'IM_CONNECTION_CONFLICT',
            statusCode: 409,
          },
        );
      }

      if (createdRow.enabled === 1 && dependencies.connectionManager.isAutoConnectEnabled()) {
        await dependencies.connectionManager.startConnection(createdRow.connection_id);
      }

      return dependencies.db.getConnectionById(createdRow.connection_id) ?? createdRow;
    },

    async update(connectionId: string, payload: z.output<typeof updateConnectionSchema>) {
      const existing = requireConnection(connectionId);
      if (payload.enabled === true && existing.enabled !== 1) {
        assertBotActive(existing.bot_id);
      }
      const driver = getImPlatformDriver(existing.platform);
      if (!driver) {
        throw new AppError('Unsupported IM platform.', {
          code: 'IM_PLATFORM_UNSUPPORTED',
          statusCode: 400,
        });
      }

      if (
        isVerifiedLoginOnlyPlatform(existing.platform)
        && (payload.botToken || payload.appToken || payload.signingSecret || payload.workspaceId || payload.externalInstallationId)
      ) {
        throw new AppError(`${driver.displayName}身份和凭据只能通过本人验证登录绑定。`, {
          code: 'IM_VERIFIED_IDENTITY_REQUIRED',
          statusCode: 400,
        });
      }

      const nextModelMode: ImConnectionModelMode = payload.modelMode
        ?? (existing.model_mode === 'custom' ? 'custom' : 'bot_default');
      if (nextModelMode === 'custom') {
        assertProviderNotRetired(payload.customProvider === undefined ? existing.custom_provider : payload.customProvider);
      }
      const nextCustomProvider = payload.customProvider !== undefined
        ? payload.customProvider
        : normalizeOptionalCoordinatorProvider(existing.custom_provider);
      if (nextModelMode === 'custom' && !nextCustomProvider) {
        throw new AppError('Channel custom model requires a valid provider.', {
          code: 'INVALID_IM_MODEL_CONFIG',
          statusCode: 400,
        });
      }

      const credPatch = driver.prepareManualConnectionUpdate
        ? driver.prepareManualConnectionUpdate(
            {
              existing,
              credentials: {
                botToken: payload.botToken,
                appToken: payload.appToken,
                signingSecret: payload.signingSecret,
              },
            },
            { credentials: dependencies.credentials },
          )
        : {
            credentialRef: existing.credential_ref,
            credentialMask: existing.credential_mask,
            credentialsUpdated: false,
          };

      // Model preference edits deliberately do NOT bump `config_version`: `config_version`
      // is a security/credential generation fence that cancels queued `im_inbox` items and
      // pending `im_outbox` deliveries.
      const shouldBumpVersion = Boolean(
        payload.remotePermissionMode !== undefined
        || payload.enabled !== undefined
        || payload.workspaceId !== undefined
        || credPatch.credentialsUpdated,
      );

      let updated;
      try {
        updated = dependencies.db.updateConnection(connectionId, {
          displayName: payload.displayName,
          workspaceId: payload.workspaceId,
          externalInstallationId: payload.externalInstallationId,
          enabled: payload.enabled,
          credentialRef: credPatch.credentialRef,
          credentialMask: credPatch.credentialMask,
          remotePermissionMode: payload.remotePermissionMode,
          modelMode: payload.modelMode,
          ...(payload.customProvider !== undefined ? { customProvider: payload.customProvider } : {}),
          ...(payload.customModel !== undefined ? { customModel: payload.customModel?.trim() || null } : {}),
          ...(payload.customEffort !== undefined ? { customEffort: payload.customEffort?.trim() || null } : {}),
          approvalTimeoutMs: payload.approvalTimeoutMs,
          maxQueueDepth: payload.maxQueueDepth,
          inboxTtlMs: payload.inboxTtlMs,
          bumpConfigVersion: shouldBumpVersion,
        });
      } catch (error) {
        if (credPatch.credentialsUpdated && credPatch.credentialRef !== existing.credential_ref) {
          dependencies.credentials.deleteCredentials(credPatch.credentialRef);
        }
        throw error;
      }

      if (credPatch.credentialsUpdated && credPatch.credentialRef !== existing.credential_ref) {
        dependencies.credentials.deleteCredentials(existing.credential_ref);
      }

      if (!updated) {
        throw new AppError('IM connection not found.', {
          code: 'IM_CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }

      if (updated.enabled !== 1) {
        await dependencies.connectionManager.stopConnection(connectionId, true);
      } else if (
        (payload.enabled === true || credPatch.credentialsUpdated || payload.workspaceId !== undefined)
        && dependencies.connectionManager.isAutoConnectEnabled()
      ) {
        await dependencies.connectionManager.startConnection(connectionId);
      }

      return dependencies.db.getConnectionById(connectionId) ?? updated;
    },

    async remove(connectionId: string) {
      const existing = requireConnection(connectionId);

      await dependencies.connectionManager.stopConnection(connectionId, true);
      dependencies.db.deleteConnection(connectionId);
      dependencies.credentials.deleteCredentials(existing.credential_ref);
    },

    test(connectionId: string) {
      const existing = requireConnection(connectionId);
      const driver = getImPlatformDriver(existing.platform);
      if (!driver) {
        throw new AppError('Unsupported IM platform.', { code: 'IM_PLATFORM_UNSUPPORTED', statusCode: 400 });
      }
      return driver.testConnection(existing, {
        credentials: dependencies.credentials,
        overrides: dependencies.driverOverrides?.[existing.platform],
      });
    },

    testDraft(payload: z.output<typeof testDraftSchema>, userId?: number) {
      assertCanManagePlatform(payload.platform, userId);
      const driver = getImPlatformDriver(payload.platform);
      if (!driver || !driver.testDraftCredentials) {
        throw new AppError('Draft credential probing is not supported for this IM platform.', {
          code: 'IM_PLATFORM_UNSUPPORTED',
          statusCode: 400,
        });
      }
      return driver.testDraftCredentials(
        {
          botToken: payload.botToken,
          appToken: payload.appToken,
          signingSecret: payload.signingSecret,
        },
        {
          credentials: dependencies.credentials,
          overrides: dependencies.driverOverrides?.[payload.platform],
        },
      );
    },

    bind(connectionId: string, principalUserId: number, payload: z.output<typeof createBindingSchema>) {
      const existing = requireConnection(connectionId);
      if (isVerifiedLoginOnlyPlatform(existing.platform)) {
        const label = platformLabel(existing.platform);
        throw new AppError(`${label}绑定仅在本人验证登录后自动创建。`, {
          code: 'IM_VERIFIED_IDENTITY_REQUIRED',
          statusCode: 400,
        });
      }
      if (IS_PLATFORM || !Number.isSafeInteger(principalUserId) || principalUserId <= 0 || !userDb.getUserById(principalUserId)) {
        throw new AppError('Authenticated user is required.', {
          code: 'AUTH_USER_REQUIRED',
          statusCode: 401,
        });
      }
      assertBotActive(existing.bot_id);
      try {
        return dependencies.db.createBinding({
          connectionId,
          workspaceId: existing.workspace_id,
          externalUserId: payload.externalUserId,
          principalUserId,
          scope: payload.scope,
        });
      } catch (error) {
        throw new AppError(
          error instanceof Error && /UNIQUE/i.test(error.message)
            ? 'This external user is already authorized on this connection.'
            : (error instanceof Error ? error.message : 'Failed to create binding.'),
          {
            code: 'IM_BINDING_CONFLICT',
            statusCode: 409,
          },
        );
      }
    },

    reset(connectionId: string, conversationId: string) {
      requireConnection(connectionId);
      const existing = dependencies.db.getConversationById(conversationId);
      if (!existing || existing.connection_id !== connectionId) {
        throw new AppError('IM conversation not found.', {
          code: 'IM_CONVERSATION_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (dependencies.botsRuntime.runRegistry.isBotRunning(existing.bot_id)) {
        throw new AppError('Cannot reset conversation while the Bot is running.', {
          code: 'BOT_RUN_IN_PROGRESS',
          statusCode: 409,
        });
      }
      dependencies.db.resetConversationInboundState(
        connectionId,
        existing.canonical_thread_key,
        'Cleared on conversation reset.',
      );
      dependencies.db.invalidateConversationById(conversationId);
      return dependencies.db.getConversationById(conversationId);
    },
  };
}
