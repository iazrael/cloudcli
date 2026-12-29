import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  executionsDb,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { createExecutionKernel } from '@/modules/execution/execution-kernel.service.js';
import { updateExecutionSettings } from '@/modules/execution/execution-settings.service.js';
import type { ExecutionCaller } from '@/shared/types.js';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function setupTestEnv() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'exec-record-test-'));
  const dbPath = path.join(root, 'auth.db');
  const execDir = path.join(root, 'executions');
  const repoDir = mkdtempSync(path.join(os.tmpdir(), 'exec-record-repo-'));
  git(['init', '-b', 'main'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test User'], repoDir);
  writeFileSync(path.join(repoDir, 'README.md'), 'root\n', 'utf8');
  git(['add', 'README.md'], repoDir);
  git(['commit', '-m', 'init'], repoDir);
  process.env.DATABASE_PATH = dbPath;
  writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  initializeDatabase();
  const user = userDb.createUser('record-tester', 'hashed-password');
  projectsDb.createProjectPath(repoDir, 'Record Repo');
  updateExecutionSettings({ enabled: true, allowWorktreePostCreate: true });
  sessionsDb.createAppSession('coord-record', 'zcode', repoDir, 'Coordinator');
  sessionsDb.setSessionPermissionMode('coord-record', 'bypassPermissions');
  return { root, execDir, repoDir, userId: Number(user.id) };
}

function teardownTestEnv(root: string, repoDir: string) {
  closeConnection();
  delete process.env.DATABASE_PATH;
  rmSync(root, { recursive: true, force: true });
  rmSync(repoDir, { recursive: true, force: true });
}

function createKernel(execDir: string, repoDir: string, userId: number) {
  const kernel = createExecutionKernel({
    directory: execDir,
    externalRoots: [repoDir],
    defaultUserId: () => userId,
    capabilities: async () => [
      { provider: 'zcode', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['glm-test'], defaultModel: 'glm-test' },
    ],
    createWorkerSession: (input) => {
      const id = `ws-${Math.random().toString(36).slice(2, 10)}`;
      sessionsDb.createAppSession(id, input.provider, input.projectPath, input.prompt.slice(0, 20), input.worktree);
      return id;
    },
    getSession: (sessionId) => sessionsDb.getSessionById(sessionId),
    isSessionBusy: () => false,
    launchRun: (input, onEvent) => {
      sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
      onEvent({ kind: 'stream_delta', role: 'assistant', content: `done:${input.prompt}` });
      onEvent({ kind: 'complete', exitCode: 0 });
      return { done: Promise.resolve({ success: true, stopped: true }), cancel: async () => true };
    },
  });
  kernel.initialize();
  return kernel;
}

/** Dispatches one worktree task through the UI principal and waits for its success. */
async function dispatchSucceededTask(
  kernel: ReturnType<typeof createKernel>,
  ui: ExecutionCaller,
  repoDir: string,
  requestId: string,
): Promise<string> {
  await kernel.dispatchTask({
    requestId,
    provider: 'zcode',
    prompt: `record ${requestId}`,
    projectPath: repoDir,
    workspaceMode: 'worktree',
    skipWorktreeInit: true,
  }, ui);
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const row = executionsDb.getTaskByPrincipalRequest(ui.principalKey, requestId);
    if (row?.state === 'succeeded') return row.task_id;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('task did not reach succeeded in time');
}

test('record cleanup removes only disposable tasks and refuses live worktrees, unconfirmed stops, active callbacks, and foreign principals', async () => {
  const env = setupTestEnv();
  const ui: ExecutionCaller = { callerType: 'ui', principalKey: `ui:${env.userId}`, userId: env.userId };
  try {
    const kernel = createKernel(env.execDir, env.repoDir, env.userId);

    // Two succeeded tasks: one keeps its worktree record live, one gets it cleaned.
    const keepId = await dispatchSucceededTask(kernel, ui, env.repoDir, 'rec-keep');
    const goneId = await dispatchSucceededTask(kernel, ui, env.repoDir, 'rec-gone');

    const keepRow = executionsDb.getTaskById(keepId)!;
    const goneRow = executionsDb.getTaskById(goneId)!;
    assert.equal(keepRow.stop_confirmed, 1, 'succeeded tasks must be stop-confirmed');

    // Simulate the post-cleanup state for `gone`, and give both a real run dir with an events file.
    for (const row of [keepRow, goneRow]) {
      const runDir = path.join(env.execDir, row.current_run_id!);
      writeFileSync(path.join(runDir, 'events.jsonl'), '{}\n', 'utf8');
    }
    executionsDb.updateTask(goneId, { worktree_cleaned_at: new Date().toISOString() });

    // Live worktree: refuse.
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: keepId }, ui),
      (error: { code?: string }) => error.code === 'TASK_RECORD_NOT_DISPOSABLE',
    );

    // Unconfirmed stop: refuse.
    executionsDb.updateTask(goneId, { stop_confirmed: 0 });
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: goneId }, ui),
      (error: { code?: string }) => error.code === 'TASK_RECORD_NOT_DISPOSABLE',
    );
    executionsDb.updateTask(goneId, { stop_confirmed: 1 });

    // Active callback: refuse; a settled callback must not block.
    executionsDb.insertCallback({
      callback_id: 'cb-active', task_id: goneId, run_id: null, batch_id: null,
      coordinator_session_id: 'coord-record', payload_json: '{}', status: 'pending',
      attempts: 0, lease_owner: null, lease_expires_at_ms: null, coalesced_into_id: null,
      host_run_id: null, last_error: null,
    });
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: goneId }, ui),
      (error: { code?: string }) => error.code === 'TASK_CALLBACK_ACTIVE',
    );
    executionsDb.updateCallbackStatus(['cb-active'], 'delivered');

    // Foreign UI principal: forbidden, not revealed.
    const stranger: ExecutionCaller = { callerType: 'ui', principalKey: 'ui:999', userId: 999 };
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: goneId }, stranger),
      (error: { code?: string }) => error.code === 'TASK_FORBIDDEN',
    );

    // Eligible record: rows, callbacks, and the run directory all disappear.
    const goneRunDir = path.join(env.execDir, executionsDb.getTaskById(goneId)!.current_run_id!);
    const removed = await kernel.deleteTaskRecord({ taskId: goneId }, ui);
    assert.equal(removed.removed, true);
    assert.equal(executionsDb.getTaskById(goneId), null);
    assert.equal(existsSync(goneRunDir), false);
    assert.ok(executionsDb.getTaskById(keepId), 'ineligible record must survive');

    // Path escape hatches: a run row whose events_path resolves outside the
    // kernel directory, or at the directory root itself, refuses the delete
    // and keeps the record (fail-closed).
    for (const [label, eventsPath] of [
      ['outside', path.join(os.tmpdir(), 'exec-record-escape.jsonl')],
      ['root', path.join(env.execDir, 'events.jsonl')],
    ] as const) {
      const escapeId = `esc-${label}`;
      executionsDb.createTaskWithRun({
        task: {
          task_id: escapeId, principal_key: ui.principalKey, request_id: `req-${escapeId}`,
          request_fingerprint: escapeId, user_id: env.userId, caller_type: 'ui',
          coordinator_session_id: 'coord-record', parent_task_id: null, batch_id: null, depth: 0,
          project_path: env.repoDir, workspace_mode: 'worktree', cwd: env.repoDir,
          worktree_path: null, worktree_branch: null, base_branch: null, base_commit_sha: null,
          worktree_created: 0, worktree_cleaned_at: null,
          provider: 'zcode', model: 'glm-test', effort: null, permission_mode: 'default',
          worker_session_id: null, notify_mode: 'none', timeout_sec: 1800,
          state: 'succeeded', stop_confirmed: 1, current_run_id: `run-${escapeId}`,
          last_head_commit_sha: null, summary_json: null, error: null,
          started_at: new Date().toISOString(), ended_at: new Date().toISOString(),
        },
        run: {
          run_id: `run-${escapeId}`, task_id: escapeId, principal_key: ui.principalKey,
          request_id: `req-${escapeId}`, request_fingerprint: escapeId, trigger: 'dispatch',
          attempt_no: 1, prompt: 'escape probe', state: 'succeeded', stop_confirmed: 1,
          response_preview: '', events_path: eventsPath, error: null,
          started_at: new Date().toISOString(), ended_at: new Date().toISOString(),
        },
      });
      await assert.rejects(
        async () => kernel.deleteTaskRecord({ taskId: escapeId }, ui),
        (error: { code?: string }) => error.code === 'EXECUTION_PATH_FORBIDDEN',
      );
      assert.ok(executionsDb.getTaskById(escapeId), `${label} escape must keep the record`);
    }

    // A worktree that was never created (queued then cancelled) is disposable.
    const queuedId = 'queued-cancelled';
    executionsDb.createTaskWithRun({
      task: {
        task_id: queuedId, principal_key: ui.principalKey, request_id: 'req-queued',
        request_fingerprint: 'req-queued', user_id: env.userId, caller_type: 'ui',
        coordinator_session_id: 'coord-record', parent_task_id: null, batch_id: null, depth: 0,
        project_path: env.repoDir, workspace_mode: 'worktree', cwd: env.repoDir,
        worktree_path: null, worktree_branch: null, base_branch: null, base_commit_sha: null,
        worktree_created: 0, worktree_cleaned_at: null,
        provider: 'zcode', model: 'glm-test', effort: null, permission_mode: 'default',
        worker_session_id: null, notify_mode: 'none', timeout_sec: 1800,
        state: 'cancelled', stop_confirmed: 1, current_run_id: 'run-queued',
        last_head_commit_sha: null, summary_json: null, error: null,
        started_at: null, ended_at: new Date().toISOString(),
      },
      run: {
        run_id: 'run-queued', task_id: queuedId, principal_key: ui.principalKey,
        request_id: 'req-queued', request_fingerprint: 'req-queued', trigger: 'dispatch',
        attempt_no: 1, prompt: 'queued probe', state: 'cancelled', stop_confirmed: 1,
        response_preview: '', events_path: path.join(env.execDir, 'run-queued', 'events.jsonl'), error: null,
        started_at: new Date().toISOString(), ended_at: new Date().toISOString(),
      },
    });
    assert.equal((await kernel.deleteTaskRecord({ taskId: queuedId }, ui)).removed, true);

    // An in-place task without any worktree is disposable; strangers still get 403.
    executionsDb.updateTask(keepId, { workspace_mode: 'inplace', worktree_path: null });
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: keepId }, stranger),
      (error: { code?: string }) => error.code === 'TASK_FORBIDDEN',
    );
    assert.equal((await kernel.deleteTaskRecord({ taskId: keepId }, ui)).removed, true);

    // A needs_review callback blocks exactly like a pending one.
    const reviewId = await dispatchSucceededTask(kernel, ui, env.repoDir, 'rec-review');
    executionsDb.updateTask(reviewId, { worktree_cleaned_at: new Date().toISOString() });
    executionsDb.insertCallback({
      callback_id: 'cb-review', task_id: reviewId, run_id: null, batch_id: null,
      coordinator_session_id: 'coord-record', payload_json: '{}', status: 'needs_review',
      attempts: 0, lease_owner: null, lease_expires_at_ms: null, coalesced_into_id: null,
      host_run_id: null, last_error: null,
    });
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: reviewId }, ui),
      (error: { code?: string }) => error.code === 'TASK_CALLBACK_ACTIVE',
    );

    // A stranger's bulk sweep removes nothing of the owner's tasks.
    const beforeBulk = kernel.listTasks({}, ui).tasks.length;
    assert.equal((await kernel.deleteTerminalTaskRecords(stranger)).removed, 0);
    assert.equal(kernel.listTasks({}, ui).tasks.length, beforeBulk);

    // A fresh eligible task, then the bulk sweep removes exactly it and keeps the ineligible one.
    const extraId = await dispatchSucceededTask(kernel, ui, env.repoDir, 'rec-extra');
    const extraRunDir = path.join(env.execDir, executionsDb.getTaskById(extraId)!.current_run_id!);
    writeFileSync(path.join(extraRunDir, 'events.jsonl'), '{}\n', 'utf8');
    executionsDb.updateTask(extraId, { worktree_cleaned_at: new Date().toISOString() });
    const bulk = await kernel.deleteTerminalTaskRecords(ui);
    // The two escape tasks fail their directory removal and are skipped (counted),
    // so only the freshly cleaned extra task is removed here.
    assert.equal(bulk.removed, 1);
    assert.equal(bulk.failed, 2);
    assert.equal(executionsDb.getTaskById(extraId), null);
    assert.equal(existsSync(extraRunDir), false);
    // The needs_review task and both escape tasks survive the sweep.
    assert.equal(kernel.listTasks({}, ui).tasks.length, 3);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});

