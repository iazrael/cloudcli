import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, afterEach, test } from 'node:test';

import { initializeDatabase, closeConnection, executionsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerModelsService, providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { ACTIVE_LLM_PROVIDERS } from '@/shared/index.js';
import type { LLMProvider, ProviderRuntimeWriter } from '@/shared/types.js';

import { buildExternalPrincipalKey } from '../execution-auth.service.js';
import { createExecutionModule } from '../execution.module.js';
import { updateExecutionSettings } from '../execution-settings.service.js';

const directory = mkdtempSync(join(tmpdir(), 'execution-module-'));
const previous = { ...process.env };
const testToken = 'module-test-token-at-least-32-characters';
process.env.DATABASE_PATH = join(directory, 'auth.db');
writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
process.env.CLOUDCLI_EXECUTION_ROOTS = JSON.stringify([directory]);
process.env.CLOUDCLI_EXECUTION_TOKEN = testToken;
const providers = ACTIVE_LLM_PROVIDERS;
let serial = 0;

const caller = {
  principalKey: buildExternalPrincipalKey(testToken),
  callerType: 'external' as const,
  userId: null,
  allowedRoots: [directory],
};

before(async () => { await initializeDatabase(); updateExecutionSettings({ enabled: true }); userDb.createUser('execution-test', 'test-hash'); });
afterEach(() => chatRunRegistry.clearAll());
after(() => { closeConnection(); process.env = previous; rmSync(directory, { recursive: true, force: true }); });

function service(run: typeof providerRuntimeService.run, overrides: Partial<typeof providerRuntimeService> = {}) {
  return createExecutionModule({
    directory: join(directory, `records-${serial++}`),
    externalToken: testToken,
    externalRoots: [directory],
    runtime: {
      ...providerRuntimeService,
      listExecutionProviders: async () => providers.map((provider) => ({
        provider,
        maxConcurrency: null,
        installed: true,
        supportsTaskExecution: true,
        supportsCoordinator: true,
      })),
      run,
      hasSessionWork: () => false,
      hasBackgroundWork: () => false,
      abort: async () => false,
      ...overrides,
    },
    models: {
      ...providerModelsService,
      getProviderModels: async () => ({ DEFAULT: 'test-model', OPTIONS: [{ value: 'test-model', label: 'Test' }] }),
    },
  }).service();
}

const request = (provider: LLMProvider, id: string) => ({
  requestId: id,
  provider,
  model: 'test-model',
  cwd: directory,
  prompt: 'test',
  permissionMode: 'default' as const,
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 260));

async function waitForLaunch(execution: ReturnType<typeof service>, taskId: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && execution.getTask({ taskId }, caller).state === 'queued') {
    await new Promise(resolve => setImmediate(resolve));
  }
}

