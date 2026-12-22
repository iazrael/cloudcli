// botsService: used by server composition root (project lifecycle hook & startup cleanup drain), `/mcp/bots`, `/api/bots` routes, and tests.
export {
    BOT_SOUL_PROMPT_MAX_CHARS,
    BOT_WORKING_STATE_MAX_BYTES,
    botsService,
    setBotDeactivationHook,
} from './bots.service.js';
export type {
    BotDeactivationHook,
    BotListSummary,
    CreateBotInput,
    OpenBotSessionResult,
    PatchBotWorkingStateInput,
    UpdateBotInput,
} from './bots.service.js';

// botWorkspaceStore & path helpers: file-backed AGENTS.md / MEMORY.md / .bot/STATE.md / .bot/episodes sync for exclusive Bot workspaces.
export {
    botWorkspaceStore,
    formatEpisodeDateKey,
    getBotAgentsFilePath,
    getBotEpisodeFilePath,
    getBotEpisodesDirPath,
    getBotMemoryFilePath,
    getBotStateFilePath,
} from './bot-workspace.store.js';

// createBotAutoConsolidator: event-driven background consolidator (idle debounce / /clear / scheduled rotation) with foreground preemption.
export {
    createBotAutoConsolidator,
    DEFAULT_BOT_IDLE_CONSOLIDATION_MS,
    defaultExtractConsolidationPlan,
} from './bot-auto-consolidator.service.js';
export type {
    BotAutoConsolidator,
    BotAutoConsolidatorOptions,
    BotConsolidationContext,
    BotConsolidationExtractor,
    BotConsolidationFact,
    BotConsolidationPlan,
    BotConsolidationResult,
    BotConsolidationTrigger,
} from './bot-auto-consolidator.service.js';

// Local-Agent structured JSON consolidation extractor (Codex auxiliary thread / Claude ephemeral / ZCode & Antigravity one-shot) with rule fallback.
export {
    BOT_CONSOLIDATION_OUTPUT_SCHEMA,
    buildAgentConsolidationPrompts,
    createAgentConsolidationExtractor,
    parseAgentConsolidationOutput,
} from './bot-agent-extractor.service.js';
export type {
    BotAgentPromptRunner,
    CreateAgentConsolidationExtractorOptions,
} from './bot-agent-extractor.service.js';

// botMemoryManager & createBotMemoryManager: used by `/mcp/bots`, future `/api/bots` routes, project force-delete cleanup, and tests.
export { botMemoryManager, createBotMemoryManager } from './bot-memory-manager.service.js';
export { resolveBotsRootDir } from './bot-storage-paths.js';
export type {
    BotMemoryManager,
    InvalidateBotMemoryInput,
    RecallBotMemoryInput,
    RetainBotMemoryInput,
} from './bot-memory-manager.service.js';

// createSqliteFtsMemoryAdapter: used by bot-memory-manager and tests to instantiate isolated FTS5 memory indexes.
export { createSqliteFtsMemoryAdapter } from './sqlite-fts-memory.adapter.js';

// Workspace Markdown hybrid index (`.bot/index.db`), optional embedding providers, and external memory adapter slot.
export {
    chunkMarkdownDocument,
    computeCosineSimilarity,
    createEnvEmbeddingProvider,
    createEnvExternalMemoryProvider,
    createExternalHttpMemoryProvider,
    createOpenAiCompatibleEmbeddingProvider,
    createWorkspaceMarkdownIndex,
    getBotKnowledgeDirPath,
    getBotWorkspaceIndexDbPath,
} from './markdown-hybrid-index.service.js';
export type {
    BotEmbeddingProvider,
    BotExternalMemoryProvider,
    BotWorkspaceMarkdownIndex,
    MarkdownChunk,
    WorkspaceMarkdownIndexSyncResult,
    WorkspaceMarkdownRecallInput,
} from './markdown-hybrid-index.service.js';

// botAuthService & createBotAuthService: per-session opaque Bearer token issuer/revoker for `/mcp/bots` and tests.
export { botAuthService, createBotAuthService } from './bot-auth.service.js';
export type { BotAuthService, IssuedBotSessionToken } from './bot-auth.service.js';

// botRunRegistry & createBotRunRegistry: per-`botId` single-flight lock & FIFO execution queue for runtime wiring and tests.
export { botRunRegistry, createBotRunRegistry } from './bot-run-registry.service.js';
export type { ActiveBotRun, BotRunLease, BotRunRegistry } from './bot-run-registry.service.js';

// Context prompt builders for interactive first turns and detached wakeups (used by bots-runtime and tests).
export {
    buildDetachedWakeupPrompt,
    buildInteractiveBotContextBody,
    buildInteractiveFirstTurnPrompt,
} from './bot-context.service.js';

// MCP router & forwarder helpers: used by bots-runtime, CLI bridge, and Batch 2a tests.
export { createBotMcpRouter } from './bots-mcp.routes.js';
// REST router: mounted at `/api/bots` in `server/index.ts` and tested by `tests/bots.routes.test.ts`.
export { botsRoutes, createBotsRouter } from './bots.routes.js';
export {
    BOT_MCP_SERVER_NAME,
    buildBotSessionMcpServer,
    createBotMcpForward,
    readBotBridgeEnv,
} from './bots-mcp-forward.js';
export type { BotBridgeEnv } from './bots-mcp-forward.js';

// createBotsRuntime: composition root facade wired in `server/index.ts` and integration tests.
export { createBotsRuntime } from './bots-runtime.service.js';
export type { BotsRuntime, BotsRuntimeDependencies } from './bots-runtime.service.js';

/**
 * Lazily starts the per-session Bot MCP stdio bridge (`cloudcli bots-mcp`).
 * Used by `server/modules/cli/cli.module.ts`.
 */
export async function startBotsMcp(): Promise<void> {
    await import('./bots-mcp.js');
}
