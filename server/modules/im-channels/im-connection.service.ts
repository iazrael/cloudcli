import { z } from 'zod';

import { botsService } from '@/modules/bots/index.js';
import type { BotsRuntime } from '@/modules/bots/index.js';
import { sessionsDb, userDb } from '@/modules/database/index.js';
import { AppError, IS_PLATFORM } from '@/shared/utils.js';
import type { BotCoordinatorProvider, ImConnectionModelMode, ImConversationRecord, LLMProvider } from '@/shared/types.js';

import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

import type { ImConnectionManager } from './im-connection-manager.service.js';
import type { ImCredentialsService } from './im-credentials.service.js';
import { mapImConversationRow } from './im-database.service.js';
import type { ImDatabaseService } from './im-database.service.js';

const COORDINATOR_PROVIDER_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

function readOptionalCoordinatorProvider(raw: unknown): BotCoordinatorProvider | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return COORDINATOR_PROVIDER_SET.has(trimmed) ? (trimmed as BotCoordinatorProvider) : null;
}

/** Input contract parsed by im-channels.routes before service dispatch. */
export const createConnectionSchema = z.object({
  platform: z.literal('slack').default('slack'),
  displayName: z.string().trim().max(80).optional(),
  workspaceId: z.string().trim().max(64).optional(),
  externalInstallationId: z.string().trim().min(1).max(128).optional(),
  botToken: z.string().trim().min(1).max(512),
  appToken: z.string().trim().min(1).max(512),
  signingSecret: z.string().trim().max(256).optional(),
  enabled: z.boolean().optional(),
  remotePermissionMode: z.enum(['default', 'acceptEdits']).default('default'),
  modelMode: z.enum(['bot_default', 'custom']).default('bot_default'),
  customProvider: z.enum(BOT_COORDINATOR_PROVIDERS).nullable().optional(),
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
  remotePermissionMode: z.enum(['default', 'acceptEdits']).optional(),
  modelMode: z.enum(['bot_default', 'custom']).optional(),
  customProvider: z.enum(BOT_COORDINATOR_PROVIDERS).nullable().optional(),
  customModel: z.string().trim().max(200).nullable().optional(),
  customEffort: z.string().trim().max(64).nullable().optional(),
  approvalTimeoutMs: z.number().int().min(30_000).max(3_600_000).optional(),
  maxQueueDepth: z.number().int().min(1).max(50).optional(),
  inboxTtlMs: z.number().int().min(60_000).max(7_200_000).optional(),
});

/** Input contract parsed by im-channels.routes before service dispatch. */
export const testDraftSchema = z.object({
  platform: z.literal('slack').default('slack'),
  botToken: z.string().trim().min(1).max(512),
  appToken: z.string().trim().min(1).max(512),
  signingSecret: z.string().trim().max(256).optional(),
});

/** Input contract parsed by im-channels.routes before service dispatch. */
export const createBindingSchema = z.object({
  externalUserId: z.string().trim().min(1).max(64),
  scope: z.enum(['dm_only', 'dm_and_allowlisted_channels']).default('dm_only'),
});

/** Preserves the IM router's single-user fallback when the request has no numeric account ID. */
export function resolveDefaultImUserId(): number {
  const fallback = userDb.getFirstUser();
  if (fallback) {
    return fallback.id;
  }
  throw new AppError('Authenticated user is required.', {
    code: 'AUTH_USER_REQUIRED',
    statusCode: 401,
  });
}