// Git summary collection may still be running when the provider finishes.
async function waitForSettlement(execution: ReturnType<typeof service>, runId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && ['queued', 'preparing', 'running'].includes(execution.getTask({ runId }, caller).state)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('every registered provider shares dispatch, model, permission and original-session continuation', async () => {
  const seen: unknown[] = [];
  const execution = service(async (provider, _prompt, options, writer) => {
    seen.push({ provider, permissionMode: options.permissionMode, skipPermissions: options.skipPermissions });
    writer.setSessionId?.(`native-${String(options.sessionId)}`);
    writer.send({ kind: 'stream_delta', role: 'assistant', content: 'done' });
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });
  for (const provider of providers) {
    const first = await execution.dispatchTask(request(provider, `${provider}-first`), caller);
    await waitForLaunch(execution, first.taskId);
    await waitForSettlement(execution, first.currentRunId!);
    assert.equal(execution.getTask({ runId: first.currentRunId! }, caller).state, 'succeeded');
    const next = await execution.continueTask({ ...request(provider, `${provider}-next`), taskId: first.taskId }, caller);
    await waitForSettlement(execution, next.run.runId);
    assert.equal(next.task.workerSessionId, first.workerSessionId!);
    assert.equal(execution.getTask({ runId: next.run.runId }, caller).stopConfirmed, true);
  }
  assert.equal(seen.length, 2 * providers.length);
  assert.ok(seen.every((entry) => (entry as { skipPermissions: boolean }).skipPermissions === false));
});

test('dispatching a retired provider fails before creating a worker or running a CLI', async () => {
  const execution = service(async () => { assert.fail('must not launch any engine'); });
  await assert.rejects(execution.dispatchTask(request('cursor', 'retired'), caller), { code: 'PROVIDER_RETIRED' });
});

test('continuing a persisted Cursor task leaves its ownership and attempts untouched', async () => {
  let launches = 0;
  const execution = service(async (_provider, _prompt, _options, writer) => {
    launches++;
    writer.setSessionId?.('native-worker');
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });
  const task = await execution.dispatchTask(request('codex', 'legacy-task'), caller);
  await waitForSettlement(execution, task.currentRunId!);
  // This synthetic terminal task represents an existing pre-upgrade row.
  executionsDb.updateTask(task.taskId, { provider: 'cursor' });
  const before = executionsDb.getTaskById(task.taskId);
  const attempts = executionsDb.listRunsByTaskId(task.taskId);
  await assert.rejects(execution.continueTask({
    taskId: task.taskId, requestId: 'continue-legacy', prompt: 'run',
  }, caller), { code: 'PROVIDER_RETIRED' });
  assert.equal(launches, 1);
  assert.deepEqual(executionsDb.getTaskById(task.taskId), before);
  assert.deepEqual(executionsDb.listRunsByTaskId(task.taskId), attempts);
});

test('restart parks retired work and receipts, without blocking an active engine on the same coordinator', async () => {
  const launches: string[] = [];
  const execution = service(async (provider, _prompt, options, writer) => {
    launches.push(provider);
    writer.setSessionId?.(`native-${options.sessionId}`);
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });
  const simulateOldTask = async (id: string, provider: LLMProvider, state: 'queued' | 'running') => {
    const task = await execution.dispatchTask(request('codex', id), caller);
    await waitForSettlement(execution, task.currentRunId!);
    executionsDb.updateTask(task.taskId, { provider, state });
    executionsDb.updateRun(task.currentRunId!, { state });
    return task.taskId;
  };
  const retired = [
    await simulateOldTask('archived-queued', 'cursor', 'queued'),
    await simulateOldTask('archived-running', 'cursor', 'running'),
  ];
  const active = await simulateOldTask('still-active', 'codex', 'queued');
  const snapshot = () => retired.map(id => [executionsDb.getTaskById(id), executionsDb.listRunsByTaskId(id)]);
  const coordinator = 'archive-mixed-coordinator';
  sessionsDb.createAppSession(coordinator, 'codex', directory, 'Mixed receipts');
  const oldCoordinator = 'retired-coordinator-with-active-worker';
  sessionsDb.createAppSession(oldCoordinator, 'cursor', directory, 'Read only');
  for (const [id, task, owner, state] of [
    ['old-ready', retired[0], coordinator, 'pending'],
    ['old-claimed', retired[1], coordinator, 'claimed'],
    ['old-owner', active, oldCoordinator, 'sending'],
    ['active-ready', active, coordinator, 'pending'],
  ] as const) {
    executionsDb.insertCallback({
      callback_id: id, task_id: task, run_id: null, batch_id: null,
      coordinator_session_id: owner, payload_json: '{}', status: state, attempts: 0,
      lease_owner: null, lease_expires_at_ms: 1, coalesced_into_id: null, host_run_id: null, last_error: null,
    });
  }
  for (const [batchId, rows] of [['only-retired-batch', [retired[0]]], ['mixed-retired-batch', [retired[1], active]]] as const) {
    executionsDb.ensureBatch({ batchId, coordinatorSessionId: coordinator, principalKey: caller.principalKey, sealed: true });
    executionsDb.markBatchCallbackEmitted(batchId);
    for (const id of rows) executionsDb.updateTask(id, { batch_id: batchId, coordinator_session_id: coordinator });
  }
  const aggregate = (taskId: string, provider: string) => ({ taskId, provider, runId: executionsDb.getTaskById(taskId)?.current_run_id });
  const aggregateRows = [
    ['old-batch-pending', 'only-retired-batch', 'pending', [aggregate(retired[0], 'cursor')]],
    ['old-batch-claimed', 'mixed-retired-batch', 'claimed', [aggregate(retired[1], 'cursor'), aggregate(active, 'codex')]],
    ['old-batch-sending', 'mixed-retired-batch', 'sending', [aggregate(retired[1], 'cursor'), aggregate(active, 'codex')]],
    ['old-batch-mixed-pending', 'mixed-retired-batch', 'pending', [aggregate(retired[1], 'cursor'), aggregate(active, 'codex')]],
    ['old-batch-missing-provider', 'mixed-retired-batch', 'pending', [{ taskId: retired[1] }]],
    ['old-batch-no-items', 'only-retired-batch', 'pending', []],
    ['active-batch-only', 'mixed-retired-batch', 'pending', [aggregate(active, 'codex')]],
  ] as const;
  for (const [callbackId, batchId, status, tasks] of aggregateRows) executionsDb.insertCallback({
      callback_id: callbackId, task_id: null, run_id: null, batch_id: batchId,
      coordinator_session_id: coordinator, payload_json: JSON.stringify({ type: 'batch_completed', tasks }),
      status, attempts: 0, lease_owner: null, lease_expires_at_ms: 1, coalesced_into_id: null, host_run_id: null, last_error: null,
  });
  const before = snapshot();
  const snapshotCallbacks = () => ['old-ready', 'old-claimed', 'old-owner', ...aggregateRows.filter(row =>
    row[0].startsWith('old-')).map(row => row[0])].map(id => executionsDb.getCallbackById(id));
  const oldCallbacks = snapshotCallbacks();
  executionsDb.recoverAfterRestart(() => { throw new Error('unexpected restart notification'); });
  assert.deepEqual(snapshot(), before);
  assert.equal(executionsDb.getTaskById(active)?.state, 'cancelled');
  assert.deepEqual(executionsDb.listPendingCallbacksReady(Date.now(), '9999').filter(row =>
    [coordinator, oldCoordinator].includes(row.coordinator_session_id)).map(row => row.callback_id).sort(), ['active-batch-only', 'active-ready']);
  assert.deepEqual(executionsDb.claimPendingCallbacksForCoordinator(coordinator, 'dispatcher', Date.now() + 1000)
    .map(row => row.callback_id).sort(), ['active-batch-only', 'active-ready']);
  // Normal reads/acknowledgment of live results must never trim an older mixed aggregate.
  const activeTask = executionsDb.getTaskById(active)!;
  executionsDb.acknowledgeResult(activeTask, activeTask.current_run_id!);
  assert.deepEqual(snapshotCallbacks(), oldCallbacks);
  const capacity = await execution.getCapabilities();
  assert.equal(capacity.globalActive, 0);
  assert.equal(capacity.globalQueued, 0);
  const next = await execution.dispatchTask(request('codex', 'after-legacy-restart'), caller);
  await waitForSettlement(execution, next.currentRunId!);
  assert.equal(execution.getTask({ taskId: next.taskId }, caller).state, 'succeeded');
  assert.deepEqual(launches, ['codex', 'codex', 'codex', 'codex']);
});

test('runtime rejection after dispatch is not proof of stop', async () => {
  const execution = service(async () => { throw new Error('response lost after session/send'); });
  const run = await execution.dispatchTask(request('zcode', 'response-lost'), caller);
  await waitForLaunch(execution, run.taskId);
  const gatewayRun = chatRunRegistry.getRun(run.workerSessionId!)!;
  await waitForSettlement(execution, run.currentRunId!);
  const state = execution.getTask({ runId: run.currentRunId! }, caller);
  assert.equal(state.stopConfirmed, false);
  assert.equal(state.state, 'interrupted');
  assert.match(state.error!, /response lost/);
  // The rejection froze the task; an explicit cancel with the runtime idle
  // recovers the record instead of leaving a permanent brick.
  const recovered = await execution.cancelTask({ requestId: 'response-lost' }, caller);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.stopConfirmed, true);
  assert.equal(chatRunRegistry.isProcessing(run.workerSessionId!), false);
  assert.equal(gatewayRun.endReason, 'dispatch_failed');
  assert.ok(gatewayRun.events.some((event) => event.kind === 'error'));
});

