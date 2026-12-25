import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import {
    appConfigDb,
    userDb,
    closeConnection,
    getConnection,
    initializeDatabase,
    projectsDb,
    sessionsDb,
} from '@/modules/database/index.js';
import { sessionsService, setSessionInvalidationHook } from '@/modules/providers/index.js';
import type { BotRecord } from '@/shared/types.js';

import { getBotAgendaBoard, updateBotAgendaSettings } from '../bot-agenda.service.js';
import { createBotAuthService } from '../bot-auth.service.js';
import type { BotAuthService } from '../bot-auth.service.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import type { BotMemoryManager } from '../bot-memory-manager.service.js';
import { botWorkspaceStore, getBotMemoryFilePath } from '../bot-workspace.store.js';
import {
    BOT_MCP_SERVER_NAME,
    buildBotSessionMcpServer,
    createBotMcpForward,
} from '../bots-mcp-forward.js';
import { createBotMcpRouter } from '../bots-mcp.routes.js';
import { createBotsRuntime } from '../bots-runtime.service.js';
import { botsService, setBotDeactivationHook } from '../bots.service.js';
import { createQmdExternalMemoryProvider } from '../qmd-external-memory.provider.js';

type McpTestContext = {
    url: URL;
    projectPath: string;
    projectId: string;
    botA: BotRecord;
    botB: BotRecord;
    sessionA: string;
    sessionB: string;
    plainSession: string;
    workerSession: string;
    authService: BotAuthService;
    memoryManager: BotMemoryManager;
    busySessions: Set<string>;
    workerSessions: Set<string>;
    connectClient(token: string): Promise<Client>;
};

function parseToolText(result: unknown): Record<string, unknown> {
    const content = typeof result === 'object' && result !== null && 'content' in result
        ? (result as { content?: unknown }).content
        : undefined;
    const entries = Array.isArray(content)
        ? (content as Array<{ type?: string; text?: string }>)
        : [];
    const textEntry = entries.find((item) => item.type === 'text' && typeof item.text === 'string');
    assert.ok(textEntry?.text, 'expected JSON text content in MCP tool result');
    return JSON.parse(textEntry.text) as Record<string, unknown>;
}

async function withBotMcpServer(
    runTest: (ctx: McpTestContext) => Promise<void>,
): Promise<void> {
    const previousDatabasePath = process.env.DATABASE_PATH;
    const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bots-mcp-'));
    const databasePath = path.join(tempDir, 'auth.db');
    const projectPath = path.join(tempDir, 'workspace');
    const projectPathB = path.join(tempDir, 'workspace-b');
    await mkdir(projectPath, { recursive: true });
    await mkdir(projectPathB, { recursive: true });

    closeConnection();
    process.env.DATABASE_PATH = databasePath;
    await initializeDatabase();

    const createdProject = projectsDb.createProjectPath(projectPath, 'Bot MCP Workspace');
    assert.ok(createdProject.project);
    const createdProjectB = projectsDb.createProjectPath(projectPathB, 'Bot B MCP Workspace');
    assert.ok(createdProjectB.project);

    const authService = createBotAuthService();
    const memoryManager = createBotMemoryManager({ externalProviders: [] });
    const busySessions = new Set<string>();
    const workerSessions = new Set<string>();

    const botA = botsService.createBot({
        projectPath: createdProject.project.project_path,
        slug: 'release-check',
        name: '发布检查',
        soulPrompt: '只负责发布前回归检查与阻塞记录。',
    });
    const botB = botsService.createBot({
        projectPath: createdProjectB.project.project_path,
        slug: 'test-patrol',
        name: '测试巡检',
        soulPrompt: '只负责自动化测试巡检。',
    });

    const sessionA = 'sess-bot-a';
    const sessionB = 'sess-bot-b';
    const plainSession = 'sess-plain';
    const workerSession = 'sess-worker';

    sessionsDb.createAppSession(sessionA, 'zcode', createdProject.project.project_path, 'Bot A chat');
    sessionsDb.setSessionBotId(sessionA, botA.botId);
    sessionsDb.createAppSession(sessionB, 'zcode', createdProjectB.project.project_path, 'Bot B chat');
    sessionsDb.setSessionBotId(sessionB, botB.botId);
    sessionsDb.createAppSession(plainSession, 'zcode', createdProject.project.project_path, 'Plain chat');
    sessionsDb.createAppSession(workerSession, 'zcode', createdProject.project.project_path, 'Worker chat');
    sessionsDb.setSessionBotId(workerSession, botA.botId);
    workerSessions.add(workerSession);

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/mcp/bots', createBotMcpRouter({
        isSessionBusy: (sessionId) => busySessions.has(sessionId),
        isWorkerSession: (sessionId) => workerSessions.has(sessionId),
        authService,
        memoryManager,
    }));

    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = new URL(`http://127.0.0.1:${address.port}/mcp/bots`);

    const openClients: Client[] = [];
    const connectClient = async (token: string): Promise<Client> => {
        const client = new Client({ name: 'bots-mcp-test', version: '1.0.0' });
        await client.connect(
            new StreamableHTTPClientTransport(url, {
                requestInit: {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                },
            }),
        );
        openClients.push(client);
        return client;
    };

    try {
        await runTest({
            url,
            projectPath: createdProject.project.project_path,
            projectId: createdProject.project.project_id,
            botA,
            botB,
            sessionA,
            sessionB,
            plainSession,
            workerSession,
            authService,
            memoryManager,
            busySessions,
            workerSessions,
            connectClient,
        });
    } finally {
        for (const client of openClients) {
            await client.close().catch(() => undefined);
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
        setBotDeactivationHook(null);
        setSessionInvalidationHook(null);
        memoryManager.close();
        authService.clearAll();
        closeConnection();
        if (previousDatabasePath === undefined) {
            delete process.env.DATABASE_PATH;
        } else {
            process.env.DATABASE_PATH = previousDatabasePath;
        }
        await rm(tempDir, { recursive: true, force: true });
    }
}

