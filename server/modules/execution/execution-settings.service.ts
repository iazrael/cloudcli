/**
 * Persistent settings and permission-boundary checks for unified execution
 * and multi-agent orchestration. Stored in `app_config` under one JSON key.
 *
 * Consumers: execution kernel, execution routes, and coordinator MCP injection.
 */

import { z } from 'zod';

import { appConfigDb } from '@/modules/database/index.js';
import type { WorkerPermissionMode } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const SETTINGS_KEY = 'execution_orchestration_settings';

// Used by execution routes and the kernel. Inheritance is resolved server-side.
export const permissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions']) satisfies z.ZodType<WorkerPermissionMode>;
const fields = z.object({
  enabled: z.boolean(),
  allowWorktreePostCreate: z.boolean(),
  globalConcurrencyLimit: z.number().int().min(1).max(32),
  taskTimeoutSec: z.number().int().min(30).max(14_400),
});
const patchSchema = fields.partial().strict().refine(value => Object.keys(value).length > 0);
type ExecutionSettings = z.infer<typeof fields>;
const DEFAULT_EXECUTION_SETTINGS: ExecutionSettings = {
  enabled: false,
  allowWorktreePostCreate: false,
  globalConcurrencyLimit: 6,
  taskTimeoutSec: 1800,
};

/** Read without widening old project-scoped grants. */
export function getExecutionSettings(): ExecutionSettings {
  const raw = appConfigDb.get(SETTINGS_KEY);
  const defaults = { ...DEFAULT_EXECUTION_SETTINGS };
  if (!raw) return defaults;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw);
  } catch {
    console.warn('[ExecutionSettings] Invalid stored JSON');
    return defaults;
  }
  if (!data || typeof data !== 'object') return defaults;
  const old = ['allowedProjectPaths', 'defaultPermissionMode', 'maxWorkerPermissionMode',
    'allowPermissionElevation', 'lightPoolPerProviderLimit', 'heavyPoolPerProviderLimit',
    'approvalTimeoutSec'].some(key => Object.hasOwn(data, key));
  return {
    enabled: !old && data.enabled === true,
    allowWorktreePostCreate: !old && data.allowWorktreePostCreate === true,
    globalConcurrencyLimit: fields.shape.globalConcurrencyLimit.safeParse(data.globalConcurrencyLimit).data ?? defaults.globalConcurrencyLimit,
    taskTimeoutSec: fields.shape.taskTimeoutSec.safeParse(data.taskTimeoutSec).data ?? defaults.taskTimeoutSec,
  };
}

/** Persist only the normalized settings accepted by the settings route. */
export function updateExecutionSettings(raw: unknown): ExecutionSettings {
  const next = { ...getExecutionSettings(), ...patchSchema.parse(raw) };
  appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

/** Enforce the live session ceiling at admission and again when dequeuing. */
export function resolveCoordinatorWorkerPermission(input: {
  requested?: WorkerPermissionMode;
  coordinatorPermissionMode?: string | null;
  clamp?: boolean;
}): WorkerPermissionMode {
  const mode = permissionModeSchema.safeParse(input.coordinatorPermissionMode ?? 'default');
  if (!mode.success) {
    throw new AppError('当前会话模式不支持编排', { code: 'ORCHESTRATION_MODE_FORBIDDEN', statusCode: 403 });
  }
  const requested = permissionModeSchema.parse(input.requested ?? mode.data);
  if (permissionModeSchema.options.indexOf(requested) > permissionModeSchema.options.indexOf(mode.data)) {
    if (input.clamp) return mode.data;
    throw new AppError('Worker 权限超过总控', { code: 'ORCHESTRATION_PERMISSION_ELEVATION_BLOCKED', statusCode: 403 });
  }
  return requested;
}
