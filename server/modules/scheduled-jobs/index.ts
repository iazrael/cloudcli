// The HTTP surface for recurring scheduled jobs, mounted by the app.
export { default as scheduledJobsRoutes } from './scheduled-jobs.routes.js';

// The token-authenticated endpoint the managed MCP bridge forwards tool calls
// to; mounted by the app next to the browser-use MCP endpoint.
export { default as scheduledJobsMcpRoutes } from './scheduled-jobs-mcp.routes.js';

// The timer that fires them, started and stopped with the server.
// dispatchDueScheduledJobs & executeScheduledJobRun: also consumed by cross-module
// Bot runtime integration tests through this barrel.
export {
    closeScheduledJobDispatcher,
    dispatchDueScheduledJobs,
    executeScheduledJobRun,
    initializeScheduledJobDispatcher,
} from './services/scheduled-job-dispatcher.service.js';

// scheduledJobsService: used by scheduled-jobs routes and cross-module Bot runtime tests.
export { scheduledJobsService } from './services/scheduled-jobs.service.js';

// setScheduledJobRotationHook / setScheduledJobBotHook: the composition root
// registers these so a consumer like the Bot module can enforce single-flight
// locking, pre-run Bot checks (AC-3), and fail-closed atomic session binding (AC-4)
// without this module importing that consumer back.
export {
    setScheduledJobBotHook,
    setScheduledJobRotationHook,
} from './services/scheduled-job-dispatcher.service.js';
export type {
    InitializeScheduledJobDispatcherOptions,
    ScheduledJobBotAuthorizationResult,
    ScheduledJobBotHook,
    ScheduledJobBotRunLease,
    ScheduledJobRotationEvent,
} from './services/scheduled-job-dispatcher.service.js';

// scheduledJobsSettingsService: used by the server entrypoint to reconcile the
// managed MCP registration on startup.
export { scheduledJobsSettingsService } from './services/scheduled-jobs-settings.service.js';

/**
 * Lazily starts the Scheduled Tasks MCP stdio entrypoint. Keeping this import
 * lazy ensures the entrypoint loads environment configuration before its
 * runtime is evaluated.
 */
export async function startScheduledJobsMcp(): Promise<void> {
  await import('./scheduled-jobs-mcp.js');
}
