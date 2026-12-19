import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, afterEach, test } from 'node:test';

import { initializeDatabase, closeConnection, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerModelsService, providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { LLMProvider, ProviderRuntimeWriter } from '@/shared/types.js';

import { buildExternalPrincipalKey } from '../execution-auth.service.js';
import { createExecutionModule } from '../execution.module.js';

const directory = mkdtempSync(join(tmpdir(), 'execution-module-'));
const previous = { ...process.env };
const testToken = 'module-test-token-at-least-32-characters';
process.env.DATABASE_PATH = join(directory, 'auth.db');
process.env.CLOUDCLI_EXECUTION_ROOTS = JSON.stringify([directory]);
process.env.CLOUDCLI_EXECUTION_TOKEN = testToken;
const providers: LLMProvider[] = ['claude', 'codex', 'cursor', 'opencode', 'zcode', 'antigravity'];
let serial = 0;

const caller = {
  principalKey: buildExternalPrincipalKey(testToken),
  callerType: 'external' as const,
  userId: null,
  allowedRoots: [directory],
};

before(async () => { await initializeDatabase(); userDb.createUser('execution-test', 'test-hash'); });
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

// Git summary collection may still be running when the provider finishes.
async function waitForSettlement(execution: ReturnType<typeof service>, runId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && execution.legacyGet({ runId }, caller).state === 'running') {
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
    const first = await execution.legacyStart(request(provider, `${provider}-first`), caller);
    await waitForSettlement(execution, first.runId);
    assert.equal(execution.legacyGet({ runId: first.runId }, caller).state, 'succeeded');
    const next = await execution.legacyContinue({ ...request(provider, `${provider}-next`), sessionId: first.sessionId }, caller);
    await waitForSettlement(execution, next.runId);
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(execution.legacyGet({ runId: next.runId }, caller).stopConfirmed, true);
  }
  assert.equal(seen.length, 12);
  assert.ok(seen.every((entry) => (entry as { skipPermissions: boolean }).skipPermissions === false));
});

test('runtime rejection after dispatch is not proof of stop', async () => {
  const execution = service(async () => { throw new Error('response lost after session/send'); });
  const run = await execution.legacyStart(request('zcode', 'response-lost'), caller);
  const gatewayRun = chatRunRegistry.getRun(run.sessionId)!;
  await waitForSettlement(execution, run.runId);
  const state = execution.legacyGet({ runId: run.runId }, caller);
  assert.equal(state.stopConfirmed, false);
  assert.equal(state.state, 'interrupted');
  assert.match(state.error!, /response lost/);
  // The rejection froze the task; an explicit cancel with the runtime idle
  // recovers the record instead of leaving a permanent brick.
  const recovered = await execution.legacyCancel({ requestId: 'response-lost' }, caller);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.stopConfirmed, true);
  assert.equal(chatRunRegistry.isProcessing(run.sessionId), false);
  assert.equal(gatewayRun.endReason, 'dispatch_failed');
  assert.ok(gatewayRun.events.some((event) => event.kind === 'error'));
});

test('background work keeps both the execution and chat admission busy after turn complete', async () => {
  let background = true;
  const execution = service(async (_provider, _prompt, _options, writer) => {
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { hasBackgroundWork: () => background });
  const run = await execution.legacyStart(request('zcode', 'background'), caller);
  await tick();
  assert.equal(execution.legacyGet({ runId: run.runId }, caller).stopConfirmed, false);
  assert.equal(chatRunRegistry.isProcessing(run.sessionId), true);
  background = false;
  await waitForSettlement(execution, run.runId);
  assert.equal(execution.legacyGet({ runId: run.runId }, caller).stopConfirmed, true);
  assert.equal(chatRunRegistry.isProcessing(run.sessionId), false);
});

test('continuation refuses a replacement native identity and preserves the original mapping', async () => {
  let replacement = false;
  let stops = 0;
  const execution = service(async (_provider, _prompt, options, writer) => {
    writer.setSessionId?.(replacement ? 'different-native' : `native-${String(options.sessionId)}`);
    writer.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { abort: async () => { stops++; return true; } });
  const first = await execution.legacyStart(request('zcode', 'identity-first'), caller);
  await waitForSettlement(execution, first.runId);
  const original = sessionsDb.getSessionById(first.sessionId)?.provider_session_id;
  replacement = true;
  const next = await execution.legacyContinue({ ...request('zcode', 'identity-next'), sessionId: first.sessionId }, caller);
  await waitForSettlement(execution, next.runId);
  assert.equal(execution.legacyGet({ runId: next.runId }, caller).state, 'failed');
  assert.equal(sessionsDb.getSessionById(first.sessionId)?.provider_session_id, original);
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
  const started = await execution.legacyStart(request('zcode', 'ui-abort'), caller);
  const run = chatRunRegistry.getRun(started.sessionId)!;
  chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true, reason: 'client_abort' });
  writer.send({ kind: 'complete', exitCode: 0 });
  settle();
  await waitForSettlement(execution, started.runId);
  const result = execution.legacyGet({ runId: started.runId }, caller);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.stopConfirmed, true);
});