test('background work keeps both the execution and chat admission busy after turn complete', async () => {
  let background = true;
  const execution = service(async (_provider, _prompt, _options, writer) => {
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { hasBackgroundWork: () => background });
  const run = await execution.dispatchTask(request('zcode', 'background'), caller);
  await waitForLaunch(execution, run.taskId);
  await tick();
  assert.equal(execution.getTask({ runId: run.currentRunId! }, caller).stopConfirmed, false);
  assert.equal(chatRunRegistry.isProcessing(run.workerSessionId!), true);
  background = false;
  await waitForSettlement(execution, run.currentRunId!);
  assert.equal(execution.getTask({ runId: run.currentRunId! }, caller).stopConfirmed, true);
  assert.equal(chatRunRegistry.isProcessing(run.workerSessionId!), false);
});

test('continuation refuses a replacement native identity and preserves the original mapping', async () => {
  let replacement = false;
  let stops = 0;
  const execution = service(async (_provider, _prompt, options, writer) => {
    writer.setSessionId?.(replacement ? 'different-native' : `native-${String(options.sessionId)}`);
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { abort: async () => { stops++; return true; } });
  const first = await execution.dispatchTask(request('zcode', 'identity-first'), caller);
  await waitForLaunch(execution, first.taskId);
  await waitForSettlement(execution, first.currentRunId!);
  const original = sessionsDb.getSessionById(first.workerSessionId!)?.provider_session_id;
  replacement = true;
  const next = await execution.continueTask({ ...request('zcode', 'identity-next'), taskId: first.taskId }, caller);
  await waitForSettlement(execution, next.run.runId);
  assert.equal(execution.getTask({ runId: next.run.runId }, caller).state, 'failed');
  assert.equal(sessionsDb.getSessionById(first.workerSessionId!)?.provider_session_id, original);
  assert.equal(stops, 1);
});

test('a chat UI abort remains a cancellation in the execution record', async () => {
  let writer!: ProviderRuntimeWriter;
  let settle!: () => void;
  const execution = service(async (_provider, _prompt, _options, output) => {
    writer = output;
    await new Promise<void>((resolve) => { settle = resolve; });
    return { success: false };
  });
  const started = await execution.dispatchTask(request('zcode', 'ui-abort'), caller);
  await waitForLaunch(execution, started.taskId);
  const run = chatRunRegistry.getRun(started.workerSessionId!)!;
  chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true, reason: 'client_abort' });
  writer.send({ kind: 'complete', exitCode: 0 });
  settle();
  await waitForSettlement(execution, started.currentRunId!);
  const result = execution.getTask({ runId: started.currentRunId! }, caller);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.stopConfirmed, true);
});

