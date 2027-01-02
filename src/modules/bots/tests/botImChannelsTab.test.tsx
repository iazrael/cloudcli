import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import type { BotSummary, ImConnectionSummary } from '@/shared/types';
import { BotFormModal } from '@/modules/bots/BotFormModal';
import { BotImChannelsTab } from '@/modules/bots/BotImChannelsTab';

// cmdk relies on ResizeObserver and scrollIntoView when rendering UnifiedModelPicker under jsdom.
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

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'composer.effortTier.high') return '高';
      if (opts?.team) return `${key}:${String(opts.team)}`;
      if (opts?.error) return `${key}:${String(opts.error)}`;
      if (opts?.provider) return `${key}:${String(opts.provider)}`;
      return key;
    },
  }),
}));

const mockCatalogState: { catalog: Record<string, unknown> } = { catalog: {} };

vi.mock('@/shared/hooks/useProviderModelCatalog', () => ({
  useProviderModelCatalog: () => ({
    catalog: mockCatalogState.catalog,
    loading: false,
    reload: vi.fn(),
  }),
}));

vi.mock('@/modules/provider-auth', () => ({
  useProviderAuthStatus: () => ({
    providerAuthStatus: {},
    refreshProviderAuthStatuses: vi.fn(),
  }),
}));

const MOCK_BOT: BotSummary = {
  botId: 'bot-im-1',
  projectPath: '/tmp/workspace',
  slug: 'im-bot',
  name: '阿菲',
  avatar: null,
  status: 'active',
  defaultProvider: 'codex',
  defaultModel: null,
  defaultEffort: null,
  permissionMode: 'acceptEdits',
  soulPrompt: 'Helper bot',
  workingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
  scheduledJobCount: 0,
  enabledScheduledJobCount: 0,
  activeSessionCount: 0,
  latestSessionId: null,
  createdAt: '2026-12-24T00:00:00Z',
  updatedAt: '2026-12-24T00:00:00Z',
};

const jsonResponse = (body: unknown, ok = true, status = 200) =>
  new Response(JSON.stringify(body), {
    status: ok ? status : 400,
    headers: { 'content-type': 'application/json' },
  });