test('legacy get retains a complete JSON response while task summaries stay bounded', async () => {
  const response = JSON.stringify({ patch: 'a'.repeat(20_000) });
  const execution = service(async (_provider, _prompt, _options, output) => {
    output.send({ kind: 'text', role: 'assistant', content: response });
    output.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });
  const run = await execution.legacyStart(request('codex', 'long-result'), caller);
  await waitForSettlement(execution, run.runId);
  const result = execution.legacyGet({ runId: run.runId }, caller);
  assert.equal(result.response.length, response.length);
  assert.equal(result.response, response);
  assert.equal(execution.getTask({ runId: run.runId }, caller).runs[0].responsePreview.length, 8192);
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
    const run = await execution.legacyStart(request('claude', 'cancel-' + accepted), caller);
    await execution.legacyCancel({ runId: run.runId }, caller);
    finish();
    await waitForSettlement(execution, run.runId);
    const result = execution.legacyGet({ runId: run.runId }, caller);
    assert.equal(result.state, accepted ? 'cancelled' : 'succeeded');
    assert.equal(result.stopConfirmed, true);
    assert.equal(chatRunRegistry.isProcessing(run.sessionId), false);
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
  const run = await execution.legacyStart(request('zcode', 'confirmed-cancel-residue'), caller);
  await execution.legacyCancel({ runId: run.runId }, caller);
  await waitForSettlement(execution, run.runId);
  const result = execution.legacyGet({ runId: run.runId }, caller);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.stopConfirmed, true);
});

test('an unconfirmed interrupted task recovers when a later cancel finds the runtime idle', async () => {
  const execution = service(async () => new Promise<never>(() => {}), { abort: async () => true });
  const run = await execution.legacyStart(request('claude', 'interrupted-recovery'), caller);
  await execution.legacyCancel({ runId: run.runId }, caller);
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && execution.legacyGet({ runId: run.runId }, caller).state !== 'interrupted') await tick();
  const task = execution.getTask({ runId: run.runId }, caller);
  assert.equal(execution.legacyGet({ runId: run.runId }, caller).stopConfirmed, false);

  const recovered = await execution.cancelTask({ taskId: task.taskId, reason: 'probe-recovery' }, caller);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.stopConfirmed, true);
});

test('task_cancel reaches the active manual correction only', async () => {
  const execution = service(async (_provider, _prompt, options, output) => {
    output.setSessionId?.('native-' + String(options.sessionId));
    output.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  });
  const run = await execution.legacyStart(request('claude', 'manual-stop'), caller);
  await waitForSettlement(execution, run.runId);
  let cancels = 0;
  const lease = await execution.beforeInteractiveSend(run.sessionId, 'correct', async () => { cancels++; return true; });
  assert.ok(lease);
  await execution.cancelTask({ runId: lease.runId }, caller);
  assert.equal(cancels, 1);
  await lease.settle({ stopped: true, success: false, aborted: true });
  assert.equal(execution.legacyGet({ runId: lease.runId }, caller).state, 'cancelled');
  await execution.cancelTask({ runId: lease.runId }, caller);
  assert.equal(cancels, 1);
});

test('unconfirmed cancellation frees the slot without allowing a continuation', async () => {
  const execution = service(async () => new Promise<never>(() => {}), { abort: async () => true });
  const run = await execution.legacyStart(request('claude', 'never-settles'), caller);
  await execution.legacyCancel({ runId: run.runId }, caller);
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline && (await execution.getCapabilities('claude'))[0].active) await tick();
  assert.equal((await execution.getCapabilities('claude'))[0].active, 0);
  const result = execution.legacyGet({ runId: run.runId }, caller);
  assert.equal(result.state, 'interrupted');
  assert.equal(result.stopConfirmed, false);
  assert.equal(chatRunRegistry.isProcessing(run.sessionId), false);
});

test('a rejected stop keeps the slot until the real engine result arrives', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const execution = service(async (_provider, _prompt, _options, output) => {
    await pending;
    output.send({ kind: 'complete', exitCode: 0 });
    return { success: true };
  }, { abort: async () => false });
  const run = await execution.legacyStart(request('zcode', 'late-completion'), caller);
  await execution.legacyCancel({ runId: run.runId }, caller);
  await new Promise((resolve) => setTimeout(resolve, 5400));
  const processing = chatRunRegistry.isProcessing(run.sessionId);
  finish();
  await waitForSettlement(execution, run.runId);
  assert.equal(processing, true);
  assert.equal(execution.legacyGet({ runId: run.runId }, caller).state, 'succeeded');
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
  const run = await execution.legacyStart(request('zcode', 'concurrent-cancel'), caller);
  // The second cancel is refused while the first is still in flight; that
  // refusal must not clear the armed deadline of the first one.
  await Promise.all([
    execution.cancelTask({ runId: run.runId }, caller),
    execution.cancelTask({ runId: run.runId }, caller),
  ]);
  const deadline = Date.now() + 9000;
  let state = 'running';
  while (Date.now() < deadline) {
    state = execution.legacyGet({ runId: run.runId }, caller).state;
    if (state !== 'running' && state !== 'queued') break;
    await tick();
  }
  finish();
  assert.equal(state, 'interrupted');
  assert.equal(execution.legacyGet({ runId: run.runId }, caller).stopConfirmed, false);
  assert.equal((await execution.getCapabilities('zcode'))[0].active, 0);
});
