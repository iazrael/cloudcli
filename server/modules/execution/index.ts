// server/index.ts mounts execution services and reconciles the managed bridge.
export { createExecutionModule } from './execution.module.js';
export { getExecutionSettings, permissionModeSchema } from './execution-settings.service.js';
export { syncManagedMcpRegistration } from './execution-managed-mcp.service.js';

/**
 * Lazily starts the execution MCP stdio bridge entrypoint, mirroring the
 * scheduled-tasks CLI hook; importing the module runs its stdio loop.
 */
export async function startExecutionMcp(): Promise<void> {
  await import('./execution-mcp.js');
}
