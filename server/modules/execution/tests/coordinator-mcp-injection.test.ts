import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { issueCoordinatorToken, resolveMcpCaller, revokeCoordinatorToken } from '@/modules/execution/execution-auth.service.js';
import { createExecutionCallbackDispatcher } from '@/modules/execution/execution-callback-dispatcher.service.js';
import { createExecutionKernel } from '@/modules/execution/execution-kernel.service.js';
import { updateExecutionSettings } from '@/modules/execution/execution-settings.service.js';
import {
  resolveCoordinatorMcp,
  setCoordinatorMcpResolver,
} from '@/modules/providers/index.js';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coord-e2e-repo-'));
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  writeFileSync(path.join(dir, 'README.md'), 'root\n', 'utf8');
  git(['add', 'README.md'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

test('stage 3 e2e: coordinator dispatches ZCode + Codex batch, receives coalesced non-preemptive callback, merges, and leaks zero tokens', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coord-e2e-'));
  const repoDir = createTempRepo();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  initializeDatabase();

  try {
    const user = userDb.createUser('coord-tester', 'hash');
    const userId = Number(user.id);
    projectsDb.createProjectPath(repoDir, 'E2E Repo');
    updateExecutionSettings({
      enabled: true,
      allowWorktreePostCreate: false,
    });

    const coordId = 'coord-e2e-session';
    sessionsDb.createAppSession(coordId, 'zcode', repoDir, 'Coordinator');
    sessionsDb.setSessionPermissionMode(coordId, 'bypassPermissions');

    setCoordinatorMcpResolver(({ sessionId, projectPath }) => {
      if (!sessionId || !projectPath) return null;
      if (executionsDb.getTaskByWorkerSessionId(sessionId)) return null;
      const issued = issueCoordinatorToken({ userId, coordinatorSessionId: sessionId, projectPath, depth: 0 });
      return issued ? { name: 'cloudcli-execution', url: 'http://127.0.0.1:3021/mcp/execution', bearerToken: issued.token, generation: issued.generation } : null;
    });

    const injected = resolveCoordinatorMcp({ sessionId: coordId, userId, projectPath: repoDir });
    assert.ok(injected);
    const caller = resolveMcpCaller({
      authorizationHeader: `Bearer ${injected.bearerToken}`,
      externalToken: undefined,
      externalRoots: [],
      defaultUserId: () => userId,
    });
    assert.ok(caller);

    const execDir = path.join(root, 'executions');
    const kernel = createExecutionKernel({
      directory: execDir,
      externalRoots: [repoDir],
      defaultUserId: () => userId,
      capabilities: async () => [
        { provider: 'zcode', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['glm-test'], defaultModel: 'glm-test' },
        { provider: 'codex', installed: true, supportsTaskExecution: true, supportsCoordinator: true, models: ['gpt-test'], defaultModel: 'gpt-test' },
      ],
      createWorkerSession: (input) => {
        const id = `w-${input.provider}-${Math.random().toString(36).slice(2, 7)}`;
        sessionsDb.createAppSession(id, input.provider, input.projectPath, input.prompt.slice(0, 20), input.worktree);
        return id;
      },
      getSession: (sessionId) => sessionsDb.getSessionById(sessionId),
      isSessionBusy: () => false,
      launchRun: (input, onEvent) => {
        const fileName = `${input.provider}.txt`;
        writeFileSync(path.join(input.cwd, fileName), `output from ${input.provider}\n`, 'utf8');
        git(['add', fileName], input.cwd);
        git(['commit', '-m', `feat: ${input.provider}`], input.cwd);
        sessionsDb.assignProviderSessionId(input.workerSessionId, `native-${input.workerSessionId}`);
        onEvent({ kind: 'stream_delta', role: 'assistant', content: `${input.provider} finished` });
        onEvent({ kind: 'complete', exitCode: 0 });
        return { done: Promise.resolve({ success: true, stopped: true }), cancel: async () => true };
      },
    });
    kernel.initialize();

    const batch = await kernel.dispatchBatch({
      batchId: 'e2e-batch-1',
      tasks: [
        { requestId: 'z-1', provider: 'zcode', prompt: 'write zcode file', workspaceMode: 'worktree', skipWorktreeInit: true },
        { requestId: 'c-1', provider: 'codex', prompt: 'write codex file', workspaceMode: 'worktree', skipWorktreeInit: true },
      ],
    }, caller);
    assert.equal(batch.sealed, true);
    assert.equal(batch.tasks.length, 2);

    // Wait for both workers to finish.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const states = batch.tasks.map((t) => kernel.getTask({ taskId: t.taskId, includeEvents: false }, caller).state);
      if (states.every((s) => s === 'succeeded')) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    // Worker sessions must NEVER receive coordinator MCP injection (no recursion).
    for (const task of batch.tasks) {
      const view = kernel.getTask({ taskId: task.taskId, includeEvents: true }, caller);
      assert.equal(view.state, 'succeeded');
      assert.equal(resolveCoordinatorMcp({ sessionId: view.workerSessionId, userId, projectPath: repoDir }), null);
      assert.equal(JSON.stringify(view).includes(injected.bearerToken), false);
      const eventsPath = path.join(execDir, view.currentRunId!, 'events.jsonl');
      assert.equal(readFileSync(eventsPath, 'utf8').includes(injected.bearerToken), false);
    }

    // Non-preemptive dispatcher delivers ONE coalesced batch callback when coordinator is idle.
    const deliveredMessages: string[] = [];
    let coordBusy = true;
    const dispatcher = createExecutionCallbackDispatcher({
      isCoordinatorBusy: () => coordBusy,
      isCoordinatorArchivedOrMissing: () => false,
      getCoordinatorUserId: () => userId,
      deliverMessage: async (msg) => {
        deliveredMessages.push(msg.content);
        return { started: true, error: null };
      },
      debounceMs: 0,
    });
    assert.equal(await dispatcher.drainOnce(), 0, 'must not preempt busy coordinator');
    coordBusy = false;
    assert.equal(await dispatcher.drainOnce(), 1);
    assert.equal(deliveredMessages.length, 1);
    assert.ok(deliveredMessages[0].includes('batch_completed'));
    assert.equal(deliveredMessages[0].includes(injected.bearerToken), false);

    // Controlled merges land both worker commits on main.
    for (const task of batch.tasks) {
      const merged = await kernel.mergeTask({ taskId: task.taskId, removeAfterMerge: true, deleteBranch: true }, caller);
      assert.equal(merged.outcome, 'merged');
    }
    assert.ok(existsSync(path.join(repoDir, 'zcode.txt')));
    assert.ok(existsSync(path.join(repoDir, 'codex.txt')));
  } finally {
    setCoordinatorMcpResolver(null);
    revokeCoordinatorToken('coord-e2e-session');
    closeConnection();
    delete process.env.DATABASE_PATH;
    rmSync(root, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
