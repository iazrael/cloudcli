import { getConnection } from '@/modules/database/connection.js';

import type { VoiceReceipt, VoiceReceiptStatus } from '../../../../shared/protocol/voice.js';

type ReceiptRow = {
  turn_id: string;
  client_request_id: string;
  session_id: string;
  status: VoiceReceiptStatus;
  run_id: string | null;
  code: string | null;
};

function asReceipt(row: ReceiptRow): VoiceReceipt {
  const status: VoiceReceiptStatus =
    row.status === 'submitting' && row.run_id && row.code === 'accepted'
      ? 'accepted'
      : row.status;
  return {
    type: 'receipt', turnId: row.turn_id, clientRequestId: row.client_request_id,
    sessionId: row.session_id, status,
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.code ? { code: row.code } : {}),
  };
}

/** Used by the voice transport to claim a unique turn and durably track its launch. */
export const voiceTurnReceiptsDb = {
  find(userId: number, clientRequestId: string): VoiceReceipt | null {
    const row = getConnection().prepare(
      'SELECT * FROM voice_turn_receipts WHERE user_id=? AND client_request_id=?',
    ).get(userId, clientRequestId) as ReceiptRow | undefined;
    return row ? asReceipt(row) : null;
  },

  create(userId: number, receipt: VoiceReceipt, now: number): boolean {
    const result = getConnection().prepare(`
      INSERT INTO voice_turn_receipts(user_id,client_request_id,turn_id,session_id,status,created_at)
      SELECT ?,?,?,?,?,? WHERE
        (SELECT COUNT(*) FROM voice_turn_receipts WHERE user_id=?) < 4096
        AND (SELECT COUNT(*) FROM voice_turn_receipts) < 32768
      ON CONFLICT(user_id,client_request_id) DO NOTHING
    `).run(userId, receipt.clientRequestId, receipt.turnId, receipt.sessionId, receipt.status, now, userId);
    return result.changes === 1;
  },

  transition(userId: number, turnId: string, from: VoiceReceiptStatus, to: VoiceReceiptStatus, code?: string): boolean {
    return getConnection().prepare(`
      UPDATE voice_turn_receipts SET status=?, code=?
      WHERE user_id=? AND turn_id=? AND status=?
    `).run(to, code ?? null, userId, turnId, from).changes === 1;
  },

  /** Persist engine launch identity exactly once, before invoking the runtime. */
  claimLaunch(userId: number, turnId: string, runId: string): boolean {
    return getConnection().prepare(`
      UPDATE voice_turn_receipts SET run_id=?
      WHERE user_id=? AND turn_id=? AND status='submitting' AND run_id IS NULL
    `).run(runId, userId, turnId).changes === 1;
  },

  /** Record acceptance atomically before control returns to the asynchronous gateway. */
  confirmLaunch(userId: number, turnId: string, runId: string): boolean {
    return getConnection().prepare(`
      UPDATE voice_turn_receipts SET status='accepted', code='accepted'
      WHERE user_id=? AND turn_id=? AND run_id=? AND status='submitting'
    `).run(userId, turnId, runId).changes === 1;
  },

  /** Never replay a possibly-launched run after a process restart. */
  recover(): void {
    const db = getConnection();
    db.transaction(() => db.exec(`
      UPDATE voice_turn_receipts SET status='failed', code='server_restarted'
      WHERE status IN ('active','finalizing') OR (status='submitting' AND run_id IS NULL);
      UPDATE voice_turn_receipts SET status='accepted'
      WHERE status='submitting' AND run_id IS NOT NULL AND code='accepted';
      UPDATE voice_turn_receipts SET status='uncertain', code='check_history'
      WHERE status='submitting';
    `)).immediate();
  },

  /** Expired client request IDs are rejected at admission forever. */
  prune(createdBefore: number): void {
    getConnection().prepare(`
      DELETE FROM voice_turn_receipts WHERE created_at < ? AND status NOT IN ('active','finalizing','submitting')
    `).run(createdBefore);
  },
};