test('external response preview keeps the final 8192 characters', async () => {
  const response = JSON.stringify({ patch: 'a'.repeat(20_000) });
  const execution = service(async (_provider, _prompt, _options, output) => {
    output.send({ kind: 'text', role: 'assistant', content: response });
    output.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });
  const run = await execution.dispatchTask(request('codex', 'long-result'), caller);
  await waitForLaunch(execution, run.taskId);
  await waitForSettlement(execution, run.currentRunId!);
  const result = execution.getTask({ runId: run.currentRunId! }, caller);
  assert.equal(result.runs[0].responsePreview, response.slice(-8192));
  assert.equal(execution.getTask({ runId: run.currentRunId! }, caller).runs[0].responsePreview.length, 8192);
});

for (const accepted of [true, false]) {
  test('cancel with accepted=' + accepted + ' settles from engine evidence', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const execution = service(async (_provider, _prompt, _options, output) => {
      await pending;
      if (!accepted) output.send({ kind: 'complete', exitCode: 0 });
      return { success: !accepted };
    }, { abort: async () => accepted });
    const run = await execution.dispatchTask(request('claude', 'cancel-' + accepted), caller);
    await waitForLaunch(execution, run.taskId);
    await execution.cancelTask({ runId: run.currentRunId! }, caller);
    finish();
    await waitForSettlement(execution, run.currentRunId!);
    const result = execution.getTask({ runId: run.currentRunId! }, caller);
    assert.equal(result.state, accepted ? 'cancelled' : 'succeeded');
    assert.equal(result.stopConfirmed, true);
    assert.equal(chatRunRegistry.isProcessing(run.workerSessionId!), false);
  });
}