describe('BotFormModal IM tab visibility and BotImChannelsTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockCatalogState.catalog = {};
  });

  afterEach(() => {
    cleanup();
  });

  test('create mode of BotFormModal does not show settings tabs or IM config', () => {
    render(
      <BotFormModal
        isOpen
        bot={null}
        projects={[]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByRole('tab', { name: 'settingsTabs.im' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'settingsTabs.memory' })).toBeNull();
  });

  test('edit mode of BotFormModal renders 2 tabs (general + im) and switches to IM tab', async () => {
    vi.spyOn(api.imChannels, 'listByBot').mockResolvedValue(
      jsonResponse({ connections: [], health: { status: 'ready', autoConnectEnabled: true } }),
    );

    render(
      <BotFormModal
        isOpen
        bot={MOCK_BOT}
        projects={[]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: 'settingsTabs.general' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'settingsTabs.memory' })).toBeNull();
    const imTab = screen.getByRole('tab', { name: 'settingsTabs.im' });
    fireEvent.click(imTab);

    await waitFor(() => {
      expect(screen.getByText('im.title')).toBeTruthy();
    });
  });

  test('BotImChannelsTab tests draft, shows Codex acceptEdits warning, creates connection, manages bindings and resets conversation', async () => {
    const savedConnection: ImConnectionSummary = {
      connectionId: 'conn-1',
      platform: 'slack',
      displayName: 'Team Slack DM',
      externalInstallationId: 'T001:cred_1',
      workspaceId: 'T001',
      botId: MOCK_BOT.botId,
      enabled: true,
      status: 'connected',
      lastError: null,
      credentialRef: 'cred_1',
      credentialMask: 'bot:xoxb-…1234 | app:xapp-…5678',
      groupMode: 'disabled',
      allowedChannelIds: [],
      remotePermissionMode: 'acceptEdits',
      approvalTimeoutMs: 600_000,
      maxQueueDepth: 5,
      inboxTtlMs: 900_000,
      configVersion: 1,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    };

    let connectionsState: ImConnectionSummary[] = [];
    let bindingsState = [
      {
        bindingId: 'bind-1',
        connectionId: 'conn-1',
        workspaceId: 'T001',
        externalUserId: 'U001',
        principalUserId: 1,
        scope: 'dm_only' as const,
        enabled: true,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
    ];
    let convsState = [
      {
        conversationId: 'conv-1',
        connectionId: 'conn-1',
        workspaceId: 'T001',
        channelId: 'D001',
        conversationKind: 'dm' as const,
        canonicalThreadKey: 'dm:T001:D001:U001',
        botId: MOCK_BOT.botId,
        sessionId: 'sess-12345678',
        status: 'active' as const,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
    ];
    let reconciliationState = [
      {
        inboxId: 'inb-rec-1',
        connectionId: 'conn-1',
        channelId: 'D001',
        externalUserId: 'U001',
        sessionId: 'sess-12345678',
        runId: 'run-1',
        status: 'needs_reconciliation',
        errorCode: 'PROCESS_RESTARTED_MID_RUN',
        errorMessage: 'Restarted mid-run',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
    let failedOutboxState = [
      {
        outboxId: 'out-fail-1',
        inboxId: 'inb-1',
        connectionId: 'conn-1',
        segmentKey: 'final:0',
        channelId: 'D001',
        status: 'failed_permanent',
        attemptCount: 3,
        lastError: 'channel_not_found',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];

    vi.spyOn(api.imChannels, 'listByBot').mockImplementation(async () =>
      jsonResponse({
        connections: connectionsState,
        health: { status: 'ready', autoConnectEnabled: true },
      }),
    );
    vi.spyOn(api.imChannels, 'listBindings').mockImplementation(async () =>
      jsonResponse({ bindings: bindingsState }),
    );
    vi.spyOn(api.imChannels, 'listConversations').mockImplementation(async () =>
      jsonResponse({ conversations: convsState }),
    );
    vi.spyOn(api.imChannels, 'listIssues').mockImplementation(async () =>
      jsonResponse({
        reconciliationItems: reconciliationState,
        failedOutboxItems: failedOutboxState,
      }),
    );
    const ackInboxSpy = vi.spyOn(api.imChannels, 'acknowledgeInboxIssue').mockImplementation(async () => {
      reconciliationState = [];
      return jsonResponse({ acknowledged: true, inboxId: 'inb-rec-1' });
    });
    const ackOutboxSpy = vi.spyOn(api.imChannels, 'acknowledgeOutboxIssue').mockImplementation(async () => {
      failedOutboxState = [];
      return jsonResponse({ acknowledged: true, outboxId: 'out-fail-1' });
    });
    const testDraftSpy = vi.spyOn(api.imChannels, 'testDraft').mockResolvedValue(
      jsonResponse({
        result: { ok: true, platform: 'slack', workspaceId: 'T001', teamName: 'Atlas Team', botUserId: 'U_BOT' },
      }),
    );
    const createSpy = vi.spyOn(api.imChannels, 'create').mockImplementation(async () => {
      connectionsState = [savedConnection];
      return jsonResponse({ connection: savedConnection }, true, 201);
    });
    const createBindingSpy = vi.spyOn(api.imChannels, 'createBinding').mockImplementation(async () => {
      bindingsState = [
        ...bindingsState,
        {
          bindingId: 'bind-2',
          connectionId: 'conn-1',
          workspaceId: 'T001',
          externalUserId: 'U002',
          principalUserId: 1,
          scope: 'dm_only',
          enabled: true,
          createdAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
        },
      ];
      return jsonResponse({ binding: bindingsState[1] }, true, 201);
    });
    const resetConvSpy = vi.spyOn(api.imChannels, 'resetConversation').mockImplementation(async () => {
      convsState = [{ ...convsState[0], status: 'invalidated' as never }];
      return jsonResponse({ reset: true, conversation: convsState[0] });
    });

    render(<BotImChannelsTab bot={MOCK_BOT} />);

    await waitFor(() => {
      expect(screen.getByText('im.empty')).toBeTruthy();
    });

    // Open create form and fill Slack credentials
    fireEvent.click(screen.getByRole('button', { name: 'im.addConnection' }));
    fireEvent.change(screen.getByLabelText('im.displayNameLabel'), { target: { value: 'Team Slack DM' } });
    fireEvent.change(screen.getByLabelText('im.botTokenLabel'), { target: { value: 'xoxb-111111-1234' } });
    fireEvent.change(screen.getByLabelText('im.appTokenLabel'), { target: { value: 'xapp-111111-5678' } });

    // Test draft -> auto-fills Workspace ID
    expect(screen.getByText('im.permissionFollowBot')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'im.permissionCeilingLabel' }));
    expect(screen.queryByText('permissions.bypassPermissions')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'im.permissionCeilingLabel' }));
    expect(screen.getByText('im.codexAcceptEditsWarning')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'im.testConnection' }));
    await waitFor(() => {
      expect(testDraftSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText('im.testSuccess:Atlas Team')).toBeTruthy();
    });

    // Save connection
    fireEvent.click(screen.getByRole('button', { name: 'im.saveConnection' }));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledWith(
        MOCK_BOT.botId,
        expect.objectContaining({ remotePermissionMode: 'bot_default' }),
      );
      expect(screen.getByText('Team Slack DM')).toBeTruthy();
    });

    // Add authorized Slack user ID
    fireEvent.change(screen.getByPlaceholderText('im.bindingPlaceholder'), { target: { value: 'U002' } });
    fireEvent.click(screen.getByRole('button', { name: 'im.addBinding' }));
    await waitFor(() => {
      expect(createBindingSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText('U002')).toBeTruthy();
    });

    // Reset active conversation mapping
    fireEvent.click(screen.getByRole('button', { name: 'im.resetConversation' }));
    await waitFor(() => {
      expect(resetConvSpy).toHaveBeenCalledTimes(1);
    });

    // Acknowledge reconciliation and failed outbox issues
    expect(screen.getByText('im.issuesTitle')).toBeTruthy();
    const ackButtons = screen.getAllByRole('button', { name: 'im.acknowledgeIssue' });
    expect(ackButtons).toHaveLength(2);
    fireEvent.click(ackButtons[0]);
    await waitFor(() => {
      expect(ackInboxSpy).toHaveBeenCalledWith('conn-1', 'inb-rec-1');
    });
    fireEvent.click(screen.getByRole('button', { name: 'im.acknowledgeIssue' }));
    await waitFor(() => {
      expect(ackOutboxSpy).toHaveBeenCalledWith('conn-1', 'out-fail-1');
      expect(screen.queryByText('im.issuesTitle')).toBeNull();
    });
  });

  test('BotImChannelsTab allows saving with only Bot Token and App Token (connection name and Workspace ID blank)', async () => {
    const autoConnection: ImConnectionSummary = {
      connectionId: 'conn-auto',
      platform: 'slack',
      displayName: 'Auto Team Slack',
      externalInstallationId: 'T_AUTO:cred_auto',
      workspaceId: 'T_AUTO',
      botId: MOCK_BOT.botId,
      enabled: true,
      status: 'connected',
      lastError: null,
      credentialRef: 'cred_auto',
      credentialMask: 'bot:xoxb-…1234 | app:xapp-…5678',
      groupMode: 'disabled',
      allowedChannelIds: [],
      remotePermissionMode: 'acceptEdits',
      approvalTimeoutMs: 600_000,
      maxQueueDepth: 5,
      inboxTtlMs: 900_000,
      configVersion: 1,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    };

    let connectionsState: ImConnectionSummary[] = [];
    vi.spyOn(api.imChannels, 'listByBot').mockImplementation(async () =>
      jsonResponse({
        connections: connectionsState,
        health: { status: 'ready', autoConnectEnabled: true },
      }),
    );
    vi.spyOn(api.imChannels, 'listBindings').mockResolvedValue(jsonResponse({ bindings: [] }));
    vi.spyOn(api.imChannels, 'listConversations').mockResolvedValue(jsonResponse({ conversations: [] }));
    vi.spyOn(api.imChannels, 'listIssues').mockResolvedValue(
      jsonResponse({ reconciliationItems: [], failedOutboxItems: [] }),
    );
    const createSpy = vi.spyOn(api.imChannels, 'create').mockImplementation(async () => {
      connectionsState = [autoConnection];
      return jsonResponse({ connection: autoConnection }, true, 201);
    });

    render(<BotImChannelsTab bot={MOCK_BOT} />);

    await waitFor(() => {
      expect(screen.getByText('im.empty')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'im.addConnection' }));
    fireEvent.change(screen.getByLabelText('im.botTokenLabel'), { target: { value: 'xoxb-111111-1234' } });
    fireEvent.change(screen.getByLabelText('im.appTokenLabel'), { target: { value: 'xapp-111111-5678' } });
    fireEvent.click(screen.getByRole('button', { name: 'im.saveConnection' }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledWith(
        MOCK_BOT.botId,
        expect.not.objectContaining({ displayName: expect.anything(), workspaceId: expect.anything() }),
      );
      expect(screen.getByText('Auto Team Slack')).toBeTruthy();
    });
  });

  test('BotImChannelsTab configures per-channel custom model, updates effort, and shows cross-engine switch hint', async () => {
    mockCatalogState.catalog = {
      codex: {
        DEFAULT: 'gpt-5.4',
        OPTIONS: [
          {
            value: 'gpt-5.4',
            label: 'GPT-5.4',
            effort: {
              default: 'medium',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
            },
          },
        ],
      },
      claude: {
        DEFAULT: 'claude-sonnet-4-6',
        OPTIONS: [
          {
            value: 'claude-sonnet-4-6',
            label: 'Claude Sonnet 4.6',
            effort: {
              default: 'medium',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
            },
          },
        ],
      },
    };

    let connectionState: ImConnectionSummary = {
      connectionId: 'conn-model-1',
      platform: 'weixin',
      displayName: 'WeChat',
      externalInstallationId: 'wx_acc_1',
      workspaceId: 'wx_acc_1',
      botId: MOCK_BOT.botId,
      enabled: true,
      status: 'connected',
      lastError: null,
      credentialRef: 'wx_cred_1',
      credentialMask: 'wx:***',
      groupMode: 'disabled',
      allowedChannelIds: [],
      remotePermissionMode: 'default',
      modelMode: 'bot_default',
      customProvider: null,
      customModel: null,
      customEffort: null,
      approvalTimeoutMs: 600_000,
      maxQueueDepth: 5,
      inboxTtlMs: 900_000,
      configVersion: 1,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    };

    vi.spyOn(api.imChannels, 'listByBot').mockImplementation(async () =>
      jsonResponse({
        connections: [connectionState],
        health: { status: 'ready', autoConnectEnabled: true },
      }),
    );
    vi.spyOn(api.imChannels, 'listBindings').mockResolvedValue(jsonResponse({ bindings: [] }));
    vi.spyOn(api.imChannels, 'listConversations').mockResolvedValue(
      jsonResponse({
        conversations: [
          {
            conversationId: 'conv-wx-1',
            connectionId: 'conn-model-1',
            workspaceId: 'wx_acc_1',
            channelId: 'dm-wx',
            conversationKind: 'dm',
            canonicalThreadKey: 'dm:wx_acc_1:dm-wx:owner',
            botId: MOCK_BOT.botId,
            sessionId: 'sess-codex-1',
            sessionProvider: 'codex',
            status: 'active',
            createdAt: '2026-12-24T00:00:00Z',
            updatedAt: '2026-12-24T00:00:00Z',
          },
        ],
      }),
    );
    vi.spyOn(api.imChannels, 'listIssues').mockResolvedValue(
      jsonResponse({ reconciliationItems: [], failedOutboxItems: [] }),
    );
    const updateSpy = vi.spyOn(api.imChannels, 'update').mockImplementation(async (_id, body) => {
      connectionState = {
        ...connectionState,
        ...(body.modelMode !== undefined ? { modelMode: body.modelMode as 'bot_default' | 'custom' } : {}),
        ...(body.customProvider !== undefined ? { customProvider: body.customProvider as 'codex' | 'claude' | null } : {}),
        ...(body.customModel !== undefined ? { customModel: body.customModel as string | null } : {}),
        ...(body.customEffort !== undefined ? { customEffort: body.customEffort as string | null } : {}),
      };
      return jsonResponse({ connection: connectionState });
    });

    render(<BotImChannelsTab bot={MOCK_BOT} />);

    await waitFor(() => {
      expect(screen.getByText('im.modelInheritingSummary')).toBeTruthy();
    });

    // Switch connection from "Follow Bot Default" to "Channel Custom Model"
    fireEvent.click(screen.getByRole('button', { name: 'im.modelCustom' }));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('conn-model-1', {
        modelMode: 'custom',
        customProvider: 'codex',
        customModel: null,
        customEffort: null,
      });
    });
    expect(screen.queryByText(/im\.crossEngineSwitchHint/)).toBeNull();

    // Open UnifiedModelPicker and pick Claude Sonnet 4.6 (cross-engine from active codex session)
    fireEvent.click(screen.getByRole('button', { name: 'im.modelPickerTitle' }));
    const claudeOption = await screen.findByText('Claude Sonnet 4.6');
    fireEvent.click(claudeOption);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('conn-model-1', {
        modelMode: 'custom',
        customProvider: 'claude',
        customModel: 'claude-sonnet-4-6',
        customEffort: null,
      });
      expect(screen.getByText('im.crossEngineSwitchHint:Claude')).toBeTruthy();
    });
  });

  test('formats inherited bot default effort in both existing connection card and new Slack draft', async () => {
    const botWithEffort: BotSummary = {
      ...MOCK_BOT,
      defaultEffort: 'high',
    };
    const conn: ImConnectionSummary = {
      connectionId: 'conn-effort-1',
      platform: 'slack',
      displayName: 'SlackDM',
      externalInstallationId: 'T_EFFORT',
      workspaceId: 'T_EFFORT',
      botId: botWithEffort.botId,
      enabled: true,
      status: 'connected',
      lastError: null,
      credentialRef: 'slack_cred_1',
      credentialMask: 'bot:xoxb-...1234',
      groupMode: 'disabled',
      allowedChannelIds: [],
      remotePermissionMode: 'default',
      modelMode: 'bot_default',
      customProvider: null,
      customModel: null,
      customEffort: null,
      approvalTimeoutMs: 600_000,
      maxQueueDepth: 5,
      inboxTtlMs: 900_000,
      configVersion: 1,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    };
    vi.spyOn(api.imChannels, 'listByBot').mockResolvedValue(
      jsonResponse({
        connections: [conn],
        health: { status: 'ready', autoConnectEnabled: true },
      }),
    );
    vi.spyOn(api.imChannels, 'listBindings').mockResolvedValue(jsonResponse({ bindings: [] }));
    vi.spyOn(api.imChannels, 'listConversations').mockResolvedValue(jsonResponse({ conversations: [] }));
    vi.spyOn(api.imChannels, 'listIssues').mockResolvedValue(
      jsonResponse({ reconciliationItems: [], failedOutboxItems: [] }),
    );

    render(<BotImChannelsTab bot={botWithEffort} />);

    // Existing connection card renders localized effort label instead of raw lowercase "high"
    await waitFor(() => {
      const inheritedSummaries = screen.getAllByText(/· 高$/);
      expect(inheritedSummaries).toHaveLength(1);
    });
    expect(screen.queryByText(/· high$/)).toBeNull();

    // Open the new Slack connection draft form and verify it also formats inherited effort
    fireEvent.click(screen.getByRole('button', { name: 'im.addConnection' }));
    await waitFor(() => {
      const inheritedSummaries = screen.getAllByText(/· 高$/);
      expect(inheritedSummaries).toHaveLength(2);
    });
    expect(screen.queryByText(/· high$/)).toBeNull();
  });
});

