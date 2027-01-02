import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    closeConnection,
    getConnection,
    initializeDatabase,
    projectsDb,
    scheduledJobsDb,
    sessionsDb,
    userDb,
} from '@/modules/database/index.js';
import {
    deleteOrArchiveProject,
    isProjectForceDeleting,
    setProjectDeleteLifecycleHook,
} from '@/modules/projects/index.js';
import {
    sessionsAutoArchiveService,
    sessionsService,
    setSessionInvalidationHook,
} from '@/modules/providers/index.js';
import {
    dispatchDueScheduledJobs,
    executeScheduledJobRun,
    scheduledJobsService,
    setScheduledJobBotHook,
    setScheduledJobRotationHook,
} from '@/modules/scheduled-jobs/index.js';
import {
    chatRunRegistry,
    runDetachedChatTurn,
    setBotSessionTurnHook,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { prepareTranscriptMessages } from '@/shared/message-unification.js';
import type { AnyRecord, LLMProvider, NormalizedMessage, ProviderRuntimeWriter, SessionDynamicMcpServer } from '@/shared/types.js';

import { createBotAuthService } from '../bot-auth.service.js';
import { buildInteractiveAutoRecallCommand } from '../bot-context.service.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { createBotRunRegistry } from '../bot-run-registry.service.js';
import { botWorkspaceStore, getBotLedgerPath, getBotMemoryFilePath } from '../bot-workspace.store.js';
import { BOT_MCP_SERVER_NAME } from '../bots-mcp-forward.js';
import { createBotsRuntime, resolveImPermissionCeiling } from '../bots-runtime.service.js';
import type { BotsRuntime } from '../bots-runtime.service.js';
import { botsService, setBotDeactivationHook } from '../bots.service.js';

type RecordedRun = {
    provider: LLMProvider;
    command: string;
    options: AnyRecord;
};

type RuntimeTestEnv = {
    tempDir: string;
    projectPath: string;
    projectId: string;
    userId: number;
};

function createDeferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
} {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createFakeRuntime(
    runs: RecordedRun[],
    options: {
        onRun?: (
            provider: LLMProvider,
            command: string,
            runtimeOptions: AnyRecord,
            writer: ProviderRuntimeWriter,
        ) => Promise<unknown>;
        onAbort?: (provider: LLMProvider, sessionId: string) => Promise<boolean>;
    } = {},
): ProviderRuntimeGateway {
    return {
        hasRuntime: () => true,
        run: async (provider, command, runtimeOptions, writer) => {
            runs.push({ provider, command, options: runtimeOptions });
            if (options.onRun) {
                return options.onRun(provider, command, runtimeOptions, writer);
            }
            return { terminalStatus: 'completed' };
        },
        abort: async (provider, sessionId) => (
            options.onAbort ? options.onAbort(provider, sessionId) : true
        ),
        stopBackgroundTask: async () => false,
        steer: async () => false,
        askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
        hasBackgroundWork: () => false,
        hasSessionWork: () => false,
        isBackgroundWorkPending: () => false,
        resolveToolApproval: () => undefined,
        getPendingApprovalsForSession: () => [],
    };
}

// These tests exercise local recall in an isolated node:test process.
for (const key of Object.keys(process.env)) {
    if (key.startsWith('CLOUDCLI_BOT_QMD_') || key.startsWith('CLOUDCLI_BOT_EMBEDDING_')) {
        delete process.env[key];
    }
}

async function withIsolatedRuntimeEnv(
    runTest: (env: RuntimeTestEnv) => Promise<void>,
): Promise<void> {
    const previousDatabasePath = process.env.DATABASE_PATH;
    const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bots-rt-'));
    const databasePath = path.join(tempDir, 'auth.db');
    const projectPath = path.join(tempDir, 'workspace');
    await mkdir(projectPath, { recursive: true });

    closeConnection();
    process.env.DATABASE_PATH = databasePath;
    await initializeDatabase();

    const user = userDb.createUser('bot-runtime-tester', 'hash-placeholder');
    const createdProject = projectsDb.createProjectPath(projectPath, 'Bot Runtime Workspace');
    assert.ok(createdProject.project);

    try {
        await runTest({
            tempDir,
            projectPath: createdProject.project.project_path,
            projectId: createdProject.project.project_id,
            userId: Number(user.id),
        });
    } finally {
        setBotDeactivationHook(null);
        setProjectDeleteLifecycleHook(null);
        setSessionInvalidationHook(null);
        setBotSessionTurnHook(null);
        setScheduledJobBotHook(null);
        setScheduledJobRotationHook(null);
        chatRunRegistry.clearAll();
        closeConnection();
        if (previousDatabasePath === undefined) {
            delete process.env.DATABASE_PATH;
        } else {
            process.env.DATABASE_PATH = previousDatabasePath;
        }
        await rm(tempDir, { recursive: true, force: true });
    }
}

function wireBotsRuntime(
    overrides: Partial<Parameters<typeof createBotsRuntime>[0]> = {},
): BotsRuntime {
    const memoryManager = overrides.memoryManager ?? createBotMemoryManager({ externalProviders: [] });
    const runtime = createBotsRuntime({
        isSessionBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId),
        abortSessionRun: async () => true,
        authService: createBotAuthService(),
        runRegistry: createBotRunRegistry(),
        memoryManager,
        titleGenerator: null,
        ...overrides,
    });
    setBotDeactivationHook((botId, reason) => runtime.onBotDeactivated(botId, reason));
    setSessionInvalidationHook((sessionId, reason) => runtime.onSessionInvalidated(sessionId, reason));
    setBotSessionTurnHook((input) => runtime.prepareSessionTurn(input));
    setScheduledJobBotHook(runtime.scheduledJobBotHook);
    setProjectDeleteLifecycleHook(botsService.createProjectDeleteLifecycleHook(memoryManager));
    return runtime;
}

test('queued Bot turns preserve the resident token only for the same user and rotate when user changes', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const bots = wireBotsRuntime();
        const bot = botsService.createBot({ projectPath, slug: 'queue', name: 'Queue', defaultProvider: 'zcode' });
        const sessionId = 'sess-zcode-queue';
        sessionsDb.createAppSession(sessionId, 'zcode', projectPath, 'Queue');
        sessionsDb.setSessionBotId(sessionId, bot.botId);
        const auth = bots.authService;
        const original = auth.issueSessionToken(bot.botId, sessionId, userId);
        const runtime = createFakeRuntime([], {
            onRun: async (_provider, _command, options) => {
                const servers = options.sessionMcpServers as SessionDynamicMcpServer[];
                const bridge = servers.find(server => server.name === BOT_MCP_SERVER_NAME);
                assert.ok(bridge?.type === 'stdio');
                const token = bridge.env?.CLOUDCLI_BOT_MCP_TOKEN;
                assert.ok(auth.resolveToken(`Bearer ${token}`));
                const run = chatRunRegistry.getRun(sessionId);
                assert.ok(run);
                run.writer.sendComplete({ exitCode: 0 });
                return { terminalStatus: 'completed' };
            },
        });
        try {
            const queued = await runDetachedChatTurn({ sessionId, userId, content: '继续' }, { runtime });
            assert.equal(queued.terminalStatus, 'completed');
            assert.ok(auth.resolveToken(`Bearer ${original.token}`));
            assert.equal(auth.issueSessionToken(bot.botId, sessionId, userId).generation, original.generation);

            const other = await runDetachedChatTurn({ sessionId, userId: userId + 1, content: '切换用户' }, { runtime });
            assert.equal(other.terminalStatus, 'completed');
            assert.equal(auth.resolveToken(`Bearer ${original.token}`), null);
        } finally {
            bots.shutdown();
        }
    });
});

test('botRunRegistry serializes same-botId runs in FIFO order while allowing distinct botIds to run concurrently', async () => {
    const registry = createBotRunRegistry();

    // 1. Same botId: 3 concurrent runExclusive calls execute strictly serially in FIFO order.
    const order: string[] = [];
    let sameBotActive = 0;
    let sameBotMaxActive = 0;
    const gate1 = createDeferred();
    const gate2 = createDeferred();

    const p1 = registry.runExclusive('bot-alpha', { sessionId: 's1', source: 'interactive' }, async (lease) => {
        sameBotActive += 1;
        sameBotMaxActive = Math.max(sameBotMaxActive, sameBotActive);
        order.push(`start:1:${lease.sessionId}`);
        await gate1.promise;
        order.push('end:1');
        sameBotActive -= 1;
        return 'r1';
    });

    const p2 = registry.runExclusive('bot-alpha', { sessionId: 's2', source: 'scheduled' }, async () => {
        sameBotActive += 1;
        sameBotMaxActive = Math.max(sameBotMaxActive, sameBotActive);
        order.push('start:2');
        await gate2.promise;
        order.push('end:2');
        sameBotActive -= 1;
        return 'r2';
    });

    const p3 = registry.runExclusive('bot-alpha', { sessionId: 's3', source: 'callback' }, async () => {
        sameBotActive += 1;
        sameBotMaxActive = Math.max(sameBotMaxActive, sameBotActive);
        order.push('start:3');
        order.push('end:3');
        sameBotActive -= 1;
        return 'r3';
    });

    assert.equal(registry.isBotRunning('bot-alpha'), true);
    assert.equal(registry.getQueueDepth('bot-alpha'), 2);
    // Non-blocking tryAcquire must not cut ahead of active or queued runs.
    assert.equal(registry.tryAcquire('bot-alpha', { sessionId: 's4', source: 'interactive' }), null);

    gate1.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(registry.getQueueDepth('bot-alpha'), 1);
    gate2.resolve();

    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, ['r1', 'r2', 'r3']);
    assert.equal(sameBotMaxActive, 1);
    assert.deepEqual(order, ['start:1:s1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
    assert.equal(registry.isBotRunning('bot-alpha'), false);
    assert.equal(registry.getQueueDepth('bot-alpha'), 0);

    // 2. Distinct botIds: run in parallel with real overlap.
    const bothEntered = createDeferred();
    const releaseBoth = createDeferred();
    let concurrentBots = 0;
    let maxConcurrentBots = 0;

    const runOne = (botId: string) => registry.runExclusive(botId, { sessionId: `sess-${botId}`, source: 'scheduled' }, async () => {
        concurrentBots += 1;
        maxConcurrentBots = Math.max(maxConcurrentBots, concurrentBots);
        if (concurrentBots === 2) {
            bothEntered.resolve();
        }
        await releaseBoth.promise;
        concurrentBots -= 1;
    });

    const crossA = runOne('bot-a');
    const crossB = runOne('bot-b');
    await bothEntered.promise;
    assert.equal(maxConcurrentBots, 2);
    releaseBoth.resolve();
    await Promise.all([crossA, crossB]);

    // 3. Direct synchronous handoff: `tryAcquire` immediately after `lease.release()`
    // cannot cut ahead of a queued `runExclusive` waiter.
    const holder = registry.tryAcquire('bot-handoff', { sessionId: 'h1', source: 'interactive' });
    assert.ok(holder);
    let waiterEntered = false;
    const waiterDone = registry.runExclusive('bot-handoff', { sessionId: 'h2', source: 'scheduled' }, () => {
        waiterEntered = true;
    });
    holder.release();
    assert.equal(registry.tryAcquire('bot-handoff', { sessionId: 'h3', source: 'interactive' }), null);
    assert.equal(registry.getActiveRun('bot-handoff')?.sessionId, 'h2');
    await waiterDone;
    assert.equal(waiterEntered, true);
    assert.equal(registry.isBotRunning('bot-handoff'), false);
});

test('AC-2: manual turn and new-mode scheduled job on the same Bot execute single-flight while another Bot runs concurrently', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const projectPathB = path.join(tempDir, 'workspace-patrol');
        await mkdir(projectPathB, { recursive: true });
        projectsDb.createProjectPath(projectPathB, 'Patrol Workspace');
        const botA = botsService.createBot({
            projectPath,
            slug: 'release-check',
            name: '发布检查',
        });
        const botB = botsService.createBot({
            projectPath: projectPathB,
            slug: 'test-patrol',
            name: '测试巡检',
        });

        const manualSessionA = 'sess-manual-a';
        const secondSessionA = 'sess-second-a';
        sessionsDb.createAppSession(manualSessionA, 'zcode', projectPath, 'Manual A');
        sessionsDb.setSessionBotId(manualSessionA, botA.botId);
        sessionsDb.createAppSession(secondSessionA, 'zcode', projectPath, 'Second A');
        sessionsDb.setSessionBotId(secondSessionA, botA.botId);

        const scheduledJobA = scheduledJobsDb.create({
            userId,
            name: 'Bot A new-mode check',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '检查发布状态',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: new Date(Date.now() - 10_000),
            botId: botA.botId,
        });

        const scheduledJobB = scheduledJobsDb.create({
            userId,
            name: 'Bot B patrol',
            provider: 'zcode',
            projectPath: projectPathB,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '执行测试巡检',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: new Date(Date.now() - 10_000),
            botId: botB.botId,
        });

        const manualStarted = createDeferred();
        const finishManual = createDeferred();
        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs, {
            onRun: async (_provider, _command, runtimeOptions) => {
                if (runtimeOptions.sessionId === manualSessionA) {
                    manualStarted.resolve();
                    await finishManual.promise;
                }
                return { terminalStatus: 'completed' };
            },
        });

        // Start manual turn on Bot A and hold it open.
        const manualTurnPromise = runDetachedChatTurn(
            {
                sessionId: manualSessionA,
                userId,
                content: '手动核查发版说明',
            },
            { runtime: fakeRuntime },
        );
        await manualStarted.promise;

        // Callback busy guard reports busy for ANY session of Bot A, but not Bot B.
        assert.equal(botsRuntime.isSessionBotBusy(secondSessionA), true);

        // Concurrent manual turn on a different session of Bot A is rejected with busy=true.
        const competingManual = await runDetachedChatTurn(
            {
                sessionId: secondSessionA,
                userId,
                content: '另一会话手动发送',
            },
            { runtime: fakeRuntime },
        );
        assert.equal(competingManual.started, false);
        assert.equal(competingManual.busy, true);
        assert.match(competingManual.error ?? '', /正在另一会话运行/);

        // Dispatch both due scheduled jobs while Bot A is busy:
        // Bot A's new-mode job must be skipped; Bot B's job must succeed concurrently.
        await dispatchDueScheduledJobs(fakeRuntime, new Date());

        const runsA = scheduledJobsService.listRuns(userId, scheduledJobA.id);
        assert.equal(runsA.length, 1);
        assert.equal(runsA[0].status, 'skipped');
        assert.match(runsA[0].error ?? '', /Another run is already in progress for this bot/);

        const runsB = scheduledJobsService.listRuns(userId, scheduledJobB.id);
        assert.equal(runsB.length, 1);
        assert.equal(runsB[0].status, 'succeeded');
        assert.ok(runsB[0].sessionId);
        assert.equal(sessionsDb.getSessionById(runsB[0].sessionId as string)?.bot_id, botB.botId);

        finishManual.resolve();
        const manualResult = await manualTurnPromise;
        assert.equal(manualResult.started, true);
        assert.equal(botsRuntime.isSessionBotBusy(secondSessionA), false);
        botsRuntime.shutdown();
    });
});

