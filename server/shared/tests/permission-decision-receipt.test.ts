import assert from 'node:assert/strict';
import test from 'node:test';

import { permissionDecisionReceipt } from '../utils.js';

test('permissionDecisionReceipt defaults an uncommitted, unaccepted receipt', () => {
  const receipt = permissionDecisionReceipt(
    { requestId: 'req_1', sessionId: 'sess-1', provider: 'antigravity', status: 'expired' },
    { code: 'APPROVAL_EXPIRED', error: 'This approval request has expired.' },
  );

  assert.deepEqual(receipt, {
    ok: false,
    requestId: 'req_1',
    sessionId: 'sess-1',
    provider: 'antigravity',
    status: 'expired',
    decisionCommitted: false,
    noteAccepted: false,
    noteStage: 'none',
    noteTiming: null,
    code: 'APPROVAL_EXPIRED',
    error: 'This approval request has expired.',
  });
  assert.equal('noteId' in receipt, false, 'noteId stays absent when not supplied');
});

test('permissionDecisionReceipt lets a committed site override every default', () => {
  const receipt = permissionDecisionReceipt(
    { requestId: 'req_2', sessionId: null, provider: null, status: 'accepted' },
    {
      ok: true,
      decisionCommitted: true,
      noteAccepted: true,
      noteStage: 'accepted_by_engine',
      noteTiming: 'after_tool',
      noteId: 'acp_note_1',
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.decisionCommitted, true);
  assert.equal(receipt.noteAccepted, true);
  assert.equal(receipt.noteStage, 'accepted_by_engine');
  assert.equal(receipt.noteTiming, 'after_tool');
  assert.equal(receipt.noteId, 'acp_note_1');
  assert.equal('code' in receipt, false);
  assert.equal('error' in receipt, false);
});
