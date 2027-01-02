/**
 * Unified execution kernel: task/run state machine, principal isolation,
 * per-task mutex, interactive manual-chat takeover, global concurrency queue,
 * process-group `postCreate` cancellation, objective Git summaries, controlled
 * merge/cleanup, and restart recovery.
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
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  executionsDb,
  projectsDb,
  sessionsDb,
  getConnection,
  isExecutionTerminalState,
} from '@/modules/database/index.js';
import { listWorktreePorcelainEntries, runGitCommand } from '@/modules/worktrees/index.js';
import type {
  ExecutionCallbackRow,
  ExecutionCaller,
  ExecutionCallerType,
  ExecutionNotifyMode,
  ExecutionRunRow,
  ExecutionTaskRow,
  ExecutionTaskState,
  ExecutionWorkspaceMode,
  KernelLaunchResult,
  LLMProvider,
  NormalizedMessage,
  WorkerPermissionMode,
  WorktreePostCreateHandle,
} from '@/shared/types.js';
import { AppError, assertProviderNotRetired, isRetiredProvider } from '@/shared/index.js';

import { ExecutionScheduler } from './execution-scheduler.service.js';
import {
  permissionModeSchema,
  getExecutionSettings,
  resolveCoordinatorWorkerPermission,
} from './execution-settings.service.js';
import {
  cleanupExecutionWorktree,
  collectGitSummary,
  createExecutionWorktree,
  mergeExecutionWorktree,
  readGitAnchors,
  readWorktreePostCreateCommands,
  spawnPostCreateProcessGroup,
} from './execution-worktree.service.js';

const EVENTS_PREVIEW_LIMIT = 64_000;
const RESPONSE_EXCERPT_LIMIT = 8_192;

type TaskDispatchInput = {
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

type TaskSummary = {
  headCommitSha: string | null;
  commitsAhead: number | null;
  uncommittedFilesCount: number | null;
  diffStat: string;
  responseExcerpt: string;
};

type TaskView = {
  promptPreview: string;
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

type RunView = {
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

type KernelDependencies = {
  directory: string;
  externalRoots: string[];
  defaultUserId(): number | null;
  capabilities(provider?: string): Promise<Array<{
    maxConcurrency?: number | null;
    provider: string;
    installed: boolean;
    supportsTaskExecution: boolean;
    supportsCoordinator: boolean;
    models: string[];
    defaultModel: string | null;
  }>>;
  /**
   * Per-model reasoning effort tiers declared by the provider's model catalog
   * (same source the composer's model menu offers). Drives dispatch-time effort
   * normalization: an effort the target model does not declare falls back to the
   * engine default instead of being recorded as if it applied. Providers whose
   * catalog is unavailable map to an empty record, which passes efforts through
   * unchanged.
   */
  modelEfforts?(provider: string): Promise<Record<string, string[]>>;
  createWorkerSession(input: {
    external: boolean;
    provider: LLMProvider;
    projectPath: string;
    prompt: string;
    /** Persisted onto the session row so manual rework turns keep the task's autonomy mode. */
    permissionMode?: WorkerPermissionMode;
    worktree?: { path: string; branch: string | null };
  }): string;
  getSession(sessionId: string): {
    isArchived?: number | boolean;
    provider: string;
    project_path: string | null;
    worktree_path: string | null;
    provider_session_id: string | null;
    permission_mode: string | null;
  } | null;
  isSessionBusy(sessionId: string, manualTurn?: boolean): boolean;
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
  timedOut: boolean;
  settled: boolean;
  approvals: Set<string>;
  newTextBlock: boolean;
  responseText: string;
  postCreateHandle: WorktreePostCreateHandle | null;
  cancelRun: (() => Promise<boolean>) | null;
  timeoutTimer: NodeJS.Timeout | null;
};

// Only substantive worker progress or approval state transitions renew the idle timer;
// periodic status / activity_state / token_budget heartbeats must not mask a hung run.
const PROGRESS_EVENT_KINDS = new Set<string>([
  'stream_delta',
  'stream_end',
  'text',
  'thinking',
  'tool_use',
  'tool_result',
  'assistant',
  'permission_request',
  'permission_resolved',
  'permission_cancelled',
  'task_notification',
  'task_status',
  'session_created',
  'turn_complete',
  'complete',
  'error',
]);

function clearActiveTimeout(active: ActiveExecution): void {
  if (!active.timeoutTimer) return;
  clearTimeout(active.timeoutTimer);
  active.timeoutTimer = null;
}

