/**
 * Unified execution kernel: task/run state machine, principal isolation,
 * per-task mutex, interactive manual-chat takeover, tiered concurrency queue,
 * process-group `postCreate` cancellation, objective Git summaries, controlled
 * merge/cleanup, legacy 5-tool projection, and restart recovery.
 *
 * Consumers: `execution.module.ts`, `execution.routes.ts`, and
 * `execution-callback-dispatcher.service.ts`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  executionsDb,
  getConnection,
  isExecutionTerminalState,
  type ExecutionCallbackRow,
  type ExecutionCallerType,
  type ExecutionNotifyMode,
  type ExecutionRunRow,
  type ExecutionTaskRow,
  type ExecutionTaskState,
  type ExecutionWorkspaceMode,
} from '@/modules/database/index.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { migrateLegacyExecutionStore } from './execution-migration.service.js';
import { ExecutionScheduler } from './execution-scheduler.service.js';
import {
  assertCoordinatorCanMutate,
  getExecutionSettings,
  isProjectAllowedForOrchestration,
  resolveCoordinatorWorkerPermission,
  type WorkerPermissionMode,
} from './execution-settings.service.js';
import {
  cleanupExecutionWorktree,
  collectGitSummary,
  createExecutionWorktree,
  mergeExecutionWorktree,
  readGitAnchors,
  readWorktreePostCreateCommands,
  spawnPostCreateProcessGroup,
  type WorktreePostCreateHandle,
} from './execution-worktree.service.js';

const EVENTS_PREVIEW_LIMIT = 64_000;
const RESPONSE_EXCERPT_LIMIT = 8_192;
const RESPONSE_MEMORY_LIMIT = 1_000_000;

/** Resolved caller identity derived strictly from transport-layer credentials. */
export type ExecutionCaller = {
  principalKey: string;
  callerType: ExecutionCallerType;
  userId: number | null;
  coordinatorSessionId?: string | null;
  coordinatorPermissionMode?: string | null;
  projectPath?: string | null;
  depth?: number;
  /** Optional root directory whitelist (used for external Bearer callers). */
  allowedRoots?: string[];
};

export type TaskDispatchInput = {
  requestId: string;
  provider: string;
  prompt: string;
  model?: string;
  effort?: string;
  projectPath?: string;
  cwd?: string;
  workspaceMode?: ExecutionWorkspaceMode;
  branch?: string;
  baseBranch?: string;
  permissionMode?: WorkerPermissionMode;
  batchId?: string;
  expectedBatchCount?: number;
  notifyMode?: ExecutionNotifyMode;
  timeoutSec?: number;
  skipWorktreeInit?: boolean;
};

export type TaskSummary = {
  headCommitSha: string | null;
  commitsAhead: number | null;
  uncommittedFilesCount: number | null;
  diffStat: string;
  responseExcerpt: string;
};

export type TaskView = {
  taskId: string;
  principalKey: string;
  requestId: string;
  callerType: ExecutionCallerType;
  coordinatorSessionId: string | null;
  batchId: string | null;
  projectPath: string;
  workspaceMode: ExecutionWorkspaceMode;
  cwd: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  baseBranch: string | null;
  baseCommitSha: string | null;
  worktreeCreated: boolean;
  worktreeCleanedAt: string | null;
  provider: string;
  model: string;
  effort: string | null;
  permissionMode: string;
  workerSessionId: string | null;
  notifyMode: ExecutionNotifyMode;
  timeoutSec: number | null;
  state: ExecutionTaskState;
  stopConfirmed: boolean;
  currentRunId: string | null;
  lastHeadCommitSha: string | null;
  summary: TaskSummary | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
};

export type RunView = {
  runId: string;
  taskId: string;
  requestId: string;
  trigger: ExecutionRunRow['trigger'];
  attemptNo: number;
  state: ExecutionTaskState;
  stopConfirmed: boolean;
  responsePreview: string;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
};

export type KernelLaunchResult = {
  success: boolean;
  stopped: boolean;
  cancelled?: boolean;
  error?: string;
};

export type KernelDependencies = {
  directory: string;
  externalRoots: string[];
  externalPrincipalKey: string;
  defaultUserId(): number | null;
  capabilities(provider?: string): Promise<Array<{
    provider: string;
    installed: boolean;
    supportsTaskExecution: boolean;
    supportsCoordinator: boolean;
    models: string[];
    defaultModel: string | null;
  }>>;
  createWorkerSession(input: {
    provider: LLMProvider;
    projectPath: string;
    prompt: string;
    /** Persisted onto the session row so manual rework turns keep the task's autonomy mode. */
    permissionMode?: WorkerPermissionMode;
    worktree?: { path: string; branch: string | null };
  }): string;
  getSession(sessionId: string): {
    provider: string;
    project_path: string | null;
    worktree_path: string | null;
    provider_session_id: string | null;
    permission_mode: string | null;
  } | null;
  isSessionBusy(sessionId: string): boolean;
  launchRun(input: {
    taskId: string;
    runId: string;
    workerSessionId: string;
    provider: LLMProvider;
    model: string;
    effort: string | null;
    cwd: string;
    projectPath: string;
    prompt: string;
    permissionMode: WorkerPermissionMode;
    strictResume: boolean;
    userId: number | null;
  }, onEvent: (message: unknown) => void): {
    done: Promise<KernelLaunchResult>;
    cancel(): Promise<boolean>;
  };
  onTasksChanged?(coordinatorSessionId: string | null, taskId: string): void;
  onCallbackEnqueued?(coordinatorSessionId: string): void;
};

type ActiveExecution = {
  taskId: string;
  runId: string;
  cancelRequested: boolean;
  settled: boolean;
  approvals: Set<string>;
  newTextBlock: boolean;
  responseText: string;
  postCreateHandle: WorktreePostCreateHandle | null;
  cancelRun: (() => Promise<boolean>) | null;
  timeoutTimer: NodeJS.Timeout | null;
};

export type ManualChatLease = {
  taskId: string;
  runId: string;
  workerSessionId: string;
  settle(result: { stopped: boolean; success: boolean; aborted?: boolean; error?: string }): Promise<void>;
};

function parseSummary(raw: string | null): TaskSummary | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TaskSummary;
  } catch (error) {
    console.warn('[Execution] Invalid stored task summary', error instanceof Error ? error.name : 'unknown');
    return null;
  }
}

function toTaskView(row: ExecutionTaskRow): TaskView {
  return {
    taskId: row.task_id,
    principalKey: row.principal_key,
    requestId: row.request_id,
    callerType: row.caller_type,
    coordinatorSessionId: row.coordinator_session_id,
    batchId: row.batch_id,
    projectPath: row.project_path,
    workspaceMode: row.workspace_mode,
    cwd: row.cwd,
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    baseBranch: row.base_branch,
    baseCommitSha: row.base_commit_sha,
    worktreeCreated: row.worktree_created === 1,
    worktreeCleanedAt: row.worktree_cleaned_at,
    provider: row.provider,
    model: row.model,
    effort: row.effort,
    permissionMode: row.permission_mode,
    workerSessionId: row.worker_session_id,
    notifyMode: row.notify_mode,
    timeoutSec: row.timeout_sec,
    state: row.state,
    stopConfirmed: row.stop_confirmed === 1,
    currentRunId: row.current_run_id,
    lastHeadCommitSha: row.last_head_commit_sha,
    summary: parseSummary(row.summary_json),
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
  };
}

function toRunView(row: ExecutionRunRow): RunView {
  return {
    runId: row.run_id,
    taskId: row.task_id,
    requestId: row.request_id,
    trigger: row.trigger,
    attemptNo: row.attempt_no,
    state: row.state,
    stopConfirmed: row.stop_confirmed === 1,
    responsePreview: row.response_preview.slice(-RESPONSE_EXCERPT_LIMIT),
    error: row.error,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

function projectLegacyState(state: ExecutionTaskState): 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' {
  if (state === 'queued' || state === 'preparing') return 'running';
  return state;
}

function ensureEventsFile(eventsPath: string): void {
  mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 });
  if (!existsSync(eventsPath)) {
    writeFileSync(eventsPath, '', { mode: 0o600 });
  }
}

