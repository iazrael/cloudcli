/**
 * Thin Express routes for `/api/im-channels` (mounted behind `authenticateToken`
 * + `parseAuthenticatedBody` in `server/index.ts`).
 *
 * Strictly validates transport payloads, delegates to IM services, and formats
 * safe masked responses without ever exposing plaintext tokens.
 *
 * Consumers: `server/modules/im-channels/index.ts` and route tests.
 */

import express from 'express';
import { z } from 'zod';

import { botsService } from '@/modules/bots/index.js';
import type { BotsRuntime } from '@/modules/bots/index.js';
import { userDb } from '@/modules/database/index.js';
import type { ImModuleHealthStatus } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import type { ImConnectionManager } from './im-connection-manager.service.js';
import type { ImCredentialsService } from './im-credentials.service.js';
import {
  mapImConnectionRow,
  mapImConversationRow,
  mapImIdentityBindingRow,
} from './im-database.service.js';
import type { ImDatabaseService } from './im-database.service.js';

const createConnectionSchema = z.object({
  platform: z.literal('slack').default('slack'),
  displayName: z.string().trim().max(80).optional(),
  workspaceId: z.string().trim().max(64).optional(),
  externalInstallationId: z.string().trim().min(1).max(128).optional(),
  botToken: z.string().trim().min(1).max(512),
  appToken: z.string().trim().min(1).max(512),
  signingSecret: z.string().trim().max(256).optional(),
  enabled: z.boolean().optional(),
  remotePermissionMode: z.enum(['default', 'acceptEdits']).default('default'),
  approvalTimeoutMs: z.number().int().min(30_000).max(3_600_000).optional(),
  maxQueueDepth: z.number().int().min(1).max(50).optional(),
  inboxTtlMs: z.number().int().min(60_000).max(7_200_000).optional(),
});

const updateConnectionSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  workspaceId: z.string().trim().min(1).max(64).optional(),
  externalInstallationId: z.string().trim().min(1).max(128).optional(),
  botToken: z.string().trim().min(1).max(512).optional(),
  appToken: z.string().trim().min(1).max(512).optional(),
  signingSecret: z.string().trim().max(256).optional(),
  enabled: z.boolean().optional(),
  remotePermissionMode: z.enum(['default', 'acceptEdits']).optional(),
  approvalTimeoutMs: z.number().int().min(30_000).max(3_600_000).optional(),
  maxQueueDepth: z.number().int().min(1).max(50).optional(),
  inboxTtlMs: z.number().int().min(60_000).max(7_200_000).optional(),
});

const testDraftSchema = z.object({
  platform: z.literal('slack').default('slack'),
  botToken: z.string().trim().min(1).max(512),
  appToken: z.string().trim().min(1).max(512),
  signingSecret: z.string().trim().max(256).optional(),
});

const createBindingSchema = z.object({
  externalUserId: z.string().trim().min(1).max(64),
  scope: z.enum(['dm_only', 'dm_and_allowlisted_channels']).default('dm_only'),
});

function readAuthenticatedUserId(req: express.Request): number {
  const user = (req as express.Request & { user?: { id?: number | string } }).user;
  const parsed = typeof user?.id === 'number' ? user.id : Number(user?.id);
  if (Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }
  const fallback = userDb.getFirstUser();
  if (fallback) {
    return fallback.id;
  }
  throw new AppError('Authenticated user is required.', {
    code: 'AUTH_USER_REQUIRED',
    statusCode: 401,
  });
}

