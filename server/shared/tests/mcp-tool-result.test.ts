import assert from 'node:assert/strict';
import test from 'node:test';

import {
  codexThreadItemToRows,
  readCodexAppServerItem,
  readCodexRolloutItem,
} from '@/modules/providers/list/codex/codex-thread-items.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { isMcpToolName, normalizeMcpToolResult } from '@/shared/mcp-tool-result.js';
import type { NormalizedMessage } from '@/shared/types.js';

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
});

test('Codex rollout & app-server mcp_tool_call items unwrap proposals and nested errors into tool_result rows', () => {
  const proposal = {
    status: 'proposed',
    botId: 'bot-1',
    botName: '阿菲',
    soulPrompt: 'L0',
    summary: '摘要',
    suggestedGoals: [],
    suggestedWakeupNote: '',
  };

  const liveItem = readCodexAppServerItem({
    id: 'mcp-1',
    type: 'mcpToolCall',
    server: 'cloudcli-bot',
    tool: 'bot_profile_propose',
    arguments: { soulPrompt: 'L0', summary: '摘要' },
    status: 'completed',
    result: {
      content: [{ type: 'text', text: JSON.stringify(proposal) }],
      structuredContent: proposal,
    },
  });
  assert.ok(liveItem && liveItem.kind === 'mcp_tool_call');
  assert.equal(liveItem.isError, false);
  assert.deepEqual(liveItem.toolUseResult, proposal);

  const liveRows = codexThreadItemToRows(liveItem, '2026-12-22T05:00:00.000Z');
  assert.equal(liveRows[1]?.type, 'tool_result');
  assert.equal(liveRows[1]?.isError, false);
  assert.deepEqual(liveRows[1]?.toolUseResult, proposal);

  const rolloutErrItem = readCodexRolloutItem({
    id: 'mcp-2',
    type: 'McpToolCall',
    server: 'cloudcli-bot',
    tool: 'bot_profile_propose',
    arguments: { soulPrompt: 'L0', summary: '摘要' },
    status: 'completed',
    result: {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'too large', code: 'BOT_WORKING_STATE_TOO_LARGE' }) }],
    },
  });
  assert.ok(rolloutErrItem && rolloutErrItem.kind === 'mcp_tool_call');
  assert.equal(rolloutErrItem.isError, true);
  assert.deepEqual(rolloutErrItem.toolUseResult, { error: 'too large', code: 'BOT_WORKING_STATE_TOO_LARGE' });
});

test('ChatSessionWriter unwraps live standalone MCP tool_result frames uniformly across providers', () => {
  const emitted: NormalizedMessage[] = [];
  const writer = new ChatSessionWriter({
    connection: null,
    userId: 1,
    provider: 'zcode',
    providerSessionId: 'native-1',
    onProviderSessionId: () => undefined,
    decorateOutboundEvent: (msg) => {
      emitted.push(msg);
      return msg;
    },
  });

  writer.send({
    id: 'call-1',
    sessionId: 'sess-1',
    timestamp: '2026-12-22T05:00:00.000Z',
    provider: 'zcode',
    kind: 'tool_use',
    toolName: 'mcp__cloudcli-bot__bot_profile_propose',
    toolId: 'call-1',
    toolInput: { soulPrompt: 'L0', summary: '摘要' },
  });

  writer.send({
    id: 'call-1_result',
    sessionId: 'sess-1',
    timestamp: '2026-12-22T05:00:01.000Z',
    provider: 'zcode',
    kind: 'tool_result',
    toolId: 'call-1',
    content: JSON.stringify({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'rejected by server', code: 'VALIDATION_ERROR' }) }],
    }),
    isError: false,
  });

  const resultFrame = emitted.find((m) => m.kind === 'tool_result');
  assert.ok(resultFrame);
  assert.equal(resultFrame.isError, true);
  assert.deepEqual(resultFrame.toolUseResult, { error: 'rejected by server', code: 'VALIDATION_ERROR' });
  assert.equal(isMcpToolName('mcp__cloudcli-bot__bot_profile_propose'), true);
  assert.equal(isMcpToolName('bot_profile_propose'), true);
  assert.equal(isMcpToolName('Bash'), false);
});