test('AC-3 dual paths: archived Bot blocks claimed recurring and one-off jobs (and aborts active runs), while active Bot one-off job runs after claimDue disables it', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectPath, userId }) => {
        const abortedSessions: Array<{ provider: LLMProvider; sessionId: string }> = [];
        const botsRuntime = wireBotsRuntime({
            abortSessionRun: async (provider, sessionId) => {
                abortedSessions.push({ provider, sessionId });
                return true;
            },
        });

        const activeProjectPath = path.join(tempDir, 'workspace-active-once');
        await mkdir(activeProjectPath, { recursive: true });
        projectsDb.createProjectPath(activeProjectPath, 'Active Once Workspace');

        const botArchived = botsService.createBot({
            projectPath,
            slug: 'archived-bot',
            name: '将被归档的 Bot',
        });
        const botActive = botsService.createBot({
            projectPath: activeProjectPath,
            slug: 'active-once-bot',
            name: '活跃一次性任务 Bot',
        });

        const activeSession = 'sess-archived-inflight';
        sessionsDb.createAppSession(activeSession, 'zcode', projectPath, 'In-flight Bot Session');
        sessionsDb.setSessionBotId(activeSession, botArchived.botId);

        // Simulate an in-flight turn + issued MCP token on botArchived to verify archiveBot revokes & aborts.
        const issuedToken = botsRuntime.authService.issueSessionToken(botArchived.botId, activeSession);
        const inflightLease = botsRuntime.runRegistry.tryAcquire(botArchived.botId, {
            sessionId: activeSession,
            source: 'interactive',
        });
        assert.ok(inflightLease);

        const now = new Date();
        const dueAt = new Date(now.getTime() - 10_000);

        const recurringJob = scheduledJobsDb.create({
            userId,
            name: 'Bot recurring job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '循环巡检',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: botArchived.botId,
        });

        const archivedOnceJob = scheduledJobsDb.create({
            userId,
            name: 'Archived Bot one-off job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '归档 Bot 的一次性任务',
            options: {},
            cronExpression: '0 9 1 1 *',
            timezone: 'Asia/Shanghai',
            runAt: dueAt,
            nextRunAt: dueAt,
            botId: botArchived.botId,
        });

        const activeOnceJob = scheduledJobsDb.create({
            userId,
            name: 'Active Bot one-off job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '活跃 Bot 的一次性任务',
            options: {},
            cronExpression: '0 9 1 1 *',
            timezone: 'Asia/Shanghai',
            runAt: dueAt,
            nextRunAt: dueAt,
            botId: botActive.botId,
        });

        // Step 1: claimDue claims all 3 jobs; both one-off jobs now have enabled = 0 in DB.
        const claimed = scheduledJobsService.claimDue(now);
        assert.equal(claimed.length, 3);
        assert.equal(scheduledJobsDb.getById(userId, archivedOnceJob.id)?.enabled, 0);
        assert.equal(scheduledJobsDb.getById(userId, activeOnceJob.id)?.enabled, 0);

        // Step 2: Archive botArchived AFTER claimDue and BEFORE executeScheduledJobRun.
        await botsService.archiveBot(botArchived.botId);

        // In-flight MCP token was revoked and abort was requested on active session.
        assert.equal(botsRuntime.authService.resolveToken(`Bearer ${issuedToken.token}`), null);
        assert.deepEqual(abortedSessions, [{ provider: 'zcode', sessionId: activeSession }]);
        inflightLease.release();

        // Step 3: Execute all 3 claimed runs.
        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        for (const entry of claimed) {
            await executeScheduledJobRun(entry.job, entry.runId, fakeRuntime, now);
        }

        // Recurring job & one-off job for archived Bot must both be skipped with zero engine starts.
        assert.equal(scheduledJobsService.listRuns(userId, recurringJob.id)[0]?.status, 'skipped');
        assert.equal(scheduledJobsService.listRuns(userId, archivedOnceJob.id)[0]?.status, 'skipped');

        // Active Bot's one-off job MUST run and succeed despite enabled = 0 after claimDue.
        const activeOnceRuns = scheduledJobsService.listRuns(userId, activeOnceJob.id);
        assert.equal(activeOnceRuns.length, 1);
        assert.equal(activeOnceRuns[0].status, 'succeeded');
        assert.equal(runs.length, 1);
        assert.match(runs[0].command, /活跃 Bot 的一次性任务/);

        botsRuntime.shutdown();
    });
});

test('AC-4: rotation or new-session initialization failure cleans up residual session, marks run failed, and never degrades to plain session', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const createdIds: string[] = [];
        const botsRuntime = wireBotsRuntime({
            createAppSession: (provider, targetProjectPath, initialPrompt) => {
                const sessionId = `residual-bot-session-${createdIds.length + 1}`;
                createdIds.push(sessionId);
                sessionsDb.createAppSession(sessionId, provider, targetProjectPath, initialPrompt);
                return { sessionId };
            },
            bindCreatedBotSession: () => {
                throw new Error('simulated bot_id persistence failure');
            },
        });

        const bot = botsService.createBot({
            projectPath,
            slug: 'fail-closed-bot',
            name: '故障闭环 Bot',
        });

        const originalSessionId = 'sess-original-reuse';
        sessionsDb.createAppSession(originalSessionId, 'zcode', projectPath, 'Original Bot session');
        sessionsDb.setSessionBotId(originalSessionId, bot.botId);

        const rotatingJob = scheduledJobsDb.create({
            userId,
            name: 'Rotating Bot job',
            provider: 'zcode',
            projectPath,
            sessionId: originalSessionId,
            sessionMode: 'reuse',
            rotateAfterDays: 7,
            prompt: '轮转执行',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: new Date(Date.now() - 10_000),
            botId: bot.botId,
        });

        const newModeJob = scheduledJobsDb.create({
            userId,
            name: 'New-mode Bot job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '新建执行',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: new Date(Date.now() - 10_000),
            botId: bot.botId,
        });

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        const futureRotationNow = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);

        const manualRotate = scheduledJobsService.requestManualRun(userId, rotatingJob.id);
        await executeScheduledJobRun(manualRotate.job, manualRotate.runId, fakeRuntime, futureRotationNow);

        // Rotation failed closed: original binding intact, residual session cleaned up, zero engine starts.
        assert.equal(scheduledJobsDb.getById(userId, rotatingJob.id)?.session_id, originalSessionId);
        assert.equal(sessionsDb.getSessionById(originalSessionId)?.isArchived, 0);
        assert.equal(sessionsDb.getSessionById(createdIds[0]), null);
        assert.equal(scheduledJobsService.listRuns(userId, rotatingJob.id)[0]?.status, 'failed');
        assert.equal(runs.length, 0);

        const manualNew = scheduledJobsService.requestManualRun(userId, newModeJob.id);
        await executeScheduledJobRun(manualNew.job, manualNew.runId, fakeRuntime, new Date());

        assert.equal(sessionsDb.getSessionById(createdIds[1]), null);
        assert.equal(scheduledJobsService.listRuns(userId, newModeJob.id)[0]?.status, 'failed');
        assert.equal(runs.length, 0);

        botsRuntime.shutdown();
    });
});

test('E2E vertical loop: two ZCode Bots stay isolated across interactive first turn, envelope stripping, permission clamping, and scheduled rotation', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const patrolProjectPath = path.join(tempDir, 'workspace-zcode-patrol');
        await mkdir(patrolProjectPath, { recursive: true });
        projectsDb.createProjectPath(patrolProjectPath, 'ZCode Patrol Workspace');

        const releaseBot = botsService.createBot({
            projectPath,
            slug: 'release-check',
            name: '发布检查',
            defaultProvider: 'zcode',
            defaultModel: 'zcode-pro',
            defaultEffort: 'high',
            permissionMode: 'default',
            soulPrompt: '你是发布检查 Bot，只关心发布门禁与阻塞项。',
            workingState: {
                activeGoals: ['完成 2a 回归验证'],
                blockers: ['RELEASE_BLOCKER_ONLY'],
                nextWakeupNote: '确认构建通过',
            },
        });
        const patrolBot = botsService.createBot({
            projectPath: patrolProjectPath,
            slug: 'test-patrol',
            name: '测试巡检',
            defaultProvider: 'zcode',
            permissionMode: 'default',
            soulPrompt: '你是测试巡检 Bot，只关心单测稳定性。',
            workingState: {
                activeGoals: ['排查 flaky 用例'],
                blockers: ['PATROL_SECRET_BLOCKER'],
                nextWakeupNote: '重跑失败用例',
            },
        });

        await botsRuntime.memoryManager.retain({
            botId: releaseBot.botId,
            tier: 'semantic',
            category: 'decision',
            content: 'RELEASE_MEMORY_FACT: 发布前必须运行 build:server',
            importance: 5,
        });
        await botsRuntime.memoryManager.retain({
            botId: patrolBot.botId,
            tier: 'semantic',
            category: 'decision',
            content: 'PATROL_MEMORY_FACT: 仅属于测试巡检的私密记录',
            importance: 5,
        });

        const releaseSession = 'sess-zcode-release';
        const plainSession = 'sess-zcode-plain';
        sessionsDb.createAppSession(releaseSession, 'zcode', projectPath, 'Release Chat');
        sessionsDb.setSessionBotId(releaseSession, releaseBot.botId);
        sessionsDb.createAppSession(plainSession, 'zcode', projectPath, 'Plain Chat');

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        // 1. Plain session receives zero dynamic Bot MCP servers and raw prompt.
        await runDetachedChatTurn(
            { sessionId: plainSession, userId, content: '普通会话你好' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs.length, 1);
        assert.equal(runs[0].command, '普通会话你好');
        assert.equal(runs[0].options.sessionMcpServers, undefined);

        // 2. Interactive first turn on ZCode Bot injects L0 + isolated warm memory snapshot + cloudcli-bot MCP
        // and honours the user's live composer permission choice (e.g. bypassPermissions).
        await runDetachedChatTurn(
            {
                sessionId: releaseSession,
                userId,
                content: '请开始核对本次发布',
                options: { permissionMode: 'bypassPermissions', skipPermissions: true },
            },
            { runtime: fakeRuntime },
        );
        assert.equal(runs.length, 2);
        const firstBotRun = runs[1];
        assert.equal(firstBotRun.options.permissionMode, 'bypassPermissions', 'interactive turn must honour user composer permissionMode');
        assert.equal(firstBotRun.options.skipPermissions, true, 'interactive turn must align skipPermissions with composer permissionMode');
        const injectedMcp = firstBotRun.options.sessionMcpServers as SessionDynamicMcpServer[] | undefined;
        assert.ok(Array.isArray(injectedMcp) && injectedMcp.length === 1);
        assert.equal(injectedMcp[0].name, BOT_MCP_SERVER_NAME);
        assert.match(firstBotRun.command, /\[CloudCLI Bot Context /);
        assert.match(firstBotRun.command, /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*你是发布检查 Bot/);
        assert.match(firstBotRun.command, /\.bot\/AGENTS\.md/);
        assert.equal(firstBotRun.command.includes('RELEASE_BLOCKER_ONLY'), true, 'interactive first turn includes own Bot warm workbench');
        assert.equal(firstBotRun.command.includes('RELEASE_MEMORY_FACT'), true, 'interactive first turn includes own Bot core memory');
        assert.equal(firstBotRun.command.includes('PATROL_SECRET_BLOCKER'), false, 'interactive first turn must stay strictly isolated from other Bots');
        assert.equal(firstBotRun.command.includes('PATROL_MEMORY_FACT'), false, 'interactive first turn must never leak other Bots memories');

        // Transcript unification strips envelope into structured badge, preserving clean user text.
        const unifiedMessages: NormalizedMessage[] = [
            {
                id: 'user-msg-1',
                provider: 'zcode',
                sessionId: releaseSession,
                kind: 'text',
                role: 'user',
                content: firstBotRun.command,
                timestamp: new Date().toISOString(),
            },
        ];
        prepareTranscriptMessages(unifiedMessages);
        assert.equal(unifiedMessages[0].content, '请开始核对本次发布');
        assert.equal(unifiedMessages[0].botContextBadge?.botId, releaseBot.botId);
        assert.equal(unifiedMessages[0].botContextBadge?.botName, '发布检查');
        assert.equal(unifiedMessages[0].botContextBadge?.mode, 'interactive');
        assert.match(unifiedMessages[0].botContextBadge?.contextBody ?? '', /RELEASE_MEMORY_FACT/);

        // Live echoed user message through ChatSessionWriter also strips envelope uniformly.
        const liveCaptured: NormalizedMessage[] = [];
        const liveRun = chatRunRegistry.startRun({
            appSessionId: releaseSession,
            provider: 'zcode',
            providerSessionId: null,
            connection: {
                readyState: 1,
                send(payload: string) {
                    liveCaptured.push(JSON.parse(payload) as NormalizedMessage);
                },
            },
            userId,
        });
        assert.ok(liveRun);
        liveRun.writer.send({
            id: 'live-user-msg-1',
            provider: 'zcode',
            sessionId: releaseSession,
            kind: 'text',
            role: 'user',
            content: firstBotRun.command,
            timestamp: new Date().toISOString(),
        });
        chatRunRegistry.completeRunIfCurrent(liveRun, { exitCode: 0, reason: 'engine_completed' });
        const liveEcho = liveCaptured.find((frame) => frame.id === 'live-user-msg-1');
        assert.equal(liveEcho?.content, '请开始核对本次发布');
        assert.equal(liveEcho?.botContextBadge?.botId, releaseBot.botId);
        assert.equal(liveEcho?.botContextBadge?.botName, '发布检查');
        assert.equal(liveEcho?.botContextBadge?.mode, 'interactive');
        assert.match(liveEcho?.botContextBadge?.contextBody ?? '', /RELEASE_BLOCKER_ONLY/);

        // Creating a reuse scheduled job via scheduledJobsService inherits session.bot_id.
        const serviceCreatedJob = scheduledJobsService.create({
            userId,
            name: '服务层创建的复用 Bot 任务',
            sessionId: releaseSession,
            sessionMode: 'reuse',
            rotateAfterDays: 7,
            prompt: '复查发布阻塞项',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
        });
        assert.equal(scheduledJobsDb.getById(userId, serviceCreatedJob.id)?.bot_id, releaseBot.botId);
        scheduledJobsService.remove(userId, serviceCreatedJob.id);

        // 3. Scheduled rotation on releaseBot atomically creates a fresh Bot-bound session,
        // carries model/effort/clamped permission, archives old session, and injects isolated wakeup context.
        const job = scheduledJobsDb.create({
            userId,
            name: '发布检查定时轮转',
            provider: 'zcode',
            projectPath,
            sessionId: releaseSession,
            sessionMode: 'reuse',
            rotateAfterDays: 7,
            prompt: '核对 build:server 与当前阻塞项',
            options: { permissionMode: 'bypassPermissions' },
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: new Date(Date.now() - 10_000),
            botId: releaseBot.botId,
        });

        const manualRotate = scheduledJobsService.requestManualRun(userId, job.id);
        const rotatedNow = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
        await executeScheduledJobRun(manualRotate.job, manualRotate.runId, fakeRuntime, rotatedNow);

        const rotatedSessionId = scheduledJobsDb.getById(userId, job.id)?.session_id;
        assert.ok(rotatedSessionId && rotatedSessionId !== releaseSession);
        const rotatedSession = sessionsDb.getSessionById(rotatedSessionId);
        assert.equal(rotatedSession?.bot_id, releaseBot.botId);
        assert.equal(rotatedSession?.model, 'zcode-pro');
        assert.equal(rotatedSession?.effort, 'high');
        assert.equal(rotatedSession?.permission_mode, 'default');
        assert.equal(sessionsDb.getSessionById(releaseSession)?.isArchived, 1);

        assert.equal(runs.length, 3);
        const wakeupRun = runs[2];
        assert.equal(wakeupRun.options.permissionMode, 'default', 'scheduled wakeup must remain clamped to Bot ceiling');
        assert.equal(wakeupRun.options.skipPermissions, false, 'scheduled wakeup must clamp skipPermissions to Bot ceiling');
        assert.match(wakeupRun.command, /mode=wakeup\]/);
        assert.match(wakeupRun.command, /RELEASE_BLOCKER_ONLY/);
        assert.match(wakeupRun.command, /RELEASE_MEMORY_FACT/);
        assert.equal(wakeupRun.command.includes('PATROL_SECRET_BLOCKER'), false);
        assert.equal(wakeupRun.command.includes('PATROL_MEMORY_FACT'), false);

        botsRuntime.shutdown();
    });
});

