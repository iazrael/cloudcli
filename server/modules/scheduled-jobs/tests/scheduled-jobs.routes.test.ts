import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
// eslint-disable-next-line importx/order -- 本文件 import 分两段，第二段必须留在 HOME 重定向之后（见下方说明）
import { tmpdir } from 'node:os';

// These routes lazily boot provider modules whose synchronizers scan the
// engine data under HOME. Point HOME at a throwaway dir before anything
// scans, so a developer's — or a hosted session's — live transcripts and
// session stores cannot leak into these fixtures (the plugin git tests
// do the same for their registry import).
const fixtureHome = await mkdtemp(path.join(tmpdir(), 'scheduled-jobs-routes-home-'));
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import type { Request, Response, NextFunction } from 'express';

import { botsDb, closeConnection, initializeDatabase, scheduledJobsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import scheduledJobsRoutes from '@/modules/scheduled-jobs/scheduled-jobs.routes.js';
import {
  closeScheduledJobDispatcher,
  initializeScheduledJobDispatcher,
} from '@/modules/scheduled-jobs/services/scheduled-job-dispatcher.service.js';
import { scheduledJobsService } from '@/modules/scheduled-jobs/services/scheduled-jobs.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const SESSION_ID = 'route-session';
const TIMEZONE = 'Asia/Shanghai';

type ApiEnvelope = {
  success?: boolean;
  data?: Record<string, unknown>;
  error?: unknown;
};

/** Boots the router with an authenticated user, like server/index.ts mounts it. */
async function withRoutes(
  runTest: (request: (method: string, url: string, body?: unknown) => Promise<{ status: number; body: ApiEnvelope }>, userId: number) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'scheduled-job-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const user = userDb.createUser('routes', 'hash');
  const userId = Number(user.id);
  sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Route session');

  const app = express()
    .use(express.json())
    .use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { id: number } }).user = { id: userId };
      next();
    })
    .use('/api/scheduled-jobs', scheduledJobsRoutes)
    // Mirrors the app's error middleware: AppError becomes a JSON envelope
    // with its status and machine-readable code instead of Express's HTML page.
    .use((error: Error & { statusCode?: number; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
      res.status(error.statusCode ?? 500).json({
        success: false,
        error: { code: error.code ?? 'INTERNAL_ERROR', message: error.message },
      });
    });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const request = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${url}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed: ApiEnvelope;
      try {
        parsed = JSON.parse(text) as ApiEnvelope;
      } catch {
        parsed = { raw: text.slice(0, 400) } as ApiEnvelope;
      }
      return { status: response.status, body: parsed };
    };
    await runTest(request, userId);
  } finally {
    closeScheduledJobDispatcher();
    chatRunRegistry.clearAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const JOB_BODY = {
  name: 'Nightly checks',
  prompt: 'run the nightly checks',
  sessionMode: 'reuse',
  sessionId: SESSION_ID,
  cronExpression: '30 9 * * *',
  timezone: TIMEZONE,
};

test('the routes create, list, edit, run and delete a job', async () => {
  await withRoutes(async (request) => {
    const created = await request('POST', '/api/scheduled-jobs', JOB_BODY);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const jobId = created.body.data?.id as string;
    assert.ok(jobId);
    assert.equal(created.body.data?.provider, 'claude');

    const listed = await request('GET', '/api/scheduled-jobs');
    assert.equal(listed.status, 200);
    assert.equal((listed.body.data as unknown as unknown[]).length, 1);

    const scoped = await request('GET', `/api/scheduled-jobs?sessionId=${SESSION_ID}`);
    assert.equal((scoped.body.data as unknown as unknown[]).length, 1);
    const otherScope = await request('GET', '/api/scheduled-jobs?projectPath=/elsewhere');
    assert.equal((otherScope.body.data as unknown as unknown[]).length, 0);

    const paused = await request('PATCH', `/api/scheduled-jobs/${jobId}`, { enabled: false });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.data?.enabled, false);

    const runs = await request('GET', `/api/scheduled-jobs/${jobId}/runs`);
    assert.equal(runs.status, 200);
    assert.deepEqual(runs.body.data, []);

    const deleted = await request('DELETE', `/api/scheduled-jobs/${jobId}`);
    assert.equal(deleted.status, 200);

    const missing = await request('DELETE', `/api/scheduled-jobs/${jobId}`);
    assert.equal(missing.status, 404);
  });
});

