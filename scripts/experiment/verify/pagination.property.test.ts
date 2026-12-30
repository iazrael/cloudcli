/** Independent behavioral contracts for persisted history stitching and loaded pagination boundaries. */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { NormalizedMessage } from '@/shared/types';
import {
  SESSION_MESSAGES_PAGE_SIZE,
  findLatestPageOverlapLength,
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  messagesRepresentSamePersistedRow,
  normalizedRowsEquivalent,
  planLatestPageBridge,
  resolveLatestPagePagination,
} from '@/modules/chat/utils/sessionMessagePagination';

function row(i: number, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: `id-${i}`, sessionId: 'fixture-session', timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    provider: 'codex', kind: 'text', role: i % 2 === 0 ? 'user' : 'assistant', content: `消息-${i}😀`, ...overrides,
  };
}
const range = (start: number, end: number) => Array.from({ length: Math.max(0, end - start) }, (_, i) => row(start + i));

test('regenerated IDs never pair across provider, kind, timestamp, role, or content identities', () => {
  const first = row(2);
  const regenerated = { ...first, id: 'regenerated' };
  assert.ok(messagesRepresentSamePersistedRow(first, regenerated));
  const differences: Partial<NormalizedMessage>[] = [
    { provider: 'claude' }, { kind: 'tool_result' }, { timestamp: row(3).timestamp }, { role: 'assistant' },
    { content: 'different text' }, { text: 'other text' }, { toolName: 'Read' }, { commandName: 'another command' },
    { parentToolUseId: 'other-tool' }, { toolInput: { file: 'fixture' } },
  ];
  for (const fields of differences) {
    const other = { ...regenerated, ...fields };
    assert.equal(messagesRepresentSamePersistedRow(first, other), false, `mismatch ${JSON.stringify(fields)}`);
    assert.equal(messagesRepresentSamePersistedRow(other, first), false, `reverse mismatch ${JSON.stringify(fields)}`);
  }
  const emptyOptional = { ...regenerated, text: '', toolName: '', commandName: '', parentToolUseId: '' };
  assert.ok(messagesRepresentSamePersistedRow(first, emptyOptional));
  assert.ok(messagesRepresentSamePersistedRow(emptyOptional, first));
  const tool = { ...first, toolInput: { a: [1, '二'] } };
  assert.ok(messagesRepresentSamePersistedRow(tool, { ...structuredClone(tool), id: 'new-tool' }));
  assert.equal(messagesRepresentSamePersistedRow(tool, { ...tool, id: 'new-tool-2', toolInput: { a: [1, '三'] } }), false);
});

test('tool-call, database row and sequence identity have priority, including zero-valued indices', () => {
  const fields = [
    ['toolId', 'tool-A', 'tool-B'], ['rowid', 0, 1], ['sequence', 0, 1],
  ] as const;
  const base = row(2);
  for (const [key, value, mismatch] of fields) {
    const first = { ...base, [key]: value };
    const same = { ...first, id: 'fresh-id', content: 'enriched' };
    assert.equal(messagesRepresentSamePersistedRow(first, same), true, key);
    assert.equal(messagesRepresentSamePersistedRow(first, { ...same, [key]: mismatch }), false, key);
    assert.equal(messagesRepresentSamePersistedRow(first, { ...same, [key]: undefined }), false, key);
    assert.equal(messagesRepresentSamePersistedRow({ ...first, [key]: undefined }, same), false, key);
    assert.equal(messagesRepresentSamePersistedRow(first, { ...same, provider: 'claude' }), false, key);
  }
  assert.ok(messagesRepresentSamePersistedRow({ ...base, toolId: 'a', rowid: 12 }, { ...base, id: 'fresh', toolId: 'a', rowid: 99 }));
  assert.equal(messagesRepresentSamePersistedRow({ ...base, rowid: 0, sequence: 2 }, { ...base, id: 'fresh', rowid: 1, sequence: 2 }), false);
});

