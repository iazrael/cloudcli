import { renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { useBotChangeRefresh } from '@/modules/bots/hooks/useBotChangeRefresh';
import { BOTS_CHANGED_EVENT } from '@/shared/constants';

test('Bot invalidations respect the current Bot, global messages, disabled state and the agenda-read exception', () => {
  const reload = vi.fn(async () => {});
  const emit = (detail: { botId?: string; reason?: string } = {}) =>
    window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT, { detail }));
  const hook = renderHook(({ id, enabled }) => useBotChangeRefresh(id, enabled, reload, 'agenda_read'), {
    initialProps: { id: 'a', enabled: true },
  });
  emit({ botId: 'b' });
  emit({ botId: 'a', reason: 'agenda_read' });
  expect(reload).not.toHaveBeenCalled();
  emit({ botId: 'a' });
  emit();
  expect(reload).toHaveBeenCalledTimes(2);
  hook.rerender({ id: 'b', enabled: true });
  emit({ botId: 'a' });
  emit({ botId: 'b' });
  expect(reload).toHaveBeenCalledTimes(3);
  hook.rerender({ id: 'b', enabled: false });
  emit();
  hook.unmount();
  emit({ botId: 'b' });
  expect(reload).toHaveBeenCalledTimes(3);
});
