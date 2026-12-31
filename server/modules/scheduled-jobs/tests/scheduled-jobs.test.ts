import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { setScheduledJobRotationHook } from '@/modules/scheduled-jobs/index.js';
import type { ScheduledJobRotationEvent } from '@/modules/scheduled-jobs/index.js';
import {
  closeScheduledJobDispatcher,
  dispatchDueScheduledJobs,
  executeScheduledJobRun,
  initializeScheduledJobDispatcher,
  runScheduledJobNow,
} from '@/modules/scheduled-jobs/services/scheduled-job-dispatcher.service.js';
import { scheduledJobsService, toScheduledJobRun } from '@/modules/scheduled-jobs/services/scheduled-jobs.service.js';
import { scheduledJobsSettingsService } from '@/modules/scheduled-jobs/services/scheduled-jobs-settings.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const SESSION_ID = 'scheduled-job-session';
const CRON_EVERY_MINUTE = '* * * * *';
const TIMEZONE = 'Asia/Shanghai';

async function withIsolatedDatabase(runTest: (userId: number, projectPath: string) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'scheduled-jobs-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    const user = userDb.createUser('scheduler', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Bound session');
    await runTest(Number(user.id), tempDirectory);
  } finally {
    closeScheduledJobDispatcher();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

type RunCall = { provider: string; command: string; options: Record<string, unknown> };

function createRuntime(runs: RunCall[], behaviour: 'ok' | 'throw' | 'terminal-failed' | 'interrupted' = 'ok') {
  return {
    hasRuntime: () => true,
    run: async (provider: string, command: string, options: Record<string, unknown>) => {
      if (behaviour === 'throw') {
        throw new Error('provider exploded');
      }
      runs.push({ provider, command, options });
      if (behaviour === 'terminal-failed') {
        return { terminalStatus: 'failed' as const };
      }
      if (behaviour === 'interrupted') {
        return { terminalStatus: 'interrupted' as const };
      }
    },
    abort: async () => true,
  } as never;
}

function createReuseJob(userId: number, overrides: Record<string, unknown> = {}) {
  return scheduledJobsService.create({
    userId,
    name: 'Nightly checks',
    provider: undefined,
    projectPath: undefined,
    sessionId: SESSION_ID,
    sessionMode: 'reuse',
    prompt: 'run the nightly checks',
    options: { model: 'claude-opus-5', permissionMode: 'bypassPermissions' },
    cronExpression: CRON_EVERY_MINUTE,
    timezone: TIMEZONE,
    ...overrides,
  });
}

test('a reuse job inherits provider and workspace from its session and lists by project', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const job = createReuseJob(userId);

    assert.equal(job.provider, 'claude');
    assert.equal(job.projectPath, projectPath);
    assert.equal(job.sessionId, SESSION_ID);
    assert.equal(job.enabled, true);
    assert.ok(new Date(job.nextRunAt).getTime() > Date.now());

    assert.equal(scheduledJobsService.list(userId).length, 1);
    assert.equal(scheduledJobsService.list(userId, { projectPath }).length, 1);
    assert.equal(scheduledJobsService.list(userId, { projectPath: '/somewhere/else' }).length, 0);
    assert.equal(scheduledJobsService.list(userId, { sessionId: SESSION_ID }).length, 1);
    assert.equal(scheduledJobsService.list(userId, { sessionId: 'other' }).length, 0);
  });
});

test('a due occurrence runs in the bound session and advances the schedule', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    const firstNextRun = job.nextRunAt;

    const runs: RunCall[] = [];
    const dispatched = await dispatchDueScheduledJobs(
      createRuntime(runs),
      new Date(Date.now() + 120_000),
    );

    assert.equal(dispatched, 1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'run the nightly checks');
    assert.equal(runs[0].options.model, 'claude-opus-5');

    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].status, 'succeeded');
    assert.equal(history[0].sessionId, SESSION_ID);

    const row = scheduledJobsDb.getById(userId, job.id);
    assert.equal(row?.last_status, 'succeeded');
    assert.notEqual(row?.next_run_at, firstNextRun);
    assert.ok(new Date(row?.next_run_at ?? 0).getTime() > Date.now() + 120_000);
  });
});

test('an occurrence older than the grace window is recorded as missed, not run', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);

    const runs: RunCall[] = [];
    const dispatched = await dispatchDueScheduledJobs(
      createRuntime(runs),
      new Date(Date.now() + 30 * 60_000),
    );

    assert.equal(dispatched, 1);
    assert.equal(runs.length, 0);

    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].status, 'missed');
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'missed');
  });
});

test('a busy session is skipped instead of interrupted', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 120_000));

    assert.equal(runs.length, 0);
    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history[0].status, 'skipped');
    assert.match(history[0].error ?? '', /already in progress/);
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'skipped');
  });
});

test('a new-mode job creates a session per occurrence', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const job = scheduledJobsService.create({
      userId,
      name: 'Daily audit',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'audit the workspace',
      options: {},
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 120_000));

    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history[0].status, 'succeeded');
    assert.ok(history[0].sessionId);
    assert.notEqual(history[0].sessionId, SESSION_ID);

    const created = sessionsDb.getSessionById(history[0].sessionId as string);
    assert.equal(created?.project_path, projectPath);
    assert.match(created?.custom_name ?? '', /^Daily audit/);
  });
});

test('a new-mode job starts from the workspace\'s last model', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    sessionsDb.setSessionModel(SESSION_ID, 'claude-opus-5');
    sessionsDb.setSessionEffort(SESSION_ID, 'high');

    const job = scheduledJobsService.create({
      userId,
      name: 'Daily audit',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'audit the workspace',
      options: { permissionMode: 'bypassPermissions' },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 120_000));

    const history = scheduledJobsService.listRuns(userId, job.id);
    const created = sessionsDb.getSessionById(history[0].sessionId as string);
    // A fresh `new`-mode session has no selection of its own; it must not
    // fall through to the engine's default model.
    assert.equal(created?.model, 'claude-opus-5');
    assert.equal(created?.effort, 'high');
  });
});

