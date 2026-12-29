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

import type { BotsRuntime } from '@/modules/bots/index.js';
import { userDb } from '@/modules/database/index.js';
import type { ImInboxRow, ImModuleHealthStatus } from '@/shared/types.js';
import { AppError, IS_PLATFORM } from '@/shared/utils.js';

import { createWeixinLoginService } from './im-weixin-login.service.js';
import { createBindingSchema, createConnectionSchema, createImConnectionService, testDraftSchema, updateConnectionSchema } from './im-connection.service.js';
import type { ImConnectionManager } from './im-connection-manager.service.js';
import type { ImCredentialsService } from './im-credentials.service.js';
import { mapImConnectionRow, mapImConversationRow, mapImIdentityBindingRow } from './im-database.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import type { ImMetricsService } from './im-metrics.service.js';
import type { ImPlatformDriverOverridesMap } from './im-platform-registry.service.js';

function mapInboxItem(row: ImInboxRow) {
  return {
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
  };
}

function requireAuthenticatedUserId(req: express.Request): number {
  const user = (req as express.Request & { user?: { id?: number | string } }).user;
  const parsed = typeof user?.id === 'number' ? user.id : Number(user?.id);
  if (IS_PLATFORM || !Number.isSafeInteger(parsed) || parsed <= 0 || !userDb.getUserById(parsed)) {
    throw new AppError('Authenticated user is required.', {
      code: 'AUTH_USER_REQUIRED',
      statusCode: 401,
    });
  }
  return parsed;
}

/**
 * Normalizes route connection IDs so access checks and handlers target the exact same key.
 * Consumers: `im-channels.routes.ts` and `im-weixin-login.test.ts`.
 */
