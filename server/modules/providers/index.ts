export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
// sessionsService: used by Projects (to clean up provider storage during project force-delete)
// and Routes/Websocket to manage session state.
export { sessionsService, setImSessionPlatformLookup, setSessionInvalidationHook } from './services/sessions.service.js';
// getImSessionPlatformLookup: used by the projects sessions fetch service and
// the websocket session-upsert broadcast service to label sessions with their IM origin channel.
export { getImSessionPlatformLookup } from './services/sessions.service.js';
export type { SessionInvalidationHook } from './services/sessions.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';
export { providerTokenUsageService } from './services/provider-token-usage.service.js';

// providerCapabilitiesService: used by the Websocket chat service to resolve
// the active session provider's capabilities.
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';

// sideQuestionsService and MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION: used by
// the Websocket chat service to answer side questions on the live session.
export {
  sideQuestionsService,
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
} from './services/side-questions.service.js';

// runEphemeralAgentPrompt: tool-less single-turn structured prompt runner across
// Coordinator engines (Codex auxiliary thread, Claude ephemeral SDK, ZCode/Antigravity one-shot)
// consumed by background Bot auto-consolidation.
export { runEphemeralAgentPrompt } from './services/ephemeral-structured-prompt.service.js';
export type {
  EphemeralAgentPromptDependencies,
  EphemeralAgentPromptMode,
  EphemeralAgentPromptRequest,
  EphemeralAgentPromptResult,
} from './services/ephemeral-structured-prompt.service.js';

// executeCodexSandboxCommand: the task-continuations worker uses Codex's
// independent command/exec endpoint while keeping the original sandbox.
export { executeCodexSandboxCommand } from './list/codex/codex-runtime.provider.js';
export { listCodexThreadTurns } from './list/codex/codex-app-server.client.js';
// resolveCodexCliLaunchSpec: used by the WebSocket shell service so Codex
// login and interactive shell sessions run the same bundled (or CODEX_CLI_PATH)
// CLI as the provider runtime instead of requiring a global `codex` on PATH.
export { resolveCodexCliLaunchSpec } from './list/codex/codex-cli-path.js';
export type { CodexCliLaunchSpec } from './list/codex/codex-cli-path.js';

// startSessionWorkTracking: used by the server entrypoint to record which
// sessions are working, so a restart can say which ones it interrupted.
export { startSessionWorkTracking } from './services/session-work-tracker.service.js';

// setCodexHostTaskSource and createBackgroundTasksStatusMessage: the server
// entrypoint connects the commands the host runs for a Codex chat
// (`cloudcli_task_run`) to the composer strip, and re-sends the strip when
// one of them starts or ends.
export { setCodexHostTaskSource } from './list/codex/codex-background-work.js';
export { createBackgroundTasksStatusMessage } from './shared/background-work/task-status.js';

// closeCodexResidentSessions: used by the server entrypoint to stop the
// Codex processes that stay alive between rounds.
export { closeCodexResidentSessions } from './list/codex/codex-session-manager.js';

// closeClaudeResidentSessions: used by the server entrypoint to stop the
// Claude processes kept alive between turns or for background work.
export { closeClaudeResidentSessions } from './list/claude/claude-runtime.provider.js';


export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// sessionsAutoArchiveService: used by Server bootstrap and Provider routes to manage
// session auto-archive configuration and background lifecycle.
export {
  sessionsAutoArchiveService,
  type SessionsAutoArchiveSettings,
} from './services/sessions-auto-archive.service.js';

// sessionsStorageCleanupService: used by the server bootstrap to run the
// scheduler and by Provider routes for settings, preview and manual runs.
export { sessionsStorageCleanupService } from './services/sessions-storage-cleanup.service.js';


// shutdownZCodeRuntime: used by the server entrypoint (server/index.ts) to stop
// the shared ZCode app-server subprocess during the shutdown flow.
export { shutdownZCodeRuntime } from './list/zcode/index.js';

// getAntigravityBrainRoots: used by the File Tree composition root as the
// read-only allowlist for workspace-external Antigravity plan documents.
export { getAntigravityBrainRoots } from './list/antigravity/index.js';
// getAntigravitySkillsRoot: used by the Antigravity skills provider and by the
// File Tree composition root as the read-only allowlist for user-level skills.
export { getAntigravitySkillsRoot } from './list/antigravity/index.js';
export { closeAntigravityAcpSessions } from './list/antigravity/index.js';

// getClaudeExternalReadOnlyRoots: used by the File Tree composition root as
// the read-only allowlist for Claude project artifacts referenced from chat.
export { getClaudeExternalReadOnlyRoots } from './list/claude/claude-data-root.js';

// getZcodeExternalReadOnlyRoots: used by the File Tree composition root as the
// read-only allowlist for workspace-external ZCode files (memories, skills,
// AGENTS.md) referenced from chat.
export { getZcodeExternalReadOnlyRoots } from './list/zcode/index.js';

// setSessionWorktreeHomeResolver: used by the server entrypoint to wire the
// Worktrees module's git resolver into the session worktree placement policy
// (injected rather than statically imported to keep the module graph acyclic).
export { setSessionWorktreeHomeResolver } from './shared/sessions/session-worktree-placement.js';

export type {
  AntigravityQuotaData,
  AntigravityQuotaGroup,
  AntigravityQuotaBucket,
} from './list/antigravity/index.js';
