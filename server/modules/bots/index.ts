// botsService & setBotDeactivationHook: used by `server/index.ts` composition root (project lifecycle hook & deactivation wiring).
export {
    botsService,
    setBotDeactivationHook,
} from './bots.service.js';

// botsRoutes: mounted at `/api/bots` in `server/index.ts`.
export { botsRoutes } from './bots.routes.js';

// createBotsRuntime: composition root facade wired in `server/index.ts`.
export { createBotsRuntime } from './bots-runtime.service.js';
export type { BotsRuntime, CreateVerifiedBotSessionInput } from './bots-runtime.service.js';

/**
 * Lazily starts the per-session Bot MCP stdio bridge (`cloudcli bots-mcp`).
 * Used by `server/modules/cli/cli.module.ts`.
 */
export async function startBotsMcp(): Promise<void> {
    await import('./bots-mcp.js');
}