test('edge cases: manual run on disabled job, archived reuse session recovery, and auto-archive token revocation', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const bot = botsService.createBot({
            projectPath,
            slug: 'edge-bot',
            name: '边界回归 Bot',
            defaultProvider: 'zcode',
            defaultModel: 'zcode-pro',
            defaultEffort: 'medium',
            permissionMode: 'default',
        });

        const boundSessionId = 'sess-edge-bound';
        sessionsDb.createAppSession(boundSessionId, 'zcode', projectPath, 'Bound session');
        sessionsDb.setSessionBotId(boundSessionId, bot.botId);
        sessionsDb.setSessionModel(boundSessionId, 'zcode-pro');
        sessionsDb.setSessionEffort(boundSessionId, 'high');

        const issued = botsRuntime.authService.issueSessionToken(bot.botId, boundSessionId);
        assert.ok(botsRuntime.authService.resolveToken(`Bearer ${issued.token}`));

        // 1. Auto-archive must revoke the archived Bot session's MCP token.
        getConnection()
            .prepare("UPDATE sessions SET updated_at = '2020-01-01T00:00:00.000Z' WHERE session_id = ?")
            .run(boundSessionId);
        const archived = await sessionsAutoArchiveService.runAutoArchive(1);
        assert.equal(archived.archivedCount, 1);
        assert.equal(sessionsDb.getSessionById(boundSessionId)?.isArchived, 1);
        assert.equal(botsRuntime.authService.resolveToken(`Bearer ${issued.token}`), null);

        // 2. Manual run on a disabled recurring Bot job stays allowed when the Bot is active,
        // and because its bound reuse session is now archived, it atomically creates & rebinds a fresh active Bot session.
        const pausedJob = scheduledJobsDb.create({
            userId,
            name: 'Manually triggered paused job',
            provider: 'zcode',
            projectPath,
            sessionId: boundSessionId,
            sessionMode: 'reuse',
            rotateAfterDays: null,
            prompt: '执行手动复查',
            options: { permissionMode: 'bypassPermissions' },
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: new Date(Date.now() + 60_000),
            botId: bot.botId,
        });
        scheduledJobsService.update(userId, pausedJob.id, { enabled: false });

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        const manual = scheduledJobsService.requestManualRun(userId, pausedJob.id);
        await executeScheduledJobRun(manual.job, manual.runId, fakeRuntime, new Date());

        const reboundSessionId = scheduledJobsDb.getById(userId, pausedJob.id)?.session_id;
        assert.ok(reboundSessionId && reboundSessionId !== boundSessionId);
        const freshSession = sessionsDb.getSessionById(reboundSessionId);
        assert.equal(freshSession?.bot_id, bot.botId);
        assert.equal(freshSession?.isArchived, 0);
        assert.equal(freshSession?.model, 'zcode-pro');
        assert.equal(freshSession?.effort, 'high');
        assert.equal(freshSession?.permission_mode, 'default');
        assert.equal(scheduledJobsService.listRuns(userId, pausedJob.id)[0]?.status, 'succeeded');
        assert.equal(runs.length, 1);

        // 3. Archiving the Bot still blocks even a manual run.
        await botsService.archiveBot(bot.botId);
        const manualAfterArchive = scheduledJobsService.requestManualRun(userId, pausedJob.id);
        await executeScheduledJobRun(manualAfterArchive.job, manualAfterArchive.runId, fakeRuntime, new Date());
        assert.equal(scheduledJobsService.listRuns(userId, pausedJob.id)[0]?.status, 'skipped');
        assert.equal(runs.length, 1);

        botsRuntime.shutdown();
    });
});

test('AC-3 async barrier: archiving Bot during wakeup memory recall invokes engine 0 times and preserves skipped status', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const baseMemory = createBotMemoryManager({ externalProviders: [] });
        const recallEntered = createDeferred();
        const releaseRecall = createDeferred();
        let blockedOnce = false;
        const gatedMemory = {
            ...baseMemory,
            async recall(input: Parameters<typeof baseMemory.recall>[0]) {
                if (!blockedOnce) {
                    blockedOnce = true;
                    recallEntered.resolve();
                    await releaseRecall.promise;
                }
                return baseMemory.recall(input);
            },
        };

        const botsRuntime = wireBotsRuntime({ memoryManager: gatedMemory });
        const bot = botsService.createBot({
            projectPath,
            slug: 'barrier-archive-bot',
            name: '异步屏障归档 Bot',
        });

        const now = new Date();
        const dueAt = new Date(now.getTime() - 10_000);
        const job = scheduledJobsDb.create({
            userId,
            name: 'Barrier archive recurring job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '执行异步屏障测试（归档 Bot）',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: bot.botId,
        });

        const claimed = scheduledJobsService.claimDue(now);
        assert.equal(claimed.length, 1);
        const { runId } = claimed[0];

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        const executionPromise = executeScheduledJobRun(claimed[0].job, runId, fakeRuntime, now);

        // Wait until dispatcher has passed pre-checks and is awaiting wakeup memory recall.
        await recallEntered.promise;
        assert.equal(scheduledJobsDb.getRunById(runId)?.launched_at, null);

        // Archive the Bot while recall is in flight.
        await botsService.archiveBot(bot.botId);
        assert.equal(scheduledJobsDb.getRunById(runId)?.status, 'skipped');
        assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'skipped');
        assert.equal(runs.length, 0);

        // Unblock recall and wait for executeScheduledJobRun to settle.
        releaseRecall.resolve();
        await executionPromise;

        assert.equal(runs.length, 0, 'engine must never be invoked after Bot archive during memory recall');
        const settledRun = scheduledJobsDb.getRunById(runId);
        assert.equal(settledRun?.status, 'skipped');
        assert.equal(settledRun?.launched_at, null);
        assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'skipped');

        botsRuntime.shutdown();
    });
});

test('AC-3 async barrier: manually disabling scheduled job during wakeup memory recall invokes engine 0 times and preserves skipped status (while already-launched runs finish normally)', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const baseMemory = createBotMemoryManager({ externalProviders: [] });
        const recallEntered = createDeferred();
        const releaseRecall = createDeferred();
        let gateRecall = true;
        const gatedMemory = {
            ...baseMemory,
            async recall(input: Parameters<typeof baseMemory.recall>[0]) {
                if (gateRecall) {
                    gateRecall = false;
                    recallEntered.resolve();
                    await releaseRecall.promise;
                }
                return baseMemory.recall(input);
            },
        };

        const botsRuntime = wireBotsRuntime({ memoryManager: gatedMemory });
        const bot = botsService.createBot({
            projectPath,
            slug: 'barrier-disable-bot',
            name: '异步屏障停用任务 Bot',
        });

        const now = new Date();
        const dueAt = new Date(now.getTime() - 10_000);
        const job = scheduledJobsDb.create({
            userId,
            name: 'Barrier disable recurring job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '执行异步屏障测试（停用定时任务）',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: bot.botId,
        });

        const claimed = scheduledJobsService.claimDue(now);
        assert.equal(claimed.length, 1);
        const { runId } = claimed[0];

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        const executionPromise = executeScheduledJobRun(claimed[0].job, runId, fakeRuntime, now);

        // Wait until wakeup memory recall is in flight (Bot stays active).
        await recallEntered.promise;
        assert.equal(scheduledJobsDb.getRunById(runId)?.launched_at, null);

        // Manually disable the scheduled job while recall is in flight.
        scheduledJobsService.update(userId, job.id, { enabled: false });
        assert.equal(scheduledJobsDb.getRunById(runId)?.status, 'skipped');
        assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'skipped');
        assert.equal(runs.length, 0);

        // Unblock recall: engine launch permit must reject and preserve `skipped`.
        releaseRecall.resolve();
        await executionPromise;

        assert.equal(runs.length, 0, 'engine must never be invoked after job disable during memory recall');
        const settledRun = scheduledJobsDb.getRunById(runId);
        assert.equal(settledRun?.status, 'skipped');
        assert.equal(settledRun?.launched_at, null);
        assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'skipped');

        // Verify distinction between claimed vs launched: once the engine takes over (`launched_at` set),
        // disabling the job mid-turn does not retroactively overwrite the active run as `skipped`.
        scheduledJobsService.update(userId, job.id, { enabled: true });
        const engineEntered = createDeferred();
        const releaseEngine = createDeferred();
        const launchedRuntime = createFakeRuntime(runs, {
            onRun: async () => {
                engineEntered.resolve();
                await releaseEngine.promise;
                return { terminalStatus: 'completed' };
            },
        });
        const manual = scheduledJobsService.requestManualRun(userId, job.id);
        const launchedPromise = executeScheduledJobRun(manual.job, manual.runId, launchedRuntime, new Date());

        await engineEntered.promise;
        const inFlightRun = scheduledJobsDb.getRunById(manual.runId);
        assert.equal(inFlightRun?.status, 'running');
        assert.ok(inFlightRun?.launched_at, 'launched_at must be stamped once engine takes over');

        scheduledJobsService.update(userId, job.id, { enabled: false });
        assert.equal(scheduledJobsDb.getRunById(manual.runId)?.status, 'running');

        releaseEngine.resolve();
        await launchedPromise;
        assert.equal(runs.length, 1);
        assert.equal(scheduledJobsDb.getRunById(manual.runId)?.status, 'succeeded');
        assert.equal(scheduledJobsDb.getById(userId, job.id)?.last_status, 'succeeded');

        botsRuntime.shutdown();
    });
});

test('project force-delete barrier blocks scheduled claims, in-flight pre-launch runs, manual runs, bot creation, and turns during async disk cleanup, then purges ledger after commit', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectId, projectPath, userId }) => {
        const baseMemory = createBotMemoryManager({ externalProviders: [] });
        const recallEntered = createDeferred();
        const releaseRecall = createDeferred();
        let gateRecall = true;
        const gatedMemory = {
            ...baseMemory,
            async recall(input: Parameters<typeof baseMemory.recall>[0]) {
                if (gateRecall) {
                    gateRecall = false;
                    recallEntered.resolve();
                    await releaseRecall.promise;
                }
                return baseMemory.recall(input);
            },
        };

        const abortedSessions: Array<{ provider: LLMProvider; sessionId: string }> = [];
        const botsRuntime = wireBotsRuntime({
            memoryManager: gatedMemory,
            abortSessionRun: async (provider, sessionId) => {
                abortedSessions.push({ provider, sessionId });
                return true;
            },
        });

        // Create a second unrelated project to confirm the force-delete barrier is strictly project-scoped.
        const otherProjectDir = path.join(tempDir, 'other-workspace');
        await mkdir(otherProjectDir, { recursive: true });
        const otherProject = projectsDb.createProjectPath(otherProjectDir, 'Other Workspace');
        assert.ok(otherProject.project);
        const otherProjectPath = otherProject.project.project_path;

        const targetBot = botsService.createBot({
            projectPath,
            slug: 'force-del-bot',
            name: '强删屏障 Bot',
        });
        const otherBot = botsService.createBot({
            projectPath: otherProjectPath,
            slug: 'other-bot',
            name: '无关项目 Bot',
        });

        await baseMemory.retain({
            botId: targetBot.botId,
            tier: 'semantic',
            category: 'decision',
            content: 'FORCE_DELETE_LEDGER_FACT: 提交后必须清理磁盘账本',
            importance: 5,
        });
        const targetLedgerPath = getBotLedgerPath(projectPath);
        assert.equal(existsSync(targetLedgerPath), true);

        // Simulate an already-active session token on targetBot before force-delete begins.
        const preExistingSessionId = 'sess-force-del-inflight';
        sessionsDb.createAppSession(preExistingSessionId, 'zcode', projectPath, 'Pre-existing Bot Session');
        sessionsDb.setSessionBotId(preExistingSessionId, targetBot.botId);
        const issuedToken = botsRuntime.authService.issueSessionToken(targetBot.botId, preExistingSessionId);

        // Plain session in the target project to verify non-Bot turns are also blocked during force-delete.
        const plainSessionId = 'sess-force-del-plain';
        sessionsDb.createAppSession(plainSessionId, 'zcode', projectPath, 'Plain Session');

        // 1) A Bot job claimed BEFORE force-delete begins and paused in wakeup memory recall.
        const now = new Date();
        const dueAt = new Date(now.getTime() - 10_000);
        const preClaimedJob = scheduledJobsDb.create({
            userId,
            name: 'Pre-claimed Bot job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '强删前已领取但尚未进入引擎',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: targetBot.botId,
        });

        const preClaimed = scheduledJobsService.claimDue(now);
        assert.equal(preClaimed.length, 1);
        const preClaimedRunId = preClaimed[0].runId;

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        const preClaimedExecPromise = executeScheduledJobRun(preClaimed[0].job, preClaimedRunId, fakeRuntime, now);
        await recallEntered.promise;

        // 2) Additional due jobs that become due during the force-delete disk-cleanup window.
        const dueBotRecurringJob = scheduledJobsDb.create({
            userId,
            name: 'Mid-delete Bot recurring job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '强删磁盘清理窗口内的周期任务',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: targetBot.botId,
        });
        const dueBotOnceJob = scheduledJobsDb.create({
            userId,
            name: 'Mid-delete Bot one-off job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '强删磁盘清理窗口内的一次性任务',
            options: {},
            cronExpression: '0 9 1 1 *',
            timezone: 'Asia/Shanghai',
            runAt: dueAt,
            nextRunAt: dueAt,
            botId: targetBot.botId,
        });
        const duePlainJob = scheduledJobsDb.create({
            userId,
            name: 'Mid-delete plain project job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '强删磁盘清理窗口内的普通任务',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: null,
        });
        const unrelatedOtherJob = scheduledJobsDb.create({
            userId,
            name: 'Unrelated project Bot job',
            provider: 'zcode',
            projectPath: otherProjectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '无关项目的定时任务应正常执行',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: otherBot.botId,
        });

        // Hold force-delete in the async disk-cleanup stage (after abort was sent, before DB commit).
        const cleanupEntered = createDeferred();
        const releaseCleanup = createDeferred();
        const originalDeleteProviderProjectStorage = sessionsService.deleteProviderProjectStorage;
        sessionsService.deleteProviderProjectStorage = async (targetPath: string) => {
            if (targetPath === projectPath) {
                cleanupEntered.resolve();
                await releaseCleanup.promise;
            }
            await originalDeleteProviderProjectStorage.call(sessionsService, targetPath);
        };

        try {
            const deletePromise = deleteOrArchiveProject(projectId, true);
            await cleanupEntered.promise;

            // Barrier is active for target project only; abort was issued; disk ledger not purged yet.
            assert.equal(isProjectForceDeleting(projectPath), true);
            assert.equal(isProjectForceDeleting(otherProjectPath), false);
            assert.equal(botsRuntime.authService.resolveToken(`Bearer ${issuedToken.token}`), null);
            const preClaimedSessionId = scheduledJobsDb.getRunById(preClaimedRunId)?.session_id;
            assert.ok(preClaimedSessionId);
            assert.deepEqual(abortedSessions, [
                { provider: 'zcode', sessionId: preClaimedSessionId },
            ]);
            assert.equal(existsSync(targetLedgerPath), true);

            // Unblock the pre-claimed job while force-delete is still waiting on disk cleanup:
            // it must be blocked before engine takeover with 0 engine invocations.
            releaseRecall.resolve();
            await preClaimedExecPromise;
            assert.equal(runs.length, 0, 'pre-claimed job must not invoke engine while project is force-deleting');
            const settledPreClaimedRun = scheduledJobsDb.getRunById(preClaimedRunId);
            assert.equal(settledPreClaimedRun?.status, 'skipped');
            assert.equal(settledPreClaimedRun?.launched_at, null);

            // Scheduler poll during disk cleanup must skip all target-project jobs and run only the unrelated project's job.
            const claimedCount = await dispatchDueScheduledJobs(fakeRuntime, now);
            assert.equal(claimedCount, 1);
            assert.equal(runs.length, 1);
            assert.match(runs[0].command, /无关项目的定时任务应正常执行/);
            assert.equal(scheduledJobsService.listRuns(userId, dueBotRecurringJob.id).length, 0);
            assert.equal(scheduledJobsService.listRuns(userId, dueBotOnceJob.id).length, 0);
            assert.equal(scheduledJobsService.listRuns(userId, duePlainJob.id).length, 0);
            assert.equal(scheduledJobsService.listRuns(userId, unrelatedOtherJob.id)[0]?.status, 'succeeded');

            // Manual run, Bot creation, and plain chat turn in the force-deleting project are all rejected.
            assert.throws(
                () => scheduledJobsService.requestManualRun(userId, dueBotRecurringJob.id),
                (error: unknown) => (error as { code?: string }).code === 'PROJECT_FORCE_DELETING',
            );
            assert.throws(
                () => botsService.createBot({ projectPath, slug: 'mid-delete-bot', name: 'Mid Delete' }),
                (error: unknown) => (error as { code?: string }).code === 'PROJECT_FORCE_DELETING',
            );
            const blockedTurn = await runDetachedChatTurn(
                { sessionId: plainSessionId, userId, content: '强删期间普通对话' },
                { runtime: fakeRuntime },
            );
            assert.equal(blockedTurn.started, false);
            assert.equal(runs.length, 1);

            // Finish disk cleanup -> DB transaction commits -> Bot ledger purged after commit.
            releaseCleanup.resolve();
            await deletePromise;
        } finally {
            sessionsService.deleteProviderProjectStorage = originalDeleteProviderProjectStorage;
        }

        assert.equal(isProjectForceDeleting(projectPath), false);
        assert.equal(projectsDb.getProjectById(projectId), null);
        assert.equal(botsService.getBotById(targetBot.botId), null);
        assert.equal(scheduledJobsDb.getById(userId, preClaimedJob.id), null);
        assert.equal(scheduledJobsDb.getById(userId, dueBotRecurringJob.id), null);
        assert.equal(scheduledJobsDb.getById(userId, dueBotOnceJob.id), null);
        assert.equal(existsSync(targetLedgerPath), true);
        assert.equal(runs.length, 1, 'deleted project must have zero engine invocations throughout force-delete');

        botsRuntime.shutdown();
    });
});

