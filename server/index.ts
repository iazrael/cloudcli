#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
// Claim exclusive ownership of DATABASE_PATH before auth or any other module opens SQLite.
import './bootstrap-runtime-lock.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import compression from 'compression';

import { findApplicationRoot, getCloudCliDataDir, getErrorCode, getModuleDirectory, IS_PLATFORM, readTextFile, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    providerRuntimeService,
    sessionsAutoArchiveService,
    sessionsStorageCleanupService,
    setImSessionPlatformLookup,
    setSessionInvalidationHook,
    setSessionWorktreeHomeResolver,
    closeClaudeResidentSessions,
    startSessionWorkTracking,
    closeCodexResidentSessions,
    createBackgroundTasksStatusMessage,
    setCodexHostTaskSource,
    closeAntigravityAcpSessions,
    shutdownZCodeRuntime,
} from '@/modules/providers/index.js';
import {
    broadcastExecutionTasksChanged,
    chatRunRegistry,
    createWebSocketServer,
    validateInteractiveVoiceTurn,
    submitInteractiveVoiceTurn,
    setBotSessionTurnHook,
    setExecutionSessionHook,
} from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { configureHttpTimeouts } from './http-timeouts.js';
import { createErrorResponse } from './error-response.js';
import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateTokenOrApiKeyWhen,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createAppBrandingService, createSystemModule, keepAwakeService, readBuiltCommit } from './modules/system/index.js';
import {
    createExecutionModule,
    syncManagedMcpRegistration,
} from './modules/execution/index.js';
import { createAgentModule } from './modules/agent/index.js';
import {
    botsRoutes,
    botsService,
    createBotsRuntime,
    setBotDeactivationHook,
} from './modules/bots/index.js';
import { createImChannelsModule } from './modules/im-channels/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import { setProjectDeleteLifecycleHook } from './modules/projects/index.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes, localAsr, asrModelRoutes, createVoiceStreamGateway } from './modules/voice/index.js';
import {
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import {
    closeScheduledJobDispatcher,
    initializeScheduledJobDispatcher,
    scheduledJobsMcpRoutes,
    scheduledJobsRoutes,
    scheduledJobsSettingsService,
    setScheduledJobBotHook,
    setScheduledJobRotationHook,
} from './modules/scheduled-jobs/index.js';
import { assetsRoutes } from './modules/assets/index.js';
import { mediaRoutes } from './modules/media/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { diagnosticsRoutes } from './modules/diagnostics/index.js';
import { createLocalProxyRouter, createPreviewListener, PreviewGrants } from './modules/local-proxy/index.js';
import { worktreesRoutes, resolveWorktreeHome } from './modules/worktrees/index.js';
import {
    browserUseMcpRoutes,
    browserUseRoutes,
    browserUseService,
} from './modules/browser-use/index.js';
import {
    closeConnection,
    initializeDatabase,
    sessionsDb,
} from './modules/database/index.js';
import { configureWebPush } from './modules/notifications/index.js';
import {
    createTaskBridgeCredential,
    listRunningHostTasks,
    registerTaskBridgeCall,
    requestHostTaskStop,
    setTaskActivityListener,
    revokeTaskBridgeCredential,
    startTaskContinuationRuntime,
    taskBridgeRouter,
    taskContinuationsRouter,
} from './modules/task-continuations/index.js';

// The session synchronizers ask the worktree placement policy where a session
// really belongs when an engine rebound it into a git worktree; the git lookup
// itself lives in the Worktrees module and is injected here because a static
// import from the placement module would close a module-initialization cycle.
setSessionWorktreeHomeResolver(resolveWorktreeHome);

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
// The commit of the running build, captured at startup for the same reason. The
// self-updater asks `/health` for it to tell which build a restart brought up.
const RUNNING_COMMIT = readBuiltCommit(APP_ROOT, readTextFile);
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
const appBranding = createAppBrandingService({
    appRoot: APP_ROOT,
    environment: process.env,
    readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
    fileExists: (filePath) => fs.existsSync(filePath),
    logError: (message, detail) => console.error(message, detail ?? ''),
    logWarn: (message, detail) => console.warn(message, detail ?? ''),
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
configureHttpTimeouts(server);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const queryZCode = providerRuntimeService.getRunner('zcode');
const queryAntigravity = providerRuntimeService.getRunner('antigravity');
const gitRoutes = createGitModule({
    queryClaude,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCodex,
    queryOpenCode,
    queryZCode,
    queryAntigravity,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));

// A resident provider can report after its round ended. The gateway owns the
// session's sequence numbers, audience and replay buffer, so the runtime
// hands the event over instead of numbering it itself.
providerRuntimeService.setSessionEventPublisher((appSessionId, message) => {
    chatRunRegistry.publishSessionEvent(appSessionId, message);
});

// A resident process outlives the round that started it, so the host takes
// the authority for a task call from the engine call it observed, and the
// process carries a narrow bridge credential instead of the round's own.
providerRuntimeService.setBridgeCredentialIssuer((input) => {
    const credential = createTaskBridgeCredential(input);
    return { token: credential.token };
});
providerRuntimeService.setEngineToolCallRegistrar((call) => {
    registerTaskBridgeCall(call);
});
providerRuntimeService.setBridgeCredentialRevoker((token) => {
    revokeTaskBridgeCredential(token);
});

// A command a Codex chat hands to `cloudcli_task_run` runs in a host worker,
// so the engine never reports it. Its card on the composer strip comes from
// the task records, its stop goes back to the host, and every start or end
// re-sends the chat's whole strip (agents included) on the session channel.
setCodexHostTaskSource({ list: listRunningHostTasks, stop: requestHostTaskStop });
setTaskActivityListener((sessionId) => {
    chatRunRegistry.publishSessionEvent(sessionId, createBackgroundTasksStatusMessage(
        { provider: 'codex', sessionId },
        providerRuntimeService.getBackgroundTasksForSession(sessionId),
        providerRuntimeService.canInterruptBackgroundWork(sessionId),
        providerRuntimeService.backgroundWorkQueuesInput('codex', sessionId),
    ));
});

const previewGrants = new PreviewGrants(process.env.CLOUDCLI_PREVIEW_ORIGIN, process.env.CLOUDCLI_PREVIEW_PORT, process.env.CLOUDCLI_PUBLIC_URL);
const previewListener = createPreviewListener(previewGrants);
const voiceChatDependencies = { runtime: providerRuntimeService };
const voiceStream = createVoiceStreamGateway({
    isPlatform: IS_PLATFORM,
    native: localAsr,
    async validate(input) {
        const result = await validateInteractiveVoiceTurn(input, voiceChatDependencies);
        if (!result.allowed) return result;
        return { allowed: true, context: { target: result.target, options: result.options } };
    },
    submit(input) {
        return submitInteractiveVoiceTurn({
            userId: input.userId,
            sessionId: input.sessionId,
            content: input.text,
            target: input.context.target,
            options: input.context.options,
            onBeforeEngineLaunch: input.onBeforeEngineLaunch,
            onLaunchAccepted: input.onLaunchAccepted,
        }, voiceChatDependencies);
    },
});
createWebSocketServer(server, {
    verifyClient: {
        denyRequest: headers => previewGrants.isPreviewTraffic(headers),
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        isRetiredSessionIdentity: sessionId => sessionsDb.hasRetiredSessionIdentity(sessionId),
        resolveProviderSessionId: (sessionId) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
    voice: voiceStream,
});

// A misrouted preview hostname must never expose the SPA, APIs or bearer tokens.
app.use((req, res, next) => {
    if (previewGrants.isPreviewTraffic(req.headers)) { res.sendStatus(403); return; }
    next();
});
app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));
// API responses are per-user and may carry X-Refreshed-Token. Never let the
// browser cache or revalidate them: a 304 hands fetch the cached 200's headers,
// replaying a long-expired refreshed token over a fresh login.
app.set('etag', false);
app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
});
function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Ported from upstream v1.37.11 (#1805): bodies are parsed only after a
// route's auth check, so an unauthenticated client cannot make the server
// buffer and parse a 50 MB payload. Routes that check credentials themselves
// (bridge entries, the agent API's key auth, login) get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');
// Compress text responses (gzip/brotli by Accept-Encoding). Critical for
// Cloudflare tunnel origins: uncompressed 4MB asset pushes saturate the
// home upstream link (~160KB/s measured) and stall cold PWA starts.
app.use(compression());

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION,
        commit: RUNNING_COMMIT
    });
});