test('a new-mode job follows its own last run before the workspace default', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const previousSessionId = 'previous-run-session';
    sessionsDb.createAppSession(previousSessionId, 'claude', projectPath, 'Previous run');
    sessionsDb.setSessionModel(previousSessionId, 'claude-sonnet-4-5');
    sessionsDb.setSessionEffort(previousSessionId, 'low');
    sessionsDb.setSessionModel(SESSION_ID, 'claude-opus-5');

    const job = scheduledJobsService.create({
      userId,
      name: 'Daily audit',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'audit the workspace',
      options: { permissionMode: 'bypassPermissions' },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });
    scheduledJobsDb.insertRun({
      jobId: job.id,
      sessionId: previousSessionId,
      trigger: 'schedule',
      status: 'succeeded',
    });

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 120_000));

    const history = scheduledJobsService.listRuns(userId, job.id);
    const created = sessionsDb.getSessionById(history[0].sessionId as string);
    assert.equal(created?.model, 'claude-sonnet-4-5');
    assert.equal(created?.effort, 'low');
  });
});

test('an unresolvable provider catalog does not fail the occurrence', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    // No seeded model anywhere, so the run falls through to the catalog
    // default — which the bogus CLI path makes fail fast (ENOENT) instead of
    // depending on whatever `claude` resolves to on this machine. The
    // occurrence must still run on the engine's own default model.
    const previousCliPath = process.env.CLAUDE_CLI_PATH;
    process.env.CLAUDE_CLI_PATH = '/nonexistent/claude-scheduled-jobs-probe';
    try {
      const job = scheduledJobsService.create({
        userId,
        name: 'Daily audit',
        provider: 'claude',
        projectPath,
        sessionId: undefined,
        sessionMode: 'new',
        prompt: 'audit the workspace',
        options: {},
        cronExpression: CRON_EVERY_MINUTE,
        timezone: TIMEZONE,
      });

      const runs: RunCall[] = [];
      await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 120_000));

      const history = scheduledJobsService.listRuns(userId, job.id);
      assert.equal(history[0].status, 'succeeded');
      assert.equal(history[0].error, null);
      assert.ok(runs.length > 0);
    } finally {
      if (previousCliPath === undefined) {
        delete process.env.CLAUDE_CLI_PATH;
      } else {
        process.env.CLAUDE_CLI_PATH = previousCliPath;
      }
    }
  });
});

test('a rotating job keeps its session until it reaches the rotation age', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId, { rotateAfterDays: 7 });
    assert.equal(job.rotateAfterDays, 7);

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 120_000));

    assert.equal(scheduledJobsService.listRuns(userId, job.id)[0].sessionId, SESSION_ID);
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.session_id, SESSION_ID);
    assert.equal(sessionsDb.getSessionById(SESSION_ID)?.isArchived, 0);
  });
});

test('a rotating job moves to a fresh session and archives the old one once it is due', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    // No `options.model`: the run keeps the session's stored selection, which
    // is exactly the shape of a job whose model comes from the conversation.
    const job = createReuseJob(userId, {
      rotateAfterDays: 7,
      options: { permissionMode: 'bypassPermissions' },
    });
    sessionsDb.setSessionModel(SESSION_ID, 'opencode-go/deepseek-v4.1-flash');
    sessionsDb.setSessionEffort(SESSION_ID, 'max');

    const runs: RunCall[] = [];
    const now = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const { runId } = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(scheduledJobsDb.getById(userId, job.id)!, runId, createRuntime(runs), now);

    const rebound = scheduledJobsDb.getById(userId, job.id)?.session_id;
    assert.ok(rebound);
    assert.notEqual(rebound, SESSION_ID);
    assert.equal(runs.length, 1);

    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history[0].status, 'succeeded');
    assert.equal(history[0].sessionId, rebound);

    const fresh = sessionsDb.getSessionById(rebound as string);
    assert.equal(fresh?.project_path, projectPath);
    assert.match(fresh?.custom_name ?? '', /^Nightly checks/);
    // The rotated conversation must keep running with the same selection;
    // dropping it would silently fall back to the engine's default model.
    assert.equal(fresh?.model, 'opencode-go/deepseek-v4.1-flash');
    assert.equal(fresh?.effort, 'max');
    assert.equal(sessionsDb.getSessionById(SESSION_ID)?.isArchived, 1);
  });
});

test('a rotating job never rotates a session that is mid-run', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId, { rotateAfterDays: 1 });
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });

    const { runId } = scheduledJobsService.requestManualRun(userId, job.id);
    const now = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    await executeScheduledJobRun(scheduledJobsDb.getById(userId, job.id)!, runId, createRuntime([]), now);

    assert.equal(scheduledJobsDb.getById(userId, job.id)?.session_id, SESSION_ID);
    assert.equal(sessionsDb.getSessionById(SESSION_ID)?.isArchived, 0);
    assert.equal(scheduledJobsService.listRuns(userId, job.id)[0].status, 'skipped');
  });
});

test('a rotating job carries the permission mode onto the fresh session', async () => {
  await withIsolatedDatabase(async (userId) => {
    // Empty `options`: the run must keep the outgoing session's stored
    // selections, so the fresh session's mode can only come from inheritance.
    const job = createReuseJob(userId, { rotateAfterDays: 7, options: {} });
    sessionsDb.setSessionModel(SESSION_ID, 'opencode-go/deepseek-v4.1-flash');
    sessionsDb.setSessionEffort(SESSION_ID, 'max');
    sessionsDb.setSessionPermissionMode(SESSION_ID, 'bypassPermissions');

    const runs: RunCall[] = [];
    const now = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const { runId } = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(scheduledJobsDb.getById(userId, job.id)!, runId, createRuntime(runs), now);

    const rebound = scheduledJobsDb.getById(userId, job.id)?.session_id;
    assert.ok(rebound);
    assert.notEqual(rebound, SESSION_ID);
    assert.equal(runs.length, 1);
    const fresh = sessionsDb.getSessionById(rebound as string);
    assert.equal(fresh?.model, 'opencode-go/deepseek-v4.1-flash');
    assert.equal(fresh?.effort, 'max');
    assert.equal(fresh?.permission_mode, 'bypassPermissions');
    assert.equal(sessionsDb.getSessionById(SESSION_ID)?.isArchived, 1);
  });
});

