import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { i18n, initI18n, switchLanguage } from '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import {
  isBotProfileProposalTool,
  resolveMcpToolPresentation,
  unwrapBotProfileProposalInput,
  summarizeManagedMcpToolInput,
} from '@/modules/chat/tools/configs/managedMcpTools';
import { formatToolDisplayName } from '@/modules/chat/tools/configs/toolConfigs';
import { BotProposalActionsContext } from '@/modules/chat/context/BotProposalActionsContext';
import { ToolRenderer } from '@/modules/chat/tools/ToolRenderer';

await initI18n();

afterEach(async () => {
  await switchLanguage('en');
});

describe('managedMcpTools presentation & PermissionRequestsBanner', () => {
  it('uses the same Antigravity wrapper for Bot proposal detection and arguments', () => {
    const input = { toolName: 'bot_profile_propose', serverName: 'cloudcli-bot', arguments: '{"name":"Demo"}' };
    expect(isBotProfileProposalTool('call_mcp_tool', input)).toBe(true);
    expect(unwrapBotProfileProposalInput('call_mcp_tool', input)).toEqual({ name: 'Demo' });
    expect(isBotProfileProposalTool('call_mcp_tool', { ...input, serverName: 'other' })).toBe(false);
    expect(unwrapBotProfileProposalInput('call_mcp_tool', 'broken')).toBe('broken');
  });

  it('maps managed MCP tools across all 4 servers to localized readable titles, descriptions, and semantic summaries', async () => {
    await switchLanguage('zh-CN');
    const t = i18n.t.bind(i18n);

    const botRetain = resolveMcpToolPresentation(
      'mcp__cloudcli-bot__bot_memory_retain',
      { tier: 'semantic', category: 'preference', content: '移动端优先通过对话生成配置' },
      t,
    );
    expect(botRetain.isManaged).toBe(true);
    expect(botRetain.serverLabel).toBe('Bot 记忆');
    expect(botRetain.title).toBe('写入 Bot 记忆');
    expect(botRetain.description).toContain('长期记忆账本');
    expect(botRetain.inputSummary).toBe('[偏好] 移动端优先通过对话生成配置');

    const botInvalidate = resolveMcpToolPresentation(
      'mcp__cloudcli-bot__bot_memory_invalidate',
      { targetRecordId: 'rec-outdated-001' },
      t,
    );
    expect(botInvalidate.isManaged).toBe(true);
    expect(botInvalidate.serverLabel).toBe('Bot 记忆');
    expect(botInvalidate.title).toBe('作废 Bot 记忆');
    expect(botInvalidate.inputSummary).toBe('rec-outdated-001');

    expect(formatToolDisplayName('mcp__cloudcli-execution__task_ack', t)).toBe('确认任务结果');
    expect(formatToolDisplayName('mcp__cloudcli-execution__task_dispatch', t)).toBe('派发编排任务');
    expect(formatToolDisplayName('mcp__cloudcli-scheduled-tasks__create_scheduled_task', t)).toBe('创建定时任务');
    expect(formatToolDisplayName('mcp__cloudcli-browser__browser_navigate', t)).toBe('打开网页');

    // Unknown third-party MCP tools keep their tool segment in formatToolDisplayName
    // while resolveMcpToolPresentation humanizes them cleanly for permission cards.
    expect(formatToolDisplayName('mcp__github__create_issue', t)).toBe('create_issue');
    const thirdParty = resolveMcpToolPresentation('mcp__github__create_issue', { title: 'Bug' }, t);
    expect(thirdParty.isMcp).toBe(true);
    expect(thirdParty.isManaged).toBe(false);
    expect(thirdParty.serverLabel).toBe('github');
    expect(thirdParty.title).toBe('Create issue');
  });

  it('summarizes bot workbench, batch dispatch, schedule, and browser inputs without falling back to raw key names', () => {
    expect(
      summarizeManagedMcpToolInput('mcp__cloudcli-bot__bot_state_patch', {
        activeGoals: ['A', 'B'],
        blockers: ['CI'],
      }),
    ).toBe('2 goals · 1 blockers');

    expect(
      summarizeManagedMcpToolInput('mcp__cloudcli-execution__task_dispatch', {
        tasks: [{ prompt: 'one' }, { prompt: 'two' }],
      }),
    ).toBe('2 tasks in batch');

    expect(
      summarizeManagedMcpToolInput('mcp__cloudcli-scheduled-tasks__create_scheduled_task', {
        name: 'Morning check',
        cron: '0 9 * * *',
      }),
    ).toBe('Morning check · 0 9 * * *');

    expect(
      summarizeManagedMcpToolInput('mcp__cloudcli-browser__browser_navigate', {
        url: 'https://example.com/docs',
      }),
    ).toBe('https://example.com/docs');
  });

  it('renders readable title, description, and input summary on PermissionRequestsBanner in Chinese locale', async () => {
    await switchLanguage('zh-CN');

    const request: PendingPermissionRequest = {
      requestId: 'perm-bot-1',
      toolName: 'mcp__cloudcli-bot__bot_memory_retain',
      input: {
        tier: 'semantic',
        category: 'decision',
        content: '交互式回合权限跟随输入框档位',
      },
      context: {},
      sessionId: 'sess-1',
      receivedAt: new Date('2026-12-22T00:00:00Z'),
    };

    render(
      <PermissionRequestsBanner
        provider="zcode"
        providerLabel="ZCode"
        pendingPermissionRequests={[request]}
        handlePermissionDecision={vi.fn()}
        handleGrantToolPermission={vi.fn()}
      />,
    );

    expect(screen.getByText('需要确认操作')).toBeTruthy();
    expect(screen.getByText('写入 Bot 记忆')).toBeTruthy();
    expect(screen.getByText('Bot 记忆')).toBeTruthy();
    expect(screen.getByText('[决策] 交互式回合权限跟随输入框档位')).toBeTruthy();
    expect(screen.getByText('允许一次')).toBeTruthy();
    expect(screen.getByText('拒绝')).toBeTruthy();
    // Raw tool id stays inside expandable details for diagnostics.
    expect(screen.getByText('mcp__cloudcli-bot__bot_memory_retain')).toBeTruthy();
  });

  it('renders managed MCP tool title and semantic summary inside ToolRenderer', async () => {
    await switchLanguage('zh-CN');

    render(
      <ToolRenderer
        toolName="mcp__cloudcli-bot__bot_memory_retain"
        toolInput={{
          tier: 'episodic',
          category: 'observation',
          content: '测试通过后记录结论',
        }}
        mode="input"
      />,
    );

    expect(screen.getByText('写入 Bot 记忆')).toBeTruthy();
    expect(screen.getByText('[观察] 测试通过后记录结论')).toBeTruthy();
  });

  it('renders bot_profile_propose inside ToolRenderer as an interactive proposal card', async () => {
    await switchLanguage('zh-CN');

    render(
      <ToolRenderer
        toolName="mcp__cloudcli-bot__bot_profile_propose"
        toolInput={{
          soulPrompt: '你是巡检助手。',
          summary: '负责每日构建与测试巡检',
          suggestedGoals: ['核对测试覆盖率'],
        }}
        toolResult={{
          content: JSON.stringify({
            status: 'proposed',
            botId: 'bot-patrol',
            botName: '巡检助手',
            soulPrompt: '你是巡检助手。',
            summary: '负责每日构建与测试巡检',
            suggestedGoals: ['核对测试覆盖率'],
            suggestedWakeupNote: '',
          }),
        }}
        mode="input"
      />,
    );

    expect(screen.getByTestId('bot-profile-proposal-card')).toBeTruthy();
    expect(screen.getByText('巡检助手 · 人设与守则草案')).toBeTruthy();
    expect(screen.getByText('负责每日构建与测试巡检')).toBeTruthy();
    expect(screen.getByRole('button', { name: '应用此人设' })).toBeTruthy();
  });

  it('renders archived tool evidence without a live Apply action even with a Bot id in the payload', () => {
    render(
      <BotProposalActionsContext.Provider value={{ activeBotId: null, readOnly: true }}>
        <ToolRenderer toolName="mcp__cloudcli-bot__bot_profile_propose" mode="input"
          toolInput={{ summary: 'Historical proposal' }}
          toolResult={{ content: JSON.stringify({ status: 'proposed', botId: 'archived-bot', soulPrompt: 'archived' }) }}
        />
      </BotProposalActionsContext.Provider>,
    );
    expect(screen.queryByTestId('bot-profile-proposal-card')).toBeNull();
  });

  it('renders Antigravity call_mcp_tool bot_profile_propose wrapper as an interactive proposal card', async () => {
    await switchLanguage('zh-CN');

    render(
      <ToolRenderer
        toolName="call_mcp_tool"
        toolInput={{
          ServerName: 'cloudcli-bot',
          ToolName: 'bot_profile_propose',
          Arguments: {
            soulPrompt: '你是项目巡检与跟进助手。',
            summary: '只读巡检阻塞项与定时任务',
            suggestedGoals: ['跟踪构建状态'],
          },
        }}
        toolResult={{
          content: JSON.stringify({
            status: 'proposed',
            proposalId: 'prop-agy-1',
            botId: 'bot-afei',
            botName: '阿菲',
            soulPrompt: '你是项目巡检与跟进助手。',
            summary: '只读巡检阻塞项与定时任务',
            suggestedGoals: ['跟踪构建状态'],
            suggestedWakeupNote: '',
          }),
        }}
        mode="input"
      />,
    );

    expect(screen.getByTestId('bot-profile-proposal-card')).toBeTruthy();
    expect(screen.getByText('阿菲 · 人设与守则草案')).toBeTruthy();
    expect(screen.getByText('只读巡检阻塞项与定时任务')).toBeTruthy();
    expect(screen.getByRole('button', { name: '应用此人设' })).toBeTruthy();
  });

  it('does not render non-proposal or foreign-server call_mcp_tool calls as proposal cards', async () => {
    await switchLanguage('zh-CN');

    const { rerender } = render(
      <ToolRenderer
        toolName="call_mcp_tool"
        toolInput={{
          ServerName: 'cloudcli-bot',
          ToolName: 'bot_state_get',
          Arguments: {},
        }}
        mode="input"
      />,
    );

    expect(screen.queryByTestId('bot-profile-proposal-card')).toBeNull();

    rerender(
      <ToolRenderer
        toolName="call_mcp_tool"
        toolInput={{
          ServerName: 'third-party-server',
          ToolName: 'bot_profile_propose',
          Arguments: { soulPrompt: 'x', summary: 'y' },
        }}
        mode="input"
      />,
    );

    expect(screen.queryByTestId('bot-profile-proposal-card')).toBeNull();
  });

  it('resolves Antigravity call_mcp_tool wrappers for managed and third-party MCP tools', async () => {
    await switchLanguage('zh-CN');
    const t = i18n.t.bind(i18n);

    const managed = resolveMcpToolPresentation(
      'call_mcp_tool',
      {
        ServerName: 'cloudcli-scheduled-tasks',
        ToolName: 'list_scheduled_tasks',
        Arguments: { enabledOnly: true },
      },
      t,
    );
    expect(managed.isMcp).toBe(true);
    expect(managed.isManaged).toBe(true);
    expect(managed.title).toBe('查看定时任务');
    expect(managed.rawToolName).toBe('cloudcli-scheduled-tasks/list_scheduled_tasks');

    const managedWithSummary = resolveMcpToolPresentation(
      'call_mcp_tool',
      {
        ServerName: 'cloudcli-bot',
        ToolName: 'bot_memory_retain',
        Arguments: { category: 'observation', content: '定时巡检完成' },
      },
      t,
    );
    expect(managedWithSummary.title).toBe('写入 Bot 记忆');
    expect(managedWithSummary.inputSummary).toBe('[观察] 定时巡检完成');

    const managedReadDoc = resolveMcpToolPresentation(
      'call_mcp_tool',
      {
        ServerName: 'cloudcli-bot',
        ToolName: 'bot_memory_read',
        Arguments: { uri: 'qmd://nexus-kb/concepts/AgentMemorySystem.md', fromLine: 40 },
      },
      t,
    );
    expect(managedReadDoc.isMcp).toBe(true);
    expect(managedReadDoc.isManaged).toBe(true);
    expect(managedReadDoc.title).toBe('读取外部知识库文档');
    expect(managedReadDoc.inputSummary).toBe('qmd://nexus-kb/concepts/AgentMemorySystem.md (L40+)');

    const thirdParty = resolveMcpToolPresentation(
      'call_mcp_tool',
      {
        ServerName: 'github',
        ToolName: 'create_issue',
        Arguments: { title: 'Bug report' },
      },
      t,
    );
    expect(thirdParty.isMcp).toBe(true);
    expect(thirdParty.isManaged).toBe(false);
    expect(thirdParty.serverLabel).toBe('github');
    expect(thirdParty.title).toBe('Create issue');
  });

  it('renders Antigravity call_mcp_tool as a collapsible card showing arguments and output', async () => {
    await switchLanguage('zh-CN');

    const { rerender } = render(
      <ToolRenderer
        toolName="call_mcp_tool"
        toolInput={{
          ServerName: 'cloudcli-scheduled-tasks',
          ToolName: 'list_scheduled_tasks',
          Arguments: { enabledOnly: true },
        }}
        toolResult={{
          content: JSON.stringify({ tasks: [{ id: 'task-1', name: '每日巡检' }] }),
          isError: false,
        }}
        mode="input"
      />,
    );

    expect(screen.getByText('查看定时任务')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText(/"enabledOnly": true/)).toBeTruthy();
    expect(screen.getByText(/每日巡检/)).toBeTruthy();

    rerender(
      <ToolRenderer
        toolName="call_mcp_tool"
        toolInput={{
          ServerName: 'github',
          ToolName: 'create_issue',
          Arguments: { title: 'Fix MCP viewer' },
        }}
        toolResult={{
          content: 'Issue #42 created',
          isError: false,
        }}
        mode="input"
      />,
    );

    expect(screen.getByText('create_issue')).toBeTruthy();
    expect(screen.getByText('Fix MCP viewer')).toBeTruthy();
    expect(screen.getByText(/Issue #42 created/)).toBeTruthy();
  });
});

it('renders a scheduled task receipt with the original schedule and expandable prompt', async () => {
  await switchLanguage('zh-CN');
  render(<ToolRenderer mode="input" toolName="mcp__cloudcli-scheduled-tasks__create_scheduled_task"
    toolInput={{ name: '巡检' }} toolResult={{ content: JSON.stringify({ task: {
      id: 'task-1', name: '巡检', cronExpression: '0 9 * * 1', timezone: 'Asia/Singapore', prompt: '检查上周记录',
    } }) }} />);
  expect(screen.getByText('已创建')).toBeTruthy();
  expect(screen.getByText(/每周一 09:00 · Asia\/Singapore/)).toBeTruthy();
  fireEvent.click(screen.getByText('巡检'));
  expect(screen.getByText('巡检').closest('details')?.open).toBe(true);
  expect(screen.getByText('检查上周记录')).toBeTruthy();
});

it('shows a failed wrapped task creation without claiming success', async () => {
  await switchLanguage('zh-CN');
  render(<ToolRenderer mode="input" toolName="call_mcp_tool"
    toolInput={{ ServerName: 'cloudcli-scheduled-tasks', ToolName: 'create_scheduled_task', Arguments: {} }}
    toolResult={{ isError: true, content: 'bad schedule' }} />);
  expect(screen.getByText('创建失败')).toBeTruthy();
  expect(screen.getByText('bad schedule')).toBeTruthy();
  expect(screen.queryByText('已创建')).toBeNull();
});

it('opens task management from a one-off receipt and keeps its original timezone', async () => {
  await switchLanguage('zh-CN');
  const onViewTasks = vi.fn();
  render(
    <BotProposalActionsContext.Provider value={{ activeBotId: 'a', onViewTasks }}>
      <ToolRenderer mode="input" toolName="create_scheduled_task" toolInput={{}}
        toolResult={{ toolUseResult: { task: {
          id: 'once', name: '仅运行一次', runAt: '2026-12-25T01:00:00Z', timezone: 'Asia/Singapore',
        } } }} />
    </BotProposalActionsContext.Provider>,
  );
  fireEvent.click(screen.getByText('仅运行一次'));
  expect(screen.getByText(/仅一次.*09:00.*Asia\/Singapore/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查看任务' }));
  expect(onViewTasks).toHaveBeenCalledOnce();
});