test('AC-1: /mcp/bots enforces localhost non-browser origin, opaque token binding, busy state, and session/bot lifecycle', async () => {
    await withBotMcpServer(async (ctx) => {
        const tokenA = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA);
        const tokenPlain = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.plainSession);
        const tokenWorker = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.workerSession);

        // Missing / malformed / unknown token -> 401
        assert.equal((await fetch(ctx.url, { method: 'POST' })).status, 401);
        assert.equal(
            (await fetch(ctx.url, {
                method: 'POST',
                headers: { authorization: 'Bearer forged-token' },
            })).status,
            401,
        );

        // Idle session (not busy) -> 401 BOT_SESSION_NOT_BUSY
        const idleRes = await fetch(ctx.url, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${tokenA.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        assert.equal(idleRes.status, 401);
        assert.equal(((await idleRes.json()) as { code?: string }).code, 'BOT_SESSION_NOT_BUSY');

        ctx.busySessions.add(ctx.sessionA);
        ctx.busySessions.add(ctx.plainSession);
        ctx.busySessions.add(ctx.workerSession);

        // Browser Origin and proxy headers -> 403
        assert.equal(
            (await fetch(ctx.url, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${tokenA.token}`,
                    origin: 'https://evil.example',
                },
            })).status,
            403,
        );
        assert.equal(
            (await fetch(ctx.url, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${tokenA.token}`,
                    'x-forwarded-for': '203.0.113.10',
                },
            })).status,
            403,
        );

        // Plain session (sessions.bot_id IS NULL) -> 403 BOT_IDENTITY_MISMATCH
        const plainRes = await fetch(ctx.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokenPlain.token}` },
        });
        assert.equal(plainRes.status, 403);
        assert.equal(((await plainRes.json()) as { code?: string }).code, 'BOT_IDENTITY_MISMATCH');

        // Worker session -> 403 BOT_WORKER_FORBIDDEN
        const workerRes = await fetch(ctx.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokenWorker.token}` },
        });
        assert.equal(workerRes.status, 403);
        assert.equal(((await workerRes.json()) as { code?: string }).code, 'BOT_WORKER_FORBIDDEN');

        // Archived Bot -> 403 BOT_INACTIVE (even before token revocation)
        await botsService.archiveBot(ctx.botA.botId);
        const archivedRes = await fetch(ctx.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokenA.token}` },
        });
        assert.equal(archivedRes.status, 403);
        assert.equal(((await archivedRes.json()) as { code?: string }).code, 'BOT_INACTIVE');

        // Resume Bot, then archive project -> 403 BOT_PROJECT_INACTIVE
        botsService.resumeBot(ctx.botA.botId);
        projectsDb.updateProjectIsArchivedById(ctx.projectId, true);
        const archivedProjectRes = await fetch(ctx.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokenA.token}` },
        });
        assert.equal(archivedProjectRes.status, 403);
        assert.equal(((await archivedProjectRes.json()) as { code?: string }).code, 'BOT_PROJECT_INACTIVE');

        // Restore project, then verify token revocation & generation bump on both `/clear` (claude) and session archive (zcode).
        projectsDb.updateProjectIsArchivedById(ctx.projectId, false);
        const runtime = createBotsRuntime({
            isSessionBusy: (sessionId) => ctx.busySessions.has(sessionId),
            abortSessionRun: async () => true,
            authService: ctx.authService,
            memoryManager: ctx.memoryManager,
        });
        setSessionInvalidationHook((sessionId, reason) => runtime.onSessionInvalidated(sessionId, reason));

        const claudeSession = 'sess-bot-a-claude';
        sessionsDb.createAppSession(claudeSession, 'claude', ctx.projectPath, 'Claude Bot A');
        sessionsDb.setSessionBotId(claudeSession, ctx.botA.botId);
        sessionsDb.assignProviderSessionId(claudeSession, 'claude-native-1');
        ctx.busySessions.add(claudeSession);
        const tokenClaude = ctx.authService.issueSessionToken(ctx.botA.botId, claudeSession);
        const genBeforeClear = ctx.authService.getSessionGeneration(claudeSession);
        await sessionsService.clearSessionContext(claudeSession);
        assert.ok(ctx.authService.getSessionGeneration(claudeSession) > genBeforeClear);

        const revokedAfterClear = await fetch(ctx.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokenClaude.token}` },
        });
        assert.equal(revokedAfterClear.status, 401);
        assert.equal(((await revokedAfterClear.json()) as { code?: string }).code, 'BOT_MCP_UNAUTHORIZED');

        const genBeforeArchive = ctx.authService.getSessionGeneration(ctx.sessionA);
        await sessionsService.deleteOrArchiveSessionById(ctx.sessionA);
        assert.ok(ctx.authService.getSessionGeneration(ctx.sessionA) > genBeforeArchive);

        const revokedRes = await fetch(ctx.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokenA.token}` },
        });
        assert.equal(revokedRes.status, 401);
        assert.equal(((await revokedRes.json()) as { code?: string }).code, 'BOT_MCP_UNAUTHORIZED');
    });
});

