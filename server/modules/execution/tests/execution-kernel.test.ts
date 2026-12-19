import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
import { createExecutionKernel, type ExecutionCaller, type KernelLaunchResult } from '@/modules/execution/execution-kernel.service.js';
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
  const kernel = createExecutionKernel({
    directory: execDir,
    externalRoots: [repoDir],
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

test('setup waits for owner approval, preserves argv and does not expose the static credential', async () => {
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
    const pending = () => kernel.listTasks({}, caller).tasks[0].approval;
    await waitUntil(() => Boolean(pending()));
    const id = pending()!.id;
    assert.throws(() => kernel.decideApproval(task.taskId, id, true, { ...caller, userId: env.userId + 1 }));
    assert.equal(existsSync(path.join(kernel.listTasks({}, caller).tasks[0].cwd, 'result')), false);
    kernel.decideApproval(task.taskId, id, true, caller);
    assert.throws(() => kernel.decideApproval(task.taskId, id, true, caller));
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
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});
