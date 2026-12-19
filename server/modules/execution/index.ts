// Execution module barrel: mounted in `server/index.ts` and consumed by session trees / chat takeover hooks.
export { createExecutionModule } from './execution.module.js';
export {
  buildExternalPrincipalKey,
  issueCoordinatorToken,
  resolveMcpCaller,
  revokeCoordinatorToken,
} from './execution-auth.service.js';
export {
  DEFAULT_EXECUTION_SETTINGS,
  getExecutionSettings,
  isProjectAllowedForOrchestration,
  resolveCoordinatorWorkerPermission,
  updateExecutionSettings,
} from './execution-settings.service.js';
export type { ExecutionSettings, WorkerPermissionMode } from './execution-settings.service.js';
export { createExecutionCallbackDispatcher } from './execution-callback-dispatcher.service.js';
export { createExecutionKernel } from './execution-kernel.service.js';
export type { ExecutionCaller, ManualChatLease, TaskSummary, TaskView } from './execution-kernel.service.js';