// The bridge entry a resident Codex process calls authenticates itself with
// a narrow credential and with the engine's own call identity, so it is
// mounted before the API-wide key check. Every other path keeps the usual
// authentication.
app.use('/api/tasks', parsePublicBody, taskBridgeRouter);

// 多实例 Bot 运行态：按会话签发内存态不透明 Bearer 令牌、单 Bot 互斥与 `/mcp/bots` 工具面。
const botsRuntime = createBotsRuntime({
    isSessionBusy: (sessionId) => (
        chatRunRegistry.isProcessing(sessionId)
        || providerRuntimeService.hasSessionWork(sessionId)
        || providerRuntimeService.hasBackgroundWork(sessionId)
    ),
    abortSessionRun: (provider, sessionId) => providerRuntimeService.abort(provider, sessionId),
});
const imChannelsModule = createImChannelsModule({
    mcpPort: () => {
        const address = server.address();
        return address && typeof address === 'object' ? address.port : 0;
    },
    botsRuntime,
    runtime: providerRuntimeService,
    installMode,
});
// 会话列表（项目会话 + 最近对话）用来源渠道标记 IM 会话；im.db 不可用时返回空映射，列表照常。
setImSessionPlatformLookup((sessionIds) => imChannelsModule.db.getActiveSessionPlatforms(sessionIds));
botsRuntime.setImNoticeSender((input) => imChannelsModule.sendProactiveBotNotice(input));
setBotDeactivationHook(async (botId, reason) => {
    await botsRuntime.onBotDeactivated(botId, reason);
    await imChannelsModule.onBotDeactivated(botId, reason);
});
setProjectDeleteLifecycleHook(botsService.createProjectDeleteLifecycleHook());
setSessionInvalidationHook((sessionId, reason) => {
    botsRuntime.onSessionInvalidated(sessionId, reason);
    imChannelsModule.onSessionInvalidated(sessionId, reason);
});
setBotSessionTurnHook((input) => botsRuntime.prepareSessionTurn(input));
setScheduledJobBotHook(botsRuntime.scheduledJobBotHook);
setScheduledJobRotationHook((event) => botsRuntime.onScheduledJobRotated(event));
app.use('/mcp/im', parsePublicBody, imChannelsModule.dispatcher.mcpRouter);
app.use('/mcp/bots', parsePublicBody, botsRuntime.mcpRouter);