test('bot_agenda works across interactive, IM, and scheduled turns, forbids self-enabling, and writes durable decision memory on dropped items', async () => {
    await withBotMcpServer(async (ctx) => {
        const owner = Number(userDb.createUser('agenda-tester', 'unused').id);
        appConfigDb.set('scheduled_jobs_settings', JSON.stringify({ enabled: true, ownerUserId: owner }));
        const runtime = createBotsRuntime({
            titleGenerator: null,
            isSessionBusy: (id) => ctx.busySessions.has(id),
            abortSessionRun: async () => true,
            authService: ctx.authService,
            memoryManager: ctx.memoryManager,
        });

        for (const source of ['interactive', 'im', 'scheduled'] as const) {
            const turn = await runtime.prepareSessionTurn({
                sessionId: ctx.sessionA,
                provider: 'zcode',
                botId: ctx.botA.botId,
                providerSessionId: null,
                command: `测试 ${source} 回合议程更新`,
                source,
                ...(source === 'interactive' ? { userId: owner } : {}),
            });
            assert.ok(turn.allowed);
            ctx.busySessions.add(ctx.sessionA);
            const client = await ctx.connectClient(
                ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA).token,
            );
            try {
                // Master enable action is strictly absent from MCP schema.
                const forbiddenEnable = await client.callTool({
                    name: 'bot_agenda',
                    arguments: { action: 'enable' },
                });
                assert.equal(forbiddenEnable.isError, true);

                const upserted = await client.callTool({
                    name: 'bot_agenda',
                    arguments: {
                        action: 'upsert',
                        title: `确认设备归属 (${source})`,
                        status: 'waiting_user',
                        detail: '192.168.1.23 是否为自有设备？',
                    },
                });
                assert.equal(upserted.isError, undefined);
            } finally {
                ctx.busySessions.delete(ctx.sessionA);
                turn.release();
            }
        }

        updateBotAgendaSettings(ctx.botA.botId, owner, { enabled: true, timezone: 'Asia/Shanghai' });
        const beforeResolve = getBotAgendaBoard(ctx.botA.botId);
        assert.equal(beforeResolve.settings.enabled, true);
        assert.equal(beforeResolve.waitingItems.length, 3);

        // Resolving as dropped ("不再跟进") closes the agenda item AND persists a durable decision in MEMORY.md.
        ctx.busySessions.add(ctx.sessionA);
        const client = await ctx.connectClient(
            ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA).token,
        );
        try {
            const targetId = beforeResolve.waitingItems[0]!.id;
            const resolved = await client.callTool({
                name: 'bot_agenda',
                arguments: {
                    action: 'resolve',
                    id: targetId,
                    outcome: 'dropped',
                    resolutionNote: '用户确认是自己的手机，无需跟进',
                    decisionFact: '192.168.1.23 是用户自有手机，后续网络巡检不再告警或追问。',
                },
            });
            assert.equal(resolved.isError, undefined);
            const afterBoard = getBotAgendaBoard(ctx.botA.botId);
            assert.equal(afterBoard.waitingItems.length, 2);
            assert.equal(afterBoard.resolvedItems[0]?.status, 'dropped');
            assert.ok(afterBoard.resolvedItems[0]?.decisionMemoryId);

            const memoryMd = readFileSync(getBotMemoryFilePath(ctx.botA.projectPath), 'utf8');
            assert.match(memoryMd, /192\.168\.1\.23 是用户自有手机/);
        } finally {
            ctx.busySessions.delete(ctx.sessionA);
            runtime.shutdown();
        }
    });
});

