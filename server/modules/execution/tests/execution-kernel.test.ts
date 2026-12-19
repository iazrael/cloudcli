import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  executionsDb,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  buildExternalPrincipalKey,
  issueCoordinatorToken,
  resolveMcpCaller,
} from '@/modules/execution/execution-auth.service.js';
import { createExecutionCallbackDispatcher } from '@/modules/execution/execution-callback-dispatcher.service.js';
import { createExecutionKernel, type ExecutionCaller, type KernelLaunchResult } from '@/modules/execution/execution-kernel.service.js';
import { migrateLegacyExecutionStore } from '@/modules/execution/execution-migration.service.js';
import {
  resolveCoordinatorWorkerPermission,
  updateExecutionSettings,
} from '@/modules/execution/execution-settings.service.js';
import {
  collectGitSummary,
  spawnPostCreateProcessGroup,
  withRepoMergeLock,
} from '@/modules/execution/execution-worktree.service.js';
import { AppError } from '@/shared/utils.js';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepo(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  writeFileSync(path.join(dir, 'README.md'), 'initial\n', 'utf8');
  git(['add', 'README.md'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

function setupTestEnv() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'exec-kernel-test-'));
  const dbPath = path.join(root, 'auth.db');
  const execDir = path.join(root, 'executions');
  const repoDir = createTempRepo('exec-repo-');
  process.env.DATABASE_PATH = dbPath;
  initializeDatabase();
  const user = userDb.createUser('tester', 'hashed-password');
  projectsDb.createProjectPath(repoDir, 'Test Repo');
  updateExecutionSettings({
    enabled: true,
    allowedProjectPaths: [repoDir],
    allowWorktreePostCreate: true,
    defaultPermissionMode: 'bypassPermissions',
    maxWorkerPermissionMode: 'bypassPermissions',
    allowPermissionElevation: true,
  });
  return { root, execDir, repoDir, userId: Number(user.id) };
}

function teardownTestEnv(root: string, repoDir: string) {
  closeConnection();
  delete process.env.DATABASE_PATH;
  rmSync(root, { recursive: true, force: true });
  rmSync(repoDir, { recursive: true, force: true });
}

