/**
 * Runtime coordinator for project-scoped Bots (Batch 2a):
 * - Owns the `/mcp/bots` Express router, per-session Bearer token lifecycle,
 *   per-`botId` single-flight mutual exclusion, and ZCode dynamic session MCP wiring.
 * - Provides composition-root hooks injected into `websocket`, `scheduled-jobs`,
 *   `providers`, `execution`, and `bots` deactivation without introducing reverse
 *   static imports from those modules into `server/modules/bots/`.
 * - Attaches active Bot workspace file watchers on startup and handles orderly shutdown cleanup.
 *
 * Consumers: `server/index.ts`, `server/modules/bots/index.ts`, and Batch 2a tests.
 */

import { assertProviderNotRetired, isRetiredProvider, PROVIDER_RETIRED_MESSAGE } from '@/shared/index.js';
import type express from 'express';

import {
    botsDb,
    executionsDb,
    getConnection,
    projectsDb,
    scheduledJobsDb,
    sessionsDb,
} from '@/modules/database/index.js';
import type { ScheduledJobRow } from '@/modules/database/index.js';
import { isProjectForceDeleting } from '@/modules/projects/index.js';
import {
    providerCapabilitiesService,
    sessionsService,
} from '@/modules/providers/index.js';
import type {
    ScheduledJobBotAuthorizationResult,
    ScheduledJobBotHook,
    ScheduledJobRotationEvent,
} from '@/modules/scheduled-jobs/index.js';
import { broadcastBotsChanged, broadcastSessionUpserted } from '@/modules/websocket/index.js';
import type {
    BotSessionTurnHook,
    BotSessionTurnInput,
    BotSessionTurnPreparation,
} from '@/modules/websocket/index.js';
import type {
    BotAgendaImNoticeSender,
    BotRecord,
    BotTitleGenerator,
    BotWorkspaceWatcher,
    LLMProvider,
    SessionDynamicMcpServer,
    BotMemoryDreamService,
} from '@/shared/types.js';
import { wrapWithBotContextEnvelope } from '@/shared/bot-context-envelope.js';
import { AppError, isPlaceholderSessionTitle, readOptionalString } from '@/shared/utils.js';

import { appendBotActivity } from './bot-activity.store.js';
import { pollAgendaChecks, touchBotAgendaNotifyUser } from './bot-agenda.service.js';
import type { BotAuthService } from './bot-auth.service.js';
import { botAuthService } from './bot-auth.service.js';
import type {
    BotAutoConsolidator,
    BotAutoConsolidatorOptions,
} from './bot-auto-consolidator.service.js';
import { createBotAutoConsolidator } from './bot-auto-consolidator.service.js';
import {
    buildDetachedWakeupPrompt,
    buildInteractiveAutoRecallCommand,
    buildInteractiveBotContextBody,
    buildInteractiveFirstTurnCommand,
    isLeadingCliSlashCommand,
} from './bot-context.service.js';
import { botMemoryDreamService } from './bot-memory-dream.service.js';
import type { BotMemoryManager } from './bot-memory-manager.service.js';
import { botMemoryManager } from './bot-memory-manager.service.js';
import type { BotRunLease, BotRunRegistry } from './bot-run-registry.service.js';
import { botRunRegistry } from './bot-run-registry.service.js';
import { createBotTitleGenerator } from './bot-title-generator.service.js';
import { shutdownBotTelemetry } from './bot-telemetry.service.js';
import { botWorkspaceStore } from './bot-workspace.store.js';
import { createBotWorkspaceWatcher } from './bot-workspace-watcher.service.js';
import { buildBotSessionMcpServer } from './bots-mcp-forward.js';
import { createBotMcpRouter } from './bots-mcp.routes.js';
import { botsService, setBotActivationHook } from './bots.service.js';

const IM_MAX_PERMISSION_CEILING = 'acceptEdits';
const EPISODE_PRUNE_INITIAL_DELAY_MS = 30_000;
const EPISODE_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const EPISODE_RETENTION_DAYS = 30;

const PERMISSION_MODE_RANK: Readonly<Record<string, number>> = {
    plan: -1,
    default: 0,
    acceptEdits: 1,
    auto: 2,
    bypassPermissions: 3,
};

function resolveAgendaCheckPermissionMode(provider: LLMProvider): string {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
    return capabilities.permissionModes.includes('plan') ? 'plan' : 'default';
}

const ENVELOPE_INTERACTIVE_PROVIDERS: ReadonlySet<LLMProvider> = new Set([
    'zcode',
]);

const NATIVE_SYSTEM_PROMPT_PROVIDERS: ReadonlySet<LLMProvider> = new Set([
    'claude',
    'codex',
    'opencode',
    'antigravity',
]);

const SEGMENT_PREFIXED_CLEAR_PROVIDERS: ReadonlySet<LLMProvider> = new Set([
    'codex',
    'antigravity',
]);

const FIRST_TURN_TITLE_MAX_CHARS = 40;

function deriveBotFirstTurnSessionTitle(userPrompt: string): string | null {
    const firstLine = userPrompt
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? '';
    if (!firstLine) {
        return null;
    }
    const stripped = firstLine.replace(/^[。？！；?!;\s]+/, '');
    const [firstSentence] = (stripped || firstLine).split(/[。？！；?!;]/);
    const title = (firstSentence ?? '').trim().slice(0, FIRST_TURN_TITLE_MAX_CHARS);
    return title || null;
}

function readJobOptionsObject(raw: string): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
        console.warn('[BotsRuntime] Invalid job options, using inherited or default settings.');
    } catch {
        console.warn('[BotsRuntime] Invalid job options JSON, using inherited or default settings.');
    }
    return {};
}