test('a registered rotation hook observes the rotation with both session ids', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId, { rotateAfterDays: 7 });
    const events: ScheduledJobRotationEvent[] = [];
    setScheduledJobRotationHook(async (event) => {
      events.push(event);
    });

    try {
      const runs: RunCall[] = [];
      const now = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
      const { runId } = scheduledJobsService.requestManualRun(userId, job.id);
      await executeScheduledJobRun(scheduledJobsDb.getById(userId, job.id)!, runId, createRuntime(runs), now);

      const rebound = scheduledJobsDb.getById(userId, job.id)?.session_id;
      assert.equal(events.length, 1);
      assert.equal(events[0].job.id, job.id);
      assert.equal(events[0].previousSessionId, SESSION_ID);
      assert.equal(events[0].newSessionId, rebound);
    } finally {
      setScheduledJobRotationHook(null);
    }
  });
});

test('a failing rotation hook neither fails the occurrence nor blocks the next work', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId, { rotateAfterDays: 7 });
    // A rejecting (async) hook exercises the awaited-promise failure path.
    setScheduledJobRotationHook(async () => {
      throw new Error('hook exploded');
    });
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      const runs: RunCall[] = [];
      const now = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
      const { runId } = scheduledJobsService.requestManualRun(userId, job.id);
      await executeScheduledJobRun(scheduledJobsDb.getById(userId, job.id)!, runId, createRuntime(runs), now);

      const rebound = scheduledJobsDb.getById(userId, job.id)?.session_id;
      assert.ok(rebound);
      assert.notEqual(rebound, SESSION_ID);
      assert.equal(runs.length, 1);
      assert.equal(scheduledJobsService.listRuns(userId, job.id)[0].status, 'succeeded');
      assert.equal(sessionsDb.getSessionById(SESSION_ID)?.isArchived, 1);
      assert.ok(warnings.some((args) => String(args[0]).includes('rotation hook')));
    } finally {
      console.warn = originalWarn;
      setScheduledJobRotationHook(null);
    }
  });
});

test('rotation is validated and only offered to reuse jobs', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    assert.throws(() => createReuseJob(userId, { rotateAfterDays: 0 }), /rotateAfterDays/);
    assert.throws(() => createReuseJob(userId, { rotateAfterDays: 2.5 }), /rotateAfterDays/);
    assert.throws(() => scheduledJobsService.create({
      userId,
      name: 'Daily audit',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      rotateAfterDays: 7,
      prompt: 'audit the workspace',
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    }), /reuses a session/);

    const job = createReuseJob(userId);
    assert.equal(job.rotateAfterDays, null);
    assert.equal(scheduledJobsService.update(userId, job.id, { rotateAfterDays: 14 }).rotateAfterDays, 14);
    assert.equal(scheduledJobsService.update(userId, job.id, { rotateAfterDays: null }).rotateAfterDays, null);

    scheduledJobsService.update(userId, job.id, { rotateAfterDays: 14 });
    const switched = scheduledJobsService.update(userId, job.id, { sessionMode: 'new' });
    assert.equal(switched.rotateAfterDays, null);
  });
});

test('overlapping passes cannot double-fire one occurrence', async () => {
  await withIsolatedDatabase(async (userId) => {
    createReuseJob(userId);

    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);
    const now = new Date(Date.now() + 120_000);
    await Promise.all([
      dispatchDueScheduledJobs(runtime, now),
      dispatchDueScheduledJobs(runtime, now),
    ]);

    assert.equal(runs.length, 1);
  });
});

test('a provider failure is recorded on the run and on the job', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);

    await dispatchDueScheduledJobs(createRuntime([], 'throw'), new Date(Date.now() + 120_000));

    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history[0].status, 'failed');
    assert.match(history[0].error ?? '', /provider exploded/);
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'failed');
  });
});

test('a turn that ends failed or interrupted is recorded as failed, not succeeded', async () => {
  await withIsolatedDatabase(async (userId) => {
    const failedJob = createReuseJob(userId);
    await dispatchDueScheduledJobs(createRuntime([], 'terminal-failed'), new Date(Date.now() + 120_000));

    const failedRun = scheduledJobsService.listRuns(userId, failedJob.id)[0];
    assert.equal(failedRun.status, 'failed');
    assert.equal(failedRun.error, 'The turn failed.');
    assert.equal(scheduledJobsDb.getById(userId, failedJob.id)?.last_status, 'failed');

    const interruptedJob = createReuseJob(userId, { name: 'Interrupted run' });
    await dispatchDueScheduledJobs(createRuntime([], 'interrupted'), new Date(Date.now() + 120_000));

    const interruptedRun = scheduledJobsService.listRuns(userId, interruptedJob.id)[0];
    assert.equal(interruptedRun.status, 'failed');
    assert.equal(interruptedRun.error, 'The turn was interrupted.');
  });
});

test('manual runs are recorded with the manual trigger and leave the cadence alone', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    const nextRunAt = scheduledJobsDb.getById(userId, job.id)?.next_run_at;

    const { job: row, runId } = scheduledJobsService.requestManualRun(userId, job.id);
    const runs: RunCall[] = [];
    await executeScheduledJobRun(row, runId, createRuntime(runs));

    assert.equal(runs.length, 1);
    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history[0].trigger, 'manual');
    assert.equal(history[0].status, 'succeeded');
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.next_run_at, nextRunAt);
  });
});

test('a stranded running run is failed on dispatcher startup', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    scheduledJobsService.requestManualRun(userId, job.id);

    const runs: RunCall[] = [];
    initializeScheduledJobDispatcher(createRuntime(runs));
    closeScheduledJobDispatcher();

    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history[0].status, 'failed');
    assert.match(history[0].error ?? '', /server restart/);
  });
});

test('runScheduledJobNow starts a manual run through the initialized dispatcher', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);

    const runs: RunCall[] = [];
    initializeScheduledJobDispatcher(createRuntime(runs));
    await runScheduledJobNow(userId, job.id);

    // The run is fire-and-forget; give the runtime a moment to settle.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const status = scheduledJobsService.listRuns(userId, job.id)[0]?.status;
      if (status && status !== 'running') {
        assert.equal(status, 'succeeded');
        closeScheduledJobDispatcher();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    closeScheduledJobDispatcher();
    assert.fail('the manual run never settled');
  });
});

