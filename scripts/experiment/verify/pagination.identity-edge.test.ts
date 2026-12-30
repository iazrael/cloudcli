/** Prespecified supplementary identity cases; do not blend into the earlier 235-mutant result. */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { NormalizedMessage } from '@/shared/types';
import { messagesRepresentSamePersistedRow, mergeLatestServerPage } from '@/modules/chat/utils/sessionMessagePagination';

const message: NormalizedMessage = {
  id: 'cached-row', sessionId: 'fixture', provider: 'codex', role: 'assistant', kind: 'text',
  content: '相同文字与时间并不意味着工具事件相同', timestamp: '2026-01-01T00:00:00.000Z',
};

test('absent and explicitly empty text represent the same otherwise identical persisted non-text row', () => {
  const absent = { ...message, kind: 'tool_result' as const, content: undefined };
  const empty = { ...absent, id: 'regenerated-row', content: '' };
  assert.ok(messagesRepresentSamePersistedRow(absent, empty));
  assert.ok(messagesRepresentSamePersistedRow(empty, absent));
});

test('partial tool, database or sequence identity must not merge independent rows even when fallback fields match exactly', () => {
  for (const [field, value] of [['toolId', 'tool-identity'], ['rowid', 0], ['sequence', 0]] as const) {
    const identified = { ...message, [field]: value };
    const absent = { ...message, id: 'new-row' };
    assert.equal(messagesRepresentSamePersistedRow(identified, absent), false, field);
    assert.equal(messagesRepresentSamePersistedRow(absent, identified), false, field);
    assert.equal(mergeLatestServerPage([identified], [absent]).overlapLength, 0, field);
    assert.equal(mergeLatestServerPage([absent], [identified]).overlapLength, 0, field);
    // Matching persisted identifiers remain pairable, while different ones remain distinct.
    assert.equal(messagesRepresentSamePersistedRow(identified, { ...absent, [field]: value }), true, field);
    assert.equal(messagesRepresentSamePersistedRow(identified, { ...absent, [field]: typeof value === 'number' ? value + 1 : value + '-other' }), false, field);
  }
});