/**
 * Resolves the effective permission mode for an interactive (human-in-the-loop) turn:
 * honours the composer's requested mode whenever the provider supports it, falling back
 * to the Bot's configured default only when no valid mode was requested.
 */
function resolveInteractivePermissionMode(
    provider: LLMProvider,
    candidate: string | null | undefined,
    fallbackMode: string,
): string {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
    const trimmed = candidate?.trim();
    if (trimmed && capabilities.permissionModes.includes(trimmed)) {
        return trimmed;
    }
    return capabilities.permissionModes.includes(fallbackMode)
        ? fallbackMode
        : 'default';
}

/**
 * Clamps a candidate permission mode against the Bot's configured ceiling so
 * unattended runs (scheduled jobs, execution callbacks, and automatic rotations)
 * can never implicitly elevate to `bypassPermissions`.
 */
function clampPermissionModeToBotCeiling(
    provider: LLMProvider,
    candidate: string | null | undefined,
    botCeiling: string,
): string {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
    const normalizedCeiling = capabilities.permissionModes.includes(botCeiling)
        ? botCeiling
        : 'default';
    const trimmed = candidate?.trim();
    if (!trimmed || !capabilities.permissionModes.includes(trimmed)) {
        return normalizedCeiling;
    }

    const candidateRank = PERMISSION_MODE_RANK[trimmed];
    const ceilingRank = PERMISSION_MODE_RANK[normalizedCeiling];
    if (candidateRank !== undefined && ceilingRank !== undefined) {
        return candidateRank > ceilingRank ? normalizedCeiling : trimmed;
    }

    if (trimmed === 'bypassPermissions' && normalizedCeiling !== 'bypassPermissions') {
        return normalizedCeiling;
    }
    return trimmed;
}

/**
 * Resolves the effective remote permission ceiling for IM turns by capping the
 * connection's remote ceiling at `acceptEdits` and intersecting it with the
 * Bot's configured permission mode. Guarantees IM can never elevate to
 * `bypassPermissions` or `auto`, and never promotes `plan` up to `acceptEdits`.
 *
 * Consumers: `bots-runtime.service.ts` and `server/modules/im-channels/im-conversation-router.service.ts`.
 */
export function resolveImPermissionCeiling(
    botPermissionMode: string,
    requestedCeiling?: string | null,
): string {
    const maxRank = PERMISSION_MODE_RANK[IM_MAX_PERMISSION_CEILING];
    const requestedRank = requestedCeiling ? PERMISSION_MODE_RANK[requestedCeiling] : undefined;
    const cappedRequest =
        requestedCeiling && requestedRank !== undefined && requestedRank <= maxRank
            ? requestedCeiling
            : IM_MAX_PERMISSION_CEILING;
    const cappedRank = PERMISSION_MODE_RANK[cappedRequest];
    const botRank = PERMISSION_MODE_RANK[botPermissionMode];
    // Fail closed for unknown Bot permission modes instead of promoting them.
    const safeBotMode = botRank !== undefined ? botPermissionMode : 'default';
    const safeBotRank = PERMISSION_MODE_RANK[safeBotMode];
    return safeBotRank < cappedRank ? safeBotMode : cappedRequest;
}

function verifyBotActiveForRun(botId: string): { allowed: true; bot: BotRecord } | { allowed: false; reason: string; code?: 'PROVIDER_RETIRED' } {
    const bot = botsService.getBotById(botId);
    if (!bot) {
        return { allowed: false, reason: 'Target Bot no longer exists.' };
    }
    if (bot.status !== 'active') {
        return { allowed: false, reason: `Bot "${bot.name}" is ${bot.status} and cannot start new runs.` };
    }
    if (isRetiredProvider(bot.defaultProvider)) {
        return { allowed: false, code: 'PROVIDER_RETIRED', reason: PROVIDER_RETIRED_MESSAGE };
    }
    const project = projectsDb.getProjectPath(bot.projectPath);
    if (!project || project.isArchived) {
        return { allowed: false, reason: `Project for Bot "${bot.name}" is archived or missing.` };
    }
    if (isProjectForceDeleting(bot.projectPath)) {
        return { allowed: false, reason: `Project for Bot "${bot.name}" is being permanently deleted.` };
    }
    return { allowed: true, bot };
}

export type BotsRuntimeDependencies = {
    isSessionBusy: (sessionId: string) => boolean;
    abortSessionRun: (provider: LLMProvider, sessionId: string) => Promise<boolean>;
    isWorkerSession?: (sessionId: string) => boolean;
    authService?: BotAuthService;
    runRegistry?: BotRunRegistry;
    memoryManager?: BotMemoryManager;
    autoConsolidator?: BotAutoConsolidator;
    dreamService?: BotMemoryDreamService;
    titleGenerator?: BotTitleGenerator | null;
    workspaceWatcher?: BotWorkspaceWatcher;
    watcherOptions?: {
        debounceMs?: number;
        onBroadcast?: (botId: string, reason: string) => void;
    };
    consolidatorOptions?: Omit<BotAutoConsolidatorOptions, 'runRegistry' | 'memoryManager' | 'isSessionBusy'>;
    apiUrl?: string;
    /** Injectable session creator for fail-closed AC-4 regression tests. */
    createAppSession?: (
        provider: LLMProvider,
        projectPath: string,
        initialPrompt: string,
        options?: { sessionId?: string | null },
    ) => { sessionId: string };
    /** Injectable post-create binder override for fail-closed AC-4 regression tests. */
    bindCreatedBotSession?: (input: {
        sessionId: string;
        botId: string;
        sessionName: string;
        model: string | null;
        effort: string | null;
        permissionMode: string;
    }) => void;
};

export type CreateVerifiedBotSessionInput = {
    botId: string;
    /** Optional caller-allocated session ID for durable creation-intent recovery (e.g. IM channels). */
    sessionId?: string;
    provider?: LLMProvider;
    model?: string | null;
    effort?: string | null;
    permissionMode?: string;
    permissionCeiling?: string;
    sessionName?: string;
    initialPrompt?: string;
};

