import { expect, test } from 'vitest';

import { SessionTimelineStore } from '@/modules/chat/utils/sessionTimelineStore';
import { reconcileProviderRowText } from '@/modules/chat/utils/sessionMessageTurnDedupe';
import type { NormalizedMessage, ServerEvent } from '@/shared/types';

const sessionId = 'resumed-chat';
function row(id: string, providerRowKey: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return { id, sessionId, provider: 'antigravity', kind: 'text', role: 'assistant', timestamp: '2026-01-02T12:00:00Z', content: id, providerRowKey, ...overrides };
}

test('provider key is unique only within the provider and assistant text rows of the current page', () => {
  const incoming = row('live', 'key');
  const page = [row('db', 'key'), row('different', 'key', {provider: 'codex'}), row('prompt', 'key', {role: 'user'})];
  expect(reconcileProviderRowText(incoming, page)).toEqual({winner: 'server', serverMessageId: 'db'});
  expect(reconcileProviderRowText(incoming, [...page, row('ambiguous', 'key')])).toEqual({winner: 'distinct'});
  expect(reconcileProviderRowText(row('live', ''), page)).toEqual({winner: 'distinct'});
  expect(reconcileProviderRowText(incoming, [row('db2', 'key', {contentCompleteness: 'truncated'})])).toEqual({winner: 'realtime', serverMessageId: 'db2'});
});

// Optional repeated timing on a pinned replay. This is the reconnect timeline update,
// not network latency, browser paint or whole-product performance.
test('observer replay after loading history keeps persisted copies and distinct new replies', async () => {
  const repeat = process.env.CLOUDCLI_BENCH_REPLAY === '1' ? 12 : 1;
  const durations: number[] = [];
  for (let run = 0; run < repeat; run++) {
    const history = Array.from({length: 1000}, (_, i) => row('db-' + i, 'key-' + i));
    const frames = Array.from({length: 100}, (_, i) => row('frame-' + i, 'key-' + (i % 2 ? 1000 + i : i)));
    const store = new SessionTimelineStore({fetchPage: async () => ({messages: history, total: history.length, hasMore: false})});
    await store.fetchFromServer(sessionId, {limit: history.length, offset: 0});
    const start = performance.now();
    for (const frame of frames) store.applyServerEvent(frame as ServerEvent, {provider: 'antigravity'});
    durations.push(performance.now() - start);
    expect(store.getMessages(sessionId).map(message => message.id)).toEqual([
      ...history.map(message => message.id),
      ...frames.filter((_, i) => i % 2).map(message => message.id),
    ]);
  }
  if (repeat > 1) console.log('Reconnect replay ms (one warmup, 11 samples)', durations.slice(1).sort((a, b) => a - b));
});