test('creating a job validates its transport input', async () => {
  await withRoutes(async (request) => {
    const missingName = await request('POST', '/api/scheduled-jobs', { ...JOB_BODY, name: '' });
    assert.equal(missingName.status, 400);
    assert.equal((missingName.body.error as { code?: string }).code, 'INVALID_SCHEDULED_JOB');

    const badCron = await request('POST', '/api/scheduled-jobs', { ...JOB_BODY, cronExpression: 'every day' });
    assert.equal(badCron.status, 400);
    assert.equal((badCron.body.error as { code?: string }).code, 'INVALID_CRON_EXPRESSION');

    const unknownSession = await request('POST', '/api/scheduled-jobs', { ...JOB_BODY, sessionId: 'nope' });
    assert.equal(unknownSession.status, 404);
    assert.equal((unknownSession.body.error as { code?: string }).code, 'SESSION_NOT_FOUND');
  });
});

test('run now answers 202 with the opened run', async () => {
  await withRoutes(async (request) => {
    initializeScheduledJobDispatcher({
      hasRuntime: () => true,
      run: async () => {},
      abort: async () => true,
    } as never);

    const created = await request('POST', '/api/scheduled-jobs', JOB_BODY);
    const jobId = created.body.data?.id as string;

    const started = await request('POST', `/api/scheduled-jobs/${jobId}/run`);
    assert.equal(started.status, 202);
    assert.ok(started.body.data?.runId);
  });
});

test('scheduled-jobs routes create and filter Bot-bound new-mode jobs and expose botId', async () => {
  await withRoutes(async (request) => {
    const session = sessionsDb.getSessionById(SESSION_ID);
    assert.ok(session?.project_path);

    const bot = botsDb.create({
      projectPath: session.project_path,
      slug: 'sched-route-bot',
      name: '定时路由 Bot',
      defaultProvider: 'claude',
    });

    // Create a new-mode scheduled job bound directly to botId (inherits provider & projectPath from Bot).
    const createdBotJob = await request('POST', '/api/scheduled-jobs', {
      name: 'Bot daily check',
      prompt: '核对阻塞项',
      sessionMode: 'new',
      botId: bot.bot_id,
      cronExpression: '0 10 * * *',
      timezone: TIMEZONE,
    });
    assert.equal(createdBotJob.status, 201, JSON.stringify(createdBotJob.body));
    assert.equal(createdBotJob.body.data?.botId, bot.bot_id);
    assert.equal(createdBotJob.body.data?.provider, 'claude');

    // Also create a plain job with no Bot.
    const plainJob = await request('POST', '/api/scheduled-jobs', JOB_BODY);
    assert.equal(plainJob.status, 201);
    assert.equal(plainJob.body.data?.botId, null);

    // Filter by botId returns only the Bot-bound job.
    const filtered = await request('GET', `/api/scheduled-jobs?botId=${encodeURIComponent(bot.bot_id)}`);
    assert.equal(filtered.status, 200);
    const items = filtered.body.data as unknown as Array<Record<string, unknown>>;
    assert.equal(items.length, 1);
    assert.equal(items[0].botId, bot.bot_id);

    // Mismatched botId on a reuse job is rejected with 400.
    const mismatch = await request('POST', '/api/scheduled-jobs', {
      ...JOB_BODY,
      botId: bot.bot_id,
    });
    assert.equal(mismatch.status, 400);
    assert.equal((mismatch.body.error as { code?: string }).code, 'INVALID_SCHEDULED_JOB');
  });
});

