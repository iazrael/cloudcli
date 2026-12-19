/**
 * Persistent settings and permission-boundary checks for unified execution
 * and multi-agent orchestration. Stored in `app_config` under one JSON key.
 *
 * Consumers: execution kernel, execution routes, and coordinator MCP injection.
 */

import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { appConfigDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

const SETTINGS_KEY = 'execution_orchestration_settings';

export type WorkerPermissionMode = 'plan' | 'default' | 'acceptEdits' | 'bypassPermissions';

const PERMISSION_RANK: Record<WorkerPermissionMode, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  bypassPermissions: 3,
};

export type ExecutionSettings = {
  enabled: boolean;
  allowedProjectPaths: string[];
  allowWorktreePostCreate: boolean;
  defaultPermissionMode: WorkerPermissionMode;
  maxWorkerPermissionMode: WorkerPermissionMode;
  /** Explicit user acknowledgment allowing bypassPermissions even when higher than coordinator mode. */
  allowPermissionElevation: boolean;
  lightPoolPerProviderLimit: number;
  heavyPoolPerProviderLimit: number;
  globalConcurrencyLimit: number;
  taskTimeoutSec: number;
  approvalTimeoutSec: number;
};

export const DEFAULT_EXECUTION_SETTINGS: ExecutionSettings = {
  enabled: false,
  allowedProjectPaths: [],
  allowWorktreePostCreate: false,
  defaultPermissionMode: 'bypassPermissions',
  maxWorkerPermissionMode: 'bypassPermissions',
  allowPermissionElevation: false,
  lightPoolPerProviderLimit: 4,
  heavyPoolPerProviderLimit: 2,
  globalConcurrencyLimit: 6,
  taskTimeoutSec: 1800,
  approvalTimeoutSec: 1800,
};

const permissionModeSchema = z.enum(['plan', 'default', 'acceptEdits', 'bypassPermissions']);

const executionSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  allowedProjectPaths: z.array(z.string().min(1).max(4096)).max(200).optional(),
  allowWorktreePostCreate: z.boolean().optional(),
  defaultPermissionMode: permissionModeSchema.optional(),
  maxWorkerPermissionMode: permissionModeSchema.optional(),
  allowPermissionElevation: z.boolean().optional(),
  lightPoolPerProviderLimit: z.number().int().min(1).max(16).optional(),
  heavyPoolPerProviderLimit: z.number().int().min(1).max(8).optional(),
  globalConcurrencyLimit: z.number().int().min(1).max(32).optional(),
  taskTimeoutSec: z.number().int().min(30).max(14_400).optional(),
  approvalTimeoutSec: z.number().int().min(30).max(14_400).optional(),
}).strict();

function normalizeProjectPath(value: string): string {
  const resolved = path.resolve(value.trim());
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch (error) {
      console.warn('[Execution] Could not canonicalize configured project path', error instanceof Error ? error.name : 'unknown');
      return resolved;
    }
  }
  return resolved;
}