test('an engine-confirmed cancel settles as cancelled even while session work lingers', async () => {
  // The engine ack'd the stop and sent its aborted terminal frame, but its
  // own leftover (a command it backgrounded mid-turn) never drains. Settling
  // that as unconfirmed would brick the task: an interrupted task accepts no
  // continue, cleanup, or cancel.
  const execution = service(async (_provider, _prompt, _options, output) => {
    output.send({ kind: 'complete', exitCode: 0, aborted: true });
    return { success: false };
  }, {
    abort: async () => true,
    hasSessionWork: () => true,
    hasBackgroundWork: () => true,
  });
  const run = await execution.dispatchTask(request('zcode', 'confirmed-cancel-residue'), caller);
  await waitForLaunch(execution, run.taskId);
  await execution.cancelTask({ runId: run.currentRunId! }, caller);
  await waitForSettlement(execution, run.currentRunId!);
  const result = execution.getTask({ runId: run.currentRunId! }, caller);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.stopConfirmed, true);
});

test('an unconfirmed interrupted task recovers when a later cancel finds the runtime idle', async () => {
  const execution = service(async () => new Promise<never>(() => {}), { abort: async () => true });
  const run = await execution.dispatchTask(request('claude', 'interrupted-recovery'), caller);
  await waitForLaunch(execution, run.taskId);
  await execution.cancelTask({ runId: run.currentRunId! }, caller);
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && execution.getTask({ runId: run.currentRunId! }, caller).state !== 'interrupted') await tick();
  const task = execution.getTask({ runId: run.currentRunId! }, caller);
  assert.equal(execution.getTask({ runId: run.currentRunId! }, caller).stopConfirmed, false);

  const recovered = await execution.cancelTask({ taskId: task.taskId, reason: 'probe-recovery' }, caller);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.stopConfirmed, true);
});

