import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { AUTH_ACCOUNT_CHANGED_EVENT, BOT_WORKING_STATE_MAX_BYTES } from '@/shared/constants';
import { clearBotsListCache } from '@/shared/hooks/useBotsList';
import { clearProviderModelCatalogCache } from '@/shared/hooks/useProviderModelCatalog';
import type { BotAgendaBoard, BotMemoryInspectRecord, BotSummary, Project } from '@/shared/types';
import { i18n, initI18n, switchLanguage } from '@/modules/i18n';
import { BotBootstrapEmptyState } from '@/modules/bots/BotBootstrapEmptyState';
import { BotDeleteConfirmDialog } from '@/modules/bots/BotDeleteConfirmDialog';
import { BotFormModal } from '@/modules/bots/BotFormModal';
import { BotMemoryPanel } from '@/modules/bots/BotMemoryPanel';
import { BotProfileProposalCard } from '@/modules/bots/BotProfileProposalCard';
import { BotSessionBar } from '@/modules/bots/BotSessionBar';
import { ProjectDeleteBotsWarning } from '@/modules/bots/ProjectDeleteBotsWarning';
import { SidebarBotsList } from '@/modules/bots/SidebarBotsList';
import { measureWorkingStateBytes } from '@/modules/bots/utils/workingStateBytes';

await initI18n();

// cmdk relies on ResizeObserver and scrollIntoView when rendering searchable pickers under jsdom.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const SAMPLE_PROJECT: Project = {
  projectId: 'proj-cloudcli',
  displayName: 'cloudcli',
  fullPath: '/workspaces/cloudcli',
  path: '/workspaces/cloudcli',
  sessions: [
    {
      id: 'sess-bot-1',
      summary: 'PR #86 审批校验',
      provider: 'claude',
      __provider: 'claude',
      __projectId: 'proj-cloudcli',
      botId: 'bot-release',
    },
  ],
};

const SAMPLE_BOT: BotSummary = {
  botId: 'bot-release',
  projectPath: '/workspaces/cloudcli',
  slug: 'release-check',
  name: '发布检查',
  avatar: null,
  status: 'active',
  defaultProvider: 'claude',
  defaultModel: 'claude-sonnet-4',
  defaultEffort: 'high',
  permissionMode: 'default',
  soulPrompt: '负责发布前回归检查。',
  workingState: {
    activeGoals: ['核对发版前迁移脚本'],
    blockers: [],
    nextWakeupNote: '明日 9 点巡检',
  },
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  scheduledJobCount: 2,
  enabledScheduledJobCount: 1,
  activeSessionCount: 1,
  latestSessionId: 'sess-bot-1',
};

const SAMPLE_MEMORY: BotMemoryInspectRecord = {
  recordId: 'mem-1',
  tier: 'semantic',
  category: 'decision',
  content: '优先校验数据库增量迁移回滚',
  tags: ['release', 'db'],
  importance: 5,
  sourceSessionId: 'sess-bot-1',
  whenCondition: '变更 schema 时',
  evidenceNote: 'PR #86',
  recordedAtMs: Date.UTC(2026, 11, 21, 10, 0, 0),
  invalidated: false,
};