function parseBody<T>(schema: z.ZodSchema<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('Invalid request payload.', {
      code: 'INVALID_REQUEST',
      statusCode: 400,
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

/**
 * Creates the Express router for `/api/im-channels`.
 * Consumers: `server/modules/im-channels/index.ts`.
 */
export function createImChannelsRouter(dependencies: {
  db: ImDatabaseService;
  credentials: ImCredentialsService;
  connectionManager: ImConnectionManager;
  botsRuntime: BotsRuntime;
  getHealthStatus: () => ImModuleHealthStatus;
}): express.Router {
  const router = express.Router();

  const assertImHealthy = (): void => {
    const health = dependencies.getHealthStatus();
    if (health.status === 'disabled_error') {
      throw new AppError(`IM channels subsystem is disabled: ${health.reason ?? 'im.db error'}`, {
        code: 'IM_SUBSYSTEM_DISABLED',
        statusCode: 503,
      });
    }
  };

  router.get('/health', (_req, res) => {
    res.json({ health: dependencies.getHealthStatus() });
  });

  router.get('/bots/:botId/connections', (req, res, next) => {
    try {
      assertImHealthy();
      const botId = String(req.params.botId || '').trim();
      const rows = dependencies.db.listConnectionsByBotId(botId);
      res.json({
        connections: rows.map(mapImConnectionRow),
        health: dependencies.getHealthStatus(),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/bots/:botId/connections', async (req, res, next) => {
    try {
      assertImHealthy();
      const botId = String(req.params.botId || '').trim();
      const bot = botsService.getBotById(botId);
      if (!bot || bot.status !== 'active') {
        throw new AppError('Target Bot does not exist or is not active.', {
          code: 'BOT_INACTIVE',
          statusCode: 404,
        });
      }

      const payload = parseBody(createConnectionSchema, req.body);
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

      const latest = dependencies.db.getConnectionById(createdRow.connection_id) ?? createdRow;
      res.status(201).json({ connection: mapImConnectionRow(latest) });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/connections/:connectionId', async (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const existing = dependencies.db.getConnectionById(connectionId);
      if (!existing) {
        throw new AppError('IM connection not found.', {
          code: 'IM_CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }

      const payload = parseBody(updateConnectionSchema, req.body);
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

      const latest = dependencies.db.getConnectionById(connectionId) ?? updated;
      res.json({ connection: mapImConnectionRow(latest) });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/connections/:connectionId', async (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const existing = dependencies.db.getConnectionById(connectionId);
      if (!existing) {
        throw new AppError('IM connection not found.', {
          code: 'IM_CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }

      await dependencies.connectionManager.stopConnection(connectionId, true);
      dependencies.db.deleteConnection(connectionId);
      dependencies.credentials.deleteCredentials(existing.credential_ref);
      res.json({ deleted: true, connectionId });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/test', async (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const existing = dependencies.db.getConnectionById(connectionId);
      if (!existing) {
        throw new AppError('IM connection not found.', {
          code: 'IM_CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }
      const creds = dependencies.credentials.resolveSlackCredentials(existing.credential_ref);
      const result = await dependencies.connectionManager.testCredentials(creds);
      res.json({ result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/test-draft', async (req, res, next) => {
    try {
      const payload = parseBody(testDraftSchema, req.body);
      const creds = dependencies.credentials.resolveDraftSlackCredentials({
        botToken: payload.botToken,
        appToken: payload.appToken,
        signingSecret: payload.signingSecret,
      });
      const result = await dependencies.connectionManager.testCredentials(creds);
      res.json({ result });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/bindings', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const rows = dependencies.db.listBindingsByConnectionId(connectionId);
      res.json({ bindings: rows.map(mapImIdentityBindingRow) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/bindings', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const existing = dependencies.db.getConnectionById(connectionId);
      if (!existing) {
        throw new AppError('IM connection not found.', {
          code: 'IM_CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }
      const payload = parseBody(createBindingSchema, req.body);
      const principalUserId = readAuthenticatedUserId(req);
      try {
        const created = dependencies.db.createBinding({
          connectionId,
          workspaceId: existing.workspace_id,
          externalUserId: payload.externalUserId,
          principalUserId,
          scope: payload.scope,
        });
        res.status(201).json({ binding: mapImIdentityBindingRow(created) });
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
    } catch (error) {
      next(error);
    }
  });

  router.delete('/connections/:connectionId/bindings/:bindingId', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const bindingId = String(req.params.bindingId || '').trim();
      const deleted = dependencies.db.deleteBinding(connectionId, bindingId);
      if (!deleted) {
        throw new AppError('Identity binding not found.', {
          code: 'IM_BINDING_NOT_FOUND',
          statusCode: 404,
        });
      }
      res.json({ deleted: true, bindingId });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/conversations', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const rows = dependencies.db.listConversationsByConnectionId(connectionId);
      res.json({ conversations: rows.map(mapImConversationRow) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/conversations/:conversationId/reset', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const conversationId = String(req.params.conversationId || '').trim();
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
      const updated = dependencies.db.getConversationById(conversationId);
      res.json({
        reset: true,
        conversation: updated ? mapImConversationRow(updated) : null,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/inbox', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      const rows = dependencies.db.listRecentInboxByConnection(connectionId, limit);
      res.json({
        items: rows.map((row) => ({
          inboxId: row.inbox_id,
          connectionId: row.connection_id,
          channelId: row.channel_id,
          externalUserId: row.external_user_id,
          sessionId: row.session_id,
          runId: row.run_id,
          status: row.status,
          errorCode: row.error_code,
          errorMessage: row.error_message,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/issues', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      const { reconciliationInbox, failedOutbox } = dependencies.db.listIssuesByConnectionId(connectionId, limit);
      res.json({
        reconciliationItems: reconciliationInbox.map((row) => ({
          inboxId: row.inbox_id,
          connectionId: row.connection_id,
          channelId: row.channel_id,
          externalUserId: row.external_user_id,
          sessionId: row.session_id,
          runId: row.run_id,
          status: row.status,
          errorCode: row.error_code,
          errorMessage: row.error_message,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        failedOutboxItems: failedOutbox.map((row) => ({
          outboxId: row.outbox_id,
          inboxId: row.inbox_id,
          connectionId: row.connection_id,
          segmentKey: row.segment_key,
          channelId: row.channel_id,
          status: row.status,
          attemptCount: row.attempt_count,
          lastError: row.last_error,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/inbox/:inboxId/acknowledge', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const inboxId = String(req.params.inboxId || '').trim();
      const updated = dependencies.db.acknowledgeReconciliationInbox(connectionId, inboxId);
      if (!updated) {
        throw new AppError('Reconciliation item not found or already archived.', {
          code: 'IM_ISSUE_NOT_FOUND',
          statusCode: 404,
        });
      }
      res.json({ acknowledged: true, inboxId });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/outbox/:outboxId/acknowledge', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = String(req.params.connectionId || '').trim();
      const outboxId = String(req.params.outboxId || '').trim();
      const ok = dependencies.db.acknowledgeFailedOutbox(connectionId, outboxId);
      if (!ok) {
        throw new AppError('Failed outbox item not found or already archived.', {
          code: 'IM_ISSUE_NOT_FOUND',
          statusCode: 404,
        });
      }
      res.json({ acknowledged: true, outboxId });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