test('AC-1 & MCP contract: exposes strict tools without botId/token params, isolates bots, and preserves opId idempotency + 409 BOT_MEMORY_OP_CONFLICT', async () => {
    await withBotMcpServer(async (ctx) => {
        ctx.busySessions.add(ctx.sessionA);
        ctx.busySessions.add(ctx.sessionB);

        const tokenA = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA);
        const tokenB = ctx.authService.issueSessionToken(ctx.botB.botId, ctx.sessionB);

        const clientA = await ctx.connectClient(tokenA.token);
        const clientB = await ctx.connectClient(tokenB.token);

        const { tools } = await clientA.listTools();
        const names = tools.map((tool) => tool.name).sort();
        assert.deepEqual(names, [
            'bot_agenda',
            'bot_memory_invalidate',
            'bot_memory_read',
            'bot_memory_recall',
            'bot_memory_retain',
            'bot_profile_propose',
            'bot_state_get',
            'bot_state_patch',
        ]);

        // No tool input schema may expose botId, sessionId, sourceSessionId, or credentials,
        // and every managed Bot MCP tool must publish human-readable title and annotations.
        const forbiddenParamPattern = /botid|sessionid|token|auth|bearer/i;
        for (const tool of tools) {
            assert.equal(
                typeof tool.title === 'string' && tool.title.trim().length > 0,
                true,
                `Tool ${tool.name} must expose a non-empty human-readable title`,
            );
            assert.equal(
                typeof tool.annotations?.readOnlyHint,
                'boolean',
                `Tool ${tool.name} must declare annotations.readOnlyHint`,
            );
            assert.match(tool.description ?? '', /有效会话令牌/);
            assert.equal(tool.inputSchema.type, 'object');
            const schema = tool.inputSchema as {
                properties?: Record<string, unknown>;
                additionalProperties?: boolean;
            };
            const keys = Object.keys(schema.properties ?? {});
            assert.equal(
                keys.some((key) => forbiddenParamPattern.test(key)),
                false,
                `Tool ${tool.name} must not expose identity/credential params`,
            );
            assert.equal(
                schema.additionalProperties,
                false,
                `Tool ${tool.name} must enforce strict object schema (additionalProperties: false)`,
            );
        }

        // Forged botId argument must be rejected and never write to Bot B.
        const forgedPatch = await clientA.callTool({
            name: 'bot_state_patch',
            arguments: {
                botId: ctx.botB.botId,
                blockers: ['injected-into-b'],
            },
        });
        assert.equal(forgedPatch.isError, true);
        assert.deepEqual(botsService.getBotById(ctx.botB.botId)?.workingState.blockers, []);

        const forgedRetain = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                botId: ctx.botB.botId,
                category: 'decision',
                content: 'should never land in bot B',
            },
        });
        assert.equal(forgedRetain.isError, true);

        // Legacy `tier` / `whenCondition` params and low importance (< 4) are rejected by strict MCP schema.
        const legacyTierRetain = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                tier: 'episodic',
                category: 'experience',
                content: '不应接受 tier 参数',
            },
        });
        assert.equal(legacyTierRetain.isError, true);

        const lowImpRetain = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                category: 'experience',
                content: '一次性会话令牌报错流水账',
                importance: 2,
            },
        });
        assert.equal(lowImpRetain.isError, true);

        // Legitimate Bot A state patch & memory retain with explicit opId.
        const beforeSoul = botsService.getBotById(ctx.botA.botId)?.soulPrompt;
        const proposedProfile = await clientA.callTool({
            name: 'bot_profile_propose',
            arguments: {
                soulPrompt: '你是发布守门人，只读检查清单，变更前先确认。',
                summary: '• 负责发版前回归核对\n• 变更前先征求确认',
                suggestedGoals: ['完成 v2.36 回归核对', ''],
                suggestedWakeupNote: '明日 9 点巡检 CI',
            },
        });
        assert.equal(proposedProfile.isError, undefined);
        const proposedBody = parseToolText(proposedProfile) as {
            status: string;
            botId: string;
            botName: string;
            soulPrompt: string;
            summary: string;
            suggestedGoals: string[];
            suggestedWakeupNote: string;
        };
        assert.equal(proposedBody.status, 'proposed');
        assert.equal(proposedBody.botId, ctx.botA.botId);
        assert.equal(proposedBody.botName, ctx.botA.name);
        assert.deepEqual(proposedBody.suggestedGoals, ['完成 v2.36 回归核对']);
        assert.equal(proposedBody.suggestedWakeupNote, '明日 9 点巡检 CI');
        assert.equal(
            botsService.getBotById(ctx.botA.botId)?.soulPrompt,
            beforeSoul,
            'bot_profile_propose must be strictly read-only and never mutate L0 without user confirmation',
        );

        // Suggested workbench fields exceeding the 2048-byte L1 ceiling are rejected up front.
        const oversizedProposal = await clientA.callTool({
            name: 'bot_profile_propose',
            arguments: {
                soulPrompt: '你是发布守门人。',
                summary: '• 超长目标测试',
                suggestedGoals: ['目'.repeat(240), '标'.repeat(240), '长'.repeat(240)],
            },
        });
        assert.equal(oversizedProposal.isError, true);
        assert.match(String((oversizedProposal.content as Array<{ text?: string }>)[0]?.text ?? ''), /BOT_WORKING_STATE_TOO_LARGE/);

        const patchResult = await clientA.callTool({
            name: 'bot_state_patch',
            arguments: {
                activeGoals: ['完成 v2.36 发布核对'],
                blockers: ['等待 iOS 签名票据'],
                nextWakeupNote: '复查构建产物哈希',
            },
        });
        assert.equal(patchResult.isError, undefined);
        const patchedBody = parseToolText(patchResult);
        assert.equal(patchedBody.botId, ctx.botA.botId);

        const retainFirst = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                opId: 'op-release-001',
                category: 'decision',
                content: '2026-12-24 决定：发布前必须核对 dist-server 原子晋升日志',
                importance: 5,
                tags: ['release', 'checklist'],
                evidenceNote: 'PR #86 评审记录',
            },
        });
        assert.equal(retainFirst.isError, undefined);
        const firstBody = parseToolText(retainFirst) as {
            deduplicated: boolean;
            record: { recordId: string; botId: string; content: string; sourceSessionId?: string; opId: string };
        };
        assert.equal(firstBody.deduplicated, false);
        assert.equal(firstBody.record.botId, ctx.botA.botId);
        assert.equal(firstBody.record.content, '发布前必须核对 dist-server 原子晋升日志');
        assert.equal(firstBody.record.sourceSessionId, ctx.sessionA);
        assert.equal(firstBody.record.opId, 'op-release-001');

        // Same opId + same payload -> idempotent replay returning original recordId.
        const retainRetry = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                opId: 'op-release-001',
                category: 'decision',
                content: '2026-12-24 决定：发布前必须核对 dist-server 原子晋升日志',
                importance: 5,
                tags: ['release', 'checklist'],
                evidenceNote: 'PR #86 评审记录',
            },
        });
        assert.equal(retainRetry.isError, undefined);
        const retryBody = parseToolText(retainRetry) as {
            deduplicated: boolean;
            record: { recordId: string };
        };
        assert.equal(retryBody.deduplicated, true);
        assert.equal(retryBody.record.recordId, firstBody.record.recordId);

        // Near-duplicate fact without `supersedesRecordId` (different opId) -> 409 BOT_MEMORY_DUPLICATE_FACT with existingRecordId.
        const nearDuplicate = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                category: 'decision',
                content: '发布前必须核对 dist-server 原子晋升日志。',
                importance: 4,
            },
        });
        assert.equal(nearDuplicate.isError, true);
        const nearDupBody = parseToolText(nearDuplicate) as {
            code?: string;
            statusCode?: number;
            details?: { existingRecordId?: string };
        };
        assert.equal(nearDupBody.code, 'BOT_MEMORY_DUPLICATE_FACT');
        assert.equal(nearDupBody.statusCode, 409);
        assert.equal(nearDupBody.details?.existingRecordId, firstBody.record.recordId);

        // Copying AGENTS.md persona into long-term memory is rejected with 409 BOT_MEMORY_DUPLICATES_PERSONA.
        const currentPersona = botsService.getBotById(ctx.botA.botId)?.soulPrompt ?? '';
        if (currentPersona.trim().length >= 12) {
            const personaDup = await clientA.callTool({
                name: 'bot_memory_retain',
                arguments: {
                    category: 'decision',
                    content: currentPersona.trim(),
                    importance: 4,
                },
            });
            assert.equal(personaDup.isError, true);
            assert.equal((parseToolText(personaDup) as { code?: string }).code, 'BOT_MEMORY_DUPLICATES_PERSONA');
        }

        // Same opId + conflicting payload -> 409 BOT_MEMORY_OP_CONFLICT.
        const retainConflict = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                opId: 'op-release-001',
                category: 'decision',
                content: '篡改后的冲突载荷',
                importance: 5,
            },
        });
        assert.equal(retainConflict.isError, true);
        const conflictBody = parseToolText(retainConflict) as { code?: string; statusCode?: number };
        assert.equal(conflictBody.code, 'BOT_MEMORY_OP_CONFLICT');
        assert.equal(conflictBody.statusCode, 409);

        // Supersede record atomically in a single ledger event.
        const supersedeRes = await clientA.callTool({
            name: 'bot_memory_retain',
            arguments: {
                opId: 'op-release-002',
                category: 'decision',
                content: '发布前必须同时核对 dist-server 与 dist 前端构建产物',
                importance: 5,
                supersedesRecordId: firstBody.record.recordId,
            },
        });
        assert.equal(supersedeRes.isError, undefined);
        const supersededBody = parseToolText(supersedeRes) as { record: { recordId: string } };

        // Bot A recalls only the new active record (superseded record is excluded).
        const recallA = await clientA.callTool({
            name: 'bot_memory_recall',
            arguments: { query: 'dist-server' },
        });
        assert.equal(recallA.isError, undefined);
        const recallABody = parseToolText(recallA) as { hits: Array<{ recordId: string }> };
        assert.deepEqual(
            recallABody.hits.map((hit) => hit.recordId),
            [supersededBody.record.recordId],
        );

        // Derived Markdown chunk IDs (`md:...`) cannot be passed to `bot_memory_invalidate`.
        const derivedChunkInvalidate = await clientA.callTool({
            name: 'bot_memory_invalidate',
            arguments: {
                targetRecordId: 'md:MEMORY.md#decisions',
            },
        });
        assert.equal(derivedChunkInvalidate.isError, true);
        assert.equal((parseToolText(derivedChunkInvalidate) as { code?: string }).code, 'VALIDATION_ERROR');

        // Forged botId on `bot_memory_invalidate` is rejected by strict input schema.
        const forgedInvalidate = await clientA.callTool({
            name: 'bot_memory_invalidate',
            arguments: {
                botId: ctx.botB.botId,
                targetRecordId: supersededBody.record.recordId,
            },
        });
        assert.equal(forgedInvalidate.isError, true);

        // Legitimate `bot_memory_invalidate` prunes MEMORY.md, removes record from active recall, and supports idempotent opId + 409 conflict.
        assert.match(readFileSync(getBotMemoryFilePath(ctx.projectPath), 'utf8'), /同时核对 dist-server 与 dist 前端构建产物/);
        const invFirst = await clientA.callTool({
            name: 'bot_memory_invalidate',
            arguments: {
                opId: 'op-release-inv-001',
                targetRecordId: supersededBody.record.recordId,
            },
        });
        assert.equal(invFirst.isError, undefined);
        const invFirstBody = parseToolText(invFirst) as {
            opId: string;
            targetRecordId: string;
            deduplicated: boolean;
        };
        assert.equal(invFirstBody.opId, 'op-release-inv-001');
        assert.equal(invFirstBody.targetRecordId, supersededBody.record.recordId);
        assert.equal(invFirstBody.deduplicated, false);
        assert.doesNotMatch(readFileSync(getBotMemoryFilePath(ctx.projectPath), 'utf8'), /同时核对 dist-server 与 dist 前端构建产物/);

        const invRetry = await clientA.callTool({
            name: 'bot_memory_invalidate',
            arguments: {
                opId: 'op-release-inv-001',
                targetRecordId: supersededBody.record.recordId,
            },
        });
        assert.equal(invRetry.isError, undefined);
        assert.equal((parseToolText(invRetry) as { deduplicated?: boolean }).deduplicated, true);

        const invConflict = await clientA.callTool({
            name: 'bot_memory_invalidate',
            arguments: {
                opId: 'op-release-inv-001',
                targetRecordId: 'other-record-id',
            },
        });
        assert.equal(invConflict.isError, true);
        assert.equal((parseToolText(invConflict) as { code?: string }).code, 'BOT_MEMORY_OP_CONFLICT');

        const recallAfterInvalidate = await clientA.callTool({
            name: 'bot_memory_recall',
            arguments: { query: 'dist-server' },
        });
        assert.equal(recallAfterInvalidate.isError, undefined);
        assert.deepEqual((parseToolText(recallAfterInvalidate) as { hits: unknown[] }).hits, []);

        // Bot B sees strictly empty state and zero recall hits from Bot A.
        const stateB = await clientB.callTool({ name: 'bot_state_get', arguments: {} });
        assert.equal(stateB.isError, undefined);
        const stateBBody = parseToolText(stateB) as {
            botId: string;
            workingState: { blockers: string[] };
            totalActiveMemories: number;
        };
        assert.equal(stateBBody.botId, ctx.botB.botId);
        assert.deepEqual(stateBBody.workingState.blockers, []);
        assert.equal(stateBBody.totalActiveMemories, 0);

        const recallB = await clientB.callTool({
            name: 'bot_memory_recall',
            arguments: { query: 'dist-server' },
        });
        assert.equal(recallB.isError, undefined);
        const recallBBody = parseToolText(recallB) as { hits: unknown[] };
        assert.equal(recallBBody.hits.length, 0);
    });
});