const SAMPLE_AGENDA_BOARD: BotAgendaBoard = {
  schedulerEnabled: true,
  now: Date.UTC(2026, 11, 24, 12, 0, 0),
  settings: {
    enabled: false,
    timezone: 'Asia/Shanghai',
    checkSessionId: null,
    dailyDay: '2026-12-24',
    dailyRuns: 0,
    dailyLimit: 12,
    actionEnabled: true,
    dailyActionRuns: 0,
    dailyActionLimit: 6,
    notifyEnabled: true,
    notifyIm: true,
    waitingRemindIntervalHours: 8,
    waitingMaxReminders: 2,
    lastCheckAt: null,
    nextDueAt: Date.UTC(2026, 11, 25, 1, 0, 0),
  },
  waitingItems: [
    {
      id: 'item-wait-1',
      botId: 'bot-release',
      title: '192.168.1.23 是不是你的设备？',
      status: 'waiting_user',
      detail: '局域网扫描发现新 IP，需确认是否为自有设备',
      checkCriteria: '',
      nextCheckAt: null,
      checkIntervalMinutes: 120,
      stopAt: null,
      resolutionNote: '',
      decisionMemoryId: null,
      sourceSessionId: 'sess-bot-1',
      version: 1,
      failureCount: 0,
      lastError: '',
      remindCount: 1,
      lastRemindedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
      actionCount: 0,
      maxActions: 3,
      activeActionSessionId: null,
      lastActionAt: null,
      createdAt: Date.UTC(2026, 11, 24, 10, 0, 0),
      updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
      resolvedAt: null,
      events: [
        {
          seq: 1,
          itemId: 'item-wait-1',
          version: 1,
          at: Date.UTC(2026, 11, 24, 10, 0, 0),
          kind: 'waiting_user',
          summary: '巡检发现陌生设备待确认',
          nextCheckAt: null,
          sessionId: 'sess-bot-1',
          unread: false,
          delivery: 'local',
        },
      ],
    },
  ],
  activeItems: [
    {
      id: 'item-active-1',
      botId: 'bot-release',
      title: '补量 ~/Library/Caches 目录磁盘占用',
      status: 'active',
      detail: '明日早间只读测量前三大缓存目录',
      checkCriteria: 'du -sh Top 3',
      nextCheckAt: Date.UTC(2026, 11, 25, 1, 0, 0),
      checkIntervalMinutes: 120,
      stopAt: null,
      resolutionNote: '',
      decisionMemoryId: null,
      sourceSessionId: 'sess-bot-1',
      version: 1,
      failureCount: 0,
      lastError: '',
      remindCount: 0,
      lastRemindedAt: null,
      actionCount: 0,
      maxActions: 3,
      activeActionSessionId: null,
      lastActionAt: null,
      createdAt: Date.UTC(2026, 11, 24, 10, 0, 0),
      updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
      resolvedAt: null,
      events: [],
    },
  ],
  resolvedItems: [
    {
      id: 'item-drop-1',
      botId: 'bot-release',
      title: '系统防火墙是否开启',
      status: 'dropped',
      detail: '',
      checkCriteria: '',
      nextCheckAt: null,
      checkIntervalMinutes: 120,
      stopAt: null,
      resolutionNote: '用户决定保持关闭，已写入长期决策记忆',
      decisionMemoryId: 'mem-fw-1',
      sourceSessionId: 'sess-bot-1',
      version: 2,
      failureCount: 0,
      lastError: '',
      remindCount: 0,
      lastRemindedAt: null,
      actionCount: 0,
      maxActions: 3,
      activeActionSessionId: null,
      lastActionAt: null,
      createdAt: Date.UTC(2026, 11, 24, 9, 0, 0),
      updatedAt: Date.UTC(2026, 11, 24, 11, 0, 0),
      resolvedAt: Date.UTC(2026, 11, 24, 11, 0, 0),
      events: [],
    },
  ],
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.spyOn(api.bots, 'getAgenda').mockResolvedValue(
    jsonResponse({ success: true, data: SAMPLE_AGENDA_BOARD }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  clearProviderModelCatalogCache();
  clearBotsListCache();
});

describe('workingStateBytes', () => {
  test('measures canonical UTF-8 JSON bytes accurately for ASCII and CJK content', () => {
    const emptyBytes = measureWorkingStateBytes({
      activeGoals: [],
      blockers: [],
      nextWakeupNote: '',
    });
    expect(emptyBytes).toBeLessThan(64);

    const oversized = measureWorkingStateBytes({
      activeGoals: [],
      blockers: [],
      nextWakeupNote: '阻'.repeat(700),
    });
    expect(oversized).toBeGreaterThan(BOT_WORKING_STATE_MAX_BYTES);
  });
});

describe('BotFormModal', () => {
  test('defaults to compact 3-item create flow with advanced permission confirmation for bypassPermissions', async () => {
    const createSpy = vi.spyOn(api.bots, 'create').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: { ...SAMPLE_BOT, permissionMode: 'bypassPermissions' } } }, 201),
    );
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <BotFormModal
        isOpen
        bot={null}
        projects={[SAMPLE_PROJECT]}
        defaultProjectPath={SAMPLE_PROJECT.fullPath}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );

    // Create mode omits the persona textarea and collapses advanced settings by default.
    expect(screen.queryByLabelText('Role persona & operating rules')).toBeNull();
    expect(screen.queryByLabelText('Default & unattended permission')).toBeNull();

    // Workspace trigger displays clean display name without absolute path.
    const workspaceTrigger = screen.getByRole('button', { name: 'Workspace' });
    expect(workspaceTrigger.textContent).toContain('cloudcli');
    expect(workspaceTrigger.textContent).not.toContain('/workspaces/cloudcli');

    // Expand advanced settings to verify acceptEdits default, absence of slug input, and bypassPermissions confirmation.
    fireEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    expect(screen.queryByLabelText(/Slug/i)).toBeNull();
    const permissionTrigger = screen.getByRole('button', { name: 'Default & unattended permission' });
    expect(permissionTrigger.textContent).toContain('Auto-accept edits');

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Nightly Guard' } });
    fireEvent.click(permissionTrigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Unattended bypass/i }));

    expect(screen.getByText('Unattended bypass permission warning')).toBeTruthy();
    const submitBtn = screen.getByRole('button', { name: 'Create & set up' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    const confirmCheckbox = screen.getByRole('checkbox');
    fireEvent.click(confirmCheckbox);
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));

    const submittedBody = createSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(submittedBody.permissionMode).toBe('bypassPermissions');
    expect(submittedBody.allowUnattendedElevation).toBe(true);
    expect(submittedBody.slug).toBeUndefined();
    expect(onSaved).toHaveBeenCalledWith(expect.anything(), { isNew: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('allows creating a new workspace directory inline inside BotFormModal without leaving the modal', async () => {
    vi.spyOn(api, 'browseFilesystem').mockResolvedValue(
      jsonResponse({ path: '/Users/dev/workspaces', suggestions: [] }),
    );
    const createProjectSpy = vi.spyOn(api, 'createProject').mockResolvedValue(
      jsonResponse({
        success: true,
        project: {
          projectId: 'proj-afei',
          displayName: 'afei-home',
          fullPath: '/Users/dev/workspaces/afei-home',
          path: '/Users/dev/workspaces/afei-home',
        },
      }),
    );
    const createBotSpy = vi.spyOn(api.bots, 'create').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          bot: {
            ...SAMPLE_BOT,
            botId: 'bot-afei',
            name: '阿菲',
            projectPath: '/Users/dev/workspaces/afei-home',
          },
        },
      }, 201),
    );
    const onProjectCreated = vi.fn();

    render(
      <BotFormModal
        isOpen
        bot={null}
        projects={[]}
        onClose={vi.fn()}
        onProjectCreated={onProjectCreated}
      />,
    );

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '阿菲' } });
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }));

    // Zero existing projects opens directly into the inline workspace creation view.
    const folderInput = await screen.findByLabelText('Folder name');
    await waitFor(() => expect(screen.getByText(/Creates/)).toBeTruthy());
    fireEvent.change(folderInput, { target: { value: 'afei-home' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create & select' }));

    await waitFor(() => expect(createProjectSpy).toHaveBeenCalledWith({
      path: '/Users/dev/workspaces/afei-home',
      customName: 'afei-home',
    }));
    expect(onProjectCreated).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Workspace' }).textContent).toContain('afei-home');

    fireEvent.click(screen.getByRole('button', { name: 'Create & set up' }));
    await waitFor(() => expect(createBotSpy).toHaveBeenCalledTimes(1));
    const submittedBot = createBotSpy.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(submittedBot?.projectPath).toBe('/Users/dev/workspaces/afei-home');
  });

  test('uses UnifiedModelPicker and renders effort pills dynamically for models declaring effort options', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/providers/zcode/models')) {
        return jsonResponse({
          success: true,
          data: {
            models: {
              DEFAULT: 'GLM-5.3-Flash',
              OPTIONS: [
                {
                  value: 'GLM-5.3-Flash',
                  label: 'GLM-5.3-Flash',
                  effort: { values: [{ value: 'low' }, { value: 'high' }] },
                },
              ],
            },
          },
        });
      }
      if (url.includes('/api/providers/claude/models')) {
        return jsonResponse({
          success: true,
          data: {
            models: {
              DEFAULT: 'claude-sonnet-4',
              OPTIONS: [
                {
                  value: 'claude-sonnet-4',
                  label: 'Claude Sonnet 4',
                  effort: { values: [{ value: 'medium' }, { value: 'max' }] },
                },
              ],
            },
          },
        });
      }
      return jsonResponse({ success: true, data: { models: { DEFAULT: '', OPTIONS: [] } } });
    });
    const createSpy = vi.spyOn(api.bots, 'create').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }, 201),
    );

    render(
      <BotFormModal
        isOpen
        bot={null}
        projects={[SAMPLE_PROJECT]}
        defaultProjectPath={SAMPLE_PROJECT.fullPath}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Planner' } });
    fireEvent.click(screen.getByRole('button', { name: 'Default model' }));

    const zcodeOption = await screen.findByRole('option', { name: /GLM-5\.3-Flash/ });
    fireEvent.click(zcodeOption);

    const highEffortPill = await screen.findByRole('radio', { name: 'High' });
    fireEvent.click(highEffortPill);

    fireEvent.click(screen.getByRole('button', { name: 'Create & set up' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    const submitted = createSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(submitted.defaultProvider).toBe('zcode');
    expect(submitted.defaultModel).toBe('GLM-5.3-Flash');
    expect(submitted.defaultEffort).toBe('high');
  });

  test('hides uninstalled providers in UnifiedModelPicker when auth status reports installed=false', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/providers/codex/auth/status')) {
        return jsonResponse({ success: true, data: { installed: false, authenticated: false } });
      }
      if (url.includes('/auth/status')) {
        return jsonResponse({ success: true, data: { installed: true, authenticated: true } });
      }
      return jsonResponse({
        success: true,
        data: { models: { DEFAULT: 'm1', OPTIONS: [{ value: 'm1', label: 'Model One' }] } },
      });
    });

    render(
      <BotFormModal
        isOpen
        bot={null}
        projects={[SAMPLE_PROJECT]}
        defaultProjectPath={SAMPLE_PROJECT.fullPath}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Default model' }));
    await waitFor(() => {
      const groupTexts = Array.from(document.body.querySelectorAll('[cmdk-group]'))
        .map((node) => node.textContent ?? '');
      expect(groupTexts.some((text) => text.includes('Anthropic'))).toBe(true);
      expect(groupTexts.some((text) => text.includes('ZCode'))).toBe(true);
      expect(groupTexts.some((text) => text.includes('OpenAI'))).toBe(false);
    });
  });

  test('shows read-only .bot/AGENTS.md summary without slug input in edit mode and omits soulPrompt/slug on save', async () => {
    const updateSpy = vi.spyOn(api.bots, 'update').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: { ...SAMPLE_BOT, name: '发布守卫' } } }),
    );
    const onSaved = vi.fn();
    const onClose = vi.fn();
    const onOpenAgentsFile = vi.fn();

    const { container } = render(
      <BotFormModal
        isOpen
        bot={SAMPLE_BOT}
        projects={[SAMPLE_PROJECT]}
        onClose={onClose}
        onSaved={onSaved}
        onOpenAgentsFile={onOpenAgentsFile}
      />,
    );

    // No editable persona textarea and no slug field in edit mode.
    expect(container.querySelector('textarea')).toBeNull();
    expect(screen.queryByLabelText(/Slug/i)).toBeNull();
    expect(screen.getByText('.bot/AGENTS.md')).toBeTruthy();
    expect(screen.getByText(SAMPLE_BOT.soulPrompt)).toBeTruthy();

    // Clicking "Open .bot/AGENTS.md" closes the modal and opens the workspace file.
    fireEvent.click(screen.getByRole('button', { name: 'Open .bot/AGENTS.md' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenAgentsFile).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '发布守卫' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));

    const patch = updateSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(patch.name).toBe('发布守卫');
    expect('soulPrompt' in patch).toBe(false);
    expect('slug' in patch).toBe(false);
    expect(onSaved).toHaveBeenCalledWith(expect.anything(), { isNew: false });
  });

  test('renders archived Bot configuration as read-only and blocks submission', () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    const updateSpy = vi.spyOn(api.bots, 'update');

    const { container } = render(
      <BotFormModal
        isOpen
        bot={archivedBot}
        projects={[SAMPLE_PROJECT]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/This Bot is archived and read-only/)).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).disabled).toBe(true);
    expect(container.querySelector('textarea')).toBeNull();
    expect(screen.getByText('.bot/AGENTS.md')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  test('disables workspaces already bound to an existing Bot and auto-selects an unbound workspace', async () => {
    const freeProject: Project = {
      projectId: 'proj-free',
      displayName: 'free-workspace',
      fullPath: '/workspaces/free-workspace',
      path: '/workspaces/free-workspace',
      sessions: [],
    };
    vi.spyOn(api.bots, 'list').mockResolvedValue(
      jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }),
    );

    render(
      <BotFormModal
        isOpen
        bot={null}
        projects={[SAMPLE_PROJECT, freeProject]}
        existingBots={[SAMPLE_BOT]}
        defaultProjectPath={SAMPLE_PROJECT.fullPath}
        onClose={vi.fn()}
      />,
    );

    // Since SAMPLE_PROJECT is already occupied by SAMPLE_BOT, create mode defaults to freeProject.
    const workspaceTrigger = screen.getByRole('button', { name: 'Workspace' });
    expect(workspaceTrigger.textContent).toContain('free-workspace');

    fireEvent.click(workspaceTrigger);
    expect(await screen.findByText('Bound · 发布检查')).toBeTruthy();
    const occupiedItem = screen.getByText('cloudcli').closest('[cmdk-item]');
    expect(occupiedItem?.getAttribute('aria-disabled')).toBe('true');
  });

  test('keeps active tab and unsaved draft when bot.updatedAt refreshes for the same botId, and resets for a different botId', async () => {
    vi.spyOn(api.bots, 'getAutomationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            botId: SAMPLE_BOT.botId,
            schedulerEnabled: true,
            agendaEnabled: false,
            quietStart: '22:00',
            quietEnd: '08:00',
            maxDailyChecks: 12,
            dailyRuns: 0,
            actionEnabled: true,
            maxDailyActions: 6,
            dailyActionRuns: 0,
            notifyEnabled: true,
            notifyIm: true,
            waitingRemindIntervalHours: 8,
            waitingMaxReminders: 2,
            lastCheckAt: null,
            dreamEnabled: false,
            dreamWindowStart: '04:00',
            dreamWindowEnd: '06:00',
            dreamModelMode: 'follow_consolidation',
            dreamProvider: null,
            dreamModel: null,
            dreamEffort: null,
            boundJobs: [],
          },
        },
      }),
    );

    const { rerender } = render(
      <BotFormModal
        isOpen
        bot={SAMPLE_BOT}
        projects={[SAMPLE_PROJECT]}
        existingBots={[SAMPLE_BOT]}
        onClose={vi.fn()}
      />,
    );

    const nameInput = screen.getByLabelText('Name') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '未保存的新名字' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Automation & Memory' }));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Automation & Memory' }).getAttribute('aria-selected')).toBe('true');
    });

    // Background update bumps updatedAt for the same Bot
    rerender(
      <BotFormModal
        isOpen
        bot={{ ...SAMPLE_BOT, updatedAt: '2026-12-28T09:00:00.000Z' }}
        projects={[SAMPLE_PROJECT]}
        existingBots={[SAMPLE_BOT]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: 'Automation & Memory' }).getAttribute('aria-selected')).toBe('true');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('未保存的新名字');

    // Switching to a different Bot while open still resets the modal
    rerender(
      <BotFormModal
        isOpen
        bot={{ ...SAMPLE_BOT, botId: 'bot-other-2', name: '另一个 Bot', updatedAt: '2026-12-28T09:01:00.000Z' }}
        projects={[SAMPLE_PROJECT]}
        existingBots={[SAMPLE_BOT]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: 'General & Persona' }).getAttribute('aria-selected')).toBe('true');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('另一个 Bot');
  });
});