test('pausing stops firing and re-enabling schedules from now', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);

    scheduledJobsService.update(userId, job.id, { enabled: false });
    const runs: RunCall[] = [];
    assert.equal(
      await dispatchDueScheduledJobs(createRuntime(runs), new Date(Date.now() + 30 * 60_000)),
      0,
    );
    assert.equal(runs.length, 0);

    const reenabled = scheduledJobsService.update(userId, job.id, { enabled: true });
    assert.ok(new Date(reenabled.nextRunAt).getTime() > Date.now());
    assert.equal(scheduledJobsService.listRuns(userId, job.id).length, 0);
  });
});

test('another user cannot see or change a job', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);

    assert.equal(scheduledJobsService.list(userId + 1).length, 0);
    assert.throws(
      () => scheduledJobsService.update(userId + 1, job.id, { name: 'stolen' }),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_JOB_NOT_FOUND',
    );
    assert.throws(
      () => scheduledJobsService.listRuns(userId + 1, job.id),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_JOB_NOT_FOUND',
    );
    assert.throws(
      () => scheduledJobsService.remove(userId + 1, job.id),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_JOB_NOT_FOUND',
    );
  });
});

test('creating a job validates its schedule and binding', async () => {
  await withIsolatedDatabase(async (userId) => {
    const base = {
      userId,
      name: 'Job',
      sessionId: SESSION_ID,
      sessionMode: 'reuse',
      prompt: 'do it',
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    };

    assert.throws(
      () => createReuseJob(userId, { prompt: '   ' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULED_JOB',
    );
    assert.throws(
      () => createReuseJob(userId, { cronExpression: 'not a cron' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_CRON_EXPRESSION',
    );
    assert.throws(
      () => createReuseJob(userId, { cronExpression: '0 0 9 * * *' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_CRON_EXPRESSION',
    );
    assert.throws(
      () => createReuseJob(userId, { timezone: 'Not/AZone' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_CRON_EXPRESSION',
    );
    assert.throws(
      () => scheduledJobsService.create({ ...base, sessionId: 'nope' }),
      (error: Error & { code?: string }) => error.code === 'SESSION_NOT_FOUND',
    );
    assert.throws(
      () => scheduledJobsService.create({
        ...base,
        sessionId: undefined,
        sessionMode: 'new',
        provider: 'nope',
        projectPath: '/tmp',
      }),
      (error: Error & { code?: string }) => error.code === 'PROVIDER_NOT_AVAILABLE',
    );
    assert.throws(
      () => scheduledJobsService.create({
        ...base,
        sessionId: undefined,
        sessionMode: 'new',
        provider: 'claude',
        projectPath: '   ',
      }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULED_JOB',
    );
  });
});

test('a one-off task fires once and is disabled instead of repeating', async () => {
  await withIsolatedDatabase(async (userId) => {
    // Fixed instant so the derived expression is deterministic: 09:30 Shanghai.
    const runAt = new Date('2027-03-05T01:30:00.000Z');
    const job = createReuseJob(userId, { cronExpression: undefined, runAt: runAt.toISOString() });

    assert.equal(job.runAt, runAt.toISOString());
    assert.equal(job.nextRunAt, runAt.toISOString());
    assert.equal(job.cronExpression, '30 9 5 3 *');

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(runAt.getTime() + 10_000));

    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'run the nightly checks');
    assert.equal(scheduledJobsService.listRuns(userId, job.id)[0].status, 'succeeded');

    const row = scheduledJobsDb.getById(userId, job.id);
    assert.equal(row?.enabled, 0);
    assert.equal(row?.next_run_at, runAt.toISOString());

    // A later pass must not fire it a second time.
    assert.equal(
      await dispatchDueScheduledJobs(createRuntime(runs), new Date(runAt.getTime() + 24 * 60 * 60_000)),
      0,
    );
    assert.equal(runs.length, 1);
  });
});

test('a one-off that came due while the server was down is missed, not replayed', async () => {
  await withIsolatedDatabase(async (userId) => {
    const runAt = new Date(Date.now() + 60_000);
    const job = createReuseJob(userId, { cronExpression: undefined, runAt: runAt.toISOString() });

    const runs: RunCall[] = [];
    await dispatchDueScheduledJobs(createRuntime(runs), new Date(runAt.getTime() + 30 * 60_000));

    assert.equal(runs.length, 0);
    assert.equal(scheduledJobsService.listRuns(userId, job.id)[0].status, 'missed');
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);
  });
});

test('a one-off validates its instant, and a spent one can only be re-armed with a new time', async () => {
  await withIsolatedDatabase(async (userId) => {
    const runAt = new Date(Date.now() + 60_000);

    assert.throws(
      () => createReuseJob(userId, { cronExpression: undefined, runAt: new Date(Date.now() - 60_000).toISOString() }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULED_JOB',
    );
    assert.throws(
      () => createReuseJob(userId, { cronExpression: undefined, runAt: 'not-a-date' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULED_JOB',
    );
    assert.throws(
      () => createReuseJob(userId, { runAt: runAt.toISOString() }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULED_JOB',
    );

    const job = createReuseJob(userId, { cronExpression: undefined, runAt: runAt.toISOString() });
    await dispatchDueScheduledJobs(createRuntime([]), new Date(runAt.getTime() + 10_000));
    assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);

    // The claim disabled the job, but its instant is still ahead of the wall
    // clock the update path reads; move it into the past to stand in for a
    // one-off that has truly been spent.
    scheduledJobsDb.update(userId, job.id, { runAt: new Date(Date.now() - 60_000) });
    assert.throws(
      () => scheduledJobsService.update(userId, job.id, { enabled: true }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULED_JOB',
    );

    const newRunAt = new Date(Date.now() + 120_000);
    const rearmed = scheduledJobsService.update(userId, job.id, { runAt: newRunAt.toISOString() });
    assert.equal(rearmed.enabled, true);
    assert.equal(rearmed.runAt, newRunAt.toISOString());
    assert.equal(rearmed.nextRunAt, newRunAt.toISOString());

    // Clearing the instant returns the job to the cron it was created with.
    const recurring = scheduledJobsService.update(userId, job.id, { runAt: null });
    assert.equal(recurring.runAt, null);
    assert.ok(new Date(recurring.nextRunAt).getTime() > Date.now());
  });
});

test('editing the schedule recomputes the next run', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    const before = job.nextRunAt;

    const updated = scheduledJobsService.update(userId, job.id, {
      cronExpression: '0 9 * * 1-5',
      timezone: 'Europe/Stockholm',
    });

    assert.equal(updated.cronExpression, '0 9 * * 1-5');
    assert.equal(updated.timezone, 'Europe/Stockholm');
    assert.notEqual(updated.nextRunAt, before);
    assert.ok(new Date(updated.nextRunAt).getTime() > Date.now());
  });
});

test('a hung scheduled run does not starve later polling ticks from claiming and running other due jobs', async (t) => {
  t.mock.method(scheduledJobsSettingsService, 'isEnabled', () => true);

  await withIsolatedDatabase(async (userId, projectPath) => {
    const jobA = scheduledJobsService.create({
      userId,
      name: 'Hung job A',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'HANG_JOB_A',
      options: { permissionMode: 'default' },
      cronExpression: undefined,
      runAt: new Date(Date.now() + 60_000).toISOString(),
      timezone: TIMEZONE,
    });
    // Backdate Job A so the initial poll tick claims it immediately.
    scheduledJobsDb.update(userId, jobA.id, {
      nextRunAt: new Date(Date.now() - 1_000),
      runAt: new Date(Date.now() - 1_000),
    });

    let releaseJobA!: () => void;
    let jobAStarted!: () => void;
    const jobAStartedPromise = new Promise<void>((resolve) => {
      jobAStarted = resolve;
    });
    const jobAGate = new Promise<void>((resolve) => {
      releaseJobA = resolve;
    });

    const completedPrompts: string[] = [];
    const runtime = {
      hasRuntime: () => true,
      run: async (_provider: string, command: string) => {
        if (command === 'HANG_JOB_A') {
          jobAStarted();
          await jobAGate;
        }
        completedPrompts.push(command);
      },
      abort: async () => true,
      resolveToolApproval: () => undefined,
    } as never;

    initializeScheduledJobDispatcher(runtime, { pollIntervalMs: 25 });
    try {
      await jobAStartedPromise;
      assert.equal(scheduledJobsService.listRuns(userId, jobA.id)[0]?.status, 'running');

      // While Job A is still parked, schedule Job B due now; the next poll tick must claim and run it.
      const jobB = scheduledJobsService.create({
        userId,
        name: 'Fast job B',
        provider: 'claude',
        projectPath,
        sessionId: undefined,
        sessionMode: 'new',
        prompt: 'FAST_JOB_B',
        options: { permissionMode: 'bypassPermissions' },
        cronExpression: undefined,
        runAt: new Date(Date.now() + 60_000).toISOString(),
        timezone: TIMEZONE,
      });
      scheduledJobsDb.update(userId, jobB.id, {
        nextRunAt: new Date(Date.now() - 500),
        runAt: new Date(Date.now() - 500),
      });

      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (scheduledJobsService.listRuns(userId, jobB.id)[0]?.status === 'succeeded') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      assert.equal(scheduledJobsService.listRuns(userId, jobB.id)[0]?.status, 'succeeded');
      assert.equal(scheduledJobsDb.getById(userId, jobB.id)?.last_status, 'succeeded');
      // Job A is still running when Job B has already completed.
      assert.equal(scheduledJobsService.listRuns(userId, jobA.id)[0]?.status, 'running');
      assert.deepEqual(completedPrompts, ['FAST_JOB_B']);

      // Now release Job A and confirm it also settles cleanly.
      releaseJobA();
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (scheduledJobsService.listRuns(userId, jobA.id)[0]?.status === 'succeeded') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(scheduledJobsService.listRuns(userId, jobA.id)[0]?.status, 'succeeded');
      assert.deepEqual(completedPrompts, ['FAST_JOB_B', 'HANG_JOB_A']);
    } finally {
      releaseJobA();
      closeScheduledJobDispatcher();
    }
  });
});

test('unattended scheduled runs auto-deny unanswered approval requests after timeout even when re-announced', async () => {
  await withIsolatedDatabase(async (userId) => {
    const previousTimeout = process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS;
    process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS = '80';

    try {
      const job = createReuseJob(userId, {
        options: { model: 'claude-opus-5', permissionMode: 'default' },
      });

      const decisions: Array<{ requestId: string; decision: { allow: boolean; message?: string } }> = [];
      let resolveApprovalWait!: () => void;
      const approvalWait = new Promise<void>((resolve) => {
        resolveApprovalWait = resolve;
      });

      const runtime = {
        hasRuntime: () => true,
        run: async (
          provider: string,
          _command: string,
          options: Record<string, unknown>,
          writer: { send: (payload: unknown) => void },
        ) => {
          const sessionId = String(options.sessionId ?? SESSION_ID);
          writer.send({
            id: 'perm-1',
            kind: 'permission_request',
            requestId: 'req-unattended-1',
            toolName: 'mcp__cloudcli-bot__bot_memory_retain',
            input: {},
            sessionId,
            provider,
            timestamp: new Date().toISOString(),
          });
          // Simulate an engine (such as ZCode) re-announcing the same requestId;
          // this must NOT reset the unattended timeout deadline.
          setTimeout(() => {
            writer.send({
              id: 'perm-1-reannounce',
              kind: 'permission_request',
              requestId: 'req-unattended-1',
              toolName: 'mcp__cloudcli-bot__bot_memory_retain',
              input: {},
              sessionId,
              provider,
              timestamp: new Date().toISOString(),
            });
          }, 40);
          await approvalWait;
        },
        abort: async () => true,
        resolveToolApproval: (requestId: string, decision: { allow: boolean; message?: string }) => {
          decisions.push({ requestId, decision });
          resolveApprovalWait();
        },
      } as never;

      const startedAt = Date.now();
      await dispatchDueScheduledJobs(runtime, new Date(Date.now() + 120_000));
      const elapsedMs = Date.now() - startedAt;

      assert.equal(decisions.length, 1);
      assert.equal(decisions[0]?.requestId, 'req-unattended-1');
      assert.equal(decisions[0]?.decision.allow, false);
      assert.match(decisions[0]?.decision.message ?? '', /timed out waiting for approval/i);
      assert.match(decisions[0]?.decision.message ?? '', /bot_memory_retain/);
      assert.ok(elapsedMs < 1_000, `expected unattended timeout to settle quickly, took ${elapsedMs}ms`);
      assert.equal(scheduledJobsService.listRuns(userId, job.id)[0]?.status, 'succeeded');
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS;
      } else {
        process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS = previousTimeout;
      }
    }
  });
});

test('cancelling an approval before the unattended deadline prevents spurious auto-denial', async () => {
  await withIsolatedDatabase(async (userId) => {
    const previousTimeout = process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS;
    process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS = '60';

    try {
      createReuseJob(userId, {
        options: { model: 'claude-opus-5', permissionMode: 'default' },
      });

      const decisions: Array<{ requestId: string; decision: { allow: boolean } }> = [];
      const runtime = {
        hasRuntime: () => true,
        run: async (
          provider: string,
          _command: string,
          options: Record<string, unknown>,
          writer: { send: (payload: unknown) => void },
        ) => {
          const sessionId = String(options.sessionId ?? SESSION_ID);
          writer.send({
            id: 'perm-cancel-1',
            kind: 'permission_request',
            requestId: 'req-cancelled-early',
            toolName: 'Bash',
            input: {},
            sessionId,
            provider,
            timestamp: new Date().toISOString(),
          });
          await new Promise((resolve) => setTimeout(resolve, 15));
          writer.send({
            id: 'perm-cancel-2',
            kind: 'permission_cancelled',
            requestId: 'req-cancelled-early',
            sessionId,
            provider,
            timestamp: new Date().toISOString(),
          });
          // Stay in the turn past the 60ms timeout to verify the cancelled timer never fires.
          await new Promise((resolve) => setTimeout(resolve, 100));
        },
        abort: async () => true,
        resolveToolApproval: (requestId: string, decision: { allow: boolean }) => {
          decisions.push({ requestId, decision });
        },
      } as never;

      await dispatchDueScheduledJobs(runtime, new Date(Date.now() + 120_000));
      assert.deepEqual(decisions, []);
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS;
      } else {
        process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS = previousTimeout;
      }
    }
  });
});

test('an unbound reuse job creates and binds a session on its first run, then reuses it', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const job = scheduledJobsService.create({
      userId,
      name: 'Auto-reuse patrol',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'reuse',
      rotateAfterDays: 7,
      prompt: 'check docs',
      options: { model: 'claude-sonnet-4', effort: 'high' },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });
    assert.equal(job.sessionMode, 'reuse');
    assert.equal(job.sessionId, null);
    assert.equal(job.rotateAfterDays, 7);

    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);
    const first = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(first.job, first.runId, runtime);

    const afterFirst = scheduledJobsDb.getById(userId, job.id);
    assert.ok(afterFirst?.session_id, 'first run binds the newly created session');
    const boundId = afterFirst.session_id;
    const boundSession = sessionsDb.getSessionById(boundId);
    assert.equal(boundSession?.model, 'claude-sonnet-4');
    assert.equal(boundSession?.effort, 'high');

    const second = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(second.job, second.runId, runtime);
    const history = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(history.length, 2);
    assert.equal(history[0].sessionId, boundId);
    assert.equal(history[1].sessionId, boundId);
  });
});

test('editing a job can switch between new and reuse modes and unbind a reuse session', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const job = scheduledJobsService.create({
      userId,
      name: 'Switchable job',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'audit',
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });

    const toAutoReuse = scheduledJobsService.update(userId, job.id, {
      sessionMode: 'reuse',
      sessionId: null,
      rotateAfterDays: 14,
    });
    assert.equal(toAutoReuse.sessionMode, 'reuse');
    assert.equal(toAutoReuse.sessionId, null);
    assert.equal(toAutoReuse.rotateAfterDays, 14);

    const toBoundReuse = scheduledJobsService.update(userId, job.id, {
      sessionId: SESSION_ID,
    });
    assert.equal(toBoundReuse.sessionMode, 'reuse');
    assert.equal(toBoundReuse.sessionId, SESSION_ID);

    const unbound = scheduledJobsService.update(userId, job.id, {
      sessionId: null,
    });
    assert.equal(unbound.sessionMode, 'reuse');
    assert.equal(unbound.sessionId, null);

    const backToNew = scheduledJobsService.update(userId, job.id, {
      sessionMode: 'new',
    });
    assert.equal(backToNew.sessionMode, 'new');
    assert.equal(backToNew.sessionId, null);
    assert.equal(backToNew.rotateAfterDays, null);
  });
});