// 本机执行使用显式配置的专用令牌或内存态会话令牌，单独校验鉴权。
const executionModule = createExecutionModule({
    isBotBusy: (sessionId) => botsRuntime.isSessionBotBusy(sessionId),
    onTasksChanged: (coordinatorSessionId, taskId) => {
        broadcastExecutionTasksChanged(coordinatorSessionId, taskId);
    },
});
setExecutionSessionHook((sessionId, prompt, permissionMode) => executionModule.beforeInteractiveSend(sessionId, prompt, permissionMode));
app.use('/mcp/execution', parsePublicBody, executionModule.router);

// 图片票据只授权单个资源；签发入口仍受 API key 和登录检查保护。
app.use('/api/media', parsePublicBody, mediaRoutes.signed);

// Optional API key validation (if configured)
app.use('/api', validateApiKey);
app.use('/api/media', validateApiKey, parsePublicBody, mediaRoutes.signing);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Diagnostics API Routes (protected)
app.use('/api/diagnostics', authenticateToken, parseAuthenticatedBody, diagnosticsRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Multi-instance Bots REST API Routes (protected)
app.use('/api/bots', authenticateToken, parseAuthenticatedBody, botsRoutes);

// Bot IM Channels REST API Routes (protected)
app.use('/api/im-channels', authenticateToken, parseAuthenticatedBody, imChannelsModule.router);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Unified execution orchestration REST API & settings (protected)
app.use('/api/executions', authenticateToken, parseAuthenticatedBody, executionModule.restRouter);
app.use('/api/settings/execution', authenticateToken, parseAuthenticatedBody, executionModule.settingsRouter);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', parsePublicBody, browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, parseAuthenticatedBody, browserUseRoutes);

// Unified provider routes. Only the model-catalog read (GET /:provider/models)
// accepts an API key; every write and the MCP configuration stay JWT-only.
const isProviderModelCatalogRead = (req: Request) => (
  req.method === 'GET' && /^\/[^/]+\/models\/?$/.test(req.path)
);
app.use('/api/providers', authenticateTokenOrApiKeyWhen(isProviderModelCatalogRead), parseAuthenticatedBody, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, parseAuthenticatedBody, scheduledMessagesRoutes);
app.use('/api/tasks', parsePublicBody, taskContinuationsRouter);
app.use('/api/scheduled-jobs', authenticateToken, parseAuthenticatedBody, scheduledJobsRoutes);

// Scheduled Tasks MCP bridge API (local token protected)
app.use('/api/scheduled-jobs-mcp', parsePublicBody, scheduledJobsMcpRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', parsePublicBody, agentRoutes);

app.use('/api/voice/stream', authenticateToken, parseAuthenticatedBody, voiceStream.router);
app.use('/api/voice/asr', authenticateToken, parseAuthenticatedBody, asrModelRoutes);
app.use('/api/voice', authenticateToken, parseAuthenticatedBody, voiceRoutes);

// The control plane only mints tickets. Upstream bytes never traverse this router.
app.use('/api/local-proxy', createLocalProxyRouter(authenticateToken, previewGrants));

// Serve the branded index shell for the SPA root before static files so the
// injected apple title is present when iOS adds the app to the home screen.
function sendSpaIndexHtml(request: Request, response: Response) {
    const brandedHtml = appBranding.renderIndexHtml();
    if (brandedHtml !== null) {
        // Set no-cache headers for HTML to prevent service worker issues
        response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        response.setHeader('Pragma', 'no-cache');
        response.setHeader('Expires', '0');
        response.type('html').send(brandedHtml);
        return;
    }

    // In development, redirect to Vite dev server only if dist doesn't exist
    const redirectHost = getConnectableHost(request.hostname);
    response.redirect(`${request.protocol}://${redirectHost}:${VITE_PORT}`);
}

// Per-node PWA identity: served before the static manifest so each machine
// installs under its own name (CLOUDCLI_NODE_NAME or the hostname).
app.get('/manifest.json', (_request, response) => {
    response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    response.setHeader('Pragma', 'no-cache');
    response.setHeader('Expires', '0');
    response.type('application/manifest+json').send(appBranding.getManifestJson());
});

app.get('/', sendSpaIndexHtml);
app.get('/index.html', sendSpaIndexHtml);

// Serve public files (like api-docs.html)
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    sendSpaIndexHtml(req, res);
});