function createFakeKernel(
  execDir: string,
  repoDir: string,
  userId: number,
  options: {
    launchImpl?: (
      input: Parameters<Parameters<typeof createExecutionKernel>[0]['launchRun']>[0],
      onEvent: (msg: unknown) => void,
    ) => { done: Promise<KernelLaunchResult>; cancel: () => Promise<boolean> };
    isSessionBusy?: (sessionId: string) => boolean;
  } = {},
) {
  const externalToken = 'ext-test-token-0123456789abcdef0123456789abcdef';
  const kernel = createExecutionKernel({
    directory: execDir,
    externalRoots: [repoDir],
    externalPrincipalKey: buildExternalPrincipalKey(externalToken),
    defaultUserId: () => userId,
    capabilities: async () => [
      {
        provider: 'zcode',
        installed: true,
        supportsTaskExecution: true,
        supportsCoordinator: true,
        models: ['glm-test'],
        defaultModel: 'glm-test',
      },
      {
        provider: 'codex',
        installed: true,
        supportsTaskExecution: true,
        supportsCoordinator: true,
        models: ['gpt-test'],
        defaultModel: 'gpt-test',
      },
    ],
    createWorkerSession: (input) => {
      const id = `ws-${Math.random().toString(36).slice(2, 10)}`;
      sessionsDb.createAppSession(id, input.provider, input.projectPath, input.prompt.slice(0, 20), input.worktree);
      return id;
    },
    getSession: (sessionId) => sessionsDb.getSessionById(sessionId),
    isSessionBusy: options.isSessionBusy ?? (() => false),
    launchRun: options.launchImpl ?? ((input, onEvent) => {
      sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
      onEvent({ kind: 'stream_delta', role: 'assistant', content: `done:${input.prompt}` });
      onEvent({ kind: 'complete', exitCode: 0 });
      return {
        done: Promise.resolve({ success: true, stopped: true }),
        cancel: async () => true,
      };
    }),
  });
  kernel.initialize();
  return { kernel, externalToken };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('acceptance #1 & #2: principal isolation for requestId and cross-principal access denial', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const callerA: ExecutionCaller = {
      principalKey: 'session:coord-a',
      callerType: 'session',
      userId: env.userId,
      coordinatorSessionId: 'coord-a',
      coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir,
      depth: 0,
    };
    const callerB: ExecutionCaller = {
      principalKey: 'session:coord-b',
      callerType: 'session',
      userId: env.userId,
      coordinatorSessionId: 'coord-b',
      coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir,
      depth: 0,
    };

    const taskA = await kernel.dispatchTask({
      requestId: 'same-req-id',
      provider: 'zcode',
      prompt: 'task from A',
      workspaceMode: 'inplace',
    }, callerA);
    const taskB = await kernel.dispatchTask({
      requestId: 'same-req-id',
      provider: 'zcode',
      prompt: 'task from B',
      workspaceMode: 'inplace',
    }, callerB);

    assert.notEqual(taskA.taskId, taskB.taskId);
    assert.throws(() => kernel.getTask({ taskId: taskB.taskId }, callerA), (err: unknown) => err instanceof AppError && err.statusCode === 404);
    await assert.rejects(() => kernel.cancelTask({ taskId: taskB.taskId }, callerA), (err: unknown) => err instanceof AppError && err.statusCode === 404);
    await assert.rejects(() => kernel.continueTask({ taskId: taskB.taskId, requestId: 'c1', prompt: 'x' }, callerA), (err: unknown) => err instanceof AppError && err.statusCode === 404);
    await assert.rejects(() => kernel.mergeTask({ taskId: taskB.taskId }, callerA), (err: unknown) => err instanceof AppError && err.statusCode === 404);
    await assert.rejects(() => kernel.cleanupTask({ taskId: taskB.taskId }, callerA), (err: unknown) => err instanceof AppError && err.statusCode === 404);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #3: manual chat takeover blocks concurrent cleanup and merge with 409', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-manual',
      callerType: 'session',
      userId: env.userId,
      coordinatorSessionId: 'coord-manual',
      coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir,
      depth: 0,
    };

    const task = await kernel.dispatchTask({
      requestId: 'manual-lock-1', batchId: 'manual-batch', notifyMode: 'batch',
      provider: 'zcode',
      prompt: 'initial work',
      workspaceMode: 'worktree',
      skipWorktreeInit: true,
    }, caller);

    await waitUntil(() => {
      const current = kernel.getTask({ taskId: task.taskId, includeEvents: false }, caller);
      return current.state === 'succeeded' && current.stopConfirmed;
    });
    const settled = kernel.getTask({ taskId: task.taskId, includeEvents: false }, caller);
    assert.ok(settled.workerSessionId);

    const lease = await kernel.beforeInteractiveSend(settled.workerSessionId, 'manual correction');
    assert.ok(lease);

    const duringManual = kernel.getTask({ taskId: task.taskId, includeEvents: false }, caller);
    assert.equal(duringManual.state, 'running');
    assert.equal(duringManual.stopConfirmed, false);

    await assert.rejects(
      () => kernel.cleanupTask({ taskId: task.taskId }, caller),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'TASK_STOP_UNCONFIRMED',
    );
    await assert.rejects(
      () => kernel.mergeTask({ taskId: task.taskId }, caller),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'TASK_STOP_UNCONFIRMED',
    );

    kernel.sealBatch('manual-batch', caller);
    assert.equal(executionsDb.listCallbacks().length, 0);
    await lease.settle({ stopped: true, success: true });
    assert.equal(executionsDb.listCallbacks().length, 1);
    const afterManual = kernel.getTask({ taskId: task.taskId, includeEvents: false }, caller);
    assert.equal(afterManual.state, 'succeeded');
    assert.equal(afterManual.stopConfirmed, true);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #4 & #5: base_branch mismatch rejection and serialized same-repo merges', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input, onEvent) => {
        const fileName = input.prompt.includes('worker-1') ? 'a.txt' : 'b.txt';
        writeFileSync(path.join(input.cwd, fileName), `${input.prompt}\n`, 'utf8');
        git(['add', fileName], input.cwd);
        git(['commit', '-m', `add ${fileName}`], input.cwd);
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        onEvent({ kind: 'complete', exitCode: 0 });
        return { done: Promise.resolve({ success: true, stopped: true }), cancel: async () => true };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-merge',
      callerType: 'session',
      userId: env.userId,
      coordinatorSessionId: 'coord-merge',
      coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir,
      depth: 0,
    };

    const t1 = await kernel.dispatchTask({
      requestId: 'merge-w1',
      provider: 'zcode',
      prompt: 'worker-1',
      workspaceMode: 'worktree',
      skipWorktreeInit: true,
    }, caller);
    const t2 = await kernel.dispatchTask({
      requestId: 'merge-w2',
      provider: 'codex',
      prompt: 'worker-2',
      workspaceMode: 'worktree',
      skipWorktreeInit: true,
    }, caller);
    await waitUntil(() => {
      const a = kernel.getTask({ taskId: t1.taskId, includeEvents: false }, caller);
      const b = kernel.getTask({ taskId: t2.taskId, includeEvents: false }, caller);
      return a.state === 'succeeded' && b.state === 'succeeded';
    });

    // Switch main repo branch to `release` -> must reject merge with WORKTREE_TARGET_BRANCH_MISMATCH.
    git(['checkout', '-b', 'release'], env.repoDir);
    await assert.rejects(
      () => kernel.mergeTask({ taskId: t1.taskId }, caller),
      (err: unknown) => err instanceof AppError && err.code === 'WORKTREE_TARGET_BRANCH_MISMATCH',
    );
    git(['checkout', 'main'], env.repoDir);

    // Concurrent merges on the same repo must serialize cleanly and land both files.
    const [r1, r2] = await Promise.all([
      kernel.mergeTask({ taskId: t1.taskId, removeAfterMerge: true, deleteBranch: false }, caller),
      kernel.mergeTask({ taskId: t2.taskId, removeAfterMerge: true, deleteBranch: true }, caller),
    ]);
    assert.equal(r1.outcome, 'merged');
    assert.equal(r1.deletedBranch, false);
    assert.equal(r2.outcome, 'merged');
    assert.equal(r2.deletedBranch, true);
    assert.ok(existsSync(path.join(env.repoDir, 'a.txt')));
    assert.ok(existsSync(path.join(env.repoDir, 'b.txt')));

    // Confirm repoMergeLock serializes order strictly.
    const order: string[] = [];
    await Promise.all([
      withRepoMergeLock(env.repoDir, async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 40));
        order.push('a-end');
      }),
      withRepoMergeLock(env.repoDir, async () => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #6: postCreate process-group cancellation confirms child exit', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'postcreate-test-'));
  try {
    const handle = spawnPostCreateProcessGroup('sleep 30 & wait', cwd, {
      timeoutMs: 15_000,
      sigtermWaitMs: 2_000,
      sigkillWaitMs: 2_000,
    });
    await new Promise((r) => setTimeout(r, 150));
    const cancelRes = await handle.cancel();
    assert.equal(cancelRes.stopped, true);
    const doneRes = await handle.done;
    assert.equal(doneRes.ok, false);
    assert.equal(doneRes.stopped, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('recovery cancel kills surviving postCreate children before settling', async () => {
  const env = setupTestEnv();
  try {
    // postCreate exits 0 but leaves a same-group grandchild alive: the run
    // settles interrupted|0 with the process still running, and the recovery
    // cancel must terminate it before the worktree becomes cleanable.
    const cloudcliDir = path.join(env.repoDir, '.cloudcli');
    mkdirSync(cloudcliDir, { recursive: true });
    const survivor = `sleep 30.${Date.now() % 1_000_000}`;
    // Redirect the survivor's stdio: `close` only fires once every pipe
    // holder exits, so an inheriting child would stall the whole flow.
    writeFileSync(path.join(cloudcliDir, 'worktree.json'), JSON.stringify({ postCreate: [`${survivor} >/dev/null 2>&1 & exit 0`] }));
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-pc', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-pc', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'pc-survivor', provider: 'zcode', prompt: 'x', workspaceMode: 'worktree', notifyMode: 'none',
    }, caller);
    await waitUntil(() => {
      const row = executionsDb.getTaskById(task.taskId);
      return row?.state === 'interrupted' && row.stop_confirmed === 0;
    });
    const survivorAlive = () => {
      try { execFileSync('pgrep', ['-f', survivor]); return true; } catch { return false; }
    };
    assert.ok(survivorAlive(), 'the postCreate grandchild must be alive before recovery');
    await assert.rejects(
      () => kernel.cleanupTask({ taskId: task.taskId }, caller),
      (err: unknown) => err instanceof AppError && err.statusCode === 409,
    );

    const settled = await kernel.cancelTask({ taskId: task.taskId, reason: 'post-hoc confirm' }, caller);
    assert.equal(settled.state, 'cancelled');
    assert.equal(settled.stopConfirmed, true);
    await waitUntil(() => !survivorAlive(), 8000);
    await kernel.cleanupTask({ taskId: task.taskId }, caller);
    assert.ok(executionsDb.getTaskById(task.taskId)?.worktree_cleaned_at);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('legacy migration retry never regresses a task to an older confirmed run', async () => {
  const env = setupTestEnv();
  try {
    const externalToken = 'ext-test-token-0123456789abcdef0123456789abcdef';
    const principalKey = buildExternalPrincipalKey(externalToken);
    const writeRecord = (runId: string, record: Record<string, unknown>) => {
      mkdirSync(path.join(env.execDir, runId), { recursive: true });
      writeFileSync(path.join(env.execDir, runId, 'state.json'), JSON.stringify(record));
    };
    writeRecord('run-old-1', {
      version: 1, runId: 'run-old-1', sessionId: 'sess-partial', requestId: 'req-old', fingerprint: 'fp-old',
      provider: 'codex', model: 'gpt-test', cwd: env.repoDir, state: 'succeeded', stopConfirmed: true,
      response: 'old', startedAt: new Date(1000).toISOString(), endedAt: new Date(2000).toISOString(),
    });
    writeRecord('run-new-2', {
      version: 1, runId: 'run-new-2', sessionId: 'sess-partial', requestId: 'req-new', fingerprint: 'fp-new',
      provider: 'codex', model: 'gpt-test', cwd: env.repoDir, state: 'running', stopConfirmed: false,
      response: 'new', startedAt: new Date(60_000).toISOString(),
    });
    // A partial first migration landed only the latest (unconfirmed) run.
    executionsDb.createTaskWithRun({
      task: {
        task_id: 'task-partial', principal_key: principalKey, request_id: 'req-new', request_fingerprint: 'fp-new',
        user_id: env.userId, caller_type: 'external', coordinator_session_id: null, parent_task_id: null,
        batch_id: null, depth: 0, project_path: env.repoDir, workspace_mode: 'inplace', cwd: env.repoDir,
        worktree_path: null, worktree_branch: null, base_branch: null, base_commit_sha: null,
        worktree_created: 0, worktree_cleaned_at: null, provider: 'codex', model: 'gpt-test', effort: null,
        permission_mode: 'default', worker_session_id: 'sess-partial', notify_mode: 'none', timeout_sec: null,
        state: 'interrupted', stop_confirmed: 0, current_run_id: 'run-new-2', last_head_commit_sha: null,
        summary_json: '{}', error: '执行服务重启，无法确认原执行已停止；请核对引擎现场',
        started_at: new Date(60_000).toISOString(), ended_at: null,
      },
      run: {
        run_id: 'run-new-2', task_id: 'task-partial', principal_key: principalKey, request_id: 'req-new',
        request_fingerprint: 'fp-new', trigger: 'dispatch', attempt_no: 1, prompt: '', state: 'interrupted',
        stop_confirmed: 0, response_preview: 'new', events_path: path.join(env.execDir, 'run-new-2', 'events.jsonl'),
        error: null, started_at: new Date(60_000).toISOString(), ended_at: null,
      },
    });

    migrateLegacyExecutionStore({ directory: env.execDir, externalPrincipalKey: principalKey, defaultUserId: env.userId });

    const task = executionsDb.getTaskByWorkerSessionId('sess-partial')!;
    assert.equal(task.state, 'interrupted', 'the newest unconfirmed run must own the task');
    assert.equal(task.stop_confirmed, 0);
    assert.equal(task.current_run_id, 'run-new-2');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #7: batch notifyMode waits for explicit seal or expectedCount and emits once', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-batch',
      callerType: 'session',
      userId: env.userId,
      coordinatorSessionId: 'coord-batch',
      coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir,
      depth: 0,
    };

    const t1 = await kernel.dispatchTask({
      requestId: 'batch-1',
      provider: 'zcode',
      prompt: 'first',
      workspaceMode: 'inplace',
      batchId: 'batch-abc',
      notifyMode: 'batch',
    }, caller);

    await waitUntil(() => kernel.getTask({ taskId: t1.taskId, includeEvents: false }, caller).state === 'succeeded');
    // Batch is not sealed and has no expectedCount yet -> zero callbacks emitted!
    assert.equal(executionsDb.listCallbacks({ coordinatorSessionId: 'coord-batch' }).length, 0);

    const t2 = await kernel.dispatchTask({
      requestId: 'batch-2',
      provider: 'codex',
      prompt: 'second',
      workspaceMode: 'inplace',
      batchId: 'batch-abc',
      notifyMode: 'batch',
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: t2.taskId, includeEvents: false }, caller).state === 'succeeded');
    assert.equal(executionsDb.listCallbacks({ coordinatorSessionId: 'coord-batch' }).length, 0);

    const db = getConnection();
    db.exec("CREATE TEMP TRIGGER reject_callback BEFORE INSERT ON execution_callbacks BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END");
    assert.throws(() => kernel.sealBatch('batch-abc', caller), /outbox unavailable/);
    assert.equal(executionsDb.getBatchById('batch-abc')?.callback_emitted, 0);
    db.exec('DROP TRIGGER reject_callback');
    const sealed = kernel.sealBatch('batch-abc', caller);
    assert.equal(sealed.sealed, true);
    assert.equal(sealed.totalTasks, 2);
    assert.equal(sealed.terminalTasks, 2);

    const callbacks = executionsDb.listCallbacks({ coordinatorSessionId: 'coord-batch' });
    assert.equal(callbacks.length, 1);
    assert.equal(kernel.listCallbacks({ userId: env.userId }).length, 1);
    assert.equal(kernel.listCallbacks({ userId: env.userId + 1 }).length, 0);
    const id = callbacks[0].callback_id;
    assert.throws(() => kernel.dismissCallback(id, env.userId));
    executionsDb.updateCallbackStatus([id], 'needs_review', {});
    assert.throws(() => kernel.retryCallback(id, env.userId + 1));
    kernel.dismissCallback(id, env.userId);
    assert.equal(executionsDb.getCallbackById(id)?.status, 'cancelled');
    const payload = JSON.parse(callbacks[0].payload_json) as { type: string; totalTasks: number };
    assert.equal(payload.type, 'batch_completed');
    assert.equal(payload.totalTasks, 2);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #8: restart recovery marks sending callbacks as needs_review without auto-resend', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-cb', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-cb', projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'cb-task', provider: 'codex', prompt: 'test', workspaceMode: 'inplace', notifyMode: 'none',
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    sessionsDb.createAppSession('coord-cb', 'zcode', env.repoDir, 'Coordinator');
    executionsDb.insertCallback({
      callback_id: 'cb-sending-1',
      task_id: task.taskId,
      run_id: null,
      batch_id: null,
      coordinator_session_id: 'coord-cb',
      payload_json: JSON.stringify({ type: 'task_succeeded', taskId: 't-1' }),
      status: 'sending',
      attempts: 1,
      lease_owner: 'dead-host',
      lease_expires_at_ms: Date.now() + 10_000,
      coalesced_into_id: null,
      host_run_id: null,
      last_error: null,
    });

    const recovery = executionsDb.recoverAfterRestart(() => 'cb-new');
    assert.equal(recovery.callbacksMarkedNeedsReview, 1);
    assert.equal(executionsDb.getCallbackById('cb-sending-1')?.status, 'needs_review');

    let delivered = 0;
    const dispatcher = createExecutionCallbackDispatcher({
      isCoordinatorBusy: () => false,
      isCoordinatorArchivedOrMissing: () => false,
      getCoordinatorUserId: () => env.userId,
      deliverMessage: async () => {
        delivered += 1;
        return { started: true, error: null };
      },
      debounceMs: 0,
    });
    await dispatcher.drainOnce();
    assert.equal(delivered, 0, 'needs_review callback must never auto-resend');

    assert.throws(() => kernel.retryCallback('cb-sending-1', env.userId + 1));
    kernel.retryCallback('cb-sending-1', env.userId);
    await dispatcher.drainOnce();
    assert.equal(delivered, 1);
    assert.equal(executionsDb.getCallbackById('cb-sending-1')?.status, 'delivered');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #9: legacy cancellation tombstones migrate into SQLite and keep blocking restarts', async () => {
  const env = setupTestEnv();
  try {
    const cancelDir = path.join(env.execDir, '.cancellations');
    mkdirSync(cancelDir, { recursive: true });
    writeFileSync(path.join(cancelDir, 'legacy-req-99.json'), JSON.stringify({ requestId: 'legacy-req-99' }), 'utf8');

    const externalToken = 'ext-test-token-0123456789abcdef0123456789abcdef';
    const principalKey = buildExternalPrincipalKey(externalToken);
    const migration = migrateLegacyExecutionStore({
      directory: env.execDir,
      externalPrincipalKey: principalKey,
      defaultUserId: env.userId,
    });
    assert.equal(migration.migratedTombstones, 1);
    assert.equal(migration.recoveryBlocked, false);
    assert.equal(executionsDb.hasCancellationTombstone(principalKey, 'legacy-req-99'), true);

    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    await assert.rejects(
      () => kernel.legacyStart({
        requestId: 'legacy-req-99',
        provider: 'zcode',
        model: 'glm-test',
        cwd: env.repoDir,
        prompt: 'should be blocked by migrated tombstone',
      }, {
        principalKey,
        callerType: 'external',
        userId: env.userId,
        allowedRoots: [env.repoDir],
      }),
      (err: unknown) => err instanceof AppError && err.code === 'REQUEST_CANCELLED',
    );
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #10: transport tokens never appear in task views, summaries, or events.jsonl', async () => {
  const env = setupTestEnv();
  try {
    sessionsDb.createAppSession('coord-secret', 'zcode', env.repoDir, 'Coordinator');
    const issued = issueCoordinatorToken({
      userId: env.userId,
      coordinatorSessionId: 'coord-secret',
      projectPath: env.repoDir,
      depth: 0,
    });
    assert.ok(issued);
    assert.equal(issueCoordinatorToken({
      userId: env.userId,
      coordinatorSessionId: 'worker-depth-1',
      projectPath: env.repoDir,
      depth: 1,
    }), null);

    const caller = resolveMcpCaller({
      authorizationHeader: `Bearer ${issued.token}`,
      externalToken: undefined,
      externalRoots: [],
      defaultUserId: () => env.userId,
    });
    assert.ok(caller);
    assert.equal(caller.principalKey, 'session:coord-secret');

    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const task = await kernel.dispatchTask({
      requestId: 'secret-audit-1',
      provider: 'zcode',
      prompt: 'say hello',
      workspaceMode: 'inplace',
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId, includeEvents: false }, caller).state === 'succeeded');
    const view = kernel.getTask({ taskId: task.taskId, includeEvents: true }, caller);
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes(issued.token), false);
    const eventsPath = path.join(env.execDir, view.currentRunId!, 'events.jsonl');
    assert.equal(readFileSync(eventsPath, 'utf8').includes(issued.token), false);

    const now = Date.now;
    try {
      Date.now = () => now() + 3_600_001;
      assert.equal(Boolean(resolveMcpCaller({
        authorizationHeader: `Bearer ${issued.token}`, externalToken: undefined,
        externalRoots: [], defaultUserId: () => env.userId,
      })), false);
    } finally {
      Date.now = now;
    }
    const renewed = issueCoordinatorToken({ userId: env.userId, coordinatorSessionId: 'coord-secret', projectPath: env.repoDir });
    assert.ok(renewed && renewed.token !== issued.token);
    updateExecutionSettings({ enabled: false });
    assert.equal(resolveMcpCaller({
      authorizationHeader: `Bearer ${renewed.token}`,
      externalToken: undefined,
      externalRoots: [],
      defaultUserId: () => env.userId,
    }), null);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('permission boundaries enforce plan-mode prohibition and explicit elevation opt-in', () => {
  assert.throws(
    () => resolveCoordinatorWorkerPermission({
      requested: 'bypassPermissions',
      coordinatorPermissionMode: 'plan',
      settings: {
        enabled: true,
        allowedProjectPaths: [],
        allowWorktreePostCreate: false,
        defaultPermissionMode: 'bypassPermissions',
        maxWorkerPermissionMode: 'bypassPermissions',
        allowPermissionElevation: true,
        lightPoolPerProviderLimit: 4,
        heavyPoolPerProviderLimit: 2,
        globalConcurrencyLimit: 6,
        taskTimeoutSec: 1800,
        approvalTimeoutSec: 1800,
      },
    }),
    (err: unknown) => err instanceof AppError && err.code === 'ORCHESTRATION_PLAN_MODE_FORBIDDEN',
  );

  assert.throws(
    () => resolveCoordinatorWorkerPermission({
      requested: 'bypassPermissions',
      coordinatorPermissionMode: 'default',
      settings: {
        enabled: true,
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
      },
    }),
    (err: unknown) => err instanceof AppError && err.code === 'ORCHESTRATION_PERMISSION_ELEVATION_BLOCKED',
  );
});

test('failed initialization preserves a reused branch', async () => {
  const env = setupTestEnv();
  try {
    git(['branch', 'reuse'], env.repoDir);
    writeFileSync(path.join(env.repoDir, 'nexus.config.json'), JSON.stringify({ postCreate: 'exit 1' }));
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const task = await kernel.dispatchTask({
      requestId: 'reuse', provider: 'codex', prompt: 'test', workspaceMode: 'worktree', branch: 'reuse',
    }, {
      principalKey: 'session:init', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'init', projectPath: env.repoDir, depth: 0,
    });
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'failed');
    assert.ok(executionsDb.getTaskById(task.taskId)?.worktree_cleaned_at);
    assert.equal(git(['branch', '--list', 'reuse'], env.repoDir), 'reuse');
    writeFileSync(path.join(env.repoDir, 'nexus.config.json'), JSON.stringify({ postCreate: 'git checkout reuse && exit 1' }));
    const switched = await kernel.dispatchTask({
      requestId: 'switch', provider: 'codex', prompt: 'test', workspaceMode: 'worktree', branch: 'new-branch',
    }, {
      principalKey: 'session:init', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'init', projectPath: env.repoDir, depth: 0,
    });
    await waitUntil(() => executionsDb.getTaskById(switched.taskId)?.state === 'failed');
    assert.equal(executionsDb.getTaskById(switched.taskId)?.worktree_cleaned_at, null);
    assert.ok(git(['branch', '--list', 'reuse'], env.repoDir).includes('reuse'));
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('cancel resolves continuation request ids and rejects stale runs', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:cancel', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'cancel', projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'first', provider: 'codex', prompt: 'test', workspaceMode: 'inplace',
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    await kernel.continueTask({ taskId: task.taskId, requestId: 'next', prompt: 'again' }, caller);
    await assert.rejects(kernel.cancelTask({ runId: task.currentRunId! }, caller), (err: unknown) => err instanceof AppError && err.statusCode === 409);
    const result = await kernel.cancelTask({ requestId: 'next' }, caller);
    assert.ok('taskId' in result && result.taskId === task.taskId);
    await waitUntil(() => Boolean(executionsDb.getTaskById(task.taskId)?.ended_at));
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('Git summary distinguishes missing information from a clean tree', async () => {
  const env = setupTestEnv();
  try {
    assert.equal((await collectGitSummary(env.repoDir)).uncommittedFilesCount, 0);
    assert.equal((await collectGitSummary(path.join(env.root, 'missing'))).uncommittedFilesCount, null);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('legacy import orders attempts by time and blocks an ambiguous latest attempt', async () => {
  const env = setupTestEnv();
  try {
    for (const [runId, sessionId, second, stopped] of [
      ['a-latest', 'worker', 2, false], ['z-old', 'worker', 1, true],
      ['tie1', 'tie', 3, true], ['tie2', 'tie', 3, true],
    ] as const) {
      const dir = path.join(env.execDir, runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
        version: 1, runId, sessionId, requestId: runId, fingerprint: runId, provider: 'codex',
        model: 'gpt-test', cwd: env.repoDir, state: stopped ? 'succeeded' : 'running',
        stopConfirmed: stopped, response: runId, startedAt: new Date(second * 1000).toISOString(),
      }));
    }
    createFakeKernel(env.execDir, env.repoDir, env.userId);
    const task = executionsDb.getTaskByWorkerSessionId('worker')!;
    assert.equal(task.current_run_id, 'a-latest');
    assert.equal(task.stop_confirmed, 0);
    assert.equal(task.state, 'interrupted');
    assert.equal(executionsDb.getTaskByWorkerSessionId('tie')?.stop_confirmed, 0);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('legacy start and continue retries return the original run and full response after upgrade', async () => {
  const env = setupTestEnv();
  try {
    const response = JSON.stringify({ patch: 'x'.repeat(20_000) });
    const start = { requestId: 'old1', provider: 'codex', model: 'gpt-test', cwd: realpathSync(env.repoDir), prompt: 'first', permissionMode: 'default' as const };
    const next = { ...start, requestId: 'old2', prompt: 'second', sessionId: 'original' };
    for (const input of [start, next]) {
      const dir = path.join(env.execDir, input.requestId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
        version: 1, ...input, runId: input.requestId, sessionId: 'original',
        fingerprint: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
        state: 'succeeded', stopConfirmed: true, response,
        startedAt: new Date(input === start ? 1000 : 2000).toISOString(),
      }));
    }
    const { kernel, externalToken } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = { principalKey: buildExternalPrincipalKey(externalToken), callerType: 'external', userId: env.userId, allowedRoots: [env.repoDir] };
    assert.equal((await kernel.legacyStart(start, caller)).runId, 'old1');
    assert.equal((await kernel.legacyContinue(next, caller)).runId, 'old2');
    assert.equal(kernel.legacyGet({ runId: 'old1' }, caller).response.length, response.length);
    await assert.rejects(kernel.legacyContinue({ ...next, prompt: 'changed' }, caller), { code: 'REQUEST_ID_CONFLICT' });
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('UI retries of coordinator tasks use the UI request namespace', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const task = await kernel.dispatchTask({ requestId: 'start', provider: 'codex', prompt: 'test', workspaceMode: 'inplace' }, {
      callerType: 'session', principalKey: 'session:original', userId: env.userId,
      coordinatorSessionId: 'original', projectPath: env.repoDir,
    });
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const ui: ExecutionCaller = { callerType: 'ui', principalKey: 'ui:' + env.userId, userId: env.userId };
    const input = { taskId: task.taskId, prompt: 'again', requestId: 'ui-next' };
    const next = await kernel.continueTask(input, ui);
    await waitUntil(() => executionsDb.getRunById(next.run.runId)?.state === 'succeeded');
    assert.equal((await kernel.continueTask(input, ui)).run.runId, next.run.runId);
    await assert.rejects(kernel.continueTask({ ...input, prompt: 'changed' }, ui), { code: 'REQUEST_ID_CONFLICT' });
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('a blocked coordinator does not delay other coordinators or accept a second delivery', async () => {
  const env = setupTestEnv();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  const dispatcher = createExecutionCallbackDispatcher({
    debounceMs: 0, isCoordinatorArchivedOrMissing: () => false, isCoordinatorBusy: () => false,
    getCoordinatorUserId: () => env.userId,
    deliverMessage: async ({ coordinatorSessionId }) => {
      calls.push(coordinatorSessionId);
      if (coordinatorSessionId === 'a') await blocked;
      return { started: true, error: null };
    },
  });
  const enqueue = (id: string) => executionsDb.insertCallback({
    callback_id: id, task_id: null, run_id: null, batch_id: null, coordinator_session_id: id[0],
    payload_json: '{}', status: 'pending', attempts: 0, lease_owner: null, lease_expires_at_ms: null,
    coalesced_into_id: null, host_run_id: null, last_error: null,
  });
  enqueue('a1');
  const first = dispatcher.drainOnce();
  try {
    enqueue('a2');
    enqueue('b1');
    await dispatcher.drainOnce();
    assert.deepEqual(calls, ['a', 'b']);
  } finally {
    release();
    await first;
    teardownTestEnv(env.root, env.repoDir);
  }
});