/** Reads the persisted orchestration settings, falling back to safe defaults. */
export function getExecutionSettings(): ExecutionSettings {
  const raw = appConfigDb.get(SETTINGS_KEY);
  if (!raw) {
    return { ...DEFAULT_EXECUTION_SETTINGS, allowedProjectPaths: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ExecutionSettings>;
    const normalizedPaths = Array.isArray(parsed.allowedProjectPaths)
      ? [...new Set(parsed.allowedProjectPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(normalizeProjectPath))]
      : [];
    const defaultPermissionMode = permissionModeSchema.safeParse(parsed.defaultPermissionMode).success
      ? parsed.defaultPermissionMode!
      : DEFAULT_EXECUTION_SETTINGS.defaultPermissionMode;
    const maxWorkerPermissionMode = permissionModeSchema.safeParse(parsed.maxWorkerPermissionMode).success
      ? parsed.maxWorkerPermissionMode!
      : DEFAULT_EXECUTION_SETTINGS.maxWorkerPermissionMode;
    return {
      enabled: parsed.enabled === true,
      allowedProjectPaths: normalizedPaths,
      allowWorktreePostCreate: parsed.allowWorktreePostCreate === true,
      defaultPermissionMode,
      maxWorkerPermissionMode,
      allowPermissionElevation: parsed.allowPermissionElevation === true,
      lightPoolPerProviderLimit: typeof parsed.lightPoolPerProviderLimit === 'number'
        ? Math.max(1, Math.min(16, Math.floor(parsed.lightPoolPerProviderLimit)))
        : DEFAULT_EXECUTION_SETTINGS.lightPoolPerProviderLimit,
      heavyPoolPerProviderLimit: typeof parsed.heavyPoolPerProviderLimit === 'number'
        ? Math.max(1, Math.min(8, Math.floor(parsed.heavyPoolPerProviderLimit)))
        : DEFAULT_EXECUTION_SETTINGS.heavyPoolPerProviderLimit,
      globalConcurrencyLimit: typeof parsed.globalConcurrencyLimit === 'number'
        ? Math.max(1, Math.min(32, Math.floor(parsed.globalConcurrencyLimit)))
        : DEFAULT_EXECUTION_SETTINGS.globalConcurrencyLimit,
      taskTimeoutSec: typeof parsed.taskTimeoutSec === 'number'
        ? Math.max(30, Math.min(14_400, Math.floor(parsed.taskTimeoutSec)))
        : DEFAULT_EXECUTION_SETTINGS.taskTimeoutSec,
      approvalTimeoutSec: typeof parsed.approvalTimeoutSec === 'number'
        ? Math.max(30, Math.min(14_400, Math.floor(parsed.approvalTimeoutSec)))
        : DEFAULT_EXECUTION_SETTINGS.approvalTimeoutSec,
    };
  } catch (error) {
    console.warn('[ExecutionSettings] Failed to parse stored settings; using defaults', error);
    return { ...DEFAULT_EXECUTION_SETTINGS, allowedProjectPaths: [] };
  }
}

/** Validates and persists a partial settings update. */
export function updateExecutionSettings(patchRaw: unknown): ExecutionSettings {
  const patch = executionSettingsPatchSchema.parse(patchRaw);
  const current = getExecutionSettings();
  const next: ExecutionSettings = {
    ...current,
    ...patch,
    allowedProjectPaths: patch.allowedProjectPaths
      ? [...new Set(patch.allowedProjectPaths.map(normalizeProjectPath))]
      : current.allowedProjectPaths,
  };
  appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

/** Checks whether a canonical project path is authorized in the chat orchestration whitelist. */
export function isProjectAllowedForOrchestration(projectPath: string, settings = getExecutionSettings()): boolean {
  const target = normalizeProjectPath(projectPath);
  return settings.allowedProjectPaths.some((allowed) => normalizeProjectPath(allowed) === target);
}

/** Resolves and enforces permission monotonicity rules for chat-side coordinator dispatches. */
export function resolveCoordinatorWorkerPermission(input: {
  requested?: WorkerPermissionMode;
  coordinatorPermissionMode?: string | null;
  settings?: ExecutionSettings;
}): WorkerPermissionMode {
  const settings = input.settings ?? getExecutionSettings();
  const coordinatorMode = permissionModeSchema.safeParse(input.coordinatorPermissionMode).success
    ? (input.coordinatorPermissionMode as WorkerPermissionMode)
    : 'default';

  const effective = input.requested ?? settings.defaultPermissionMode;

  if (coordinatorMode === 'plan' && effective !== 'plan') {
    throw new AppError('Plan-mode coordinator cannot dispatch write-capable workers.', {
      code: 'ORCHESTRATION_PLAN_MODE_FORBIDDEN',
      statusCode: 403,
    });
  }

  if (PERMISSION_RANK[effective] > PERMISSION_RANK[settings.maxWorkerPermissionMode]) {
    throw new AppError(
      `Requested permissionMode "${effective}" exceeds configured maxWorkerPermissionMode "${settings.maxWorkerPermissionMode}".`,
      { code: 'ORCHESTRATION_PERMISSION_EXCEEDS_MAX', statusCode: 403 },
    );
  }

  if (
    !settings.allowPermissionElevation
    && PERMISSION_RANK[effective] > PERMISSION_RANK[coordinatorMode]
  ) {
    throw new AppError(
      `Worker permissionMode "${effective}" exceeds coordinator mode "${coordinatorMode}". Enable "allowPermissionElevation" in settings to permit higher worker permissions.`,
      { code: 'ORCHESTRATION_PERMISSION_ELEVATION_BLOCKED', statusCode: 403 },
    );
  }

  return effective;
}

/** Blocks write operations (merge/cleanup) when called by a plan-mode coordinator. */
export function assertCoordinatorCanMutate(coordinatorPermissionMode?: string | null): void {
  if (coordinatorPermissionMode === 'plan') {
    throw new AppError('Plan-mode coordinator cannot merge or clean up worktrees.', {
      code: 'ORCHESTRATION_PLAN_MODE_FORBIDDEN',
      statusCode: 403,
    });
  }
}