test('project force-delete failure during disk cleanup releases barrier, preserves Bot ledger, and restores recurring & one-off scheduled jobs', async () => {
    await withIsolatedRuntimeEnv(async ({ projectId, projectPath, userId }) => {
        const memory = createBotMemoryManager({ externalProviders: [] });
        const botsRuntime = wireBotsRuntime({ memoryManager: memory });

        const bot = botsService.createBot({
            projectPath,
            slug: 'recover-bot',
            name: '强删失败恢复 Bot',
        });
        await memory.retain({
            botId: bot.botId,
            tier: 'semantic',
            category: 'decision',
            content: 'RECOVER_AFTER_FAILED_DELETE: 强删失败后账本与任务必须恢复',
            importance: 5,
        });

        const now = new Date();
        const dueAt = new Date(now.getTime() - 10_000);
        const recurringJob = scheduledJobsDb.create({
            userId,
            name: 'Recoverable recurring job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '恢复后的周期任务',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: bot.botId,
        });
        const oneOffJob = scheduledJobsDb.create({
            userId,
            name: 'Recoverable one-off job',
            provider: 'zcode',
            projectPath,
            sessionId: null,
            sessionMode: 'new',
            rotateAfterDays: null,
            prompt: '恢复后的一次性任务',
            options: {},
            cronExpression: '0 9 1 1 *',
            timezone: 'Asia/Shanghai',
            runAt: dueAt,
            nextRunAt: dueAt,
            botId: null,
        });

        const cleanupEntered = createDeferred();
        const releaseCleanup = createDeferred();
        const originalDeleteProviderProjectStorage = sessionsService.deleteProviderProjectStorage;
        sessionsService.deleteProviderProjectStorage = async (targetPath: string) => {
            if (targetPath === projectPath) {
                cleanupEntered.resolve();
                await releaseCleanup.promise;
                throw new Error('EIO: simulated provider storage cleanup failure');
            }
            await originalDeleteProviderProjectStorage.call(sessionsService, targetPath);
        };

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        try {
            const deletePromise = deleteOrArchiveProject(projectId, true);
            await cleanupEntered.promise;

            assert.equal(isProjectForceDeleting(projectPath), true);

            // While force-delete is in flight, due jobs are skipped WITHOUT advancing next_run_at
            // or consuming one-off enabled=1.
            const midDeleteClaimed = await dispatchDueScheduledJobs(fakeRuntime, now);
            assert.equal(midDeleteClaimed, 0);
            assert.equal(runs.length, 0);
            assert.equal(scheduledJobsDb.getById(userId, recurringJob.id)?.next_run_at, dueAt.toISOString());
            assert.equal(scheduledJobsDb.getById(userId, oneOffJob.id)?.enabled, 1);

            releaseCleanup.resolve();
            await assert.rejects(
                () => deletePromise,
                /EIO: simulated provider storage cleanup failure/,
            );
        } finally {
            sessionsService.deleteProviderProjectStorage = originalDeleteProviderProjectStorage;
        }

        // After failure: barrier is cleared, project/Bot/jobs/ledger are intact, and scheduling resumes cleanly.
        assert.equal(isProjectForceDeleting(projectPath), false);
        assert.ok(projectsDb.getProjectById(projectId));
        assert.ok(botsService.getBotById(bot.botId));
        assert.equal(existsSync(getBotLedgerPath(projectPath)), true);

        const recalled = await memory.recall({
            botId: bot.botId,
            query: 'RECOVER_AFTER_FAILED_DELETE',
        });
        assert.equal(recalled.length, 1);
        assert.match(recalled[0]?.content ?? '', /RECOVER_AFTER_FAILED_DELETE/);

        const recoveredClaimed = await dispatchDueScheduledJobs(fakeRuntime, now);
        assert.equal(recoveredClaimed, 2);
        assert.equal(runs.length, 2);
        assert.equal(scheduledJobsService.listRuns(userId, recurringJob.id)[0]?.status, 'succeeded');
        assert.equal(scheduledJobsService.listRuns(userId, oneOffJob.id)[0]?.status, 'succeeded');

        botsRuntime.shutdown();
    });
});

test('first turn, scheduled checks and callbacks share bounded fresh memory without persona text', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath }) => {
        const runtime = wireBotsRuntime();
        try {
            const bot = botsService.createBot({
                projectPath, slug: 'shared', name: 'Shared', defaultProvider: 'zcode', soulPrompt: 'PRIVATE_PERSONA',
            });
            for (let i = 0; i < 6; i++) {
                botWorkspaceStore.appendEpisodeEntry(projectPath, bot.name, {
                    opId: `shared-${i}`, trigger: 'idle', sessionId: 'prev', summary: `HANDOFF_${i}`,
                });
            }
            runtime.memoryManager.recall = async (input) => {
                assert.equal(input.limit, 5);
                assert.equal(input.query, '检查进度');
                return [];
            };
            for (const source of ['interactive', 'scheduled', 'callback'] as const) {
                const sessionId = `shared-${source}`;
                sessionsDb.createAppSession(sessionId, 'zcode', projectPath, 'Shared');
                sessionsDb.setSessionBotId(sessionId, bot.botId);
                const turn = await runtime.prepareSessionTurn({
                    sessionId, botId: bot.botId, provider: 'zcode', providerSessionId: null,
                    command: '检查进度', source,
                });
                assert.ok(turn.allowed);
                turn.release({ successful: false });
                assert.match(turn.command, /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*PRIVATE_PERSONA/);
                assert.match(turn.command, /last 3 days/);
                assert.equal(turn.command.match(/HANDOFF_/g)?.length, 5);
                assert.match(turn.command, /Auto-maintenance rule/);
            }
        } finally {
            runtime.shutdown();
        }
    });
});

test('scheduled turns omit persona text and only successful jobs schedule idle consolidation', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath }) => {
        const runtime = wireBotsRuntime();
        const queued: string[] = [];
        runtime.autoConsolidator.scheduleIdleConsolidation = (_, id) => queued.push(id);
        try {
            const bot = botsService.createBot({
                projectPath, slug: 'daily', name: 'Daily', defaultProvider: 'claude',
                soulPrompt: '人设'.repeat(2000) + 'PERSONA_END',
            });
            const sessionId = 'daily-run';
            sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Daily');
            sessionsDb.setSessionBotId(sessionId, bot.botId);
            await runtime.memoryManager.retain({
                botId: bot.botId, tier: 'semantic', category: 'preference',
                content: '发布巡检 DAILY_MEMORY', importance: 5,
            });
            const input = {
                sessionId, botId: bot.botId, provider: 'claude', providerSessionId: 'reused',
                command: '发布巡检', source: 'scheduled',
            } as const;
            for (const successful of [false, true]) {
                const turn = await runtime.prepareSessionTurn(input);
                assert.ok(turn.allowed);
                turn.release({ successful });
                assert.doesNotMatch(turn.command, /人设人设|PERSONA_END/);
                assert.match(turn.command, /AGENTS\.md/);
                assert.equal(turn.command.split('DAILY_MEMORY').length, 2);
                assert.match(turn.command, /Auto-maintenance rule/);
                assert.deepEqual(queued, successful ? [sessionId] : []);
            }
            getConnection().prepare('UPDATE bot_agenda_settings SET check_session_id = ? WHERE bot_id = ?')
                .run(sessionId, bot.botId);
            const check = await runtime.prepareSessionTurn(input);
            assert.ok(check.allowed);
            check.release({ successful: true });
            assert.deepEqual(queued, [sessionId]);
        } finally {
            runtime.shutdown();
        }
    });
});

test('scheduled engine failure skips consolidation and a later job preserves prior pending work', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const fetched: string[] = [];
        const runtime = wireBotsRuntime({
            consolidatorOptions: {
                idleDelayMs: 20,
                fetchSessionMessages: async (sid) => {
                    fetched.push(sid);
                    return [];
                },
            },
        });
        try {
            const bot = botsService.createBot({ projectPath, slug: 'check', name: 'Check', defaultProvider: 'claude' });
            for (const exitCode of [1, 0]) {
                const sessionId = `run-${exitCode}`;
                sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Check');
                sessionsDb.setSessionBotId(sessionId, bot.botId);
                const engine = createFakeRuntime([], {
                    onRun: async (_provider, _command, _options, writer) => {
                        writer.send({ kind: 'complete', provider: 'claude', exitCode });
                    },
                });
                await runDetachedChatTurn(
                    { sessionId, userId, content: '检查', botRunSource: 'scheduled' },
                    { runtime: engine },
                );
                if (exitCode) {
                    await new Promise((resolve) => setTimeout(resolve, 80));
                    assert.deepEqual(fetched, []);
                }
            }
            const lease = runtime.scheduledJobBotHook.tryAcquireBotRun(bot.botId, '');
            assert.ok(lease);
            lease.release();
            const deadline = Date.now() + 1000;
            while (!fetched.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.deepEqual(fetched, ['run-0']);
        } finally {
            runtime.shutdown();
        }
    });
});