function isWithinRoots(target: string, roots: string[]): boolean {
  return roots.some((root) => {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  });
}

function sanitizeBranchSuffix(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'task';
}

function readEventsPage(eventsPath: string, cursor: number): { events: unknown[]; cursor: number; hasMore: boolean } {
  if (!existsSync(eventsPath)) {
    if (cursor > 0) throw new AppError('cursor 超过输出末尾', { code: 'INVALID_CURSOR', statusCode: 400 });
    return { events: [], cursor: 0, hasMore: false };
  }
  const size = statSync(eventsPath).size;
  if (cursor > size) throw new AppError('cursor 超过输出末尾', { code: 'INVALID_CURSOR', statusCode: 400 });
  const fd = openSync(eventsPath, 'r');
  try {
    if (cursor > 0) {
      const prev = Buffer.alloc(1);
      readSync(fd, prev, 0, 1, cursor - 1);
      if (prev[0] !== 10) throw new AppError('cursor 必须位于事件边界', { code: 'INVALID_CURSOR', statusCode: 400 });
    }
    const buffer = Buffer.alloc(Math.min(262_144, size - cursor));
    readSync(fd, buffer, 0, buffer.length, cursor);
    const lastNewline = buffer.lastIndexOf(10);
    const length = lastNewline < 0 ? 0 : lastNewline + 1;
    const events: unknown[] = length
      ? buffer.subarray(0, length).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as unknown)
      : [];
    return { events, cursor: cursor + length, hasMore: cursor + length < size };
  } finally {
    closeSync(fd);
  }
}