describe('owner WeChat QR flow from Bot IM settings', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  test('QR stays local; PIN is cleared; binding requires explicit confirmation', async () => {
    const response = (phase: string, extra = {}) => jsonResponse({ id: 'challenge', phase, ...extra });
    const list = vi.spyOn(api.imChannels, 'listByBot').mockResolvedValue(jsonResponse({connections: []}));
    const start = vi.spyOn(api.imChannels, 'startWeixin').mockResolvedValue(response('qr', {qr:'https://example.invalid/test'}));
    vi.spyOn(api.imChannels, 'pollWeixin').mockResolvedValue(response('pin'));
    const pin = vi.spyOn(api.imChannels, 'submitWeixinPin').mockResolvedValue(response('verified'));
    const commit = vi.spyOn(api.imChannels, 'commitWeixin').mockResolvedValue(jsonResponse({connectionId:'c'}));
    render(<BotImChannelsTab bot={MOCK_BOT} />);
    fireEvent.click(await screen.findByRole('button', {name:'im.wxAdd'}));
    expect(start).toHaveBeenCalledWith(MOCK_BOT.botId, undefined);
    const image = await screen.findByAltText('im.wxQrAlt');
    expect(image.getAttribute('src')).toMatch(/^data:image\/gif;base64,/);
    const input = await screen.findByLabelText('im.wxPin', {}, {timeout:3000});
    expect(input.getAttribute('type')).toBe('password');
    fireEvent.change(input, {target:{value:'12345'}});
    fireEvent.click(screen.getByRole('button',{name:'im.wxSendPin'}));
    await screen.findByRole('button',{name:'im.wxConfirm'});
    expect(pin).toHaveBeenCalledWith(MOCK_BOT.botId, 'challenge','12345');
    expect(commit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'im.wxConfirm'}));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(screen.queryByAltText('im.wxQrAlt')).toBeNull();
  });
  test('delayed confirmation does not poll a consumed challenge or strand the start button', async () => {
    vi.spyOn(api.imChannels,'listByBot').mockResolvedValue(jsonResponse({connections:[]}));
    vi.spyOn(api.imChannels,'startWeixin').mockResolvedValue(jsonResponse({id:'one',phase:'verified'}));
    const poll=vi.spyOn(api.imChannels,'pollWeixin').mockResolvedValue(new Response(null,{status:404}));
    let finish!:(res:Response)=>void;
    vi.spyOn(api.imChannels,'commitWeixin').mockReturnValue(new Promise(r=>{finish=r;}));
    render(<BotImChannelsTab bot={MOCK_BOT} />);
    fireEvent.click(await screen.findByRole('button',{name:'im.wxAdd'}));
    fireEvent.click(await screen.findByRole('button',{name:'im.wxConfirm'}));
    await new Promise(r=>setTimeout(r,1100));
    expect(poll).not.toHaveBeenCalled();
    finish(jsonResponse({connectionId:'saved'}));
    await waitFor(()=>expect((screen.getByRole('button',{name:'im.wxAdd'}) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  test('commit failure clears consumed challenge and shows specific error key', async () => {
    vi.spyOn(api.imChannels, 'listByBot').mockImplementation(async () => jsonResponse({ connections: [] }));
    vi.spyOn(api.imChannels, 'startWeixin').mockImplementation(async () => jsonResponse({ id: 'one', phase: 'verified' }));
    vi.spyOn(api.imChannels, 'commitWeixin').mockImplementation(async () =>
      new Response(JSON.stringify({ code: 'IM_WEIXIN_OWNER_MISMATCH' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    );
    render(<BotImChannelsTab bot={MOCK_BOT} />);
    fireEvent.click(await screen.findByRole('button', { name: 'im.wxAdd' }));
    fireEvent.click(await screen.findByRole('button', { name: 'im.wxConfirm' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('im.wxOwnerMismatch');
    expect(screen.queryByRole('button', { name: 'im.wxConfirm' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'im.wxAdd' }).length).toBeGreaterThanOrEqual(1);
  });
  test('autoStart under React.StrictMode cancels stale first start and renders QR without stranding busy', async () => {
    vi.spyOn(api.imChannels, 'listByBot').mockImplementation(async () => jsonResponse({ connections: [] }));
    let resolveFirst!: (res: Response) => void;
    let calls = 0;
    const start = vi.spyOn(api.imChannels, 'startWeixin').mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ id: 'second-challenge', phase: 'qr', qr: 'https://example.invalid/strict' }));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cancel = vi.spyOn(api.imChannels, 'cancelWeixin')
      .mockRejectedValueOnce(new Error('private challenge details'))
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.spyOn(api.imChannels, 'pollWeixin').mockImplementation(async () =>
      jsonResponse({ id: 'second-challenge', phase: 'qr', qr: 'https://example.invalid/strict' }),
    );
    render(
      <StrictMode>
        <BotImChannelsTab bot={MOCK_BOT} />
      </StrictMode>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'im.wxAdd' }));
    const image = await screen.findByAltText('im.wxQrAlt');
    expect(image.getAttribute('src')).toMatch(/^data:image\/gif;base64,/);
    expect(start).toHaveBeenCalledTimes(2);
    // Late first response must be cancelled without touching the active second challenge.
    resolveFirst(jsonResponse({ id: 'first-challenge', phase: 'qr', qr: 'https://example.invalid/stale' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith(MOCK_BOT.botId, 'first-challenge'));
    await waitFor(() => expect(warn).toHaveBeenCalledWith('[IM] Could not cancel Weixin login challenge.'));
    expect(warn.mock.calls.flat().map(String).join(' ')).not.toContain('private challenge details');
    expect((screen.getByRole('button', { name: 'im.wxCancel' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('renders bypassPermissions notice and calls update when switching connection remotePermissionMode', async () => {
    const conn: ImConnectionSummary = {
      connectionId: 'conn-perm',
      platform: 'slack',
      displayName: 'Perm Slack',
      externalInstallationId: 'T_PERM:cred_p',
      workspaceId: 'T_PERM',
      botId: MOCK_BOT.botId,
      enabled: true,
      status: 'connected',
      lastError: null,
      credentialRef: 'cred_p',
      credentialMask: 'bot:xoxb-…1234',
      groupMode: 'disabled',
      allowedChannelIds: [],
      remotePermissionMode: 'acceptEdits',
      approvalTimeoutMs: 600_000,
      maxQueueDepth: 5,
      inboxTtlMs: 900_000,
      configVersion: 1,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    };
    vi.spyOn(api.imChannels, 'listByBot').mockResolvedValue(
      jsonResponse({ connections: [conn], health: { status: 'ready', autoConnectEnabled: true } }),
    );
    vi.spyOn(api.imChannels, 'listBindings').mockResolvedValue(jsonResponse({ bindings: [] }));
    vi.spyOn(api.imChannels, 'listConversations').mockResolvedValue(jsonResponse({ conversations: [] }));
    vi.spyOn(api.imChannels, 'listIssues').mockResolvedValue(
      jsonResponse({ reconciliationItems: [], failedOutboxItems: [] }),
    );
    const updateSpy = vi.spyOn(api.imChannels, 'update').mockResolvedValue(
      jsonResponse({ connection: { ...conn, remotePermissionMode: 'default' } }),
    );

    render(<BotImChannelsTab bot={{ ...MOCK_BOT, permissionMode: 'bypassPermissions' }} />);
    await waitFor(() => {
      expect(screen.getByText('im.bypassCeilingNotice')).toBeTruthy();
      expect(screen.getByText('permissions.acceptEdits')).toBeTruthy();
      expect(screen.getByText('im.codexAcceptEditsWarning')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'im.permissionCeilingLabel' }));
    expect(screen.getByText('permissions.bypassPermissions')).toBeTruthy();
    fireEvent.click(screen.getByText('permissions.default'));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('conn-perm', { remotePermissionMode: 'default' });
      expect(screen.getByText('permissions.default')).toBeTruthy();
    });
  });

});