test('P1-1 & P2-3: rebinding a Claude job to an existing Codex session preserves target model/effort and falls back unsupported permissionMode', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const codexSessionId = 'codex-target-session';
    sessionsDb.createAppSession(codexSessionId, 'codex', projectPath, 'Codex target');
    sessionsDb.setSessionModel(codexSessionId, 'gpt-5.4');
    sessionsDb.setSessionEffort(codexSessionId, 'low');

    const job = scheduledJobsService.create({
      userId,
      name: 'Cross-engine rebind job',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'run review',
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto' },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });
    assert.equal(job.options.permissionMode, 'auto');

    // Rebind to Codex session while stale Claude model/effort/permissionMode remain in options.
    const rebound = scheduledJobsService.update(userId, job.id, {
      sessionMode: 'reuse',
      sessionId: codexSessionId,
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto' },
    });
    assert.equal(rebound.provider, 'codex');
    assert.equal(rebound.sessionId, codexSessionId);
    assert.equal('model' in rebound.options, false);
    assert.equal('effort' in rebound.options, false);
    assert.equal(rebound.options.permissionMode, 'default');

    // Even if stale options existed directly in DB, dispatcher must not overwrite the bound session's model/effort.
    scheduledJobsDb.update(userId, job.id, {
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'default' },
    });

    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);
    const manual = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(manual.job, manual.runId, runtime);

    assert.equal(runs.length, 1);
    assert.equal(runs[0].provider, 'codex');
    assert.equal(runs[0].options.model, undefined);
    assert.equal(runs[0].options.effort, undefined);
    const afterRun = sessionsDb.getSessionById(codexSessionId);
    assert.equal(afterRun?.model, 'gpt-5.4');
    assert.equal(afterRun?.effort, 'low');
  });
});