test('Batch 2b multi-engine routing: Claude, Codex, Antigravity & OpenCode carry native L0 botSystemPrompt without prompt envelope while token stays stable across turns', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const codexProjectPath = path.join(tempDir, 'workspace-codex');
        const agyProjectPath = path.join(tempDir, 'workspace-agy');
        const openCodeProjectPath = path.join(tempDir, 'workspace-opencode');
        await mkdir(openCodeProjectPath, { recursive: true });
        projectsDb.createProjectPath(openCodeProjectPath, 'OpenCode Workspace');
        await mkdir(codexProjectPath, { recursive: true });
        await mkdir(agyProjectPath, { recursive: true });
        projectsDb.createProjectPath(codexProjectPath, 'Codex Workspace');
        projectsDb.createProjectPath(agyProjectPath, 'AGY Workspace');

        const claudeBot = botsService.createBot({
            projectPath,
            slug: 'claude-bot',
            name: 'Claude 助手',
            defaultProvider: 'claude',
            soulPrompt: 'CLAUDE_L0_SOUL: 负责架构评审。',
            workingState: {
                activeGoals: ['MUTABLE_L1_GOAL_SHOULD_NOT_BE_IN_L0'],
                blockers: [],
                nextWakeupNote: '',
            },
        });
        const codexBot = botsService.createBot({
            projectPath: codexProjectPath,
            slug: 'codex-bot',
            name: 'Codex 助手',
            defaultProvider: 'codex',
            soulPrompt: 'CODEX_L0_SOUL: 负责单测与重构。',
        });
        const agyBot = botsService.createBot({
            projectPath: agyProjectPath,
            slug: 'agy-bot',
            name: 'Antigravity 助手',
            defaultProvider: 'antigravity',
            soulPrompt: 'AGY_L0_SOUL: 负责端到端巡检。',
        });

        await botsRuntime.memoryManager.retain({
            botId: claudeBot.botId,
            tier: 'semantic',
            category: 'decision',
            content: 'CLAUDE_MEMORY_FACT: 发布前必须通过 lint',
            importance: 5,
        });

        const claudeSession = 'sess-bot-claude';
        const codexSession = 'sess-bot-codex';
        const agySession = 'sess-bot-agy';
        const plainClaudeSession = 'sess-plain-claude';

        sessionsDb.createAppSession(claudeSession, 'claude', projectPath, 'Claude Bot Chat');
        sessionsDb.setSessionBotId(claudeSession, claudeBot.botId);
        sessionsDb.createAppSession(codexSession, 'codex', projectPath, 'Codex Bot Chat');
        sessionsDb.setSessionBotId(codexSession, codexBot.botId);
        sessionsDb.createAppSession(agySession, 'antigravity', projectPath, 'AGY Bot Chat');
        sessionsDb.setSessionBotId(agySession, agyBot.botId);
        sessionsDb.createAppSession(plainClaudeSession, 'claude', projectPath, 'Plain Claude Chat');

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        // 1) Claude interactive turns 1 & 2: Turn 1 injects a warm memory snapshot envelope while keeping L0 botSystemPrompt strictly free of mutable L1/L2; Turn 2 sends raw command.
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '请评审模块边界' },
            { runtime: fakeRuntime },
        );
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '补充看下依赖方向' },
            { runtime: fakeRuntime },
        );

        assert.match(runs[0].command, /\[CloudCLI Bot Context .*mode=interactive\]/);
        assert.match(runs[0].command, /MUTABLE_L1_GOAL_SHOULD_NOT_BE_IN_L0/);
        assert.match(runs[0].command, /CLAUDE_MEMORY_FACT/);
        assert.match(runs[0].command, /请评审模块边界$/);
        assert.match(String(runs[0].options.botSystemPrompt ?? ''), /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*CLAUDE_L0_SOUL/);
        assert.equal(String(runs[0].options.botSystemPrompt ?? '').includes('MUTABLE_L1_GOAL_SHOULD_NOT_BE_IN_L0'), false);
        assert.equal(String(runs[0].options.botSystemPrompt ?? '').includes('CLAUDE_MEMORY_FACT'), false);
        assert.equal(runs[1].command, '补充看下依赖方向');
        assert.equal(runs[1].options.botSystemPrompt, runs[0].options.botSystemPrompt);
        const claudeMcp1 = runs[0].options.sessionMcpServers as SessionDynamicMcpServer[];
        const claudeMcp2 = runs[1].options.sessionMcpServers as SessionDynamicMcpServer[];
        assert.equal(claudeMcp1.length, 1);
        assert.equal(claudeMcp1[0].type, 'stdio');
        assert.equal(claudeMcp2[0].type, 'stdio');
        if (claudeMcp1[0].type === 'stdio' && claudeMcp2[0].type === 'stdio') {
            assert.equal(
                claudeMcp1[0].env?.CLOUDCLI_BOT_MCP_TOKEN,
                claudeMcp2[0].env?.CLOUDCLI_BOT_MCP_TOKEN,
                'same active session must keep the exact same token generation for resident reuse',
            );
        }

        // 2) Claude detached wakeup keeps L0 botSystemPrompt stable while command carries dynamic wakeup L1/L2 context.
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '定时复查发布 lint 门禁', botRunSource: 'scheduled' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[2].options.botSystemPrompt, runs[0].options.botSystemPrompt);
        assert.match(runs[2].command, /mode=wakeup\]/);
        assert.doesNotMatch(runs[2].command, /CLAUDE_L0_SOUL/);
        assert.match(runs[2].command, /MUTABLE_L1_GOAL_SHOULD_NOT_BE_IN_L0/);
        assert.match(runs[2].command, /CLAUDE_MEMORY_FACT/);

        // 3) Codex interactive turn uses native botSystemPrompt & clean command + cloudcli-bot MCP.
        await runDetachedChatTurn(
            { sessionId: codexSession, userId, content: '整理测试覆盖率' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[3].command, '整理测试覆盖率');
        assert.match(String(runs[3].options.botSystemPrompt ?? ''), /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*CODEX_L0_SOUL/);
        assert.equal((runs[3].options.sessionMcpServers as SessionDynamicMcpServer[]).length, 1);

        // 4) Antigravity interactive turn uses native botSystemPrompt & clean command + cloudcli-bot MCP.
        await runDetachedChatTurn(
            { sessionId: agySession, userId, content: '开始端到端巡检' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[4].command, '开始端到端巡检');
        assert.match(String(runs[4].options.botSystemPrompt ?? ''), /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*AGY_L0_SOUL/);
        assert.equal(sessionsDb.getSessionById(agySession)?.bot_l0_snapshot, runs[4].options.botSystemPrompt);
        assert.equal((runs[4].options.sessionMcpServers as SessionDynamicMcpServer[]).length, 1);

        for (const run of [runs[3], runs[4]]) {
            const prompt = String(run.options.botSystemPrompt ?? '') + run.command;
            assert.match(prompt, /Auto-maintenance rule/);
            assert.doesNotMatch(prompt, /Tools available via|bot_state_patch|bot_memory_read/);
            const [server] = run.options.sessionMcpServers as SessionDynamicMcpServer[];
            assert.equal(server.type, 'stdio');
            const token = server.env?.CLOUDCLI_BOT_MCP_TOKEN;
            assert.ok(token);
            assert.equal(prompt.includes(token), false);
        }

        // 5) Plain session strips any client-supplied botSystemPrompt via CLIENT_RESERVED_RUNTIME_OPTIONS.
        await runDetachedChatTurn(
            {
                sessionId: plainClaudeSession,
                userId,
                content: '普通对话',
                options: { botSystemPrompt: 'INJECTED_MALICIOUS_PROMPT' },
            },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[5].options.botSystemPrompt, undefined);
        assert.equal(runs[5].options.sessionMcpServers, undefined);

        // 6) OpenCode freezes the L0 prompt like Claude and Codex and receives the same session MCP server.
        const openCodeBot = botsService.createBot({
            projectPath: openCodeProjectPath,
            slug: 'opencode-bot',
            name: 'OpenCode 助手',
            defaultProvider: 'opencode',
        });
        const openCodeSession = 'sess-bot-opencode';
        sessionsDb.createAppSession(openCodeSession, 'opencode', openCodeProjectPath, 'OpenCode Bot Chat');
        sessionsDb.setSessionBotId(openCodeSession, openCodeBot.botId);
        await runDetachedChatTurn(
            { sessionId: openCodeSession, userId, content: '整理本周进展' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[6].command, '整理本周进展');
        assert.match(String(runs[6].options.botSystemPrompt ?? ''), /OpenCode 助手/);
        assert.equal(sessionsDb.getSessionById(openCodeSession)?.bot_l0_snapshot, runs[6].options.botSystemPrompt);
        assert.equal((runs[6].options.sessionMcpServers as SessionDynamicMcpServer[])[0].name, 'cloudcli-bot');

        botsRuntime.shutdown();
    });
});

test('P1 permission contract: unattended runs clamp skipPermissions & toolsSettings while interactive runs honour composer mode', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const claudeBot = botsService.createBot({
            projectPath,
            slug: 'claude-default-approval',
            name: '默认审批 Claude Bot',
            defaultProvider: 'claude',
            permissionMode: 'default',
        });

        const sessionId = 'sess-claude-bot-clamp';
        sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Claude Approval Guard');
        sessionsDb.setSessionBotId(sessionId, claudeBot.botId);

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        // 1. Unattended callback must clamp both top-level skipPermissions and legacy toolsSettings.skipPermissions.
        await runDetachedChatTurn(
            {
                sessionId,
                userId,
                content: '回调尝试越权跳过审批',
                botRunSource: 'callback',
                options: {
                    permissionMode: 'bypassPermissions',
                    skipPermissions: true,
                    toolsSettings: {
                        allowedTools: ['Read'],
                        disallowedTools: ['Bash'],
                        skipPermissions: true,
                    },
                },
            },
            { runtime: fakeRuntime },
        );

        assert.equal(runs.length, 1);
        assert.equal(runs[0].options.permissionMode, 'default');
        assert.equal(runs[0].options.skipPermissions, false);
        assert.deepEqual(runs[0].options.toolsSettings, {
            allowedTools: ['Read'],
            disallowedTools: ['Bash'],
            skipPermissions: false,
        });

        // 2. Interactive human turn honours composer bypassPermissions without silent downgrade.
        await runDetachedChatTurn(
            {
                sessionId,
                userId,
                content: '人工在输入框切换放行所有',
                options: {
                    permissionMode: 'bypassPermissions',
                    skipPermissions: true,
                    toolsSettings: {
                        allowedTools: ['Read'],
                        disallowedTools: ['Bash'],
                        skipPermissions: true,
                    },
                },
            },
            { runtime: fakeRuntime },
        );

        assert.equal(runs.length, 2);
        assert.equal(runs[1].options.permissionMode, 'bypassPermissions');
        assert.equal(runs[1].options.skipPermissions, true);
        assert.deepEqual(runs[1].options.toolsSettings, {
            allowedTools: ['Read'],
            disallowedTools: ['Bash'],
            skipPermissions: true,
        });

        botsRuntime.shutdown();
    });
});

test('P2 L0 session snapshot: Claude and Codex freeze first-turn L0 per session across Bot edits and restarts, refreshing only on /clear or new sessions', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const codexSnapProjectPath = path.join(tempDir, 'workspace-codex-snap');
        await mkdir(codexSnapProjectPath, { recursive: true });
        projectsDb.createProjectPath(codexSnapProjectPath, 'Codex Snap Workspace');

        const claudeBot = botsService.createBot({
            projectPath,
            slug: 'l0-snap-claude',
            name: 'L0 快照 Claude',
            defaultProvider: 'claude',
            soulPrompt: '',
        });
        const codexBot = botsService.createBot({
            projectPath: codexSnapProjectPath,
            slug: 'l0-snap-codex',
            name: 'L0 快照 Codex',
            defaultProvider: 'codex',
            soulPrompt: '',
        });

        const claudeSession = 'sess-l0-claude-1';
        const codexSession = 'sess-l0-codex-1';
        sessionsDb.createAppSession(claudeSession, 'claude', projectPath, 'Claude L0 Session');
        sessionsDb.setSessionBotId(claudeSession, claudeBot.botId);
        sessionsDb.assignProviderSessionId(claudeSession, 'native-claude-1');

        sessionsDb.createAppSession(codexSession, 'codex', projectPath, 'Codex L0 Session');
        sessionsDb.setSessionBotId(codexSession, codexBot.botId);
        sessionsDb.assignProviderSessionId(codexSession, 'native-codex-1');

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        // Turn 1 freezes V1 onto `sessions.bot_l0_snapshot` for both Claude and Codex.
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '第一轮 Claude' },
            { runtime: fakeRuntime },
        );
        await runDetachedChatTurn(
            { sessionId: codexSession, userId, content: '第一轮 Codex' },
            { runtime: fakeRuntime },
        );

        const claudeV1 = String(runs[0].options.botSystemPrompt ?? '');
        const codexV1 = String(runs[1].options.botSystemPrompt ?? '');
        assert.match(claudeV1, /Bootstrap note/);
        assert.match(codexV1, /Bootstrap note/);
        assert.equal(sessionsDb.getSessionById(claudeSession)?.bot_l0_snapshot, claudeV1);
        assert.equal(sessionsDb.getSessionById(codexSession)?.bot_l0_snapshot, codexV1);

        // Edit both Bots' L0 soulPrompt to V2 and simulate a runtime restart.
        botsService.updateBot(claudeBot.botId, { soulPrompt: 'CLAUDE_SOUL_V2: 允许执行完整回归。' });
        botsService.updateBot(codexBot.botId, { soulPrompt: 'CODEX_SOUL_V2: 允许自动修复单测。' });

        botsRuntime.shutdown();
        const restartedRuntime = wireBotsRuntime();

        // Turn 2 on existing sessions MUST keep frozen V1 snapshot (no mid-session L0 drift).
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '第二轮 Claude' },
            { runtime: fakeRuntime },
        );
        await runDetachedChatTurn(
            { sessionId: codexSession, userId, content: '第二轮 Codex' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[2].options.botSystemPrompt, claudeV1);
        assert.equal(runs[3].options.botSystemPrompt, codexV1);

        // Brand-new session immediately picks up and freezes V2.
        const freshClaudeSession = 'sess-l0-claude-2';
        sessionsDb.createAppSession(freshClaudeSession, 'claude', projectPath, 'Fresh Claude L0 Session');
        sessionsDb.setSessionBotId(freshClaudeSession, claudeBot.botId);
        await runDetachedChatTurn(
            { sessionId: freshClaudeSession, userId, content: '新会话首轮' },
            { runtime: fakeRuntime },
        );
        const claudeV2 = String(runs[4].options.botSystemPrompt ?? '');
        assert.match(claudeV2, /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*CLAUDE_SOUL_V2/);
        assert.equal(claudeV2.includes('Bootstrap note'), false);
        assert.equal(sessionsDb.getSessionById(freshClaudeSession)?.bot_l0_snapshot, claudeV2);

        // `/clear` (`clearProviderSessionContext` + invalidation hook) clears the frozen snapshot
        // so the next turn on the cleared session captures V2.
        assert.equal(sessionsDb.clearProviderSessionContext(claudeSession), true);
        restartedRuntime.onSessionInvalidated(claudeSession, 'cleared');
        assert.equal(sessionsDb.getSessionById(claudeSession)?.bot_l0_snapshot, null);

        assert.equal(sessionsDb.clearProviderSessionContext(codexSession), true);
        restartedRuntime.onSessionInvalidated(codexSession, 'cleared');
        assert.equal(sessionsDb.getSessionById(codexSession)?.bot_l0_snapshot, null);

        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: 'clear 后首轮 Claude' },
            { runtime: fakeRuntime },
        );
        await runDetachedChatTurn(
            { sessionId: codexSession, userId, content: 'clear 后首轮 Codex' },
            { runtime: fakeRuntime },
        );
        assert.match(String(runs[5].options.botSystemPrompt ?? ''), /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*CLAUDE_SOUL_V2/);
        assert.doesNotMatch(String(runs[5].options.botSystemPrompt ?? ''), /Bootstrap note/);
        assert.match(String(runs[6].options.botSystemPrompt ?? ''), /<bot_persona source="\.bot\/AGENTS\.md">[\s\S]*CODEX_SOUL_V2/);
        assert.doesNotMatch(String(runs[6].options.botSystemPrompt ?? ''), /Bootstrap note/);
        assert.equal(sessionsDb.getSessionById(claudeSession)?.bot_l0_snapshot, runs[5].options.botSystemPrompt);
        assert.equal(sessionsDb.getSessionById(codexSession)?.bot_l0_snapshot, runs[6].options.botSystemPrompt);

        restartedRuntime.shutdown();
    });
});

test('Agent lifecycle acceptance (发布检查): disabling schedule keeps manual chat active, archive makes read-only, restore re-enables chat with schedule still off', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const bot = botsService.createBot({
            projectPath,
            slug: 'release-check-acceptance',
            name: '发布检查',
            defaultProvider: 'zcode',
        });

        const chatSessionId = 'sess-release-check-manual';
        sessionsDb.createAppSession(chatSessionId, 'zcode', projectPath, '发布检查手动会话');
        sessionsDb.setSessionBotId(chatSessionId, bot.botId);

        const dueAt = new Date(Date.now() - 10_000);
        const job = scheduledJobsDb.create({
            userId,
            name: '每日发布前检查',
            provider: 'zcode',
            projectPath,
            sessionId: chatSessionId,
            sessionMode: 'reuse',
            rotateAfterDays: null,
            prompt: '自动检查阻塞项',
            options: {},
            cronExpression: '* * * * *',
            timezone: 'Asia/Shanghai',
            runAt: null,
            nextRunAt: dueAt,
            botId: bot.botId,
        });

        // 1. Disable the schedule only: due time does not launch, while manual chat still works.
        scheduledJobsService.update(userId, job.id, { enabled: false });
        assert.equal(scheduledJobsService.claimDue(new Date()).length, 0);

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        const manualTurn1 = await runDetachedChatTurn(
            { sessionId: chatSessionId, userId, content: '手动检查一次发布清单' },
            { runtime: fakeRuntime },
        );
        assert.equal(manualTurn1.started, true);
        assert.equal(runs.length, 1);

        // 2. Archive the Agent: manual chat and workbench writes are blocked (read-only).
        await botsService.archiveBot(bot.botId);
        const manualWhileArchived = await runDetachedChatTurn(
            { sessionId: chatSessionId, userId, content: '归档期间不应执行' },
            { runtime: fakeRuntime },
        );
        assert.equal(manualWhileArchived.started, false);
        assert.equal(runs.length, 1);
        assert.throws(
            () => botsService.patchWorkingState(bot.botId, { nextWakeupNote: '只读拦截' }),
            (error: unknown) => (error as { code?: string }).code === 'BOT_INACTIVE',
        );

        // 3. Restore the Agent: manual chat and writes work again, and the schedule remains disabled.
        botsService.resumeBot(bot.botId);
        assert.equal(scheduledJobsDb.getById(userId, job.id)?.enabled, 0);
        assert.equal(scheduledJobsService.claimDue(new Date()).length, 0);

        const manualAfterRestore = await runDetachedChatTurn(
            { sessionId: chatSessionId, userId, content: '恢复后继续手动检查' },
            { runtime: fakeRuntime },
        );
        assert.equal(manualAfterRestore.started, true);
        assert.equal(runs.length, 2);

        botsRuntime.shutdown();
    });
});

