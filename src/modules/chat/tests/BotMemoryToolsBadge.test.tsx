import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { initI18n, switchLanguage } from '@/modules/i18n';
import type { ChatMessage } from '@/shared/types';
import { BotReplyAvatarHeader } from '@/modules/chat/transcript/BotMemoryToolsBadge';
import {
  buildTurnBotMemoryBadges,
  parseBotMemoryToolEntry,
} from '@/modules/chat/utils/botMemoryToolBadge';
import type { MessageListItem } from '@/modules/chat/utils/toolGrouping';

await initI18n();

afterEach(async () => {
  await switchLanguage('en');
});

function makeMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    type: 'assistant',
    content: '',
    timestamp: '2026-12-24T02:00:00.000Z',
    ...overrides,
  };
}

describe('botMemoryToolBadge aggregation & parsing', () => {
  it('parses read-only cloudcli-bot tools across direct, namespaced, and Antigravity wrappers while ignoring writes', () => {
    const recallMsg = makeMessage({
      isToolUse: true,
      toolId: 't-recall',
      toolName: 'call_mcp_tool',
      toolInput: {
        ServerName: 'cloudcli-bot',
        ToolName: 'bot_memory_recall',
        Arguments: { query: 'OpenClaw Hermes' },
      },
      toolResult: {
        content: JSON.stringify({
          hits: [
            {
              content: '[Agent 记忆系统架构] OpenClaw 插件槽位式 vs Hermes 三层可编排式',
              evidenceNote: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
              score: 0.7782,
              category: 'experience',
            },
          ],
        }),
      },
    });
    const recallEntry = parseBotMemoryToolEntry(recallMsg);
    expect(recallEntry).toEqual({
      id: 't-recall',
      tool: 'bot_memory_recall',
      status: 'done',
      query: 'OpenClaw Hermes',
      hits: [
        {
          content: '[Agent 记忆系统架构] OpenClaw 插件槽位式 vs Hermes 三层可编排式',
          source: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
          score: 0.7782,
          category: 'experience',
        },
      ],
    });

    const readMsg = makeMessage({
      isToolUse: true,
      toolId: 't-read',
      toolName: 'mcp__cloudcli-bot__bot_memory_read',
      toolInput: { uri: 'qmd://nexus-kb/concepts/LCMMemory.md', fromLine: 1 },
      toolResult: {
        content: JSON.stringify({
          found: true,
          uri: 'qmd://nexus-kb/concepts/LCMMemory.md',
          title: 'LCM Memory',
          fromLine: 1,
          returnedLines: 25,
          truncated: false,
          content: 'Lossless-claw DAG compression overview.',
        }),
      },
    });
    const readEntry = parseBotMemoryToolEntry(readMsg);
    expect(readEntry).toMatchObject({
      id: 't-read',
      tool: 'bot_memory_read',
      status: 'done',
      uri: 'qmd://nexus-kb/concepts/LCMMemory.md',
      title: 'LCM Memory',
      found: true,
      fromLine: 1,
      returnedLines: 25,
      truncated: false,
      documentContent: 'Lossless-claw DAG compression overview.',
    });

    const stateMsg = makeMessage({
      isToolUse: true,
      toolId: 't-state',
      toolName: 'bot_state_get',
      toolInput: {},
      toolResult: {
        toolUseResult: {
          workingState: {
            activeGoals: ['完成知识库联调'],
            blockers: ['无'],
            nextWakeupNote: '复核 QMD 延迟',
          },
          totalActiveMemories: 6,
        },
      },
    });
    const stateEntry = parseBotMemoryToolEntry(stateMsg);
    expect(stateEntry).toMatchObject({
      id: 't-state',
      tool: 'bot_state_get',
      status: 'done',
      activeGoals: ['完成知识库联调'],
      blockers: ['无'],
      nextWakeupNote: '复核 QMD 延迟',
      totalActiveMemories: 6,
    });

    // Write tool & foreign MCP tool must be ignored.
    expect(
      parseBotMemoryToolEntry(
        makeMessage({
          isToolUse: true,
          toolName: 'mcp__cloudcli-bot__bot_memory_retain',
          toolInput: { content: 'save me' },
        }),
      ),
    ).toBeNull();
    expect(
      parseBotMemoryToolEntry(
        makeMessage({
          isToolUse: true,
          toolName: 'call_mcp_tool',
          toolInput: { ServerName: 'github', ToolName: 'bot_memory_recall', Arguments: {} },
        }),
      ),
    ).toBeNull();
  });

  it('aggregates read-only lookups per turn onto the first row rendering the Bot avatar header', () => {
    const items: MessageListItem[] = [
      makeMessage({ type: 'user', content: '第一问' }),
      makeMessage({ type: 'assistant', content: '我先查一下知识库。' }),
      {
        _isGroup: true,
        toolName: 'call_mcp_tool',
        timestamp: '2026-12-24T02:00:01.000Z',
        preview: 'ProgressiveTokenDisclosure',
        messages: [
          makeMessage({
            isToolUse: true,
            toolId: 'g-1',
            toolName: 'call_mcp_tool',
            toolInput: {
              ServerName: 'cloudcli-bot',
              ToolName: 'bot_memory_recall',
              Arguments: { query: 'ProgressiveTokenDisclosure' },
            },
            toolResult: { content: JSON.stringify({ hits: [] }) },
          }),
          makeMessage({
            isToolUse: true,
            toolId: 'g-2',
            toolName: 'call_mcp_tool',
            toolInput: {
              ServerName: 'cloudcli-bot',
              ToolName: 'bot_memory_read',
              Arguments: { uri: 'qmd://nexus-kb/concepts/ProgressiveTokenDisclosure.md' },
            },
            toolResult: {
              content: JSON.stringify({
                found: true,
                uri: 'qmd://nexus-kb/concepts/ProgressiveTokenDisclosure.md',
                content: '渐进式披露正文',
                fromLine: 1,
                returnedLines: 10,
                truncated: false,
              }),
            },
          }),
        ],
      },
      makeMessage({ type: 'assistant', content: '整理结果如下。' }),
      makeMessage({ type: 'user', content: '第二问' }),
      makeMessage({ type: 'assistant', content: '不需要查记忆的直接回答。' }),
    ];

    const badges = buildTurnBotMemoryBadges(items);
    expect(badges.size).toBe(1);
    const turn1 = badges.get(1);
    expect(turn1).toHaveLength(2);
    expect(turn1?.map((e) => e.tool)).toEqual(['bot_memory_recall', 'bot_memory_read']);
    expect(badges.has(5)).toBe(false);
  });
});

