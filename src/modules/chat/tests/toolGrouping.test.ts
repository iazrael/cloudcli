import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { ChatMessage } from '@/shared/types';

import {
  groupConsecutiveTools,
  getNormalizedToolGroupKey,
  isToolGroupItem,
} from '@/modules/chat/utils/toolGrouping';

function createMockToolMessage(toolName: string, id: string): ChatMessage {
  return {
    id,
    type: 'assistant',
    isToolUse: true,
    toolName,
    content: '',
    timestamp: '2026-09-03T00:00:00.000Z',
  };
}

test('getNormalizedToolGroupKey normalizes Antigravity tool names to standard names', () => {
  assert.equal(getNormalizedToolGroupKey('run_command'), 'Bash');
  assert.equal(getNormalizedToolGroupKey('view_file'), 'Read');
  assert.equal(getNormalizedToolGroupKey('replace_file_content'), 'Edit');
  assert.equal(getNormalizedToolGroupKey('write_to_file'), 'Write');
  assert.equal(getNormalizedToolGroupKey('find_by_name'), 'Glob');
  assert.equal(getNormalizedToolGroupKey('grep_search'), 'Grep');
  assert.equal(getNormalizedToolGroupKey('list_dir'), 'LS');
  assert.equal(getNormalizedToolGroupKey('search_web'), 'WebSearch');
  assert.equal(getNormalizedToolGroupKey('read_url_content'), 'WebFetch');
  assert.equal(getNormalizedToolGroupKey('manage_task'), 'Task');
  assert.equal(getNormalizedToolGroupKey('manage_subagents'), 'Subagent');
  assert.equal(getNormalizedToolGroupKey('Bash'), 'Bash');
  assert.equal(getNormalizedToolGroupKey('Read'), 'Read');
  assert.equal(getNormalizedToolGroupKey('exec'), 'Bash');
  assert.equal(getNormalizedToolGroupKey('command_execution'), 'Bash');
  assert.equal(getNormalizedToolGroupKey('ApplyPatch'), 'Edit');
  assert.equal(getNormalizedToolGroupKey('update_plan'), 'Plan');
});

test('groupConsecutiveTools groups Codex exec and command_execution tools into a Bash group', () => {
  const messages: ChatMessage[] = [
    createMockToolMessage('exec', '1'),
    createMockToolMessage('command_execution', '2'),
    createMockToolMessage('Bash', '3'),
  ];

  const result = groupConsecutiveTools(messages);
  assert.equal(result.length, 1);
  assert.ok(isToolGroupItem(result[0]));
  assert.equal(result[0].toolName, 'Bash');
  assert.equal(result[0].messages.length, 3);
});

test('groupConsecutiveTools groups tools across empty or hidden thinking messages', () => {
  const emptyThinking: ChatMessage = {
    id: 'think-1',
    type: 'assistant',
    isThinking: true,
    content: '',
    timestamp: '2026-09-03T00:00:00.000Z',
  };
  const messages: ChatMessage[] = [
    createMockToolMessage('Bash', '1'),
    emptyThinking,
    createMockToolMessage('Bash', '2'),
  ];

  const result = groupConsecutiveTools(messages, true);
  assert.equal(result.length, 1);
  assert.ok(isToolGroupItem(result[0]));
  assert.equal(result[0].messages.length, 2);
});

test('groupConsecutiveTools groups consecutive run_command tools into a Bash group', () => {
  const messages: ChatMessage[] = [
    createMockToolMessage('run_command', '1'),
    createMockToolMessage('run_command', '2'),
    createMockToolMessage('run_command', '3'),
  ];

  const result = groupConsecutiveTools(messages);
  assert.equal(result.length, 1);
  assert.ok(isToolGroupItem(result[0]));
  assert.equal(result[0].toolName, 'Bash');
  assert.equal(result[0].messages.length, 3);
});

test('groupConsecutiveTools groups mixed Bash and run_command if consecutive', () => {
  const messages: ChatMessage[] = [
    createMockToolMessage('Bash', '1'),
    createMockToolMessage('run_command', '2'),
  ];

  const result = groupConsecutiveTools(messages);
  assert.equal(result.length, 1);
  assert.ok(isToolGroupItem(result[0]));
  assert.equal(result[0].toolName, 'Bash');
  assert.equal(result[0].messages.length, 2);
});

test('groupConsecutiveTools does not group single run_command message', () => {
  const messages: ChatMessage[] = [
    createMockToolMessage('run_command', '1'),
  ];

  const result = groupConsecutiveTools(messages);
  assert.equal(result.length, 1);
  assert.equal(isToolGroupItem(result[0]), false);
});

test('groupConsecutiveTools never folds bot_profile_propose calls (direct or Antigravity call_mcp_tool)', () => {
  const agyMessages: ChatMessage[] = [
    {
      ...createMockToolMessage('call_mcp_tool', '1'),
      toolInput: { ServerName: 'cloudcli-bot', ToolName: 'bot_state_get', Arguments: {} },
    },
    {
      ...createMockToolMessage('call_mcp_tool', '2'),
      toolInput: {
        ServerName: 'cloudcli-bot',
        ToolName: 'bot_profile_propose',
        Arguments: { soulPrompt: '你是巡检助手。', summary: '巡检草案' },
      },
    },
  ];

  const agyResult = groupConsecutiveTools(agyMessages);
  assert.equal(agyResult.length, 2);
  assert.equal(isToolGroupItem(agyResult[0]), false);
  assert.equal(isToolGroupItem(agyResult[1]), false);

  const regularMcpRun: ChatMessage[] = [
    {
      ...createMockToolMessage('call_mcp_tool', '3'),
      toolInput: { ServerName: 'cloudcli-bot', ToolName: 'bot_state_get', Arguments: {} },
    },
    {
      ...createMockToolMessage('call_mcp_tool', '4'),
      toolInput: { ServerName: 'cloudcli-bot', ToolName: 'bot_memory_recall', Arguments: {} },
    },
  ];

  const regularResult = groupConsecutiveTools(regularMcpRun);
  assert.equal(regularResult.length, 1);
  assert.equal(isToolGroupItem(regularResult[0]), true);

  const directProposals: ChatMessage[] = [
    createMockToolMessage('mcp__cloudcli-bot__bot_profile_propose', '5'),
    createMockToolMessage('mcp__cloudcli-bot__bot_profile_propose', '6'),
  ];

  const directResult = groupConsecutiveTools(directProposals);
  assert.equal(directResult.length, 2);
  assert.equal(isToolGroupItem(directResult[0]), false);
  assert.equal(isToolGroupItem(directResult[1]), false);
});

test('task receipts are standalone for direct and wrapped calls', () => {
  const rows = [
    createMockToolMessage('mcp__cloudcli-scheduled-tasks__create_scheduled_task', '1'),
    createMockToolMessage('mcp__cloudcli-scheduled-tasks__create_scheduled_task', '2'),
    ...['3', '4'].map(id => ({
      ...createMockToolMessage('call_mcp_tool', id),
      toolInput: { ServerName: 'cloudcli-scheduled-tasks', ToolName: 'create_scheduled_task', Arguments: {} },
    })),
  ];
  assert.deepEqual(groupConsecutiveTools(rows), rows);
});