// global error middleware must be last
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const { statusCode, body } = createErrorResponse(err);
  if (statusCode >= 500) {
    console.error(err);
  }

  return res.status(statusCode).json(body);
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(getCloudCliDataDir(), 'local-server.json');

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    let activeContinuationWorker: { stop: () => void } | null = null;
    let sessionWorkTracking: { stop: () => void } | null = null;
    let shutdownInProgress = false;
    let lastPhase = 0;
    const logPhase = (phase: string) => {
        const now = Math.round(process.uptime() * 1000);
        console.info(`[Startup] ${phase} +${now - lastPhase}ms (process ${now}ms)`);
        lastPhase = now;
    };

    const shutdownRuntimeServices = async (exitCode = 0) => {
        if (shutdownInProgress) {
            return;
        }
        shutdownInProgress = true;
        previewListener.close();
        voiceStream.shutdown();
        localAsr.shutdown();
        // Before anything below ends the work it records.
        sessionWorkTracking?.stop();
        keepAwakeService.shutdown();
        activeContinuationWorker?.stop();
        await executionModule.stop().catch((err) => {
            console.error('[Execution] Error stopping execution module during shutdown:', getErrorMessage(err));
        });
        try {
            await imChannelsModule.shutdown();
        } catch (err) {
            console.error('[ImChannels] Error shutting down IM channels module during shutdown:', getErrorMessage(err));
        }
        try {
            botsRuntime.shutdown();
        } catch (err) {
            console.error('[Bots] Error shutting down Bot runtime during shutdown:', getErrorMessage(err));
        }
        sessionsAutoArchiveService.stopScheduler();
        sessionsStorageCleanupService.stopScheduler();
        try {
            await closeSessionsWatcher();
        } catch (err) {
            console.error('[SessionsWatcher] Error closing watcher during shutdown:', getErrorMessage(err));
        }
        try {
            closeScheduledMessageDispatcher();
        } catch (err) {
            console.error('[ScheduledMessages] Error closing dispatcher during shutdown:', getErrorMessage(err));
        }
        try {
            closeScheduledJobDispatcher();
        } catch (err) {
            console.error('[ScheduledJobs] Error closing dispatcher during shutdown:', getErrorMessage(err));
        }
        try {
            await browserUseService.stopAllSessions();
        } catch (err) {
            console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
        }
        try {
            await stopAllPlugins();
        } catch (err) {
            console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
        }
        try {
            await removeLocalServerMarker();
        } catch (err) {
            console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
        }
        try {
            await shutdownZCodeRuntime();
        } catch (err) {
            console.error('[ZCode] Error during protocol client shutdown:', getErrorMessage(err));
        }
        try {
            // Wait for ACP children so process.exit cannot skip their SIGKILL fallback.
            await closeAntigravityAcpSessions();
        } catch (err) {
            console.error('[Antigravity] Error closing ACP sessions during shutdown:', getErrorMessage(err));
        }
        try {
            // The Codex processes that stay alive between rounds must not
            // outlive the host.
            closeCodexResidentSessions();
        } catch (err) {
            console.error('[Codex] Error closing the resident sessions during shutdown:', getErrorMessage(err));
        }
        try {
            // Likewise the Claude processes kept for the next turn or for
            // background work: closing stdin is the CLI's own signal to
            // wind down, ahead of the exit below.
            closeClaudeResidentSessions();
        } catch (err) {
            console.error('[Claude] Error closing the resident sessions during shutdown:', getErrorMessage(err));
        }
        try {
            closeConnection();
        } catch (err) {
            console.error('[Database] Error closing database connection during shutdown:', getErrorMessage(err));
        }
        process.exit(exitCode);
    };

    process.on('SIGTERM', () => void shutdownRuntimeServices(0));
    process.on('SIGINT', () => void shutdownRuntimeServices(0));
    server.once('error', (error) => {
        console.error('[ERROR] HTTP server failed:', error);
        void shutdownRuntimeServices(1);
    });

    try {
        // Initialize authentication database
        logPhase('bootstrap');
        await initializeDatabase();
        logPhase('database');
        voiceStream.recover();

        // Before anything can start new work or read an interrupted session.
        sessionWorkTracking = startSessionWorkTracking();

        // Attach workspace file watchers for all active Bots before schedulers or sessions resume.
        await botsRuntime.startup().catch((err) => {
            console.warn('[Bots] Failed to initialize Bot runtime during startup:', getErrorMessage(err));
        });

        logPhase('session recovery and bots');

        // Restore local state before exposing routes. External connections can wait.
        const imReady = await imChannelsModule.startup().catch((err) => {
            console.warn('[ImChannels] Failed to initialize IM channels during startup:', getErrorMessage(err));
        });

        if (imReady && !imReady.ok) console.warn('[ImChannels] Local startup failed:', imReady.error);
        logPhase('IM local recovery');

        // Reads the saved "keep this computer awake while agents work" choice
        // before any run can start.
        keepAwakeService.initialize();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            logPhase('HTTP listening');
            if (imReady?.ok && !shutdownInProgress) {
                void imChannelsModule.connectionManager.startAllEnabled()
                    .then(() => logPhase('IM connection attempts finished'))
                    .catch((err) => console.warn('[ImChannels] Auto-connect failed:', getErrorMessage(err)));
            }
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            // The actually bound port: SERVER_PORT=0 makes the OS pick a free
            // port, which spawned-server tests resolve by parsing this line
            // instead of racing findFreePort against the slow tsx cold start.
            const address = server.address();
            const boundPort = address && typeof address === 'object' ? address.port : SERVER_PORT;
            const previewReady = await previewListener.start(boundPort, Number(VITE_PORT));
            if (!previewReady && process.env.CLOUDCLI_PREVIEW_ORIGIN) console.warn('[Preview] Dedicated listener unavailable; remote preview disabled.');
            console.log(`${terminalTextStyles.info('[INFO]')} Server listening on bound port ${boundPort}`);

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            const rawDevSharedHome = process.env.CLOUDCLI_DEV_SHARED_HOME?.trim().toLowerCase();
            if (installMode === 'git' && rawDevSharedHome !== '1' && rawDevSharedHome !== 'true') {
                console.log(`${terminalTextStyles.info('[DEV]')} Isolated data & engine roots under ${terminalTextStyles.dim(getCloudCliDataDir())} (set CLOUDCLI_DEV_SHARED_HOME=1 to share ~/.cloudcli)`);
            }
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // Expose the packaged task management CLI and host URL to user-run management commands.
            const distRunner = path.join(APP_ROOT, 'dist-server', 'server', 'modules', 'task-continuations', 'cli', 'task-runner.js');
            const srcRunner = path.join(APP_ROOT, 'server', 'modules', 'task-continuations', 'cli', 'task-runner.ts');
            process.env.CLOUDCLI_TASK_RUNNER = fs.existsSync(distRunner) ? distRunner : srcRunner;
            process.env.CLOUDCLI_API_URL = `http://${DISPLAY_HOST}:${SERVER_PORT}`;

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService);
            // Recurring jobs: fires their next occurrence, marks stale ones
            // missed, and records every attempt in the run history.
            initializeScheduledJobDispatcher(providerRuntimeService);

            // Start periodic auto-archive scheduler for historical sessions
            sessionsAutoArchiveService.startScheduler();

            // Off by default; frees storage from long-idle archived sessions.
            sessionsStorageCleanupService.startScheduler();

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });

            const rawSyncFlag = process.env.CLOUDCLI_SYNC_MANAGED_MCP?.trim().toLowerCase();
            // Worktree/git dev servers share the user's global engine MCP configs with the
            // production instance, so skip startup reconciliation in git mode unless opted in.
            const shouldSyncManagedMcp = rawSyncFlag === 'true' || rawSyncFlag === '1'
                ? true
                : rawSyncFlag === 'false' || rawSyncFlag === '0'
                    ? false
                    : installMode === 'npm';

            if (shouldSyncManagedMcp) {
                // Ensure managed MCP servers (like browser-use) are synced to all configured providers if enabled
                await browserUseService.syncAgentMcpIfNeeded().catch((err) => {
                    console.warn('[Browser] Failed to sync agent MCP configuration during startup:', getErrorMessage(err));
                });
            } else {
                console.info(`[MCP] 跳过启动对账（installMode=${installMode}，端口 ${SERVER_PORT}）；如需同步全局配置请设 CLOUDCLI_SYNC_MANAGED_MCP=true`);
            }

            // Recover results, verify accepted Codex turns, and start the async task worker.
            const continuationWorker = await startTaskContinuationRuntime({
                runtime: providerRuntimeService,
            });

            activeContinuationWorker = continuationWorker;

            // Migrate legacy execution records, run restart crash recovery, and start callback outbox dispatcher.
            executionModule.start();

            if (shouldSyncManagedMcp) {
                // Reconcile the scheduled-tasks MCP bridge when the feature is on,
                // so engines installed after the toggle still get it.
                await scheduledJobsSettingsService.syncAgentMcpIfNeeded().catch((err) => {
                    console.warn('[ScheduledJobs] Failed to sync MCP configuration during startup:', getErrorMessage(err));
                });

                // Reconcile the managed execution MCP bridge the same way, so
                // engines installed after the toggle still get the config entry.
                await syncManagedMcpRegistration().catch((err) => {
                    console.warn('[Execution] Failed to sync managed MCP during startup:', getErrorMessage(err));
                });
            }
        });
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        try {
            closeConnection();
        } catch (closeErr) {
            console.error('[Database] Error closing database connection after startup failure:', getErrorMessage(closeErr));
        }
        process.exit(1);
    }
}

startServer();