test('task_cancel reaches the active manual correction only', async () => {
  let background = false;
  const execution = service(async (_provider, _prompt, options, output) => {
    output.setSessionId?.('native-' + String(options.sessionId));
    output.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { hasBackgroundWork: () => background });
  const run = await execution.dispatchTask(request('claude', 'manual-stop'), caller);
  await waitForLaunch(execution, run.taskId);
  await waitForSettlement(execution, run.currentRunId!);
  background = true;
  await assert.rejects(execution.beforeInteractiveSend(run.workerSessionId!, 'blocked'), {
    code: 'TASK_ACTIVE_WORK', statusCode: 409,
  });
  background = false;
  let cancels = 0;
  const lease = await execution.beforeInteractiveSend(run.workerSessionId!, 'correct', async () => { cancels++; return true; });
  assert.ok(lease);
  await execution.cancelTask({ runId: lease.runId }, caller);
  assert.equal(cancels, 1);
  await lease.settle({ stopped: true, success: false, aborted: true });
  assert.equal(execution.getTask({ runId: lease.runId }, caller).state, 'cancelled');
  await execution.cancelTask({ runId: lease.runId }, caller);
  assert.equal(cancels, 1);
});

test('unconfirmed cancellation frees the slot without allowing a continuation', async () => {
  const execution = service(async () => new Promise<never>(() => {}), { abort: async () => true });
  const run = await execution.dispatchTask(request('claude', 'never-settles'), caller);
  await waitForLaunch(execution, run.taskId);
  await execution.cancelTask({ runId: run.currentRunId! }, caller);
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && (await execution.getCapabilities('claude')).providers[0].active) await tick();
  assert.equal((await execution.getCapabilities('claude')).providers[0].active, 0);
  const result = execution.getTask({ runId: run.currentRunId! }, caller);
  assert.equal(result.state, 'interrupted');
  assert.equal(result.stopConfirmed, false);
  assert.equal(chatRunRegistry.isProcessing(run.workerSessionId!), false);
});

test('a rejected stop keeps the slot until the real engine result arrives', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const execution = service(async (_provider, _prompt, _options, output) => {
    await pending;
    output.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { abort: async () => false });
  const run = await execution.dispatchTask(request('zcode', 'late-completion'), caller);
  await waitForLaunch(execution, run.taskId);
  await execution.cancelTask({ runId: run.currentRunId! }, caller);
  await new Promise((resolve) => setTimeout(resolve, 5400));
  const processing = chatRunRegistry.isProcessing(run.workerSessionId!);
  finish();
  await waitForSettlement(execution, run.currentRunId!);
  assert.equal(processing, true);
  assert.equal(execution.getTask({ runId: run.currentRunId! }, caller).state, 'succeeded');
});

test('concurrent cancels keep the stop deadline armed while an abort is in flight', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  let abortCalls = 0;
  const execution = service(async () => {
    // The engine accepts the stop but hangs mid-wind-down: neither terminal
    // frame nor error ever arrives, so only the stop deadline can end the run.
    await pending;
    return { success: true };
  }, {
    abort: async () => {
      abortCalls += 1;
      if (abortCalls === 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return true;
      }
      return false;
    },
  });
  const run = await execution.dispatchTask(request('zcode', 'concurrent-cancel'), caller);
  await waitForLaunch(execution, run.taskId);
  // The second cancel is refused while the first is still in flight; that
  // refusal must not clear the armed deadline of the first one.
  await Promise.all([
    execution.cancelTask({ runId: run.currentRunId! }, caller),
    execution.cancelTask({ runId: run.currentRunId! }, caller),
  ]);
  const deadline = Date.now() + 9000;
  let state = 'running';
  while (Date.now() < deadline) {
    state = execution.getTask({ runId: run.currentRunId! }, caller).state;
    if (state !== 'running' && state !== 'queued') break;
    await tick();
  }
  finish();
  assert.equal(state, 'interrupted');
  assert.equal(execution.getTask({ runId: run.currentRunId! }, caller).stopConfirmed, false);
  assert.equal((await execution.getCapabilities('zcode')).providers[0].active, 0);
});

