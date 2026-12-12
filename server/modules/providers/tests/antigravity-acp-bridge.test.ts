/**
 * Antigravity ACP Card Bridge Unit Tests
 *
 * Registry behavior for the pending permission/question cards: gateway
 * resolution, session replay, abort retraction and card deadlines.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AcpCardOutcome } from '@/shared/types.js';

import {
  AntigravityAcpCardBridge,
  classifyAcpCardSettledReason,
  formatQuestionAnswers,
} from '../list/antigravity/antigravity-acp-bridge.js';

type AcpPendingCard = Parameters<AntigravityAcpCardBridge['add']>[0];

const buildCard = (overrides: Partial<AcpPendingCard> = {}): AcpPendingCard => ({
  requestId: 'acp_perm_call_1',
  sessionId: 'sess-1',
  frameSessionId: 'conv-1',
  toolName: 'run_command',
  toolId: 'call_1',
  input: { CommandLine: 'echo hi' },
  receivedAt: new Date(),
  writer: { send: () => undefined },
  settle: () => undefined,
  ...overrides,
});

test('classifyAcpCardSettledReason reads the structured flags, never the message text', () => {
  assert.equal(classifyAcpCardSettledReason({ allow: false, expired: true }), 'expired');
  assert.equal(classifyAcpCardSettledReason({ allow: false, aborted: true }), 'aborted');
  assert.equal(classifyAcpCardSettledReason({ allow: false, closed: true }), 'closed');
  assert.equal(classifyAcpCardSettledReason({ allow: true }), 'resolved');
  // A message that happens to read like the old closure sentinels is not a
  // closure: only the `closed` flag classifies as such.
  assert.equal(classifyAcpCardSettledReason({ allow: false, message: 'The ACP connection closed.' }), 'resolved');
});

test('resolve settles the card and takes it off the replay list', () => {
  const bridge = new AntigravityAcpCardBridge();
  const settled: AcpCardOutcome[] = [];
  bridge.add(buildCard({ settle: (outcome) => settled.push(outcome) }));

  assert.equal(bridge.listForSession('sess-1').length, 1);
  assert.equal(bridge.resolve('acp_perm_call_1', { allow: true }), true);
  assert.deepEqual(settled, [{ allow: true }]);
  assert.equal(bridge.listForSession('sess-1').length, 0);
  assert.equal(bridge.resolve('acp_perm_call_1', { allow: false }), false, 'second resolve is stale');
});

test('listForSession matches by app session id only', () => {
  const bridge = new AntigravityAcpCardBridge();
  bridge.add(buildCard({ requestId: 'r1', sessionId: 'sess-1' }));
  bridge.add(buildCard({ requestId: 'r2', sessionId: 'sess-2' }));
  const pending = bridge.listForSession('sess-1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requestId, 'r1');
  assert.equal(pending[0].toolName, 'run_command');
});

test('retractAllForSession denies and retracts every card of the session', () => {
  const bridge = new AntigravityAcpCardBridge();
  const frames: Array<Record<string, unknown>> = [];
  const settled: AcpCardOutcome[] = [];
  const writer = {
    userId: null,
    send: (frame: unknown) => frames.push(frame as Record<string, unknown>),
    setSessionId: () => undefined,
  };
  bridge.add(buildCard({ requestId: 'r1', writer, settle: (outcome) => settled.push(outcome) }));
  bridge.add(buildCard({ requestId: 'r2', sessionId: 'sess-9', writer, settle: () => undefined }));

  const retracted = bridge.retractAllForSession('sess-1', { allow: false, aborted: true });
  assert.deepEqual(retracted, ['r1']);
  assert.deepEqual(settled, [{ allow: false, aborted: true }]);
  const cancelFrames = frames.filter((frame) => frame.kind === 'permission_cancelled');
  assert.equal(cancelFrames.length, 1);
  assert.equal(cancelFrames[0].requestId, 'r1');
  assert.equal(bridge.listForSession('sess-1').length, 0);
  assert.equal(bridge.listForSession('sess-9').length, 1, 'other sessions untouched');
});

test('a decision for an already expired card is rejected', () => {
  const bridge = new AntigravityAcpCardBridge(25);
  const settled: AcpCardOutcome[] = [];
  bridge.add(buildCard({ requestId: 'old', receivedAt: new Date(0), settle: (outcome) => settled.push(outcome) }));
  assert.equal(bridge.resolve('old', { allow: true }), false);
  assert.deepEqual(settled, [{ allow: false, expired: true }]);
  assert.equal(bridge.listForSession('sess-1').length, 0);
});

test('formatQuestionAnswers renders the acknowledgement prose', () => {
  const answered = formatQuestionAnswers({ '你希望使用哪种数据库？': 'PostgreSQL', '为什么？': '熟悉' });
  assert.match(answered, /User has answered your questions:/);
  assert.match(answered, /Q: 你希望使用哪种数据库？\nA: PostgreSQL/);
  assert.match(answered, /Q: 为什么？\nA: 熟悉/);

  const skipped = formatQuestionAnswers({});
  assert.match(skipped, /did not provide answers/);

  const freeText = formatQuestionAnswers(undefined);
  assert.match(freeText, /did not provide answers/);
});

test('an unanswered permission expires without another gateway action', async () => {
  const bridge = new AntigravityAcpCardBridge(25);
  let receive: (outcome: AcpCardOutcome) => void = () => {};
  const delivered = new Promise<AcpCardOutcome>((resolve) => { receive = resolve; });
  const frames: Array<Record<string, unknown>> = [];
  bridge.add(buildCard({
    settle: receive,
    writer: { send: (frame) => frames.push(frame as Record<string, unknown>) },
  }));
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      delivered,
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('still pending'), 500); }),
    ]);
    assert.deepEqual(result, { allow: false, expired: true });
    assert.equal(frames[0]?.kind, 'permission_cancelled');
  } finally {
    clearTimeout(timer);
  }
});

test('resolveWithReceipt enforces atomic first-writer-wins across concurrent callers and native WS resolve', async () => {
  const bridge = new AntigravityAcpCardBridge(60_000);
  let settleNoteCalls = 0;
  let releaseNote!: () => void;

  bridge.add(buildCard({
    requestId: 'atomic_1',
    prepareNoteDelivery: () => ({ ok: true }),
    settleWithNote: async (_outcome, note) => {
      settleNoteCalls += 1;
      await new Promise<void>((resolve) => { releaseNote = resolve; });
      return {
        ok: true,
        requestId: 'atomic_1',
        sessionId: 'sess-1',
        provider: 'antigravity',
        status: 'accepted',
        decisionCommitted: true,
        noteAccepted: true,
        noteStage: 'accepted_by_engine',
        noteTiming: 'after_tool',
        noteId: `note_${note.length}`,
      };
    },
  }));

  assert.equal(bridge.listForSession('sess-1').length, 1);

  const firstPromise = bridge.resolveWithReceipt('atomic_1', { allow: true, note: 'run once', requireNote: true });
  // Second tab / duplicate click while first is in flight:
  const second = await bridge.resolveWithReceipt('atomic_1', { allow: false, note: 'second tab', requireNote: true });
  // Racing native WS resolve while first is in flight:
  const wsRace = bridge.resolve('atomic_1', { allow: true });

  assert.equal(second?.ok, false);
  assert.equal(second?.status, 'already_resolved');
  assert.equal(second?.decisionCommitted, false);
  assert.equal(wsRace, false);

  releaseNote();
  const first = await firstPromise;
  assert.equal(first?.ok, true);
  assert.equal(first?.decisionCommitted, true);
  assert.equal(settleNoteCalls, 1);

  // Late third attempt still reports already_resolved.
  const third = await bridge.resolveWithReceipt('atomic_1', { allow: true, note: 'late', requireNote: true });
  assert.equal(third?.status, 'already_resolved');
});

test('resolveWithReceipt preserves pending card on blank note or pre-commit failure without degrading to plain approve', async () => {
  const bridge = new AntigravityAcpCardBridge();
  const settled: AcpCardOutcome[] = [];
  let allowPreflight = false;

  bridge.add(buildCard({
    requestId: 'precommit_1',
    settle: (outcome) => settled.push(outcome),
    prepareNoteDelivery: () => allowPreflight
      ? { ok: true }
      : { ok: false, code: 'ACP_CONNECTION_CLOSED', error: 'Engine connection closed' },
    settleWithNote: async () => ({
      ok: true,
      requestId: 'precommit_1',
      sessionId: 'sess-1',
      provider: 'antigravity',
      status: 'accepted',
      decisionCommitted: true,
      noteAccepted: true,
      noteStage: 'accepted_by_engine',
      noteTiming: 'after_tool',
      noteId: 'n_ok',
    }),
  }));

  const blank = await bridge.resolveWithReceipt('precommit_1', { allow: true, note: '   ', requireNote: true });
  assert.equal(blank?.status, 'validation_error');
  assert.equal(blank?.decisionCommitted, false);
  assert.equal(bridge.listForSession('sess-1').length, 1);

  const failedPreflight = await bridge.resolveWithReceipt('precommit_1', { allow: true, note: 'hello', requireNote: true });
  assert.equal(failedPreflight?.ok, false);
  assert.equal(failedPreflight?.status, 'note_delivery_failed');
  assert.equal(failedPreflight?.decisionCommitted, false);
  assert.equal(settled.length, 0);
  assert.equal(bridge.listForSession('sess-1').length, 1);

  // Native plain approval still works after a pre-commit note failure.
  assert.equal(bridge.resolve('precommit_1', { allow: false }), true);
  assert.deepEqual(settled, [{ allow: false }]);
});

test('resolveWithReceipt reports expired status after deadline elapses', async () => {
  const bridge = new AntigravityAcpCardBridge(20);
  bridge.add(buildCard({ requestId: 'exp_1', receivedAt: new Date(0) }));
  const receipt = await bridge.resolveWithReceipt('exp_1', { allow: true, note: 'too late', requireNote: true });
  assert.equal(receipt?.ok, false);
  assert.equal(receipt?.status, 'expired');
  assert.equal(receipt?.decisionCommitted, false);
});