type ManualChatLease = {
  cwd: string;
  permissionMode: WorkerPermissionMode;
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
    promptPreview: row.prompt_preview ?? '',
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
  let initialized = false;

  const capacities = new Map<string, number | null>();
  const scheduler = new ExecutionScheduler(
    () => getExecutionSettings().globalConcurrencyLimit,
    provider => capacities.get(provider) ?? null,
  );
  // Admission records a provider's capacity right before it enqueues work for that
  // provider, so the scheduler never depends on a capabilities query having run first.
  const rememberCapacity = (provider: string, maxConcurrency: number | null | undefined) => {
    capacities.set(provider, maxConcurrency ?? null);
  };

  const withTaskLock = async <T>(taskId: string, fn: () => Promise<T>): Promise<T> => {
    if (approvals.has(taskId)) {
      throw new AppError('请先处理待审批操作', { code: 'TASK_APPROVAL_PENDING', statusCode: 409 });
    }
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

  // Authorization expires with the request and is never replayed after restart.
  const approvals = new Map<string, {
    id: string;
    action: 'postCreate' | 'merge' | 'cleanup';
    details: string;
    decide(approved: boolean): void;
  }>();
  const requestApproval = async (task: ExecutionTaskRow, action: 'postCreate' | 'merge' | 'cleanup', details: string, remainingMs = (task.timeout_sec ?? getExecutionSettings().taskTimeoutSec) * 1000) => {
    const approved = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => decide(false), remainingMs);
      function decide(value: boolean) {
        clearTimeout(timer);
        approvals.delete(task.task_id);
        notifyChanged(task);
        resolve(value);
      }
      approvals.set(task.task_id, { id: randomUUID(), action, details, decide });
      notifyChanged(task);
    });
    if (!approved) throw new AppError('操作被拒绝或审批超时', { code: 'APPROVAL_DENIED', statusCode: 403 });
  };

  const decideApproval = (taskId: string, id: string, approved: boolean, caller: ExecutionCaller) => {
    assertTaskNotRetired(assertTaskOwnership(executionsDb.getTaskById(taskId), caller));
    const pending = approvals.get(taskId);
    if (caller.callerType !== 'ui' || !pending || pending.id !== id) {
      throw new AppError('审批已过期', { code: 'APPROVAL_EXPIRED', statusCode: 409 });
    }
    pending.decide(approved);
  };

  const maybeEmitBatchCallback = (principalKey: string, batchId: string | null) => {
    if (!batchId) return;
    const batch = executionsDb.getBatchById(batchId);
    if (!batch || batch.principal_key !== principalKey || batch.callback_emitted === 1) return;
    const coordinatorId = batch.coordinator_session_id;
    if (!coordinatorId || isRetiredProvider(dependencies.getSession(coordinatorId)?.provider)) return;
    const tasks = executionsDb.listTasksByBatch(principalKey, batchId);
    if (tasks.length === 0) return;
    const isSealed = batch.sealed === 1;
    const reachedExpected = batch.expected_count !== null && tasks.length >= batch.expected_count;
    if (!isSealed && !reachedExpected) return;
    // A retired row is not a live worker. It must not hold a mixed batch's
    // active workers hostage, nor synthesize a completion for an old agent.
    const activeTasks = tasks.filter(task => !isRetiredProvider(task.provider));
    if (!activeTasks.length || !activeTasks.every(task => isExecutionTerminalState(task.state))) return;
    const emitted = getConnection().transaction(() => {
      if (!executionsDb.markBatchCallbackEmitted(batchId)) return;
      const consumed = executionsDb.acknowledgedBatchRuns(batchId);
      const remaining = activeTasks.filter(task => !task.current_run_id || !consumed.has(task.current_run_id));
      if (!remaining.length) return;

      executionsDb.insertCallback({
        callback_id: randomUUID(),
        task_id: null,
        run_id: null,
        batch_id: batchId,
        coordinator_session_id: coordinatorId,
        payload_json: JSON.stringify({
          type: 'batch_completed',
          batchId,
          totalTasks: remaining.length,
          tasks: remaining.map((task) => ({
            runId: task.current_run_id,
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
    if (!task.coordinator_session_id || isRetiredProvider(dependencies.getSession(task.coordinator_session_id)?.provider)) return;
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

  const initialize = () => {
    if (initialized) return;
    const recovery = getConnection().transaction(() => {
      const result = executionsDb.recoverAfterRestart(() => randomUUID());
      for (const batch of executionsDb.listUnsentBatches()) {
        maybeEmitBatchCallback(batch.principal_key, batch.batch_id);
      }
      return result;
    })();
    initialized = true;
    if (recovery.interruptedTasks || recovery.cancelledQueued) console.info('[ExecutionKernel] Recovery complete', recovery);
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

  const isTaskRetired = (task: ExecutionTaskRow): boolean =>
    isRetiredProvider(task.provider)
    || [task.coordinator_session_id, task.worker_session_id].some(
      id => id != null && isRetiredProvider(dependencies.getSession(id)?.provider)
    );

  const assertTaskNotRetired = (task: ExecutionTaskRow): void => {
    if (isTaskRetired(task)) assertProviderNotRetired('cursor');
  };

  const acknowledgeResults = (results: { taskId: string; runId: string }[], caller: ExecutionCaller) => {
    initialize();
    return getConnection().transaction(() => ({
      results: results.map(({ taskId, runId }) => {
        const task = assertTaskOwnership(executionsDb.getTaskById(taskId), caller);
        assertTaskNotRetired(task);
        const run = executionsDb.getRunById(runId);
        if (!run || run.task_id !== taskId) {
          throw new AppError('任务轮次不存在', { code: 'RUN_NOT_FOUND', statusCode: 404 });
        }
        if (!isExecutionTerminalState(run.state)) {
          throw new AppError('任务轮次尚未结束', { code: 'RUN_NOT_TERMINAL', statusCode: 409 });
        }
        return { taskId, runId, changed: executionsDb.acknowledgeResult(task, runId) };
      }),
    }))();
  };

  const assertTaskIdleForMutation = (task: ExecutionTaskRow, manualTurn = false) => {
    assertTaskNotRetired(task);
    if (!isExecutionTerminalState(task.state) || task.stop_confirmed !== 1) {
      throw new AppError('任务仍在运行或尚未确认停止', { code: 'TASK_STOP_UNCONFIRMED', statusCode: 409 });
    }
    if (task.worker_session_id && dependencies.isSessionBusy(task.worker_session_id, manualTurn)) {
      throw new AppError('Worker 会话仍有在途回合或后台工作', { code: 'TASK_ACTIVE_WORK', statusCode: 409 });
    }
  };

  const getCapabilities = async (providerFilter?: string, caller?: ExecutionCaller) => {
    assertProviderNotRetired(providerFilter);
    const entries = await dependencies.capabilities(providerFilter);
    const providers = entries.map((entry) => {
      const stats = scheduler.getProviderStats(entry.provider);
      return {
        provider: entry.provider,
        installed: entry.installed,
        supportsTaskExecution: entry.supportsTaskExecution,
        supportsCoordinator: entry.supportsCoordinator,
        maxConcurrency: entry.maxConcurrency ?? null,
        active: stats.active,
        queued: stats.queued,
        models: entry.models,
        defaultModel: entry.defaultModel,
      };
    });
    const mode = caller?.callerType === 'session'
      ? resolveCoordinatorWorkerPermission({ coordinatorPermissionMode: caller.coordinatorPermissionMode }) : 'default';
    return {
      globalMaxConcurrency: getExecutionSettings().globalConcurrencyLimit,
      globalActive: scheduler.activeCount,
      globalQueued: scheduler.queuedCount,
      defaultPermissionMode: mode,
      maxAllowedPermissionMode: caller?.callerType === 'session' ? mode : undefined,
      providers,
    };
  };

  const requireEnabled = () => {
    if (!getExecutionSettings().enabled) throw new AppError('编排已关闭', { code: 'ORCHESTRATION_DISABLED', statusCode: 409 });
  };

  /**
   * Normalizes a caller-supplied effort against the target model's catalog
   * tiers: `default`/empty collapse to null (engine default), an undeclared
   * model or tier-less catalog passes the value through to the engine adapters,
   * and anything else the model does not declare falls back to null. The stored
   * value is always what the engine will actually run with.
   */
  const resolveWorkerEffort = async (provider: string, model: string, effort?: string): Promise<string | null> => {
    if (!effort || effort === 'default') return null;
    if (!dependencies.modelEfforts) return effort;
    const efforts = await dependencies.modelEfforts(provider).catch((error: unknown): Record<string, string[]> => {
      console.warn('[Execution] Could not load effort tiers', error instanceof Error ? error.name : 'unknown');
      return {};
    });
    const allowed = efforts[model];
    return !allowed || allowed.length === 0 || allowed.includes(effort) ? effort : null;
  };

  const outside = () => new AppError('派发目录超出项目范围', {
    code: 'ORCHESTRATION_CROSS_PROJECT_FORBIDDEN', statusCode: 403,
  });

  const checkDirectory = async (root: string, cwd: string, tree?: string | null) => {
    if (realpathSync(root) !== root || realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) throw outside();
    if (!tree && isWithinRoots(cwd, [root]) && !path.relative(root, cwd).split(path.sep).includes('.worktrees')) return;
    const [main, ...linked] = await listWorktreePorcelainEntries(root, runGitCommand);
    const repo = realpathSync(main.path);
    if (!isWithinRoots(root, [repo])) throw outside();
    const entry = linked.find(item => (!tree || item.path === tree)
      && path.dirname(item.path) === path.join(repo, '.worktrees') && isWithinRoots(cwd, [item.path]));
    if (!entry) throw outside();
    const mapped = path.join(entry.path, path.relative(repo, root));
    if (!isWithinRoots(cwd, [mapped]) || realpathSync(mapped) !== mapped) throw outside();
  };

  const coordinatorPermission = (task: ExecutionTaskRow) => {
    const owner = task.coordinator_session_id && dependencies.getSession(task.coordinator_session_id);
    if (!owner || owner.isArchived || !owner.project_path) {
      throw new AppError('总控会话已归档或不存在，无法核对当前权限', {
        code: 'ORCHESTRATION_COORDINATOR_UNAVAILABLE',
        statusCode: 403,
      });
    }
    if (realpathSync(owner.project_path) !== realpathSync(task.project_path)) throw outside();
    return resolveCoordinatorWorkerPermission({ coordinatorPermissionMode: owner.permission_mode });
  };

  const taskPermission = (task: ExecutionTaskRow, requested?: WorkerPermissionMode) => {
    const previous = permissionModeSchema.parse(task.permission_mode);
    if (!task.coordinator_session_id) return requested ?? previous;
    return resolveCoordinatorWorkerPermission({
      coordinatorPermissionMode: coordinatorPermission(task),
      requested: requested ?? previous,
      clamp: requested === undefined,
    });
  };

  const verifyTask = async (task: ExecutionTaskRow) => {
    if (task.caller_type === 'external') {
      const roots = dependencies.externalRoots.filter(root => existsSync(root)).map(root => realpathSync(root));
      if (!isWithinRoots(realpathSync(task.cwd), roots) || realpathSync(task.cwd) !== task.cwd) throw outside();
      if (!task.worktree_path) return;
    }
    await checkDirectory(realpathSync(task.project_path), task.cwd, task.worktree_path);
  };

  // Commit the run, task and outbox together. Manual turns retain the prior summary without
  // attributing its response to the new run.
  const commitSettlement = (
    task: ExecutionTaskRow,
    runId: string,
    result: { state: ExecutionTaskState; stopConfirmed: boolean; error?: string },
    summary: TaskSummary,
    responsePreview?: string,
  ) => {
    const terminal = {
      state: result.state,
      stop_confirmed: result.stopConfirmed ? 1 : 0,
      error: result.error ?? null,
      ended_at: new Date().toISOString(),
    };
    const updated = getConnection().transaction(() => {
      executionsDb.updateRun(runId, responsePreview === undefined ? terminal : { ...terminal, response_preview: responsePreview });
      const row = executionsDb.updateTask(task.task_id, {
        ...terminal,
        last_head_commit_sha: summary.headCommitSha ?? task.last_head_commit_sha,
        summary_json: JSON.stringify(summary),
      });
      if (row) maybeEmitTaskCallback(row, runId);
      return row;
    })();
    notifyChanged(updated);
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
      timedOut: false,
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
      clearActiveTimeout(active);
      activeExecutions.delete(taskId);

      const task = executionsDb.getTaskById(taskId);
      if (!task) return;
      const gitSummary = await collectGitSummary(task.cwd, task.base_commit_sha);
      const summary: TaskSummary = {
        ...gitSummary,
        responseExcerpt: active.responseText.slice(-RESPONSE_EXCERPT_LIMIT),
      };
      commitSettlement(task, runId, result, summary, summary.responseExcerpt);
    };

    try {
      let task = executionsDb.getTaskById(taskId);
      if (!task) return;
      assertTaskNotRetired(task);
      if (task.worker_session_id) assertProviderNotRetired(dependencies.getSession(task.worker_session_id)?.provider);
      task = executionsDb.updateTask(taskId, { permission_mode: taskPermission(task) })!;

      const timeoutSec = task.timeout_sec ?? getExecutionSettings().taskTimeoutSec;
      const idleTimeoutMs = timeoutSec * 1000;
      const armIdleTimer = () => {
        clearActiveTimeout(active);
        // Pause while waiting for user approval, already timed out, or once cancellation/settlement starts.
        if (active.settled || active.cancelRequested || active.timedOut || active.approvals.size > 0 || !active.cancelRun || idleTimeoutMs <= 0) {
          return;
        }
        active.timeoutTimer = setTimeout(() => {
          active.timeoutTimer = null;
          if (active.settled || active.cancelRequested || active.timedOut || active.approvals.size > 0) return;
          active.timedOut = true;
          void active.cancelRun?.().then((accepted) => {
            if (!accepted && !active.settled && !active.cancelRequested) {
              // Engine rejected cancellation and kept running: clear timedOut and resume inactivity monitoring.
              active.timedOut = false;
              armIdleTimer();
            }
          }).catch((error) => {
            console.error(`[ExecutionKernel] Idle timeout cancel failed for ${taskId}`, error);
            if (!active.settled && !active.cancelRequested) {
              active.timedOut = false;
              armIdleTimer();
            }
          });
        }, idleTimeoutMs);
        active.timeoutTimer.unref?.();
      };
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
        const [main] = await listWorktreePorcelainEntries(task.project_path, runGitCommand);
        const repositoryRoot = realpathSync(main.path);
        if (!isWithinRoots(task.cwd, [repositoryRoot])) throw outside();
        if (task.caller_type === 'external' && !isWithinRoots(repositoryRoot, dependencies.externalRoots.map(root => realpathSync(root)))) throw outside();
        const created = await createExecutionWorktree({
          projectPath: task.project_path,
          branch,
          baseBranch: task.base_branch,
        });
        task = executionsDb.updateTask(taskId, {
          cwd: path.join(created.worktreePath, path.relative(repositoryRoot, task.cwd)),
          worktree_path: created.worktreePath,
          worktree_branch: created.worktreeBranch,
          base_branch: created.baseBranch,
          base_commit_sha: created.baseCommitSha,
          worktree_created: 1,
        })!;

        // Optional authorized postCreate commands run inside isolated POSIX process groups.
        const settings = getExecutionSettings();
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
        try {
          await verifyTask(task);
        } catch (error) {
          await rollback();
          throw error;
        }
        const shouldRunPostCreate = !options.skipWorktreeInit && settings.allowWorktreePostCreate;
        if (shouldRunPostCreate) {
          const commands = readWorktreePostCreateCommands(task.project_path);
          const scriptRoot = path.join(created.worktreePath, path.relative(repositoryRoot, realpathSync(task.project_path)));
          for (const command of commands) {
            if (active.cancelRequested) {
              await rollback();
              await finalize({ state: 'cancelled', stopConfirmed: true, error: '任务在 postCreate 前已取消并回滚工作树' });
              return;
            }
            await verifyTask(task);
            if (!getExecutionSettings().allowWorktreePostCreate || realpathSync(scriptRoot) !== scriptRoot ||
              JSON.stringify(commands) !== JSON.stringify(readWorktreePostCreateCommands(projectPath))) {
              throw new AppError('初始化授权或脚本已更改', { code: 'POST_CREATE_CHANGED', statusCode: 409 });
            }
            if (active.cancelRequested) {
              await rollback();
              await finalize({ state: 'cancelled', stopConfirmed: true });
              return;
            }
            const log = eventsFileForRun(runId);
            ensureEventsFile(log);
            appendFileSync(log, '{"kind":"post_create_started"}\n', { flush: true });
            const handle = spawnPostCreateProcessGroup(command, scriptRoot, { timeoutMs: Math.min(180_000, idleTimeoutMs) });
            active.postCreateHandle = handle;
            const postResult = await handle.done;
            active.postCreateHandle = null;
            // An unconfirmed exit may leave the group alive past the active
            // entry; remember the handle so post-hoc confirmation kills it
            // before the task can ever be settled or cleaned up.
            if (postResult.stopped) {
              appendFileSync(log, '{"kind":"post_create_stopped"}\n', { flush: true });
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

      await verifyTask(task);
      if (active.cancelRequested) {
        await finalize({ state: 'cancelled', stopConfirmed: true });
        return;
      }
      task = executionsDb.updateTask(taskId, { permission_mode: taskPermission(task) })!;
      let workerSessionId = task.worker_session_id;
      if (!workerSessionId) {
        workerSessionId = dependencies.createWorkerSession({
          external: task.caller_type === 'external',
          provider: task.provider as LLMProvider,
          projectPath: task.project_path,
          prompt,
          permissionMode: task.permission_mode as WorkerPermissionMode | undefined,
          ...(task.worktree_path ? { worktree: { path: task.worktree_path, branch: task.worktree_branch } } : {}),
        });
        task = executionsDb.updateTask(taskId, { worker_session_id: workerSessionId })!;
      }

      sessionsDb.setSessionPermissionMode(workerSessionId, task.permission_mode);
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
        if (active.approvals.size > 0) {
          clearActiveTimeout(active);
        } else if (typeof kind === 'string' && PROGRESS_EVENT_KINDS.has(kind)) {
          armIdleTimer();
        }
        if (kind === 'stream_end') {
          active.newTextBlock = true;
        }
        if (kind === 'stream_delta' && record.role !== 'user' && !record.parentToolUseId) {
          const delta = typeof record.content === 'string' ? record.content : record.text;
          if (typeof delta === 'string') {
            active.responseText = ((active.newTextBlock ? '' : active.responseText) + delta).slice(-RESPONSE_EXCERPT_LIMIT);
            active.newTextBlock = false;
          }
        }
        if (kind === 'text' && record.role !== 'user' && !record.parentToolUseId) {
          const text = typeof record.content === 'string' ? record.content : record.text;
          if (typeof text === 'string') {
            active.responseText = text.slice(-RESPONSE_EXCERPT_LIMIT);
          }
        }
        const json = JSON.stringify(message);
        const eventJson = Buffer.byteLength(json) <= EVENTS_PREVIEW_LIMIT
          ? json
          : JSON.stringify({ kind, truncated: true, preview: json.slice(0, 8000) });
        appendFileSync(eventsPath, `${eventJson}\n`, { mode: 0o600 });
        if (nextState) {
          executionsDb.updateTask(taskId, { state: nextState });
          executionsDb.updateRun(runId, { state: nextState });
          notifyChanged(executionsDb.getTaskById(taskId));
        }
      };

      if (options.trigger === 'continue' && !sessionRow?.provider_session_id) {
        throw new AppError('PROVIDER_SESSION_LOST', { code: 'PROVIDER_SESSION_LOST', statusCode: 409 });
      }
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
        strictResume: options.trigger === 'continue',
        userId: task.user_id,
      }, onEvent);
      active.cancelRun = launchHandle.cancel;
      armIdleTimer();

      const outcome = await launchHandle.done;
      if (!outcome.stopped) {
        const error = active.timedOut
          ? (outcome.error
            ? `任务连续 ${timeoutSec} 秒无活动，超时取消但未确认停止（${outcome.error}）`
            : `任务连续 ${timeoutSec} 秒无活动，超时取消但未确认停止`)
          : (outcome.error ?? '执行未确认停止');
        await finalize({
          state: 'interrupted',
          stopConfirmed: false,
          error,
        });
        return;
      }
      const terminalState: ExecutionTaskState = outcome.cancelled === true
        ? 'cancelled'
        : outcome.success ? 'succeeded' : 'failed';
      const error = outcome.error ?? (active.timedOut && terminalState === 'cancelled'
        ? `任务连续 ${timeoutSec} 秒无活动，已超时取消`
        : undefined);
      await finalize({
        state: terminalState,
        stopConfirmed: true,
        ...(error ? { error } : {}),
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

  // Async validation produces a synchronous admission step. Run all admissions
  // in one transaction, then start workers only after that transaction commits.
  const prepareDispatch = async (rawInput: TaskDispatchInput, caller: ExecutionCaller) => {
    initialize();
    if (caller.callerType !== 'external') requireEnabled();
    if (caller.callerType === 'session' && (caller.depth ?? 0) !== 0) {
      throw new AppError('Worker 会话禁止递归派发子任务', { code: 'ORCHESTRATION_RECURSION_FORBIDDEN', statusCode: 403 });
    }

    assertProviderNotRetired(rawInput.provider);

    // A coordinator may only name its own main project; anything else is out of scope.
    if (caller.callerType === 'session' && rawInput.projectPath !== undefined) {
      const supplied = existsSync(rawInput.projectPath) ? realpathSync(rawInput.projectPath) : null;
      const own = caller.projectPath && existsSync(caller.projectPath) ? realpathSync(caller.projectPath) : null;
      if (supplied === null || supplied !== own) throw outside();
    }
    const rawProjectPath = caller.callerType === 'session' ? caller.projectPath
      : caller.callerType === 'ui' ? rawInput.projectPath : rawInput.projectPath ?? rawInput.cwd;
    if (!rawProjectPath) {
      throw new AppError('projectPath 或 cwd 必填', { code: 'PROJECT_PATH_REQUIRED', statusCode: 400 });
    }
    const projectPath = canonicalizeProjectPath(rawProjectPath, caller);
    let registeredPath = projectPath;
    const workspaceMode: ExecutionWorkspaceMode = rawInput.workspaceMode ?? (caller.callerType === 'external' ? 'inplace' : 'worktree');
    const cwd = canonicalizeProjectPath(rawInput.cwd ?? projectPath, caller);
    if (caller.callerType !== 'external') {
      const project = projectsDb.getProjectPath(rawProjectPath) ?? projectsDb.getProjectPath(projectPath);
      if (!project || project.isArchived || (rawInput.projectPath && realpathSync(rawInput.projectPath) !== projectPath)) throw outside();
      registeredPath = project.project_path;
      if (workspaceMode === 'worktree' && (!isWithinRoots(cwd, [projectPath]) || path.relative(projectPath, cwd).split(path.sep).includes('.worktrees'))) throw outside();
      if (caller.callerType === 'ui' && !isWithinRoots(cwd, [projectPath])) throw outside();
      await checkDirectory(projectPath, cwd);
    } else if (workspaceMode === 'worktree' && !isWithinRoots(cwd, [projectPath])) throw outside();

    const permissionMode: WorkerPermissionMode = caller.callerType === 'session'
      ? resolveCoordinatorWorkerPermission({
        requested: rawInput.permissionMode,
        coordinatorPermissionMode: caller.coordinatorPermissionMode,
      })
      : (rawInput.permissionMode ?? 'acceptEdits');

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
      permissionMode: rawInput.permissionMode ?? null,
      timeoutSec: rawInput.timeoutSec ?? null,
      skipWorktreeInit: rawInput.skipWorktreeInit ?? false,
      expectedBatchCount: rawInput.expectedBatchCount ?? null,
      batchId: rawInput.batchId ?? null,
      notifyMode,
    })).digest('hex');

    const existing = executionsDb.getTaskByPrincipalRequest(caller.principalKey, rawInput.requestId);
    if (existing) {
      if (existing.request_fingerprint !== fingerprint) {
        throw new AppError('requestId 已用于不同的执行请求', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
      }
      return () => () => toTaskView(existing);
    }

    if (executionsDb.hasCancellationTombstone(caller.principalKey, rawInput.requestId)) {
      throw new AppError('执行请求已取消', { code: 'REQUEST_CANCELLED', statusCode: 409 });
    }

    const caps = await getCapabilities(rawInput.provider);
    const capability = caps.providers.find((entry) => entry.provider === rawInput.provider);
    if (!capability || !capability.installed || !capability.supportsTaskExecution) {
      throw new AppError(`provider "${rawInput.provider}" 不支持执行或未安装`, { code: 'PROVIDER_UNSUPPORTED', statusCode: 400 });
    }
    rememberCapacity(capability.provider, capability.maxConcurrency);
    const model = rawInput.model?.trim() || capability.defaultModel || capability.models[0];
    if (!model) {
      throw new AppError(`provider "${rawInput.provider}" 无可用模型`, { code: 'MODEL_UNAVAILABLE', statusCode: 400 });
    }
    if (capability.models.length > 0 && rawInput.model && !capability.models.includes(rawInput.model)) {
      throw new AppError('model 不在引擎模型列表中', { code: 'MODEL_UNSUPPORTED', statusCode: 400 });
    }
    const effort = await resolveWorkerEffort(rawInput.provider, model, rawInput.effort);

    return () => {
      if (caller.callerType !== 'external') requireEnabled();
      const concurrent = executionsDb.getTaskByPrincipalRequest(caller.principalKey, rawInput.requestId);
      if (concurrent) {
        if (concurrent.request_fingerprint !== fingerprint) {
          throw new AppError('requestId 已用于不同的执行请求', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
        }
        return () => toTaskView(concurrent);
      }
      if (executionsDb.hasCancellationTombstone(caller.principalKey, rawInput.requestId)) {
        throw new AppError('执行请求已取消', { code: 'REQUEST_CANCELLED', statusCode: 409 });
      }

      let expectedCount: number | null = null;
      if (rawInput.batchId) {
        const batch = executionsDb.getBatchById(rawInput.batchId);
        if (batch && (batch.principal_key !== caller.principalKey || batch.sealed ||
          (batch.expected_count && rawInput.expectedBatchCount && batch.expected_count !== rawInput.expectedBatchCount))) {
          throw new AppError('批次冲突或已封存', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
        }
        expectedCount = executionsDb.ensureBatch({
          batchId: rawInput.batchId,
          principalKey: caller.principalKey,
          coordinatorSessionId: caller.coordinatorSessionId ?? null,
          expectedCount: rawInput.expectedBatchCount ?? null,
        }).expected_count;
      }

      if (executionsDb.getRunByPrincipalRequest(caller.principalKey, rawInput.requestId)) {
        throw new AppError('请求编号已用于续跑', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
      }
      const taskId = randomUUID();
      const runId = randomUUID();
      const eventsPath = eventsFileForRun(runId);
      let workerSessionId: string | null = null;
      if (workspaceMode === 'inplace') {
        workerSessionId = dependencies.createWorkerSession({
          external: caller.callerType === 'external',
          provider: rawInput.provider as LLMProvider,
          projectPath: registeredPath,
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
          project_path: registeredPath,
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
          effort,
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

      if (rawInput.batchId && expectedCount &&
          executionsDb.listTasksByBatch(caller.principalKey, rawInput.batchId).length >= expectedCount) {
        executionsDb.sealBatch(caller.principalKey, rawInput.batchId);
      }
      return () => {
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
    };
  };

  const dispatchTask = async (input: TaskDispatchInput, caller: ExecutionCaller) => {
    const admit = await prepareDispatch(input, caller);
    const start = getConnection().transaction(admit)();
    return start();
  };

  const dispatchBatch = async (input: { batchId: string; tasks: TaskDispatchInput[] }, caller: ExecutionCaller) => {
    if (!input.tasks.length || new Set(input.tasks.map(item => item.requestId)).size !== input.tasks.length) {
      throw new AppError('批次为空或请求重复', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
    }
    const admissions = await Promise.all(input.tasks.map(item => prepareDispatch({
      ...item, batchId: input.batchId, expectedBatchCount: input.tasks.length,
      notifyMode: item.notifyMode ?? 'batch',
    }, caller)));
    const starts = getConnection().transaction(() => {
      const result = admissions.map(admit => admit());
      if (executionsDb.listTasksByBatch(caller.principalKey, input.batchId).length !== input.tasks.length) {
        throw new AppError('批次成员冲突', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
      }
      executionsDb.sealBatch(caller.principalKey, input.batchId);
      return result;
    })();
    return { batchId: input.batchId, sealed: true, tasks: starts.map(start => start()) };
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
      assertTaskNotRetired(task);
      const fingerprint = createHash('sha256').update(JSON.stringify({
        taskId: input.taskId,
        prompt: input.prompt,
        model: input.model ?? null,
        effort: input.effort ?? null,
        permissionMode: input.permissionMode ?? null,
        timeoutSec: input.timeoutSec ?? null,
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
      if (caller.callerType !== 'external') requireEnabled();

      assertTaskIdleForMutation(task);
      const session = task.worker_session_id ? dependencies.getSession(task.worker_session_id) : null;
      assertProviderNotRetired(session?.provider);
      if (!task.worker_session_id || !session?.provider_session_id) {
        throw new AppError('原任务尚未建立原生会话，请重新派发', { code: 'TASK_SESSION_NOT_ESTABLISHED', statusCode: 409 });
      }
      if (task.workspace_mode === 'worktree' && (task.worktree_cleaned_at || !task.worktree_path || !existsSync(task.worktree_path))) {
        throw new AppError('原任务工作树已被清理或不存在', { code: 'TASK_WORKTREE_UNAVAILABLE', statusCode: 409 });
      }

      await verifyTask(task);
      const { providers } = await getCapabilities(task.provider);
      const provider = providers.find(entry => entry.provider === task.provider);
      if (!provider?.installed || !provider.supportsTaskExecution) {
        throw new AppError('引擎不可用', { code: 'PROVIDER_UNSUPPORTED', statusCode: 400 });
      }
      rememberCapacity(provider.provider, provider.maxConcurrency);
      const model = input.model ?? task.model;
      if (!model || (provider.models.length && !provider.models.includes(model))) {
        throw new AppError('模型不可用', { code: 'MODEL_UNSUPPORTED', statusCode: 400 });
      }
      // Only an explicitly passed effort is normalized; the task's stored value
      // was already normalized at dispatch and must not be rewritten here.
      const effort = input.effort !== undefined
        ? await resolveWorkerEffort(task.provider, model, input.effort)
        : task.effort;
      if (caller.callerType !== 'external') requireEnabled();
      if (executionsDb.hasCancellationTombstone(caller.principalKey, input.requestId)) {
        throw new AppError('续跑请求已取消', { code: 'REQUEST_CANCELLED', statusCode: 409 });
      }
      if (executionsDb.getRunByPrincipalRequest(caller.principalKey, input.requestId)) {
        throw new AppError('续跑请求编号已使用', { code: 'REQUEST_ID_CONFLICT', statusCode: 409 });
      }
      const permissionMode = taskPermission(task, input.permissionMode);

      const runId = randomUUID();
      const attemptNo = executionsDb.getNextAttemptNo(task.task_id);
      const eventsPath = eventsFileForRun(runId);
      ensureEventsFile(eventsPath);
      const now = new Date().toISOString();

      const { run, updated } = getConnection().transaction(() => {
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

        if (task.current_run_id) executionsDb.acknowledgeResult(task, task.current_run_id);
        const updated = executionsDb.updateTask(task.task_id, {
          state: 'queued',
          stop_confirmed: 0,
          current_run_id: runId,
          // A sealed batch already reported its result. Persist per-run delivery for rework and recovery.
          notify_mode: task.notify_mode === 'batch' && task.batch_id && executionsDb.getBatchById(task.batch_id)?.callback_emitted
            ? 'each' : task.notify_mode,
          model: input.model ?? task.model,
          effort,
          permission_mode: permissionMode,
          timeout_sec: input.timeoutSec ?? task.timeout_sec,
          error: null,
          ended_at: null,
        })!;

        return { run, updated };
      })();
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
  const beforeInteractiveSend = async (
    workerSessionId: string,
    prompt: string,
    cancel?: () => Promise<boolean>,
    requestedPermissionMode?: string,
  ): Promise<ManualChatLease | null> => {
    initialize();
    const initial = executionsDb.getTaskByWorkerSessionId(workerSessionId);
    if (!initial) return null;

    return withTaskLock(initial.task_id, async () => {
      const task = executionsDb.getTaskById(initial.task_id);
      if (!task) return null;
      assertTaskNotRetired(task);
      assertProviderNotRetired(dependencies.getSession(workerSessionId)?.provider);
      assertTaskIdleForMutation(task, true);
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
      requireEnabled();
      await verifyTask(task);
      const parsedRequested = requestedPermissionMode !== undefined
        ? permissionModeSchema.safeParse(requestedPermissionMode)
        : null;
      const permissionMode = parsedRequested?.success
        ? parsedRequested.data
        : taskPermission(task);
      sessionsDb.setSessionPermissionMode(workerSessionId, permissionMode);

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
        permission_mode: permissionMode,
        current_run_id: runId,
        error: null,
        ended_at: null,
      })!;
      if (cancel) manualCancels.set(runId, cancel);
      notifyChanged(updated);

      return {
        taskId: task.task_id,
        cwd: task.cwd,
        permissionMode,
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
          commitSettlement(current, runId, {
            state: nextState, stopConfirmed: result.stopped, error: result.error,
          }, summary);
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
      approvalIds: caller.callerType === 'ui' ? [...approvals.keys()] : undefined,
    });
    return { tasks: rows.map(row => {
      const pending = caller.callerType === 'ui' ? approvals.get(row.task_id) : undefined;
      return {
        ...toTaskView(row),
        approval: pending && { id: pending.id, action: pending.action, details: pending.details },
      };
    }) };
  };

  const cancelTask = async (input: { taskId?: string; runId?: string; requestId?: string; reason?: string; confirmStopped?: boolean }, caller: ExecutionCaller) => {
    initialize();
    const providedCount = [input.taskId, input.runId, input.requestId].filter(Boolean).length;
    if (providedCount !== 1) {
      throw new AppError('取消须且只能指定 taskId、runId 或 requestId', { code: 'INVALID_INPUT', statusCode: 400 });
    }

    if (input.requestId) {
      const byReq = executionsDb.getRunByPrincipalRequest(caller.principalKey, input.requestId);
      if (byReq) assertTaskNotRetired(assertTaskOwnership(executionsDb.getTaskById(byReq.task_id), caller));
      executionsDb.putCancellationTombstone({
        principalKey: caller.principalKey,
        requestId: input.requestId,
        userId: caller.userId,
        reason: input.reason ?? 'cancelled_via_request_id',
      });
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
    assertTaskNotRetired(task);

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
      if (!pendingPostCreate && !task.worker_session_id && task.workspace_mode === 'worktree') {
        if (caller.callerType !== 'ui' || !input.confirmStopped) {
          throw new AppError('请先核查初始化进程组已退出', { code: 'TASK_STOP_UNCONFIRMED', statusCode: 409 });
        }
        if (task.current_run_id) {
          const log = eventsFileForRun(task.current_run_id);
          ensureEventsFile(log);
          appendFileSync(log, JSON.stringify({ kind: 'stop_confirmed', userId: caller.userId, at: now }) + '\n', { flush: true });
        }
      }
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
      clearActiveTimeout(active);
      approvals.get(task.task_id)?.decide(false);
      if (active.postCreateHandle) {
        const handle = active.postCreateHandle;
        const result = await handle.cancel();
        if (!result.stopped) {
          // The group may still be alive: register the handle so a later
          // post-hoc cancel terminates it before any cleanup can run.
          unconfirmedPostCreates.set(task.task_id, handle);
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

  const authorizeMutation = async (task: ExecutionTaskRow, caller: ExecutionCaller, action: 'merge' | 'cleanup', input: { deleteBranch?: boolean }) => {
    const verifyMutationPath = async () => {
      if (action === 'merge') return verifyTask(task);
      const tree = task.worktree_path!;
      const [main, ...linked] = await listWorktreePorcelainEntries(task.project_path, runGitCommand);
      if (realpathSync(tree) !== tree || path.dirname(tree) !== path.join(realpathSync(main.path), '.worktrees') ||
          !linked.some(entry => entry.path === tree && entry.branch === task.worktree_branch)) throw outside();
      if (task.caller_type === 'external' && !isWithinRoots(tree, dependencies.externalRoots.map(root => realpathSync(root)))) throw outside();
    };
    await verifyMutationPath();
    const target = await readGitAnchors(task.project_path);
    const source = await readGitAnchors(task.worktree_path!);
    if (!source.headCommitSha || !target.headCommitSha) throw outside();
    if (caller.callerType === 'session') {
      requireEnabled();
      const ownerMode = coordinatorPermission(task);
      if (ownerMode !== 'bypassPermissions' || caller.coordinatorPermissionMode !== 'bypassPermissions') {
        await requestApproval(task, action, JSON.stringify({ source, target, ...input }));
        requireEnabled();
        coordinatorPermission(task);
        await verifyMutationPath();
        if ((await readGitAnchors(task.worktree_path!)).headCommitSha !== source.headCommitSha ||
            (await readGitAnchors(task.project_path)).headCommitSha !== target.headCommitSha) {
          throw new AppError('审批后提交已变化', { code: 'WORKTREE_HEAD_DRIFT', statusCode: 409 });
        }
        assertTaskIdleForMutation(task);
        return target.headCommitSha;
      }
    }
    return undefined;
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
    const initial = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
    return withTaskLock(initial.task_id, async () => {
      const task = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
      assertTaskIdleForMutation(task);
      if (task.workspace_mode !== 'worktree' || !task.worktree_path || task.worktree_cleaned_at) {
        throw new AppError('任务没有可合并的活动工作树', { code: 'TASK_WORKTREE_UNAVAILABLE', statusCode: 409 });
      }
      const approvedTarget = await authorizeMutation(task, caller, 'merge', input);
      const outcome = await mergeExecutionWorktree({
        approvedTarget,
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
      // Both outcomes have landed the commit, even if optional cleanup failed.
      if (task.current_run_id) executionsDb.acknowledgeResult(task, task.current_run_id);
      if (input.removeAfterMerge && outcome.outcome === 'merged') {
        executionsDb.updateTask(task.task_id, { worktree_cleaned_at: new Date().toISOString() });
        notifyChanged(executionsDb.getTaskById(task.task_id));
      }
      return outcome;
    });
  };

  const cleanupTask = async (input: { taskId: string; deleteBranch?: boolean; force?: boolean; confirmDelete?: boolean }, caller: ExecutionCaller) => {
    initialize();
    const initial = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
    return withTaskLock(initial.task_id, async () => {
      const task = assertTaskOwnership(executionsDb.getTaskById(input.taskId), caller);
      if (input.force && caller.callerType !== 'ui') throw new AppError('仅用户可强制清理', { code: 'TASK_FORBIDDEN', statusCode: 403 });
      assertTaskIdleForMutation(task);
      if (!task.worktree_path || task.worktree_cleaned_at || !task.worktree_branch) {
        throw new AppError('任务没有关联的工作树', { code: 'TASK_WORKTREE_UNAVAILABLE', statusCode: 409 });
      }
      await authorizeMutation(task, caller, 'cleanup', input);
      if (input.deleteBranch && !(caller.callerType === 'ui' && input.confirmDelete)) {
        await runGitCommand(['merge-base', '--is-ancestor', task.worktree_branch, 'HEAD'], task.project_path);
      }
      const removed = await cleanupExecutionWorktree({
        expectedBranch: task.worktree_branch,
        projectPath: task.project_path,
        worktreePath: task.worktree_path,
        deleteBranch: input.deleteBranch ?? false,
        force: input.force ?? false,
      });
      if (task.current_run_id) executionsDb.acknowledgeResult(task, task.current_run_id);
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

  /**
   * A terminal, stop-confirmed task whose worktree no longer holds possibly
   * unmerged work: the tree is already cleaned, was never created, the run was
   * in place, or the recorded directory has vanished from disk (removed out of
   * band, e.g. a manual `git worktree remove` that never updated the row —
   * without this clause such records could never be swept). Only such records
   * may leave the bookkeeping.
   */
  const isTaskRecordDisposable = (task: ExecutionTaskRow): boolean => {
    if (!isExecutionTerminalState(task.state) || task.stop_confirmed !== 1) return false;
    if (task.workspace_mode === 'inplace' || !task.worktree_path || task.worktree_created === 0 || Boolean(task.worktree_cleaned_at)) {
      return true;
    }
    return !existsSync(task.worktree_path);
  };

  /** Undecided outbox rows make a record non-removable: deleting them would orphan the delivery. */
  const assertNoActiveCallbacks = (taskId: string): void => {
    if (executionsDb.listActiveCallbacksByTaskId(taskId).length > 0) {
      throw new AppError('该任务仍有未决回投，先在待核对回投里处理', { code: 'TASK_CALLBACK_ACTIVE', statusCode: 409 });
    }
  };

  /** Removes the run directories of one task; every path must stay inside the kernel directory. */
  const removeRunDirectories = (taskId: string): void => {
    const resolvedRoot = path.resolve(directory);
    for (const run of executionsDb.listRunsByTaskId(taskId)) {
      const runDir = path.dirname(path.resolve(run.events_path));
      if (runDir === resolvedRoot || !isWithinRoots(runDir, [resolvedRoot])) {
        throw new AppError('run 目录越界，拒绝删除', { code: 'EXECUTION_PATH_FORBIDDEN', statusCode: 500 });
      }
      rmSync(runDir, { recursive: true, force: true });
    }
  };

  /**
   * Removes one disposable record (rows and run directories) under the task
   * lock, so a concurrent continue/settle cannot interleave with the deletion.
   * When `caller` is given its ownership is asserted; the bulk sweep passes
   * none (its row set is already principal-filtered) and tolerates failures.
   */
  const removeSingleTaskRecord = async (taskId: string, caller?: ExecutionCaller): Promise<void> => {
    await withTaskLock(taskId, async () => {
      const task = caller
        ? assertTaskOwnership(executionsDb.getTaskById(taskId), caller)
        : executionsDb.getTaskById(taskId);
      if (task) assertTaskNotRetired(task);
      if (!task || !isTaskRecordDisposable(task)) {
        throw new AppError('只能移除已结束、已确认停机且工作树已清理的任务记录', { code: 'TASK_RECORD_NOT_DISPOSABLE', statusCode: 409 });
      }
      assertNoActiveCallbacks(task.task_id);
      removeRunDirectories(task.task_id);
      executionsDb.deleteTaskCascade(task.task_id);
    });
  };

  /** Removes one disposable record; see §11 of the design doc. */
  const deleteTaskRecord = async (input: { taskId: string }, caller: ExecutionCaller) => {
    initialize();
    await removeSingleTaskRecord(input.taskId, caller);
    return { removed: true };
  };

  /**
   * Removes every record of the caller that passes the same eligibility gate;
   * used by the panel's bulk button. A row whose run directories fail to
   * remove is skipped (and counted) instead of failing the whole sweep, so one
   * bad `events_path` cannot wedge the cleanup forever. `skipped` counts the
   * rows the gate kept (live worktree or undecided callback) so the panel can
   * explain a zero-removal sweep instead of just reporting "0 removed".
   */
  const deleteTerminalTaskRecords = async (caller: ExecutionCaller) => {
    initialize();
    const rows = executionsDb.listTasks({
      ...(caller.callerType === 'ui'
        ? (caller.userId !== null ? { userId: caller.userId } : {})
        : { principalKey: caller.principalKey }),
      limit: 500,
    });
    let removed = 0;
    let failed = 0;
    let skipped = 0;
    for (const task of rows) {
      if (isTaskRetired(task) || !isTaskRecordDisposable(task) || executionsDb.listActiveCallbacksByTaskId(task.task_id).length > 0) {
        skipped += 1;
        continue;
      }
      try {
        await removeSingleTaskRecord(task.task_id);
        removed += 1;
      } catch (error) {
        console.warn(`[Execution] Skipped record cleanup for ${task.task_id}`, error);
        failed += 1;
      }
    }
    return { removed, failed, skipped };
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
    if (!executionsDb.isRunnableCallback(callbackId)) assertProviderNotRetired('cursor');
    if (row.status !== 'needs_review') throw new AppError('回调不在待确认状态', { code: 'CALLBACK_STATE', statusCode: 409 });
    return row;
  };

  const retryCallback = (callbackId: string, userId: number) => {
    const row = requireReviewCallback(callbackId, userId);
    if (!executionsDb.updateCallbackStatus([callbackId], 'pending', { leaseOwner: null, leaseExpiresAtMs: null, lastError: null }, 'needs_review')) {
      requireReviewCallback(callbackId, userId);
      throw new AppError('回调状态已变化', { code: 'CALLBACK_STATE', statusCode: 409 });
    }
    dependencies.onCallbackEnqueued?.(row.coordinator_session_id);
    return executionsDb.getCallbackById(callbackId);
  };

  const dismissCallback = (callbackId: string, userId: number) => {
    requireReviewCallback(callbackId, userId);
    if (!executionsDb.updateCallbackStatus([callbackId], 'cancelled', { leaseOwner: null, leaseExpiresAtMs: null }, 'needs_review')) {
      requireReviewCallback(callbackId, userId);
      throw new AppError('回调状态已变化', { code: 'CALLBACK_STATE', statusCode: 409 });
    }
    return executionsDb.getCallbackById(callbackId);
  };

  return {
    initialize,
    getCapabilities,
    dispatchTask,
    dispatchBatch,
    sealBatch,
    acknowledgeResults,
    continueTask,
    getTask,
    listTasks,
    cancelTask,
    mergeTask,
    cleanupTask,
    deleteTaskRecord,
    deleteTerminalTaskRecords,
    beforeInteractiveSend,
    listCallbacks,
    retryCallback,
    dismissCallback,
    decideApproval,
    drain: () => scheduler.drain(),
    async shutdown() {
      for (const pending of approvals.values()) pending.decide(false);
      const running = [...activeExecutions.values()];
      await Promise.allSettled(running.map(async (active) => {
        active.cancelRequested = true;
        clearActiveTimeout(active);
        if (active.postCreateHandle) {
          await active.postCreateHandle.cancel();
        } else if (active.cancelRun) {
          await active.cancelRun();
        }
      }));
    },
  };
}
