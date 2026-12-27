import type { ChatMessage } from '@/shared/types';

type ClearableContextMessageRow = Pick<
  ChatMessage,
  'id' | 'type' | 'contextCleared' | 'sideQuestion'
>;

export type SessionClearableContextInput = {
  sessionId: string | null | undefined;
  routeSessionId?: string | null;
  messages: ReadonlyArray<ClearableContextMessageRow>;
};

/**
 * Determines whether the open conversation currently holds an active provider
 * context segment that `/clear` and the composer overflow menu can clear.
 *
 * Returns false when:
 * - no session id exists yet, or `routeSessionId` names a conversation this
 *   view has not bound yet;
 * - the conversation has no real session turns yet (empty session, ignoring
 *   out-of-band `/btw` side questions and local ephemeral error/notice rows);
 * - the last real session row is already a `contextCleared` divider, meaning
 *   the active segment has not sent a turn since the previous clear.
 */
export function hasSessionClearableContext({
  sessionId,
  routeSessionId = null,
  messages,
}: SessionClearableContextInput): boolean {
  if (!sessionId) {
    return false;
  }
  if (routeSessionId && routeSessionId !== sessionId) {
    return false;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const row = messages[index];
    if (row.sideQuestion) {
      continue;
    }
    if (row.type === 'error') {
      continue;
    }
    if (row.type !== 'user' && !row.contextCleared && row.id?.startsWith('local_')) {
      continue;
    }
    return !row.contextCleared;
  }

  return false;
}