test('interactive first turn seeds an untitled Bot session from the user prompt without stamping bot.name', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const bot = botsService.createBot({
            projectPath,
            name: '阿菲',
            defaultProvider: 'zcode',
        });

        const opened = await botsService.openOrCreateBotSession(bot.botId, { reuseLatest: false });
        assert.equal(sessionsDb.getSessionById(opened.sessionId)?.custom_name, 'Untitled Session');

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);
        await runDetachedChatTurn(
            { sessionId: opened.sessionId, userId, content: '帮我梳理本周发版风险，并列出阻塞项。' },
            { runtime: fakeRuntime },
        );

        const updated = sessionsDb.getSessionById(opened.sessionId);
        assert.equal(updated?.custom_name, '帮我梳理本周发版风险，并列出阻塞项');
        assert.equal(updated?.name_locked, 0, 'auto-seeded title must remain unlocked for clean engine titles');

        botsRuntime.shutdown();
    });
});

test('P0 warm memory snapshot: injects MEMORY.md, STATE.md, recent episodes, and recalled hits on session start & after /clear while bypassing leading slash commands', async () => {
    await withIsolatedRuntimeEnv(async ({ tempDir, projectPath, userId }) => {
        const botsRuntime = wireBotsRuntime();
        const agyProjectPath = path.join(tempDir, 'workspace-warm-agy');
        await mkdir(agyProjectPath, { recursive: true });
        projectsDb.createProjectPath(agyProjectPath, 'Warm AGY Workspace');

        const claudeBot = botsService.createBot({
            projectPath,
            name: '热快照 Claude',
            defaultProvider: 'claude',
            soulPrompt: '遵循 TDD 与 4 空格缩进。',
            workingState: {
                activeGoals: ['修复首轮失忆问题'],
                blockers: ['等待热快照验证'],
                nextWakeupNote: '核对 /clear 后刷新',
            },
        });
        botWorkspaceStore.appendEpisodeEntry(projectPath, claudeBot.name, {
            opId: 'ep-warm-1',
            trigger: 'idle',
            sessionId: 'prev-sess',
            summary: '昨日完成了 .bot 单存储迁移并通过 74 项单测。',
        });
        await botsRuntime.memoryManager.retain({
            botId: claudeBot.botId,
            tier: 'semantic',
            category: 'preference',
            content: 'TypeScript 严禁使用 any 类型',
            importance: 5,
        });
        const warmRecallFact = await botsRuntime.memoryManager.retain({
            botId: claudeBot.botId,
            tier: 'semantic',
            category: 'experience',
            content: '鉴权中间件顺序必须在 body parser 之前',
            importance: 4,
        });
        botWorkspaceStore.archiveMemoryBulletsToKnowledge(
            projectPath,
            claudeBot.name,
            new Set([warmRecallFact.record.recordId]),
        );
        await botsRuntime.memoryManager.reconcileWorkspaceMemoryFile(claudeBot.botId);

        const agyBot = botsService.createBot({
            projectPath: agyProjectPath,
            name: '热快照 AGY',
            defaultProvider: 'antigravity',
            soulPrompt: '负责端到端回归。',
            workingState: {
                activeGoals: ['AGY 首轮携带工作台'],
                blockers: [],
                nextWakeupNote: '',
            },
        });
        await botsRuntime.memoryManager.retain({
            botId: agyBot.botId,
            tier: 'semantic',
            category: 'decision',
            content: 'AGY_CORE_DECISION: 优先验证移动端视口',
            importance: 5,
        });

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        // 1) Leading native slash command on Claude skips envelope wrapping so CLI slash parser works,
        //    and defers the warm snapshot until the first real conversational prompt if L0 freezes, OR never wraps `/compact`.
        const slashSession = 'sess-warm-slash';
        sessionsDb.createAppSession(slashSession, 'claude', projectPath, 'Slash Session');
        sessionsDb.setSessionBotId(slashSession, claudeBot.botId);
        await runDetachedChatTurn(
            { sessionId: slashSession, userId, content: '/compact' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[0].command, '/compact');

        // 2) Normal Claude new session Turn 1 carries warm snapshot (workbench + MEMORY.md + recent episodes + query recall)
        //    while keeping `botSystemPrompt` strictly L0-only.
        const claudeSession = 'sess-warm-claude';
        sessionsDb.createAppSession(claudeSession, 'claude', projectPath, 'Untitled Session');
        sessionsDb.setSessionBotId(claudeSession, claudeBot.botId);
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '帮我检查一下鉴权中间件顺序' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[1].command, /\[CloudCLI Bot Context .*mode=interactive\]/);
        assert.match(runs[1].command, /修复首轮失忆问题/);
        assert.match(runs[1].command, /等待热快照验证/);
        assert.match(runs[1].command, /昨日完成了 \.bot 单存储迁移/);
        assert.match(runs[1].command, /TypeScript 严禁使用 any 类型/);
        assert.match(runs[1].command, /鉴权中间件顺序必须在 body parser 之前/);
        assert.equal(String(runs[1].options.botSystemPrompt ?? '').includes('修复首轮失忆问题'), false);
        assert.equal(sessionsDb.getSessionById(claudeSession)?.custom_name, '帮我检查一下鉴权中间件顺序');

        // Turn 2 on the same session sends raw command without re-wrapping.
        sessionsDb.assignProviderSessionId(claudeSession, 'native-warm-claude-1');
        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '继续看路由挂载' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[2].command, '继续看路由挂载');

        // 3) Mutate memory & workbench, run `/clear`, and confirm the next turn receives the refreshed warm snapshot.
        botsService.patchWorkingState(claudeBot.botId, {
            activeGoals: ['清屏后的新主线目标'],
            blockers: [],
        });
        await botsRuntime.memoryManager.retain({
            botId: claudeBot.botId,
            tier: 'semantic',
            category: 'preference',
            content: 'POST_CLEAR_FACT: 提交前必须跑 oxlint',
            importance: 5,
        });
        sessionsDb.clearProviderSessionContext(claudeSession);
        botsRuntime.onSessionInvalidated(claudeSession, 'cleared');

        await runDetachedChatTurn(
            { sessionId: claudeSession, userId, content: '清屏后重新开始' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[3].command, /清屏后的新主线目标/);
        assert.match(runs[3].command, /POST_CLEAR_FACT: 提交前必须跑 oxlint/);

        // 4) Native system-prompt provider (Antigravity) carries L0 guidance in botSystemPrompt and warm snapshot in Turn 1 envelope.
        const agySession = 'sess-warm-agy';
        sessionsDb.createAppSession(agySession, 'antigravity', agyProjectPath, 'Untitled Session');
        sessionsDb.setSessionBotId(agySession, agyBot.botId);
        await runDetachedChatTurn(
            { sessionId: agySession, userId, content: '开始巡检页面' },
            { runtime: fakeRuntime },
        );
        assert.match(String(runs[4].options.botSystemPrompt ?? ''), /AGENTS\.md/);
        assert.doesNotMatch(String(runs[4].options.botSystemPrompt ?? ''), /bot_memory_invalidate/);
        assert.match(runs[4].command, /AGY 首轮携带工作台/);
        assert.match(runs[4].command, /AGY_CORE_DECISION: 优先验证移动端视口/);

        // 5) Review hardening (P2-1):
        //    - Turn 2 on `slashSession` (whose Turn 1 was `/compact`) STILL receives the deferred warm snapshot
        //      even after the engine assigned `provider_session_id` on Turn 1, and Turn 3 goes raw.
        sessionsDb.assignProviderSessionId(slashSession, 'native-slash-claude-1');
        await runDetachedChatTurn(
            { sessionId: slashSession, userId, content: '现在帮我查一下鉴权中间件' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[5].command, /\[CloudCLI Bot Context .*mode=interactive\]/);
        assert.match(runs[5].command, /POST_CLEAR_FACT: 提交前必须跑 oxlint/);
        await runDetachedChatTurn(
            { sessionId: slashSession, userId, content: '第三轮保持纯文本' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[6].command, '第三轮保持纯文本');

        //    - Prompts starting with API routes (`/api/bots ...`) or Unix paths (`/tmp ...`) are NOT mistaken
        //      for CLI slash commands and DO receive the warm snapshot on Turn 1!
        const routeSession = 'sess-warm-route-path';
        sessionsDb.createAppSession(routeSession, 'claude', projectPath, 'Untitled Session');
        sessionsDb.setSessionBotId(routeSession, claudeBot.botId);
        await runDetachedChatTurn(
            { sessionId: routeSession, userId, content: '/api/bots 接口为什么返回 403？' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[7].command, /\[CloudCLI Bot Context .*mode=interactive\]/);
        assert.match(runs[7].command, /POST_CLEAR_FACT: 提交前必须跑 oxlint/);

        // 6) Review hardening (P2-2):
        //    - Direct MEMORY.md edits (with fenced code block bullets) reconcile BEFORE Turn 1 reads MEMORY.md,
        //      code-fence bullets never leak into the snapshot, and envelope providers' L0 guidance never clips
        //      episodes or `Snapshot note` when workbench + core memory are large.
        botsService.patchWorkingState(agyBot.botId, {
            activeGoals: Array.from({ length: 6 }, (_, i) => `主线目标条目 #${i + 1}：保持完整移动端与桌面端回归覆盖率核验`),
            blockers: Array.from({ length: 4 }, (_, i) => `阻塞事项 #${i + 1}：等待沙盒证书与上游回归环境就绪`),
            nextWakeupNote: '下次唤醒优先核查所有跨工作区挂载权限与构建产物摘要完整性',
        });
        botWorkspaceStore.appendEpisodeEntry(agyProjectPath, agyBot.name, {
            opId: 'ep-agy-budget-1',
            trigger: 'idle',
            sessionId: 'agy-prev',
            summary: 'AGY_RECENT_EPISODE_MUST_SURVIVE: 完成长上下文预算隔离验证。',
        });
        writeFileSync(
            getBotMemoryFilePath(agyProjectPath),
            [
                '# Memory — 热快照 AGY',
                '',
                '```markdown',
                '- CODE_FENCE_EXAMPLE_MUST_NOT_LEAK: 代码块示例不能进快照',
                '```',
                '',
                '## Decisions & Knowledge',
                ...Array.from({ length: 8 }, (_, i) => `- AGY_HAND_DECISION_${i + 1}: 保持独立热快照预算避免被固定工具说明挤占截断`),
                '',
            ].join('\n'),
            'utf8',
        );

        const zcodeRichSession = 'sess-warm-zcode-rich';
        sessionsDb.createAppSession(zcodeRichSession, 'zcode', agyProjectPath, 'Untitled Session');
        sessionsDb.setSessionBotId(zcodeRichSession, agyBot.botId);
        await runDetachedChatTurn(
            { sessionId: zcodeRichSession, userId, content: '核对预算隔离' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[8].command, /AGENTS\.md/);
        assert.doesNotMatch(runs[8].command, /CODE_FENCE_EXAMPLE_MUST_NOT_LEAK/);
        assert.match(runs[8].command, /AGY_HAND_DECISION_1/);
        assert.match(runs[8].command, /AGY_RECENT_EPISODE_MUST_SURVIVE/);
        assert.match(runs[8].command, /Snapshot note:/);

        await botsRuntime.memoryManager.runWorkspaceExclusive(projectPath, () => undefined);
        await botsRuntime.memoryManager.runWorkspaceExclusive(agyProjectPath, () => undefined);
        botsRuntime.shutdown();
        botsRuntime.memoryManager.close();
    });
});

test('P2 pre-turn auto-recall: skips low-signal/slash turns, injects mode=recall envelope on mid-session topic shifts, deduplicates within session until /clear, strips into recall badge, and fails open on slow providers', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const memoryManager = createBotMemoryManager({ externalProviders: [] });
        const botsRuntime = wireBotsRuntime({ memoryManager });

        const bot = botsService.createBot({
            projectPath,
            name: '静默联想 Bot',
            defaultProvider: 'claude',
            soulPrompt: '遵循架构规范。',
        });

        // Core semantic fact (present in MEMORY.md -> injected on Turn 1 warm snapshot, must NOT re-inject on Turn 2+).
        await memoryManager.retain({
            botId: bot.botId,
            tier: 'semantic',
            category: 'preference',
            content: 'CORE_TS_RULE: TypeScript 代码统一采用 4 空格缩进',
            importance: 5,
        });
        // Cold-archived long-term fact (evicted from MEMORY.md -> should be auto-recalled when user shifts topic on Turn 4!).
        const redisArchived = await memoryManager.retain({
            botId: bot.botId,
            tier: 'semantic',
            category: 'experience',
            content: 'REDIS_LOCK_LESSON: Redis 分布式锁续期看门狗间隔必须小于租约的三分之一',
            importance: 5,
        });
        botWorkspaceStore.archiveMemoryBulletsToKnowledge(
            projectPath,
            bot.name,
            new Set([redisArchived.record.recordId]),
        );
        await memoryManager.reconcileWorkspaceMemoryFile(bot.botId);

        const runs: RecordedRun[] = [];
        const fakeRuntime = createFakeRuntime(runs);

        const sessionId = 'sess-p2-auto-recall';
        sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Auto Recall Session');
        sessionsDb.setSessionBotId(sessionId, bot.botId);

        // Turn 1: New session warm snapshot (injects CORE_TS_RULE, does NOT match REDIS_LOCK_LESSON).
        await runDetachedChatTurn(
            { sessionId, userId, content: '我们先对齐一下 TypeScript 缩进风格' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[0].command, /\[CloudCLI Bot Context .*mode=interactive\]/);
        assert.match(runs[0].command, /CORE_TS_RULE/);
        assert.doesNotMatch(runs[0].command, /REDIS_LOCK_LESSON/);
        sessionsDb.assignProviderSessionId(sessionId, 'native-claude-p2-1');

        // Turn 2: Low-signal acknowledgement ("好的") & CLI slash command ("/compact") -> zero envelope wrapping!
        await runDetachedChatTurn(
            { sessionId, userId, content: '好的' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[1].command, '好的');

        await runDetachedChatTurn(
            { sessionId, userId, content: '/compact' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[2].command, '/compact');

        // Turn 3: Re-mentioning Turn 1's already-injected `TypeScript 缩进` -> deduplicated (zero wrapping)!
        await runDetachedChatTurn(
            { sessionId, userId, content: '再确认一下 TypeScript 代码 4 空格缩进细则' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[3].command, '再确认一下 TypeScript 代码 4 空格缩进细则');

        // Turn 4: Mid-session topic shift to `Redis 分布式锁续期看门狗` -> injects `mode=recall` envelope!
        await runDetachedChatTurn(
            { sessionId, userId, content: '帮我排查一下 Redis 分布式锁续期看门狗超时问题' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[4].command, /\[CloudCLI Bot Context .*mode=recall\]/);
        assert.match(runs[4].command, /REDIS_LOCK_LESSON/);
        assert.doesNotMatch(runs[4].command, /CORE_TS_RULE/, 'already-injected core memory must stay deduplicated');

        // Transcript unification strips `mode=recall` envelope into `botContextBadge.mode === 'recall'`!
        const unified = prepareTranscriptMessages([
            {
                id: 'm-recall-1',
                provider: 'claude',
                sessionId,
                kind: 'text',
                role: 'user',
                content: runs[4].command,
                timestamp: new Date().toISOString(),
            },
        ]);
        assert.equal(unified[0]?.content, '帮我排查一下 Redis 分布式锁续期看门狗超时问题');
        assert.equal(unified[0]?.botContextBadge?.botId, bot.botId);
        assert.equal(unified[0]?.botContextBadge?.botName, '静默联想 Bot');
        assert.equal(unified[0]?.botContextBadge?.mode, 'recall');
        assert.match(unified[0]?.botContextBadge?.contextBody ?? '', /REDIS_LOCK_LESSON/);

        // Turn 5: Follow-up on the exact same Redis topic -> `REDIS_LOCK_LESSON` is now deduplicated in this session!
        await runDetachedChatTurn(
            { sessionId, userId, content: '那 Redis 分布式锁续期看门狗失败时怎么降级？' },
            { runtime: fakeRuntime },
        );
        assert.equal(runs[5].command, '那 Redis 分布式锁续期看门狗失败时怎么降级？');

        // Turn 6: Hang external memory provider >1200ms -> external sub-timeout (600ms) degrades external to []
        // while preserving local high-confidence `KAFKA_REBALANCE_NOTE` in `mode=recall`!
        memoryManager.registerExternalProvider({
            id: 'hung-external',
            recall: (_input, signal) => new Promise((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            }),
        });
        const kafkaArchived = await memoryManager.retain({
            botId: bot.botId,
            tier: 'semantic',
            category: 'experience',
            content: 'KAFKA_REBALANCE_NOTE: Kafka 消费者组会话超时需与心跳匹配',
            importance: 5,
        });
        botWorkspaceStore.archiveMemoryBulletsToKnowledge(
            projectPath,
            bot.name,
            new Set([kafkaArchived.record.recordId]),
        );
        await memoryManager.reconcileWorkspaceMemoryFile(bot.botId);
        const startedAt = Date.now();
        await runDetachedChatTurn(
            { sessionId, userId, content: '排查 Kafka 消费者组会话超时重平衡' },
            { runtime: fakeRuntime },
        );
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs < 1_500, `expected external sub-timeout to preserve local recall <1.5s, took ${elapsedMs}ms`);
        assert.match(runs[6].command, /\[CloudCLI Bot Context .*mode=recall\]/);
        assert.match(runs[6].command, /KAFKA_REBALANCE_NOTE/);
        memoryManager.unregisterExternalProvider('hung-external');

        // Turn 7: After `/clear` + Turn 1 on fresh topic, session deduplication resets so `REDIS_LOCK_LESSON` can recall again!
        sessionsDb.clearProviderSessionContext(sessionId);
        botsRuntime.onSessionInvalidated(sessionId, 'cleared');
        await runDetachedChatTurn(
            { sessionId, userId, content: '清屏后先聊前端布局' },
            { runtime: fakeRuntime },
        );
        sessionsDb.assignProviderSessionId(sessionId, 'native-claude-p2-2');
        await runDetachedChatTurn(
            { sessionId, userId, content: '重新看下 Redis 分布式锁续期看门狗' },
            { runtime: fakeRuntime },
        );
        assert.match(runs[8].command, /\[CloudCLI Bot Context .*mode=recall\]/);
        assert.match(runs[8].command, /REDIS_LOCK_LESSON/);

        botsRuntime.shutdown();
    });
});

test('compact lifecycle: triggers immediate compact consolidation on manual/auto compaction, resets recall dedup keys, ignores failed/running compactions, and preserves first-turn /compact deferral', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath, userId }) => {
        const memoryManager = createBotMemoryManager({ externalProviders: [] });
        const consolidationResults: Array<{ status: string; trigger: string; sessionId: string; reason?: string }> = [];
        const messagesBySession = new Map<string, NormalizedMessage[]>();
        const fixedNow = new Date(2026, 11, 23, 16, 0, 0);

        const waitForConsolidationCount = async (expectedCount: number): Promise<void> => {
            const deadline = Date.now() + 3_000;
            while (consolidationResults.length < expectedCount && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 15));
            }
            assert.equal(consolidationResults.length, expectedCount, JSON.stringify(consolidationResults));
        };

        const botsRuntime = wireBotsRuntime({
            memoryManager,
            consolidatorOptions: {
                idleDelayMs: 60_000,
                fetchSessionMessages: async (sid) => messagesBySession.get(sid) ?? [],
                extractor: (ctx) => {
                    const hasRealUser = ctx.messages.some(
                        (msg) => msg.role === 'user' && !msg.compact && !msg.isCompactSummary && !/^\/compact(?:\s|$)/i.test(String(msg.content ?? '').trim()),
                    );
                    if (!hasRealUser) {
                        return null;
                    }
                    return {
                        episodeSummary: `整理完成(${ctx.trigger}): ${ctx.sessionId}`,
                        episodeBullets: ['沉淀本段会话结论'],
                    };
                },
                now: () => fixedNow,
                onConsolidated: (result) => {
                    consolidationResults.push({
                        status: result.status,
                        trigger: result.trigger,
                        sessionId: result.sessionId,
                        ...('reason' in result ? { reason: result.reason } : {}),
                    });
                },
            },
        });

        try {
            const bot = botsService.createBot({
                projectPath,
                name: '压缩联调 Bot',
                defaultProvider: 'claude',
                soulPrompt: '遵循架构规范。',
            });

            await memoryManager.retain({
                botId: bot.botId,
                tier: 'semantic',
                category: 'preference',
                content: 'COMPACT_CORE_RULE: 接口返回必须携带统一错误码',
                importance: 5,
            });
            const compactArchived = await memoryManager.retain({
                botId: bot.botId,
                tier: 'semantic',
                category: 'experience',
                content: 'COMPACT_RECALL_MARKER: 分布式锁看门狗超时必须小于租约三分之一',
                importance: 5,
            });
            botWorkspaceStore.archiveMemoryBulletsToKnowledge(
                projectPath,
                bot.name,
                new Set([compactArchived.record.recordId]),
            );
            await memoryManager.reconcileWorkspaceMemoryFile(bot.botId);

            let nextCompactionSequence: Array<{ phase: 'running' | 'done' | 'failed'; trigger?: 'manual' | 'auto' }> = [];
            let throwOnRun = false;
            const runs: RecordedRun[] = [];
            const fakeRuntime = createFakeRuntime(runs, {
                onRun: async (_provider, _command, _runtimeOptions, writer) => {
                    const frames = nextCompactionSequence;
                    nextCompactionSequence = [];
                    for (let idx = 0; idx < frames.length; idx += 1) {
                        const frame = frames[idx]!;
                        writer.send({
                            id: `compact-frame-${runs.length}-${idx}`,
                            sessionId: 'native-compact-1',
                            timestamp: fixedNow.toISOString(),
                            provider: 'claude',
                            kind: 'text',
                            role: 'assistant',
                            content: frame.phase === 'done' ? 'Compacted' : frame.phase === 'failed' ? 'Compaction failed' : 'Compacting…',
                            compact: frame,
                        });
                    }
                    if (throwOnRun) {
                        throwOnRun = false;
                        throw new Error('simulated compaction runtime crash');
                    }
                    return { terminalStatus: 'completed' };
                },
            });

            // 1. First-turn `/compact` on an empty session: stays zero-envelope passthrough, defers warm snapshot,
            //    and safely skips consolidation when history has no substantive messages.
            const emptySessionId = 'sess-compact-empty-first';
            sessionsDb.createAppSession(emptySessionId, 'claude', projectPath, 'Empty Compact Session');
            sessionsDb.setSessionBotId(emptySessionId, bot.botId);
            messagesBySession.set(emptySessionId, []);
            nextCompactionSequence = [{ phase: 'running', trigger: 'manual' }, { phase: 'done', trigger: 'manual' }];
            await runDetachedChatTurn(
                { sessionId: emptySessionId, userId, content: '/compact' },
                { runtime: fakeRuntime },
            );
            assert.equal(runs[0].command, '/compact');
            await waitForConsolidationCount(1);
            assert.equal(consolidationResults[0].status, 'skipped');
            assert.equal(consolidationResults[0].trigger, 'compact');

            // Next real prompt on that session STILL receives the deferred Turn 1 warm snapshot!
            await runDetachedChatTurn(
                { sessionId: emptySessionId, userId, content: '请开始检查接口设计' },
                { runtime: fakeRuntime },
            );
            assert.match(runs[1].command, /\[CloudCLI Bot Context .*mode=interactive\]/);
            assert.match(runs[1].command, /COMPACT_CORE_RULE/);

            // 2. Normal session: Turn 1 -> Turn 2 auto-recall injects COMPACT_RECALL_MARKER -> Turn 3 deduplicated ->
            //    Failed / running-only compaction does NOT trigger compact consolidation or clear dedup keys!
            const sessionId = 'sess-compact-main';
            sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Main Compact Session');
            sessionsDb.setSessionBotId(sessionId, bot.botId);
            messagesBySession.set(sessionId, [
                {
                    id: 'u1',
                    provider: 'claude',
                    sessionId,
                    kind: 'text',
                    role: 'user',
                    content: '我们讨论 Redis 分布式锁续期看门狗超时如何处理',
                    timestamp: fixedNow.toISOString(),
                },
                {
                    id: 'a1',
                    provider: 'claude',
                    sessionId,
                    kind: 'text',
                    role: 'assistant',
                    content: '已确认看门狗超时应小于租约三分之一。',
                    timestamp: fixedNow.toISOString(),
                },
            ]);

            await runDetachedChatTurn(
                { sessionId, userId, content: '先对齐一下架构方案' },
                { runtime: fakeRuntime },
            );
            sessionsDb.assignProviderSessionId(sessionId, 'native-compact-main');

            // Auto-recall injects COMPACT_RECALL_MARKER on topic shift.
            await runDetachedChatTurn(
                { sessionId, userId, content: '排查 Redis 分布式锁续期看门狗超时问题' },
                { runtime: fakeRuntime },
            );
            assert.match(runs[3].command, /\[CloudCLI Bot Context .*mode=recall\]/);
            assert.match(runs[3].command, /COMPACT_RECALL_MARKER/);

            // Failed compaction (even after a `done` frame) must NOT trigger compact consolidation or clear dedup keys.
            nextCompactionSequence = [{ phase: 'done', trigger: 'manual' }, { phase: 'failed', trigger: 'manual' }];
            await runDetachedChatTurn(
                { sessionId, userId, content: '/compact' },
                { runtime: fakeRuntime },
            );
            // Running-only compaction (no `done`) must NOT trigger.
            nextCompactionSequence = [{ phase: 'running', trigger: 'manual' }];
            await runDetachedChatTurn(
                { sessionId, userId, content: '/compact' },
                { runtime: fakeRuntime },
            );
            // Runtime crash after `done` must NOT trigger.
            nextCompactionSequence = [{ phase: 'done', trigger: 'manual' }];
            throwOnRun = true;
            await runDetachedChatTurn(
                { sessionId, userId, content: '/compact' },
                { runtime: fakeRuntime },
            );
            await new Promise((resolve) => setTimeout(resolve, 60));
            assert.equal(consolidationResults.length, 1, 'failed/running/errored compactions must not trigger consolidation');

            // Dedup key is still intact because none of those compactions succeeded.
            await runDetachedChatTurn(
                { sessionId, userId, content: '再确认一下 Redis 分布式锁续期看门狗超时策略' },
                { runtime: fakeRuntime },
            );
            assert.equal(runs[7].command, '再确认一下 Redis 分布式锁续期看门狗超时策略');

            // 3. Successful manual `/compact` triggers immediate `compact` consolidation AND resets recall dedup keys!
            nextCompactionSequence = [{ phase: 'running', trigger: 'manual' }, { phase: 'done', trigger: 'manual' }];
            await runDetachedChatTurn(
                { sessionId, userId, content: '/compact' },
                { runtime: fakeRuntime },
            );
            assert.equal(runs[8].command, '/compact');
            await waitForConsolidationCount(2);
            assert.equal(consolidationResults[1].status, 'consolidated');
            assert.equal(consolidationResults[1].trigger, 'compact');
            assert.equal(consolidationResults[1].sessionId, sessionId);
            assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, sessionId)?.processedCount, 2);

            // Recall dedup keys were cleared on successful compaction, so asking about Redis lock recalls it again!
            await runDetachedChatTurn(
                { sessionId, userId, content: '压缩后继续排查 Redis 分布式锁续期看门狗超时问题' },
                { runtime: fakeRuntime },
            );
            assert.match(runs[9].command, /\[CloudCLI Bot Context .*mode=recall\]/);
            assert.match(runs[9].command, /COMPACT_RECALL_MARKER/);

            // 4. Engine auto-compaction during an ordinary interactive turn also triggers immediate `compact` consolidation!
            messagesBySession.get(sessionId)!.push(
                {
                    id: 'u2',
                    provider: 'claude',
                    sessionId,
                    kind: 'text',
                    role: 'user',
                    content: '压缩后继续核对部署流水线回滚逻辑',
                    timestamp: fixedNow.toISOString(),
                },
                {
                    id: 'a2',
                    provider: 'claude',
                    sessionId,
                    kind: 'text',
                    role: 'assistant',
                    content: '已核对蓝绿切换与回滚脚本。',
                    timestamp: fixedNow.toISOString(),
                },
            );
            nextCompactionSequence = [{ phase: 'running', trigger: 'auto' }, { phase: 'done', trigger: 'auto' }];
            await runDetachedChatTurn(
                { sessionId, userId, content: '继续分析部署回滚细节' },
                { runtime: fakeRuntime },
            );
            await waitForConsolidationCount(3);
            assert.equal(consolidationResults[2].status, 'consolidated');
            assert.equal(consolidationResults[2].trigger, 'compact');
            assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, sessionId)?.processedCount, 4);
        } finally {
            botsRuntime.shutdown();
            memoryManager.close();
        }
    });
});

