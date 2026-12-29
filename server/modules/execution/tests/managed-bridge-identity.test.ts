import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { resolveMcpCaller } from '@/modules/execution/execution-auth.service.js';
import { createExecutionCallbackDispatcher } from '@/modules/execution/execution-callback-dispatcher.service.js';
import { createExecutionKernel } from '@/modules/execution/execution-kernel.service.js';
import { syncManagedMcpRegistration } from '@/modules/execution/execution-managed-mcp.service.js';
import { updateExecutionSettings } from '@/modules/execution/execution-settings.service.js';
import { providerMcpService } from '@/modules/providers/index.js';

// Stand-in for the appConfigDb-stored managed bridge token; resolveMcpCaller
// receives it as an input, so tests need no registration side effects.
const MANAGED_TOKEN = 'e2e'.repeat(32);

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

function bridgeCaller(input: { sessionHeader?: string; userId: number }) {
  return resolveMcpCaller({
    authorizationHeader: `Bearer ${MANAGED_TOKEN}`,
    externalToken: undefined,
    managedToken: MANAGED_TOKEN,
    sessionHeader: input.sessionHeader,
    externalRoots: [],
    defaultUserId: () => input.userId,
  });
}

test('managed bridge resolves a session caller with the same eligibility as the retired injection', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'exec-managed-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  initializeDatabase();

  try {
    const user = userDb.createUser('managed-tester', 'hash');
    const userId = Number(user.id);
    const repoDir = createTempRepo();
    projectsDb.createProjectPath(repoDir, 'Managed Repo');

    const coordId = 'coord-managed-session';
    sessionsDb.createAppSession(coordId, 'zcode', repoDir, 'Coordinator');
    sessionsDb.setSessionPermissionMode(coordId, 'bypassPermissions');

    // Orchestration off: even a valid token with a session header resolves to
    // nothing; without the header it still acts as an external orchestrator.
    updateExecutionSettings({ enabled: false });
    assert.equal(bridgeCaller({ sessionHeader: coordId, userId }), null);
    const externalWhileDisabled = bridgeCaller({ userId });
    assert.ok(externalWhileDisabled);
    assert.equal(externalWhileDisabled.callerType, 'external');

    updateExecutionSettings({ enabled: true });
    const caller = bridgeCaller({ sessionHeader: coordId, userId });
    assert.ok(caller);
    assert.equal(caller.callerType, 'session');
    assert.equal(caller.coordinatorSessionId, coordId);
    assert.equal(caller.coordinatorPermissionMode, 'bypassPermissions');
    assert.equal(caller.projectPath, repoDir);
    assert.equal(caller.depth, 0);

    // A session header alone never authenticates.
    assert.equal(resolveMcpCaller({
      authorizationHeader: `Bearer ${'x'.repeat(64)}`,
      externalToken: undefined,
      managedToken: MANAGED_TOKEN,
      sessionHeader: coordId,
      externalRoots: [],
      defaultUserId: () => userId,
    }), null);

    // A persisted retired session is historical, not an eligible coordinator.
    sessionsDb.createAppSession('legacy-cursor', 'cursor', repoDir, 'Legacy');
    assert.equal(bridgeCaller({ sessionHeader: 'legacy-cursor', userId }), null);
    // Archived or unknown sessions resolve to nothing.
    sessionsDb.archiveSessionsByIds([coordId]);
    assert.equal(bridgeCaller({ sessionHeader: coordId, userId }), null);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
    rmSync(root, { recursive: true, force: true });
  }
});

test('stage 3 e2e: coordinator dispatches ZCode + Codex batch over the managed bridge identity, receives a coalesced callback, merges, and leaks zero tokens', async () => {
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

    const caller = bridgeCaller({ sessionHeader: coordId, userId });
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

    // Worker sessions presenting themselves over the managed bridge must
    // resolve to nothing (no recursion), and no token may leak anywhere.
    for (const task of batch.tasks) {
      const view = kernel.getTask({ taskId: task.taskId, includeEvents: true }, caller);
      assert.equal(view.state, 'succeeded');
      assert.equal(bridgeCaller({ sessionHeader: view.workerSessionId ?? undefined, userId }), null);
      assert.equal(JSON.stringify(view).includes(MANAGED_TOKEN), false);
      const eventsPath = path.join(execDir, view.currentRunId!, 'events.jsonl');
      assert.equal(readFileSync(eventsPath, 'utf8').includes(MANAGED_TOKEN), false);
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
    assert.equal(deliveredMessages[0].includes(MANAGED_TOKEN), false);

    // Controlled merges land both worker commits on main.
    for (const task of batch.tasks) {
      const merged = await kernel.mergeTask({ taskId: task.taskId, removeAfterMerge: true, deleteBranch: true }, caller);
      assert.equal(merged.outcome, 'merged');
    }
    assert.ok(existsSync(path.join(repoDir, 'zcode.txt')));
    assert.ok(existsSync(path.join(repoDir, 'codex.txt')));
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
    rmSync(root, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('syncManagedMcpRegistration forwards CLOUDCLI_EXECUTION_SESSION via envVars for whitelist engines like Codex', async (context) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'exec-mcp-reg-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  initializeDatabase();

  try {
    updateExecutionSettings({ enabled: true });
    const captured: Array<{ name: string; envVars?: string[] }> = [];
    context.mock.method(providerMcpService, 'addMcpServerToAllProviders', async (input: { name: string; envVars?: string[] }) => {
      captured.push({ name: input.name, envVars: input.envVars });
      return [];
    });

    const result = await syncManagedMcpRegistration();
    assert.equal(result.registered, true);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].name, 'cloudcli-execution');
    assert.deepEqual(captured[0].envVars, ['CLOUDCLI_EXECUTION_SESSION']);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
    rmSync(root, { recursive: true, force: true });
  }
});