test('stdio bridge forwarder sends only opaque Bearer token and surfaces server errors', async () => {
    await withBotMcpServer(async (ctx) => {
        ctx.busySessions.add(ctx.sessionA);
        const tokenA = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA);
        const mcpDescriptor = buildBotSessionMcpServer({
            token: tokenA.token,
            apiUrl: ctx.url.origin,
        });
        assert.equal(mcpDescriptor.type, 'stdio');
        assert.equal(mcpDescriptor.name, BOT_MCP_SERVER_NAME);
        assert.equal(mcpDescriptor.isolation, 'session');
        assert.equal(mcpDescriptor.alwaysLoad, true);
        assert.equal(mcpDescriptor.env?.CLOUDCLI_BOT_MCP_TOKEN, tokenA.token);
        assert.equal(mcpDescriptor.env?.CLOUDCLI_BOT_API_URL, ctx.url.origin);

        const observedHeaders: Array<Record<string, string>> = [];
        const forward = createBotMcpForward(
            {
                apiUrl: ctx.url.origin,
                token: tokenA.token,
                timeoutMs: 5_000,
            },
            async (input, init) => {
                const headers = (init?.headers ?? {}) as Record<string, string>;
                observedHeaders.push(headers);
                return fetch(input, init);
            },
        );

        const response = await forward({
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/list',
        });
        assert.ok(response);
        const tools = ((response.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name).sort();
        assert.deepEqual(tools, [
            'bot_agenda',
            'bot_memory_invalidate',
            'bot_memory_read',
            'bot_memory_recall',
            'bot_memory_retain',
            'bot_profile_propose',
            'bot_state_get',
            'bot_state_patch',
        ]);
        assert.equal(observedHeaders.length, 1);
        assert.equal(observedHeaders[0].authorization, `Bearer ${tokenA.token}`);
        assert.equal('x-cloudcli-bot-id' in observedHeaders[0], false);
        assert.equal('x-cloudcli-session-id' in observedHeaders[0], false);

        // Revoked token surfaces clear error from /mcp/bots.
        ctx.authService.revokeSessionToken(ctx.sessionA);
        await assert.rejects(
            () => forward({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
            /令牌无效或已吊销/,
        );
    });
});

test('/mcp/bots returns fast JSON-RPC -32601 for agy server/discover probe instead of timing out', async () => {
    await withBotMcpServer(async (ctx) => {
        ctx.busySessions.add(ctx.sessionA);
        const tokenA = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA);
        const forward = createBotMcpForward({
            apiUrl: ctx.url.origin,
            token: tokenA.token,
            timeoutMs: 2_000,
        });

        const startedAt = Date.now();
        const response = await forward({
            jsonrpc: '2.0',
            id: 1,
            method: 'server/discover',
            params: {
                _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                },
            },
        });
        const elapsedMs = Date.now() - startedAt;

        assert.ok(elapsedMs < 1_000, `server/discover must fail fast, took ${elapsedMs}ms`);
        const errorObj = (response as { error?: { code?: number } } | undefined)?.error;
        assert.equal(errorObj?.code, -32601);
    });
});

