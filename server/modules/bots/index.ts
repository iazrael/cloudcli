// botsService: used by server composition root (project lifecycle hook), future `/api/bots` and `/mcp/bots` routes, and tests.
export {
  BOT_SOUL_PROMPT_MAX_CHARS,
  BOT_WORKING_STATE_MAX_BYTES,
  botsService,
  setBotDeactivationHook,
} from './bots.service.js';
export type {
  BotDeactivationHook,
  CreateBotInput,
  PatchBotWorkingStateInput,
  UpdateBotInput,
} from './bots.service.js';

// botMemoryManager & createBotMemoryManager: used by future `/mcp/bots` & `/api/bots` routes, project force-delete cleanup, and tests.
export { botMemoryManager, createBotMemoryManager } from './bot-memory-manager.service.js';
export type {
  BotMemoryManager,
  InvalidateBotMemoryInput,
  RecallBotMemoryInput,
  RetainBotMemoryInput,
} from './bot-memory-manager.service.js';

// createSqliteFtsMemoryAdapter: used by bot-memory-manager and tests to instantiate isolated FTS5 memory indexes.
export { createSqliteFtsMemoryAdapter } from './sqlite-fts-memory.adapter.js';
