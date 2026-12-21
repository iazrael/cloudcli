import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { BOT_WORKING_STATE_MAX_BYTES } from '@/shared/constants';
import type { BotMemoryInspectRecord, BotSummary, Project } from '@/shared/types';
import { i18n, initI18n } from '@/modules/i18n';
import { BotFormModal } from '@/modules/bots/BotFormModal';
import { BotMemoryPanel } from '@/modules/bots/BotMemoryPanel';
import { BotSessionBar } from '@/modules/bots/BotSessionBar';
import { ProjectDeleteBotsWarning } from '@/modules/bots/ProjectDeleteBotsWarning';
import { SidebarBotsList } from '@/modules/bots/SidebarBotsList';
import { measureWorkingStateBytes } from '@/modules/bots/utils/workingStateBytes';

await initI18n();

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

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.restoreAllMocks();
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
  test('defaults to default approval and requires explicit confirmation for bypassPermissions', async () => {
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

    const permissionSelect = screen.getByLabelText('Permission ceiling') as HTMLSelectElement;
    expect(permissionSelect.value).toBe('default');

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Nightly Guard' } });
    fireEvent.change(permissionSelect, { target: { value: 'bypassPermissions' } });

    expect(screen.getByText('Unattended bypass permission warning')).toBeTruthy();
    const submitBtn = screen.getByRole('button', { name: 'Create Bot' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    const confirmCheckbox = screen.getByRole('checkbox');
    fireEvent.click(confirmCheckbox);
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));

    const submittedBody = createSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(submittedBody.permissionMode).toBe('bypassPermissions');
    expect(submittedBody.allowUnattendedElevation).toBe(true);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('shows L0 frozen-snapshot notice when editing soulPrompt', async () => {
    const updateSpy = vi.spyOn(api.bots, 'update').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: { ...SAMPLE_BOT, soulPrompt: 'Updated L0' } } }),
    );
    const onSaved = vi.fn();

    render(
      <BotFormModal
        isOpen
        bot={SAMPLE_BOT}
        projects={[SAMPLE_PROJECT]}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );

    fireEvent.change(screen.getByLabelText('Role & persona instructions (L0)'), {
      target: { value: 'Updated L0' },
    });
    expect(
      screen.getByText('Editing L0 instructions will not change ongoing sessions until /clear or a new conversation.'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(onSaved).toHaveBeenCalledWith(expect.anything(), { l0Changed: true });
  });
});

describe('BotMemoryPanel', () => {
  test('enforces 2048-byte L1 ceiling and supports ledger query, source jump, invalidation, and rebuild', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    const patchSpy = vi.spyOn(api.bots, 'patchWorkingState').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }),
    );
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: { records: [SAMPLE_MEMORY], total: 1, limit: 20, offset: 0, hasMore: false },
      }),
    );
    const invalidateSpy = vi.spyOn(api.bots, 'invalidateMemory').mockResolvedValue(
      jsonResponse({ success: true, data: { opId: 'op-1', targetRecordId: 'mem-1', deduplicated: false } }),
    );
    const rebuildSpy = vi.spyOn(api.bots, 'rebuildMemory').mockResolvedValue(
      jsonResponse({ success: true, data: { indexedCount: 1, appliedOffset: 256 } }),
    );
    const onNavigateToSession = vi.fn();

    render(
      <BotMemoryPanel
        botId={SAMPLE_BOT.botId}
        initialBot={SAMPLE_BOT}
        onClose={vi.fn()}
        onNavigateToSession={onNavigateToSession}
      />,
    );

    // Oversized L1 disables Save Workbench and shows byte-over-limit warning.
    const wakeupInput = screen.getByLabelText('Next wakeup note');
    fireEvent.change(wakeupInput, { target: { value: '阻'.repeat(700) } });
    expect((screen.getByRole('button', { name: 'Save workbench' }) as HTMLButtonElement).disabled).toBe(true);

    // Valid L1 saves cleanly.
    fireEvent.change(wakeupInput, { target: { value: 'Check PR #86' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save workbench' }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    // Switch to Memory Ledger tab and verify source jump, invalidate, rebuild.
    fireEvent.click(screen.getByRole('tab', { name: /Memory Ledger/ }));
    await waitFor(() => expect(screen.getByText('优先校验数据库增量迁移回滚')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Source session' }));
    expect(onNavigateToSession).toHaveBeenCalledWith('sess-bot-1');

    fireEvent.click(screen.getByRole('button', { name: 'Invalidate' }));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/run \/clear or start a new chat/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Rebuild index' }));
    await waitFor(() => expect(rebuildSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Index rebuilt from ledger (1 active records).')).toBeTruthy();
  });
});

describe('BotSessionBar & SidebarBotsList & ProjectDeleteBotsWarning', () => {
  test('BotSessionBar shows read-only notice for paused Bot and allows one-click resume', async () => {
    const pausedBot: BotSummary = { ...SAMPLE_BOT, status: 'paused' };
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: pausedBot } }));
    const resumeSpy = vi.spyOn(api.bots, 'resume').mockResolvedValue(
      jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }),
    );
    const onToggleMemoryPanel = vi.fn();

    render(
      <BotSessionBar
        botId={pausedBot.botId}
        selectedProject={SAMPLE_PROJECT}
        isMemoryPanelOpen={false}
        onToggleMemoryPanel={onToggleMemoryPanel}
      />,
    );

    await waitFor(() => expect(screen.getByText('发布检查')).toBeTruthy());
    expect(screen.getByText(/This Bot is paused/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Workbench & Memory' }));
    expect(onToggleMemoryPanel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Resume Bot' }));
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledWith('bot-release'));
  });

  test('SidebarBotsList renders grouped Bots and opens/reuses Bot session on click', async () => {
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
    expect(screen.getByText(/Permanent deletion will also remove 1 Bot/)).toBeTruthy();
    expect(screen.getByText(/Archiving keeps all Bots and memory ledgers intact/)).toBeTruthy();
  });
});
