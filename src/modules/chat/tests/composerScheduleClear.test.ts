import assert from 'node:assert/strict';

import { test } from 'vitest';

import { shouldClearComposerAfterSchedule } from '@/modules/chat/utils/composerScheduleClear';

const clear = (composerText: string, overrides: Partial<Parameters<typeof shouldClearComposerAfterSchedule>[0]> = {}) =>
  shouldClearComposerAfterSchedule({
    scopeAtSubmit: 'session-1',
    scopeNow: 'session-1',
    composerText,
    scheduledText: 'hello',
    ...overrides,
  });

test('clears when the same scope still holds the scheduled text', () => {
  assert.equal(clear('hello'), true);
});

test('clears when the composer text only carries leftover whitespace', () => {
  // Scheduling submits the trimmed text, so trailing whitespace left in the
  // composer is ours to clear, not newer typing.
  assert.equal(clear('hello '), true);
  assert.equal(clear('  hello\t'), true);
});

test('keeps the composer when newer typing changed the text', () => {
  assert.equal(clear('hello world'), false);
});

test('keeps the composer when the chat moved to another scope during the round trip', () => {
  assert.equal(
    clear('hello', { scopeNow: 'session-2' }),
    false,
  );
});

test('clears when an empty-session schedule created a new session regardless of whether route switched yet', () => {
  assert.equal(
    shouldClearComposerAfterSchedule({
      scopeAtSubmit: 'project:p1',
      scopeNow: 'project:p1',
      targetSessionId: 'session-new-1',
      composerText: 'hello',
      scheduledText: 'hello',
    }),
    true,
  );
  assert.equal(
    shouldClearComposerAfterSchedule({
      scopeAtSubmit: 'project:p1',
      scopeNow: 'session-new-1',
      targetSessionId: 'session-new-1',
      composerText: 'hello',
      scheduledText: 'hello',
    }),
    true,
  );
  assert.equal(
    shouldClearComposerAfterSchedule({
      scopeAtSubmit: 'project:p1',
      scopeNow: 'session-other',
      targetSessionId: 'session-new-1',
      composerText: 'hello',
      scheduledText: 'hello',
    }),
    false,
  );
});
