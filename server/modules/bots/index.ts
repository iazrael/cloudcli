// botsService: used by server composition root (project lifecycle hook & startup cleanup drain), `/mcp/bots`, `/api/bots` routes, and tests.
export {
    botsService,
    setBotDeactivationHook,
} from './bots.service.js';

// botWorkspaceStore & path helpers: file-backed AGENTS.md / MEMORY.md / .bot/STATE.md / .bot/episodes sync for exclusive Bot workspaces (used by module tests).
export {
    botWorkspaceStore,
    formatEpisodeDateKey,
    getBotAgentsFilePath,
    getBotConsolidationCursorsPath,
    getBotEpisodeFilePath,
    getBotMemoryFilePath,
    getBotStateFilePath,
} from './bot-workspace.store.js';

// createBotWorkspaceWatcher: debounced workspace Markdown file watcher emitting `bots_changed` (used by runtime and tests).
export { createBotWorkspaceWatcher } from './bot-workspace-watcher.service.js';

// createBotAutoConsolidator: event-driven background consolidator (idle debounce / /clear / scheduled rotation) with foreground preemption (used by runtime and tests).
export { createBotAutoConsolidator } from './bot-auto-consolidator.service.js';

// botMemoryManager & createBotMemoryManager: used by `/mcp/bots`, `/api/bots` routes, project force-delete cleanup, and tests.
export { botMemoryManager, createBotMemoryManager } from './bot-memory-manager.service.js';
export { resolveBotsRootDir } from './bot-storage-paths.js';
export type { BotMemoryManager } from './bot-memory-manager.service.js';

// createSqliteFtsMemoryAdapter: used by bot-memory-manager and tests to instantiate isolated FTS5 memory indexes.
export { createSqliteFtsMemoryAdapter } from './sqlite-fts-memory.adapter.js';

// Workspace Markdown hybrid index (`.bot/index.db`) helpers and provider contracts (used by tests and optional adapter wiring).
export {
    chunkMarkdownDocument,
    createWorkspaceMarkdownIndex,
    getBotKnowledgeDirPath,
    getBotWorkspaceIndexDbPath,
} from './markdown-hybrid-index.service.js';
export type {
    BotEmbeddingProvider,
    BotExternalMemoryProvider,
} from './markdown-hybrid-index.service.js';

// botAuthService & createBotAuthService: per-session opaque Bearer token issuer/revoker for `/mcp/bots` and tests.
export { createBotAuthService } from './bot-auth.service.js';
export type { BotAuthService } from './bot-auth.service.js';

// createBotRunRegistry: per-`botId` single-flight lock & FIFO execution queue for runtime wiring and tests.
export { createBotRunRegistry } from './bot-run-registry.service.js';

// buildDetachedWakeupPrompt: detached wakeup prompt builder verified by auto-consolidator tests.
export { buildDetachedWakeupPrompt } from './bot-context.service.js';

// MCP router & forwarder helpers: used by bots-runtime, CLI bridge, and tests.
export { createBotMcpRouter } from './bots-mcp.routes.js';
// REST router: mounted at `/api/bots` in `server/index.ts` and tested by `tests/bots.routes.test.ts`.
export { botsRoutes, createBotsRouter } from './bots.routes.js';
export {
    BOT_MCP_SERVER_NAME,
    buildBotSessionMcpServer,
    createBotMcpForward,
} from './bots-mcp-forward.js';

// createBotsRuntime: composition root facade wired in `server/index.ts` and integration tests.
export { createBotsRuntime } from './bots-runtime.service.js';
export type { BotsRuntime } from './bots-runtime.service.js';

/**
 * Lazily starts the per-session Bot MCP stdio bridge (`cloudcli bots-mcp`).
 * Used by `server/modules/cli/cli.module.ts`.
 */
export async function startBotsMcp(): Promise<void> {
    await import('./bots-mcp.js');
}
