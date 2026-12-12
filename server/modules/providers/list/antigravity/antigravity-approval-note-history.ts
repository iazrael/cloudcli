/**
 * In-memory history of approval-note delivery statuses, keyed by app session.
 *
 * The Antigravity ACP runtime records each `approval_note_status` transition
 * here; the provider's permission hook replays it on subscribe/reconnect.
 * Nothing is persisted — a restart clears it, and the client re-hydrates from
 * the live frames afterwards.
 *
 * @module antigravity-approval-note-history
 */

import type { ApprovalNoteStatus } from '@/shared/types.js';

const MAX_APPROVAL_NOTE_STATUSES_PER_SESSION = 10;
/** Sessions kept in the in-memory history; beyond it the oldest-inserted session is dropped. */
const MAX_APPROVAL_NOTE_STATUS_SESSIONS = 200;

const approvalNoteStatusHistory = new Map<string, ApprovalNoteStatus[]>();

/**
 * Records one approval-note delivery status for the session. Consumed by the
 * ACP runtime provider's note tracker; exported for
 * antigravity-approval-notes.test.ts, which pins the caps.
 */
export function recordApprovalNoteStatus(sessionKey: string, status: ApprovalNoteStatus): void {
  const current = approvalNoteStatusHistory.get(sessionKey) ?? [];
  const next = [...current.filter((entry) => entry.noteId !== status.noteId), status];
  if (next.length > MAX_APPROVAL_NOTE_STATUSES_PER_SESSION) {
    next.splice(0, next.length - MAX_APPROVAL_NOTE_STATUSES_PER_SESSION);
  }
  approvalNoteStatusHistory.set(sessionKey, next);
  while (approvalNoteStatusHistory.size > MAX_APPROVAL_NOTE_STATUS_SESSIONS) {
    const oldest = approvalNoteStatusHistory.keys().next().value;
    if (oldest === undefined) break;
    approvalNoteStatusHistory.delete(oldest);
  }
}

/** The session's recent approval-note statuses, for subscribe hydration. */
export function listAntigravityApprovalNoteStatuses(sessionId: string): ApprovalNoteStatus[] {
  return [...(approvalNoteStatusHistory.get(sessionId) ?? [])];
}