test('bot_memory_read reads external qmd:// document slices via MCP, reports missing docs, and rejects forbidden collections', async () => {
    await withBotMcpServer(async (ctx) => {
        ctx.busySessions.add(ctx.sessionA);
        const tokenA = ctx.authService.issueSessionToken(ctx.botA.botId, ctx.sessionA);

        const qmdProvider = createQmdExternalMemoryProvider({
            id: 'test-qmd-read',
            baseUrl: 'http://127.0.0.1:8181',
            collections: ['nexus-kb'],
            fetchImpl: (async (input, init) => {
                const url = String(input);
                if (url.endsWith('/mcp')) {
                    const body = JSON.parse(String(init?.body ?? '{}')) as {
                        params?: { arguments?: { file?: string; fromLine?: number; maxLines?: number } };
                    };
                    const file = body.params?.arguments?.file ?? '';
                    if (file === 'qmd://nexus-kb/concepts/AgentMemorySystem.md') {
                        const fromLine = body.params?.arguments?.fromLine ?? 1;
                        const maxLines = body.params?.arguments?.maxLines ?? 120;
                        const allLines = [
                            '# Agent 记忆系统架构',
                            '## 定义',
                            'OpenClaw 插件槽位式 vs Hermes 三层可编排式。',
                            '## 核心要点',
                            'lossless-claw DAG 压缩与 SQLite 持久化。',
                        ];
                        const slice = allLines.slice(fromLine - 1, fromLine - 1 + maxLines).join('\n');
                        const sse = `event: message\ndata: ${JSON.stringify({
                            jsonrpc: '2.0',
                            id: 1,
                            result: {
                                content: [{
                                    type: 'resource',
                                    resource: {
                                        uri: file,
                                        title: 'Agent 记忆系统架构',
                                        text: `<!-- Context: wiki -->\n\n${slice}`,
                                    },
                                }],
                            },
                        })}\n\n`;
                        return new Response(sse, {
                            status: 200,
                            headers: { 'content-type': 'text/event-stream' },
                        });
                    }
                    return new Response(JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        result: {
                            isError: true,
                            content: [{ type: 'text', text: `Document not found: ${file}` }],
                        },
                    }), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                return new Response('Not Found', { status: 404 });
            }) as typeof fetch,
        });

        ctx.memoryManager.registerExternalProvider(qmdProvider);
        try {
            const clientA = await ctx.connectClient(tokenA.token);

            // 1. Read slice with truncation flag when more lines exist.
            const readRes = await clientA.callTool({
                name: 'bot_memory_read',
                arguments: {
                    uri: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
                    fromLine: 1,
                    maxLines: 3,
                },
            });
            assert.notEqual(readRes.isError, true);
            const parsedDoc = parseToolText(readRes) as {
                found: boolean;
                uri: string;
                title?: string;
                content: string;
                fromLine: number;
                returnedLines: number;
                truncated: boolean;
            };
            assert.equal(parsedDoc.found, true);
            assert.equal(parsedDoc.uri, 'qmd://nexus-kb/concepts/AgentMemorySystem.md');
            assert.equal(parsedDoc.title, 'Agent 记忆系统架构');
            assert.equal(parsedDoc.fromLine, 1);
            assert.equal(parsedDoc.returnedLines, 3);
            assert.equal(parsedDoc.truncated, true);
            assert.match(parsedDoc.content, /OpenClaw 插件槽位式/);
            assert.doesNotMatch(parsedDoc.content, /Context: wiki/);

            // 2. Missing document returns { found: false }.
            const missingRes = await clientA.callTool({
                name: 'bot_memory_read',
                arguments: { uri: 'qmd://nexus-kb/concepts/DoesNotExist.md' },
            });
            assert.notEqual(missingRes.isError, true);
            assert.deepEqual(parseToolText(missingRes), {
                found: false,
                uri: 'qmd://nexus-kb/concepts/DoesNotExist.md',
            });

            // 3. Collection outside allowlist is rejected cleanly.
            const forbiddenRes = await clientA.callTool({
                name: 'bot_memory_read',
                arguments: { uri: 'qmd://private-vault/secrets.md' },
            });
            assert.equal(forbiddenRes.isError, true);

            // 4. Path traversal is rejected cleanly.
            const traversalRes = await clientA.callTool({
                name: 'bot_memory_read',
                arguments: { uri: 'qmd://nexus-kb/../etc/passwd' },
            });
            assert.equal(traversalRes.isError, true);
        } finally {
            ctx.memoryManager.unregisterExternalProvider(qmdProvider.id);
        }
    });
});

