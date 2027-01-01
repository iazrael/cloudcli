import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'claude-usage-session';
const UUID = 'ec66fe68-8182-482e-a7b7-fcadfc75de24';
const USAGE = 'Current week (all models): 85% used\nCurrent week (Fable): 0% used';

test('a /usage reply recorded as a system row matches the live synthetic assistant row id', () => {
  const provider = new ClaudeSessionsProvider();
  const [live] = provider.normalizeMessage({
    type: 'assistant',
    uuid: UUID,
    session_id: SESSION_ID,
    local_command_source: `<local-command-stdout>${USAGE}</local-command-stdout>`,
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: USAGE }] },
  }, SESSION_ID);
  const [stored] = provider.normalizeMessage({
    type: 'system',
    subtype: 'local_command',
    uuid: UUID,
    content: `<local-command-stdout>${USAGE}</local-command-stdout>`,
  }, SESSION_ID);

  assert.equal(live.isLocalCommandStdout, true);
  assert.equal(stored.isLocalCommandStdout, true);
  assert.equal(live.id, stored.id);
  assert.equal(stored.role, 'assistant');
  assert.equal(stored.content, USAGE);
});

test('an ordinary reply is not marked as local command output', () => {
  const [reply] = new ClaudeSessionsProvider().normalizeMessage({
    type: 'assistant',
    uuid: 'asst-1',
    message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'Done.' }] },
  }, SESSION_ID);

  assert.equal('isLocalCommandStdout' in reply, false);
});