describe('BotMemoryPanel', () => {
  test('renders strictly read-only workbench agenda monitor (no mutation buttons/forms), supports master auto-check circuit breaker, quote-to-composer, collapsed resolved items, and ledger controls', async () => {
    vi.spyOn(api.bots, 'get').mockImplementation(() =>
      Promise.resolve(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } })),
    );
    const patchSpy = vi.spyOn(api.bots, 'patchWorkingState');
    let board = SAMPLE_AGENDA_BOARD;
    vi.mocked(api.bots.getAgenda).mockImplementation(async () => jsonResponse({ success: true, data: board }));
    const toggleSettingsSpy = vi.spyOn(api.bots, 'updateAgendaSettings').mockImplementation(async (_botId, body) => {
      board = { ...board, settings: { ...board.settings, enabled: body.enabled } };
      return jsonResponse({ success: true, data: board });
    });
    vi.spyOn(api.bots, 'listMemory').mockImplementation(() =>
      Promise.resolve(jsonResponse({
        success: true,
        data: { records: [SAMPLE_MEMORY], total: 1, limit: 20, offset: 0, hasMore: false },
      })),
    );
    const invalidateSpy = vi.spyOn(api.bots, 'invalidateMemory').mockImplementation(() =>
      Promise.resolve(jsonResponse({ success: true, data: { opId: 'op-1', targetRecordId: 'mem-1', deduplicated: false } })),
    );
    const note = { slug: 'deploy', title: 'Deployment', relPath: '.bot/knowledge/deploy.md' };
    vi.spyOn(api.bots, 'listKnowledgeNotes').mockImplementation(async () =>
      jsonResponse({ data: { notes: [note], isDreaming: false } }));
    vi.spyOn(api.bots, 'getKnowledgeNote').mockResolvedValue(
      jsonResponse({ data: { note: { ...note, content: 'Deploy after verification' } } }),
    );
    vi.spyOn(api.bots, 'runDream')
      .mockResolvedValueOnce(jsonResponse({ data: { result: { status: 'preempted' } } }))
      .mockRejectedValueOnce(new Error('Dream unavailable'));
    const rebuildSpy = vi.spyOn(api.bots, 'rebuildMemory').mockImplementation(() =>
      Promise.resolve(jsonResponse({ success: true, data: { indexedCount: 1, appliedOffset: 256 } })),
    );
    const onNavigateToSession = vi.fn();
    const onQuoteAgendaItem = vi.fn();
    const onClose = vi.fn();

    render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={onClose}
        onNavigateToSession={onNavigateToSession}
        onQuoteAgendaItem={onQuoteAgendaItem}
      />,
    );

    // Unified read-only agenda sections render without manual edit buttons or per-item mutation buttons.
    await waitFor(() => expect(screen.getByText('192.168.1.23 是不是你的设备？')).toBeTruthy());
    expect(screen.getByText('补量 ~/Library/Caches 目录磁盘占用')).toBeTruthy();
    expect(screen.getByText('系统防火墙是否开启')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Complete goal/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Resolve blocker/ })).toBeNull();
    expect(patchSpy).not.toHaveBeenCalled();

    // Master autonomous check circuit breaker toggles cleanly.
    const autoSwitch = screen.getByRole('switch', { name: 'Toggle autonomous background checks' });
    expect(autoSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(autoSwitch);
    await waitFor(() => expect(toggleSettingsSpy).toHaveBeenCalledWith(
      SAMPLE_BOT.botId,
      expect.objectContaining({ enabled: true }),
    ));
    await waitFor(() => expect(autoSwitch.getAttribute('aria-checked')).toBe('true'));

    await waitFor(() => expect(autoSwitch.hasAttribute('disabled')).toBe(false));
    fireEvent.click(autoSwitch);
    await waitFor(() => expect(autoSwitch.getAttribute('aria-checked')).toBe('false'));
    await waitFor(() => expect(autoSwitch.hasAttribute('disabled')).toBe(false));

    // Quoting an item forwards formatted title + detail into the chat composer without mutating DB directly.
    fireEvent.click(screen.getByRole('button', { name: 'Quote agenda item: 192.168.1.23 是不是你的设备？' }));
    expect(onQuoteAgendaItem).toHaveBeenCalledWith(
      '[Awaiting reply] 192.168.1.23 是不是你的设备？\n局域网扫描发现新 IP，需确认是否为自有设备',
    );

    // Switch to Long-term Memory tab and verify absence of mid-term tier pills, source jump, invalidate, rebuild.
    expect(screen.getByRole('tab', { name: 'Workbench' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    await waitFor(() => expect(screen.getByText('优先校验数据库增量迁移回滚')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'All tiers' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mid-term' })).toBeNull();

    fireEvent.click(await screen.findByText('Topic Notes & Cold Archive'));
    fireEvent.click(screen.getByText('Deployment'));
    expect(await screen.findByText('Deploy after verification')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dream Now' }));
    expect(await screen.findByText(/Any completed changes were kept/)).toBeTruthy();
    expect(screen.queryByText('Deploy after verification')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dream Now' }));
    expect(await screen.findByText('Dream unavailable')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Source session' }));
    expect(onNavigateToSession).toHaveBeenCalledWith('sess-bot-1');
    // Desktop viewport (setup default): the docked panel stays open after a jump.
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Invalidate' }));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/run \/clear or start a new chat/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Rebuild index' }));
    await waitFor(() => expect(rebuildSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Index rebuilt from ledger (1 active records).')).toBeTruthy();
  });

  test('closes the drawer after a source-session jump on narrow viewports only', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { records: [SAMPLE_MEMORY], total: 1, limit: 20, offset: 0, hasMore: false },
      }),
    );
    // Narrow viewport: the panel renders as a full-width drawer over the chat.
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    const onNavigateToSession = vi.fn();
    const onClose = vi.fn();

    render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={onClose}
        onNavigateToSession={onNavigateToSession}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Source session' }));
    expect(onNavigateToSession).toHaveBeenCalledWith('sess-bot-1');
    expect(onClose).toHaveBeenCalledTimes(1);

    matchMediaSpy.mockRestore();
  });

  test('keeps workbench and memory read-only for archived Bot (hides auto-check switch and quote action) while preserving inspection and source jump', async () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: archivedBot } }));
    const patchSpy = vi.spyOn(api.bots, 'patchWorkingState');
    const invalidateSpy = vi.spyOn(api.bots, 'invalidateMemory');
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { records: [SAMPLE_MEMORY], total: 1, limit: 20, offset: 0, hasMore: false },
      }),
    );
    const onNavigateToSession = vi.fn();

    render(
      <BotMemoryPanel
        botId={archivedBot.botId}
        initialBot={archivedBot}
        onClose={vi.fn()}
        onNavigateToSession={onNavigateToSession}
        onQuoteAgendaItem={vi.fn()}
      />,
    );

    expect(screen.getByText(/Archived Bot: workbench and memory ledger are read-only/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('192.168.1.23 是不是你的设备？')).toBeTruthy());
    expect(screen.queryByRole('switch', { name: 'Toggle autonomous background checks' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Quote agenda item/ })).toBeNull();

    // Switch to Long-term Memory tab: records & source jump stay readable, Invalidate button is hidden.
    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    await waitFor(() => expect(screen.getByText('优先校验数据库增量迁移回滚')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Invalidate' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Source session' }));
    expect(onNavigateToSession).toHaveBeenCalledWith('sess-bot-1');
    expect(patchSpy).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  test('switching filter during a delayed loadMore request does not lock pagination on the new filtered list', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));

    let resolveDelayedPage2!: (response: Response) => void;
    const delayedPage2Promise = new Promise<Response>((resolve) => {
      resolveDelayedPage2 = resolve;
    });

    const page1All: BotMemoryInspectRecord = { ...SAMPLE_MEMORY, recordId: 'mem-all-1', content: '全部第 1 页' };
    const page2All: BotMemoryInspectRecord = { ...SAMPLE_MEMORY, recordId: 'mem-all-2', content: '全部第 2 页' };
    const page1Semantic: BotMemoryInspectRecord = { ...SAMPLE_MEMORY, recordId: 'mem-sem-1', content: '语义第 1 页' };
    const page2Semantic: BotMemoryInspectRecord = { ...SAMPLE_MEMORY, recordId: 'mem-sem-2', content: '语义第 2 页' };

    const listSpy = vi.spyOn(api.bots, 'listMemory').mockImplementation((_botId, filter = {}) => {
      if (!filter.category && (filter.offset ?? 0) === 0) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { records: [page1All], total: 2, limit: 20, offset: 0, hasMore: true },
        }));
      }
      if (!filter.category && (filter.offset ?? 0) > 0) {
        return delayedPage2Promise;
      }
      if (filter.category === 'decision' && (filter.offset ?? 0) === 0) {
        return Promise.resolve(jsonResponse({
          success: true,
          data: { records: [page1Semantic], total: 2, limit: 20, offset: 0, hasMore: true },
        }));
      }
      return Promise.resolve(jsonResponse({
        success: true,
        data: { records: [page2Semantic], total: 2, limit: 20, offset: 1, hasMore: false },
      }));
    });

    render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    await waitFor(() => expect(screen.getByText('全部第 1 页')).toBeTruthy());

    // Start delayed loadMore on unfiltered category list.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2));

    // Switch category filter while page 2 is still in flight.
    fireEvent.click(screen.getByRole('button', { name: 'All categories' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Decision' }));
    await waitFor(() => expect(screen.getByText('语义第 1 页')).toBeTruthy());

    // Now finish the stale delayed page 2 request from the previous filter.
    resolveDelayedPage2(jsonResponse({
      success: true,
      data: { records: [page2All], total: 2, limit: 20, offset: 1, hasMore: false },
    }));

    // Load more button on the new filtered list must remain clickable and fetch page 2 of decision records.
    const loadMoreBtn = screen.getByRole('button', { name: 'Load more' }) as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(false);

    fireEvent.click(loadMoreBtn);
    await waitFor(() => expect(screen.getByText('语义第 2 页')).toBeTruthy());
    expect(listSpy).toHaveBeenCalledTimes(4);
  });

  test('queries semantic long-term memories only, uses ActionMenu for category filter, and shows loading feedback while switching categories', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));

    let resolveCategorySwitch!: (response: Response) => void;
    const prefRecord: BotMemoryInspectRecord = {
      ...SAMPLE_MEMORY,
      recordId: 'mem-pref',
      tier: 'semantic',
      category: 'preference',
      content: '长期偏好：保持简洁直接',
    };

    const listSpy = vi.spyOn(api.bots, 'listMemory').mockImplementation((_botId, params) => {
      if (params?.category === 'preference') {
        return new Promise<Response>((resolve) => {
          resolveCategorySwitch = resolve;
        });
      }
      return Promise.resolve(jsonResponse({
        success: true,
        data: {
          records: [SAMPLE_MEMORY],
          total: 1,
          limit: 20,
          offset: 0,
          hasMore: false,
        },
      }));
    });

    const { container } = render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    await waitFor(() => expect(screen.getByText('优先校验数据库增量迁移回滚')).toBeTruthy());
    expect(listSpy).toHaveBeenCalledWith(
      SAMPLE_BOT.botId,
      expect.objectContaining({ tier: 'semantic' }),
    );

    // Native <select> is replaced by internal ActionMenu and When condition / tier pills are omitted.
    expect(container.querySelector('select')).toBeNull();
    expect(screen.queryByText(/When:/)).toBeNull();

    // Open internal ActionMenu and select Preference -> shows status + aria-busy loading feedback.
    const categoryTrigger = screen.getByRole('button', { name: 'All categories' });
    fireEvent.click(categoryTrigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Preference' }));

    expect(screen.getByRole('status').textContent).toContain('Loading memories...');
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();

    resolveCategorySwitch(jsonResponse({
      success: true,
      data: { records: [prefRecord], total: 1, limit: 20, offset: 0, hasMore: false },
    }));

    await waitFor(() => expect(screen.getByText('长期偏好：保持简洁直接')).toBeTruthy());
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(listSpy).toHaveBeenLastCalledWith(
      SAMPLE_BOT.botId,
      expect.objectContaining({ tier: 'semantic', category: 'preference' }),
    );
  });
});