test('P1-1: subsequent runs of an auto-created reuse session never overwrite a user-switched model or effort', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const job = scheduledJobsService.create({
      userId,
      name: 'Auto-reuse model preservation',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'reuse',
      prompt: 'daily check',
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'bypassPermissions' },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });

    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);

    // First run auto-creates and seeds the session with claude-sonnet-4 / high.
    const first = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(first.job, first.runId, runtime);
    const boundId = scheduledJobsDb.getById(userId, job.id)?.session_id;
    assert.ok(boundId);
    assert.equal(sessionsDb.getSessionById(boundId)?.model, 'claude-sonnet-4');
    assert.equal(sessionsDb.getSessionById(boundId)?.effort, 'high');

    // User manually switches the bound conversation to a different model and effort.
    sessionsDb.setSessionModel(boundId, 'claude-opus-5');
    sessionsDb.setSessionEffort(boundId, 'low');

    // Second run must respect the user's switch instead of reverting to claude-sonnet-4 / high.
    const second = scheduledJobsService.requestManualRun(userId, job.id);
    await executeScheduledJobRun(second.job, second.runId, runtime);

    const afterSecond = sessionsDb.getSessionById(boundId);
    assert.equal(afterSecond?.model, 'claude-opus-5');
    assert.equal(afterSecond?.effort, 'low');
    assert.equal(runs[1]?.options.model, undefined);
    assert.equal(runs[1]?.options.effort, undefined);
  });
});