/** Creates the unified execution kernel bound to persistence and runtime adapters. */
export function createExecutionKernel(dependencies: KernelDependencies) {
  const directory = path.resolve(dependencies.directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const taskLocks = new Map<string, Promise<void>>();
  const activeExecutions = new Map<string, ActiveExecution>();
  /**
   * postCreate handles whose process-group exit was never confirmed. The
   * group may outlive the active entry, so a post-hoc stop confirmation must
   * kill it (and only settle the task once confirmed dead) before merge or
   * cleanup can touch the worktree.
   */
  const unconfirmedPostCreates = new Map<string, WorktreePostCreateHandle>();
  const manualCancels = new Map<string, () => Promise<boolean>>();
  let recoveryBlocked = false;
  let initialized = false;

  const scheduler = new ExecutionScheduler(() => {
    const settings = getExecutionSettings();
    return {
      lightPerProvider: settings.lightPoolPerProviderLimit,
      heavyPerProvider: settings.heavyPoolPerProviderLimit,
      global: settings.globalConcurrencyLimit,
    };
  });

  const withTaskLock = async <T>(taskId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = taskLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    taskLocks.set(taskId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (taskLocks.get(taskId) === tail) {
        taskLocks.delete(taskId);
      }
    }
  };

  const eventsFileForRun = (runId: string) => path.join(directory, runId, 'events.jsonl');

  const notifyChanged = (task: ExecutionTaskRow | null) => {
    if (!task) return;
    dependencies.onTasksChanged?.(task.coordinator_session_id, task.task_id);
  };

  const maybeEmitBatchCallback = (principalKey: string, batchId: string | null) => {
    if (!batchId) return;
    const batch = executionsDb.getBatchById(batchId);
    if (!batch || batch.principal_key !== principalKey || batch.callback_emitted === 1) return;
    const coordinatorId = batch.coordinator_session_id;
    if (!coordinatorId) return;
    const tasks = executionsDb.listTasksByBatch(principalKey, batchId);
    if (tasks.length === 0) return;
    const isSealed = batch.sealed === 1;
    const reachedExpected = batch.expected_count !== null && tasks.length >= batch.expected_count;
    if (!isSealed && !reachedExpected) return;
    if (!tasks.every((task) => isExecutionTerminalState(task.state))) return;
    const emitted = getConnection().transaction(() => {
      if (!executionsDb.markBatchCallbackEmitted(batchId)) return;

      executionsDb.insertCallback({
        callback_id: randomUUID(),
        task_id: null,
        run_id: null,
        batch_id: batchId,
        coordinator_session_id: coordinatorId,
        payload_json: JSON.stringify({
          type: 'batch_completed',
          batchId,
          totalTasks: tasks.length,
          tasks: tasks.map((task) => ({
            taskId: task.task_id,
            provider: task.provider,
            branch: task.worktree_branch,
            state: task.state,
            stopConfirmed: task.stop_confirmed === 1,
            headCommitSha: task.last_head_commit_sha,
            summary: parseSummary(task.summary_json),
            error: task.error,
          })),
        }),
        status: 'pending',
        attempts: 0,
        lease_owner: null,
        lease_expires_at_ms: null,
        coalesced_into_id: null,
        host_run_id: null,
        last_error: null,
      });
      return true;
    })();
    if (emitted) queueMicrotask(() => dependencies.onCallbackEnqueued?.(coordinatorId));
  };

  const maybeEmitTaskCallback = (task: ExecutionTaskRow, runId: string | null) => {
    if (!task.coordinator_session_id) return;
    if (task.notify_mode === 'batch') {
      maybeEmitBatchCallback(task.principal_key, task.batch_id);
      return;
    }
    if (task.notify_mode !== 'each') return;
    executionsDb.insertCallback({
      callback_id: randomUUID(),
      task_id: task.task_id,
      run_id: runId,
      batch_id: task.batch_id,
      coordinator_session_id: task.coordinator_session_id,
      payload_json: JSON.stringify({
        type: `task_${task.state}`,
        taskId: task.task_id,
        runId,
        provider: task.provider,
        branch: task.worktree_branch,
        state: task.state,
        stopConfirmed: task.stop_confirmed === 1,
        headCommitSha: task.last_head_commit_sha,
        summary: parseSummary(task.summary_json),
        error: task.error,
      }),
      status: 'pending',
      attempts: 0,
      lease_owner: null,
      lease_expires_at_ms: null,
      coalesced_into_id: null,
      host_run_id: null,
      last_error: null,
    });
    queueMicrotask(() => dependencies.onCallbackEnqueued?.(task.coordinator_session_id!));
  };

  /** Runs one-shot legacy migration + restart crash recovery before accepting traffic. */
  const initialize = () => {
    if (initialized) return;
    initialized = true;
    const migration = migrateLegacyExecutionStore({
      directory,
      externalPrincipalKey: dependencies.externalPrincipalKey,
      defaultUserId: dependencies.defaultUserId(),
    });
    if (migration.recoveryBlocked) {
      recoveryBlocked = true;
    }
    const recovery = getConnection().transaction(() => {
      const result = executionsDb.recoverAfterRestart(() => randomUUID());
      for (const batch of executionsDb.listUnsentBatches()) {
        maybeEmitBatchCallback(batch.principal_key, batch.batch_id);
      }
      return result;
    })();
    if (
      migration.migratedRuns > 0
      || migration.migratedTombstones > 0
      || recovery.cancelledQueued > 0
      || recovery.interruptedTasks > 0
      || recovery.callbacksMarkedNeedsReview > 0
      || recovery.callbacksRequeued > 0
    ) {
      console.info('[ExecutionKernel] Startup migration & recovery complete', { migration, recovery });
    }
  };

  const canonicalizeProjectPath = (rawPath: string, caller: ExecutionCaller): string => {
    if (!path.isAbsolute(rawPath)) {
      throw new AppError('cwd / projectPath 必须为绝对路径', { code: 'INVALID_PATH', statusCode: 400 });
    }
    const canonical = realpathSync(rawPath);
    if (!statSync(canonical).isDirectory()) {
      throw new AppError('路径不是目录', { code: 'INVALID_PATH', statusCode: 400 });
    }
    if (caller.callerType === 'external') {
      const roots = (caller.allowedRoots ?? dependencies.externalRoots)
        .filter((root) => existsSync(root))
        .map((root) => realpathSync(root));
      if (!roots.length || !isWithinRoots(canonical, roots)) {
        throw new AppError('cwd 不在允许目录内', { code: 'PATH_NOT_ALLOWED', statusCode: 403 });
      }
    } else if (caller.callerType === 'session') {
      const settings = getExecutionSettings();
      if (!isProjectAllowedForOrchestration(canonical, settings)) {
        throw new AppError(`项目 "${canonical}" 未加入允许编排的项目白名单`, {
          code: 'ORCHESTRATION_PROJECT_NOT_ALLOWED',
          statusCode: 403,
        });
      }
    }
    return canonical;
  };

  const assertTaskOwnership = (task: ExecutionTaskRow | null, caller: ExecutionCaller): ExecutionTaskRow => {
    if (!task) {
      throw new AppError('任务不存在', { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    if (caller.callerType === 'ui') {
      if (caller.userId === null || task.user_id !== caller.userId) {
        throw new AppError('无权访问此任务', { code: 'TASK_FORBIDDEN', statusCode: 403 });
      }
      return task;
    }
    if (task.principal_key !== caller.principalKey) {
      // Do not reveal cross-principal task existence.
      throw new AppError('任务不存在', { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    return task;
  };

  const assertTaskIdleForMutation = (task: ExecutionTaskRow) => {
    if (!isExecutionTerminalState(task.state) || task.stop_confirmed !== 1) {
      throw new AppError('任务仍在运行或尚未确认停止', { code: 'TASK_STOP_UNCONFIRMED', statusCode: 409 });
    }
    if (task.worker_session_id && dependencies.isSessionBusy(task.worker_session_id)) {
      throw new AppError('Worker 会话仍有在途回合或后台工作', { code: 'TASK_ACTIVE_WORK', statusCode: 409 });
    }
  };

  const getCapabilities = async (providerFilter?: string) => {
    const entries = await dependencies.capabilities(providerFilter);
    return entries.map((entry) => {
      const stats = scheduler.getProviderStats(entry.provider);
      return {
        provider: entry.provider,
        installed: entry.installed,
        supportsTaskExecution: entry.supportsTaskExecution,
        supportsCoordinator: entry.supportsCoordinator,
        pool: stats.pool,
        maxConcurrency: stats.maxConcurrency,
        active: stats.active,
        queued: stats.queued,
        models: entry.models,
        defaultModel: entry.defaultModel,
      };
    });
  };

  const startWorkerExecution = async (
    taskId: string,
    runId: string,
    prompt: string,
    options: { skipWorktreeInit?: boolean; callerType: ExecutionCallerType; trigger: 'dispatch' | 'continue' },
  ) => {
    const active: ActiveExecution = {
      taskId,
      runId,
      cancelRequested: false,
      settled: false,
      approvals: new Set(),
      newTextBlock: true,
      responseText: '',
      postCreateHandle: null,
      cancelRun: null,
      timeoutTimer: null,
    };
    activeExecutions.set(taskId, active);

    const finalize = async (result: {
      state: ExecutionTaskState;
      stopConfirmed: boolean;
      error?: string;
    }) => {
      if (active.settled) return;
      active.settled = true;
      if (active.timeoutTimer) {
        clearTimeout(active.timeoutTimer);
        active.timeoutTimer = null;
      }
      activeExecutions.delete(taskId);

      const task = executionsDb.getTaskById(taskId);
      if (!task) return;
      const gitSummary = await collectGitSummary(task.cwd, task.base_commit_sha);
      const summary: TaskSummary = {
        ...gitSummary,
        responseExcerpt: active.responseText.slice(-RESPONSE_EXCERPT_LIMIT),
      };
      const now = new Date().toISOString();
      const updated = getConnection().transaction(() => {
        executionsDb.updateRun(runId, {
          state: result.state,
          stop_confirmed: result.stopConfirmed ? 1 : 0,
          response_preview: task.caller_type === 'external' ? active.responseText : summary.responseExcerpt,
          error: result.error ?? null,
          ended_at: now,
        });
        const row = executionsDb.updateTask(taskId, {
          state: result.state,
          stop_confirmed: result.stopConfirmed ? 1 : 0,
          last_head_commit_sha: gitSummary.headCommitSha ?? task.last_head_commit_sha,
          summary_json: JSON.stringify(summary),
          error: result.error ?? null,
          ended_at: now,
        });
        if (row) maybeEmitTaskCallback(row, runId);
        return row;
      })();
      notifyChanged(updated);
    };

    try {
      let task = executionsDb.getTaskById(taskId);
      if (!task) return;

      // Step 1: Preparing phase (worktree creation + optional authorized postCreate)
      if (options.trigger === 'dispatch' && task.workspace_mode === 'worktree' && !task.worktree_path) {
        executionsDb.updateTask(taskId, { state: 'preparing', stop_confirmed: 0, started_at: new Date().toISOString() });
        executionsDb.updateRun(runId, { state: 'preparing', stop_confirmed: 0 });
        notifyChanged(executionsDb.getTaskById(taskId));

        if (active.cancelRequested) {
          await finalize({ state: 'cancelled', stopConfirmed: true, error: '任务在准备阶段已取消' });
          return;
        }

        const branch = task.worktree_branch ?? `exec/${sanitizeBranchSuffix(task.request_id)}`;
        const created = await createExecutionWorktree({
          projectPath: task.project_path,
          branch,
          baseBranch: task.base_branch,
        });
        task = executionsDb.updateTask(taskId, {
          cwd: created.worktreePath,
          worktree_path: created.worktreePath,
          worktree_branch: created.worktreeBranch,
          base_branch: created.baseBranch,
          base_commit_sha: created.baseCommitSha,
          worktree_created: 1,
        })!;

        // Optional authorized postCreate commands run inside isolated POSIX process groups.
        const settings = getExecutionSettings();
        const shouldRunPostCreate = !options.skipWorktreeInit
          && settings.allowWorktreePostCreate
          && isProjectAllowedForOrchestration(task.project_path, settings);
        if (shouldRunPostCreate) {
          const commands = readWorktreePostCreateCommands(task.project_path);
          const projectPath = task.project_path;
          const rollback = async () => {
            const removed = await cleanupExecutionWorktree({
              projectPath,
              worktreePath: created.worktreePath,
              expectedBranch: created.worktreeBranch,
              deleteBranch: created.createdBranch,
              force: true,
            });
            executionsDb.updateTask(taskId, { worktree_cleaned_at: new Date().toISOString() });
            if (created.createdBranch && !removed.branchDeleted) {
              throw new Error('工作树已移除，但新建分支清理失败');
            }
          };
          for (const command of commands) {
            if (active.cancelRequested) {
              await rollback();
              await finalize({ state: 'cancelled', stopConfirmed: true, error: '任务在 postCreate 前已取消并回滚工作树' });
              return;
            }
            const handle = spawnPostCreateProcessGroup(command, created.worktreePath);
            active.postCreateHandle = handle;
            const postResult = await handle.done;
            active.postCreateHandle = null;
            // An unconfirmed exit may leave the group alive past the active
            // entry; remember the handle so post-hoc confirmation kills it
            // before the task can ever be settled or cleaned up.
            if (postResult.stopped) {
              unconfirmedPostCreates.delete(taskId);
            } else {
              unconfirmedPostCreates.set(taskId, handle);
            }
            if (!postResult.stopped) {
              // Cannot confirm process-group exit: keep worktree intact for manual inspection.
              await finalize({
                state: 'interrupted',
                stopConfirmed: false,
                error: postResult.error ?? 'postCreate 子进程组未能确认退出，已保留工作树现场',
              });
              return;
            }
            if (!postResult.ok) {
              await rollback();
              await finalize({
                state: active.cancelRequested ? 'cancelled' : 'failed',
                stopConfirmed: true,
                error: postResult.error ?? 'postCreate 执行失败，已回滚工作树',
              });
              return;
            }
          }
        }
      }

      if (active.cancelRequested) {
        await finalize({ state: 'cancelled', stopConfirmed: true, error: '任务启动前已取消' });
        return;
      }

      // Ensure worker session row exists with locked worktree_path (when applicable).
      let workerSessionId = task.worker_session_id;
      if (!workerSessionId) {
        workerSessionId = dependencies.createWorkerSession({
          provider: task.provider as LLMProvider,
          projectPath: task.project_path,
          prompt,
          permissionMode: task.permission_mode as WorkerPermissionMode | undefined,
          ...(task.worktree_path ? { worktree: { path: task.worktree_path, branch: task.worktree_branch } } : {}),
        });
        task = executionsDb.updateTask(taskId, { worker_session_id: workerSessionId })!;
      }

      const eventsPath = eventsFileForRun(runId);
      ensureEventsFile(eventsPath);
      const startedAt = new Date().toISOString();
      executionsDb.updateTask(taskId, {
        state: 'running',
        stop_confirmed: 0,
        started_at: task.started_at ?? startedAt,
      });
      executionsDb.updateRun(runId, { state: 'running', stop_confirmed: 0, started_at: startedAt });
      notifyChanged(executionsDb.getTaskById(taskId));

      const sessionRow = dependencies.getSession(workerSessionId);
      const onEvent = (message: unknown) => {
        if (active.settled) return;
        const record = (typeof message === 'object' && message !== null ? message : {}) as Record<string, unknown>;
        const kind = record.kind;
        const reqId = typeof record.requestId === 'string' ? record.requestId : 'unknown';
        let nextState: ExecutionTaskState | null = null;
        if (kind === 'permission_request') {
          active.approvals.add(reqId);
          nextState = 'waiting_approval';
        } else if (kind === 'permission_resolved' || kind === 'permission_cancelled') {
          active.approvals.delete(reqId);
          nextState = active.approvals.size > 0 ? 'waiting_approval' : 'running';
        }
        if (kind === 'stream_end') {
          active.newTextBlock = true;
        }
        if (kind === 'stream_delta' && record.role !== 'user' && !record.parentToolUseId) {
          const delta = typeof record.content === 'string' ? record.content : record.text;
          if (typeof delta === 'string') {
            active.responseText = ((active.newTextBlock ? '' : active.responseText) + delta).slice(-RESPONSE_MEMORY_LIMIT);
            active.newTextBlock = false;
          }
        }
        if (kind === 'text' && record.role !== 'user' && !record.parentToolUseId) {
          const text = typeof record.content === 'string' ? record.content : record.text;
          if (typeof text === 'string') {
            active.responseText = text.slice(-RESPONSE_MEMORY_LIMIT);
          }
        }
        const json = JSON.stringify(message);
        const event = Buffer.byteLength(json) <= EVENTS_PREVIEW_LIMIT
          ? message
          : { kind, truncated: true, preview: json.slice(0, 8000) };
        appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
        if (nextState) {
          executionsDb.updateTask(taskId, { state: nextState });
          executionsDb.updateRun(runId, { state: nextState });
          notifyChanged(executionsDb.getTaskById(taskId));
        }
      };

      const launchHandle = dependencies.launchRun({
        taskId,
        runId,
        workerSessionId,
        provider: task.provider as LLMProvider,
        model: task.model,
        effort: task.effort,
        cwd: task.cwd,
        projectPath: task.project_path,
        prompt,
        permissionMode: task.permission_mode as WorkerPermissionMode,
        strictResume: options.trigger === 'continue' && Boolean(sessionRow?.provider_session_id),
        userId: task.user_id,
      }, onEvent);
      active.cancelRun = launchHandle.cancel;

      const timeoutMs = (task.timeout_sec ?? getExecutionSettings().taskTimeoutSec) * 1000;
      if (timeoutMs > 0) {
        active.timeoutTimer = setTimeout(() => {
          void launchHandle.cancel().catch((error) => {
            console.error(`[ExecutionKernel] Timeout cancel failed for ${taskId}`, error);
          });
        }, timeoutMs);
        active.timeoutTimer.unref?.();
      }

      const outcome = await launchHandle.done;
      if (!outcome.stopped) {
        await finalize({
          state: 'interrupted',
          stopConfirmed: false,
          error: outcome.error ?? '执行未确认停止',
        });
        return;
      }
      const terminalState: ExecutionTaskState = outcome.cancelled === true
        ? 'cancelled'
        : outcome.success ? 'succeeded' : 'failed';
      await finalize({
        state: terminalState,
        stopConfirmed: true,
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    } catch (error) {
      if (active.settled) throw error;
      await finalize({
        state: 'failed',
        stopConfirmed: true,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Dispatches one task (idempotent per `(principalKey, requestId)`). */
  const dispatchTask = async (rawInput: TaskDispatchInput, caller: ExecutionCaller, options: { preallocateSession?: boolean } = {}) => {
    initialize();
    if (recoveryBlocked) {
      throw new AppError('运行记录恢复异常，核对现场后才能派发新执行', { code: 'EXECUTION_RECOVERY_BLOCKED', statusCode: 503 });
    }
    if (caller.callerType === 'session' && (caller.depth ?? 0) > 0) {
      throw new AppError('Worker 会话禁止递归派发子任务', { code: 'ORCHESTRATION_RECURSION_FORBIDDEN', statusCode: 403 });
    }

    const rawProjectPath = rawInput.projectPath ?? rawInput.cwd ?? caller.projectPath;
    if (!rawProjectPath) {
      throw new AppError('projectPath 或 cwd 必填', { code: 'PROJECT_PATH_REQUIRED', statusCode: 400 });
    }
    const projectPath = canonicalizeProjectPath(rawProjectPath, caller);
    const workspaceMode: ExecutionWorkspaceMode = rawInput.workspaceMode ?? (caller.callerType === 'external' ? 'inplace' : 'worktree');
    const cwd = workspaceMode === 'inplace'
      ? canonicalizeProjectPath(rawInput.cwd ?? projectPath, caller)
      : projectPath;

    const permissionMode: WorkerPermissionMode = caller.callerType === 'session'
      ? resolveCoordinatorWorkerPermission({
        requested: rawInput.permissionMode,
        coordinatorPermissionMode: caller.coordinatorPermissionMode,
      })
      : (rawInput.permissionMode ?? (caller.callerType === 'ui' ? getExecutionSettings().defaultPermissionMode : 'default'));

    const notifyMode: ExecutionNotifyMode = rawInput.notifyMode ?? (
      caller.callerType === 'session'
        ? (rawInput.batchId ? 'batch' : 'each')
        : 'none'
    );

    const fingerprint = createHash('sha256').update(JSON.stringify({
      provider: rawInput.provider,
      model: rawInput.model ?? null,
      effort: rawInput.effort ?? null,
      prompt: rawInput.prompt,
      projectPath,
      cwd,
      workspaceMode,
      branch: rawInput.branch ?? null,
      baseBranch: rawInput.baseBranch ?? null,
      permissionMode,
      batchId: rawInput.batchId ?? null,
      notifyMode,
    })).digest('hex');

    const existing = executionsDb.getTaskByPrincipalRequest(caller.principalKey, rawInput.requestId);
    if (existing) {
      if (existing.request_fingerprint !== fingerprint) {
        throw new AppError('requestId 已用于不同的执行请求', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
      }
      return toTaskView(existing);
    }

    if (executionsDb.hasCancellationTombstone(caller.principalKey, rawInput.requestId)) {
      throw new AppError('执行请求已取消', { code: 'REQUEST_CANCELLED', statusCode: 409 });
    }

    const caps = await getCapabilities(rawInput.provider);
    const capability = caps.find((entry) => entry.provider === rawInput.provider);
    if (!capability || !capability.installed || !capability.supportsTaskExecution) {
      throw new AppError(`provider "${rawInput.provider}" 不支持执行或未安装`, { code: 'PROVIDER_UNSUPPORTED', statusCode: 400 });
    }
    const model = rawInput.model?.trim() || capability.defaultModel || capability.models[0];
    if (!model) {
      throw new AppError(`provider "${rawInput.provider}" 无可用模型`, { code: 'MODEL_UNAVAILABLE', statusCode: 400 });
    }
    if (capability.models.length > 0 && rawInput.model && !capability.models.includes(rawInput.model)) {
      throw new AppError('model 不在引擎模型列表中', { code: 'MODEL_UNSUPPORTED', statusCode: 400 });
    }

    // Re-check idempotency and tombstones after async capability query.
    const concurrent = executionsDb.getTaskByPrincipalRequest(caller.principalKey, rawInput.requestId);
    if (concurrent) {
      if (concurrent.request_fingerprint !== fingerprint) {
        throw new AppError('requestId 已用于不同的执行请求', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
      }
      return toTaskView(concurrent);
    }
    if (executionsDb.hasCancellationTombstone(caller.principalKey, rawInput.requestId)) {
      throw new AppError('执行请求已取消', { code: 'REQUEST_CANCELLED', statusCode: 409 });
    }

    if (rawInput.batchId) {
      executionsDb.ensureBatch({
        batchId: rawInput.batchId,
        principalKey: caller.principalKey,
        coordinatorSessionId: caller.coordinatorSessionId ?? null,
        expectedCount: rawInput.expectedBatchCount ?? null,
      });
    }

    const taskId = randomUUID();
    const runId = randomUUID();
    const eventsPath = eventsFileForRun(runId);
    ensureEventsFile(eventsPath);

    let workerSessionId: string | null = null;
    if (options.preallocateSession || workspaceMode === 'inplace') {
      workerSessionId = dependencies.createWorkerSession({
        provider: rawInput.provider as LLMProvider,
        projectPath,
        prompt: rawInput.prompt,
        permissionMode,
      });
    }

    const now = new Date().toISOString();
    const { task } = executionsDb.createTaskWithRun({
      task: {
        task_id: taskId,
        principal_key: caller.principalKey,
        request_id: rawInput.requestId,
        request_fingerprint: fingerprint,
        user_id: caller.userId ?? dependencies.defaultUserId(),
        caller_type: caller.callerType,
        coordinator_session_id: caller.coordinatorSessionId ?? null,
        parent_task_id: null,
        batch_id: rawInput.batchId ?? null,
        depth: (caller.depth ?? 0) + (caller.callerType === 'session' ? 1 : 0),
        project_path: projectPath,
        workspace_mode: workspaceMode,
        cwd,
        worktree_path: null,
        worktree_branch: workspaceMode === 'worktree' ? (rawInput.branch?.trim() || `exec/${sanitizeBranchSuffix(rawInput.requestId)}`) : null,
        base_branch: rawInput.baseBranch?.trim() ?? null,
        base_commit_sha: null,
        worktree_created: 0,
        worktree_cleaned_at: null,
        provider: rawInput.provider,
        model,
        effort: rawInput.effort ?? null,
        permission_mode: permissionMode,
        worker_session_id: workerSessionId,
        notify_mode: notifyMode,
        timeout_sec: rawInput.timeoutSec ?? getExecutionSettings().taskTimeoutSec,
        state: 'queued',
        stop_confirmed: 0,
        current_run_id: runId,
        last_head_commit_sha: null,
        summary_json: null,
        error: null,
        started_at: null,
        ended_at: null,
      },
      run: {
        run_id: runId,
        task_id: taskId,
        principal_key: caller.principalKey,
        request_id: rawInput.requestId,
        request_fingerprint: fingerprint,
        trigger: 'dispatch',
        attempt_no: 1,
        prompt: rawInput.prompt,
        state: 'queued',
        stop_confirmed: 0,
        response_preview: '',
        events_path: eventsPath,
        error: null,
        started_at: now,
        ended_at: null,
      },
    });

    notifyChanged(task);
    const queuePosition = scheduler.enqueue({
      id: runId,
      taskId,
      provider: task.provider,
      run: () => startWorkerExecution(taskId, runId, rawInput.prompt, {
        skipWorktreeInit: rawInput.skipWorktreeInit,
        callerType: caller.callerType,
        trigger: 'dispatch',
      }),
    });

    const latest = executionsDb.getTaskById(taskId) ?? task;
    return { ...toTaskView(latest), queuePosition };
  };

  const dispatchBatch = async (input: {
    batchId: string;
    tasks: TaskDispatchInput[];
  }, caller: ExecutionCaller) => {
    initialize();
    executionsDb.ensureBatch({
      batchId: input.batchId,
      principalKey: caller.principalKey,
      coordinatorSessionId: caller.coordinatorSessionId ?? null,
      expectedCount: input.tasks.length,
    });
    const dispatched = [];
    for (const item of input.tasks) {
      dispatched.push(await dispatchTask({
        ...item,
        batchId: input.batchId,
        expectedBatchCount: input.tasks.length,
        notifyMode: item.notifyMode ?? 'batch',
      }, caller));
    }
    const sealed = executionsDb.sealBatch(caller.principalKey, input.batchId);
    for (const task of dispatched) {
      const row = executionsDb.getTaskById(task.taskId);
      if (row && isExecutionTerminalState(row.state)) {
        maybeEmitBatchCallback(caller.principalKey, input.batchId);
      }
    }
    return {
      batchId: input.batchId,
      sealed: sealed?.sealed === 1,
      tasks: dispatched,
    };
  };

  const sealBatch = (batchId: string, caller: ExecutionCaller) => {
    initialize();
    const batch = executionsDb.sealBatch(caller.principalKey, batchId);
    if (!batch) {
      throw new AppError('批次不存在', { code: 'BATCH_NOT_FOUND', statusCode: 404 });
    }
    const tasks = executionsDb.listTasksByBatch(caller.principalKey, batchId);
    const terminalTasks = tasks.filter((task) => isExecutionTerminalState(task.state)).length;
    maybeEmitBatchCallback(caller.principalKey, batchId);
    return {
      batchId: batch.batch_id,
      totalTasks: tasks.length,
      terminalTasks,
      sealed: true,
    };
  };

  const continueTask = async (input: {
    taskId: string;
    requestId: string;
    prompt: string;
    model?: string;
    effort?: string;
    permissionMode?: WorkerPermissionMode;
    timeoutSec?: number;
  }, caller: ExecutionCaller) => {
    initialize();
    const initial = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
    return withTaskLock(initial.task_id, async () => {
      const task = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
      const fingerprint = createHash('sha256').update(JSON.stringify({
        taskId: input.taskId,
        prompt: input.prompt,
        model: input.model ?? null,
        effort: input.effort ?? null,
        permissionMode: input.permissionMode ?? null,
      })).digest('hex');

      const existingRun = executionsDb.getRunByPrincipalRequest(caller.principalKey, input.requestId);
      if (existingRun) {
        if (existingRun.request_fingerprint !== fingerprint) {
          throw new AppError('requestId 已用于不同的续跑请求', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
        }
        return { task: toTaskView(task), run: toRunView(existingRun) };
      }
      if (executionsDb.hasCancellationTombstone(caller.principalKey, input.requestId)) {
        throw new AppError('续跑请求已取消', { code: 'REQUEST_CANCELLED', statusCode: 409 });
      }
      if (recoveryBlocked) {
        throw new AppError('运行记录恢复异常，核对现场后才能续跑', { code: 'EXECUTION_RECOVERY_BLOCKED', statusCode: 503 });
      }

      assertTaskIdleForMutation(task);
      const session = task.worker_session_id ? dependencies.getSession(task.worker_session_id) : null;
      if (!task.worker_session_id || !session?.provider_session_id) {
        throw new AppError('原任务尚未建立原生会话，请重新派发', { code: 'TASK_SESSION_NOT_ESTABLISHED', statusCode: 409 });
      }
      if (task.workspace_mode === 'worktree' && (task.worktree_cleaned_at || !task.worktree_path || !existsSync(task.worktree_path))) {
        throw new AppError('原任务工作树已被清理或不存在', { code: 'TASK_WORKTREE_UNAVAILABLE', statusCode: 409 });
      }

      const permissionMode = caller.callerType === 'session'
        ? resolveCoordinatorWorkerPermission({
          requested: input.permissionMode ?? (task.permission_mode as WorkerPermissionMode),
          coordinatorPermissionMode: caller.coordinatorPermissionMode,
        })
        : (input.permissionMode ?? (task.permission_mode as WorkerPermissionMode));

      const runId = randomUUID();
      const attemptNo = executionsDb.getNextAttemptNo(task.task_id);
      const eventsPath = eventsFileForRun(runId);
      ensureEventsFile(eventsPath);
      const now = new Date().toISOString();

      const run = executionsDb.insertRun({
        run_id: runId,
        task_id: task.task_id,
        principal_key: caller.principalKey,
        request_id: input.requestId,
        request_fingerprint: fingerprint,
        trigger: 'continue',
        attempt_no: attemptNo,
        prompt: input.prompt,
        state: 'queued',
        stop_confirmed: 0,
        response_preview: '',
        events_path: eventsPath,
        error: null,
        started_at: now,
        ended_at: null,
      });

      const updated = executionsDb.updateTask(task.task_id, {
        state: 'queued',
        stop_confirmed: 0,
        current_run_id: runId,
        model: input.model ?? task.model,
        effort: input.effort ?? task.effort,
        permission_mode: permissionMode,
        timeout_sec: input.timeoutSec ?? task.timeout_sec,
        error: null,
        ended_at: null,
      })!;

      notifyChanged(updated);
      scheduler.enqueue({
        id: runId,
        taskId: task.task_id,
        provider: updated.provider,
        run: () => startWorkerExecution(task.task_id, runId, input.prompt, {
          callerType: caller.callerType,
          trigger: 'continue',
        }),
      });

      return { task: toTaskView(executionsDb.getTaskById(task.task_id) ?? updated), run: toRunView(run) };
    });
  };

  /** Hook injected into `chat-websocket.service.ts` to take over manual chat turns inside worker sessions. */
  const beforeInteractiveSend = async (workerSessionId: string, prompt: string, cancel?: () => Promise<boolean>): Promise<ManualChatLease | null> => {
    initialize();
    const initial = executionsDb.getTaskByWorkerSessionId(workerSessionId);
    if (!initial) return null;

    return withTaskLock(initial.task_id, async () => {
      const task = executionsDb.getTaskById(initial.task_id);
      if (!task) return null;
      if (!isExecutionTerminalState(task.state) || task.stop_confirmed !== 1) {
        throw new AppError('该 Worker 任务仍在运行或未确认停止，暂不能手动续聊', {
          code: 'TASK_STOP_UNCONFIRMED',
          statusCode: 409,
        });
      }
      if (task.workspace_mode === 'worktree' && (task.worktree_cleaned_at || !task.worktree_path || !existsSync(task.worktree_path))) {
        throw new AppError('该 Worker 任务的工作树已被清理或不存在', {
          code: 'TASK_WORKTREE_UNAVAILABLE',
          statusCode: 409,
        });
      }
      const session = dependencies.getSession(workerSessionId);
      if (!session?.provider_session_id) {
        throw new AppError('该 Worker 尚未建立原生会话', {
          code: 'TASK_SESSION_NOT_ESTABLISHED',
          statusCode: 409,
        });
      }

      const runId = randomUUID();
      const attemptNo = executionsDb.getNextAttemptNo(task.task_id);
      const eventsPath = eventsFileForRun(runId);
      ensureEventsFile(eventsPath);
      const now = new Date().toISOString();
      executionsDb.insertRun({
        run_id: runId,
        task_id: task.task_id,
        principal_key: task.principal_key,
        request_id: `manual-${runId}`,
        request_fingerprint: createHash('sha256').update(`manual:${runId}`).digest('hex'),
        trigger: 'manual_chat',
        attempt_no: attemptNo,
        prompt,
        state: 'running',
        stop_confirmed: 0,
        response_preview: '',
        events_path: eventsPath,
        error: null,
        started_at: now,
        ended_at: null,
      });
      const updated = executionsDb.updateTask(task.task_id, {
        state: 'running',
        stop_confirmed: 0,
        current_run_id: runId,
        error: null,
        ended_at: null,
      })!;
      if (cancel) manualCancels.set(runId, cancel);
      notifyChanged(updated);

      return {
        taskId: task.task_id,
        runId,
        workerSessionId,
        settle: async (result) => withTaskLock(task.task_id, async () => {
          manualCancels.delete(runId);
          const current = executionsDb.getTaskById(task.task_id);
          if (current?.current_run_id !== runId) return;
          const gitSummary = await collectGitSummary(current.cwd, current.base_commit_sha);
          const previousSummary = parseSummary(current.summary_json);
          const summary: TaskSummary = {
            ...gitSummary,
            responseExcerpt: previousSummary?.responseExcerpt ?? '',
          };
          const nextState: ExecutionTaskState = !result.stopped
            ? 'interrupted'
            : result.aborted ? 'cancelled' : result.success ? 'succeeded' : 'failed';
          const endedAt = new Date().toISOString();
          const settledTask = getConnection().transaction(() => {
            executionsDb.updateRun(runId, {
              state: nextState,
              stop_confirmed: result.stopped ? 1 : 0,
              error: result.error ?? null,
              ended_at: endedAt,
            });
            const row = executionsDb.updateTask(task.task_id, {
              state: nextState,
              stop_confirmed: result.stopped ? 1 : 0,
              last_head_commit_sha: gitSummary.headCommitSha ?? current.last_head_commit_sha,
              summary_json: JSON.stringify(summary),
              error: result.error ?? null,
              ended_at: endedAt,
            });
            if (row) maybeEmitTaskCallback(row, runId);
            return row;
          })();
          notifyChanged(settledTask);
        }),
      };
    });
  };

  const getTask = (input: { taskId?: string; runId?: string; cursor?: number; includeEvents?: boolean }, caller: ExecutionCaller) => {
    initialize();
    let taskRow: ExecutionTaskRow | null = null;
    let runRow: ExecutionRunRow | null = null;
    if (input.runId) {
      runRow = executionsDb.getRunById(input.runId);
      if (runRow) {
        taskRow = executionsDb.getTaskById(runRow.task_id);
      }
    } else if (input.taskId) {
      taskRow = executionsDb.getTaskById(input.taskId);
      if (taskRow?.current_run_id) {
        runRow = executionsDb.getRunById(taskRow.current_run_id);
      }
    } else {
      throw new AppError('必须提供 taskId 或 runId', { code: 'INVALID_INPUT', statusCode: 400 });
    }
    const task = assertTaskOwnership(taskRow, caller);
    const runs = executionsDb.listRunsByTaskId(task.task_id).map(toRunView);
    const targetRun = runRow ?? (task.current_run_id ? executionsDb.getRunById(task.current_run_id) : null);
    const page = input.includeEvents === false || !targetRun
      ? { events: [], cursor: input.cursor ?? 0, hasMore: false }
      : readEventsPage(targetRun.events_path, input.cursor ?? 0);
    return {
      ...toTaskView(task),
      runs,
      events: page.events,
      cursor: page.cursor,
      hasMore: page.hasMore,
    };
  };

  const listTasks = (input: {
    projectPath?: string;
    coordinatorSessionId?: string;
    batchId?: string;
    states?: ExecutionTaskState[];
    limit?: number;
  }, caller: ExecutionCaller) => {
    initialize();
    const rows = executionsDb.listTasks({
      ...(caller.callerType === 'ui'
        ? (caller.userId !== null ? { userId: caller.userId } : {})
        : { principalKey: caller.principalKey }),
      projectPath: input.projectPath ? path.resolve(input.projectPath) : undefined,
      coordinatorSessionId: input.coordinatorSessionId,
      batchId: input.batchId,
      states: input.states,
      limit: input.limit,
    });
    return { tasks: rows.map(toTaskView) };
  };

  const cancelTask = async (input: { taskId?: string; runId?: string; requestId?: string; reason?: string }, caller: ExecutionCaller) => {
    initialize();
    const providedCount = [input.taskId, input.runId, input.requestId].filter(Boolean).length;
    if (providedCount !== 1) {
      throw new AppError('取消须且只能指定 taskId、runId 或 requestId', { code: 'INVALID_INPUT', statusCode: 400 });
    }

    if (input.requestId) {
      executionsDb.putCancellationTombstone({
        principalKey: caller.principalKey,
        requestId: input.requestId,
        userId: caller.userId,
        reason: input.reason ?? 'cancelled_via_request_id',
      });
      const byReq = executionsDb.getRunByPrincipalRequest(caller.principalKey, input.requestId);
      if (!byReq) {
        return { requestId: input.requestId, state: 'cancelled' as const, stopConfirmed: true };
      }
      input = { runId: byReq.run_id, reason: input.reason };
    }

    let taskRow: ExecutionTaskRow | null = null;
    if (input.runId) {
      const runRow = executionsDb.getRunById(input.runId);
      if (runRow) taskRow = executionsDb.getTaskById(runRow.task_id);
    } else if (input.taskId) {
      taskRow = executionsDb.getTaskById(input.taskId);
    }
    const task = assertTaskOwnership(taskRow, caller);

    if (input.runId && input.runId !== task.current_run_id) {
      throw new AppError('该轮次已结束，不能取消后续轮次', { code: 'STALE_RUN', statusCode: 409 });
    }

    // Case 1: still waiting in queue (never started a process or worktree).
    if (task.state === 'queued' && scheduler.cancelQueued(task.task_id)) {
      const now = new Date().toISOString();
      const updated = getConnection().transaction(() => {
        if (task.current_run_id) {
          executionsDb.updateRun(task.current_run_id, {
            state: 'cancelled',
            stop_confirmed: 1,
            error: input.reason ?? '排队期间已取消',
            ended_at: now,
          });
        }
        const row = executionsDb.updateTask(task.task_id, {
          state: 'cancelled',
          stop_confirmed: 1,
          error: input.reason ?? '排队期间已取消',
          ended_at: now,
        })!;
        maybeEmitTaskCallback(row, task.current_run_id);
        return row;
      })();
      notifyChanged(updated);
      return toTaskView(updated);
    }

    // Recovery: an unconfirmed stop froze the task (interrupted accepts no
    // continue, cleanup, or cancel of its own). Once the runtime is actually
    // idle, an explicit cancel closes the record out instead of leaving a
    // permanent brick; the worktree itself is untouched and merge/cleanup
    // still re-check live session work before acting. A postCreate group
    // whose exit was never confirmed is killed first — settling (and then
    // cleaning up) while its children run would delete a live worktree.
    const pendingPostCreate = unconfirmedPostCreates.get(task.task_id);
    if (pendingPostCreate) {
      const killed = await pendingPostCreate.terminate();
      if (!killed.stopped) {
        const latest = executionsDb.getTaskById(task.task_id) ?? task;
        return toTaskView(latest);
      }
      unconfirmedPostCreates.delete(task.task_id);
    }
    if (task.state === 'interrupted' && task.stop_confirmed !== 1
      && !activeExecutions.has(task.task_id)
      && (!task.worker_session_id || !dependencies.isSessionBusy(task.worker_session_id))) {
      const now = new Date().toISOString();
      const reason = input.reason ?? '停止已在事后确认';
      const updated = getConnection().transaction(() => {
        if (task.current_run_id) {
          executionsDb.updateRun(task.current_run_id, {
            state: 'cancelled',
            stop_confirmed: 1,
            error: reason,
            ended_at: now,
          });
        }
        const row = executionsDb.updateTask(task.task_id, {
          state: 'cancelled',
          stop_confirmed: 1,
          error: reason,
          ended_at: now,
        })!;
        maybeEmitTaskCallback(row, task.current_run_id);
        return row;
      })();
      notifyChanged(updated);
      return toTaskView(updated);
    }

    const cancelManual = task.current_run_id && manualCancels.get(task.current_run_id);
    if (cancelManual) await cancelManual();
    const active = activeExecutions.get(task.task_id);
    if (active && active.runId === task.current_run_id) {
      active.cancelRequested = true;
      if (active.postCreateHandle) {
        const result = await active.postCreateHandle.cancel();
        if (!result.stopped) {
          // The group may still be alive: register the handle so a later
          // post-hoc cancel terminates it before any cleanup can run.
          unconfirmedPostCreates.set(task.task_id, active.postCreateHandle);
          const updated = executionsDb.updateTask(task.task_id, {
            state: 'interrupted',
            stop_confirmed: 0,
            error: '取消 postCreate 未能确认子进程组退出，已保留工作树现场',
          })!;
          notifyChanged(updated);
          return toTaskView(updated);
        }
      } else if (active.cancelRun) {
        await active.cancelRun().catch((error) => {
          console.error(`[ExecutionKernel] Cancel run failed for ${task.task_id}`, error);
        });
      }
    }

    const latest = executionsDb.getTaskById(task.task_id) ?? task;
    return toTaskView(latest);
  };

  const mergeTask = async (input: {
    taskId: string;
    expectedHeadSha?: string;
    squash?: boolean;
    message?: string;
    removeAfterMerge?: boolean;
    deleteBranch?: boolean;
  }, caller: ExecutionCaller) => {
    initialize();
    if (caller.callerType === 'session') {
      assertCoordinatorCanMutate(caller.coordinatorPermissionMode);
    }
    const initial = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
    return withTaskLock(initial.task_id, async () => {
      const task = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
      assertTaskIdleForMutation(task);
      if (task.workspace_mode !== 'worktree' || !task.worktree_path || task.worktree_cleaned_at) {
        throw new AppError('任务没有可合并的活动工作树', { code: 'TASK_WORKTREE_UNAVAILABLE', statusCode: 409 });
      }
      const outcome = await mergeExecutionWorktree({
        projectPath: task.project_path,
        worktreePath: task.worktree_path,
        expectedBaseBranch: task.base_branch,
        baseCommitSha: task.base_commit_sha,
        expectedSourceBranch: task.worktree_branch,
        expectedHeadSha: input.expectedHeadSha ?? task.last_head_commit_sha,
        squash: input.squash,
        message: input.message,
        removeAfterMerge: input.removeAfterMerge,
        deleteBranch: input.deleteBranch ?? false,
      });
      if (input.removeAfterMerge && outcome.outcome === 'merged') {
        executionsDb.updateTask(task.task_id, { worktree_cleaned_at: new Date().toISOString() });
        notifyChanged(executionsDb.getTaskById(task.task_id));
      }
      return outcome;
    });
  };

  const cleanupTask = async (input: { taskId: string; deleteBranch?: boolean; force?: boolean }, caller: ExecutionCaller) => {
    initialize();
    if (caller.callerType === 'session') {
      assertCoordinatorCanMutate(caller.coordinatorPermissionMode);
    }
    const initial = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
    return withTaskLock(initial.task_id, async () => {
      const task = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
      if (!input.force) {
        assertTaskIdleForMutation(task);
      } else if (!isExecutionTerminalState(task.state)) {
        throw new AppError('非终态任务不能强制清理工作树', { code: 'TASK_ACTIVE_WORK', statusCode: 409 });
      } else if (task.worker_session_id && dependencies.isSessionBusy(task.worker_session_id)) {
        throw new AppError('Worker 会话仍有在途回合或后台工作', { code: 'TASK_ACTIVE_WORK', statusCode: 409 });
      }
      if (!task.worktree_path || task.worktree_cleaned_at || !task.worktree_branch) {
        throw new AppError('任务没有关联的工作树', { code: 'TASK_WORKTREE_UNAVAILABLE', statusCode: 409 });
      }
      const removed = await cleanupExecutionWorktree({
        expectedBranch: task.worktree_branch,
        projectPath: task.project_path,
        worktreePath: task.worktree_path,
        deleteBranch: input.deleteBranch ?? false,
        force: input.force ?? false,
      });
      const cleanedAt = new Date().toISOString();
      const updated = executionsDb.updateTask(task.task_id, { worktree_cleaned_at: cleanedAt });
      notifyChanged(updated);
      return {
        removedPath: removed.removedPath,
        branchDeleted: removed.branchDeleted,
        cleanedAt,
      };
    });
  };

  // ---------------- Legacy 5-tool projection ----------------
  const toLegacyRecord = (task: TaskView, run?: RunView | null) => ({
    version: 1 as const,
    runId: run?.runId ?? task.currentRunId ?? task.taskId,
    sessionId: task.workerSessionId ?? task.taskId,
    requestId: run?.requestId ?? task.requestId,
    fingerprint: '',
    provider: task.provider,
    model: task.model,
    cwd: task.cwd,
    state: projectLegacyState(run?.state ?? task.state),
    stopConfirmed: run ? run.stopConfirmed : task.stopConfirmed,
    response: executionsDb.getRunById(run?.runId ?? task.currentRunId ?? task.taskId)?.response_preview
      ?? run?.responsePreview ?? task.summary?.responseExcerpt ?? '',
    ...((run?.error ?? task.error) ? { error: run?.error ?? task.error } : {}),
    startedAt: run?.startedAt ?? task.startedAt ?? task.createdAt,
    ...((run?.endedAt ?? task.endedAt) ? { endedAt: run?.endedAt ?? task.endedAt } : {}),
  });

  // v1 hashed the validated arguments in schema order, including the canonical cwd.
  const replayLegacyRequest = (raw: {
    requestId: string; provider: string; model: string; cwd: string; prompt: string;
    permissionMode?: string; sessionId?: string;
  }, caller: ExecutionCaller) => {
    initialize();
    const run = executionsDb.getRunByPrincipalRequest(caller.principalKey, raw.requestId);
    if (!run) return null;
    const fingerprint = createHash('sha256').update(JSON.stringify({
      requestId: raw.requestId, provider: raw.provider, model: raw.model,
      cwd: canonicalizeProjectPath(raw.cwd, caller), prompt: raw.prompt,
      permissionMode: raw.permissionMode ?? 'default', sessionId: raw.sessionId,
    })).digest('hex');
    if (run.request_fingerprint !== fingerprint) return null;
    const task = assertTaskOwnership(executionsDb.getTaskById(run.task_id), caller);
    return toLegacyRecord(toTaskView(task), toRunView(run));
  };

  const listCallbacks = (filters: { status?: ExecutionCallbackRow['status']; coordinatorSessionId?: string; userId?: number; limit?: number }) => {
    initialize();
    return executionsDb.listCallbacks(filters).map((row) => ({
      callbackId: row.callback_id,
      taskId: row.task_id,
      runId: row.run_id,
      batchId: row.batch_id,
      coordinatorSessionId: row.coordinator_session_id,
      payload: JSON.parse(row.payload_json) as unknown,
      status: row.status,
      attempts: row.attempts,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  };

  const requireReviewCallback = (callbackId: string, userId: number) => {
    initialize();
    const [row] = executionsDb.listCallbacks({ callbackId, userId });
    if (!row) throw new AppError('回调记录不存在', { code: 'CALLBACK_NOT_FOUND', statusCode: 404 });
    if (row.status !== 'needs_review') throw new AppError('回调不在待确认状态', { code: 'CALLBACK_STATE', statusCode: 409 });
    return row;
  };

  const retryCallback = (callbackId: string, userId: number) => {
    const row = requireReviewCallback(callbackId, userId);
    executionsDb.updateCallbackStatus([callbackId], 'pending', { leaseOwner: null, leaseExpiresAtMs: null, lastError: null });
    dependencies.onCallbackEnqueued?.(row.coordinator_session_id);
    return executionsDb.getCallbackById(callbackId);
  };

  const dismissCallback = (callbackId: string, userId: number) => {
    requireReviewCallback(callbackId, userId);
    executionsDb.updateCallbackStatus([callbackId], 'cancelled', { leaseOwner: null, leaseExpiresAtMs: null });
    return executionsDb.getCallbackById(callbackId);
  };

  return {
    initialize,
    getCapabilities,
    dispatchTask,
    dispatchBatch,
    sealBatch,
    continueTask,
    getTask,
    listTasks,
    cancelTask,
    mergeTask,
    cleanupTask,
    beforeInteractiveSend,
    listCallbacks,
    retryCallback,
    dismissCallback,
    toLegacyRecord,
    async legacyStart(raw: {
      requestId: string;
      provider: string;
      model: string;
      cwd: string;
      prompt: string;
      permissionMode?: 'default' | 'bypassPermissions';
    }, caller: ExecutionCaller) {
      const replay = replayLegacyRequest(raw, caller);
      if (replay) return replay;
      const task = await dispatchTask({
        ...raw,
        workspaceMode: 'inplace',
        notifyMode: 'none',
      }, caller, { preallocateSession: true });
      return toLegacyRecord(task);
    },
    async legacyContinue(raw: {
      sessionId: string;
      requestId: string;
      provider: string;
      model: string;
      cwd: string;
      prompt: string;
      permissionMode?: 'default' | 'bypassPermissions';
    }, caller: ExecutionCaller) {
      const replay = replayLegacyRequest(raw, caller);
      if (replay) return replay;
      const task = executionsDb.getTaskByWorkerSessionId(raw.sessionId);
      if (!task || task.principal_key !== caller.principalKey) {
        throw new AppError('原会话不存在或不属于该主体', { code: 'TASK_NOT_FOUND', statusCode: 404 });
      }
      const canonicalCwd = canonicalizeProjectPath(raw.cwd, caller);
      if (task.provider !== raw.provider || task.cwd !== canonicalCwd) {
        throw new AppError('原会话不存在或不属于该引擎和目录', { code: 'TASK_MISMATCH', statusCode: 409 });
      }
      const { task: updated, run } = await continueTask({
        taskId: task.task_id,
        requestId: raw.requestId,
        prompt: raw.prompt,
        model: raw.model,
        permissionMode: raw.permissionMode,
      }, caller);
      return toLegacyRecord(updated, run);
    },
    legacyGet(raw: { runId: string; cursor?: number }, caller: ExecutionCaller) {
      const result = getTask({ runId: raw.runId, cursor: raw.cursor ?? 0, includeEvents: true }, caller);
      const run = result.runs.find((item) => item.runId === raw.runId) ?? null;
      return {
        ...toLegacyRecord(result, run),
        events: result.events,
        cursor: result.cursor,
        hasMore: result.hasMore,
      };
    },
    async legacyCancel(raw: { runId?: string; requestId?: string }, caller: ExecutionCaller) {
      const res = await cancelTask(raw, caller);
      if ('taskId' in res) {
        return toLegacyRecord(res);
      }
      return res;
    },
    async shutdown() {
      const running = [...activeExecutions.values()];
      await Promise.allSettled(running.map(async (active) => {
        active.cancelRequested = true;
        if (active.timeoutTimer) {
          clearTimeout(active.timeoutTimer);
          active.timeoutTimer = null;
        }
        if (active.postCreateHandle) {
          await active.postCreateHandle.cancel();
        } else if (active.cancelRun) {
          await active.cancelRun();
        }
      }));
    },
  };
}