test('a worktree directory that vanished from disk no longer blocks record removal', async () => {
  const env = setupTestEnv();
  const ui: ExecutionCaller = { callerType: 'ui', principalKey: `ui:${env.userId}`, userId: env.userId };
  try {
    const kernel = createKernel(env.execDir, env.repoDir, env.userId);
    const staleId = await dispatchSucceededTask(kernel, ui, env.repoDir, 'rec-stale');
    const row = executionsDb.getTaskById(staleId)!;
    const worktreePath = row.worktree_path!;
    assert.ok(worktreePath, 'worktree task must record its path');
    assert.equal(existsSync(worktreePath), true);
    const runDir = path.join(env.execDir, row.current_run_id!);
    writeFileSync(path.join(runDir, 'events.jsonl'), '{}\n', 'utf8');

    // Still on disk: refused exactly as before.
    await assert.rejects(
      async () => kernel.deleteTaskRecord({ taskId: staleId }, ui),
      (error: { code?: string }) => error.code === 'TASK_RECORD_NOT_DISPOSABLE',
    );

    // Removed out of band (manual `git worktree remove`) without updating the
    // row: the gate re-checks the disk and lets the record go.
    rmSync(worktreePath, { recursive: true, force: true });
    assert.equal((await kernel.deleteTaskRecord({ taskId: staleId }, ui)).removed, true);
    assert.equal(executionsDb.getTaskById(staleId), null);

    // The bulk sweep reports gate-kept rows as `skipped` so the panel can
    // explain a zero-removal sweep.
    await dispatchSucceededTask(kernel, ui, env.repoDir, 'rec-blocked');
    const bulk = await kernel.deleteTerminalTaskRecords(ui);
    assert.equal(bulk.removed, 0);
    assert.equal(bulk.failed, 0);
    assert.equal(bulk.skipped, 1);
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});


test('retired task records and review callbacks are immutable, while active cleanup and review still work', async () => {
  const env = setupTestEnv();
  const ui: ExecutionCaller = { callerType: 'ui', principalKey: `ui:${env.userId}`, userId: env.userId };
  try {
    const kernel = createKernel(env.execDir, env.repoDir, env.userId);
    sessionsDb.createAppSession('retired-worker', 'cursor', env.repoDir, 'Archived worker');
    sessionsDb.createAppSession('retired-coord', 'cursor', env.repoDir, 'Archived coordinator');
    const makeTask = async (requestId: string) => {
      const id = await dispatchSucceededTask(kernel, ui, env.repoDir, requestId);
      executionsDb.updateTask(id, { coordinator_session_id: 'coord-record', worktree_cleaned_at: new Date().toISOString() });
      return id;
    };
    const retiredProvider = await makeTask('retired-provider');
    const retiredWorker = await makeTask('retired-bound-worker');
    const retiredCoordinator = await makeTask('retired-bound-coordinator');
    const active = await makeTask('active-review-and-cleanup');
    // Preserve the original row binding. A stale task label must not mask the actual Cursor owner.
    executionsDb.updateTask(retiredProvider, { provider: 'cursor' });
    executionsDb.updateTask(retiredWorker, { worker_session_id: 'retired-worker' });
    executionsDb.updateTask(retiredCoordinator, { coordinator_session_id: 'retired-coord' });
    for (const [id, owner] of [
      [retiredProvider, 'coord-record'], [retiredWorker, 'coord-record'], [retiredCoordinator, 'retired-coord'], [active, 'coord-record'],
    ]) {
      executionsDb.insertCallback({
        callback_id: id, task_id: id, run_id: null, batch_id: null,
        coordinator_session_id: owner, payload_json: '{}', status: 'needs_review',
        attempts: 2, lease_owner: null, lease_expires_at_ms: null, coalesced_into_id: null,
        host_run_id: null, last_error: 'historical delivery',
      });
    }
    const archivedIds = [retiredProvider, retiredWorker, retiredCoordinator];
    const snapshot = () => archivedIds.map(id => ({
      task: executionsDb.getTaskById(id),
      runs: executionsDb.listRunsByTaskId(id),
      callback: executionsDb.getCallbackById(id),
    }));
    const prior = snapshot();
    for (const id of archivedIds) {
      assert.throws(() => kernel.retryCallback(id, env.userId), { code: 'PROVIDER_RETIRED' });
      assert.throws(() => kernel.dismissCallback(id, env.userId), { code: 'PROVIDER_RETIRED' });
      assert.throws(() => kernel.retryCallback(id, env.userId + 1), { code: 'CALLBACK_NOT_FOUND' });
      assert.equal(executionsDb.updateCallbackStatus([id], 'pending', {}, 'needs_review'), 0);
      await assert.rejects(kernel.deleteTaskRecord({ taskId: id }, ui), { code: 'PROVIDER_RETIRED' });
      await assert.rejects(kernel.cleanupTask({ taskId: id, force: true, deleteBranch: true }, ui), { code: 'PROVIDER_RETIRED' });
      await assert.rejects(kernel.mergeTask({ taskId: id }, ui), { code: 'PROVIDER_RETIRED' });
      await assert.rejects(kernel.cancelTask({ taskId: id }, ui), { code: 'PROVIDER_RETIRED' });
      const task = executionsDb.getTaskById(id)!;
      await assert.rejects(kernel.cancelTask({ requestId: task.request_id }, ui), { code: 'PROVIDER_RETIRED' });
      assert.equal(executionsDb.hasCancellationTombstone(ui.principalKey, task.request_id), false);
      assert.throws(() => kernel.acknowledgeResults([{ taskId: id, runId: task.current_run_id! }], ui), { code: 'PROVIDER_RETIRED' });

    }
    assert.equal(kernel.retryCallback(active, env.userId)?.status, 'pending');
    assert.equal(executionsDb.updateCallbackStatus([active], 'needs_review'), 1);
    assert.equal(kernel.dismissCallback(active, env.userId)?.status, 'cancelled');
    const bulk = await kernel.deleteTerminalTaskRecords(ui);
    assert.deepEqual(bulk, { removed: 1, failed: 0, skipped: 3 });
    assert.equal(executionsDb.getTaskById(active), null);
    assert.deepEqual(snapshot(), prior);
    for (const row of prior) assert.ok(existsSync(path.join(env.execDir, row.task!.current_run_id!)));
  } finally {
    teardownTestEnv(env.root, env.repoDir);
  }
});