async function verifyBotAfterClear(t: test.TestContext, provider: 'antigravity' | 'codex') {
    await withBotMcpServer(async (ctx) => {
        const sessionId = `${provider}-bot-clear`;
        const botId = ctx.botA.botId;
        sessionsDb.createAppSession(sessionId, provider, ctx.projectPath);
        sessionsDb.setSessionBotId(sessionId, botId);
        sessionsDb.assignProviderSessionId(sessionId, `${provider}-old`);
        const runtime = createBotsRuntime({
            titleGenerator: null,
            isSessionBusy: (id) => ctx.busySessions.has(id),
            abortSessionRun: async () => true,
            authService: ctx.authService,
            memoryManager: ctx.memoryManager,
        });
        setSessionInvalidationHook((id, reason) => runtime.onSessionInvalidated(id, reason));
        try {
            await sessionsService.clearSessionContext(sessionId);
            assert.equal(sessionsDb.getSessionById(sessionId)?.bot_id, botId);
            const turn = await runtime.prepareSessionTurn({
                sessionId, botId, provider, source: 'interactive',
                providerSessionId: sessionsService.resolveProviderSessionId(sessionId),
                command: '读取参考资料',
            });
            assert.ok(turn.allowed);
            try {
                const guidance = turn.botSystemPrompt ?? turn.command;
                assert.match(guidance, /Auto-maintenance rule/);
                assert.doesNotMatch(guidance, /bot_memory_read/);
                ctx.busySessions.add(sessionId);
                const server = turn.sessionMcpServers?.[0];
                assert.ok(server?.type === 'stdio');
                const token = server.env?.CLOUDCLI_BOT_MCP_TOKEN;
                assert.ok(token);
                const client = await ctx.connectClient(token);
                const { tools } = await client.listTools();
                assert.ok(tools.some((tool) => tool.name === 'bot_memory_read'));
                const uri = 'qmd://docs/guide.md';
                t.mock.method(ctx.memoryManager, 'readExternalDocument', async () => ({
                    uri, content: 'guide', fromLine: 1, returnedLines: 1, truncated: false,
                }));
                const result = await client.callTool({ name: 'bot_memory_read', arguments: { uri } });
                assert.equal(parseToolText(result).content, 'guide');
            } finally {
                turn.release();
            }
        } finally {
            runtime.shutdown();
        }
    });
}