test('archived Bot rejects creating/enabling reuse & new jobs (including one-off re-arm), allows editing disabled jobs, and claimDue never consumes unrunnable one-offs', async () => {
  await withRoutes(async (request, userId) => {
    const session = sessionsDb.getSessionById(SESSION_ID);
    assert.ok(session?.project_path);

    const bot = botsDb.create({
      projectPath: session.project_path,
      slug: 'release-check-archived',
      name: '发布检查',
      defaultProvider: 'claude',
    });

    const botSessionId = 'bot-reuse-session';
    sessionsDb.createAppSession(botSessionId, 'claude', session.project_path, 'Bot Reuse Session');
    sessionsDb.setSessionBotId(botSessionId, bot.bot_id);

    const futureRunAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const laterRunAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

    // Create one recurring reuse job and one one-off reuse job while the Bot is active.
    const createdRecurring = await request('POST', '/api/scheduled-jobs', {
      name: '发布巡检',
      prompt: '检查发布阻塞项',
      sessionMode: 'reuse',
      sessionId: botSessionId,
      cronExpression: '0 9 * * *',
      timezone: TIMEZONE,
    });
    assert.equal(createdRecurring.status, 201);
    const recurringId = createdRecurring.body.data?.id as string;

    const createdOnce = await request('POST', '/api/scheduled-jobs', {
      name: '单次发版检查',
      prompt: '确认迁移脚本',
      sessionMode: 'reuse',
      sessionId: botSessionId,
      runAt: futureRunAt,
      timezone: TIMEZONE,
    });
    assert.equal(createdOnce.status, 201);
    const onceId = createdOnce.body.data?.id as string;

    // Archive the Bot (atomically disables bound jobs).
    botsDb.transitionStatusAndDisableScheduledJobs(bot.bot_id, 'archived');
    assert.equal(scheduledJobsDb.getById(userId, recurringId)?.enabled, 0);
    assert.equal(scheduledJobsDb.getById(userId, onceId)?.enabled, 0);

    // 1. Creating new-mode OR reuse-mode jobs (recurring or one-off) for archived Bot -> 409 BOT_INACTIVE.
    const createNewRejected = await request('POST', '/api/scheduled-jobs', {
      name: '归档 Bot 新建任务',
      prompt: '不应创建',
      sessionMode: 'new',
      botId: bot.bot_id,
      runAt: futureRunAt,
      timezone: TIMEZONE,
    });
    assert.equal(createNewRejected.status, 409);
    assert.equal((createNewRejected.body.error as { code?: string }).code, 'BOT_INACTIVE');

    const createReuseRejected = await request('POST', '/api/scheduled-jobs', {
      name: '归档 Bot 复用一次性任务',
      prompt: '不应创建',
      sessionMode: 'reuse',
      sessionId: botSessionId,
      runAt: futureRunAt,
      timezone: TIMEZONE,
    });
    assert.equal(createReuseRejected.status, 409);
    assert.equal((createReuseRejected.body.error as { code?: string }).code, 'BOT_INACTIVE');

    // 2. Enabling or re-arming a disabled job via new `runAt` for archived Bot -> 409 BOT_INACTIVE.
    const enableRejected = await request('PATCH', `/api/scheduled-jobs/${recurringId}`, {
      enabled: true,
    });
    assert.equal(enableRejected.status, 409);
    assert.equal((enableRejected.body.error as { code?: string }).code, 'BOT_INACTIVE');

    const rearmOnceRejected = await request('PATCH', `/api/scheduled-jobs/${onceId}`, {
      runAt: laterRunAt,
    });
    assert.equal(rearmOnceRejected.status, 409);
    assert.equal((rearmOnceRejected.body.error as { code?: string }).code, 'BOT_INACTIVE');

    // 3. Editing a disabled job while keeping it disabled succeeds.
    const editDisabled = await request('PATCH', `/api/scheduled-jobs/${onceId}`, {
      name: '单次发版检查（待恢复后开启）',
      runAt: laterRunAt,
      enabled: false,
    });
    assert.equal(editDisabled.status, 200, JSON.stringify(editDisabled.body));
    assert.equal(editDisabled.body.data?.name, '单次发版检查（待恢复后开启）');
    assert.equal(editDisabled.body.data?.enabled, false);

    // 4. Even if a due one-off job row for an archived Bot is somehow enabled in DB,
    //    `claimDue` skips it without consuming it (`enabled` stays 1, 0 runs created).
    const dueInstant = new Date(Date.now() - 5_000);
    scheduledJobsDb.update(userId, onceId, { enabled: true, runAt: dueInstant, nextRunAt: dueInstant });
    const claimed = scheduledJobsService.claimDue(new Date());
    assert.equal(claimed.length, 0);
    assert.equal(scheduledJobsDb.getById(userId, onceId)?.enabled, 1);
    assert.equal(scheduledJobsService.listRuns(userId, onceId).length, 0);
  });
});

test('PATCH forwards provider for unbound jobs and rejects mismatched provider on bound reuse jobs', async () => {
  await withRoutes(async (request) => {
    const session = sessionsDb.getSessionById(SESSION_ID);
    assert.ok(session?.project_path);

    const createdNew = await request('POST', '/api/scheduled-jobs', {
      name: 'New switch route test',
      prompt: 'run checks',
      sessionMode: 'new',
      provider: 'claude',
      projectPath: session.project_path,
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto' },
      cronExpression: '0 9 * * *',
      timezone: TIMEZONE,
    });
    assert.equal(createdNew.status, 201);
    const newJobId = createdNew.body.data?.id as string;

    const switched = await request('PATCH', `/api/scheduled-jobs/${newJobId}`, {
      provider: 'codex',
    });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.equal(switched.body.data?.provider, 'codex');
    assert.equal((switched.body.data?.options as Record<string, unknown>)?.model, undefined);
    assert.equal((switched.body.data?.options as Record<string, unknown>)?.effort, undefined);
    assert.equal((switched.body.data?.options as Record<string, unknown>)?.permissionMode, 'default');

    const createdBound = await request('POST', '/api/scheduled-jobs', JOB_BODY);
    assert.equal(createdBound.status, 201);
    const boundJobId = createdBound.body.data?.id as string;

    const rejected = await request('PATCH', `/api/scheduled-jobs/${boundJobId}`, {
      provider: 'codex',
    });
    assert.equal(rejected.status, 400);
    assert.equal((rejected.body.error as { code?: string }).code, 'INVALID_SCHEDULED_JOB');
  });
});