test('dispatch and continue broadcast the user prompt and activity_state before engine output', async () => {
  let seqId = 0;
  const execution = service(async (provider, _prompt, options, writer) => {
    const nativeId = `native-${String(options.sessionId)}`;
    writer.setSessionId?.(nativeId);
    writer.send({
      id: `stream-${++seqId}`,
      kind: 'stream_delta',
      content: 'working',
      provider,
      sessionId: nativeId,
      timestamp: new Date().toISOString(),
    });
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });

  const first = await execution.dispatchTask({ ...request('antigravity', 'live-prompt-first'), prompt: 'initial task' }, caller);
  await waitForLaunch(execution, first.taskId);
  const firstGatewayRun = chatRunRegistry.getRun(first.workerSessionId!)!;
  await waitForSettlement(execution, first.currentRunId!);

  const firstPromptIdx = firstGatewayRun.events.findIndex(
    (event) => event.kind === 'text' && event.role === 'user' && event.content === 'initial task',
  );
  const firstStatusIdx = firstGatewayRun.events.findIndex(
    (event) => event.kind === 'status' && event.text === 'activity_state',
  );
  const firstOutputIdx = firstGatewayRun.events.findIndex((event) => event.kind === 'stream_delta');
  assert.equal(firstPromptIdx, 0);
  assert.equal(firstStatusIdx, 1);
  assert.equal(firstOutputIdx, 2);
  assert.equal(firstGatewayRun.baseRowId, null);
  assert.equal(firstGatewayRun.events[firstPromptIdx].id, `local_exec_${firstGatewayRun.runId}`);
  assert.deepEqual(firstGatewayRun.events[firstStatusIdx].activityState, { queued: false, reporting: false });
  const firstLastSeq = firstGatewayRun.events.at(-1)?.seq ?? 0;

  // Simulate an open Worker chat tab watching the session before task_continue starts.
  const received: Array<Record<string, unknown>> = [];
  const watcher = {
    readyState: 1,
    send(payload: string) {
      received.push(JSON.parse(payload) as Record<string, unknown>);
    },
  };
  chatRunRegistry.attachConnection(first.workerSessionId!, watcher, { includeRun: false });

  const next = await execution.continueTask(
    { ...request('antigravity', 'live-prompt-continue'), taskId: first.taskId, prompt: 'rework instructions' },
    caller,
  );
  await waitForLaunch(execution, first.taskId);
  const nextGatewayRun = chatRunRegistry.getRun(first.workerSessionId!)!;
  await waitForSettlement(execution, next.run.runId);
  assert.equal(nextGatewayRun.baseRowId, undefined);

  assert.equal(received.length, 4);
  assert.equal(received[0].kind, 'text');
  assert.equal(received[0].role, 'user');
  assert.equal(received[0].id, `local_exec_${nextGatewayRun.runId}`);
  assert.equal(received[0].content, 'rework instructions');
  assert.equal(received[0].sessionId, first.workerSessionId);
  assert.equal(received[1].kind, 'status');
  assert.equal(received[1].id, `vol_exec_status_${nextGatewayRun.runId}`);
  assert.equal(received[1].text, 'activity_state');
  assert.deepEqual(received[1].activityState, { queued: false, reporting: false });
  assert.equal(received[2].kind, 'stream_delta');
  assert.equal(received[3].kind, 'complete');
  const seqs = received.map((frame) => frame.seq as number);
  assert.ok(seqs.every((seq, idx) => idx === 0 || seq === seqs[idx - 1] + 1));
  assert.ok(seqs[0] > firstLastSeq);
});

test('dispatch with a whitespace-only prompt skips the live user bubble while keeping activity_state', async () => {
  const execution = service(async (_provider, _prompt, options, writer) => {
    writer.setSessionId?.(`native-${String(options.sessionId)}`);
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });

  const started = await execution.dispatchTask({ ...request('antigravity', 'live-prompt-blank'), prompt: '   ' }, caller);
  await waitForLaunch(execution, started.taskId);
  const gatewayRun = chatRunRegistry.getRun(started.workerSessionId!)!;
  await waitForSettlement(execution, started.currentRunId!);

  assert.equal(gatewayRun.events.some((event) => event.kind === 'text' && event.role === 'user'), false);
  assert.equal(gatewayRun.events[0]?.kind, 'status');
  assert.equal(gatewayRun.events[0]?.text, 'activity_state');
});