test('Antigravity /clear restores Bot guidance and bot_memory_read on the next turn', (t) => verifyBotAfterClear(t, 'antigravity'));
test('Codex /clear restores Bot guidance and bot_memory_read on the next turn', (t) => verifyBotAfterClear(t, 'codex'));

test('profile receipts are scoped, idempotent and delivered once on an ordinary turn', async (t) => {
    await withBotMcpServer(async (ctx) => {
        const botId = ctx.botA.botId;
        const sessionId = ctx.sessionA;
        ctx.busySessions.add(sessionId);
        const client = await ctx.connectClient(ctx.authService.issueSessionToken(botId, sessionId).token);
        const soulPrompt = 'Track my tasks';
        const draft = parseToolText(await client.callTool({
            name: 'bot_profile_propose', arguments: { soulPrompt, summary: 'tasks' },
        }));
        const proposalId = String(draft.proposalId);
        const state = async (id?: string) => parseToolText(await client.callTool({
            name: 'bot_state_get', arguments: id ? { proposalId: id } : {},
        })).profileProposal;
        assert.deepEqual(await state('5982e4bf-d921-4318-acd4-fac10a52f265'), {
            proposalId: '5982e4bf-d921-4318-acd4-fac10a52f265', status: 'unknown', appliedAt: null,
        });
        const before = botsService.getBotById(botId)?.soulPrompt;
        const failedWrite = t.mock.method(botWorkspaceStore, 'writeWorkingState', () => {
            throw new Error('workbench unavailable');
        });
        assert.throws(() => botsService.updateBot(botId, {
            proposalId, soulPrompt, workingState: { activeGoals: ['new goal'] },
        }), /workbench unavailable/);
        failedWrite.mock.restore();
        assert.equal(botsService.getBotById(botId)?.soulPrompt, before);
        const pending = { proposalId, status: 'pending', appliedAt: null };
        assert.deepEqual(await state(), pending);
        assert.throws(() => botsService.updateBot(ctx.botB.botId, { proposalId, soulPrompt }), /proposal/i);
        assert.throws(() => botsService.updateBot(botId, { proposalId, soulPrompt: 'different' }), /proposal/i);
        assert.throws(() => botsService.updateBot(botId, {
            proposalId, soulPrompt, workingState: { activeGoals: ['x'.repeat(3000)] },
        }));
        assert.deepEqual(await state(proposalId), pending);
        // Reject the agenda write after the SQL updates to test rollback of the entire confirmation.
        getConnection().exec(`
            CREATE TEMP TRIGGER fail_profile_agenda BEFORE INSERT ON bot_agenda_items
            BEGIN SELECT RAISE(ABORT, 'agenda unavailable'); END;
        `);
        assert.throws(() => botsService.updateBot(botId, {
            proposalId, soulPrompt, workingState: { activeGoals: ['new goal'] },
        }), /agenda unavailable/);
        assert.deepEqual(await state(proposalId), pending);
        assert.equal(botsService.getBotById(botId)?.soulPrompt, before);

        botsService.updateBot(botId, { proposalId, soulPrompt });
        const applied = await state(proposalId) as { status: string; appliedAt: string };
        assert.equal(applied.status, 'applied');
        assert.ok(Date.parse(applied.appliedAt));
        botsService.updateBot(botId, { soulPrompt: 'later edit' });
        botsService.updateBot(botId, { proposalId, soulPrompt });
        assert.equal(botsService.getBotById(botId)?.soulPrompt, 'later edit');
        assert.deepEqual(await state(), applied);
        const otherSession = 'same-bot-other-session';
        sessionsDb.createAppSession(otherSession, 'zcode', ctx.projectPath);
        sessionsDb.setSessionBotId(otherSession, botId);
        ctx.busySessions.add(otherSession);
        const otherClient = await ctx.connectClient(ctx.authService.issueSessionToken(botId, otherSession).token);
        const result = await otherClient.callTool({ name: 'bot_state_get', arguments: { proposalId } });
        assert.deepEqual(parseToolText(result).profileProposal, applied);
        ctx.busySessions.delete(sessionId);
        const runtime = createBotsRuntime({
            titleGenerator: null, isSessionBusy: () => false, abortSessionRun: async () => true,
            authService: ctx.authService, memoryManager: ctx.memoryManager,
        });
        try {
            for (const command of ['/compact', 'busy', 'failed', 'first', 'second']) {
                const turn = await runtime.prepareSessionTurn({
                    sessionId, botId, provider: 'zcode', source: 'interactive', command,
                    providerSessionId: 'existing',
                });
                assert.ok(turn.allowed);
                assert.equal(turn.command.includes(proposalId), ['busy', 'failed', 'first'].includes(command));
                turn.release(command === 'busy' ? undefined : { successful: command !== 'failed' });
            }
        } finally {
            runtime.shutdown();
        }
    });
});
