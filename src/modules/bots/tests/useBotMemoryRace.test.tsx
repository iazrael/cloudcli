import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useBotMemory } from '@/modules/bots/hooks/useBotMemory';
import { api } from '@/shared/api';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('useBotMemory ignores stale undoOp completion after switching to another Bot', async () => {
  let resolveUndo!: (res: Response) => void;
  vi.spyOn(api.bots, 'listMemory').mockImplementation(async (botId) =>
    jsonRes({
      success: true,
      data: {
        records: [{
          recordId: `rec-${botId}`,
          tier: 'semantic',
          category: 'decision',
          content: `Memory for ${botId}`,
          importance: 4,
          tags: [],
          invalidated: false,
          createdAt: '2026-12-30T00:00:00Z',
          updatedAt: '2026-12-30T00:00:00Z',
        }],
        total: 1,
        hasMore: false,
      },
    }),
  );
  vi.spyOn(api.bots, 'undoMemoryOp').mockImplementation(
    () => new Promise<Response>((resolve) => { resolveUndo = resolve; }),
  );

  const { result, rerender } = renderHook(
    ({ botId }) => useBotMemory({
      botId,
      enabled: true,
      query: '',
      tier: 'all',
      category: 'all',
      includeInvalidated: false,
    }),
    { initialProps: { botId: 'bot-a' } },
  );

  await waitFor(() => {
    expect(result.current.records[0]?.recordId).toBe('rec-bot-a');
  });

  let undoPromise!: Promise<unknown>;
  act(() => {
    undoPromise = result.current.undoOp('op-1');
  });

  rerender({ botId: 'bot-b' });
  await waitFor(() => {
    expect(result.current.records[0]?.recordId).toBe('rec-bot-b');
    expect(result.current.loading).toBe(false);
  });

  await act(async () => {
    resolveUndo(jsonRes({ success: true, data: { revertedOpId: 'op-1' } }));
    await undoPromise;
  });

  expect(result.current.records[0]?.recordId).toBe('rec-bot-b');
  expect(result.current.loading).toBe(false);
  expect(result.current.error).toBeNull();
});
