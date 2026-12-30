import assert from 'node:assert/strict';
import test from 'node:test';

import { readClaudeCommandStdout, readClaudeLocalCommand } from '../list/claude/claude-transcript-command.js';

test('the transcript command codec keeps raw fields separately from displayed text', () => {
  const msg = '<command-name> /open </command-name><command-message> fallback </command-message><command-args> line 1\nline 2 </command-args>';
  assert.deepEqual(readClaudeLocalCommand(msg), {
    commandName: ' /open ', commandMessage: ' fallback ', commandArgs: ' line 1\nline 2 ', text: '/open line 1\nline 2',
  });
  assert.equal(readClaudeLocalCommand('before <command-message></command-message> after')?.text, '');
  assert.equal(readClaudeLocalCommand('<command-name></command-name><command-message> /test </command-message>')?.text, '/test');
  assert.equal(readClaudeLocalCommand('no complete <command-name>tag'), null);
  assert.equal(readClaudeLocalCommand('<COMMAND-NAME>/test</COMMAND-NAME>'), null);
  assert.equal(readClaudeCommandStdout('<local-command-stdout></local-command-stdout>'), '');
  assert.equal(readClaudeCommandStdout('<local-command-stdout>\n/bin/x\n</local-command-stdout>'), '\n/bin/x\n');
});