describe('BotSessionBar & SidebarBotsList & ProjectDeleteBotsWarning', () => {
  test('BotSessionBar shows read-only notice for archived Bot and allows one-click restore', async () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: archivedBot } }));
    const resumeSpy = vi.spyOn(api.bots, 'resume').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }),
    );
    const onToggleMemoryPanel = vi.fn();

    render(
      <BotSessionBar
        botId={archivedBot.botId}
        selectedProject={SAMPLE_PROJECT}
        isMemoryPanelOpen={false}
        onToggleMemoryPanel={onToggleMemoryPanel}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    expect(screen.getByText(/This Bot is archived/)).toBeTruthy();

    const workbenchToggle = screen.getByRole('button', { name: 'Workbench & Memory' });
    expect(workbenchToggle.getAttribute('aria-pressed')).toBe('false');
    expect(workbenchToggle.className).not.toContain('border-input');
    fireEvent.click(workbenchToggle);
    expect(onToggleMemoryPanel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Restore Bot' }));
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledWith('bot-release'));
  });

  test('BotSessionBar offers Delete Bot for archived Bots and confirms permanent deletion via dialog', async () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: archivedBot } }));
    const deleteSpy = vi.spyOn(api.bots, 'delete').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { botId: archivedBot.botId, unboundSessionCount: 1, deletedJobCount: 2 },
      }),
    );

    render(
      <BotSessionBar
        botId={archivedBot.botId}
        selectedProject={SAMPLE_PROJECT}
        isMemoryPanelOpen={false}
        onToggleMemoryPanel={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete Bot' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Delete Bot' }));

    expect(screen.getByText('Permanently delete "发布检查"?')).toBeTruthy();
    const cleanMetaCheckbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(cleanMetaCheckbox.checked).toBe(false);
    fireEvent.click(cleanMetaCheckbox);

    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('bot-release', { cleanWorkspaceMeta: true }));
  });

  test('SidebarBotsList exposes Delete Bot only for archived Bots and refreshes projects after confirmation', async () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    vi.spyOn(api.bots, 'list').mockResolvedValue(
      jsonResponse({ success: true, data: { bots: [archivedBot] } }),
    );
    const deleteSpy = vi.spyOn(api.bots, 'delete').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { botId: archivedBot.botId, unboundSessionCount: 1, deletedJobCount: 0 },
      }),
    );
    const onProjectsRefresh = vi.fn();

    render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={onProjectsRefresh}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Bot actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Bot' }));

    expect(screen.getByText('Permanently delete "发布检查"?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('bot-release', { cleanWorkspaceMeta: false }));
    await waitFor(() => expect(onProjectsRefresh).toHaveBeenCalled());
  });

  test('BotSessionBar reflects live composer permissionMode with tooltip when overriding Bot unattended ceiling', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));

    render(
      <BotSessionBar
        botId={SAMPLE_BOT.botId}
        selectedProject={SAMPLE_PROJECT}
        currentPermissionMode="bypassPermissions"
        isMemoryPanelOpen={false}
        onToggleMemoryPanel={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    const badge = screen.getByText(/Claude ·/);
    expect(badge.getAttribute('title')).toContain('Unattended schedules limit: Default approval');
  });

  test('SidebarBotsList renders grouped Bots with enabled/total schedule ratio and opens/reuses Bot session on click', async () => {
    vi.spyOn(api.bots, 'list').mockResolvedValue(
      jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }),
    );
    const openSpy = vi.spyOn(api.bots, 'openSession').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          sessionId: 'sess-bot-1',
          provider: 'claude',
          projectPath: SAMPLE_PROJECT.fullPath,
          sessionName: 'PR #86 审批校验',
          botId: SAMPLE_BOT.botId,
          reused: true,
        },
      }),
    );
    const onOpenBotSession = vi.fn();

    render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={onOpenBotSession}
        onProjectsRefresh={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    expect(screen.getByText('1/2 schedules')).toBeTruthy();
    fireEvent.click(screen.getByText('发布检查'));
    await waitFor(() => expect(openSpy).toHaveBeenCalledWith('bot-release', { reuseLatest: true }));
    expect(onOpenBotSession).toHaveBeenCalledWith(
      SAMPLE_PROJECT,
      expect.objectContaining({ id: 'sess-bot-1', botId: 'bot-release' }),
    );
  });

  test('ProjectDeleteBotsWarning lists Bots that permanent deletion will remove', async () => {
    vi.spyOn(api.bots, 'list').mockResolvedValue(
      jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }),
    );

    render(
      <ProjectDeleteBotsWarning
        projectPath={SAMPLE_PROJECT.fullPath}
        isArchived={false}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    expect(screen.getByText(/Permanent deletion will also remove 1 Bot profile and its scheduled tasks/)).toBeTruthy();
    expect(screen.getByText(/Archiving keeps all Bot profiles and workspace memories intact/)).toBeTruthy();
  });

  test('ProjectDeleteBotsWarning surfaces fetch failure with warning alert and retry instead of hiding silently', async () => {
    const listSpy = vi
      .spyOn(api.bots, 'list')
      .mockResolvedValueOnce(
        jsonResponse({ success: false, error: { message: 'Database temporarily locked' } }, 503),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }),
      );

    render(
      <ProjectDeleteBotsWarning
        projectPath={SAMPLE_PROJECT.fullPath}
        isArchived={false}
      />,
    );

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByText('Could not verify Bots in this project')).toBeTruthy();
    expect(screen.getByText('Database temporarily locked')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  test('BotSessionBar surfaces restore failure instead of swallowing errors silently', async () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: archivedBot } }));
    vi.spyOn(api.bots, 'resume').mockResolvedValue(
      jsonResponse({ success: false, error: { message: 'Project is archived' } }, 409),
    );

    render(
      <BotSessionBar
        botId={archivedBot.botId}
        selectedProject={SAMPLE_PROJECT}
        isMemoryPanelOpen={false}
        onToggleMemoryPanel={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore Bot' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Restore Bot' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Project is archived'));
  });

  test('Escape closes only the topmost layer (BotFormModal) without also closing BotMemoryPanel', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { records: [], total: 0, limit: 20, offset: 0, hasMore: false },
      }),
    );
    const onClosePanel = vi.fn();
    const onCloseModal = vi.fn();

    render(
      <>
        <BotMemoryPanel
          botId={SAMPLE_BOT.botId}
          initialBot={SAMPLE_BOT}
          onClose={onClosePanel}
        />
        <BotFormModal
          isOpen
          bot={SAMPLE_BOT}
          projects={[SAMPLE_PROJECT]}
          onClose={onCloseModal}
        />
      </>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
    expect(onClosePanel).not.toHaveBeenCalled();
  });

  test('SidebarBotsList renders flat Bot cards with workspace tags (no project grouping or filter dropdown) and delegates session rows to renderSessionItem', async () => {
    const secondProject: Project = {
      projectId: 'proj-tasks',
      displayName: 'Tasks',
      fullPath: '/workspaces/Tasks',
      path: '/workspaces/Tasks',
      sessions: [
        {
          id: 'sess-afei-1',
          summary: 'Untitled Session',
          provider: 'zcode',
          __provider: 'zcode',
          __projectId: 'proj-tasks',
          botId: 'bot-afei',
        },
      ],
    };
    const secondBot: BotSummary = {
      ...SAMPLE_BOT,
      botId: 'bot-afei',
      projectPath: secondProject.fullPath,
      slug: 'bot-1234abcd',
      name: '阿菲',
      defaultProvider: 'zcode',
      latestSessionId: 'sess-afei-1',
    };

    const listSpy = vi
      .spyOn(api.bots, 'list')
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT, secondBot] } }));

    const onDeleteProxy = vi.fn();
    render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT, secondProject]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={secondProject.sessions![0]}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
        renderSessionItem={({ session }) => (
          <div data-testid={`custom-bot-session-${session.id}`}>
            <span>{session.summary}</span>
            <button type="button" onClick={() => onDeleteProxy(session.id)}>
              Delete session
            </button>
          </div>
        )}
      />,
    );

    await waitFor(() => expect(screen.getByText('阿菲')).toBeTruthy());
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Filter Bots by project' })).toBeNull();
    // Workspace tags sit inside each flat card instead of legacy project group headers with count "1".
    expect(screen.getByText('cloudcli')).toBeTruthy();
    expect(screen.getByText('Tasks')).toBeTruthy();
    expect(screen.queryByText('1')).toBeNull();
    // Default provider is shown as a compact brand icon with tooltip instead of a text pill.
    expect(screen.getByRole('img', { name: 'Claude' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'ZCode' })).toBeTruthy();
    expect(screen.getByTitle('Claude')).toBeTruthy();
    expect(screen.getByTitle('ZCode')).toBeTruthy();
    expect(screen.queryByText('Claude')).toBeNull();
    expect(screen.queryByText('ZCode')).toBeNull();

    // Active Bot is auto-expanded and renders via renderSessionItem so delete controls work.
    expect(screen.getByTestId('custom-bot-session-sess-afei-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    expect(onDeleteProxy).toHaveBeenCalledWith('sess-afei-1');
  });

  test('SidebarBotsList allows collapsing and re-expanding the currently active Bot and auto-expands on Bot switch', async () => {
    const projectWithBotSessions: Project = {
      ...SAMPLE_PROJECT,
      sessions: [
        {
          id: 'sess-release-1',
          summary: '发布检查对话',
          provider: 'claude',
          __provider: 'claude',
          __projectId: SAMPLE_PROJECT.projectId,
          botId: SAMPLE_BOT.botId,
        },
        {
          id: 'sess-afei-1',
          summary: '阿菲巡检对话',
          provider: 'claude',
          __provider: 'claude',
          __projectId: SAMPLE_PROJECT.projectId,
          botId: 'bot-afei',
        },
      ],
    };
    const secondBot: BotSummary = {
      ...SAMPLE_BOT,
      botId: 'bot-afei',
      slug: 'bot-afei',
      name: '阿菲',
      latestSessionId: 'sess-afei-1',
    };

    vi.spyOn(api.bots, 'list').mockResolvedValue(
      jsonResponse({ success: true, data: { bots: [SAMPLE_BOT, secondBot] } }),
    );

    const { rerender } = render(
      <SidebarBotsList
        projects={[projectWithBotSessions]}
        selectedProject={projectWithBotSessions}
        selectedSession={projectWithBotSessions.sessions![0]}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());

    // Initially auto-expanded for the active Bot.
    const releaseToggle = screen.getByRole('button', { name: SAMPLE_BOT.name });
    expect(releaseToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('发布检查对话')).toBeTruthy();

    // Clicking the chevron collapses the active Bot's sessions.
    fireEvent.click(releaseToggle);
    expect(releaseToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('发布检查对话')).toBeNull();

    // Clicking again re-expands it.
    fireEvent.click(releaseToggle);
    expect(releaseToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('发布检查对话')).toBeTruthy();

    // Collapse it again, then switch active session to another Bot: new active Bot auto-expands while the old one stays collapsed.
    fireEvent.click(releaseToggle);
    expect(screen.queryByText('发布检查对话')).toBeNull();

    rerender(
      <SidebarBotsList
        projects={[projectWithBotSessions]}
        selectedProject={projectWithBotSessions}
        selectedSession={projectWithBotSessions.sessions![1]}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );

    const afeiToggle = screen.getByRole('button', { name: secondBot.name });
    expect(afeiToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('阿菲巡检对话')).toBeTruthy();
    expect(releaseToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('发布检查对话')).toBeNull();
  });

  test('SidebarBotsList renders cached Bots immediately on remount while revalidating silently and keeps cache on background refresh failure', async () => {
    const updatedBot: BotSummary = {
      ...SAMPLE_BOT,
      botId: 'bot-updated',
      slug: 'updated-guard',
      name: '热更新守卫',
    };

    let resolveSecondFetch!: (response: Response) => void;
    const secondFetchPromise = new Promise<Response>((resolve) => {
      resolveSecondFetch = resolve;
    });

    const listSpy = vi
      .spyOn(api.bots, 'list')
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }))
      .mockReturnValueOnce(secondFetchPromise)
      .mockResolvedValueOnce(jsonResponse({ success: false, error: { message: 'Temporary outage' } }, 503));

    const firstMount = render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    firstMount.unmount();

    // Second mount hits cache on the very first render without showing the loading spinner,
    // even while the background refresh is still pending.
    const secondMount = render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );
    expect(screen.getByText('发布检查')).toBeTruthy();
    expect(screen.queryByText('Loading bots...')).toBeNull();

    // Resolving the background refresh replaces the cached list seamlessly.
    resolveSecondFetch(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT, updatedBot] } }));
    await waitFor(() => expect(screen.getByText('热更新守卫')).toBeTruthy());
    secondMount.unmount();

    // A failed background refresh keeps the previously cached Bots instead of replacing them with an error card.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );
    expect(screen.getByText('热更新守卫')).toBeTruthy();
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(warnSpy).toHaveBeenCalled());
    expect(screen.getByText('热更新守卫')).toBeTruthy();
    expect(screen.queryByText('Failed to load Bots')).toBeNull();
  });

  test('AUTH_ACCOUNT_CHANGED_EVENT clears cached Bot lists and discards stale in-flight responses', async () => {
    let resolveStaleFetch!: (response: Response) => void;
    const staleFetchPromise = new Promise<Response>((resolve) => {
      resolveStaleFetch = resolve;
    });
    let resolveFreshFetch!: (response: Response) => void;
    const freshFetchPromise = new Promise<Response>((resolve) => {
      resolveFreshFetch = resolve;
    });

    vi.spyOn(api.bots, 'list')
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }))
      .mockReturnValueOnce(staleFetchPromise)
      .mockReturnValueOnce(freshFetchPromise);

    const firstMount = render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    firstMount.unmount();

    // Mount with cache active so second fetch is in flight, then switch account mid-flight.
    render(
      <SidebarBotsList
        projects={[SAMPLE_PROJECT]}
        selectedProject={SAMPLE_PROJECT}
        selectedSession={null}
        searchFilter=""
        activeSessions={new Set()}
        onOpenBotSession={vi.fn()}
        onProjectsRefresh={vi.fn()}
      />,
    );
    expect(screen.getByText('发布检查')).toBeTruthy();

    window.dispatchEvent(new Event(AUTH_ACCOUNT_CHANGED_EVENT));

    // Cache is cleared immediately and loading state returns until the new account's fetch settles.
    await waitFor(() => expect(screen.getByText('Loading bots...')).toBeTruthy());
    expect(screen.queryByText('发布检查')).toBeNull();

    // Late response from the previous account must be ignored.
    resolveStaleFetch(jsonResponse({ success: true, data: { bots: [SAMPLE_BOT] } }));
    await Promise.resolve();
    expect(screen.queryByText('发布检查')).toBeNull();

    const nextAccountBot: BotSummary = {
      ...SAMPLE_BOT,
      botId: 'bot-next-account',
      slug: 'next-account-bot',
      name: '新账号 Bot',
    };
    resolveFreshFetch(jsonResponse({ success: true, data: { bots: [nextAccountBot] } }));
    await waitFor(() => expect(screen.getByText('新账号 Bot')).toBeTruthy());
  });
});

