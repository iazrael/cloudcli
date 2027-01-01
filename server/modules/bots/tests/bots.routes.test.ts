import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import {
  botsDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import type { BotMemoryManager } from '../bot-memory-manager.service.js';
import { createBotsRouter } from '../bots.routes.js';
import { setBotDeactivationHook } from '../bots.service.js';

type ApiEnvelope = {
  success?: boolean;
  data?: Record<string, unknown>;
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
};

type RoutesTestContext = {
  projectPath: string;
  userId: number;
  memoryManager: BotMemoryManager;
  deactivatedEvents: Array<{ botId: string; reason: string }>;
  request: (method: string, url: string, body?: unknown) => Promise<{ status: number; body: ApiEnvelope }>;
};

const LOOPBACK_HOST = '127.0.0.1';

function readData(body: ApiEnvelope): Record<string, unknown> {
  assert.ok(body.data, `Expected response data in ${JSON.stringify(body)}`);
  return body.data;
}

function readBot(body: ApiEnvelope): Record<string, unknown> {
  const bot = readData(body).bot as Record<string, unknown> | undefined;
  assert.ok(bot, `Expected data.bot in ${JSON.stringify(body)}`);
  return bot;
}

async function withBotsRoutes(runTest: (ctx: RoutesTestContext) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bots-routes-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const projectPath = path.join(tempDir, 'workspace-routes');
  await mkdir(projectPath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  const user = userDb.createUser('bots-route-tester', 'hash-placeholder');
  const createdProject = projectsDb.createProjectPath(projectPath, 'Bots Route Workspace');
  assert.ok(createdProject.project);

  const memoryManager = createBotMemoryManager({ externalProviders: [] });
  const deactivatedEvents: Array<{ botId: string; reason: string }> = [];
  setBotDeactivationHook((botId, reason) => {
    deactivatedEvents.push({ botId, reason });
  });

  const app = express()
    .use(express.json())
    .use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { id: number } }).user = { id: Number(user.id) };
      next();
    })
    .use('/api/bots', createBotsRouter({ memoryManager }))
    .use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({
          success: false,
          error: { code: err.code, message: err.message, details: err.details },
        });
        return;
      }
      res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
    });

  const server = app.listen(0, LOOPBACK_HOST);
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://${LOOPBACK_HOST}:${port}`;
    const request = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(`${baseUrl}${url}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed: ApiEnvelope = {};
      try {
        parsed = JSON.parse(text) as ApiEnvelope;
      } catch {
        parsed = {};
      }
      return { status: response.status, body: parsed };
    };

    await runTest({
      projectPath: createdProject.project.project_path,
      userId: Number(user.id),
      memoryManager,
      deactivatedEvents,
      request,
    });
  } finally {
    setBotDeactivationHook(null);
    memoryManager.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

test('Bot summaries only count own live sessions; UTC-equivalent dates tie by rowid and an archived newer session never wins', async () => {
  await withBotsRoutes(async ({ projectPath, request }) => {
    const primary = botsDb.create({ projectPath, name: 'First', slug: 'first' });
    const otherPath = projectPath + '-other';
    await mkdir(otherPath);
    const other = botsDb.create({ projectPath: otherPath, name: 'Other', slug: 'other' });
    const insert = getConnection().prepare(`
      INSERT INTO sessions(session_id, project_path, bot_id, isArchived, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?)`);
    insert.run('one', projectPath, primary.bot_id, 0, '2024-01-01', '2025-01-02 02:00:00');
    insert.run('two', projectPath, primary.bot_id, 0, '2025-01-02T03:00:00+01:00', null);
    insert.run('archived', projectPath, primary.bot_id, 1, '2030-01-01', null);
    insert.run('other', otherPath, other.bot_id, 0, '2031-01-01', null);

    const detail = readBot((await request('GET', '/api/bots/' + primary.bot_id)).body);
    const global = readData((await request('GET', '/api/bots')).body).bots as Record<string, unknown>[];
    assert.deepEqual(global.map(b => [b.botId, b.activeSessionCount, b.latestSessionId]),
      [[primary.bot_id, 2, 'two'], [other.bot_id, 1, 'other']]);
    assert.deepEqual(global[0], detail);
  });
});

test('/api/bots covers CRUD, cross-project listing, permission elevation guard, working-state patch, and archive/resume lifecycle', async () => {
  await withBotsRoutes(async ({ projectPath, userId, memoryManager, deactivatedEvents, request }) => {
    // Omitting projectPath lists Bots across all non-archived projects (initially empty).
    const initialAll = await request('GET', '/api/bots');
    assert.equal(initialAll.status, 200);
    assert.deepEqual(readData(initialAll.body).bots, []);

    // Unconfirmed bypassPermissions is refused with 400.
    const unconfirmedBypass = await request('POST', '/api/bots', {
      projectPath,
      name: '危险助手',
      slug: 'unsafe-bot',
      permissionMode: 'bypassPermissions',
    });
    assert.equal(unconfirmedBypass.status, 400);
    assert.equal(unconfirmedBypass.body.error?.code, 'BOT_ELEVATED_PERMISSION_CONFIRMATION_REQUIRED');

    // Create Bot with default approval mode.
    const created = await request('POST', '/api/bots', {
      projectPath,
      name: '发布检查',
      slug: 'release-check',
      defaultProvider: 'claude',
      defaultModel: 'claude-sonnet-4',
      defaultEffort: 'high',
      soulPrompt: '负责发布前回归验证。',
      workingState: {
        activeGoals: ['核对发版清单'],
        blockers: [],
        nextWakeupNote: '明日 9 点巡检',
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const bot = readBot(created.body);
    const botId = bot.botId as string;
    assert.ok(botId);
    const board = await request('GET', `/api/bots/${botId}/agenda`);
    assert.equal(board.status, 200);
    const boardData = readData(board.body) as { settings: { enabled: boolean }; activeItems: Array<{ title: string }> };
    assert.equal(boardData.settings.enabled, false);
    assert.equal(boardData.activeItems[0]?.title, '核对发版清单');
    const badSettings = await request('PUT', `/api/bots/${botId}/agenda/settings`, { enabled: false, extraField: 1 });
    assert.equal(badSettings.status, 400);
    assert.equal(bot.permissionMode, 'acceptEdits');
    assert.equal(bot.defaultProvider, 'claude');
    assert.equal(bot.scheduledJobCount, 0);
    assert.equal(bot.activeSessionCount, 0);

    // Attach one enabled scheduled job so list/detail counts and pause cascade can be verified.
    const job = scheduledJobsDb.create({
      userId,
      name: '发布巡检任务',
      provider: 'claude',
      projectPath,
      sessionId: null,
      sessionMode: 'new',
      rotateAfterDays: null,
      prompt: '检查阻断项',
      options: {},
      cronExpression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
      botId,
    });

    const listed = await request('GET', `/api/bots?projectPath=${encodeURIComponent(projectPath)}`);
    assert.equal(listed.status, 200);
    const listedBots = readData(listed.body).bots as Array<Record<string, unknown>>;
    assert.equal(listedBots.length, 1);
    assert.equal(listedBots[0].botId, botId);
    assert.equal(listedBots[0].scheduledJobCount, 1);
    assert.equal(listedBots[0].enabledScheduledJobCount, 1);

    // Omitting projectPath returns Bots across active projects, excluding archived projects.
    const archivedProjectPath = `${projectPath}-archived`;
    projectsDb.createProjectPath(archivedProjectPath, 'Archived Workspace');
    await request('POST', '/api/bots', {
      projectPath: archivedProjectPath,
      name: '归档项目 Bot',
      slug: 'archived-proj-bot',
    });
    projectsDb.updateProjectIsArchived(archivedProjectPath, true);

    const globalListed = await request('GET', '/api/bots');
    assert.equal(globalListed.status, 200);
    const globalBots = readData(globalListed.body).bots as Array<Record<string, unknown>>;
    assert.equal(globalBots.length, 1);
    assert.equal(globalBots[0].botId, botId);

    const proposalId = botsDb.createProfileProposal(botId, 'test-session', 'Updated persona');
    const invalid = await request('PUT', `/api/bots/${botId}`, { proposalId: 'bad', soulPrompt: 'Updated persona' });
    assert.equal(invalid.status, 400);
    const confirmed = await request('PUT', `/api/bots/${botId}`, { proposalId, soulPrompt: 'Updated persona' });
    assert.equal(confirmed.status, 200);
    assert.ok(botsDb.getProfileProposal(botId, proposalId)?.appliedAt);

    // Update Bot with explicit elevation confirmation.
    const updated = await request('PUT', `/api/bots/${botId}`, {
      name: '发布检查官',
      permissionMode: 'bypassPermissions',
      allowUnattendedElevation: true,
      soulPrompt: '负责发布门禁与自动化回归。',
    });
    assert.equal(updated.status, 200);
    assert.equal(readBot(updated.body).name, '发布检查官');
    assert.equal(readBot(updated.body).permissionMode, 'bypassPermissions');

    // Patch L1 working state directly and enforce 2048-byte limit.
    const patchedState = await request('PATCH', `/api/bots/${botId}/working-state`, {
      blockers: ['等待 CI 镜像'],
    });
    assert.equal(patchedState.status, 200);
    assert.deepEqual(readBot(patchedState.body).workingState, {
      activeGoals: ['核对发版清单'],
      blockers: ['等待 CI 镜像'],
      nextWakeupNote: '明日 9 点巡检',
    });

    const oversized = await request('PATCH', `/api/bots/${botId}/working-state`, {
      nextWakeupNote: '阻'.repeat(700),
    });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.body.error?.code, 'BOT_WORKING_STATE_TOO_LARGE');

    // Retain one memory record so archived read-only guarantees can be checked end-to-end.
    const retained = await memoryManager.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '发布前必须核对增量迁移脚本',
    });

    // User-facing `/pause` endpoint is removed (schedules control automation, not Bot pause).
    const pauseRoute = await request('POST', `/api/bots/${botId}/pause`);
    assert.equal(pauseRoute.status, 404);

    // Archive Bot -> disables scheduled job, triggers deactivation hook, hides from default list,
    // and enforces read-only workbench & memory writes.
    const archived = await request('POST', `/api/bots/${botId}/archive`);
    assert.equal(archived.status, 200);
    assert.equal(readBot(archived.body).status, 'archived');
    assert.equal(readData(archived.body).disabledJobCount, 1);
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);
    assert.deepEqual(deactivatedEvents, [{ botId, reason: 'archived' }]);

    const activeList = await request('GET', `/api/bots?projectPath=${encodeURIComponent(projectPath)}`);
    assert.equal((readData(activeList.body).bots as unknown[]).length, 0);

    const allList = await request(
      'GET',
      `/api/bots?projectPath=${encodeURIComponent(projectPath)}&includeArchived=true`,
    );
    assert.equal((readData(allList.body).bots as unknown[]).length, 1);

    // Archived Bot rejects working-state patch and memory invalidation with 409 BOT_INACTIVE,
    // while keeping memory history readable.
    const archivedMemoryRead = await request('GET', `/api/bots/${botId}/memory`);
    assert.equal(archivedMemoryRead.status, 200);
    assert.equal(readData(archivedMemoryRead.body).total, 1);

    const blockedWorkbenchWrite = await request('PATCH', `/api/bots/${botId}/working-state`, {
      blockers: ['归档期拒绝写入'],
    });
    assert.equal(blockedWorkbenchWrite.status, 409);
    assert.equal(blockedWorkbenchWrite.body.error?.code, 'BOT_INACTIVE');

    const blockedMemoryInvalidate = await request(
      'POST',
      `/api/bots/${botId}/memory/${encodeURIComponent(retained.record.recordId)}/invalidate`,
      {},
    );
    assert.equal(blockedMemoryInvalidate.status, 409);
    assert.equal(blockedMemoryInvalidate.body.error?.code, 'BOT_INACTIVE');

    // Resume Bot -> active again, previously disabled scheduled job stays disabled, writes re-enabled.
    const resumed = await request('POST', `/api/bots/${botId}/resume`);
    assert.equal(resumed.status, 200);
    assert.equal(readBot(resumed.body).status, 'active');
    assert.equal(readBot(resumed.body).enabledScheduledJobCount, 0);

    const allowedWorkbenchWrite = await request('PATCH', `/api/bots/${botId}/working-state`, {
      nextWakeupNote: '恢复后继续巡检',
    });
    assert.equal(allowedWorkbenchWrite.status, 200);

    const allowedMemoryInvalidate = await request(
      'POST',
      `/api/bots/${botId}/memory/${encodeURIComponent(retained.record.recordId)}/invalidate`,
      {},
    );
    assert.equal(allowedMemoryInvalidate.status, 200);

    // Unknown botId returns 404.
    const missing = await request('GET', '/api/bots/nonexistent-bot');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error?.code, 'BOT_NOT_FOUND');
  });
});

test('/api/bots/:botId/sessions opens or reuses a Bot-bound session and blocks inactive Bots', async () => {
  await withBotsRoutes(async ({ projectPath, request }) => {
    const created = await request('POST', '/api/bots', {
      projectPath,
      name: '巡检助手',
      slug: 'patrol-bot',
      defaultProvider: 'codex',
      defaultModel: 'gpt-5',
      defaultEffort: 'medium',
      permissionMode: 'acceptEdits',
    });
    assert.equal(created.status, 201);
    const botId = readBot(created.body).botId as string;

    // First call creates a fresh bound session (201) carrying Bot defaults.
    const first = await request('POST', `/api/bots/${botId}/sessions`, {
      initialMessage: '开始今日巡检',
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const firstSessionId = readData(first.body).sessionId as string;
    assert.ok(firstSessionId);
    assert.equal(readData(first.body).reused, false);
    assert.equal(readData(first.body).botId, botId);
    assert.equal(readData(first.body).provider, 'codex');

    const storedFirst = sessionsDb.getSessionById(firstSessionId);
    assert.equal(storedFirst?.bot_id, botId);
    assert.equal(storedFirst?.model, 'gpt-5');
    assert.equal(storedFirst?.effort, 'medium');
    assert.equal(storedFirst?.permission_mode, 'acceptEdits');

    // Second call with default reuseLatest reuses the existing active session (200).
    const reused = await request('POST', `/api/bots/${botId}/sessions`, {});
    assert.equal(reused.status, 200);
    assert.equal(readData(reused.body).sessionId, firstSessionId);
    assert.equal(readData(reused.body).reused, true);

    // Calling with reuseLatest: false opens a distinct fresh bound session (201).
    const fresh = await request('POST', `/api/bots/${botId}/sessions`, { reuseLatest: false });
    assert.equal(fresh.status, 201);
    assert.notEqual(readData(fresh.body).sessionId, firstSessionId);
    assert.equal(readData(fresh.body).reused, false);

    // Summary reflects both active sessions.
    const detail = await request('GET', `/api/bots/${botId}`);
    assert.equal(detail.status, 200);
    assert.equal(readBot(detail.body).activeSessionCount, 2);

    // Archived Bot cannot open new sessions (409 BOT_INACTIVE).
    await request('POST', `/api/bots/${botId}/archive`);
    const blocked = await request('POST', `/api/bots/${botId}/sessions`, {});
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error?.code, 'BOT_INACTIVE');
  });
});

test('/api/bots/:botId/memory supports query/filter pagination, manual invalidation, and atomic index rebuild', async () => {
  await withBotsRoutes(async ({ projectPath, memoryManager, request }) => {
    const created = await request('POST', '/api/bots', {
      projectPath,
      name: '记忆助手',
      slug: 'memory-bot',
    });
    const botId = readBot(created.body).botId as string;

    const r1 = await memoryManager.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '发版前必须验证数据库迁移回滚脚本',
      tags: ['release', 'migration'],
      importance: 5,
      sourceSessionId: 'sess-src-1',
      whenCondition: '变更 schema 时',
      evidenceNote: 'PR #86',
    });
    const r2 = await memoryManager.retain({
      botId,
      tier: 'episodic',
      category: 'observation',
      content: '今天构建缓存命中率下降到 40%',
      tags: ['build'],
      importance: 3,
      sourceSessionId: 'sess-src-2',
    });

    // Default list returns only active long-term (`semantic`) records, excluding legacy episodic logs.
    const all = await request('GET', `/api/bots/${botId}/memory?limit=1&offset=0`);
    assert.equal(all.status, 200);
    assert.equal(readData(all.body).total, 1);
    assert.equal(readData(all.body).hasMore, false);
    assert.equal((readData(all.body).records as Array<Record<string, unknown>>)[0]?.recordId, r1.record.recordId);

    // Explicit `?tier=episodic` still inspects legacy episodic ledger records when needed.
    const legacyEpisodic = await request('GET', `/api/bots/${botId}/memory?tier=episodic`);
    assert.equal(legacyEpisodic.status, 200);
    assert.equal(readData(legacyEpisodic.body).total, 1);

    // Query + tier filter finds the matching semantic decision.
    const queried = await request(
      'GET',
      `/api/bots/${botId}/memory?query=${encodeURIComponent('数据库迁移')}&tier=semantic`,
    );
    assert.equal(queried.status, 200);
    const queriedRecords = readData(queried.body).records as Array<Record<string, unknown>>;
    assert.equal(queriedRecords.length, 1);
    assert.equal(queriedRecords[0].recordId, r1.record.recordId);
    assert.equal(queriedRecords[0].sourceSessionId, 'sess-src-1');

    // Invalid filter value returns 400 INVALID_QUERY_PARAMETER.
    const badTier = await request('GET', `/api/bots/${botId}/memory?tier=unknown`);
    assert.equal(badTier.status, 400);
    assert.equal(badTier.body.error?.code, 'INVALID_QUERY_PARAMETER');

    // Invalidate r2 via REST with opId idempotency.
    const invalidated = await request('POST', `/api/bots/${botId}/memory/${r2.record.recordId}/invalidate`, {
      opId: 'ui-inv-1',
    });
    assert.equal(invalidated.status, 200);
    assert.equal(readData(invalidated.body).targetRecordId, r2.record.recordId);
    assert.equal(readData(invalidated.body).deduplicated, false);

    const retryInvalidated = await request('POST', `/api/bots/${botId}/memory/${r2.record.recordId}/invalidate`, {
      opId: 'ui-inv-1',
    });
    assert.equal(retryInvalidated.status, 200);
    assert.equal(readData(retryInvalidated.body).deduplicated, true);

    // Active listing excludes r2; includeInvalidated=true includes r2 (even under keyword search).
    const activeOnly = await request('GET', `/api/bots/${botId}/memory`);
    assert.equal(readData(activeOnly.body).total, 1);
    const withInvalidated = await request(
      'GET',
      `/api/bots/${botId}/memory?includeInvalidated=true&tier=episodic&query=${encodeURIComponent('构建缓存')}`,
    );
    assert.equal(withInvalidated.status, 200);
    const auditRecords = readData(withInvalidated.body).records as Array<Record<string, unknown>>;
    assert.equal(auditRecords.length, 1);
    assert.equal(auditRecords[0].recordId, r2.record.recordId);
    assert.equal(auditRecords[0].invalidated, true);

    // Rebuild index from ledger keeps active count = 1 and never resurrects r2.
    const rebuilt = await request('POST', `/api/bots/${botId}/memory/rebuild`);
    assert.equal(rebuilt.status, 200);
    assert.equal(readData(rebuilt.body).indexedCount, 1);
    assert.ok((readData(rebuilt.body).appliedOffset as number) > 0);

    // Unknown botId returns 404 without creating storage directories.
    const missingBotMem = await request('GET', '/api/bots/unknown-bot-id/memory');
    assert.equal(missingBotMem.status, 404);
    assert.equal(missingBotMem.body.error?.code, 'BOT_NOT_FOUND');

    // DELETE /api/bots/:botId rejects active Bots with 409 BOT_NOT_ARCHIVED.
    const rejectActiveDelete = await request('DELETE', `/api/bots/${botId}`);
    assert.equal(rejectActiveDelete.status, 409);
    assert.equal(rejectActiveDelete.body.error?.code, 'BOT_NOT_ARCHIVED');

    // Archiving then calling DELETE /api/bots/:botId succeeds and returns 404 on subsequent lookup.
    const archivedForDelete = await request('POST', `/api/bots/${botId}/archive`);
    assert.equal(archivedForDelete.status, 200);

    const deletedRes = await request('DELETE', `/api/bots/${botId}?cleanWorkspaceMeta=true`);
    assert.equal(deletedRes.status, 200);
    assert.equal(readData(deletedRes.body).botId, botId);

    const afterDelete = await request('GET', `/api/bots/${botId}`);
    assert.equal(afterDelete.status, 404);
    assert.equal(afterDelete.body.error?.code, 'BOT_NOT_FOUND');
  });
});

test('/api/bots/:botId/memory hides expired records by default and honors includeExpired', async () => {
  await withBotsRoutes(async ({ projectPath, memoryManager, request }) => {
    const created = await request('POST', '/api/bots', {
      projectPath,
      name: '过期过滤助手',
      slug: 'expired-filter-bot',
    });
    const botId = readBot(created.body).botId as string;

    const active = await memoryManager.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '保留长期发布规范',
    });
    const expired = await memoryManager.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '临时冻结窗口已结束',
      nowMs: Date.now() - 120_000,
      validUntilMs: Date.now() - 60_000,
    });

    const withoutExpired = await request('GET', `/api/bots/${botId}/memory`);
    assert.equal(withoutExpired.status, 200);
    assert.equal(readData(withoutExpired.body).total, 1);
    assert.deepEqual(
      (readData(withoutExpired.body).records as Array<Record<string, unknown>>).map((r) => r.recordId),
      [active.record.recordId],
    );

    const withExpired = await request('GET', `/api/bots/${botId}/memory?includeExpired=true`);
    assert.equal(withExpired.status, 200);
    assert.equal(readData(withExpired.body).total, 2);
    const ids = (readData(withExpired.body).records as Array<Record<string, unknown>>).map((r) => r.recordId);
    assert.ok(ids.includes(active.record.recordId));
    assert.ok(ids.includes(expired.record.recordId));

    const badParam = await request('GET', `/api/bots/${botId}/memory?includeExpired=maybe`);
    assert.equal(badParam.status, 400);
  });
});

test('/api/bots/settings/embedding/{test,models} reject invalid payloads with 400', async () => {
  await withBotsRoutes(async ({ request }) => {
    const badTest = await request('POST', '/api/bots/settings/embedding/test', {
      endpointUrl: 'ftp://invalid.example.com',
      model: 'bge-m3',
    });
    assert.equal(badTest.status, 400);

    const badModels = await request('POST', '/api/bots/settings/embedding/models', {
      endpointUrl: 'not-a-url',
    });
    assert.equal(badModels.status, 400);
  });
});

test('retired provider returns 410 consistently for consolidation overrides and bot automation', async () => {
  await withBotsRoutes(async ({ request, projectPath }) => {
    const created = await request('POST', '/api/bots', {
      projectPath,
      name: 'RetiredCheckBot',
      defaultProvider: 'claude',
    });
    assert.equal(created.status, 201);
    const botId = String(readData(created.body).botId);

    const retiredOverride = await request('PUT', '/api/bots/settings/consolidation', {
      mode: 'bot_default',
      overrides: {
        dream: { mode: 'custom', provider: 'cursor', model: 'auto' },
      },
    });
    assert.equal(retiredOverride.status, 410);
    assert.equal(retiredOverride.body.error?.code, 'PROVIDER_RETIRED');

    const retiredAgendaOverride = await request('PUT', '/api/bots/settings/consolidation', {
      mode: 'bot_default',
      overrides: {
        agenda_check: { mode: 'custom', provider: 'cursor', model: 'auto' },
      },
    });
    assert.equal(retiredAgendaOverride.status, 410);
    assert.equal(retiredAgendaOverride.body.error?.code, 'PROVIDER_RETIRED');

    const retiredTitleOverride = await request('PUT', '/api/bots/settings/consolidation', {
      mode: 'bot_default',
      overrides: {
        title_generation: { mode: 'custom', provider: 'cursor', model: 'auto' },
      },
    });
    assert.equal(retiredTitleOverride.status, 410);
    assert.equal(retiredTitleOverride.body.error?.code, 'PROVIDER_RETIRED');

    const retiredAutomation = await request('PUT', `/api/bots/${botId}/automation`, {
      agendaCheckProvider: 'cursor',
    });
    assert.equal(retiredAutomation.status, 410);
    assert.equal(retiredAutomation.body.error?.code, 'PROVIDER_RETIRED');
  });
});
