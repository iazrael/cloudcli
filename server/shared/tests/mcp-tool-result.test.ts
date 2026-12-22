import assert from 'node:assert/strict';
import test from 'node:test';

import { isAutoApprovedManagedMcpTool, isMcpToolName, normalizeMcpToolResult } from '@/shared/utils.js';

test('normalizeMcpToolResult unwraps Codex CallToolResult with structuredContent and lifts nested isError', () => {
  const proposal = {
    status: 'proposed',
    botId: 'bot-release',
    botName: '发布检查',
    soulPrompt: 'Codex L0',
    summary: '• Codex 提案',
    suggestedGoals: ['核对发布'],
    suggestedWakeupNote: '',
  };

  const unwrapped = normalizeMcpToolResult({
    content: [{ type: 'text', text: JSON.stringify(proposal) }],
    structuredContent: proposal,
  });

  assert.equal(unwrapped.isError, false);
  assert.equal(unwrapped.content, JSON.stringify(proposal));
  assert.deepEqual(unwrapped.toolUseResult, proposal);

  // Nested isError inside an MCP envelope must surface even when the outer transport reported isError=false.
  const nestedErr = normalizeMcpToolResult(
    JSON.stringify({
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'Bot working_state_json exceeds 2048 bytes (2220 bytes).',
          code: 'BOT_WORKING_STATE_TOO_LARGE',
        }),
      }],
    }),
    { isError: false },
  );

  assert.equal(nestedErr.isError, true);
  assert.equal(
    nestedErr.content,
    JSON.stringify({
      error: 'Bot working_state_json exceeds 2048 bytes (2220 bytes).',
      code: 'BOT_WORKING_STATE_TOO_LARGE',
    }),
  );
  assert.deepEqual(nestedErr.toolUseResult, {
    error: 'Bot working_state_json exceeds 2048 bytes (2220 bytes).',
    code: 'BOT_WORKING_STATE_TOO_LARGE',
  });
});

test('normalizeMcpToolResult preserves non-text blocks and unsafe JSON number precision losslessly', () => {
  const withImage = {
    content: [
      { type: 'text', text: 'kept' },
      { type: 'image', uri: 'file:///tmp/inline-abc.png' },
    ],
  };
  const imageResult = normalizeMcpToolResult(withImage);
  assert.equal(imageResult.isError, false);
  assert.equal(imageResult.content, JSON.stringify(withImage));

  const unsafeInt = {
    content: [{ type: 'text', text: '{"id":9007199254740993}' }],
    structured_content: { id: 9007199254740992 },
  };
  const unsafeResult = normalizeMcpToolResult(unsafeInt);
  assert.equal(unsafeResult.content, JSON.stringify(unsafeInt));
  assert.deepEqual(unsafeResult.toolUseResult, { id: 9007199254740992 });
});

test('normalizeMcpToolResult unwraps flat MCP text arrays and is idempotent', () => {
  const flat = JSON.stringify([
    { type: 'text', text: 'line one' },
    { type: 'text', text: 'line two' },
  ]);
  const once = normalizeMcpToolResult(flat);
  assert.equal(once.content, 'line one\nline two');
  assert.equal(once.isError, false);
  assert.equal(once.toolUseResult, undefined);

  const twice = normalizeMcpToolResult(once.content, {
    isError: once.isError,
    existingToolUseResult: once.toolUseResult,
  });
  assert.deepEqual(twice, once);
  assert.equal(isMcpToolName('mcp__cloudcli-bot__bot_profile_propose'), true);
  assert.equal(isMcpToolName('bot_profile_propose'), true);
  assert.equal(isMcpToolName('call_mcp_tool'), true);
  assert.equal(isMcpToolName('Bash'), false);
});

test('isAutoApprovedManagedMcpTool matches CloudCLI managed MCP servers and rejects external tools', () => {
  // Claude / ZCode `mcp__<server>__<tool>` naming
  assert.equal(isAutoApprovedManagedMcpTool('mcp__cloudcli-bot__bot_state_get'), true);
  assert.equal(isAutoApprovedManagedMcpTool('mcp__cloudcli-execution__task_dispatch'), true);
  assert.equal(isAutoApprovedManagedMcpTool('mcp__cloudcli-scheduled-tasks__create_scheduled_task'), true);
  assert.equal(isAutoApprovedManagedMcpTool('mcp__other-server__bot_state_get'), false);

  // Antigravity `call_mcp_tool` wrapper
  assert.equal(isAutoApprovedManagedMcpTool('call_mcp_tool', { ServerName: 'cloudcli-bot', ToolName: 'bot_state_get', Arguments: {} }), true);
  assert.equal(isAutoApprovedManagedMcpTool('call_mcp_tool', { ServerName: 'cloudcli-execution', ToolName: 'task_list' }), true);
  assert.equal(isAutoApprovedManagedMcpTool('call_mcp_tool', { serverName: 'cloudcli-scheduled-tasks', toolName: 'list_scheduled_tasks' }), true);
  assert.equal(isAutoApprovedManagedMcpTool('call_mcp_tool', { ServerName: 'github', ToolName: 'create_issue' }), false);
  assert.equal(isAutoApprovedManagedMcpTool('call_mcp_tool', null), false);

  // Bare built-in bot tool names and non-managed tools
  assert.equal(isAutoApprovedManagedMcpTool('bot_state_get'), true);
  assert.equal(isAutoApprovedManagedMcpTool('Bash', { command: 'rm -rf /' }), false);
  assert.equal(isAutoApprovedManagedMcpTool('', {}), false);
  assert.equal(isAutoApprovedManagedMcpTool(undefined), false);
});