test('editing an unbound job can switch provider, clearing stale model/effort and falling back unsupported permissionMode', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const newJob = scheduledJobsService.create({
      userId,
      name: 'New-mode engine switch',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'new',
      prompt: 'audit',
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto', keepFlag: true },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });

    // Switching provider without passing options drops stale model/effort and sanitizes permissionMode.
    const switchedNew = scheduledJobsService.update(userId, newJob.id, { provider: 'codex' });
    assert.equal(switchedNew.provider, 'codex');
    assert.equal('model' in switchedNew.options, false);
    assert.equal('effort' in switchedNew.options, false);
    assert.equal(switchedNew.options.permissionMode, 'default');
    assert.equal(switchedNew.options.keepFlag, true);

    // Passing explicit options alongside provider preserves the new engine's model/effort.
    const autoReuseJob = scheduledJobsService.create({
      userId,
      name: 'Unbound reuse engine switch',
      provider: 'claude',
      projectPath,
      sessionId: undefined,
      sessionMode: 'reuse',
      prompt: 'patrol',
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto' },
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
    });
    const switchedAutoReuse = scheduledJobsService.update(userId, autoReuseJob.id, {
      provider: 'codex',
      options: { model: 'gpt-5.4', effort: 'low', permissionMode: 'auto' },
    });
    assert.equal(switchedAutoReuse.provider, 'codex');
    assert.equal(switchedAutoReuse.options.model, 'gpt-5.4');
    assert.equal(switchedAutoReuse.options.effort, 'low');
    assert.equal(switchedAutoReuse.options.permissionMode, 'default');

    // Invalid provider is rejected.
    assert.throws(
      () => scheduledJobsService.update(userId, newJob.id, { provider: 'nope' }),
      (error: Error & { code?: string }) => error.code === 'PROVIDER_NOT_AVAILABLE',
    );
  });
});

test('editing a bound reuse job rejects mismatched provider, allows matching provider, and allows switching after unbinding', async () => {
  await withIsolatedDatabase(async (userId, projectPath) => {
    const codexSessionId = 'codex-bound-session';
    sessionsDb.createAppSession(codexSessionId, 'codex', projectPath, 'Codex bound');

    const job = createReuseJob(userId, {
      options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto' },
    });

    // Keeping the bound Claude session and passing Codex fails with 400.
    assert.throws(
      () => scheduledJobsService.update(userId, job.id, { provider: 'codex' }),
      (error: Error & { code?: string; statusCode?: number }) => (
        error.code === 'INVALID_SCHEDULED_JOB' && error.statusCode === 400
      ),
    );

    // Passing the same provider as the bound session is accepted.
    const sameProvider = scheduledJobsService.update(userId, job.id, { provider: 'claude' });
    assert.equal(sameProvider.provider, 'claude');

    // Rebinding to a Codex session while passing mismatched provider 'claude' fails.
    assert.throws(
      () => scheduledJobsService.update(userId, job.id, {
        sessionId: codexSessionId,
        provider: 'claude',
      }),
      (error: Error & { code?: string; statusCode?: number }) => (
        error.code === 'INVALID_SCHEDULED_JOB' && error.statusCode === 400
      ),
    );

    // Rebinding to a Codex session with matching provider 'codex' succeeds.
    const reboundMatching = scheduledJobsService.update(userId, job.id, {
      sessionId: codexSessionId,
      provider: 'codex',
    });
    assert.equal(reboundMatching.provider, 'codex');
    assert.equal(reboundMatching.sessionId, codexSessionId);

    // Explicitly unbinding (sessionId: null) while switching provider succeeds and clears stale model/effort.
    const unboundSwitch = scheduledJobsService.update(userId, job.id, {
      sessionId: null,
      provider: 'opencode',
    });
    assert.equal(unboundSwitch.sessionMode, 'reuse');
    assert.equal(unboundSwitch.sessionId, null);
    assert.equal(unboundSwitch.provider, 'opencode');
    assert.equal('model' in unboundSwitch.options, false);
    assert.equal('effort' in unboundSwitch.options, false);

    // Switching back to bound Claude and then to 'new' with provider 'codex' also succeeds.
    scheduledJobsService.update(userId, job.id, { sessionId: SESSION_ID });
    const toNewSwitch = scheduledJobsService.update(userId, job.id, {
      sessionMode: 'new',
      provider: 'codex',
    });
    assert.equal(toNewSwitch.sessionMode, 'new');
    assert.equal(toNewSwitch.sessionId, null);
    assert.equal(toNewSwitch.provider, 'codex');
  });
});

