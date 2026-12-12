/**
 * ZCode background-command event tests
 *
 * A backgrounded Bash command settles through a `<task-notification>` user
 * message the engine injects, which crosses the wire as `message.upserted`.
 * These pin the narrow normalizer branch that draws it — the frame the
 * runtime retires the strip card by and the page renders as the notice row —
 * and that ordinary upserted traffic still draws nothing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ZCodeSessionsProvider } from '@/modules/providers/list/zcode/zcode-sessions.provider.js';

const upsertedEvent = (payload: Record<string, unknown>) => ({
  method: 'session/event',
  params: { id: 'evt_upsert_1', sessionId: 'sess_1', type: 'message.upserted', timestamp: '2026-12-12T08:00:00.000Z', payload },
});

// The shape the engine injects when a backgrounded command settles, captured
// verbatim from a live session's store (the flow-batch launch of
// sess_359bb61d, status failed with exit code 1).
const taskNotificationContent = [
  '<task-notification>',
  '<task-id>exec_4c7fae90-83d6-445b-a196-0b7b67aaa625</task-id>',
  '<tool-use-id>call_8f3b449e41b343c5b5d061db</tool-use-id>',
  '<output-file>/var/folders/8d/tmp/call_8f3b449e41b343c5b5d061db-stdout.log</output-file>',
  '<status>failed</status>',
  '<summary>Background command "Run flow-batch to generate 9 Veo clips in background" failed with exit code 1</summary>',
  '</task-notification>',
].join('\n');

test('a task-notification upsert becomes the notice frame the page and the runtime consume', () => {
  const provider = new ZCodeSessionsProvider();
  const messages = provider.normalizeMessage(upsertedEvent({ content: taskNotificationContent }), 'sess_1');

  assert.equal(messages.length, 1);
  const [notice] = messages;
  assert.equal(notice.kind, 'task_notification');
  assert.equal(notice.taskId, 'exec_4c7fae90-83d6-445b-a196-0b7b67aaa625');
  assert.equal(notice.toolUseId, 'call_8f3b449e41b343c5b5d061db');
  assert.equal(notice.status, 'failed');
  assert.ok(notice.summary?.includes('exit code 1'));
  assert.equal(notice.sessionId, 'sess_1');
  // The frame keeps the engine event's id, so a replayed run re-announces the
  // same row instead of a new one.
  assert.equal(notice.id, 'evt_upsert_1');
});

test('a completed status passes through and an unknown one counts as stopped', () => {
  const provider = new ZCodeSessionsProvider();
  const settled = provider.normalizeMessage(
    upsertedEvent({ content: taskNotificationContent.replace('<status>failed</status>', '<status>completed</status>') }),
    'sess_1',
  );
  assert.equal(settled[0].status, 'completed');

  const odd = provider.normalizeMessage(
    upsertedEvent({ content: taskNotificationContent.replace('<status>failed</status>', '<status>lost</status>') }),
    'sess_1',
  );
  assert.equal(odd[0].status, 'stopped');
});

test('a notification without a task id draws nothing rather than an unattached frame', () => {
  const provider = new ZCodeSessionsProvider();
  const bare = taskNotificationContent.replace('<task-id>exec_4c7fae90-83d6-445b-a196-0b7b67aaa625</task-id>\n', '');
  assert.deepEqual(provider.normalizeMessage(upsertedEvent({ content: bare }), 'sess_1'), []);
});

test('ordinary upserted traffic stays silent', () => {
  const provider = new ZCodeSessionsProvider();
  // The user's own prompt arrives upserted as well.
  assert.deepEqual(provider.normalizeMessage(upsertedEvent({ content: '帮我看看这一镜' }), 'sess_1'), []);
  // Assistant turns and subagent announcements are other shapes entirely.
  assert.deepEqual(provider.normalizeMessage(upsertedEvent({ content: '<subagent-notification>…</subagent-notification>' }), 'sess_1'), []);
  assert.deepEqual(provider.normalizeMessage(upsertedEvent({}), 'sess_1'), []);
});