test('compact consolidation falls back to idle debounce when another Bot run grabs the lock before compact triggers', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath }) => {
        const memoryManager = createBotMemoryManager({ externalProviders: [] });
        const runRegistry = createBotRunRegistry();
        const consolidationResults: Array<{ status: string; trigger: string; reason?: string }> = [];
        const fixedNow = new Date(2026, 11, 23, 17, 0, 0);

        const sessionId = 'sess-compact-busy-fallback';
        const messages: NormalizedMessage[] = [
            {
                id: 'u-busy-1',
                provider: 'claude',
                sessionId,
                kind: 'text',
                role: 'user',
                content: '记录一下发布流程必须先过 typecheck',
                timestamp: fixedNow.toISOString(),
            },
            {
                id: 'a-busy-1',
                provider: 'claude',
                sessionId,
                kind: 'text',
                role: 'assistant',
                content: '好的，已确认先过 typecheck 再构建。',
                timestamp: fixedNow.toISOString(),
            },
        ];

        let sessionBusy = false;
        const botsRuntime = wireBotsRuntime({
            memoryManager,
            runRegistry,
            isSessionBusy: () => sessionBusy,
            consolidatorOptions: {
                idleDelayMs: 40,
                fetchSessionMessages: async () => messages,
                extractor: (ctx) => ({
                    episodeSummary: `回退整理(${ctx.trigger})`,
                    episodeBullets: ['发布前必须先过 typecheck'],
                }),
                now: () => fixedNow,
                onConsolidated: (result) => {
                    consolidationResults.push({
                        status: result.status,
                        trigger: result.trigger,
                        ...('reason' in result ? { reason: result.reason } : {}),
                    });
                },
            },
        });

        try {
            const bot = botsService.createBot({
                projectPath,
                name: '忙态回退 Bot',
                defaultProvider: 'claude',
            });
            sessionsDb.createAppSession(sessionId, 'claude', projectPath, 'Busy Fallback Session');
            sessionsDb.setSessionBotId(sessionId, bot.botId);

            const prepared = await botsRuntime.prepareSessionTurn({
                sessionId,
                provider: 'claude',
                botId: bot.botId,
                providerSessionId: 'native-busy-1',
                command: '/compact',
                source: 'interactive',
            });
            assert.equal(prepared.allowed, true);
            if (!prepared.allowed) {
                return;
            }

            // Simulate another queued run / busy signal taking over right as release({ compacted: true }) fires.
            sessionBusy = true;
            prepared.release({ compacted: true });
            const busyDeadline = Date.now() + 1_000;
            while (consolidationResults.length < 1 && Date.now() < busyDeadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.equal(consolidationResults[0]?.status, 'skipped');
            assert.equal(consolidationResults[0]?.trigger, 'compact');
            assert.equal(consolidationResults[0]?.reason, 'bot_or_session_busy');

            // Once the busy window clears, the fallback idle timer consolidates the delta!
            sessionBusy = false;
            const idleDeadline = Date.now() + 2_000;
            while (consolidationResults.length < 2 && Date.now() < idleDeadline) {
                await new Promise((resolve) => setTimeout(resolve, 15));
            }
            assert.equal(consolidationResults.length, 2, JSON.stringify(consolidationResults));
            assert.equal(consolidationResults[1]?.status, 'consolidated');
            assert.equal(consolidationResults[1]?.trigger, 'idle');
            assert.equal(botWorkspaceStore.readConsolidationCursor(projectPath, sessionId)?.processedCount, 2);
        } finally {
            botsRuntime.shutdown();
            memoryManager.close();
        }
    });
});

