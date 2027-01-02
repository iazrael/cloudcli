import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  executionsDb,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  issueCoordinatorToken,
  renewCoordinatorTokens,
  revokeAllCoordinatorTokens,
  resolveMcpCaller,
} from '@/modules/execution/execution-auth.service.js';
import { createExecutionCallbackDispatcher } from '@/modules/execution/execution-callback-dispatcher.service.js';
import { createExecutionKernel } from '@/modules/execution/execution-kernel.service.js';
import {
  getExecutionSettings,
  resolveCoordinatorWorkerPermission,
  updateExecutionSettings,
} from '@/modules/execution/execution-settings.service.js';
import {
  collectGitSummary,
  readWorktreePostCreateCommands,
  spawnPostCreateProcessGroup,
  withRepoMergeLock,
} from '@/modules/execution/execution-worktree.service.js';
import { ExecutionScheduler } from '@/modules/execution/execution-scheduler.service.js';
import { createExecutionMcpRouter, createExecutionRestRouter } from '@/modules/execution/execution.routes.js';
import type { ExecutionCaller, KernelLaunchResult } from '@/shared/types.js';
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
  writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  initializeDatabase();
  const user = userDb.createUser('tester', 'hashed-password');
  projectsDb.createProjectPath(repoDir, 'Test Repo');
  updateExecutionSettings({
    enabled: true,
    allowWorktreePostCreate: true,
  });
  for (const id of ['coord-a', 'coord-b', 'coord-manual', 'coord-merge', 'coord-pc', 'coord-cb', 'coord-batch', 'init', 'cancel', 'original']) {
    sessionsDb.createAppSession(id, 'zcode', repoDir, 'Coordinator');
    sessionsDb.setSessionPermissionMode(id, 'bypassPermissions');
  }
  return { root, execDir, repoDir, userId: Number(user.id) };
}

function teardownTestEnv(root: string, repoDir: string) {
  closeConnection();
  delete process.env.DATABASE_PATH;
  rmSync(root, { recursive: true, force: true });
  rmSync(repoDir, { recursive: true, force: true });
}