/** Used by im-channels.routes to coordinate Slack credentials, connection lifecycle and bindings. */
export function createImConnectionService(dependencies: {
  db: ImDatabaseService;
  credentials: ImCredentialsService;
  connectionManager: ImConnectionManager;
  botsRuntime: BotsRuntime;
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
  const isWeixinManager = (id: number | undefined): boolean =>
    !IS_PLATFORM && typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    && userDb.isActiveInstallationOwner(id);

  return {
    assertAccess(connectionId: string, userId: number | undefined) {
      const row = dependencies.db.getConnectionById(connectionId);
      if (row?.platform === 'weixin' && !isWeixinManager(userId)) {
        throw new AppError('Connection not found.', { code: 'IM_CONNECTION_NOT_FOUND', statusCode: 404 });
      }
    },

    listVisible(botId: string, userId: number | undefined) {
      const rows = dependencies.db.listConnectionsByBotId(botId);
      if (!rows.some(row => row.platform === 'weixin') || isWeixinManager(userId)) return rows;
      return rows.filter(row => row.platform !== 'weixin');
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
      if (connection?.platform === 'weixin') {
        throw new AppError('微信本人绑定不可手动删除，请直接删除该微信连接。', {
          code: 'IM_WEIXIN_VERIFIED_IDENTITY_REQUIRED',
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

    async create(botId: string, payload: z.output<typeof createConnectionSchema>) {
      const bot = botsService.getBotById(botId);
      if (!bot || bot.status !== 'active') {
        throw new AppError('Target Bot does not exist or is not active.', {
          code: 'BOT_INACTIVE',
          statusCode: 404,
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

      let resolvedWorkspaceId = payload.workspaceId?.trim() || '';
      let resolvedDisplayName = payload.displayName?.trim() || '';

      if (!resolvedWorkspaceId) {
        const draftCreds = dependencies.credentials.resolveDraftSlackCredentials({
          botToken: payload.botToken,
          appToken: payload.appToken,
          signingSecret: payload.signingSecret,
        });
        const probe = await dependencies.connectionManager.testCredentials(draftCreds);
        if (!probe.ok || !probe.workspaceId) {
          throw new AppError(
            probe.error
              ? `Failed to detect Slack Workspace ID: ${probe.error}`
              : 'Failed to detect Slack Workspace ID from Slack auth.test. Please verify your Bot Token and App Token, or enter Workspace ID manually.',
            {
              code: 'IM_WORKSPACE_DETECTION_FAILED',
              statusCode: 400,
            },
          );
        }
        resolvedWorkspaceId = probe.workspaceId;
        if (!resolvedDisplayName) {
          const teamName = probe.teamName?.trim();
          const fallbackName = teamName
            ? `${teamName} Slack`
            : (bot.name.trim() ? `${bot.name.trim()} Slack` : 'Slack');
          resolvedDisplayName = fallbackName.slice(0, 80);
        }
      } else if (!resolvedDisplayName) {
        const fallbackName = bot.name.trim() ? `${bot.name.trim()} Slack` : 'Slack';
        resolvedDisplayName = fallbackName.slice(0, 80);
      }

      const savedCreds = dependencies.credentials.saveSlackCredentials({
        botToken: payload.botToken,
        appToken: payload.appToken,
        signingSecret: payload.signingSecret,
      });

      const externalInstallationId = payload.externalInstallationId
        ?? `${resolvedWorkspaceId}:${savedCreds.credentialRef}`;

      let createdRow;
      try {
        createdRow = dependencies.db.createConnection({
          platform: payload.platform,
          displayName: resolvedDisplayName,
          externalInstallationId,
          workspaceId: resolvedWorkspaceId,
          botId: bot.botId,
          enabled: payload.enabled ?? true,
          credentialRef: savedCreds.credentialRef,
          credentialMask: savedCreds.credentialMask,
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
        dependencies.credentials.deleteCredentials(savedCreds.credentialRef);
        throw new AppError(
          error instanceof Error && /UNIQUE/i.test(error.message)
            ? 'This Slack installation is already bound to another Bot connection.'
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

      if (existing.platform === 'weixin' && (payload.botToken || payload.appToken || payload.signingSecret
        || payload.workspaceId || payload.externalInstallationId)) {
        throw new AppError('微信身份和凭证只能通过本人扫码绑定。', { code: 'IM_WEIXIN_VERIFIED_IDENTITY_REQUIRED', statusCode: 400 });
      }
      let credentialRef = existing.credential_ref;
      let credentialMask = existing.credential_mask;
      let credentialsUpdated = false;

      if (payload.botToken || payload.appToken) {
        if (!payload.botToken || !payload.appToken) {
          throw new AppError('Updating Slack credentials requires both botToken and appToken.', {
            code: 'IM_CREDENTIALS_INCOMPLETE',
            statusCode: 400,
          });
        }
        const saved = dependencies.credentials.saveSlackCredentials(
          {
            botToken: payload.botToken,
            appToken: payload.appToken,
            signingSecret: payload.signingSecret,
          },
          existing.credential_ref,
        );
        credentialRef = saved.credentialRef;
        credentialMask = saved.credentialMask;
        credentialsUpdated = true;
      }

      const nextModelMode: ImConnectionModelMode = payload.modelMode
        ?? (existing.model_mode === 'custom' ? 'custom' : 'bot_default');
      const nextCustomProvider = payload.customProvider !== undefined
        ? payload.customProvider
        : readOptionalCoordinatorProvider(existing.custom_provider);
      if (nextModelMode === 'custom' && !nextCustomProvider) {
        throw new AppError('Channel custom model requires a valid provider.', {
          code: 'INVALID_IM_MODEL_CONFIG',
          statusCode: 400,
        });
      }

      // Model preference edits deliberately do NOT bump `config_version`: `config_version`
      // is a security/credential generation fence that cancels queued `im_inbox` items and
      // pending Weixin `im_outbox` deliveries.
      const shouldBumpVersion = Boolean(
        payload.remotePermissionMode !== undefined
        || payload.enabled !== undefined
        || payload.workspaceId !== undefined
        || credentialsUpdated,
      );

      const updated = dependencies.db.updateConnection(connectionId, {
        displayName: payload.displayName,
        workspaceId: payload.workspaceId,
        externalInstallationId: payload.externalInstallationId,
        enabled: payload.enabled,
        credentialRef,
        credentialMask,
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

      if (!updated) {
        throw new AppError('IM connection not found.', {
          code: 'IM_CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }

      if (updated.enabled !== 1) {
        await dependencies.connectionManager.stopConnection(connectionId, true);
      } else if (
        (payload.enabled === true || credentialsUpdated || payload.workspaceId !== undefined)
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
      if (existing.platform === 'weixin') {
        return Promise.resolve({ ok: existing.status === 'connected', platform: 'weixin' as const, workspaceId: existing.workspace_id });
      }
      const creds = dependencies.credentials.resolveSlackCredentials(existing.credential_ref);
      return dependencies.connectionManager.testCredentials(creds);
    },

    testDraft(payload: z.output<typeof testDraftSchema>) {
      const creds = dependencies.credentials.resolveDraftSlackCredentials({
        botToken: payload.botToken,
        appToken: payload.appToken,
        signingSecret: payload.signingSecret,
      });
      return dependencies.connectionManager.testCredentials(creds);
    },

    bind(connectionId: string, principalUserId: number, payload: z.output<typeof createBindingSchema>) {
      const existing = requireConnection(connectionId);
      if (existing.platform === 'weixin') {
        throw new AppError('微信绑定仅在本人扫码后创建。', { code: 'IM_WEIXIN_VERIFIED_IDENTITY_REQUIRED', statusCode: 400 });
      }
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
      dependencies.db.invalidateConversationById(conversationId);
      return dependencies.db.getConversationById(conversationId);
    },
  };
}