export const normalizeImConnectionId = (raw: unknown): string => typeof raw === 'string' ? raw.trim() : '';
const connectionKey = (req: express.Request): string => normalizeImConnectionId(req.params.connectionId);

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
  metrics?: ImMetricsService;
  driverOverrides?: ImPlatformDriverOverridesMap;
  /** Test-only injection of an isolated login transport; never read from HTTP. */
  weixinLogin?: Pick<Parameters<typeof createWeixinLoginService>[0], 'loadLogin' | 'canManage'>;
}): express.Router {
  const router = express.Router();
  const connections = createImConnectionService(dependencies);

  const assertImHealthy = (): void => {
    const health = dependencies.getHealthStatus();
    if (health.status === 'disabled_error') {
      throw new AppError(`IM channels subsystem is disabled: ${health.reason ?? 'im.db error'}`, {
        code: 'IM_SUBSYSTEM_DISABLED',
        statusCode: 503,
      });
    }
  };

  const wx = createWeixinLoginService({ ...dependencies, ...dependencies.weixinLogin });
  const principalId = (req: express.Request): number | undefined =>
    (req as express.Request & { user?: { id?: number } }).user?.id;
  // Apply the same owner boundary to all existing connection actions, including future ones.
  // Unlike QR enrollment, revocation must remain available to the owner of an archived Bot.
  router.use('/connections/:connectionId', (req, _res, next) => {
    try {
      assertImHealthy();
      connections.assertAccess(connectionKey(req), principalId(req));
      next();
    } catch (err) { next(err); }
  });
  const loginPath = '/bots/:botId/weixin/login';
  router.use(loginPath, (_req, res, next) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  function identity(req: express.Request): [string, number] {
    assertImHealthy();
    const id = principalId(req);
    if (IS_PLATFORM || !Number.isSafeInteger(id) || !id || id <= 0) throw new AppError('Web login required.', { code: 'AUTH_USER_REQUIRED', statusCode: 401 });
    return [String(req.params.botId), id];
  }
  router.post(loginPath, async (req, res, next) => {
    try {
      const { connectionId } = parseBody(z.object({ connectionId: z.string().uuid().optional() }).strict(), req.body ?? {});
      res.status(201).json(await wx.start(...identity(req), connectionId));
    } catch (e) { next(e); }
  });
  router.get(loginPath + '/:id', (req, res, next) => {
    try { res.json(wx.status(...identity(req), String(req.params.id))); } catch (e) { next(e); }
  });
  router.post(loginPath + '/:id/pin', (req, res, next) => {
    try {
      const { pin } = parseBody(z.object({ pin: z.string().regex(/^\d{1,16}$/) }).strict(), req.body);
      res.json(wx.pin(...identity(req), String(req.params.id), pin));
    } catch (e) { next(e); }
  });
  router.delete(loginPath + '/:id', (req, res, next) => {
    try { wx.cancel(...identity(req), String(req.params.id)); res.sendStatus(204); } catch (e) { next(e); }
  });
  router.post(loginPath + '/:id/commit', async (req, res, next) => {
    try { res.json(await wx.commit(...identity(req), String(req.params.id))); } catch (e) { next(e); }
  });

  router.get('/health', (req, res) => {
    const health = dependencies.getHealthStatus();
    if (req.query.includeMetrics === '0') {
      res.json({ health });
      return;
    }
    if (!dependencies.db.isHealthy() || !dependencies.metrics) {
      res.json({ health, metrics: null });
      return;
    }
    try {
      const visibleConnections = connections.listVisibleByPrincipal(principalId(req));
      const metrics = dependencies.metrics.getSnapshot({
        visibleConnections,
        isTransportActive: (connectionId) => Boolean(dependencies.connectionManager.getActiveTransport(connectionId)),
      });
      res.json({ health, metrics });
    } catch (error) {
      console.warn('[ImChannels] Failed to collect operational metrics snapshot:', error instanceof Error ? error.message : String(error));
      res.json({ health, metrics: null });
    }
  });

  router.get('/bots/:botId/connections', (req, res, next) => {
    try {
      assertImHealthy();
      const botId = String(req.params.botId || '').trim();
      const rows = connections.listVisible(botId, principalId(req));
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
      const payload = parseBody(createConnectionSchema, req.body);
      const latest = await connections.create(botId, payload, principalId(req));
      res.status(201).json({ connection: mapImConnectionRow(latest) });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/connections/:connectionId', async (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const payload = parseBody(updateConnectionSchema, req.body);
      const latest = await connections.update(connectionId, payload);
      res.json({ connection: mapImConnectionRow(latest) });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/connections/:connectionId', async (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      await connections.remove(connectionId);
      res.json({ deleted: true, connectionId });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/test', async (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const result = await connections.test(connectionId);
      res.json({ result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/test-draft', async (req, res, next) => {
    try {
      const payload = parseBody(testDraftSchema, req.body);
      const result = await connections.testDraft(payload, principalId(req));
      res.json({ result });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/bindings', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const rows = dependencies.db.listBindingsByConnectionId(connectionId);
      res.json({ bindings: rows.map(mapImIdentityBindingRow) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/bindings', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const payload = parseBody(createBindingSchema, req.body);
      const created = connections.bind(connectionId, requireAuthenticatedUserId(req), payload);
      res.status(201).json({ binding: mapImIdentityBindingRow(created) });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/connections/:connectionId/bindings/:bindingId', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const bindingId = String(req.params.bindingId || '').trim();
      connections.unbind(connectionId, bindingId);
      res.json({ deleted: true, bindingId });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/conversations', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      res.json({ conversations: connections.listConversations(connectionId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connections/:connectionId/conversations/:conversationId/reset', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const conversationId = String(req.params.conversationId || '').trim();
      const updated = connections.reset(connectionId, conversationId);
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
      const connectionId = connectionKey(req);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      const rows = dependencies.db.listRecentInboxByConnection(connectionId, limit);
      res.json({
        items: rows.map(mapInboxItem),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connections/:connectionId/issues', (req, res, next) => {
    try {
      assertImHealthy();
      const connectionId = connectionKey(req);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      const { reconciliationInbox, failedOutbox } = dependencies.db.listIssuesByConnectionId(connectionId, limit);
      res.json({
        reconciliationItems: reconciliationInbox.map(mapInboxItem),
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
      const connectionId = connectionKey(req);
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
      const connectionId = connectionKey(req);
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
