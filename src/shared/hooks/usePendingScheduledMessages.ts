import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ScheduledMessage } from '@/shared/types';

/**
 * Every pending scheduled message of the signed-in user, plus its cancel, for
 * cross-session views: the delayed-messages section in the Scheduled panels
 * (tasks hub and workspace tab) and the waiting count on the entry badges.
 *
 * The server announces every change with a `scheduled_messages_changed` frame
 * whose `sessionId` says which conversation it touched. A global view must
 * refetch on all of them — a message scheduled in any session changes this
 * list — and after a reconnect, because changes made while the socket was down
 * were announced to nobody.
 */
export function usePendingScheduledMessages() {
  // The latest pending list drives both panel rows and badge counts.
  const [messages, setMessages] = useState<ScheduledMessage[]>([]);
  // True only until the first load lands, so an empty list never reads as
  // "still loading" forever.
  const [loading, setLoading] = useState(true);
  const { subscribe } = useWebSocket();

  const latestRequest = useRef(0);
  const refresh = useCallback(async () => {
    // A slow pre-cancel response must not resurrect a removed row.
    const request = ++latestRequest.current;
    try {
      const payload = await readApiJson<{ data: ScheduledMessage[] }>(await api.scheduledMessages.list());
      if (request !== latestRequest.current) return;
      setMessages(Array.isArray(payload.data) ? payload.data : []);
    } catch (caught) {
      console.error('Failed to load pending scheduled messages:', caught);
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Initial load. The setStates inside refresh run after awaits, not during
    // the effect body; the rule cannot see through the async boundary.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  useEffect(() => subscribe((event) => {
    if (event.kind === 'scheduled_messages_changed' || event.kind === 'websocket_reconnected') {
      void refresh();
    }
  }), [subscribe, refresh]);

  const cancel = useCallback(async (id: string) => {
    await readApiJson(await api.scheduledMessages.cancel(id));
    await refresh();
  }, [refresh]);

  return { messages, loading, refresh, cancel };
}