type KernelLaunchInput = Parameters<Parameters<typeof createExecutionKernel>[0]['launchRun']>[0];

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
    capabilities?: Array<{
      provider: string;
      installed: boolean;
      supportsTaskExecution: boolean;
      supportsCoordinator: boolean;
      models: string[];
      defaultModel: string | null;
      maxConcurrency?: number | null;
    }>;
    modelEfforts?: (provider: string) => Promise<Record<string, string[]>>;
  } = {},
) {
  const kernel = createExecutionKernel({
    directory: execDir,
    externalRoots: [repoDir],
    defaultUserId: () => userId,
    modelEfforts: options.modelEfforts,
    capabilities: async () => options.capabilities ?? [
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
  return { kernel };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

/** Records each launch input and resolves the run immediately (like the default fake). */
function createRecordingLaunch(launchCalls: KernelLaunchInput[]) {
  return (input: KernelLaunchInput, onEvent: (msg: unknown) => void) => {
    launchCalls.push(input);
    sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
    onEvent({ kind: 'complete', exitCode: 0 });
    return { done: Promise.resolve({ success: true, stopped: true }), cancel: async () => true };
  };
}

type BlockingLaunch = { input: KernelLaunchInput; release: (result?: KernelLaunchResult) => void };

/** Records each launch input and holds the run open until the test releases it. */
function createBlockingLaunch(launches: BlockingLaunch[]) {
  return (input: KernelLaunchInput, onEvent: (msg: unknown) => void): { done: Promise<KernelLaunchResult>; cancel: () => Promise<boolean> } => {
    let release!: (value: KernelLaunchResult) => void;
    const done = new Promise<KernelLaunchResult>((resolve) => { release = resolve; });
    launches.push({ input, release: (result) => release(result ?? { success: true, stopped: true }) });
    return { done, cancel: async () => true };
  };
}

/**
 * Polls without `setTimeout`, for assertions that run while
 * `context.mock.timers` has `setTimeout` mocked.
 */
async function pollImmediate(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition (mocked timers)');
    await new Promise((resolve) => setImmediate(resolve));
  }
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
    assert.equal(executionsDb.listActiveCallbacksByTaskId(t1.taskId).length, 1);
    git(['checkout', 'main'], env.repoDir);

    // Concurrent merges on the same repo must serialize cleanly and land both files.
    const [r1, r2] = await Promise.all([
      kernel.mergeTask({ taskId: t1.taskId, removeAfterMerge: true, deleteBranch: false }, caller),
      kernel.mergeTask({ taskId: t2.taskId, removeAfterMerge: true, deleteBranch: true }, caller),
    ]);
    assert.equal(executionsDb.listActiveCallbacksByTaskId(t1.taskId).length, 0);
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
    const retry = { taskId: t1.taskId, requestId: 'batch-rework', prompt: 'again' };
    const { run } = await kernel.continueTask(retry, caller);
    await waitUntil(() => kernel.getTask({ taskId: t1.taskId, includeEvents: false }, caller).state === 'succeeded');
    await kernel.continueTask(retry, caller);
    kernel.sealBatch('batch-abc', caller);
    const afterRetry = executionsDb.listCallbacks({ coordinatorSessionId: 'coord-batch' });
    assert.equal(afterRetry.length, 2);
    assert.equal(afterRetry.find(row => row.run_id === run.runId)?.task_id, t1.taskId);

    const id = callbacks[0].callback_id;
    const remaining = JSON.parse(executionsDb.getCallbackById(id)!.payload_json);
    assert.equal(remaining.totalTasks, 1);
    assert.equal(remaining.tasks[0].runId, t2.currentRunId);
    assert.equal(afterRetry.find(row => row.run_id === run.runId)?.status, 'pending');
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

test('worker inherits permissions without elevation', () => {
  assert.equal(resolveCoordinatorWorkerPermission({}), 'default');
  assert.equal(resolveCoordinatorWorkerPermission({ coordinatorPermissionMode: 'acceptEdits' }), 'acceptEdits');
  assert.throws(() => resolveCoordinatorWorkerPermission({ coordinatorPermissionMode: 'plan' }));
  assert.throws(() => resolveCoordinatorWorkerPermission({ requested: 'bypassPermissions', coordinatorPermissionMode: 'default' }));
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
      coordinatorSessionId: 'init', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    });
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'failed');
    assert.ok(executionsDb.getTaskById(task.taskId)?.worktree_cleaned_at);
    assert.equal(git(['branch', '--list', 'reuse'], env.repoDir), 'reuse');
    writeFileSync(path.join(env.repoDir, 'nexus.config.json'), JSON.stringify({ postCreate: 'git checkout reuse && exit 1' }));
    const switched = await kernel.dispatchTask({
      requestId: 'switch', provider: 'codex', prompt: 'test', workspaceMode: 'worktree', branch: 'new-branch',
    }, {
      principalKey: 'session:init', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'init', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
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

test('old settings retain limits without widening grants and reject removed fields', () => {
  const env = setupTestEnv();
  try {
    const key = 'execution_orchestration_settings';
    const old = JSON.stringify({ enabled: true, allowedProjectPaths: [env.repoDir], allowWorktreePostCreate: true,
      defaultPermissionMode: 'bypassPermissions', taskTimeoutSec: 900, globalConcurrencyLimit: 42 });
    appConfigDb.set(key, old);
    assert.deepEqual(getExecutionSettings(), { enabled: false, allowWorktreePostCreate: false, globalConcurrencyLimit: 6, taskTimeoutSec: 900 });
    assert.equal(appConfigDb.get(key), old);
    assert.throws(() => updateExecutionSettings({ defaultPermissionMode: 'plan' }));
    assert.throws(() => updateExecutionSettings({}));
    assert.equal(updateExecutionSettings({ enabled: true }).enabled, true);
    assert.equal(Object.keys(JSON.parse(appConfigDb.get(key)!)).length, 4);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('global scheduler fills available slots, skips saturated engines and preserves provider FIFO', async () => {
  const scheduler = new ExecutionScheduler(() => 6, provider => provider === 'codex' ? 4 : null);
  const started: number[] = [];
  const releases: (() => void)[] = [];
  for (let i = 0; i < 9; i++) {
    scheduler.enqueue({
      id: String(i), taskId: String(i), provider: i < 6 ? 'codex' : 'claude',
      run: () => new Promise<void>(resolve => { started.push(i); releases.push(resolve); }),
    });
  }
  await Promise.resolve();
  assert.deepEqual(started, [0, 1, 2, 3, 6, 7]);
  releases[0]();
  await waitUntil(() => started.length === 7);
  assert.equal(started[6], 4);
  assert.equal(scheduler.cancelQueued('5'), true);
  releases.forEach(resolve => resolve());
  await waitUntil(() => started.includes(8));
  releases.at(-1)!();
  await waitUntil(() => scheduler.activeCount === 0);
});

test('batch preflight is atomic, persisted expected count seals and retries cannot add tasks', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = { callerType: 'ui', principalKey: 'ui:' + env.userId, userId: env.userId };
    const first = { requestId: 'a', provider: 'codex', prompt: 'first', projectPath: env.repoDir, workspaceMode: 'inplace' as const };
    await assert.rejects(kernel.dispatchBatch({ batchId: 'bad', tasks: [first, { ...first, requestId: 'b', provider: 'missing' }] }, caller));
    assert.equal(kernel.listTasks({}, caller).tasks.length, 0);
    const task = await kernel.dispatchTask({ ...first, batchId: 'ok', expectedBatchCount: 2 }, caller);
    await kernel.dispatchTask({ ...first, batchId: 'ok', requestId: 'b' }, caller);
    assert.equal(executionsDb.getBatchById('ok')?.sealed, 1);
    await assert.rejects(kernel.dispatchTask({ ...first, batchId: 'ok', requestId: 'c' }, caller));
    await waitUntil(() => kernel.listTasks({}, caller).tasks.every(row => row.stopConfirmed));
    assert.equal(kernel.getTask({ taskId: task.taskId }, caller).promptPreview, 'first');
    updateExecutionSettings({ enabled: false });
    await assert.rejects(kernel.dispatchTask(first, caller), { code: 'ORCHESTRATION_DISABLED' });
    assert.equal(kernel.listTasks({ projectPath: env.repoDir }, caller).tasks.length, 2);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('subproject mappings survive sync and manual chat, reject siblings and symlinks', async () => {
  const env = setupTestEnv();
  try {
    const project = path.join(env.repoDir, 'app');
    mkdirSync(path.join(project, 'src'), { recursive: true });
    writeFileSync(path.join(project, 'src', 'data'), 'a');
    git(['add', 'app'], env.repoDir);
    git(['commit', '-m', 'app'], env.repoDir);
    projectsDb.createProjectPath(project, 'app');
    sessionsDb.createAppSession('sub', 'zcode', project);
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const owner: ExecutionCaller = { callerType: 'session', principalKey: 'session:sub', userId: env.userId,
      coordinatorSessionId: 'sub', projectPath: project, coordinatorPermissionMode: 'default' };
    const input = { requestId: 'sub', provider: 'codex', prompt: 'check', cwd: path.join(project, 'src') };
    const task = await kernel.dispatchTask(input, owner);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const row = kernel.getTask({ taskId: task.taskId }, owner);
    assert.equal(row.cwd, path.join(row.worktreePath!, 'app/src'));
    assert.equal(row.projectPath, project);
    assert.equal(row.permissionMode, 'default');
    assert.equal(git(['status', '--porcelain'], env.repoDir), '');
    assert.equal(path.dirname(row.worktreePath!), path.join(realpathSync(env.repoDir), '.worktrees'));
    sessionsDb.createSession('native-' + row.workerSessionId, 'codex', row.cwd);
    assert.equal(sessionsDb.getSessionById(row.workerSessionId!)?.project_path, project);
    assert.equal(projectsDb.getProjectPath(row.cwd), null);
    const lease = await kernel.beforeInteractiveSend(row.workerSessionId!, 'again');
    assert.equal(lease?.cwd, row.cwd);
    await lease!.settle({ success: true, stopped: true });
    symlinkSync(env.root, path.join(project, 'outside'));
    for (const cwd of [row.worktreePath!, env.repoDir, path.join(project, 'outside')]) {
      await assert.rejects(kernel.dispatchTask({ ...input, cwd, workspaceMode: 'inplace' }, owner), { code: 'ORCHESTRATION_CROSS_PROJECT_FORBIDDEN' });
    }
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('setup runs postCreate without waiting for approval, defaults UI permissionMode to acceptEdits, preserves argv and does not expose the static credential', async () => {
  const env = setupTestEnv();
  const previousToken = process.env.CLOUDCLI_EXECUTION_TOKEN;
  process.env.CLOUDCLI_EXECUTION_TOKEN = 'test-only';
  try {
    const config = { worktree: { postCreate: [[process.execPath, '-e',
      "require('node:fs').writeFileSync('result', process.env.CLOUDCLI_EXECUTION_TOKEN ? 'unexpected' : process.argv[1])", 'literal $HOME']] } };
    writeFileSync(path.join(env.repoDir, 'nexus.config.json'), JSON.stringify(config));
    assert.deepEqual(readWorktreePostCreateCommands(env.repoDir), config.worktree.postCreate);
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = { callerType: 'ui', principalKey: 'ui:' + env.userId, userId: env.userId };
    const input = { requestId: 'setup', provider: 'codex', prompt: 'setup', projectPath: env.repoDir };
    const task = await kernel.dispatchTask(input, caller);
    assert.equal(task.permissionMode, 'acceptEdits');
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const cwd = kernel.getTask({ taskId: task.taskId }, caller).cwd;
    assert.equal(readFileSync(path.join(cwd, 'result'), 'utf8'), 'literal $HOME');
    executionsDb.updateTask(task.taskId, { state: 'interrupted', worker_session_id: null, stop_confirmed: 0 });
    await assert.rejects(kernel.cleanupTask({ taskId: task.taskId, force: true }, caller), { code: 'TASK_STOP_UNCONFIRMED' });
    await assert.rejects(kernel.cancelTask({ taskId: task.taskId }, caller), { code: 'TASK_STOP_UNCONFIRMED' });
    assert.equal((await kernel.cancelTask({ taskId: task.taskId, confirmStopped: true }, caller)).stopConfirmed, true);
  } finally {
    if (previousToken === undefined) delete process.env.CLOUDCLI_EXECUTION_TOKEN;
    else process.env.CLOUDCLI_EXECUTION_TOKEN = previousToken;
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('only a live coordinator renews a generation and revocation is permanent', context => {
  const env = setupTestEnv();
  try {
    const now = Date.now();
    context.mock.timers.enable({ apis: ['Date'], now });
    const owner = { userId: env.userId, coordinatorSessionId: 'coord-a', projectPath: env.repoDir };
    const grant = issueCoordinatorToken(owner)!;
    const resolve = () => resolveMcpCaller({ authorizationHeader: 'Bearer ' + grant.token, externalToken: undefined,
      externalRoots: [], defaultUserId: () => env.userId });
    context.mock.timers.tick(55 * 60_000);
    renewCoordinatorTokens(id => id === owner.coordinatorSessionId);
    context.mock.timers.tick(10 * 60_000);
    assert.equal(resolve()?.coordinatorSessionId, owner.coordinatorSessionId);
    revokeAllCoordinatorTokens();
    assert.equal(resolve(), null);
    assert.ok(issueCoordinatorToken(owner)!.generation > grant.generation);
  } finally {
    revokeAllCoordinatorTokens();
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('pending merge approval stays visible beyond history limit and refuses concurrent mutations', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = { callerType: 'session', principalKey: 'session:coord-a', projectPath: env.repoDir,
      coordinatorSessionId: 'coord-a', userId: env.userId, coordinatorPermissionMode: 'default' };
    const ui: ExecutionCaller = { callerType: 'ui', principalKey: 'ui:' + env.userId, userId: env.userId };
    const first = await kernel.dispatchTask({ requestId: 'first', provider: 'codex', prompt: 'work' }, caller);
    await waitUntil(() => executionsDb.getTaskById(first.taskId)?.state === 'succeeded');
    const newer = await kernel.dispatchTask({ requestId: 'later', provider: 'codex', prompt: 'next', workspaceMode: 'inplace' }, caller);
    await waitUntil(() => executionsDb.getTaskById(newer.taskId)?.state === 'succeeded');
    const merge = kernel.mergeTask({ taskId: first.taskId }, caller);
    const pending = () => kernel.listTasks({ limit: 1 }, ui).tasks.find(row => row.taskId === first.taskId)?.approval;
    await waitUntil(() => Boolean(pending()));
    await assert.rejects(kernel.cleanupTask({ taskId: first.taskId }, ui), { code: 'TASK_APPROVAL_PENDING' });
    kernel.decideApproval(first.taskId, pending()!.id, false, ui);
    await assert.rejects(merge, { code: 'APPROVAL_DENIED' });
    assert.equal(pending(), undefined);
    assert.equal(executionsDb.listActiveCallbacksByTaskId(first.taskId).length, 1);
    await kernel.cleanupTask({ taskId: first.taskId }, ui);
    assert.equal(executionsDb.listActiveCallbacksByTaskId(first.taskId).length, 0);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #4: explicit worker permission downgrade ----------------

test('acceptance #4: an explicit lower or equal worker tier passes and the worker runs at it', async () => {
  const env = setupTestEnv();
  try {
    const launchCalls: KernelLaunchInput[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createRecordingLaunch(launchCalls) });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const cases = [
      { requestId: 'down-default', permissionMode: 'default' },
      { requestId: 'down-accept', permissionMode: 'acceptEdits' },
      { requestId: 'same-bypass', permissionMode: 'bypassPermissions' },
    ] as const;
    const dispatched: Array<Awaited<ReturnType<typeof kernel.dispatchTask>>> = [];
    for (const item of cases) {
      dispatched.push(await kernel.dispatchTask({
        requestId: item.requestId, provider: 'zcode', prompt: item.requestId,
        workspaceMode: 'inplace', permissionMode: item.permissionMode,
      }, caller));
    }
    await waitUntil(() => launchCalls.length === 3
      && dispatched.every((view) => executionsDb.getTaskById(view.taskId)?.state === 'succeeded'));

    for (const [index, item] of cases.entries()) {
      const view = kernel.getTask({ taskId: dispatched[index].taskId, includeEvents: false }, caller);
      assert.equal(view.permissionMode, item.permissionMode, `task ${item.requestId} permissionMode`);
      assert.equal(launchCalls[index].permissionMode, item.permissionMode, `launch ${item.requestId} permissionMode`);
      assert.equal(
        sessionsDb.getSessionById(view.workerSessionId!)?.permission_mode,
        item.permissionMode,
        `worker session ${item.requestId} permission_mode`,
      );
    }
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #6: capability payload and capacity source ----------------

test('acceptance #6: capabilities carry maxConcurrency per provider and no pool field', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      capabilities: [
        { provider: 'zcode', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['glm-test'], defaultModel: 'glm-test', maxConcurrency: 4 },
        { provider: 'codex', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['gpt-test'], defaultModel: 'gpt-test' },
      ],
    });
    const caps = await kernel.getCapabilities();
    assert.equal('pool' in caps, false, 'capabilities must not expose a pool field');
    assert.equal(caps.providers.length, 2);
    for (const provider of caps.providers) {
      assert.ok('maxConcurrency' in provider, `provider ${provider.provider} must carry maxConcurrency`);
    }
    assert.equal(caps.providers.find((provider) => provider.provider === 'zcode')?.maxConcurrency, 4);
    assert.equal(caps.providers.find((provider) => provider.provider === 'codex')?.maxConcurrency, null);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #6: dispatch alone records engine capacity, so queued work respects it without a capabilities query', async () => {
  const env = setupTestEnv();
  try {
    const launches: BlockingLaunch[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: createBlockingLaunch(launches),
      capabilities: [
        { provider: 'zcode', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['glm-test'], defaultModel: 'glm-test', maxConcurrency: 4 },
        { provider: 'codex', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['gpt-test'], defaultModel: 'gpt-test' },
      ],
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const taskViews: Array<Awaited<ReturnType<typeof kernel.dispatchTask>>> = [];
    for (let index = 0; index < 6; index++) {
      taskViews.push(await kernel.dispatchTask({
        requestId: `cap-${index}`, provider: 'zcode', prompt: `p${index}`, workspaceMode: 'inplace',
      }, caller));
    }
    // Global limit is 6 but the engine holds only 4 slots: the rest must queue.
    await waitUntil(() => launches.length === 4);
    const tasks = () => kernel.listTasks({}, caller).tasks;
    assert.equal(tasks().filter((task) => task.provider === 'zcode' && task.state === 'running').length, 4);
    assert.equal(tasks().filter((task) => task.provider === 'zcode' && task.state === 'queued').length, 2);
    // A replayed requestId returns the bare task view; only a fresh dispatch reports its queue position.
    const last = taskViews[5] as Awaited<ReturnType<typeof kernel.dispatchTask>> & { queuePosition?: number };
    assert.ok((last.queuePosition ?? 0) >= 1, 'the last dispatched task must report a queue position');

    // An unlimited engine still gets a free global slot.
    const codexTask = await kernel.dispatchTask({
      requestId: 'cap-codex', provider: 'codex', prompt: 'unlimited', workspaceMode: 'inplace',
    }, caller);
    await waitUntil(() => launches.some((launch) => launch.input.provider === 'codex'));
    assert.equal(tasks().filter((task) => task.state === 'queued').length, 2);
    assert.equal(executionsDb.getTaskById(codexTask.taskId)?.state, 'running');

    launches.forEach((launch) => launch.release());
    // The two queued tasks start fresh blocked launches once slots free up.
    await waitUntil(() => launches.length === 7);
    launches.forEach((launch) => launch.release());
    await waitUntil(() => kernel.listTasks({}, caller).tasks.every((task) => task.state === 'succeeded'));
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #10: kernel-level merge conflict rollback ----------------

test('acceptance #10: a conflicting merge rolls back with a clean main repo and merges after a rework turn', async () => {
  const env = setupTestEnv();
  try {
    const launchImpl = (input: KernelLaunchInput, onEvent: (msg: unknown) => void) => {
      const target = path.join(input.cwd, 'shared.txt');
      // The rework turn adopts the main repo's current content so the retry merges cleanly.
      writeFileSync(target, input.prompt === 'conflict' ? 'worker-v1\n' : readFileSync(path.join(env.repoDir, 'shared.txt'), 'utf8'), 'utf8');
      git(['add', 'shared.txt'], input.cwd);
      git(['commit', '-m', input.prompt], input.cwd);
      sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
      onEvent({ kind: 'complete', exitCode: 0 });
      return { done: Promise.resolve({ success: true, stopped: true }), cancel: async () => true };
    };
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-merge', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-merge', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };

    const task = await kernel.dispatchTask({
      requestId: 'conflict-1', provider: 'zcode', prompt: 'conflict',
      workspaceMode: 'worktree', skipWorktreeInit: true,
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');

    // Main advances onto the same file: the merge must conflict and roll back.
    writeFileSync(path.join(env.repoDir, 'shared.txt'), 'main-v1\n', 'utf8');
    git(['add', 'shared.txt'], env.repoDir);
    git(['commit', '-m', 'main change'], env.repoDir);
    const headBeforeMerge = git(['rev-parse', 'HEAD'], env.repoDir);

    await assert.rejects(
      () => kernel.mergeTask({ taskId: task.taskId }, caller),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'WORKTREE_MERGE_CONFLICT'
        && Array.isArray(err.details) && (err.details as string[]).includes('shared.txt'),
    );
    assert.equal(git(['status', '--porcelain'], env.repoDir), '', 'main repo must be clean after conflict rollback');
    assert.equal(git(['rev-parse', 'HEAD'], env.repoDir), headBeforeMerge, 'no merge commit may survive');

    // The task still accepts a rework turn and merges afterwards.
    await kernel.continueTask({ taskId: task.taskId, requestId: 'resolve-1', prompt: 'resolve' }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const merged = await kernel.mergeTask({ taskId: task.taskId }, caller);
    assert.equal(merged.outcome, 'merged');
    assert.equal(readFileSync(path.join(env.repoDir, 'shared.txt'), 'utf8'), 'main-v1\n');
    assert.equal(git(['status', '--porcelain'], env.repoDir), '');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #15: permission changes while queued ----------------

test('acceptance #15: a coordinator downgrade lowers a queued task at start while an upgrade leaves it', async () => {
  const env = setupTestEnv();
  try {
    updateExecutionSettings({ globalConcurrencyLimit: 1 });
    const launches: BlockingLaunch[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createBlockingLaunch(launches) });
    const callerBypass: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const callerDefault: ExecutionCaller = { ...callerBypass, coordinatorPermissionMode: 'default' };

    const first = await kernel.dispatchTask({ requestId: 'perm-1', provider: 'zcode', prompt: 'first', workspaceMode: 'inplace' }, callerBypass);
    const second = await kernel.dispatchTask({ requestId: 'perm-2', provider: 'zcode', prompt: 'second', workspaceMode: 'inplace' }, callerBypass);
    assert.equal(executionsDb.getTaskById(second.taskId)?.state, 'queued');
    await waitUntil(() => executionsDb.getTaskById(first.taskId)?.state === 'running');

    // Downgrade while queued: the task must start at the lowered level.
    sessionsDb.setSessionPermissionMode('coord-a', 'default');
    launches[0].release();
    await waitUntil(() => launches.length === 2 && executionsDb.getTaskById(second.taskId)?.state === 'running');
    const secondView = kernel.getTask({ taskId: second.taskId, includeEvents: false }, callerBypass);
    assert.equal(secondView.permissionMode, 'default');
    assert.equal(launches[1].input.permissionMode, 'default');
    assert.equal(sessionsDb.getSessionById(secondView.workerSessionId!)?.permission_mode, 'default');

    // Upgrade while queued: the task must keep its enqueued level.
    const third = await kernel.dispatchTask({ requestId: 'perm-3', provider: 'zcode', prompt: 'third', workspaceMode: 'inplace' }, callerDefault);
    assert.equal(executionsDb.getTaskById(third.taskId)?.state, 'queued');
    sessionsDb.setSessionPermissionMode('coord-a', 'bypassPermissions');
    launches[1].release();
    await waitUntil(() => launches.length === 3 && executionsDb.getTaskById(third.taskId)?.state === 'running');
    const thirdView = kernel.getTask({ taskId: third.taskId, includeEvents: false }, callerBypass);
    assert.equal(thirdView.permissionMode, 'default');
    assert.equal(launches[2].input.permissionMode, 'default');
    assert.equal(sessionsDb.getSessionById(thirdView.workerSessionId!)?.permission_mode, 'default');

    launches.forEach((launch) => launch.release());
    await waitUntil(() => executionsDb.getTaskById(third.taskId)?.state === 'succeeded');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #16: postCreate follows allowWorktreePostCreate without approval ----------------

test('acceptance #16: postCreate runs directly for non-bypass coordinators when enabled and is skipped when disabled', async () => {
  const env = setupTestEnv();
  try {
    sessionsDb.setSessionPermissionMode('coord-pc', 'default');
    const marker = path.join(env.repoDir, 'postcreate-marker.txt');
    writeFileSync(path.join(env.repoDir, 'nexus.config.json'), JSON.stringify({ postCreate: [`touch ${marker}`] }));
    git(['add', 'nexus.config.json'], env.repoDir);
    git(['commit', '-m', 'postcreate config'], env.repoDir);
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-pc', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-pc', coordinatorPermissionMode: 'default', projectPath: env.repoDir, depth: 0,
    };

    // Disabled: postCreate does not run.
    updateExecutionSettings({ allowWorktreePostCreate: false });
    const skipped = await kernel.dispatchTask({
      requestId: 'postcreate-disabled', provider: 'zcode', prompt: 'x', workspaceMode: 'worktree',
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(skipped.taskId)?.state === 'succeeded');
    assert.equal(existsSync(marker), false, 'postCreate must not run when allowWorktreePostCreate is false');

    // Enabled: postCreate runs directly without waiting_approval even for default permissionMode.
    updateExecutionSettings({ allowWorktreePostCreate: true });
    const ran = await kernel.dispatchTask({
      requestId: 'postcreate-enabled', provider: 'zcode', prompt: 'x', workspaceMode: 'worktree',
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(ran.taskId)?.state === 'succeeded');
    assert.equal(existsSync(marker), true, 'postCreate must run directly when allowWorktreePostCreate is true');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('acceptance #16: merge and cleanup require both caller and live coordinator bypass, regardless of worker mode', { timeout: 5000 }, async (context) => {
  const env = setupTestEnv();
  try {
    sessionsDb.setSessionPermissionMode('coord-merge', 'default');
    const launchCalls: KernelLaunchInput[] = [];
    const launchImpl = (input: KernelLaunchInput, onEvent: (msg: unknown) => void) => {
      writeFileSync(path.join(input.cwd, 'work.txt'), `${input.prompt}\n`, 'utf8');
      git(['add', 'work.txt'], input.cwd);
      git(['commit', '-m', input.prompt], input.cwd);
      return createRecordingLaunch(launchCalls)(input, onEvent);
    };
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-merge', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-merge', coordinatorPermissionMode: 'default', projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'merge-timeout', provider: 'zcode', prompt: 'work',
      workspaceMode: 'worktree', skipWorktreeInit: true,
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const headBefore = git(['rev-parse', 'HEAD'], env.repoDir);
    const commitCountBefore = git(['rev-list', '--count', 'HEAD'], env.repoDir);

    context.mock.timers.enable({ apis: ['setTimeout'] });
    const elevated = { ...caller, coordinatorPermissionMode: 'bypassPermissions' };
    const merge = kernel.mergeTask({ taskId: task.taskId }, elevated);
    const ui: ExecutionCaller = { callerType: 'ui', principalKey: `ui:${env.userId}`, userId: env.userId };
    await pollImmediate(() => Boolean(kernel.listTasks({}, ui).tasks.find((item) => item.taskId === task.taskId)?.approval));
    context.mock.timers.tick(1_900_000);
    await assert.rejects(merge, (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'APPROVAL_DENIED');

    assert.equal(git(['rev-parse', 'HEAD'], env.repoDir), headBefore, 'no merge commit may be created');
    assert.equal(git(['rev-list', '--count', 'HEAD'], env.repoDir), commitCountBefore);
    assert.equal(git(['status', '--porcelain'], env.repoDir), '');
    assert.equal(kernel.listTasks({}, ui).tasks.find((item) => item.taskId === task.taskId)?.approval, undefined);

    sessionsDb.setSessionPermissionMode('coord-merge', 'bypassPermissions');
    const cleanup = kernel.cleanupTask({ taskId: task.taskId }, caller);
    await pollImmediate(() => Boolean(kernel.listTasks({}, ui).tasks.find(item => item.taskId === task.taskId)?.approval));
    context.mock.timers.tick(1_900_000);
    await assert.rejects(cleanup, { code: 'APPROVAL_DENIED' });

    assert.equal(executionsDb.getTaskById(task.taskId)?.permission_mode, 'default');
    const merged = await kernel.mergeTask({ taskId: task.taskId, removeAfterMerge: false }, elevated);
    assert.equal(merged.outcome, 'merged');
    await kernel.cleanupTask({ taskId: task.taskId }, elevated);
    assert.ok(executionsDb.getTaskById(task.taskId)?.worktree_cleaned_at);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #19: cwd stability across dispatch, continue, manual chat ----------------

test('acceptance #19: dispatch, continue and manual chat keep one cwd per task, and a missing directory is refused', async () => {
  const env = setupTestEnv();
  try {
    const appProject = path.join(env.repoDir, 'app');
    const srcDir = path.join(appProject, 'src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, 'data'), 'a');
    git(['add', 'app'], env.repoDir);
    git(['commit', '-m', 'app'], env.repoDir);
    projectsDb.createProjectPath(appProject, 'app');
    sessionsDb.createAppSession('coord-g', 'zcode', appProject, 'Coordinator');
    sessionsDb.setSessionPermissionMode('coord-g', 'bypassPermissions');

    const launchCalls: KernelLaunchInput[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createRecordingLaunch(launchCalls) });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-g', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-g', coordinatorPermissionMode: 'bypassPermissions', projectPath: appProject, depth: 0,
    };
    const ui: ExecutionCaller = { callerType: 'ui', principalKey: `ui:${env.userId}`, userId: env.userId };

    // Mode A: in-place execution in a subdirectory project.
    const inplace = await kernel.dispatchTask({
      requestId: 'g-inplace', provider: 'zcode', prompt: 'inplace', workspaceMode: 'inplace', cwd: srcDir,
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(inplace.taskId)?.state === 'succeeded');
    const inplaceCwd = realpathSync(srcDir);
    assert.equal(launchCalls[0].cwd, inplaceCwd);

    await kernel.continueTask({ taskId: inplace.taskId, requestId: 'g-inplace-continue', prompt: 'again' }, caller);
    await waitUntil(() => executionsDb.getTaskById(inplace.taskId)?.state === 'succeeded');
    assert.equal(launchCalls[1].cwd, inplaceCwd);

    const inplaceLease = await kernel.beforeInteractiveSend(launchCalls[1].workerSessionId, 'manual turn');
    assert.equal(inplaceLease?.cwd, inplaceCwd);
    await inplaceLease!.settle({ stopped: true, success: true });
    await waitUntil(() => executionsDb.getTaskById(inplace.taskId)?.state === 'succeeded');

    // Mode B: execution in a new worktree of the same subdirectory project.
    const worktreeTask = await kernel.dispatchTask({
      requestId: 'g-worktree', provider: 'zcode', prompt: 'worktree', workspaceMode: 'worktree', skipWorktreeInit: true,
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(worktreeTask.taskId)?.state === 'succeeded');
    const worktreeView = kernel.getTask({ taskId: worktreeTask.taskId, includeEvents: false }, caller);
    // The tree hangs off the repository root even though the project is one of its sub-directories.
    assert.equal(path.dirname(worktreeView.worktreePath!), path.join(realpathSync(env.repoDir), '.worktrees'));
    const worktreeCwd = path.join(worktreeView.worktreePath!, 'app');
    assert.equal(launchCalls[2].cwd, worktreeCwd);
    assert.equal(worktreeView.cwd, worktreeCwd);

    await kernel.continueTask({ taskId: worktreeTask.taskId, requestId: 'g-worktree-continue', prompt: 'again' }, caller);
    await waitUntil(() => executionsDb.getTaskById(worktreeTask.taskId)?.state === 'succeeded');
    assert.equal(launchCalls[3].cwd, worktreeCwd);

    const worktreeLease = await kernel.beforeInteractiveSend(launchCalls[3].workerSessionId, 'manual turn');
    assert.equal(worktreeLease?.cwd, worktreeCwd);
    await worktreeLease!.settle({ stopped: true, success: true });
    await waitUntil(() => executionsDb.getTaskById(worktreeTask.taskId)?.state === 'succeeded');

    // Missing directory: refuse instead of falling back to another directory.
    rmSync(worktreeView.worktreePath!, { recursive: true, force: true });
    await assert.rejects(
      () => kernel.continueTask({ taskId: worktreeTask.taskId, requestId: 'g-worktree-gone', prompt: 'again' }, caller),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'TASK_WORKTREE_UNAVAILABLE',
    );
    await assert.rejects(
      () => kernel.beforeInteractiveSend(launchCalls[3].workerSessionId, 'manual turn'),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'TASK_WORKTREE_UNAVAILABLE',
    );

    const runsBefore = kernel.getTask({ taskId: inplace.taskId, includeEvents: false }, caller).runs.length;
    rmSync(srcDir, { recursive: true, force: true });
    await assert.rejects(
      () => kernel.continueTask({ taskId: inplace.taskId, requestId: 'g-inplace-gone', prompt: 'again' }, caller),
      /ENOENT|no such file/i,
    );
    await assert.rejects(() => kernel.beforeInteractiveSend(launchCalls[1].workerSessionId, 'manual turn'), /ENOENT|no such file/i);
    const inplaceAfter = kernel.getTask({ taskId: inplace.taskId, includeEvents: false }, caller);
    assert.equal(inplaceAfter.runs.length, runsBefore, 'no run may be created for a missing directory');
    assert.equal(inplaceAfter.cwd, inplaceCwd, 'the recorded cwd must not fall back');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #21: disable/re-enable only resumes undelivered callbacks ----------------

test('acceptance #21: disabling revokes tokens and pauses callbacks; re-enabling delivers only pending ones', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const issued = issueCoordinatorToken({ userId: env.userId, coordinatorSessionId: 'coord-cb', projectPath: env.repoDir, depth: 0 });
    assert.ok(issued);
    const app = express();
    app.use(express.json());
    app.use('/mcp/execution', createExecutionMcpRouter({
      externalToken: undefined,
      externalRoots: () => [],
      // The MCP is injected mid-turn, so a live coordinator session is busy.
      isSessionBusy: () => true,
      defaultUserId: () => env.userId,
      kernel: () => kernel,
    }));
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = new URL(`http://127.0.0.1:${address.port}/mcp/execution`);
    const client = new Client({ name: 'execution-gate-test', version: '2.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${issued.token}` } } }));
      await client.listTools();

      updateExecutionSettings({ enabled: false });
      const revoked = new Client({ name: 'execution-gate-test-revoked', version: '2.0.0' });
      await assert.rejects(
        revoked.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${issued.token}` } } })),
        (error: unknown) => (error as { code?: unknown }).code === 401,
        'a token issued before the switch was turned off must stop working',
      );
      await revoked.close();
      assert.equal(resolveMcpCaller({
        authorizationHeader: `Bearer ${issued.token}`, externalToken: undefined,
        externalRoots: [], defaultUserId: () => env.userId,
        }), null);

      executionsDb.insertCallback({
        callback_id: 'cb-21-delivered', task_id: null, run_id: null, batch_id: null,
        coordinator_session_id: 'coord-cb', payload_json: JSON.stringify({ marker: 'delivered-21' }),
        status: 'pending', attempts: 0, lease_owner: null, lease_expires_at_ms: null,
        coalesced_into_id: null, host_run_id: null, last_error: null,
        });
      executionsDb.updateCallbackStatus(['cb-21-delivered'], 'delivered', {});
      executionsDb.insertCallback({
        callback_id: 'cb-21-pending', task_id: null, run_id: null, batch_id: null,
        coordinator_session_id: 'coord-cb', payload_json: JSON.stringify({ marker: 'pending-21' }),
        status: 'pending', attempts: 0, lease_owner: null, lease_expires_at_ms: null,
        coalesced_into_id: null, host_run_id: null, last_error: null,
        });

      const deliveries: string[] = [];
      const dispatcher = createExecutionCallbackDispatcher({
        debounceMs: 0,
        // Mirrors the module wiring: a disabled switch pauses callback claiming.
        isCoordinatorBusy: () => !getExecutionSettings().enabled,
        isCoordinatorArchivedOrMissing: () => false,
        getCoordinatorUserId: () => env.userId,
        deliverMessage: async ({ content }) => {
          deliveries.push(content);
          return { started: true, error: null };
        },
      });
      await dispatcher.drainOnce();
      assert.equal(deliveries.length, 0, 'no callback may be delivered while disabled');
      assert.equal(executionsDb.getCallbackById('cb-21-delivered')?.status, 'delivered');
      assert.equal(executionsDb.getCallbackById('cb-21-pending')?.status, 'pending');

      updateExecutionSettings({ enabled: true });
      await dispatcher.drainOnce();
      assert.equal(deliveries.length, 1, 'only the pending callback is delivered after re-enable');
      assert.ok(deliveries[0].includes('pending-21'), 'the delivered content must be the pending callback');
      assert.equal(deliveries[0].includes('delivered-21'), false, 'the delivered callback must not be re-sent');
      assert.equal(executionsDb.getCallbackById('cb-21-pending')?.status, 'delivered');
      assert.equal(executionsDb.getCallbackById('cb-21-delivered')?.status, 'delivered');
      assert.equal(executionsDb.getCallbackById('cb-21-delivered')?.attempts, 0);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- new behavior: coordinator-supplied projectPath ----------------

test('a session coordinator may only name its own project path', async () => {
  const env = setupTestEnv();
  try {
    const launchCalls: KernelLaunchInput[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createRecordingLaunch(launchCalls) });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const crossProject = (err: unknown) => err instanceof AppError
      && err.statusCode === 403 && err.code === 'ORCHESTRATION_CROSS_PROJECT_FORBIDDEN';

    const own = await kernel.dispatchTask({
      requestId: 'pp-own', provider: 'zcode', prompt: 'own', workspaceMode: 'inplace', projectPath: env.repoDir,
    }, caller);
    assert.ok(own.taskId);

    const subdir = path.join(env.repoDir, 'subdir');
    mkdirSync(subdir, { recursive: true });
    const otherDir = path.join(env.root, 'other-project');
    mkdirSync(otherDir, { recursive: true });
    for (const [requestId, projectPath] of [
      ['pp-subdir', subdir],
      ['pp-other', otherDir],
      ['pp-missing', path.join(env.root, 'missing-dir')],
    ] as const) {
      await assert.rejects(
        () => kernel.dispatchTask({
          requestId, provider: 'zcode', prompt: requestId, workspaceMode: 'inplace', projectPath,
        }, caller),
        crossProject,
        `projectPath ${projectPath} must be rejected`,
      );
    }
    assert.equal(kernel.listTasks({}, caller).tasks.length, 1, 'rejected dispatches must not create tasks');
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- new behavior: archived coordinator error codes ----------------

test('an archived or missing coordinator gets ORCHESTRATION_COORDINATOR_UNAVAILABLE while a project mismatch stays CROSS_PROJECT_FORBIDDEN', async () => {
  const env = setupTestEnv();
  try {
    const launchCalls: KernelLaunchInput[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createRecordingLaunch(launchCalls) });
    const makeCaller = (sessionId: string): ExecutionCaller => ({
      principalKey: `session:${sessionId}`, callerType: 'session', userId: env.userId,
      coordinatorSessionId: sessionId, coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    });
    const unavailable = (err: unknown) => err instanceof AppError
      && err.statusCode === 403 && err.code === 'ORCHESTRATION_COORDINATOR_UNAVAILABLE';

    const archivedTask = await kernel.dispatchTask({
      requestId: 'j-archived', provider: 'zcode', prompt: 'x', workspaceMode: 'inplace',
    }, makeCaller('coord-a'));
    await waitUntil(() => executionsDb.getTaskById(archivedTask.taskId)?.state === 'succeeded');
    sessionsDb.updateSessionIsArchived('coord-a', true);
    await assert.rejects(
      () => kernel.continueTask({ taskId: archivedTask.taskId, requestId: 'j-archived-c', prompt: 'again' }, makeCaller('coord-a')),
      unavailable,
    );
    await assert.rejects(() => kernel.beforeInteractiveSend(launchCalls[0].workerSessionId, 'manual turn'), unavailable);

    const missingTask = await kernel.dispatchTask({
      requestId: 'j-missing', provider: 'zcode', prompt: 'x', workspaceMode: 'inplace',
    }, makeCaller('coord-b'));
    await waitUntil(() => executionsDb.getTaskById(missingTask.taskId)?.state === 'succeeded');
    sessionsDb.deleteSessionById('coord-b');
    await assert.rejects(
      () => kernel.continueTask({ taskId: missingTask.taskId, requestId: 'j-missing-c', prompt: 'again' }, makeCaller('coord-b')),
      unavailable,
    );

    // A live coordinator whose project no longer matches the task stays CROSS_PROJECT.
    const movedProject = path.join(env.root, 'moved-project');
    mkdirSync(movedProject, { recursive: true });
    projectsDb.createProjectPath(movedProject, 'moved');
    const movedTask = await kernel.dispatchTask({
      requestId: 'j-moved', provider: 'zcode', prompt: 'x', workspaceMode: 'inplace',
    }, makeCaller('coord-manual'));
    await waitUntil(() => executionsDb.getTaskById(movedTask.taskId)?.state === 'succeeded');
    getConnection().prepare('UPDATE sessions SET project_path = ? WHERE session_id = ?').run(movedProject, 'coord-manual');
    await assert.rejects(
      () => kernel.continueTask({ taskId: movedTask.taskId, requestId: 'j-moved-c', prompt: 'again' }, makeCaller('coord-manual')),
      (err: unknown) => err instanceof AppError
        && err.statusCode === 403 && err.code === 'ORCHESTRATION_CROSS_PROJECT_FORBIDDEN',
    );
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- task view fields ----------------

test('task views expose currentRunId but no runId, while each run keeps its own runId', async () => {
  const env = setupTestEnv();
  try {
    const launchCalls: KernelLaunchInput[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createRecordingLaunch(launchCalls) });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const dispatched = await kernel.dispatchTask({
      requestId: 'view-fields', provider: 'zcode', prompt: 'x', workspaceMode: 'inplace',
    }, caller);
    assert.equal('runId' in dispatched, false, 'dispatch result must not expose runId');
    assert.equal(typeof dispatched.currentRunId, 'string');
    await waitUntil(() => executionsDb.getTaskById(dispatched.taskId)?.state === 'succeeded');

    const continuation = await kernel.continueTask({ taskId: dispatched.taskId, requestId: 'view-fields-c', prompt: 'again' }, caller);
    await waitUntil(() => executionsDb.getTaskById(dispatched.taskId)?.state === 'succeeded');

    const view = kernel.getTask({ taskId: dispatched.taskId, includeEvents: false }, caller);
    assert.equal('runId' in view, false, 'task view must not expose runId');
    assert.equal(view.currentRunId, continuation.run.runId);
    assert.equal(view.runs.length, 2);
    for (const run of view.runs) {
      assert.equal(typeof run.runId, 'string');
      assert.equal(run.taskId, dispatched.taskId);
    }
    assert.equal(view.runs.at(-1)?.runId, view.currentRunId);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #2: REST dispatch while orchestration is off ----------------

/** Serves `router` at `/api/executions` with every request signed in as `userId`. */
async function listenForUiUser(router: express.Router, userId: number) {
  const app = express();
  app.use(express.json());
  app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as express.Request & { user?: { id: number } }).user = { id: userId };
    next();
  });
  app.use('/api/executions', router);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    post: (body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/executions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

test('acceptance #2: POST /api/executions answers 409 while orchestration is switched off', async () => {
  const env = setupTestEnv();
  let rest: Awaited<ReturnType<typeof listenForUiUser>> | null = null;
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    rest = await listenForUiUser(createExecutionRestRouter({ kernel: () => kernel }), env.userId);
    const body = { requestId: 'rest-switch', provider: 'zcode', prompt: 'x', projectPath: env.repoDir };

    updateExecutionSettings({ enabled: false });
    const disabled = await rest.post(body);
    assert.equal(disabled.status, 409);
    assert.equal(((await disabled.json()) as { code?: string }).code, 'ORCHESTRATION_DISABLED');

    // The switch is the only thing that changed, so the same request starts a task once it is back on.
    updateExecutionSettings({ enabled: true });
    const enabled = await rest.post(body);
    assert.equal(enabled.status, 201);
    assert.equal(typeof ((await enabled.json()) as { taskId?: string }).taskId, 'string');
  } finally {
    await rest?.close();
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #5: read-only chat sessions get no orchestration writes ----------------

test('acceptance #5: a chat session switched to a read-only mode loses its token and cannot dispatch, continue, merge or clean up', async () => {
  const env = setupTestEnv();
  try {
    sessionsDb.createAppSession('coord-ro', 'zcode', env.repoDir, 'Coordinator');
    sessionsDb.setSessionPermissionMode('coord-ro', 'bypassPermissions');
    const launchImpl = (input: KernelLaunchInput, onEvent: (msg: unknown) => void) => {
      writeFileSync(path.join(input.cwd, 'work.txt'), `${input.prompt}\n`, 'utf8');
      git(['add', 'work.txt'], input.cwd);
      git(['commit', '-m', input.prompt], input.cwd);
      return createRecordingLaunch([])(input, onEvent);
    };
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl });
    const readOnly: ExecutionCaller = {
      principalKey: 'session:coord-ro', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-ro', coordinatorPermissionMode: 'plan', projectPath: env.repoDir, depth: 0,
    };
    const grant = issueCoordinatorToken({ userId: env.userId, coordinatorSessionId: 'coord-ro', projectPath: env.repoDir, depth: 0 })!;
    const resolveToken = () => resolveMcpCaller({
      authorizationHeader: `Bearer ${grant.token}`, externalToken: undefined, externalRoots: [], defaultUserId: () => env.userId,
    });
    assert.equal(resolveToken()?.coordinatorSessionId, 'coord-ro');

    const writer: ExecutionCaller = { ...readOnly, coordinatorPermissionMode: 'bypassPermissions' };
    const task = await kernel.dispatchTask({
      requestId: 'ro-1', provider: 'zcode', prompt: 'work', workspaceMode: 'worktree', skipWorktreeInit: true,
    }, writer);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const worktreePath = kernel.getTask({ taskId: task.taskId, includeEvents: false }, writer).worktreePath!;
    const headBefore = git(['rev-parse', 'HEAD'], env.repoDir);

    // The session drops to a read-only mode: the token it already holds stops working at once.
    sessionsDb.setSessionPermissionMode('coord-ro', 'plan');
    assert.equal(resolveToken(), null);
    renewCoordinatorTokens(() => true);
    assert.equal(resolveToken(), null);

    // Every write is refused, whichever route asks for it.
    for (const attempt of [
      () => kernel.dispatchTask({ requestId: 'ro-2', provider: 'zcode', prompt: 'work', workspaceMode: 'inplace' }, readOnly),
      () => kernel.continueTask({ taskId: task.taskId, requestId: 'ro-1-c', prompt: 'again' }, readOnly),
      () => kernel.mergeTask({ taskId: task.taskId }, readOnly),
      () => kernel.cleanupTask({ taskId: task.taskId }, readOnly),
    ]) {
      await assert.rejects(attempt, { code: 'ORCHESTRATION_MODE_FORBIDDEN' });
    }
    assert.equal(git(['rev-parse', 'HEAD'], env.repoDir), headBefore, 'nothing was merged');
    assert.equal(git(['status', '--porcelain'], env.repoDir), '');
    assert.equal(existsSync(worktreePath), true, 'the worktree was not cleaned up');
    assert.equal(kernel.listTasks({}, writer).tasks.length, 1, 'no task was created');
  } finally {
    revokeAllCoordinatorTokens();
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #15: later turns stay under the coordinator's current permission ----------------

test('acceptance #15: a follow-up turn or a manual chat runs at the coordinator permission current at the time, never above it', async () => {
  const env = setupTestEnv();
  try {
    const launchCalls: KernelLaunchInput[] = [];
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl: createRecordingLaunch(launchCalls) });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({ requestId: 'perm-live', provider: 'zcode', prompt: 'x', workspaceMode: 'inplace' }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    assert.equal(launchCalls[0].permissionMode, 'bypassPermissions');

    // The coordinator is lowered between turns: the worker follows it down.
    sessionsDb.setSessionPermissionMode('coord-a', 'default');
    await kernel.continueTask({ taskId: task.taskId, requestId: 'perm-live-c', prompt: 'again' }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    assert.equal(launchCalls[1].permissionMode, 'default');
    // Asking for the tier the task used to run at is an elevation now.
    await assert.rejects(
      () => kernel.continueTask({
        taskId: task.taskId, requestId: 'perm-live-elevate', prompt: 'again', permissionMode: 'bypassPermissions',
      }, caller),
      { code: 'ORCHESTRATION_PERMISSION_ELEVATION_BLOCKED' },
    );
    assert.equal(launchCalls.length, 2, 'the refused turn never started');

    // A manual turn on the worker session without an explicit mode keeps the capped level.
    const lease = await kernel.beforeInteractiveSend(launchCalls[1].workerSessionId, 'manual turn');
    assert.equal(lease?.permissionMode, 'default');
    await lease!.settle({ stopped: true, success: true });
    assert.equal(sessionsDb.getSessionById(launchCalls[1].workerSessionId)?.permission_mode, 'default');

    // When the user explicitly selects a permission mode in the UI, the manual turn honors it.
    const overrideLease = await kernel.beforeInteractiveSend(
      launchCalls[1].workerSessionId,
      'manual override',
      undefined,
      'bypassPermissions',
    );
    assert.equal(overrideLease?.permissionMode, 'bypassPermissions');
    assert.equal(executionsDb.getTaskById(task.taskId)?.permission_mode, 'bypassPermissions');
    assert.equal(sessionsDb.getSessionById(launchCalls[1].workerSessionId)?.permission_mode, 'bypassPermissions');
    await overrideLease!.settle({ stopped: true, success: true });
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #16: an approval does not outlive the commits it covered ----------------

test('acceptance #16: a commit made while a merge approval is pending voids that approval', async () => {
  const env = setupTestEnv();
  try {
    const launchImpl = (input: KernelLaunchInput, onEvent: (msg: unknown) => void) => {
      writeFileSync(path.join(input.cwd, 'work.txt'), `${input.prompt}\n`, 'utf8');
      git(['add', 'work.txt'], input.cwd);
      git(['commit', '-m', input.prompt], input.cwd);
      return createRecordingLaunch([])(input, onEvent);
    };
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, { launchImpl });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-merge', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-merge', coordinatorPermissionMode: 'default', projectPath: env.repoDir, depth: 0,
    };
    const ui: ExecutionCaller = { callerType: 'ui', principalKey: `ui:${env.userId}`, userId: env.userId };
    const task = await kernel.dispatchTask({
      requestId: 'merge-drift', provider: 'zcode', prompt: 'work', workspaceMode: 'worktree', skipWorktreeInit: true,
    }, caller);
    await waitUntil(() => executionsDb.getTaskById(task.taskId)?.state === 'succeeded');
    const worktreePath = kernel.getTask({ taskId: task.taskId, includeEvents: false }, caller).worktreePath!;
    const pending = () => kernel.listTasks({}, ui).tasks.find(row => row.taskId === task.taskId)?.approval;

    // The worker branch moves on while the user is still looking at the request.
    const mergeWorkerDrift = kernel.mergeTask({ taskId: task.taskId }, caller);
    await waitUntil(() => Boolean(pending()));
    writeFileSync(path.join(worktreePath, 'late.txt'), 'late\n', 'utf8');
    git(['add', 'late.txt'], worktreePath);
    git(['commit', '-m', 'late change'], worktreePath);
    kernel.decideApproval(task.taskId, pending()!.id, true, ui);
    await assert.rejects(mergeWorkerDrift, { code: 'WORKTREE_HEAD_DRIFT' });

    // So does the branch the user expected the work to land on.
    const mergeTargetDrift = kernel.mergeTask({ taskId: task.taskId }, caller);
    await waitUntil(() => Boolean(pending()));
    writeFileSync(path.join(env.repoDir, 'main.txt'), 'main\n', 'utf8');
    git(['add', 'main.txt'], env.repoDir);
    git(['commit', '-m', 'main moves on'], env.repoDir);
    kernel.decideApproval(task.taskId, pending()!.id, true, ui);
    await assert.rejects(mergeTargetDrift, { code: 'WORKTREE_HEAD_DRIFT' });

    assert.equal(git(['status', '--porcelain'], env.repoDir), '');
    assert.equal(existsSync(path.join(env.repoDir, 'work.txt')), false, 'the worker commit was never merged');
    assert.equal(existsSync(worktreePath), true, 'the worktree is still there for a fresh request');
    assert.equal(pending(), undefined);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

// ---------------- acceptance #21: a long turn keeps its token through renewal ----------------

test('acceptance #21: a token renewed while its turn is still running stays usable for hours and expires once the turn ends', context => {
  const env = setupTestEnv();
  try {
    const now = Date.now();
    context.mock.timers.enable({ apis: ['Date'], now });
    const owner = { userId: env.userId, coordinatorSessionId: 'coord-a', projectPath: env.repoDir };
    const grant = issueCoordinatorToken(owner)!;
    const resolve = () => resolveMcpCaller({ authorizationHeader: `Bearer ${grant.token}`, externalToken: undefined,
      externalRoots: [], defaultUserId: () => env.userId });

    // A turn that runs for nearly three hours: each renewal inside the hour extends the same token.
    for (let renewal = 1; renewal <= 3; renewal += 1) {
      context.mock.timers.tick(55 * 60_000);
      renewCoordinatorTokens(id => id === owner.coordinatorSessionId);
      assert.equal(resolve()?.coordinatorSessionId, owner.coordinatorSessionId, `the token still works ${renewal * 55} minutes in`);
    }

    // Once the turn is over nothing renews it, and it expires with its hour.
    context.mock.timers.tick(60 * 60_000);
    assert.equal(resolve(), null);
  } finally {
    revokeAllCoordinatorTokens();
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('normalizes dispatch and continue effort against the target model catalog', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      modelEfforts: async (provider): Promise<Record<string, string[]>> => provider === 'zcode'
        ? { 'glm-test': ['low', 'medium', 'high', 'xhigh', 'max'] }
        : {},
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-effort',
      callerType: 'session',
      userId: env.userId,
      coordinatorSessionId: 'coord-a',
      coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir,
      depth: 0,
    };
    const waitSucceeded = async (taskId: string) => {
      await waitUntil(() => executionsDb.getTaskById(taskId)?.state === 'succeeded');
    };

    const valid = await kernel.dispatchTask({
      requestId: 'eff-valid', provider: 'zcode', prompt: 'p1', workspaceMode: 'inplace', effort: 'xhigh',
    }, caller);
    assert.equal(valid.effort, 'xhigh');
    await waitSucceeded(valid.taskId);

    const invalid = await kernel.dispatchTask({
      requestId: 'eff-invalid', provider: 'zcode', prompt: 'p2', workspaceMode: 'inplace', effort: 'ultra',
    }, caller);
    // Not in the model's tier table: falls back to the engine default (null).
    assert.equal(invalid.effort, null);
    await waitSucceeded(invalid.taskId);

    const sentinel = await kernel.dispatchTask({
      requestId: 'eff-default', provider: 'zcode', prompt: 'p3', workspaceMode: 'inplace', effort: 'default',
    }, caller);
    assert.equal(sentinel.effort, null);
    await waitSucceeded(sentinel.taskId);

    // No tier table for the model (codex maps to an empty record): passes through unchanged.
    const passthrough = await kernel.dispatchTask({
      requestId: 'eff-passthrough', provider: 'codex', prompt: 'p4', workspaceMode: 'inplace', effort: 'whatever',
    }, caller);
    assert.equal(passthrough.effort, 'whatever');
    await waitSucceeded(passthrough.taskId);

    // Continue with an explicit effort normalizes; omitted keeps the stored value.
    const reworked = await kernel.continueTask({
      taskId: invalid.taskId, requestId: 'eff-cont-valid', prompt: 'rework', effort: 'high',
    }, caller);
    assert.equal(reworked.task.effort, 'high');
    await waitSucceeded(invalid.taskId);

    await kernel.continueTask({
      taskId: invalid.taskId, requestId: 'eff-cont-invalid', prompt: 'rework again', effort: 'mega',
    }, caller);
    const after = kernel.getTask({ taskId: invalid.taskId }, caller);
    assert.equal(after.effort, null);
    await waitSucceeded(invalid.taskId);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('task_ack consumes only handled runs, including unsealed batch members', async () => {
  const env = setupTestEnv();
  try {
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId);
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-cb', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-cb', coordinatorPermissionMode: 'bypassPermissions', projectPath: env.repoDir, depth: 0,
    };
    const dispatch = async (requestId: string, batchId?: string, notifyMode?: 'each' | 'batch') => {
      const task = await kernel.dispatchTask({
        requestId, provider: 'codex', prompt: 'test', workspaceMode: 'inplace', batchId, notifyMode,
      }, caller);
      await waitUntil(() => Boolean(executionsDb.getTaskById(task.taskId)?.ended_at));
      assert.equal(kernel.getTask({ taskId: task.taskId }, caller).state, 'succeeded', executionsDb.getTaskById(task.taskId)?.error ?? '');
      return { taskId: task.taskId, runId: task.currentRunId! };
    };
    const early = await dispatch('early', 'early-group');
    kernel.acknowledgeResults([early], caller);
    kernel.sealBatch('early-group', caller);
    assert.equal(executionsDb.getBatchById('early-group')?.callback_emitted, 1);
    const first = await dispatch('first');
    const second = await dispatch('second');
    const pending = () => executionsDb.listCallbacks({ coordinatorSessionId: 'coord-cb', status: 'pending' });
    assert.throws(() => kernel.acknowledgeResults([first], { ...caller, principalKey: 'session:other' }), { code: 'TASK_NOT_FOUND' });
    assert.throws(() => kernel.acknowledgeResults([first, { ...second, runId: first.runId }], caller), { code: 'RUN_NOT_FOUND' });
    assert.equal(pending().length, 2);
    kernel.acknowledgeResults([first, second, first], caller);
    assert.equal(pending().length, 0);
    const { run } = await kernel.continueTask({ taskId: first.taskId, requestId: 'retry', prompt: 'more' }, caller);
    await waitUntil(() => pending().length === 1);
    kernel.acknowledgeResults([first], caller);
    assert.equal(pending()[0].run_id, run.runId);
    const mixed = await dispatch('mixed', 'mixed-group', 'each');
    kernel.sealBatch('mixed-group', caller);
    assert.equal(pending().filter(row => row.batch_id === 'mixed-group').length, 2);
    assert.equal(kernel.acknowledgeResults([mixed], caller).results[0].changed, true);
    assert.equal(pending().filter(row => row.batch_id === 'mixed-group').length, 0);
    assert.equal(kernel.acknowledgeResults([mixed], caller).results[0].changed, false);
    const a = await dispatch('a', 'group');
    const b = await dispatch('b', 'group');
    kernel.acknowledgeResults([a], caller);
    kernel.sealBatch('group', caller);
    const batch = pending().find(row => row.batch_id === 'group')!;
    assert.deepEqual(JSON.parse(batch.payload_json).tasks.map((t: { runId: string }) => t.runId), [b.runId]);
    kernel.acknowledgeResults([b], caller);
    assert.equal(executionsDb.getCallbackById(batch.callback_id)?.status, 'acknowledged');
    const sent: string[] = [];
    const dispatcher = createExecutionCallbackDispatcher({
      debounceMs: 0, isCoordinatorBusy: () => false, isCoordinatorArchivedOrMissing: () => false,
      getCoordinatorUserId: () => env.userId,
      deliverMessage: async ({ content }) => {
        sent.push(content);
        kernel.acknowledgeResults([{ taskId: first.taskId, runId: run.runId }], caller);
        return { started: true, error: null };
      },
    });
    assert.equal(await dispatcher.drainOnce(), 1);
    assert.equal(sent[0].includes(run.runId), true);
    assert.equal(sent[0].includes(first.runId), false);
    assert.equal(executionsDb.listCallbacks({ status: 'delivered', coordinatorSessionId: 'coord-cb' }).length, 1);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('JSONL execution journal preserves exact UTF-8 event bytes and truncation', async () => {
  const env = setupTestEnv();
  try {
    const events = [
      { kind: 'permission_request', requestId: 'fixture' },
      { kind: 'permission_resolved', requestId: 'fixture' },
      { kind: 'stream_delta', role: 'assistant', content: '测试🙂\n' },
      { kind: 'stream_delta', role: 'assistant', content: '' },
      { kind: 'stream_delta', role: 'assistant', content: '' },
      { kind: 'stream_delta', role: 'assistant', content: '雨🙂'.repeat(10000) },
      { kind: 'complete', exitCode: 0 },
    ];
    const overhead = Buffer.byteLength(JSON.stringify(events[3]));
    events[3].content = 'a'.repeat(64000 - overhead);
    events[4].content = 'a'.repeat(64001 - overhead);
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input, onEvent) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        for (const event of events) onEvent(event);
        return { done: Promise.resolve({ success: true, stopped: true }), cancel: async () => true };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'exact-jsonl', provider: 'zcode', prompt: 'fixture', workspaceMode: 'inplace',
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'succeeded');
    const view = kernel.getTask({ taskId: task.taskId, includeEvents: true }, caller);
    // The 64,000-byte event stays intact. Both larger events use a UTF-16 preview.
    const expected = [
      ...events.slice(0, 4),
      { kind: 'stream_delta', truncated: true, preview: JSON.stringify(events[4]).slice(0, 8000) },
      { kind: 'stream_delta', truncated: true, preview: JSON.stringify(events[5]).slice(0, 8000) },
      events[6],
    ].map(event => JSON.stringify(event)).join('\n') + '\n';
    assert.equal(readFileSync(path.join(env.execDir, view.currentRunId!, 'events.jsonl'), 'utf8'), expected);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('inactivity timeout renews on worker events and does not cancel active runs', async () => {
  const env = setupTestEnv();
  try {
    let cancelCalls = 0;
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input, onEvent) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        let resolveDone!: (value: KernelLaunchResult) => void;
        const done = new Promise<KernelLaunchResult>((resolve) => {
          resolveDone = resolve;
        });
        let ticks = 0;
        const interval = setInterval(() => {
          ticks += 1;
          onEvent({ kind: 'stream_delta', role: 'assistant', content: `tick-${ticks} ` });
          if (ticks >= 6) {
            clearInterval(interval);
            resolveDone({ success: true, stopped: true });
          }
        }, 50);
        return {
          done,
          cancel: async () => {
            cancelCalls += 1;
            clearInterval(interval);
            resolveDone({ success: false, cancelled: true, stopped: true });
            return true;
          },
        };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'idle-timeout-renew',
      provider: 'zcode',
      prompt: 'keep working',
      workspaceMode: 'inplace',
      timeoutSec: 0.15,
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'succeeded', 4000);
    const view = kernel.getTask({ taskId: task.taskId }, caller);
    assert.equal(cancelCalls, 0);
    assert.equal(view.state, 'succeeded');
    assert.equal(view.error, null);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('inactivity timeout cancels silent worker and records timeout error', async () => {
  const env = setupTestEnv();
  try {
    let cancelCalls = 0;
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        let resolveDone!: (value: KernelLaunchResult) => void;
        const done = new Promise<KernelLaunchResult>((resolve) => {
          resolveDone = resolve;
        });
        return {
          done,
          cancel: async () => {
            cancelCalls += 1;
            resolveDone({ success: false, cancelled: true, stopped: true });
            return true;
          },
        };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'idle-timeout-silent',
      provider: 'zcode',
      prompt: 'hang forever',
      workspaceMode: 'inplace',
      timeoutSec: 0.12,
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'cancelled', 4000);
    const view = kernel.getTask({ taskId: task.taskId }, caller);
    assert.equal(cancelCalls, 1);
    assert.equal(view.state, 'cancelled');
    assert.equal(view.stopConfirmed, true);
    assert.match(view.error ?? '', /无活动.*已超时取消/);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('inactivity timeout pauses while waiting_approval and resumes after approval resolves', async () => {
  const env = setupTestEnv();
  try {
    let emitEvent!: (msg: unknown) => void;
    let cancelCalls = 0;
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input, onEvent) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        emitEvent = onEvent;
        let resolveDone!: (value: KernelLaunchResult) => void;
        const done = new Promise<KernelLaunchResult>((resolve) => {
          resolveDone = resolve;
        });
        return {
          done,
          cancel: async () => {
            cancelCalls += 1;
            resolveDone({ success: false, cancelled: true, stopped: true });
            return true;
          },
        };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'idle-timeout-approval-pause',
      provider: 'zcode',
      prompt: 'needs approval',
      workspaceMode: 'inplace',
      timeoutSec: 0.12,
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'running');
    emitEvent({ kind: 'permission_request', requestId: 'perm-1' });
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'waiting_approval');

    await new Promise((r) => setTimeout(r, 240));
    assert.equal(cancelCalls, 0);
    assert.equal(kernel.getTask({ taskId: task.taskId }, caller).state, 'waiting_approval');

    emitEvent({ kind: 'permission_resolved', requestId: 'perm-1' });
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'cancelled', 4000);
    const view = kernel.getTask({ taskId: task.taskId }, caller);
    assert.equal(cancelCalls, 1);
    assert.match(view.error ?? '', /无活动.*已超时取消/);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('inactivity timeout preserves timeout reason when stop is unconfirmed and ignores trailing events', async () => {
  const env = setupTestEnv();
  try {
    let cancelCalls = 0;
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input, onEvent) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        let resolveDone!: (value: KernelLaunchResult) => void;
        const done = new Promise<KernelLaunchResult>((resolve) => {
          resolveDone = resolve;
        });
        return {
          done,
          cancel: async () => {
            cancelCalls += 1;
            // Trailing events emitted while cancellation is pending must not re-arm the idle timer.
            onEvent({ kind: 'stream_end' });
            await new Promise((r) => setTimeout(r, 180));
            resolveDone({ success: false, cancelled: false, stopped: false, error: '执行未确认停止，已保留工作树' });
            return true;
          },
        };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'idle-timeout-unconfirmed',
      provider: 'zcode',
      prompt: 'unconfirmed stop',
      workspaceMode: 'inplace',
      timeoutSec: 0.08,
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'interrupted', 4000);
    const view = kernel.getTask({ taskId: task.taskId }, caller);
    assert.equal(cancelCalls, 1);
    assert.equal(view.stopConfirmed, false);
    assert.match(view.error ?? '', /无活动.*超时取消但未确认停止.*执行未确认停止，已保留工作树/);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('inactivity timeout re-arms when engine rejects cancellation and retries on continued silence', async () => {
  const env = setupTestEnv();
  try {
    let cancelCalls = 0;
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        let resolveDone!: (value: KernelLaunchResult) => void;
        const done = new Promise<KernelLaunchResult>((resolve) => {
          resolveDone = resolve;
        });
        return {
          done,
          cancel: async () => {
            cancelCalls += 1;
            if (cancelCalls === 1) return false;
            resolveDone({ success: false, cancelled: true, stopped: true });
            return true;
          },
        };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'idle-timeout-reject-rearm',
      provider: 'zcode',
      prompt: 'reject first cancel',
      workspaceMode: 'inplace',
      timeoutSec: 0.08,
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'cancelled', 4000);
    const view = kernel.getTask({ taskId: task.taskId }, caller);
    assert.equal(cancelCalls, 2);
    assert.equal(view.state, 'cancelled');
    assert.match(view.error ?? '', /无活动.*已超时取消/);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('inactivity timeout ignores pure status and activity_state heartbeats', async () => {
  const env = setupTestEnv();
  try {
    let cancelCalls = 0;
    const { kernel } = createFakeKernel(env.execDir, env.repoDir, env.userId, {
      launchImpl: (input, onEvent) => {
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        let resolveDone!: (value: KernelLaunchResult) => void;
        const done = new Promise<KernelLaunchResult>((resolve) => {
          resolveDone = resolve;
        });
        const interval = setInterval(() => {
          onEvent({ kind: 'status', text: 'activity_state', activityState: { queued: false, reporting: false } });
          onEvent({ kind: 'activity_state', queued: false, reporting: false });
          onEvent({ kind: 'token_budget', used: 100 });
        }, 30);
        return {
          done,
          cancel: async () => {
            cancelCalls += 1;
            clearInterval(interval);
            resolveDone({ success: false, cancelled: true, stopped: true });
            return true;
          },
        };
      },
    });
    const caller: ExecutionCaller = {
      principalKey: 'session:coord-a', callerType: 'session', userId: env.userId,
      coordinatorSessionId: 'coord-a', coordinatorPermissionMode: 'bypassPermissions',
      projectPath: env.repoDir, depth: 0,
    };
    const task = await kernel.dispatchTask({
      requestId: 'idle-timeout-heartbeats-only',
      provider: 'zcode',
      prompt: 'heartbeat forever',
      workspaceMode: 'inplace',
      timeoutSec: 0.12,
    }, caller);
    await waitUntil(() => kernel.getTask({ taskId: task.taskId }, caller).state === 'cancelled', 4000);
    const view = kernel.getTask({ taskId: task.taskId }, caller);
    assert.equal(cancelCalls, 1);
    assert.equal(view.state, 'cancelled');
    assert.match(view.error ?? '', /无活动.*已超时取消/);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});