describe('BotReplyAvatarHeader', () => {
  it('renders no badge when memoryEntries is empty and toggles details when present', async () => {
    await switchLanguage('zh-CN');

    const { rerender } = render(
      <BotReplyAvatarHeader
        avatar={<span data-testid="avatar">A</span>}
        label="Antigravity"
      />,
    );
    expect(screen.getByText('Antigravity')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();

    rerender(
      <BotReplyAvatarHeader
        avatar={<span data-testid="avatar">A</span>}
        label="Antigravity"
        memoryEntries={[
          {
            id: 'e1',
            tool: 'bot_memory_recall',
            status: 'done',
            query: 'OpenClaw Hermes',
            hits: [
              {
                content: 'OpenClaw 插件槽位式 vs Hermes 三层可编排式',
                source: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
                score: 0.78,
              },
            ],
          },
          {
            id: 'e2',
            tool: 'bot_memory_read',
            status: 'done',
            uri: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
            title: 'Agent 记忆系统架构',
            found: true,
            fromLine: 1,
            returnedLines: 40,
            truncated: true,
            documentContent: '## 定义\n两种代表性架构。',
          },
        ]}
      />,
    );

    const trigger = screen.getByRole('button', { name: /查阅记忆 · 2/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/两种代表性架构/)).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/OpenClaw 插件槽位式 vs Hermes 三层可编排式/)).toBeTruthy();
    expect(screen.getByText(/两种代表性架构/)).toBeTruthy();
    expect(screen.getByText('L1–L40+')).toBeTruthy();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/两种代表性架构/)).toBeNull();
  });

  it('uses native details in export mode', async () => {
    await switchLanguage('en');

    const { container } = render(
      <BotReplyAvatarHeader
        avatar={<span>A</span>}
        label="Claude"
        isExporting
        memoryEntries={[
          {
            id: 'e1',
            tool: 'bot_memory_read',
            status: 'done',
            uri: 'qmd://nexus-kb/concepts/LCMMemory.md',
            found: true,
            documentContent: 'Exported doc body',
          },
        ]}
      />,
    );

    expect(container.querySelector('details')).toBeTruthy();
    expect(screen.getByText('Exported doc body')).toBeTruthy();
  });
});