test('new and older pages preserve semantic order for all relative window geometries', () => {
  // Non-equal cache/page lengths and no/full/partial overlap: independent geometric oracle.
  for (let start = 0; start < 7; start++) {
    for (let count = 1; count <= 8; count++) {
      const cached = range(start, start + count);
      const end = start + count;
      for (let overlap = 0; overlap <= count; overlap++) {
        for (let extensions = 1; extensions <= 6; extensions++) {
          const latest = range(end - overlap, end + extensions);
          assert.equal(findLatestPageOverlapLength(cached, latest), overlap);
          const merged = mergeLatestServerPage(cached, latest);
          assert.equal(merged.overlapLength, overlap);
          const expected = overlap ? range(start, end + extensions) : cached;
          assert.deepEqual(merged.messages, expected);
          // A no-op persisted refresh keeps every already-loaded object, not just the first row.
          assert.ok(cached.every((item, i) => merged.messages[i] === item));
          const older = range(start - extensions, start + overlap);
          const prepended = mergeOlderServerPage(cached, older);
          assert.equal(prepended.overlapLength, overlap);
          assert.equal(prepended.prependedCount, extensions);
          assert.deepEqual(prepended.messages, range(start - extensions, end));
          assert.ok(cached.every((item, i) => prepended.messages[extensions + i] === item));
        }
      }
    }
  }
  const page = range(3, 6);
  assert.deepEqual(mergeLatestServerPage([], page), { messages: page, overlapLength: 0 });
  assert.deepEqual(mergeLatestServerPage(page, []), { messages: page, overlapLength: 0 });
  assert.equal(mergeLatestServerPage([], page).messages, page);
  assert.equal(mergeLatestServerPage(page, []).messages, page);
  assert.deepEqual(mergeOlderServerPage([], page), { messages: page, overlapLength: 0, prependedCount: page.length });
  assert.deepEqual(mergeOlderServerPage(page, []), { messages: page, overlapLength: 0, prependedCount: 0 });
});

test('bridge planning and cached-tail time boundary stop cleanly on empty, overlap, equality and invalid timestamps', () => {
  const cache = range(5, 12), overlap = range(10, 15), disjoint = range(18, 23);
  assert.equal(planLatestPageBridge([], disjoint, 3, 25), null);
  assert.equal(planLatestPageBridge(cache, [], 3, 25), null);
  assert.equal(planLatestPageBridge(cache, overlap, 3, 25), null);
  assert.deepEqual(planLatestPageBridge(cache, disjoint, 12, 23), { limit: 7, offset: 5 });
  assert.deepEqual(planLatestPageBridge(cache, disjoint, 12, 13), { limit: 1, offset: 5 });
  assert.deepEqual(planLatestPageBridge(cache, disjoint, 12, 13, 9), { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 14 });
  assert.deepEqual(planLatestPageBridge(cache, disjoint, 12, 3), { limit: 1, offset: 5 });
  assert.equal(hasReachedCachedTailTimeBoundary([], disjoint), false);
  assert.equal(hasReachedCachedTailTimeBoundary(cache, []), false);
  assert.equal(hasReachedCachedTailTimeBoundary(cache, [row(11)]), true);
  assert.equal(hasReachedCachedTailTimeBoundary(cache, [row(12)]), false);
  assert.equal(hasReachedCachedTailTimeBoundary([row(1, { timestamp: 'invalid' })], disjoint), false);
  assert.equal(hasReachedCachedTailTimeBoundary(cache, [row(1, { timestamp: 'invalid' })]), false);
  for (const previousCount of [0, 1, 47]) for (const prior of [false, true]) for (const fetched of [false, true]) {
    assert.deepEqual(resolveLatestPagePagination(previousCount, 62, prior, fetched), {
      offset: 62, hasMore: fetched && (previousCount === 0 || prior),
    });
  }
});

test('malformed cyclic row payload cannot masquerade as a byte-identical fresh persistence row', () => {
  const a = row(1), b = { ...a };
  // A plugin can yield a runtime object rather than valid JSON; the defensive helper must not throw or discard a fresh row.
  const first: Record<string, unknown> = {}, second: Record<string, unknown> = {};
  first.loop = first; second.loop = second;
  assert.equal(normalizedRowsEquivalent({ ...a, toolInput: first }, { ...b, toolInput: second }), false);
});