describe('BotProfileProposalCard & BotBootstrapEmptyState', () => {
  test('BotProfileProposalCard applies L0 and suggested workbench atomically in one PUT and exposes follow-up actions', async () => {
    const updateSpy = vi.spyOn(api.bots, 'update').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: { ...SAMPLE_BOT, soulPrompt: '精简守则 L0' } } }),
    );
    const patchSpy = vi.spyOn(api.bots, 'patchWorkingState');
    const onContinueTuning = vi.fn();
    const onClearContext = vi.fn();

    render(
      <BotProfileProposalCard
        toolInput={{
          soulPrompt: '精简守则 L0',
          summary: '• 把关发版门禁\n• 改动前先确认',
          suggestedGoals: ['完成本周发版清单'],
          suggestedWakeupNote: '明日检查 CI',
        }}
        toolResult={{
          content: JSON.stringify({
            status: 'proposed',
            botId: 'bot-release',
            botName: '发布检查',
            soulPrompt: '精简守则 L0',
            summary: '• 把关发版门禁\n• 改动前先确认',
            suggestedGoals: ['完成本周发版清单'],
            suggestedWakeupNote: '明日检查 CI',
          }),
        }}
        onContinueTuning={onContinueTuning}
        onClearContext={onClearContext}
      />,
    );

    // Strictly read-only before explicit user confirmation.
    expect(updateSpy).not.toHaveBeenCalled();
    expect(patchSpy).not.toHaveBeenCalled();
    expect(screen.getByText('发布检查 · Persona & SOP Draft')).toBeTruthy();
    expect(screen.getByText('完成本周发版清单')).toBeTruthy();

    // Continue refining button is offered before applying.
    fireEvent.click(screen.getByRole('button', { name: 'Continue refining' }));
    expect(onContinueTuning).toHaveBeenCalledTimes(1);

    // Full persona text stays collapsed until toggled open.
    expect(screen.queryByText('精简守则 L0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show full persona instructions' }));
    expect(screen.getByText('精简守则 L0')).toBeTruthy();

    // Clicking Apply persists both soulPrompt and workingState in a single atomic PUT
    // and collapses the card body into a compact receipt row that survives remounts.
    fireEvent.click(screen.getByRole('button', { name: 'Apply persona' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('bot-release', {
      soulPrompt: '精简守则 L0',
      workingState: {
        activeGoals: ['完成本周发版清单'],
        nextWakeupNote: '明日检查 CI',
      },
    }));
    expect(patchSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('Applied')).toBeTruthy());
    expect(screen.queryByText('精简守则 L0')).toBeNull();
    expect(screen.queryByText('完成本周发版清单')).toBeNull();

    // After applying, one-click /clear button is offered on the compact receipt bar.
    fireEvent.click(screen.getByRole('button', { name: 'Run /clear now' }));
    expect(onClearContext).toHaveBeenCalledTimes(1);
  });

  test('BotProfileProposalCard blocks applying when MCP rejected the proposal even if fallbackBotId and toolInput are present', () => {
    const updateSpy = vi.spyOn(api.bots, 'update');

    render(
      <BotProfileProposalCard
        toolInput={{
          soulPrompt: '超长目标人设',
          summary: '• 超长目标摘要',
          suggestedGoals: ['目标 A'],
        }}
        toolResult={{
          isError: true,
          content: JSON.stringify({
            error: 'Bot working_state_json exceeds 2048 bytes (2220 bytes).',
            code: 'BOT_WORKING_STATE_TOO_LARGE',
          }),
        }}
        fallbackBotId="bot-release"
      />,
    );

    expect(screen.getByText('Rejected')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('2048 bytes');
    const applyButton = screen.getByRole('button', { name: 'Apply persona' }) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
    fireEvent.click(applyButton);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  test('BotProfileProposalCard offers Start new chat after applying on engines without /clear support', async () => {
    vi.spyOn(api.bots, 'update').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: { ...SAMPLE_BOT, soulPrompt: 'ZCode L0' } } }),
    );
    const onStartNewSession = vi.fn().mockResolvedValue(undefined);

    render(
      <BotProfileProposalCard
        toolInput={{
          soulPrompt: 'ZCode L0',
          summary: '• 适用 ZCode/Codex',
        }}
        toolResult={{
          content: JSON.stringify({
            status: 'proposed',
            botId: 'bot-release',
            botName: '发布检查',
            soulPrompt: 'ZCode L0',
            summary: '• 适用 ZCode/Codex',
            suggestedGoals: [],
            suggestedWakeupNote: '',
          }),
        }}
        onStartNewSession={onStartNewSession}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Apply persona' }));
    await waitFor(() => expect(screen.getByText('Applied')).toBeTruthy());

    const startNewButton = screen.getByRole('button', { name: 'Start new chat' });
    fireEvent.click(startNewButton);
    await waitFor(() => expect(onStartNewSession).toHaveBeenCalledWith('bot-release'));
  });

  test('BotProfileProposalCard reads canonical backend-normalized toolUseResult and enables Apply + Start new chat', async () => {
    const updateSpy = vi.spyOn(api.bots, 'update').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: { ...SAMPLE_BOT, soulPrompt: 'Codex L0' } } }),
    );
    const onStartNewSession = vi.fn().mockResolvedValue(undefined);
    const innerPayload = {
      status: 'proposed',
      botId: 'bot-release',
      botName: '发布检查',
      soulPrompt: 'Codex L0',
      summary: '• Codex 归一化提案',
      suggestedGoals: ['核对 Codex 发布流程'],
      suggestedWakeupNote: '',
    };

    render(
      <BotProfileProposalCard
        toolInput={{
          soulPrompt: 'Codex L0',
          summary: '• Codex 归一化提案',
          suggestedGoals: ['核对 Codex 发布流程'],
        }}
        toolResult={{
          isError: false,
          content: JSON.stringify(innerPayload),
          toolUseResult: innerPayload,
        }}
        onStartNewSession={onStartNewSession}
      />,
    );

    const applyButton = screen.getByRole('button', { name: 'Apply persona' }) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);

    fireEvent.click(applyButton);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('bot-release', {
      soulPrompt: 'Codex L0',
      workingState: { activeGoals: ['核对 Codex 发布流程'] },
    }));
    await waitFor(() => expect(screen.getByText('Applied')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Start new chat' }));
    await waitFor(() => expect(onStartNewSession).toHaveBeenCalledWith('bot-release'));
  });

  test('BotProfileProposalCard blocks applying when backend-normalized toolResult carries isError and structured error', () => {
    const updateSpy = vi.spyOn(api.bots, 'update');

    render(
      <BotProfileProposalCard
        toolInput={{
          soulPrompt: '超长目标人设',
          summary: '• Codex 归一化错误测试',
        }}
        toolResult={{
          isError: true,
          content: JSON.stringify({
            error: 'Bot working_state_json exceeds 2048 bytes (2220 bytes).',
            code: 'BOT_WORKING_STATE_TOO_LARGE',
          }),
          toolUseResult: {
            error: 'Bot working_state_json exceeds 2048 bytes (2220 bytes).',
            code: 'BOT_WORKING_STATE_TOO_LARGE',
          },
        }}
        fallbackBotId="bot-release"
      />,
    );

    expect(screen.getByText('Rejected')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('2048 bytes');
    const applyButton = screen.getByRole('button', { name: 'Apply persona' }) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
    fireEvent.click(applyButton);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  test('BotBootstrapEmptyState guides empty-L0 Bots with preset pills and shows ready card once configured', async () => {
    const emptySoulBot: BotSummary = { ...SAMPLE_BOT, soulPrompt: '', name: '阿菲' };
    vi.spyOn(api.bots, 'get').mockResolvedValueOnce(
      jsonResponse({ success: true, data: { bot: emptySoulBot } }),
    );
    const onSendPrompt = vi.fn();

    const firstView = render(
      <BotBootstrapEmptyState botId={emptySoulBot.botId} onSendPrompt={onSendPrompt} />,
    );

    await waitFor(() => expect(screen.getByText('Set up 阿菲 through chat')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Release & Code Review Guard/ }));
    expect(onSendPrompt).toHaveBeenCalledWith(expect.stringContaining('bot_profile_propose'));
    firstView.unmount();

    // Configured Bot shows ready card with existing goals and persona tuning shortcut.
    vi.spyOn(api.bots, 'get').mockResolvedValueOnce(
      jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }),
    );
    render(
      <BotBootstrapEmptyState botId={SAMPLE_BOT.botId} onSendPrompt={onSendPrompt} />,
    );
    await waitFor(() => expect(screen.getByText('核对发版前迁移脚本')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Tune persona in chat' }));
    expect(onSendPrompt).toHaveBeenCalledTimes(2);
  });

  test('P2-5: BotProfileProposalCard keeps same-persona proposals actionable when suggestedGoals or proposalId differ', async () => {
    const updateSpy = vi.spyOn(api.bots, 'update').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }),
    );

    render(
      <BotProfileProposalCard
        currentBotSoulPrompt={SAMPLE_BOT.soulPrompt}
        toolInput={{
          soulPrompt: SAMPLE_BOT.soulPrompt,
          summary: '• 保持原人设，更新阶段主线目标',
          suggestedGoals: ['新的阶段目标 B'],
          suggestedWakeupNote: '明早核对新目标',
        }}
        toolResult={{
          isError: false,
          content: JSON.stringify({
            status: 'proposed',
            proposalId: 'prop-new-goals-2',
            tracksConfirmation: true,
            botId: SAMPLE_BOT.botId,
            botName: SAMPLE_BOT.name,
            soulPrompt: SAMPLE_BOT.soulPrompt,
            summary: '• 保持原人设，更新阶段主线目标',
            suggestedGoals: ['新的阶段目标 B'],
            suggestedWakeupNote: '明早核对新目标',
          }),
        }}
      />,
    );

    // Must NOT falsely collapse as Applied even though currentBotSoulPrompt matches soulPrompt.
    expect(screen.queryByText('Applied')).toBeNull();
    const applyButton = screen.getByRole('button', { name: 'Apply persona' }) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);

    fireEvent.click(applyButton);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(SAMPLE_BOT.botId, {
      soulPrompt: SAMPLE_BOT.soulPrompt,
      proposalId: 'prop-new-goals-2',
      workingState: {
        activeGoals: ['新的阶段目标 B'],
        nextWakeupNote: '明早核对新目标',
      },
    }));
    await waitFor(() => expect(screen.getByText('Applied')).toBeTruthy());
  });

  test('BotMemoryPanel renders localized workspace sync failure notice instead of raw backend error text', async () => {
    const syncBrokenBot: BotSummary = {
      ...SAMPLE_BOT,
      workspaceSyncError: 'ENOTDIR: not a directory, mkdir /tmp/raw-internal-path/.bot/episodes',
    };
    vi.spyOn(api.bots, 'get').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: syncBrokenBot } }),
    );
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { records: [], total: 0, limit: 20, offset: 0, hasMore: false },
      }),
    );

    render(
      <BotMemoryPanel
        botId={syncBrokenBot.botId}
        initialBot={syncBrokenBot}
        onClose={vi.fn()}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Workspace Markdown sync failed');
    expect(alert.textContent).not.toContain('ENOTDIR');
  });

  test('P1-2: BotDeleteConfirmDialog accurately describes .bot/ retention vs irreversible deletion and keeps modal open on .bot/ cleanup failure', async () => {
    const archivedBot: BotSummary = { ...SAMPLE_BOT, status: 'archived' };
    const onClose = vi.fn();
    const onDeleted = vi.fn();

    vi.spyOn(api.bots, 'delete').mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          botId: archivedBot.botId,
          projectPath: archivedBot.projectPath,
          unboundSessionCount: 1,
          deletedJobCount: 2,
          workspaceMetaCleaned: false,
          workspaceMetaCleanupError: 'EACCES: permission denied',
        },
      }),
    );

    render(
      <BotDeleteConfirmDialog
        bot={archivedBot}
        onClose={onClose}
        onDeleted={onDeleted}
      />,
    );

    // Default notice accurately states `.bot/` is kept and checkbox warns about irreversible deletion of persona, memory, and ledger.
    expect(screen.getByText(/Keeps the entire \.bot\/ directory by default \(including \.bot\/AGENTS\.md persona, \.bot\/MEMORY\.md long-term memory, and ledger\)/)).toBeTruthy();
    expect(screen.getByText(/Also permanently delete workspace \.bot\/ directory \(persona & memory\)/)).toBeTruthy();
    expect(screen.getByText(/\.bot\/AGENTS\.md persona, \.bot\/MEMORY\.md long-term memory, the sole memory ledger \(\.bot\/ledger\.jsonl\)/)).toBeTruthy();

    const checkbox = screen.getByRole('checkbox');
    const label = checkbox.closest('label');
    expect(label?.className).not.toContain('border-destructive/60');
    fireEvent.click(checkbox);
    expect(label?.className).toContain('border-destructive/60');
    expect(label?.className).toContain('bg-destructive/5');
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    // When `.bot/` cleanup fails, dialog MUST stay open with an alert instead of silently closing.
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('/workspaces/cloudcli/.bot');
    expect(alert.textContent).toContain('EACCES: permission denied');
    expect(onClose).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();

    // Closing the warning finalizes the deletion callback cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onDeleted).toHaveBeenCalledWith(archivedBot, { deletedJobCount: 2, unboundSessionCount: 1 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('disables stale memory row actions while a filter reload is in flight so keyboard/click cannot invalidate stale rows', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    const invalidateSpy = vi.spyOn(api.bots, 'invalidateMemory');

    let resolveFilteredList!: (response: Response) => void;
    const pendingFilteredPromise = new Promise<Response>((resolve) => {
      resolveFilteredList = resolve;
    });

    vi.spyOn(api.bots, 'listMemory').mockImplementation((_botId, filter = {}) => {
      if (filter.category === 'decision') {
        return pendingFilteredPromise;
      }
      return Promise.resolve(jsonResponse({
        success: true,
        data: { records: [SAMPLE_MEMORY], total: 1, limit: 20, offset: 0, hasMore: false },
      }));
    });

    render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={vi.fn()}
        onNavigateToSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    await waitFor(() => expect(screen.getByText('优先校验数据库增量迁移回滚')).toBeTruthy());

    // Trigger a category filter switch whose response stays pending.
    fireEvent.click(screen.getByRole('button', { name: 'All categories' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Decision' }));

    const invalidateBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Invalidate' }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      return btn;
    });
    const sourceSessionBtn = screen.getByRole('button', { name: 'Source session' }) as HTMLButtonElement;
    expect(sourceSessionBtn.disabled).toBe(true);

    fireEvent.click(invalidateBtn);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Finish the pending filter load so no open handle leaks.
    resolveFilteredList(jsonResponse({
      success: true,
      data: { records: [SAMPLE_MEMORY], total: 1, limit: 20, offset: 0, hasMore: false },
    }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Invalidate' }) as HTMLButtonElement).disabled).toBe(false));
  });

  test('renders Activity timeline tab with type filter, expandable dream breakdown, source jump, and read-only cold archive preview', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    vi.mocked(api.bots.getAgenda).mockResolvedValue(jsonResponse({ success: true, data: SAMPLE_AGENDA_BOARD }));
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({ success: true, data: { records: [], total: 0, limit: 20, offset: 0, hasMore: false } }),
    );
    vi.spyOn(api.bots, 'listKnowledgeNotes').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          notes: [],
          archiveNote: {
            slug: 'memory-archive',
            title: 'Archived Core Memory',
            relPath: '.bot/knowledge/memory-archive.md',
            updatedAtMs: Date.now(),
            sizeBytes: 120,
          },
          dreamState: null,
          isDreaming: false,
        },
      }),
    );
    vi.spyOn(api.bots, 'getKnowledgeNote').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          note: {
            slug: 'memory-archive',
            title: 'Archived Core Memory',
            relPath: '.bot/knowledge/memory-archive.md',
            updatedAtMs: Date.now(),
            sizeBytes: 120,
            content: '# Archived\n- 早期已归档记忆',
          },
        },
      }),
    );
    const listActivitySpy = vi.spyOn(api.bots, 'listActivity').mockImplementation(async (_botId, params) => {
      const allItems = [
        {
          id: 'act-dream-1',
          botId: SAMPLE_BOT.botId,
          type: 'dream',
          status: 'completed',
          trigger: 'scheduled',
          atMs: Date.now() - 60_000,
          durationMs: 4200,
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          summary: '精简了 3 条冗余规则并拆分出 1 篇专题笔记',
          details: {
            upsertedFacts: ['发版前先核对迁移脚本'],
            upsertedNotes: ['deployment-notes'],
            cleanedEpisodes: ['2026-12-20'],
            backupDir: '.bot/backups/dream-20261226',
          },
        },
        {
          id: 'act-job-1',
          botId: SAMPLE_BOT.botId,
          type: 'scheduled_job',
          status: 'completed',
          trigger: 'scheduled',
          atMs: Date.now() - 120_000,
          summary: '每日系统巡检',
          sessionId: 'sess-job-1',
        },
      ];
      const filtered = params?.type ? allItems.filter((item) => item.type === params.type) : allItems;
      return jsonResponse({
        success: true,
        data: { entries: filtered, total: filtered.length, hasMore: false },
      });
    });

    const onNavigateToSession = vi.fn();
    render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={vi.fn()}
        onNavigateToSession={onNavigateToSession}
      />,
    );

    // 1) Inspect cold archive under Memory tab
    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    fireEvent.click(await screen.findByText('Topic Notes & Cold Archive'));
    fireEvent.click(await screen.findByText(/Cold Archive \(Read-only\)/));
    expect(await screen.findByText(/早期已归档记忆/)).toBeTruthy();

    // 2) Switch to Activity tab, expand dream breakdown, jump to scheduled job session, and filter by Dreaming
    fireEvent.click(screen.getByRole('tab', { name: /Activity/ }));
    expect(await screen.findByText('精简了 3 条冗余规则并拆分出 1 篇专题笔记')).toBeTruthy();
    expect(screen.getByText('每日系统巡检')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Source session' }));
    expect(onNavigateToSession).toHaveBeenCalledWith('sess-job-1');

    fireEvent.click(screen.getByText('View change details'));
    expect(await screen.findByText(/deployment-notes/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dreaming' }));
    await waitFor(() => expect(listActivitySpy).toHaveBeenCalledWith(SAMPLE_BOT.botId, expect.objectContaining({ type: 'dream' })));
    await waitFor(() => expect(screen.queryByText('每日系统巡检')).toBeNull());
  });

  test('a knowledge or activity request that throws a non-Error reports a translated message', async () => {
    await switchLanguage('zh-CN');
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({ success: true, data: { records: [], total: 0, limit: 20, offset: 0, hasMore: false } }),
    );
    // Rejected with a string, so neither hook has an `Error.message` to show and must fall back.
    vi.spyOn(api.bots, 'listKnowledgeNotes').mockRejectedValue('socket hung up');
    vi.spyOn(api.bots, 'listActivity').mockRejectedValue('socket hung up');

    render(<BotMemoryPanel botId={SAMPLE_BOT.botId} initialBot={SAMPLE_BOT} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('tab', { name: /长期记忆/ }));
    expect(await screen.findByText('加载专题笔记失败。')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: '动态' }));
    expect(await screen.findByText('加载后台动态失败。')).toBeTruthy();
  });

  test('BotFormModal Automation & Memory tab loads and saves per-Bot dreaming and autonomous check settings', async () => {
    vi.spyOn(api.bots, 'getAutomationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            botId: SAMPLE_BOT.botId,
            schedulerEnabled: true,
            agendaEnabled: true,
            timezone: 'Asia/Shanghai',
            quietStart: '22:00',
            quietEnd: '08:00',
            maxDailyChecks: 12,
            dailyRuns: 2,
            actionEnabled: true,
            maxDailyActions: 6,
            dailyActionRuns: 1,
            notifyEnabled: true,
            notifyIm: true,
            waitingRemindIntervalHours: 8,
            waitingMaxReminders: 2,
            lastCheckAt: null,
            dreamEnabled: false,
            dreamWindowStart: '04:00',
            dreamWindowEnd: '06:00',
            dreamModelMode: 'follow_consolidation',
            dreamProvider: null,
            dreamModel: null,
            dreamEffort: null,
            boundJobs: [
              {
                id: 'job-1',
                name: '每日磁盘巡检',
                cronExpression: '0 9 * * *',
                timezone: 'Asia/Shanghai',
                enabled: true,
                lastStatus: 'succeeded',
                lastRunAt: '2026-12-26T01:00:00.000Z',
                nextRunAt: '2026-12-27T01:00:00.000Z',
              },
            ],
          },
        },
      }),
    );
    const updateAutomationSpy = vi.spyOn(api.bots, 'updateAutomationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            botId: SAMPLE_BOT.botId,
            schedulerEnabled: true,
            agendaEnabled: true,
            timezone: 'Asia/Shanghai',
            quietStart: '22:00',
            quietEnd: '08:00',
            maxDailyChecks: 8,
            dailyRuns: 2,
            actionEnabled: true,
            maxDailyActions: 4,
            dailyActionRuns: 1,
            notifyEnabled: true,
            notifyIm: false,
            waitingRemindIntervalHours: 12,
            waitingMaxReminders: 3,
            lastCheckAt: null,
            agendaModelMode: 'bot_default',
            agendaProvider: null,
            agendaModel: null,
            agendaEffort: null,
            resolvedAgendaEngine: {
              provider: 'claude',
              model: 'claude-sonnet-4-6',
              effort: null,
              source: 'bot_default',
            },
            dreamEnabled: true,
            dreamWindowStart: '03:00',
            dreamWindowEnd: '05:00',
            dreamModelMode: 'bot_default',
            dreamProvider: null,
            dreamModel: null,
            dreamEffort: null,
            resolvedDreamEngine: {
              provider: 'claude',
              model: 'claude-sonnet-4-6',
              effort: null,
              source: 'bot_default',
            },
            boundJobs: [],
          },
        },
      }),
    );

    render(
      <BotFormModal
        isOpen
        bot={SAMPLE_BOT}
        projects={[SAMPLE_PROJECT]}
        existingBots={[SAMPLE_BOT]}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Automation & Memory' }));
    expect(await screen.findByText('每日磁盘巡检')).toBeTruthy();

    // Dreaming details stay collapsed while the toggle is off, then expand once enabled.
    expect(screen.queryByLabelText('Window start')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Enable scheduled dreaming for this Bot' }));
    fireEvent.change(screen.getByLabelText('Window start'), { target: { value: '03:00' } });
    fireEvent.change(screen.getByLabelText('Window end'), { target: { value: '05:00' } });
    const followBotButtons = screen.getAllByRole('button', { name: 'Follow this Bot' });
    expect(followBotButtons).toHaveLength(2);
    fireEvent.click(followBotButtons[0]!);
    fireEvent.click(followBotButtons[1]!);
    fireEvent.change(screen.getByLabelText('Daily check cap'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Daily action cap'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Also push to Slack / WeChat' }));
    fireEvent.change(screen.getByLabelText('Waiting re-remind interval (hours)'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Max waiting reminders'), { target: { value: '3' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save Automation Settings' }));
    await waitFor(() =>
      expect(updateAutomationSpy).toHaveBeenCalledWith(
        SAMPLE_BOT.botId,
        expect.objectContaining({
          agendaModelMode: 'bot_default',
          actionEnabled: true,
          maxDailyActions: 4,
          notifyEnabled: true,
          notifyIm: false,
          waitingRemindIntervalHours: 12,
          waitingMaxReminders: 3,
          dreamEnabled: true,
          dreamWindowStart: '03:00',
          dreamWindowEnd: '05:00',
          dreamModelMode: 'bot_default',
          maxDailyChecks: 8,
        }),
      ),
    );
  });

  test('renders memory source badges, Undo button for active and invalidated records, pending dream proposal review card, and Activity 7d summary with Auto Title filter', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    vi.mocked(api.bots.getAgenda).mockResolvedValue(jsonResponse({ success: true, data: SAMPLE_AGENDA_BOARD }));
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          records: [
            {
              recordId: 'rec-active-1',
              botId: SAMPLE_BOT.botId,
              tier: 'semantic',
              category: 'decision',
              content: '发布前必须检查迁移脚本',
              importance: 4,
              tags: [],
              invalidated: false,
              recordedAtMs: Date.now() - 10_000,
              sourceType: 'auto_consolidator',
              trustLevel: 'inferred',
              lastOpId: 'op-active-1',
            },
            {
              recordId: 'rec-inv-1',
              botId: SAMPLE_BOT.botId,
              tier: 'semantic',
              category: 'preference',
              content: '已作废的旧偏好',
              importance: 4,
              tags: [],
              invalidated: true,
              recordedAtMs: Date.now() - 20_000,
              sourceType: 'user_direct',
              trustLevel: 'verified',
              lastOpId: 'op-inv-1',
            },
          ],
          total: 2,
          limit: 20,
          offset: 0,
          hasMore: false,
        },
      }),
    );
    const undoSpy = vi.spyOn(api.bots, 'undoMemoryOp').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          undoOpId: 'undo-op-1',
          targetOpId: 'op-active-1',
          action: 'invalidated_upsert',
          deduplicated: false,
        },
      }),
    );
    const proposalSummary = {
      proposalId: 'prop-123',
      createdAtMs: Date.now() - 5_000,
      trigger: 'auto' as const,
      summary: '清理过期专题 notes',
      riskReasons: ['delete_knowledge_notes' as const],
      stats: { coreUpserted: 0, coreRetired: 1, knowledgeUpserted: 0, knowledgeDeleted: 1, episodesCleaned: 0 },
      deleteKnowledgeSlugs: ['old-topic'],
      cleanupEpisodeDateKeys: [],
      upsertFactsPreview: [],
    };
    vi.spyOn(api.bots, 'listKnowledgeNotes').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          notes: [],
          archiveNote: null,
          dreamState: {
            lastDreamAtMs: Date.now() - 5_000,
            lastTrigger: 'auto',
            lastInputHash: 'abc',
            lastSummary: '待确认',
            lastStats: proposalSummary.stats,
            lastBackupDir: null,
            lastStatus: 'pending_review',
            lastError: null,
            pendingProposal: proposalSummary,
          },
          isDreaming: false,
        },
      }),
    );
    const applyProposalSpy = vi.spyOn(api.bots, 'applyDreamProposal').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          status: 'completed',
          botId: SAMPLE_BOT.botId,
          trigger: 'manual',
          summary: '已应用',
          stats: proposalSummary.stats,
          backupDir: '.bot/dream-backups/x',
          ranAtMs: Date.now(),
        },
      }),
    );
    const dismissProposalSpy = vi.spyOn(api.bots, 'dismissDreamProposal').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          dismissed: true,
          dreamState: {
            lastDreamAtMs: Date.now() - 5_000,
            lastTrigger: 'auto',
            lastInputHash: 'abc',
            lastSummary: '已驳回',
            lastStats: proposalSummary.stats,
            lastBackupDir: null,
            lastStatus: 'skipped',
            lastError: null,
            pendingProposal: null,
          },
        },
      }),
    );
    const listActivitySpy = vi.spyOn(api.bots, 'listActivity').mockImplementation(async (_botId, params) => {
      const entries = [
        {
          id: 'act-title-1',
          botId: SAMPLE_BOT.botId,
          type: 'title_generation' as const,
          status: 'completed' as const,
          trigger: 'manual' as const,
          atMs: Date.now() - 10_000,
          durationMs: 420,
          summary: '生成会话标题：修复构建缓存',
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, costUsd: 0.004 },
        },
      ];
      const filtered = params?.type ? entries.filter((e) => e.type === params.type) : entries;
      return jsonResponse({
        success: true,
        data: {
          entries: filtered,
          total: filtered.length,
          hasMore: false,
          summary: {
            windowDays: 7,
            totalRuns: 5,
            totalTokens: 1500,
            totalCostUsd: 0.012,
            byType: {},
          },
        },
      });
    });

    render(<BotMemoryPanel botId={SAMPLE_BOT.botId} initialBot={SAMPLE_BOT} onClose={vi.fn()} />);

    // Memory tab: source badges + Undo buttons on both active and invalidated cards + dream proposal card
    fireEvent.click(screen.getByRole('tab', { name: /Memory/ }));
    expect(await screen.findByText('Auto-consolidator')).toBeTruthy();
    expect(screen.getByText('Direct edit')).toBeTruthy();
    expect(screen.getByText('High-risk dreaming changes awaiting review')).toBeTruthy();
    expect(screen.getByText('Deletes topic notes')).toBeTruthy();

    const undoButtons = screen.getAllByRole('button', { name: 'Undo' });
    expect(undoButtons.length).toBe(2);
    fireEvent.click(undoButtons[0]!);
    await waitFor(() => expect(undoSpy).toHaveBeenCalledWith(SAMPLE_BOT.botId, 'op-active-1'));

    fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(applyProposalSpy).toHaveBeenCalledWith(SAMPLE_BOT.botId, 'prop-123'));

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(dismissProposalSpy).toHaveBeenCalledWith(SAMPLE_BOT.botId, 'prop-123'));

    // Activity tab: 7d rolling summary, token/cost badges, Auto Title filter pill
    fireEvent.click(screen.getByRole('tab', { name: /Activity/ }));
    expect(await screen.findByText(/7d: 5 runs · 1\.5k tok/)).toBeTruthy();
    expect(screen.getByText('150 tok')).toBeTruthy();
    expect(screen.getByText('$0.0040')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Auto Title' }));
    await waitFor(() =>
      expect(listActivitySpy).toHaveBeenCalledWith(
        SAMPLE_BOT.botId,
        expect.objectContaining({ type: 'title_generation' }),
      ),
    );
  });
});

test('profile receipts collapse from the history result without browser storage', () => {
  render(<BotProfileProposalCard toolInput={{}} toolResult={{ toolUseResult: {
    status: 'proposed', proposalId: 'history-id', botId: 'bot-a', soulPrompt: 'draft',
    appliedAt: '2026-12-24T12:00:00Z', tracksConfirmation: true,
  } }} />);
  expect(screen.getByText('Applied')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Apply persona' })).toBeNull();
});

test('explicitly applying an older proposal includes its original session for verification', async () => {
  const update = vi.spyOn(api.bots, 'update').mockResolvedValue(
    jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }),
  );
  const legacy = {
    proposalId: 'ae004df4-2aba-4184-bf20-a98efeac2dbc',
    legacyProposalSessionId: 'session-legacy',
    soulPrompt: 'legacy draft',
  };
  render(<BotProfileProposalCard toolInput={{}} toolResult={{ toolUseResult: {
    status: 'proposed', botId: SAMPLE_BOT.botId, ...legacy,
  } }} />);
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Apply persona' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(SAMPLE_BOT.botId, legacy));
  expect(await screen.findByText('Applied')).toBeTruthy();
});