export type BotsRuntime = {
    mcpRouter: express.Router;
    authService: BotAuthService;
    runRegistry: BotRunRegistry;
    memoryManager: BotMemoryManager;
    autoConsolidator: BotAutoConsolidator;
    dreamService: BotMemoryDreamService;
    prepareSessionTurn: BotSessionTurnHook;
    createVerifiedBotSession(input: CreateVerifiedBotSessionInput): { sessionId: string; provider: LLMProvider };
    scheduledJobBotHook: ScheduledJobBotHook;
    setImNoticeSender(sender: BotAgendaImNoticeSender | null): void;
    onScheduledJobRotated(event: ScheduledJobRotationEvent): Promise<void>;
    onBotDeactivated(
        botId: string,
        reason: 'archived' | 'deleted' | 'project_archived' | 'project_force_deleted',
    ): Promise<void>;
    onSessionInvalidated(
        sessionId: string,
        reason: 'cleared' | 'archived' | 'deleted',
    ): void;
    isSessionBotBusy(sessionId: string): boolean;
    startup(): Promise<void>;
    shutdown(): void;
};

/**
 * Creates the Bot runtime facade wired at the server composition root (`server/index.ts`).
 */
export function createBotsRuntime(dependencies: BotsRuntimeDependencies): BotsRuntime {
    const authService = dependencies.authService ?? botAuthService;
    const runRegistry = dependencies.runRegistry ?? botRunRegistry;
    const memoryManager = dependencies.memoryManager ?? botMemoryManager;
    const autoConsolidator = dependencies.autoConsolidator ?? createBotAutoConsolidator({
        ...dependencies.consolidatorOptions,
        runRegistry,
        memoryManager,
        isSessionBusy: dependencies.isSessionBusy,
    });
    const dreamService = dependencies.dreamService ?? botMemoryDreamService;
    const titleGenerator = dependencies.titleGenerator === undefined
        ? createBotTitleGenerator()
        : dependencies.titleGenerator;
    const deferredWarmSnapshotSessions = new Set<string>();
    const sessionInjectedMemoryKeys = new Map<string, Set<string>>();
    const getOrCreateSessionInjectedKeys = (sessionId: string): Set<string> => {
        let existing = sessionInjectedMemoryKeys.get(sessionId);
        if (!existing) {
            if (sessionInjectedMemoryKeys.size >= 512) {
                const oldestSession = sessionInjectedMemoryKeys.keys().next().value;
                if (oldestSession !== undefined) {
                    sessionInjectedMemoryKeys.delete(oldestSession);
                }
            }
            existing = new Set<string>();
            sessionInjectedMemoryKeys.set(sessionId, existing);
        }
        return existing;
    };
    let disposed = false;
    const emitBotsChanged = dependencies.watcherOptions?.onBroadcast
        ?? ((botId: string, reason: string) => {
            broadcastBotsChanged(botId, reason);
        });
    const workspaceWatcher = dependencies.workspaceWatcher ?? createBotWorkspaceWatcher({
        debounceMs: dependencies.watcherOptions?.debounceMs,
        onChanged: (botId, reason) => {
            if (disposed) {
                return;
            }
            if (reason === 'workspace_file:.bot/MEMORY.md') {
                void memoryManager.reconcileWorkspaceMemoryFile(botId, { consumeNotification: true })
                    .then((reconciled) => {
                        if (disposed) {
                            memoryManager.close(botId);
                            return;
                        }
                        if (reconciled.changed) {
                            emitBotsChanged(botId, reason);
                        }
                    })
                    .catch((error: unknown) => {
                        if (disposed) {
                            memoryManager.close(botId);
                            return;
                        }
                        console.warn('[BotsRuntime] Failed to reconcile workspace .bot/MEMORY.md edit:', {
                            botId,
                            error: error instanceof Error ? error.message : String(error),
                        });
                        emitBotsChanged(botId, reason);
                    });
                return;
            }
            emitBotsChanged(botId, reason);
        },
    });
    const activationHook = (bot: BotRecord): void => {
        workspaceWatcher.watchBot(bot.botId, bot.projectPath);
    };
    setBotActivationHook(activationHook);
    const unsubscribeLeaseExpired = runRegistry.onLeaseExpired((run, reason) => {
        if (disposed) {
            return;
        }
        console.error('[BotsRuntime] Revoking token and aborting session for expired Bot lease:', {
            botId: run.botId,
            sessionId: run.sessionId,
            reason,
        });
        if (run.sessionId) {
            authService.revokeSessionToken(run.sessionId);
            const sessionRow = sessionsDb.getSessionById(run.sessionId);
            if (sessionRow) {
                void dependencies.abortSessionRun(sessionRow.provider as LLMProvider, run.sessionId)
                    .catch((error: unknown) => {
                        console.warn('[BotsRuntime] Failed to abort expired Bot lease session:', {
                            botId: run.botId,
                            sessionId: run.sessionId,
                            error: error instanceof Error ? error.message : String(error),
                        });
                    });
            }
        }
    });
    const isWorkerSession = dependencies.isWorkerSession
        ?? ((sessionId: string) => executionsDb.getTaskByWorkerSessionId(sessionId) !== null);
    const createAppSession = dependencies.createAppSession
        ?? ((provider: LLMProvider, projectPath: string, initialPrompt: string, options?: { sessionId?: string | null }) => (
            sessionsService.createAppSession(provider, projectPath, initialPrompt, options)
        ));
    const bindCreatedBotSession = dependencies.bindCreatedBotSession
        ?? ((input) => {
            sessionsService.renameSessionById(input.sessionId, input.sessionName);
            sessionsDb.setSessionBotId(input.sessionId, input.botId);
            if (input.model) {
                sessionsDb.setSessionModel(input.sessionId, input.model);
            }
            if (input.effort) {
                sessionsDb.setSessionEffort(input.sessionId, input.effort);
            }
            sessionsDb.setSessionPermissionMode(input.sessionId, input.permissionMode);
        });

    const mcpRouter = createBotMcpRouter({
        isSessionBusy: dependencies.isSessionBusy,
        isWorkerSession,
        authService,
        memoryManager,
    });

    const prepareSessionTurn: BotSessionTurnHook = async (
        input: BotSessionTurnInput,
    ): Promise<BotSessionTurnPreparation> => {
        if (isRetiredProvider(input.provider)) {
            return { allowed: false, busy: false, code: 'PROVIDER_RETIRED', error: PROVIDER_RETIRED_MESSAGE };
        }
        const verification = verifyBotActiveForRun(input.botId);
        if (!verification.allowed) {
            return {
                allowed: false,
                busy: false,
                code: verification.code ?? 'BOT_INACTIVE',
                error: verification.reason,
            };
        }

        const { bot } = verification;
        // Ensure workspace file watcher tracks this active Bot workspace.
        workspaceWatcher.watchBot(bot.botId, bot.projectPath);
        // Synchronously yield any in-flight background consolidation (preserving other sessions'
        // pending idle timers on the same Bot) so foreground turns acquire the lock in <1ms.
        autoConsolidator.preempt(bot.botId, input.sessionId);
        dreamService.preempt(bot.botId);
        dreamService.noteBotActivity(bot.botId);

        let ownedLease: BotRunLease | null = null;
        if (input.existingBotRunToken) {
            const activeRun = runRegistry.getActiveRun(bot.botId);
            if (
                !activeRun
                || activeRun.runToken !== input.existingBotRunToken
                || (activeRun.sessionId && activeRun.sessionId !== input.sessionId)
            ) {
                return {
                    allowed: false,
                    busy: true,
                    code: 'BOT_RUN_IN_PROGRESS',
                    error: '该 Bot 正在另一会话运行，请等待当前回合结束。',
                };
            }
        } else {
            ownedLease = runRegistry.tryAcquire(bot.botId, {
                sessionId: input.sessionId,
                source: input.source,
            });
            if (!ownedLease) {
                return {
                    allowed: false,
                    busy: true,
                    code: 'BOT_RUN_IN_PROGRESS',
                    error: '该 Bot 正在另一会话运行，请等待当前回合结束。',
                };
            }
        }

        try {
            const sessionMcpServers: SessionDynamicMcpServer[] = [];
            if (!isWorkerSession(input.sessionId)) {
                const issued = authService.issueSessionToken(bot.botId, input.sessionId, input.mcpOwner ?? input.userId ?? undefined);
                sessionMcpServers.push(buildBotSessionMcpServer({
                    token: issued.token,
                    apiUrl: dependencies.apiUrl,
                }));
            }

            let command = input.command;
            // Claude (`systemPrompt.append`), Codex (`developerInstructions`), Antigravity
            // (ACP `_meta.antigravity.systemPrompt.append`) and OpenCode
            // (a session instruction entry) carry a
            // session-frozen L0 snapshot stored on `sessions.bot_l0_snapshot` on first use
            // so later Bot L0 edits only take effect on new sessions or after `/clear`
            // (preserving resident compatibility keys and the §4.2 snapshot contract).
            let botSystemPrompt: string | undefined;
            let shouldFreezeL0Snapshot = false;
            if (NATIVE_SYSTEM_PROMPT_PROVIDERS.has(input.provider)) {
                const sessionRow = sessionsDb.getSessionById(input.sessionId);
                const frozenSnapshot = sessionRow?.bot_l0_snapshot?.trim() || null;
                if (frozenSnapshot) {
                    botSystemPrompt = frozenSnapshot;
                } else {
                    botSystemPrompt = buildInteractiveBotContextBody(bot);
                    shouldFreezeL0Snapshot = true;
                }
            }

            const wasDeferredWarmTurn = deferredWarmSnapshotSessions.has(input.sessionId);
            const isInteractiveLike = input.source === 'interactive' || input.source === 'im';
            const allowLeadingSlashBypass = input.source === 'interactive'
                || (input.source === 'im' && input.allowSlashPassthrough === true);
            const isLeadingSlash = allowLeadingSlashBypass && isLeadingCliSlashCommand(input.command);
            const injectedMemoryKeys = isInteractiveLike
                ? getOrCreateSessionInjectedKeys(input.sessionId)
                : undefined;
            const memoryKeysBeforeTurn = injectedMemoryKeys ? new Set(injectedMemoryKeys) : null;
            let builtFirstTurnWarmSnapshot = false;
            let performedAsyncContextAssembly = false;
            // Autonomous agenda checks share the scheduled source but own a dedicated read-only session.
            const isAgendaCheckSession = input.source === 'scheduled' && Boolean(getConnection()
                .prepare('SELECT 1 FROM bot_agenda_settings WHERE bot_id = ? AND check_session_id = ?')
                .get(bot.botId, input.sessionId));
            const isScheduledJob = input.source === 'scheduled' && !isAgendaCheckSession;
            if (input.source === 'scheduled' || input.source === 'callback') {
                const latestL0Body = buildInteractiveBotContextBody(bot);
                const includePersonaBody = ENVELOPE_INTERACTIVE_PROVIDERS.has(input.provider)
                    || !botSystemPrompt
                    || botSystemPrompt !== latestL0Body;
                command = await buildDetachedWakeupPrompt(bot, input.command, memoryManager, {
                    includePersonaBody,
                });
                performedAsyncContextAssembly = true;
            } else if (
                (!input.providerSessionId || wasDeferredWarmTurn)
                && ENVELOPE_INTERACTIVE_PROVIDERS.has(input.provider)
            ) {
                command = await buildInteractiveFirstTurnCommand(bot, input.command, {
                    includeL0Guidance: true,
                    memoryManager,
                    injectedMemoryKeys,
                    allowLeadingSlashBypass,
                });
                performedAsyncContextAssembly = true;
                if (isLeadingSlash) {
                    deferredWarmSnapshotSessions.add(input.sessionId);
                } else {
                    deferredWarmSnapshotSessions.delete(input.sessionId);
                    builtFirstTurnWarmSnapshot = true;
                }
            } else if (
                ((!input.providerSessionId && shouldFreezeL0Snapshot) || wasDeferredWarmTurn)
                && NATIVE_SYSTEM_PROMPT_PROVIDERS.has(input.provider)
            ) {
                command = await buildInteractiveFirstTurnCommand(bot, input.command, {
                    includeL0Guidance: false,
                    memoryManager,
                    injectedMemoryKeys,
                    allowLeadingSlashBypass,
                });
                performedAsyncContextAssembly = true;
                if (isLeadingSlash) {
                    deferredWarmSnapshotSessions.add(input.sessionId);
                } else {
                    deferredWarmSnapshotSessions.delete(input.sessionId);
                    builtFirstTurnWarmSnapshot = true;
                }
            } else if (isInteractiveLike) {
                command = await buildInteractiveAutoRecallCommand(bot, input.command, {
                    memoryManager,
                    injectedMemoryKeys,
                    allowLeadingSlashBypass,
                });
                performedAsyncContextAssembly = true;
            }

            if (performedAsyncContextAssembly) {
                // Re-verify Bot/project status after async memory assembly so an archive or
                // project deletion during recall aborts cleanly before engine takeover.
                const postWakeupVerification = verifyBotActiveForRun(input.botId);
                if (!postWakeupVerification.allowed) {
                    authService.revokeSessionToken(input.sessionId);
                    ownedLease?.release();
                    return {
                        allowed: false,
                        busy: false,
                        code: postWakeupVerification.code ?? 'BOT_INACTIVE',
                        error: postWakeupVerification.reason,
                    };
                }
            }

            if (shouldFreezeL0Snapshot && botSystemPrompt) {
                sessionsDb.setSessionBotL0Snapshot(input.sessionId, botSystemPrompt);
            }

            // Seed an untitled Bot session from the user's real first prompt before envelope
            // wrapping so sidebar rows distinguish conversations and never stay stuck on a placeholder,
            // then asynchronously refine the title via the Bot consolidation model (effort=low) with
            // silent fallback to the seeded title on failure.
            if (isInteractiveLike && (!input.providerSessionId || wasDeferredWarmTurn) && !isLeadingSlash) {
                const currentSession = sessionsDb.getSessionById(input.sessionId);
                const existingTitle = currentSession?.custom_name?.trim() ?? '';
                if (currentSession && currentSession.name_locked === 0) {
                    if (isPlaceholderSessionTitle(existingTitle)) {
                        const derivedTitle = deriveBotFirstTurnSessionTitle(input.command);
                        if (derivedTitle && sessionsDb.applySessionTitle({
                            sessionId: input.sessionId,
                            name: derivedTitle,
                            source: 'content',
                            caller: 'bot-seed-title',
                            requireActive: true,
                            expectedBotId: bot.botId,
                        }).textChanged) {
                            void broadcastSessionUpserted(input.sessionId, { metadataOnly: true }).catch((error: unknown) => {
                                console.warn('[BotsRuntime] Failed to broadcast seeded Bot session title:', error);
                            });
                        }
                    }
                    titleGenerator?.scheduleTitleGeneration({
                        sessionId: input.sessionId,
                        bot,
                        userPrompt: input.command,
                    });
                }
            }

            // Interactive turns honour the user's live composer selection directly so switching
            // to bypassPermissions in the UI takes effect immediately; IM turns are always
            // capped at `acceptEdits` via `resolveImPermissionCeiling`; autonomous agenda checks
            // are unconditionally forced to read-only; other unattended wakeups stay clamped to
            // the Bot's ceiling.
            let effectivePermissionMode: string;
            if (isAgendaCheckSession) {
                effectivePermissionMode = resolveAgendaCheckPermissionMode(input.provider);
                sessionsDb.setSessionPermissionMode(input.sessionId, effectivePermissionMode);
            } else if (input.source === 'interactive') {
                effectivePermissionMode = resolveInteractivePermissionMode(input.provider, input.permissionMode, bot.permissionMode);
            } else if (input.source === 'im') {
                const imCeiling = resolveImPermissionCeiling(bot.permissionMode, input.permissionCeiling);
                effectivePermissionMode = clampPermissionModeToBotCeiling(
                    input.provider,
                    input.permissionMode ?? imCeiling,
                    imCeiling,
                );
            } else {
                effectivePermissionMode = clampPermissionModeToBotCeiling(
                    input.provider,
                    input.permissionMode,
                    bot.permissionMode,
                );
            }

            const notices = isInteractiveLike && !isLeadingSlash && !isWorkerSession(input.sessionId)
                ? botsDb.pendingProfileNotices(bot.botId, input.sessionId)
                : [];
            if (notices.length) {
                const ids = notices.map(({ proposalId }) => proposalId).join(', ');
                const receipt = `The user confirmed and applied profile proposal(s) ${ids}. Do not ask again. Read the current .bot/AGENTS.md for the latest persona and rules.`;
                // Preserve the existing context envelope and the original user message.
                command = command === input.command
                    ? wrapWithBotContextEnvelope({
                        botId: bot.botId, botName: bot.name, mode: 'interactive',
                        contextBody: receipt, userPrompt: input.command,
                    })
                    : command.replace('\n', `\n${receipt}\n`);
            }

            if (input.userId && input.source === 'interactive') {
                touchBotAgendaNotifyUser(bot.botId, input.userId);
            }
            const activeToken = ownedLease?.runToken ?? input.existingBotRunToken ?? null;
            return {
                allowed: true,
                command,
                ...(botSystemPrompt ? { botSystemPrompt } : {}),
                sessionMcpServers,
                permissionMode: effectivePermissionMode,
                heartbeat: () => {
                    if (ownedLease) {
                        ownedLease.heartbeat();
                    } else if (activeToken) {
                        runRegistry.heartbeat(bot.botId, activeToken);
                    }
                },
                release(outcome) {
                    ownedLease?.release();
                    if (!outcome?.successful && outcome?.userInputPersisted === false) {
                        if (injectedMemoryKeys && memoryKeysBeforeTurn) {
                            for (const key of [...injectedMemoryKeys]) {
                                if (!memoryKeysBeforeTurn.has(key)) {
                                    injectedMemoryKeys.delete(key);
                                }
                            }
                        }
                        if (builtFirstTurnWarmSnapshot) {
                            deferredWarmSnapshotSessions.add(input.sessionId);
                        }
                    }
                    if (outcome?.successful && notices.length) {
                        try {
                            for (const { proposalId } of notices) {
                                botsDb.markProfileNotified(bot.botId, proposalId);
                            }
                        } catch (error) {
                            console.warn('[BotsRuntime] Failed to acknowledge profile receipt, will retry next turn:', error);
                        }
                    }
                    if (isScheduledJob && outcome?.successful) {
                        autoConsolidator.scheduleIdleConsolidation(bot.botId, input.sessionId);
                    }
                    if (isInteractiveLike) {
                        if (outcome?.compacted === true) {
                            sessionInjectedMemoryKeys.delete(input.sessionId);
                            void autoConsolidator.triggerImmediate(bot.botId, input.sessionId, 'compact', {
                                rescheduleOnDefer: true,
                            });
                        } else {
                            autoConsolidator.scheduleIdleConsolidation(bot.botId, input.sessionId);
                        }
                    }
                },
            };
        } catch (error) {
            ownedLease?.release();
            throw error;
        }
    };

    const createVerifiedBotSession = (
        input: CreateVerifiedBotSessionInput,
    ): { sessionId: string; provider: LLMProvider } => {
        const verification = verifyBotActiveForRun(input.botId);
        if (!verification.allowed) {
            throw new AppError(verification.reason, {
                code: verification.code ?? 'BOT_INACTIVE',
                statusCode: verification.code ? 410 : 403,
            });
        }

        const { bot } = verification;
        const provider = input.provider ?? bot.defaultProvider;
        assertProviderNotRetired(provider);
        const resolvedModel = input.model !== undefined ? input.model : (bot.defaultModel ?? null);
        const resolvedEffort = input.effort !== undefined ? input.effort : (bot.defaultEffort ?? null);
        const effectiveCeiling = input.permissionCeiling
            ? resolveImPermissionCeiling(bot.permissionMode, input.permissionCeiling)
            : bot.permissionMode;
        const resolvedPermissionMode = clampPermissionModeToBotCeiling(
            provider,
            input.permissionMode ?? effectiveCeiling,
            effectiveCeiling,
        );
        const sessionName = input.sessionName?.trim() || `${bot.name}`;
        const initialPrompt = input.initialPrompt ?? '';

        let createdSessionId: string | null = null;
        try {
            const created = createAppSession(provider, bot.projectPath, initialPrompt, {
                sessionId: input.sessionId ?? null,
            });
            createdSessionId = created.sessionId;

            bindCreatedBotSession({
                sessionId: createdSessionId,
                botId: bot.botId,
                sessionName,
                model: resolvedModel,
                effort: resolvedEffort,
                permissionMode: resolvedPermissionMode,
            });

            const verified = sessionsDb.getSessionById(createdSessionId);
            if (!verified || verified.bot_id !== bot.botId) {
                throw new AppError(
                    `Bot session initialization failed: session "${createdSessionId}" is not bound to Bot "${bot.botId}".`,
                    {
                        code: 'BOT_SESSION_INIT_FAILED',
                        statusCode: 500,
                    },
                );
            }

            return { sessionId: createdSessionId, provider };
        } catch (error) {
            if (createdSessionId) {
                try {
                    sessionsDb.deleteSessionById(createdSessionId);
                } catch (cleanupError) {
                    console.warn('[BotsRuntime] Failed to clean up residual Bot session after init failure:', cleanupError);
                }
            }
            throw error;
        }
    };

    let imNoticeSender: BotAgendaImNoticeSender | null = null;

    const scheduledJobBotHook: ScheduledJobBotHook = {
        pollAgendaChecks(runtime) {
            void pollAgendaChecks({
                registry: runRegistry,
                isBotAllowed: (id) => verifyBotActiveForRun(id).allowed,
                preemptConsolidation: (botId) => {
                    autoConsolidator.preempt(botId, null);
                    dreamService.preempt(botId);
                },
                onCheckSessionRotated: (previousSessionId) => {
                    authService.revokeSessionToken(previousSessionId);
                },
                abortSessionRun: dependencies.abortSessionRun,
                runtime,
                ...(imNoticeSender ? { deliverImNotice: imNoticeSender } : {}),
                createCheckSession: (botId, previousSessionId, targetEngine) => {
                    const currentBot = botsService.getBotById(botId);
                    const prev = previousSessionId ? sessionsDb.getSessionById(previousSessionId) : null;
                    const provider = targetEngine?.provider ?? currentBot?.defaultProvider ?? 'claude';
                    const model = targetEngine
                        ? targetEngine.model
                        : (prev?.model ?? currentBot?.defaultModel ?? null);
                    const effort = targetEngine
                        ? targetEngine.effort
                        : (prev?.effort ?? currentBot?.defaultEffort ?? null);
                    return createVerifiedBotSession({
                        botId,
                        provider,
                        model,
                        effort,
                        permissionMode: resolveAgendaCheckPermissionMode(provider),
                        sessionName: `${currentBot?.name ?? 'Bot'} · 自动复查`,
                    });
                },
                createActionSession: (botId, item) => {
                    const currentBot = botsService.getBotById(botId);
                    if (!currentBot || currentBot.status !== 'active') {
                        throw new AppError('当前 Bot 不存在或已归档。', {
                            code: 'BOT_INACTIVE',
                            statusCode: 403,
                        });
                    }
                    const cleanTitle = item.title.replace(/\s+/g, ' ').trim();
                    const shortTitle = cleanTitle.length > 36 ? `${cleanTitle.slice(0, 35)}…` : cleanTitle;
                    const created = createVerifiedBotSession({
                        botId,
                        provider: currentBot.defaultProvider,
                        model: currentBot.defaultModel,
                        effort: currentBot.defaultEffort,
                        permissionMode: currentBot.permissionMode,
                        sessionName: `[自动推进] ${shortTitle}`,
                    });
                    void broadcastSessionUpserted(created.sessionId, { metadataOnly: true }).catch((error: unknown) => {
                        console.warn('[BotsRuntime] Failed to broadcast autonomous action session:', error);
                    });
                    return created;
                },
            }).catch((error: unknown) => {
                console.error('[BotAgenda] Autonomous check polling failed:', error);
            });
            void dreamService.pollScheduledDreams().catch((error: unknown) => {
                console.error('[BotDream] Scheduled dreaming polling failed:', error);
            });
        },
        verifyBotRunAllowed(botId: string): ScheduledJobBotAuthorizationResult {
            const verification = verifyBotActiveForRun(botId);
            if (!verification.allowed) {
                return { allowed: false, reason: verification.reason };
            }
            return { allowed: true };
        },

        tryAcquireBotRun(botId: string, sessionId: string) {
            autoConsolidator.preempt(botId, null);
            dreamService.preempt(botId);
            dreamService.noteBotActivity(botId);
            return runRegistry.tryAcquire(botId, {
                sessionId,
                source: 'scheduled',
            });
        },

        createBoundBotSession(input: {
            botId: string;
            job: ScheduledJobRow;
            previousSessionId: string | null;
            sessionName: string;
        }): { sessionId: string } {
            const verification = verifyBotActiveForRun(input.botId);
            if (!verification.allowed) {
                throw new AppError(verification.reason, {
                    code: verification.code ?? 'BOT_INACTIVE',
                    statusCode: verification.code ? 410 : 403,
                });
            }

            const { bot } = verification;
            const provider = input.job.provider as LLMProvider;
            const jobOptions = readJobOptionsObject(input.job.options);

            const previousSession = input.previousSessionId
                ? sessionsDb.getSessionById(input.previousSessionId)
                : null;
            let lastRunSession: ReturnType<typeof sessionsDb.getSessionById> = null;
            if (!previousSession) {
                for (const previousRun of scheduledJobsDb.listRuns(input.job.id, 10)) {
                    if (!previousRun.session_id) {
                        continue;
                    }
                    const candidate = sessionsDb.getSessionById(previousRun.session_id);
                    if (candidate && candidate.provider === input.job.provider) {
                        lastRunSession = candidate;
                        break;
                    }
                }
            }

            const inheritedSession = previousSession ?? lastRunSession;
            const resolvedModel = readOptionalString(jobOptions.model)?.trim()
                || inheritedSession?.model
                || bot.defaultModel
                || null;
            const resolvedEffort = readOptionalString(jobOptions.effort)?.trim()
                || inheritedSession?.effort
                || bot.defaultEffort
                || null;
            const requestedPermissionMode = readOptionalString(jobOptions.permissionMode)?.trim()
                || inheritedSession?.permission_mode
                || bot.permissionMode;
            const resolvedPermissionMode = clampPermissionModeToBotCeiling(
                provider,
                requestedPermissionMode,
                bot.permissionMode,
            );

            const created = createVerifiedBotSession({
                botId: bot.botId,
                provider,
                model: resolvedModel,
                effort: resolvedEffort,
                permissionMode: resolvedPermissionMode,
                sessionName: input.sessionName,
                initialPrompt: input.job.prompt,
            });
            return { sessionId: created.sessionId };
        },
    };

    const onBotDeactivated = async (
        botId: string,
        _reason: 'archived' | 'deleted' | 'project_archived' | 'project_force_deleted',
    ): Promise<void> => {
        workspaceWatcher.unwatchBot(botId);
        autoConsolidator.preempt(botId);
        dreamService.preempt(botId);
        authService.revokeBotTokens(botId);

        const sessionsToAbort = new Map<string, LLMProvider>();
        const activeRun = runRegistry.getActiveRun(botId);
        if (activeRun?.sessionId) {
            const activeSession = sessionsDb.getSessionById(activeRun.sessionId);
            if (activeSession) {
                sessionsToAbort.set(activeSession.session_id, activeSession.provider as LLMProvider);
            }
        }

        for (const session of sessionsDb.getSessionsByBotId(botId, { includeArchived: true })) {
            if (dependencies.isSessionBusy(session.session_id)) {
                sessionsToAbort.set(session.session_id, session.provider as LLMProvider);
            }
        }

        for (const [sessionId, provider] of sessionsToAbort) {
            try {
                await dependencies.abortSessionRun(provider, sessionId);
            } catch (error) {
                console.warn('[BotsRuntime] Failed to abort active Bot session during deactivation:', {
                    botId,
                    sessionId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    };

    const onSessionInvalidated = (
        sessionId: string,
        reason: 'cleared' | 'archived' | 'deleted',
    ): void => {
        deferredWarmSnapshotSessions.delete(sessionId);
        sessionInjectedMemoryKeys.delete(sessionId);
        titleGenerator?.cancel(sessionId);
        authService.revokeSessionToken(sessionId);
        const sessionRow = sessionsDb.getSessionById(sessionId);
        if (reason === 'cleared') {
            sessionsDb.setSessionBotL0Snapshot(sessionId, null);
            if (sessionRow?.bot_id) {
                const provider = sessionRow.provider as LLMProvider;
                if (SEGMENT_PREFIXED_CLEAR_PROVIDERS.has(provider)) {
                    const segments = sessionsDb.getClearedContextSegments(sessionId);
                    const latestSegment = segments[segments.length - 1];
                    if (latestSegment?.providerSessionId) {
                        const earlierIds = segments.slice(0, -1).map((segment) => segment.providerSessionId);
                        autoConsolidator.reanchorClearedSessionCursor(
                            sessionRow.bot_id,
                            sessionId,
                            latestSegment.providerSessionId,
                            earlierIds,
                        );
                    }
                }
                void autoConsolidator.triggerImmediate(sessionRow.bot_id, sessionId, 'clear', {
                    rescheduleOnDefer: true,
                });
            }
            return;
        }
        autoConsolidator.cancelSession(sessionId, sessionRow?.project_path ?? undefined);
    };

    const onScheduledJobRotated = async (event: ScheduledJobRotationEvent): Promise<void> => {
        const botId = event.job.bot_id;
        if (!botId || !event.previousSessionId) {
            return;
        }
        await autoConsolidator.triggerImmediate(botId, event.previousSessionId, 'rotation', {
            allowWhileBotLocked: true,
        });
    };

    const isSessionBotBusy = (sessionId: string): boolean => {
        const session = sessionsDb.getSessionById(sessionId);
        if (!session?.bot_id) {
            return false;
        }
        return runRegistry.isBotRunning(session.bot_id);
    };

    let episodePruneInitialTimer: ReturnType<typeof setTimeout> | null = null;
    let episodePruneInterval: ReturnType<typeof setInterval> | null = null;

    const pruneExpiredEpisodesForActiveBots = async (): Promise<void> => {
        if (disposed) {
            return;
        }
        let activeBots: ReturnType<typeof botsDb.listAll>;
        try {
            activeBots = botsDb.listAll({ includeArchived: false });
        } catch (error) {
            console.warn('[BotsRuntime] Failed to list active bots for episode TTL prune:', {
                error: error instanceof Error ? error.message : String(error),
            });
            return;
        }
        for (const bot of activeBots) {
            if (disposed) {
                return;
            }
            try {
                const { deletedDateKeys } = botWorkspaceStore.pruneExpiredEpisodeFiles(
                    bot.project_path,
                    EPISODE_RETENTION_DAYS,
                );
                if (deletedDateKeys.length > 0) {
                    await memoryManager.syncWorkspaceIndex(bot.bot_id).catch((error: unknown) => {
                        console.warn('[BotsRuntime] Failed to sync index after episode TTL prune:', {
                            botId: bot.bot_id,
                            error: error instanceof Error ? error.message : String(error),
                        });
                    });
                    appendBotActivity(bot.project_path, {
                        botId: bot.bot_id,
                        type: 'archive',
                        status: 'completed',
                        trigger: 'ttl',
                        summary: `自动清理超过 ${EPISODE_RETENTION_DAYS} 天的历史交接（${deletedDateKeys.length} 份）`,
                        details: { deletedDateKeys: deletedDateKeys.slice(0, 20) },
                    });
                }
            } catch (error) {
                console.warn('[BotsRuntime] Episode TTL prune failed for bot:', {
                    botId: bot.bot_id,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    };

    const startup = async (): Promise<void> => {
        workspaceWatcher.syncAllActiveBots();
        if (!episodePruneInitialTimer && !episodePruneInterval) {
            episodePruneInitialTimer = setTimeout(() => {
                episodePruneInitialTimer = null;
                void pruneExpiredEpisodesForActiveBots();
            }, EPISODE_PRUNE_INITIAL_DELAY_MS);
            episodePruneInitialTimer.unref?.();

            episodePruneInterval = setInterval(() => {
                void pruneExpiredEpisodesForActiveBots();
            }, EPISODE_PRUNE_INTERVAL_MS);
            episodePruneInterval.unref?.();
        }
    };

    const shutdown = (): void => {
        disposed = true;
        if (episodePruneInitialTimer) {
            clearTimeout(episodePruneInitialTimer);
            episodePruneInitialTimer = null;
        }
        if (episodePruneInterval) {
            clearInterval(episodePruneInterval);
            episodePruneInterval = null;
        }
        unsubscribeLeaseExpired();
        deferredWarmSnapshotSessions.clear();
        sessionInjectedMemoryKeys.clear();
        setBotActivationHook(null);
        workspaceWatcher.close();
        titleGenerator?.shutdown();
        autoConsolidator.shutdown();
        dreamService.shutdown();
        shutdownBotTelemetry();
        authService.clearAll();
        runRegistry.clearAll();
        memoryManager.close();
    };

    return {
        mcpRouter,
        authService,
        runRegistry,
        memoryManager,
        autoConsolidator,
        dreamService,
        prepareSessionTurn,
        createVerifiedBotSession,
        scheduledJobBotHook,
        setImNoticeSender(sender: BotAgendaImNoticeSender | null) {
            imNoticeSender = sender;
        },
        onScheduledJobRotated,
        onBotDeactivated,
        onSessionInvalidated,
        isSessionBotBusy,
        startup,
        shutdown,
    };
}
