/**
 * ZCode Run Lifecycle Unit Tests
 *
 * Drives the run state machine and the permission registry directly — no
 * engine process. Sequences here mirror the runtime's real flows: a run
 * completing or going silent, a watcher standing down after a newer run,
 * stacked permission re-announcements answered by one decision, and the
 * answered-decision cache keeping late re-announcements from resurrecting
 * cards.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { NormalizedMessage, ProviderRuntimeWriter } from '@/shared/types.js';

import { encryptZCodeCredentialValue } from '../list/zcode/zcode-credentials.js';
import { EngineSilenceTimeoutError, ZCodeRunLifecycle, resolveSilenceTimeoutMs } from '../list/zcode/zcode-run-lifecycle.js';
import type { ProtocolServerRequest } from '../list/zcode/zcode-codec.js';

const createWriter = (): { messages: NormalizedMessage[]; writer: ProviderRuntimeWriter } => {
  const messages: NormalizedMessage[] = [];
  const writer: ProviderRuntimeWriter = {
    userId: null,
    send: (data: unknown) => messages.push(data as NormalizedMessage),
    setSessionId: () => undefined,
  };
  return { messages, writer };
};

const permissionRequest = (id: number, params: Record<string, unknown>): ProtocolServerRequest => ({
  id,
  method: 'interaction/requestPermission',
  params: {
    requestId: 'perm_req_1',
    sessionId: 'sess_engine_1',
    toolCallId: 'call_1',
    toolName: 'Bash',
    input: { command: 'echo hi' },
    ...params,
  },
});

const userInputRequest = (id: number, params: Record<string, unknown>): ProtocolServerRequest => ({
  id,
  method: 'interaction/requestUserInput',
  params: {
    requestId: 'perm_req_1',
    sessionId: 'sess_engine_1',
    toolCallId: 'call_1',
    toolName: 'AskUserQuestion',
    prompt: 'Tool AskUserQuestion requires approval',
    input: {
      questions: [{
        question: 'Which scope?',
        header: 'Scope',
        multiSelect: false,
        options: [{ label: 'All 19', description: 'Fill every title' }],
      }],
    },
    ...params,
  },
});

test('a run settles completed and dispose clears both registries', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-1', sessionId: 'sess_engine_1', appSessionId: 'app-1', writer });

  assert.equal(lifecycle.handleOf('app-1'), handle);

  lifecycle.recordCompletion(handle, 42);
  assert.deepEqual(await lifecycle.waitForSettle(handle, 1000), { kind: 'completed' });
  assert.deepEqual(lifecycle.completionOf(handle), { failed: false, failedMessage: undefined, tokenUsage: 42 });

  lifecycle.dispose(handle);
  assert.equal(lifecycle.handleOf('app-1'), undefined);
  assert.equal(lifecycle.isActiveRun(handle), false);
});

test('a fully silent run settles as silent for watcher handoff', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-silent', sessionId: 'sess_engine_1', appSessionId: 'app-silent', writer });

  const settle = await lifecycle.waitForSettle(handle, 120);
  assert.equal(settle.kind, 'silent');
  assert.equal(settle.kind === 'silent' ? settle.timeoutMs : 0, 120);

  // The stall message is user-visible chat text; it must keep its shape.
  const error = new EngineSilenceTimeoutError(120);
  assert.match(error.message, /silent/);

  lifecycle.dispose(handle);
});

test('a newer run for the same abort key supersedes the old waiter and shields dispose', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const first = lifecycle.startRun({ abortKey: 'app-1', sessionId: 'sess_engine_1', appSessionId: 'app-1', writer });
  const second = lifecycle.startRun({ abortKey: 'app-1', sessionId: 'sess_engine_1', appSessionId: 'app-1', writer });

  assert.deepEqual(await lifecycle.waitForSettle(first, 5000), { kind: 'superseded' });

  // The stale watcher's dispose must not tear the new run's registrations out.
  lifecycle.dispose(first);
  assert.equal(lifecycle.handleOf('app-1'), second);
  assert.equal(lifecycle.isActiveRun(second), true);

  lifecycle.dispose(second);
  assert.equal(lifecycle.handleOf('app-1'), undefined);
});

test('a delivered abort settles the run as aborted', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-abort', sessionId: 'sess_engine_1', appSessionId: 'app-abort', writer });

  lifecycle.requestAbort(handle);
  assert.deepEqual(await lifecycle.waitForSettle(handle, 5000), { kind: 'aborted' });
  assert.equal(lifecycle.completionOf(handle).failed, false, 'an abort is not an engine failure');

  lifecycle.dispose(handle);
});

test('session-lost fails a waiting run but never overwrites a reached terminal state', () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();

  const lost = lifecycle.startRun({ abortKey: 'app-lost', sessionId: 'sess_engine_1', appSessionId: 'app-lost', writer });
  lifecycle.recordSessionLost(lost);
  assert.deepEqual(lifecycle.completionOf(lost), {
    failed: true,
    failedMessage: 'ZCode engine connection was lost',
    tokenUsage: undefined,
  });

  const completedFirst = lifecycle.startRun({ abortKey: 'app-done', sessionId: 'sess_engine_1', appSessionId: 'app-done', writer });
  lifecycle.recordCompletion(completedFirst, 7);
  lifecycle.recordSessionLost(completedFirst);
  assert.deepEqual(lifecycle.completionOf(completedFirst).failed, false);
  assert.equal(lifecycle.completionOf(completedFirst).tokenUsage, 7);
});

test('session-lost carries the engine stderr tail into the failure message', () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();

  const lost = lifecycle.startRun({ abortKey: 'app-lost-stderr', sessionId: 'sess_engine_1', appSessionId: 'app-lost-stderr', writer });
  lifecycle.recordSessionLost(lost, 'EADDRINUSE: port already in use');
  assert.deepEqual(lifecycle.completionOf(lost), {
    failed: true,
    failedMessage: 'ZCode engine connection was lost\nstderr:\nEADDRINUSE: port already in use',
    tokenUsage: undefined,
  });

  // No tail captured: the plain message stays.
  const silent = lifecycle.startRun({ abortKey: 'app-lost-plain', sessionId: 'sess_engine_1', appSessionId: 'app-lost-plain', writer });
  lifecycle.recordSessionLost(silent);
  assert.equal(lifecycle.completionOf(silent).failedMessage, 'ZCode engine connection was lost');
});

test('one decision satisfies every stacked permission announcement', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-perm', sessionId: 'sess_engine_1', appSessionId: 'app-perm', writer });

  const first = lifecycle.handleServerRequest(permissionRequest(1, {}));
  const second = lifecycle.handleServerRequest(permissionRequest(2, {}));

  assert.ok(messages.some((msg) => msg.kind === 'permission_request'), 'the first announcement must reach the chat stream');
  assert.equal(messages.filter((msg) => msg.kind === 'permission_request').length, 1, 're-announcements must not spawn a second card');

  const pending = lifecycle.listPendingPermissions('app-perm');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].sessionId, 'app-perm', 'the card must be found by app session id');
  assert.equal(lifecycle.listPendingPermissions('sess_engine_1').length, 1, 'the native session id must also resolve');

  lifecycle.resolvePermission('perm_req_1', { allow: true, message: 'ok' });

  assert.deepEqual(await first, { result: { decision: 'allow', reason: 'ok' } });
  assert.deepEqual(await second, { result: { decision: 'allow', reason: 'ok' } });
  assert.deepEqual(lifecycle.listPendingPermissions('app-perm'), []);
  assert.ok(
    messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_req_1'),
    'resolving must retract the card'
  );

  lifecycle.dispose(handle);
});

test('a delivered abort denies and retracts the session\'s pending permissions', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-abort-perm', sessionId: 'sess_engine_1', appSessionId: 'app-abort-perm', writer });

  const parked = lifecycle.handleServerRequest(permissionRequest(1, {}));
  assert.equal(lifecycle.listPendingPermissions('app-abort-perm').length, 1);

  lifecycle.requestAbort(handle);

  assert.deepEqual(await parked, { result: { decision: 'deny', reason: 'The run was stopped before a decision was made' } });
  assert.deepEqual(lifecycle.listPendingPermissions('app-abort-perm'), []);
  assert.deepEqual(lifecycle.listPendingPermissions('sess_engine_1'), []);
  assert.ok(
    messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_req_1'),
    'the abort must retract the card from connected clients'
  );

  lifecycle.dispose(handle);
});

test('a late re-announcement after the decision is served from the record; a reused id with new content is fresh', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-cache', sessionId: 'sess_engine_1', appSessionId: 'app-cache', writer });

  const first = lifecycle.handleServerRequest(permissionRequest(1, {}));
  lifecycle.resolvePermission('perm_req_1', { allow: true });
  await first;

  // Late re-announcement: same requestId, same toolCallId → answered directly.
  const lateAnswer = await lifecycle.handleServerRequest(permissionRequest(2, {}));
  assert.deepEqual(lateAnswer, { result: { decision: 'allow', reason: undefined } });
  assert.equal(messages.filter((msg) => msg.kind === 'permission_request').length, 1, 'no second card may appear');

  // Same requestId, different call content → a genuinely new request.
  const fresh = lifecycle.handleServerRequest(permissionRequest(3, { toolCallId: 'call_2' }));
  const pending = lifecycle.listPendingPermissions('app-cache');
  assert.equal(pending.length, 1, 'the reused-id request must surface as its own card');
  lifecycle.resolvePermission('perm_req_1', { allow: false, message: 'Denied by user' });
  assert.deepEqual(await fresh, { result: { decision: 'deny', reason: 'Denied by user' } });

  lifecycle.dispose(handle);
});

test('a permission for a session without a live run is denied outright', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const answer = await lifecycle.handleServerRequest(permissionRequest(1, { sessionId: 'sess_unknown' }));
  assert.deepEqual(answer, { result: { decision: 'deny', reason: 'No active chat stream for this session' } });
  assert.deepEqual(lifecycle.listPendingPermissions('sess_unknown'), []);
});

test('a pending card expires after its TTL and its parked engine request is denied', async () => {
  const lifecycle = new ZCodeRunLifecycle({ pendingTtlMs: 20 });
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-ttl', sessionId: 'sess_engine_1', appSessionId: 'app-ttl', writer });

  const parked = lifecycle.handleServerRequest(permissionRequest(1, {}));
  assert.equal(lifecycle.listPendingPermissions('app-ttl').length, 1);

  await new Promise((resolve) => setTimeout(resolve, 60));

  // The sweep runs inside listPendingPermissions, so read it first — reading
  // is what resolves the parked engine request below.
  assert.deepEqual(lifecycle.listPendingPermissions('app-ttl'), [], 'the expired card must be swept');
  // The parked engine request must not dangle forever: it resolves with an
  // explicit deny so the router can answer the engine.
  assert.deepEqual(await parked, { result: { decision: 'deny', reason: 'Permission request expired unanswered' } });

  // The expired entry must not haunt later announcements: a fresh request
  // under the same id is surfaced again, answerable on its own.
  const fresh = lifecycle.handleServerRequest(permissionRequest(2, {}));
  assert.equal(lifecycle.listPendingPermissions('app-ttl').length, 1);
  lifecycle.resolvePermission('perm_req_1', { allow: true });
  assert.deepEqual(await fresh, { result: { decision: 'allow', reason: undefined } });

  lifecycle.dispose(handle);
});

test('a re-announcement refreshes the pending card freshness instead of expiring it', async () => {
  const lifecycle = new ZCodeRunLifecycle({ pendingTtlMs: 60 });
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-refresh', sessionId: 'sess_engine_1', appSessionId: 'app-refresh', writer });

  lifecycle.handleServerRequest(permissionRequest(1, {}));
  // Wait out most of the TTL, then let the engine re-announce: the stamp must
  // restart so the card stays answerable past the original window.
  await new Promise((resolve) => setTimeout(resolve, 30));
  const restack = lifecycle.handleServerRequest(permissionRequest(2, {}));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(lifecycle.listPendingPermissions('app-refresh').length, 1, 'the refreshed card must still be pending');

  lifecycle.resolvePermission('perm_req_1', { allow: true });
  assert.deepEqual(await restack, { result: { decision: 'allow', reason: undefined } });

  lifecycle.dispose(handle);
});

test('an answered decision expires from the cache, so a later announcement surfaces a fresh card', async () => {
  const lifecycle = new ZCodeRunLifecycle({ answeredTtlMs: 20 });
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-answer-ttl', sessionId: 'sess_engine_1', appSessionId: 'app-answer-ttl', writer });

  const first = lifecycle.handleServerRequest(permissionRequest(1, {}));
  lifecycle.resolvePermission('perm_req_1', { allow: true });
  assert.deepEqual(await first, { result: { decision: 'allow', reason: undefined } });

  // Past the answered TTL the recorded decision must no longer answer
  // re-announcements: the engine asking again gets a fresh, answerable card.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = lifecycle.handleServerRequest(permissionRequest(2, {}));
  const pending = lifecycle.listPendingPermissions('app-answer-ttl');
  assert.equal(pending.length, 1, 'the expired decision must not absorb the new announcement');

  lifecycle.resolvePermission('perm_req_1', { allow: false, message: 'Denied by user' });
  assert.deepEqual(await second, { result: { decision: 'deny', reason: 'Denied by user' } },
    'the new announcement must be answerable on its own terms');

  lifecycle.dispose(handle);
});

test('non-permission server requests fall through to the default policy', () => {
  const lifecycle = new ZCodeRunLifecycle();
  assert.deepEqual(
    lifecycle.handleServerRequest({ id: 'server-1', method: 'session/requestRuntimePreferences', params: {} }),
    { result: { nativeSearchEnhancementsEnabled: false } }
  );
  assert.deepEqual(
    lifecycle.handleServerRequest({ id: 'server-2', method: 'session/unknownCallback', params: {} }),
    { error: { code: -32601, message: 'Method not found: session/unknownCallback' } }
  );
});

test('an AskUserQuestion bridges to a card and answers the engine in the requestUserInput shape', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-ask', sessionId: 'sess_engine_1', appSessionId: 'app-ask', writer });

  const parked = lifecycle.handleServerRequest(userInputRequest(1, {}));

  const request = messages.find((msg) => msg.kind === 'permission_request') as NormalizedMessage | undefined;
  assert.ok(request, 'the question must reach the chat stream as an answerable card');
  assert.equal(request.toolName, 'AskUserQuestion');
  assert.equal(lifecycle.listPendingPermissions('app-ask').length, 1);

  lifecycle.resolvePermission('perm_req_1', {
    allow: true,
    updatedInput: { questions: [{ question: 'Which scope?' }], answers: { 'Which scope?': 'All 19' } },
  });

  assert.deepEqual(
    await parked,
    { result: { action: 'accept', content: { answers: { 'Which scope?': 'All 19' } } } },
    'the engine must receive the strict action/content shape, not the permission decision'
  );
  assert.ok(messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_req_1'));

  lifecycle.dispose(handle);
});

test('a denied question declines in the engine shape; a session without a run cancels', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-ask-deny', sessionId: 'sess_engine_1', appSessionId: 'app-ask-deny', writer });

  const parked = lifecycle.handleServerRequest(userInputRequest(1, {}));
  lifecycle.resolvePermission('perm_req_1', { allow: false, message: 'Not now' });
  assert.deepEqual(await parked, { result: { action: 'decline', reason: 'Not now' } });

  // A fresh request id (the answered-decision record only covers perm_req_1)
  // for a session without a live run cancels instead of parking a card.
  const orphan = await lifecycle.handleServerRequest(userInputRequest(2, { requestId: 'perm_req_2', sessionId: 'sess_unknown' }));
  assert.deepEqual(orphan, { result: { action: 'cancel', reason: 'No active chat stream for this session' } });

  lifecycle.dispose(handle);
});

test('a requestUserInput re-announcement is served from the record without a second card', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-ask-re', sessionId: 'sess_engine_1', appSessionId: 'app-ask-re', writer });

  const first = lifecycle.handleServerRequest(userInputRequest(1, {}));
  lifecycle.resolvePermission('perm_req_1', {
    allow: true,
    updatedInput: { answers: { 'Which scope?': 'All 19' } },
  });
  await first;

  const late = await lifecycle.handleServerRequest(userInputRequest(2, {}));
  assert.deepEqual(late, { result: { action: 'accept', content: { answers: { 'Which scope?': 'All 19' } } } });
  assert.equal(messages.filter((msg) => msg.kind === 'permission_request').length, 1, 'no second card may appear');

  lifecycle.dispose(handle);
});

const planApprovalRequest = (id: number, params: Record<string, unknown> = {}): ProtocolServerRequest => ({
  id,
  method: 'interaction/requestUserInput',
  params: {
    requestId: 'perm_req_plan',
    sessionId: 'sess_engine_1',
    toolCallId: 'call_plan',
    toolName: 'ExitPlanMode',
    prompt: 'Review this implementation plan.',
    schema: { interaction: 'plan_approval', toolName: 'ExitPlanMode' },
    questions: [{
      header: 'Plan',
      question: 'Review this implementation plan.',
      options: [{ value: 'approve', label: 'Approve', description: 'Exit plan mode and start implementation.' }],
    }],
    input: { plan: '# Plan' },
    ...params,
  },
});

test('approving a plan answers the engine with the literal approve token', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-plan', sessionId: 'sess_engine_1', appSessionId: 'app-plan', writer });

  const parked = lifecycle.handleServerRequest(planApprovalRequest(1));
  lifecycle.resolvePermission('perm_req_plan', { allow: true });

  // The engine reads plan approval as content.answer === 'approve'; an empty
  // accept is what it reports back as "Permission denied for ExitPlanMode".
  assert.deepEqual(await parked, { result: { action: 'accept', content: { answer: 'approve' } } });

  lifecycle.dispose(handle);
});

test('a plan revise request reaches the engine as approval feedback, not a bare decline', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-plan-revise', sessionId: 'sess_engine_1', appSessionId: 'app-plan-revise', writer });

  const parked = lifecycle.handleServerRequest(planApprovalRequest(1));
  lifecycle.resolvePermission('perm_req_plan', { allow: false, message: 'Please revise the plan' });

  assert.deepEqual(await parked, { result: { action: 'accept', content: { answer: 'Please revise the plan' } } });

  lifecycle.dispose(handle);
});

test('a plan denied without feedback declines', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-plan-deny', sessionId: 'sess_engine_1', appSessionId: 'app-plan-deny', writer });

  const parked = lifecycle.handleServerRequest(planApprovalRequest(1));
  lifecycle.resolvePermission('perm_req_plan', { allow: false });

  assert.deepEqual(await parked, { result: { action: 'decline', reason: 'Denied by user' } });

  lifecycle.dispose(handle);
});

test('a late plan re-announcement replays the approve token from the record', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const { messages, writer } = createWriter();
  const handle = lifecycle.startRun({ abortKey: 'app-plan-re', sessionId: 'sess_engine_1', appSessionId: 'app-plan-re', writer });

  const first = lifecycle.handleServerRequest(planApprovalRequest(1));
  lifecycle.resolvePermission('perm_req_plan', { allow: true });
  await first;

  const late = await lifecycle.handleServerRequest(planApprovalRequest(2));
  assert.deepEqual(late, { result: { action: 'accept', content: { answer: 'approve' } } });
  assert.equal(messages.filter((msg) => msg.kind === 'permission_request').length, 1);

  lifecycle.dispose(handle);
});

test('resolveSilenceTimeoutMs defaults to 1 hour and respects environment override', () => {
  const originalEnv = process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS;
  try {
    delete process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS;
    assert.equal(resolveSilenceTimeoutMs(), 60 * 60 * 1000);

    process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS = '1800000';
    assert.equal(resolveSilenceTimeoutMs(), 1800000);

    process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS = '-10';
    assert.equal(resolveSilenceTimeoutMs(), 60 * 60 * 1000);

    process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS = 'invalid';
    assert.equal(resolveSilenceTimeoutMs(), 60 * 60 * 1000);
  } finally {
    if (originalEnv !== undefined) {
      process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS = originalEnv;
    } else {
      delete process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS;
    }
  }
});

test('requestProviderRuntimeHeaders no longer bridges the removed trial plan', async () => {
  const previous = process.env.ZCODE_STORAGE_DIR;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-runtime-headers-'));
  process.env.ZCODE_STORAGE_DIR = tempDir;
  try {
    const v2Dir = path.join(tempDir, 'v2');
    await mkdir(v2Dir, { recursive: true });
    const encryptedToken = encryptZCodeCredentialValue('jwt-header-token-123');
    assert.match(encryptedToken, /^enc:v1:/);
    await writeFile(
      path.join(v2Dir, 'credentials.json'),
      JSON.stringify({ zcodejwttoken: encryptedToken }),
      'utf8'
    );
    const lifecycle = new ZCodeRunLifecycle();
    const answer = lifecycle.handleServerRequest({
      id: 'req-header-1',
      method: 'interaction/requestProviderRuntimeHeaders',
      params: { providerId: 'account:bigmodel-start-plan' },
    });
    // The trial-plan chain is removed: the request falls through unbridged
    // even when a trial JWT is on disk.
    assert.deepEqual(answer, {
      error: { code: -32601, message: 'Method not found: interaction/requestProviderRuntimeHeaders' },
    });
  } finally {
    if (previous === undefined) delete process.env.ZCODE_STORAGE_DIR;
    else process.env.ZCODE_STORAGE_DIR = previous;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('requestProviderRuntimeHeaders returns the native individual-plan key', async () => {
  const previous = process.env.ZCODE_STORAGE_DIR;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-personal-headers-'));
  process.env.ZCODE_STORAGE_DIR = tempDir;
  try {
    const v2Dir = path.join(tempDir, 'v2');
    await mkdir(v2Dir, { recursive: true });
    await writeFile(path.join(v2Dir, 'credentials.json'), JSON.stringify({
      'account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:123:api-key':
        encryptZCodeCredentialValue('individual-plan-key'),
    }), 'utf8');
    const answer = new ZCodeRunLifecycle().handleServerRequest({
      id: 'req-individual',
      method: 'interaction/requestProviderRuntimeHeaders',
      params: { providerId: 'account:bigmodel-individual-coding-plan' },
    });
    assert.deepEqual(answer, {
      result: { headersApplied: true, requestAuth: { apiKey: 'individual-plan-key' } },
    });
  } finally {
    if (previous === undefined) delete process.env.ZCODE_STORAGE_DIR;
    else process.env.ZCODE_STORAGE_DIR = previous;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('a registered session target bridges AskUserQuestion and permissions after the run is disposed', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const runStream = createWriter();
  const sessionChannel = createWriter();

  lifecycle.registerSessionTarget('sess_engine_1', { appSessionId: 'app-session-chan', writer: sessionChannel.writer });
  const handle = lifecycle.startRun({ abortKey: 'app-session-chan', sessionId: 'sess_engine_1', appSessionId: 'app-session-chan', writer: runStream.writer });

  // While a run is active, its writer wins over the session channel target.
  const inRun = lifecycle.handleServerRequest(permissionRequest(1, { requestId: 'perm_in_run' }));
  assert.equal(runStream.messages.filter((msg) => msg.kind === 'permission_request').length, 1);
  assert.equal(sessionChannel.messages.length, 0);
  lifecycle.resolvePermission('perm_in_run', { allow: true });
  assert.deepEqual(await inRun, { result: { decision: 'allow', reason: undefined } });

  // Once the run ends, out-of-run requests (e.g. engine-initiated follow-up turns)
  // route through the persistent session channel target instead of cancelling.
  lifecycle.dispose(handle);

  const afterRunQuestion = lifecycle.handleServerRequest(userInputRequest(2, { requestId: 'perm_after_run_q', toolCallId: 'call_q' }));
  assert.equal(sessionChannel.messages.filter((msg) => msg.kind === 'permission_request').length, 1);
  assert.equal(lifecycle.listPendingPermissions('app-session-chan').length, 1);
  assert.equal(lifecycle.hasPendingPermissionsForSession('sess_engine_1'), true);

  lifecycle.resolvePermission('perm_after_run_q', {
    allow: true,
    updatedInput: { answers: { 'Which scope?': 'All 19' } },
  });
  assert.deepEqual(await afterRunQuestion, { result: { action: 'accept', content: { answers: { 'Which scope?': 'All 19' } } } });
  assert.equal(lifecycle.hasPendingPermissionsForSession('sess_engine_1'), false);
  assert.ok(
    sessionChannel.messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_after_run_q'),
    'retiring the card must publish permission_cancelled on the session channel',
  );
});

test('retractSessionPermissions and releaseSessionTarget drop pending cards and reject later requests', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const sessionChannel = createWriter();

  lifecycle.registerSessionTarget('sess_engine_close', { appSessionId: 'app-close', writer: sessionChannel.writer });
  const parked = lifecycle.handleServerRequest(userInputRequest(1, { requestId: 'perm_close_1', sessionId: 'sess_engine_close', toolCallId: 'call_close' }));
  assert.equal(lifecycle.listPendingPermissions('app-close').length, 1);

  lifecycle.retractSessionPermissions('sess_engine_close', 'The session has closed');
  lifecycle.releaseSessionTarget('sess_engine_close');

  assert.deepEqual(await parked, { result: { action: 'decline', reason: 'The session has closed' } });
  assert.deepEqual(lifecycle.listPendingPermissions('app-close'), []);
  assert.ok(
    sessionChannel.messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_close_1'),
    'retraction must fire before the target is dropped',
  );

  // After the target is released, a fresh request has no stream to deliver to.
  const orphan = await lifecycle.handleServerRequest(userInputRequest(2, { requestId: 'perm_close_2', sessionId: 'sess_engine_close', toolCallId: 'call_close_2' }));
  assert.deepEqual(orphan, { result: { action: 'cancel', reason: 'No active chat stream for this session' } });
});

test('retractAllPermissions and releaseSessionTarget() clear every session on engine loss', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const ch1 = createWriter();
  const ch2 = createWriter();

  lifecycle.registerSessionTarget('sess_lost_1', { appSessionId: 'app-lost-1', writer: ch1.writer });
  lifecycle.registerSessionTarget('sess_lost_2', { appSessionId: 'app-lost-2', writer: ch2.writer });
  const p1 = lifecycle.handleServerRequest(permissionRequest(1, { requestId: 'perm_lost_1', sessionId: 'sess_lost_1' }));
  const p2 = lifecycle.handleServerRequest(userInputRequest(2, { requestId: 'perm_lost_2', sessionId: 'sess_lost_2' }));

  lifecycle.retractAllPermissions('ZCode engine connection was lost');
  lifecycle.releaseSessionTarget();

  assert.deepEqual(await p1, { result: { decision: 'deny', reason: 'ZCode engine connection was lost' } });
  assert.deepEqual(await p2, { result: { action: 'decline', reason: 'ZCode engine connection was lost' } });
  assert.ok(ch1.messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_lost_1'));
  assert.ok(ch2.messages.some((msg) => msg.kind === 'permission_cancelled' && msg.requestId === 'perm_lost_2'));
});

test('unattended runs immediately deny permission requests and cancel user-input requests without emitting cards', async () => {
  const lifecycle = new ZCodeRunLifecycle();
  const sink = createWriter();

  lifecycle.startRun({
    abortKey: 'bot-consolidate-zcode-1',
    sessionId: 'sess_unattended_1',
    appSessionId: 'bot-consolidate-zcode-1',
    writer: sink.writer,
    unattended: true,
  });

  const permAnswer = await lifecycle.handleServerRequest(
    permissionRequest(1, { requestId: 'perm_bg_1', sessionId: 'sess_unattended_1' }),
  );
  const inputAnswer = await lifecycle.handleServerRequest(
    userInputRequest(2, { requestId: 'input_bg_1', sessionId: 'sess_unattended_1', toolCallId: 'call_bg_1' }),
  );

  assert.deepEqual(permAnswer, {
    result: { decision: 'deny', reason: 'Unattended background run denies interactive tool approval' },
  });
  assert.deepEqual(inputAnswer, {
    result: { action: 'cancel', reason: 'Unattended background run denies interactive user input' },
  });
  assert.deepEqual(sink.messages, []);
  assert.equal(lifecycle.hasPendingPermissionsForSession('sess_unattended_1'), false);
});