test('manual runs store ISO UTC timestamps and normalize legacy SQLite UTC timestamps on read', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    const { runId } = scheduledJobsService.requestManualRun(userId, job.id);

    const inserted = scheduledJobsDb.getRunById(runId);
    assert.ok(inserted);
    assert.match(inserted.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    scheduledJobsDb.finishRun(runId, 'succeeded', null);
    const finished = scheduledJobsDb.getRunById(runId);
    assert.ok(finished?.finished_at);
    assert.match(finished.finished_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Legacy rows written via SQLite CURRENT_TIMESTAMP lack the `T` separator and `Z` suffix;
    // reading them through `toScheduledJobRun` must restore UTC semantics so browsers do not
    // misparse them as local time.
    const legacy = toScheduledJobRun({
      id: 'legacy-run',
      job_id: job.id,
      session_id: SESSION_ID,
      trigger: 'manual',
      status: 'succeeded',
      error: null,
      started_at: '2026-12-25 00:51:26',
      launched_at: null,
      finished_at: '2026-12-25 00:52:10',
    });
    assert.equal(legacy.startedAt, '2026-12-25T00:51:26Z');
    assert.equal(legacy.finishedAt, '2026-12-25T00:52:10Z');

    // Already-ISO timestamps and null finished_at pass through untouched.
    const iso = toScheduledJobRun({
      id: 'iso-run',
      job_id: job.id,
      session_id: SESSION_ID,
      trigger: 'schedule',
      status: 'running',
      error: null,
      started_at: '2026-12-24T21:00:15.000Z',
      launched_at: null,
      finished_at: null,
    });
    assert.equal(iso.startedAt, '2026-12-24T21:00:15.000Z');
    assert.equal(iso.finishedAt, null);
  });
});

test('getScheduledJobSessionIds maps reuse-bound sessions and per-run sessions to their job', async () => {
  await withIsolatedDatabase(async (userId) => {
    const reuseJob = createReuseJob(userId);
    const newJob = scheduledJobsDb.create({
      userId,
      name: 'Fresh session job',
      provider: 'claude',
      projectPath: '/tmp/fresh-session-project',
      sessionId: null,
      sessionMode: 'new',
      rotateAfterDays: null,
      prompt: 'fresh run',
      options: {},
      cronExpression: CRON_EVERY_MINUTE,
      timezone: TIMEZONE,
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
    });
    scheduledJobsDb.insertRun({
      jobId: newJob.id,
      sessionId: 'run-created-session',
      trigger: 'schedule',
      status: 'succeeded',
    });

    const map = scheduledJobsDb.getScheduledJobSessionIds([SESSION_ID, 'run-created-session', 'unrelated-session']);
    assert.equal(map.get(SESSION_ID), reuseJob.id, 'a reuse job answers for its bound session');
    assert.equal(map.get('run-created-session'), newJob.id, 'a run row answers for the fresh session it created');
    assert.equal(map.has('unrelated-session'), false);
  });
});

test('retired provider jobs survive restart unchanged and cannot run, rebind or schedule again', async () => {
  await withIsolatedDatabase(async (userId) => {
    const retired = { code: 'PROVIDER_RETIRED', statusCode: 410 };
    const legacy = createReuseJob(userId);
    getConnection().prepare("UPDATE sessions SET provider = 'cursor' WHERE session_id = ?").run(SESSION_ID);
    getConnection().prepare("UPDATE scheduled_jobs SET provider = 'cursor', next_run_at = ? WHERE id = ?")
      .run(new Date(0).toISOString(), legacy.id);
    const stranded = scheduledJobsDb.insertRun({ jobId: legacy.id, sessionId: SESSION_ID, trigger: 'manual', status: 'running' });
    const original = scheduledJobsDb.getById(userId, legacy.id);
    closeConnection();
    await initializeDatabase();

    assert.throws(() => createReuseJob(userId), retired);
    assert.throws(() => scheduledJobsService.requestManualRun(userId, legacy.id), retired);
    assert.throws(() => scheduledJobsService.update(userId, legacy.id, { enabled: true }), retired);
    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledJobs(createRuntime(runs)), 0);
    assert.deepEqual(scheduledJobsDb.getById(userId, legacy.id), original);
    assert.equal(scheduledJobsDb.sweepRunningRuns('restart'), 0);
    assert.deepEqual(scheduledJobsDb.getRunById(stranded.id), stranded);
    assert.equal(scheduledJobsService.listRuns(userId, legacy.id).length, 1);
    assert.deepEqual(runs, []);
  });
});

test('a Claude-style complete(exitCode: 1) engine failure without terminalStatus marks the scheduled job run failed', async () => {
  await withIsolatedDatabase(async (userId) => {
    const job = createReuseJob(userId);
    const runtime = {
      hasRuntime: () => true,
      run: async (
        provider: string,
        _command: string,
        options: Record<string, unknown>,
        writer: { send: (payload: unknown) => void },
      ) => {
        const sessionId = String(options.sessionId ?? SESSION_ID);
        writer.send({
          kind: 'error',
          provider,
          sessionId,
          content: 'Claude CLI auth expired',
          timestamp: new Date().toISOString(),
        });
        writer.send({
          kind: 'complete',
          provider,
          sessionId,
          exitCode: 1,
          timestamp: new Date().toISOString(),
        });
        return undefined;
      },
      abort: async () => true,
    } as never;

    await dispatchDueScheduledJobs(runtime, new Date(Date.now() + 120_000));
    const [run] = scheduledJobsService.listRuns(userId, job.id);
    assert.equal(run?.status, 'failed');
    assert.equal(run?.error, 'Claude CLI auth expired');
  });
});
