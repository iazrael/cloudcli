import type { NormalizedMessage } from '@/shared/types';
import { isOptimisticPromptRow } from '@/modules/chat/utils/sessionMessageReconciliation';

/**
 * Whether a persisted top-level user row is the durable copy of a live user
 * prompt. Consumed by `sessionTimelineStore` for seamless handoff and overlay
 * settlement.
 *
 * Stable engine ids identify the same persisted row outright. A client-side
 * `local_*` optimistic prompt has no engine id until its copy lands, so it may
 * only hand off to a user row with the same trimmed text — engine-injected
 * user rows (task notifications, attachments) must never stand in for it.
 */
export function isPersistedCopyOfUserPrompt(
  liveRow: NormalizedMessage,
  serverRow: NormalizedMessage,
): boolean {
  if (liveRow.id === serverRow.id) return true;
  if (liveRow.providerRowKey && liveRow.providerRowKey === serverRow.providerRowKey) return true;
  if (!isOptimisticPromptRow(liveRow)) return false;
  return (liveRow.content ?? '').trim() === (serverRow.content ?? '').trim();
}
