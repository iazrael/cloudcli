import { useEffect } from 'react';

import { BOTS_CHANGED_EVENT } from '@/shared/constants';

/** Refreshes only the affected Bot (or every subscriber on a global invalidation). */
export function useBotChangeRefresh(
  botId: string | null | undefined, enabled: boolean, reload: () => Promise<void>, ignoreReason?: string,
) {
  useEffect(() => {
    if (!enabled || !botId || typeof window === 'undefined') return;
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; reason?: string }>).detail;
      if (ignoreReason && detail?.reason === ignoreReason) return;
      if (!detail?.botId || detail.botId === botId) void reload();
    };
    window.addEventListener(BOTS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(BOTS_CHANGED_EVENT, onChange);
  }, [botId, enabled, reload, ignoreReason]);
}
