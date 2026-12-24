import assert from 'node:assert/strict';
import test from 'node:test';

import { extractAntigravitySubagents } from '@/modules/providers/list/antigravity/antigravity-subagent.js';

const subagentStep = (state: string, conversationIds: Array<string | undefined>) => ({
  conversation_id: 'root', step_index: 2, state, step_type: 'subagent', tool_name: 'invoke_subagent',
  subagent_info: {
    subagents: conversationIds.map((conversationId, index) => ({
      type_name: 'self',
      role: index === 0 ? 'Product Reviewer' : 'Test Runner',
      initial_prompt: 'Review UI',
      ...(conversationId ? { conversation_id: conversationId, log_uri: `file:///brain/${conversationId}` } : {}),
    })),
  },
});

test('a finished invoke_subagent step yields one agent per created subagent, named by call and conversation', () => {
  const agents = extractAntigravitySubagents(subagentStep('DONE', ['sub-1', 'sub-2']));
  assert.deepEqual(agents.map((agent) => [agent.conversationId, agent.toolUseId, agent.role]), [
    ['sub-1', 'tool_2:sub-1', 'Product Reviewer'],
    ['sub-2', 'tool_2:sub-2', 'Test Runner'],
  ]);
});

test('steps that do not name a running subagent yield no agent', () => {
  assert.deepEqual(extractAntigravitySubagents(subagentStep('ACTIVE', [undefined])), []);
  assert.deepEqual(extractAntigravitySubagents({
    step_type: 'tool', tool_name: 'run_command', state: 'ACTIVE',
    tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 25' } },
  }), []);
  assert.deepEqual(extractAntigravitySubagents({ step_type: 'system_message', state: 'DONE' }), []);
  assert.deepEqual(extractAntigravitySubagents({ step_type: 'subagent', state: 'DONE', subagent_info: { subagents: [null, 'x'] } }), []);
});