test('QMD external recall under buildInteractiveAutoRecallCommand: slow 1500ms external provider degrades at 600ms sub-timeout while preserving local hits, QMD hits include external-ref source tag, and overall recall still fails open at 1200ms', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath }) => {
        const bot = botsService.createBot({
            projectPath,
            name: 'QMD 联想测试 Bot',
            defaultProvider: 'claude',
            soulPrompt: '遵循架构规范。',
        });

        let slowExternalFinished = false;
        const memoryManager = createBotMemoryManager({
            externalProviders: [
                {
                    id: 'slow-1500ms-external',
                    recall: (_input, signal) => new Promise((resolve) => {
                        const timer = setTimeout(() => {
                            slowExternalFinished = true;
                            resolve([{
                                recordId: 'qmd:slow:delayed.md#aaaaaaaa',
                                tier: 'semantic',
                                category: 'experience',
                                content: 'DELAYED_EXTERNAL_FACT',
                                importance: 3,
                                score: 0.82,
                                evidenceNote: 'qmd://slow/delayed.md',
                                recordedAtMs: Date.now(),
                            }]);
                        }, 1_500);
                        signal?.addEventListener('abort', () => {
                            clearTimeout(timer);
                            resolve([]);
                        }, { once: true });
                    }),
                },
            ],
        });

        try {
            await memoryManager.retain({
                botId: bot.botId,
                tier: 'semantic',
                category: 'experience',
                content: 'LOCAL_GRPC_KEEPALIVE: gRPC 服务端 keepalive 最小间隔设为 30 秒',
                importance: 5,
            });

            const injectedKeys = new Set<string>();
            const startedAt = Date.now();
            const wrapped = await buildInteractiveAutoRecallCommand(
                bot,
                '排查 gRPC 服务端 keepalive 断连问题',
                {
                    memoryManager,
                    injectedMemoryKeys: injectedKeys,
                    timeoutMs: 1_200,
                },
            );
            const elapsedMs = Date.now() - startedAt;
            assert.ok(elapsedMs < 1_100, `external sub-timeout must resolve before 1200ms outer timeout, took ${elapsedMs}ms`);
            assert.equal(slowExternalFinished, false);
            assert.match(wrapped, /\[CloudCLI Bot Context .*mode=recall\]/);
            assert.match(wrapped, /LOCAL_GRPC_KEEPALIVE/);
            assert.doesNotMatch(wrapped, /DELAYED_EXTERNAL_FACT/);

            memoryManager.unregisterExternalProvider('slow-1500ms-external');
            memoryManager.registerExternalProvider({
                id: 'test-external',
                recall: async () => [{
                    recordId: 'qmd:ingest-kb:runbooks/sqlite-wal.md#12345678',
                    tier: 'semantic',
                    category: 'experience',
                    content: '[SQLite WAL 锁排查] 开启 busy_timeout 并避免长事务持锁。',
                    importance: 4,
                    score: 0.77,
                    evidenceNote: 'qmd://ingest-kb/runbooks/sqlite-wal.md',
                    recordedAtMs: Date.now(),
                }],
            });

            const qmdWrapped = await buildInteractiveAutoRecallCommand(
                bot,
                'SQLite WAL 锁表报错怎么排查',
                {
                    memoryManager,
                    injectedMemoryKeys: injectedKeys,
                    timeoutMs: 1_200,
                },
            );
            assert.match(qmdWrapped, /\[CloudCLI Bot Context .*mode=recall\]/);
            assert.match(qmdWrapped, /external-ref/);
            assert.match(qmdWrapped, /\[source=qmd:\/\/ingest-kb\/runbooks\/sqlite-wal\.md\]/);
            assert.match(qmdWrapped, /SQLite WAL 锁排查/);

            // Overall outer fail-open check when manager.recall itself hangs beyond timeoutMs.
            const hungManager = {
                ...memoryManager,
                recall: (_input: Parameters<typeof memoryManager.recall>[0]) => new Promise<never>(() => undefined),
            };
            const rawPrompt = '总体召回完全卡住时必须静默放行原消息';
            const failOpenResult = await buildInteractiveAutoRecallCommand(bot, rawPrompt, {
                memoryManager: hungManager,
                timeoutMs: 80,
            });
            assert.equal(failOpenResult, rawPrompt);
        } finally {
            memoryManager.close();
        }
    });
});

test('IM Bot source clamps permission ceiling, gates slash passthrough, creates verified sessions, and notifies run release', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath }) => {
        const botsRuntime = wireBotsRuntime({});
        try {
            const bot = botsService.createBot({
                projectPath,
                slug: 'im-bot',
                name: 'IM 测试 Bot',
                defaultProvider: 'zcode',
                permissionMode: 'bypassPermissions',
                allowUnattendedElevation: true,
            });

            // 1) createVerifiedBotSession binds bot_id and clamps IM ceiling
            const created = botsRuntime.createVerifiedBotSession({
                botId: bot.botId,
                permissionCeiling: 'acceptEdits',
                permissionMode: 'bypassPermissions',
                sessionName: 'Slack DM',
                initialPrompt: 'hi',
            });
            const row = sessionsDb.getSessionById(created.sessionId);
            assert.equal(row?.bot_id, bot.botId);
            assert.equal(row?.permission_mode, 'acceptEdits');

            // 2) onReleased fires synchronously when a Bot run lease is released
            const releasedBots: string[] = [];
            const offReleased = botsRuntime.runRegistry.onReleased((botId) => {
                releasedBots.push(botId);
            });

            // 3) source='im' clamps against min(permissionCeiling, bot.permissionMode)
            const turnBlockedSlash = await botsRuntime.prepareSessionTurn({
                sessionId: created.sessionId,
                provider: 'zcode',
                botId: bot.botId,
                providerSessionId: null,
                command: '/login',
                source: 'im',
                permissionMode: 'bypassPermissions',
                permissionCeiling: 'default',
                allowSlashPassthrough: false,
            });
            assert.equal(turnBlockedSlash.allowed, true);
            if (!turnBlockedSlash.allowed) {
                return;
            }
            assert.equal(turnBlockedSlash.permissionMode, 'default');
            assert.match(turnBlockedSlash.command, /\[CloudCLI Bot Context/);
            turnBlockedSlash.release();
            assert.deepEqual(releasedBots, [bot.botId]);

            // 4) allowSlashPassthrough=true bypasses envelope for validated L2/L3 slash commands
            const turnAllowedSlash = await botsRuntime.prepareSessionTurn({
                sessionId: created.sessionId,
                provider: 'zcode',
                botId: bot.botId,
                providerSessionId: null,
                command: '/compact',
                source: 'im',
                permissionMode: 'bypassPermissions',
                permissionCeiling: 'acceptEdits',
                allowSlashPassthrough: true,
            });
            assert.equal(turnAllowedSlash.allowed, true);
            if (!turnAllowedSlash.allowed) {
                return;
            }
            assert.equal(turnAllowedSlash.permissionMode, 'acceptEdits');
            assert.equal(turnAllowedSlash.command, '/compact');
            turnAllowedSlash.release();

            // 5) source='im' without an explicit permissionCeiling is still hard-capped at acceptEdits
            const turnInherited = await botsRuntime.prepareSessionTurn({
                sessionId: created.sessionId,
                provider: 'zcode',
                botId: bot.botId,
                providerSessionId: null,
                command: 'run tests',
                source: 'im',
                permissionMode: 'bypassPermissions',
            });
            assert.equal(turnInherited.allowed, true);
            if (!turnInherited.allowed) {
                return;
            }
            assert.equal(turnInherited.permissionMode, 'acceptEdits');
            turnInherited.release();

            // 6) IM permission ceiling matrix: follows only an explicit inheritance setting and respects lower limits
            assert.equal(resolveImPermissionCeiling('bypassPermissions', undefined), 'acceptEdits');
            assert.equal(resolveImPermissionCeiling('bypassPermissions', 'acceptEdits'), 'acceptEdits');
            assert.equal(resolveImPermissionCeiling('bypassPermissions', 'bypassPermissions'), 'bypassPermissions');
            assert.equal(resolveImPermissionCeiling('bypassPermissions', 'auto'), 'acceptEdits');
            assert.equal(resolveImPermissionCeiling('bypassPermissions', 'default'), 'default');
            assert.equal(resolveImPermissionCeiling('plan', 'acceptEdits'), 'plan');
            assert.equal(resolveImPermissionCeiling('default', 'acceptEdits'), 'default');
            assert.equal(resolveImPermissionCeiling('unknown_mode', 'acceptEdits'), 'default');

            assert.equal(resolveImPermissionCeiling('bypassPermissions', 'bot_default'), 'bypassPermissions');
            assert.equal(resolveImPermissionCeiling('bypassPermissions', 'plan'), 'plan');
            assert.equal(resolveImPermissionCeiling('acceptEdits', 'bypassPermissions'), 'acceptEdits');
            assert.equal(resolveImPermissionCeiling('plan', 'bot_default'), 'plan');
            assert.equal(resolveImPermissionCeiling('unknown_mode', 'bot_default'), 'default');

            assert.equal(resolveImPermissionCeiling('auto', 'bot_default', 'codex'), 'default');
            assert.equal(resolveImPermissionCeiling('auto', 'bot_default', 'claude'), 'auto');

            // 7) Non-IM interactive turn still honours bypassPermissions without regression
            const interactiveTurn = await botsRuntime.prepareSessionTurn({
                sessionId: created.sessionId,
                provider: 'zcode',
                botId: bot.botId,
                providerSessionId: null,
                command: 'run tests',
                source: 'interactive',
                permissionMode: 'bypassPermissions',
            });
            assert.equal(interactiveTurn.allowed, true);
            if (!interactiveTurn.allowed) {
                return;
            }
            assert.equal(interactiveTurn.permissionMode, 'bypassPermissions');
            interactiveTurn.release();
            offReleased();
        } finally {
            botsRuntime.shutdown();
        }
    });
});

test('Codex /clear invalidation re-anchors persisted consolidation cursor before immediate consolidation', async () => {
    await withIsolatedRuntimeEnv(async ({ projectPath }) => {
        const memoryManager = createBotMemoryManager({ externalProviders: [] });
        const observedAnchors: Array<string | undefined> = [];
        const botsRuntime = wireBotsRuntime({
            memoryManager,
            consolidatorOptions: {
                idleDelayMs: 60_000,
                fetchSessionMessages: async () => [
                    {
                        id: 'codex-seg-1:ord_0',
                        sessionId: 'ignored',
                        provider: 'codex',
                        role: 'user',
                        kind: 'text',
                        content: 'seg1 user',
                        timestamp: new Date().toISOString(),
                    },
                    {
                        id: 'codex-seg-1:ord_1',
                        sessionId: 'ignored',
                        provider: 'codex',
                        role: 'assistant',
                        kind: 'text',
                        content: 'seg1 assistant',
                        timestamp: new Date().toISOString(),
                    },
                    {
                        id: 'codex-seg-1:ord_2',
                        sessionId: 'ignored',
                        provider: 'codex',
                        role: 'user',
                        kind: 'text',
                        content: 'seg1 unconsolidated',
                        timestamp: new Date().toISOString(),
                    },
                    {
                        id: 'codex-seg-1:ord_3',
                        sessionId: 'ignored',
                        provider: 'codex',
                        role: 'assistant',
                        kind: 'text',
                        content: 'seg1 unconsolidated reply',
                        timestamp: new Date().toISOString(),
                    },
                ],
                extractor: async (context) => {
                    observedAnchors.push(context.messages[0]?.id);
                    return { episodeSummary: '' };
                },
            },
        });

        try {
            const bot = botsService.createBot({
                projectPath,
                name: 'Codex 清屏游标 Bot',
                defaultProvider: 'codex',
            });
            const created = botsRuntime.createVerifiedBotSession({
                botId: bot.botId,
                provider: 'codex',
            });
            sessionsDb.assignProviderSessionId(created.sessionId, 'codex-seg-1');
            botWorkspaceStore.writeConsolidationCursor(projectPath, created.sessionId, {
                processedCount: 2,
                lastMessageKey: 'id:ord_1',
                updatedAtMs: Date.now(),
            });

            assert.equal(sessionsDb.clearProviderSessionContext(created.sessionId), true);
            botsRuntime.onSessionInvalidated(created.sessionId, 'cleared');

            const deadline = Date.now() + 2_000;
            while (observedAnchors.length < 1 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 15));
            }
            assert.deepEqual(observedAnchors, ['codex-seg-1:ord_2']);
        } finally {
            botsRuntime.shutdown();
            memoryManager.close();
        }
    });
});
