import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Info, Loader2, MessageSquare, RefreshCw, ShieldCheck, Sparkles, Trash2, UserPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { BotSettingsSwitch } from '@/modules/bots/BotSettingsPrimitives';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';
import { WeixinLoginCard } from '@/modules/bots/WeixinLoginCard';
import { useProviderAuthStatus } from '@/modules/provider-auth';
import { api } from '@/shared/api';
import { BOT_COORDINATOR_PROVIDERS, DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { PROVIDER_FALLBACK_CATALOG } from '@/shared/providerCatalogFallback';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import type {
  BotCoordinatorProvider,
  BotSummary,
  ImConnectionModelMode,
  ImConnectionSummary,
  ImConnectionTestResult,
  ImConversationRecord,
  ImIdentityBindingRecord,
  ImInboxIssueRecord,
  ImModuleHealthStatus,
  ImOutboxIssueRecord,
  ImRemotePermissionMode,
  LLMProvider,
} from '@/shared/types';
import { Button, formatAnyEffortLabel, HelpTip, ImPlatformIcon, Input, LLMProviderLogo, ReasoningEffortControl, UnifiedModelPicker } from '@/shared/ui';
import { cn, findCatalogModelOption } from '@/shared/utils';

const COORDINATOR_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

type BotImChannelsTabProps = {
  /** Existing persisted Bot whose IM connections are being managed. */
  bot: BotSummary;
  /** True when the Bot is archived and mutations must be disabled. */
  isReadOnly?: boolean;
};

type ConnectionDetailsMap = Record<
  string,
  {
    bindings: ImIdentityBindingRecord[];
    conversations: ImConversationRecord[];
    reconciliationItems: ImInboxIssueRecord[];
    failedOutboxItems: ImOutboxIssueRecord[];
  }
>;

/**
 * Used by `BotFormModal` (edit mode "IM Channels" tab) to configure per-Bot
 * Slack Socket Mode connections, test credentials, manage authorized external
 * user IDs, and inspect or reset active IM session mappings.
 */
export function BotImChannelsTab({ bot, isReadOnly = false }: BotImChannelsTabProps) {
  const { t } = useTranslation('bots');
  const { t: tChat } = useTranslation('chat');
  const inheritedEffortLabel = bot.defaultEffort ? formatAnyEffortLabel(tChat, bot.defaultEffort) : '';

  // Persisted IM connections configured for this Bot.
  const [connections, setConnections] = useState<ImConnectionSummary[]>([]);
  // Overall health & auto-connect state of the isolated IM channels subsystem.
  const [health, setHealth] = useState<ImModuleHealthStatus | null>(null);
  // Per-connection authorized bindings and active conversation mappings.
  const [detailsByConn, setDetailsByConn] = useState<ConnectionDetailsMap>({});
  // Loading flag while fetching the Bot's IM connections.
  const [loading, setLoading] = useState(true);
  // Inline error message surfaced for connection CRUD or validation failures.
  const [error, setError] = useState<string | null>(null);

  // Controls visibility of the inline "Add Slack Connection" form.
  const [showCreateForm, setShowCreateForm] = useState(false);
  // Controls visibility of the inline "Connect WeChat" QR authorization panel.
  const [showWeixinPanel, setShowWeixinPanel] = useState(false);
  // Tracks which existing WeChat connection currently has its inline reauthorization panel expanded.
  const [reauthConnectionId, setReauthConnectionId] = useState<string | null>(null);
  // Draft connection display name in the create form.
  const [displayName, setDisplayName] = useState('');
  // Draft Slack Workspace ID (T...) in the create form.
  const [workspaceId, setWorkspaceId] = useState('');
  // Draft Slack Bot token (xoxb-... or env:SLACK_...) in the create form.
  const [botToken, setBotToken] = useState('');
  // Draft Slack App-level token (xapp-... or env:SLACK_...) in the create form.
  const [appToken, setAppToken] = useState('');
  // Draft approval timeout in minutes.
  const [approvalTimeoutMinutes, setApprovalTimeoutMinutes] = useState('10');
  // Draft max queued IM messages per Bot.
  const [maxQueueDepth, setMaxQueueDepth] = useState('5');
  // Controls whether optional Slack timeout/queue tuning fields are expanded in the create form.
  const [showAdvancedSlackFields, setShowAdvancedSlackFields] = useState(false);
  // Draft model selection strategy ('bot_default' | 'custom') in the new Slack connection form.
  const [draftModelMode, setDraftModelMode] = useState<ImConnectionModelMode>('bot_default');
  // Draft custom engine provider when `draftModelMode === 'custom'` in the create form.
  const [draftCustomProvider, setDraftCustomProvider] = useState<BotCoordinatorProvider>(bot.defaultProvider);
  // Draft custom model ID when `draftModelMode === 'custom'` in the create form.
  const [draftCustomModel, setDraftCustomModel] = useState<string>(bot.defaultModel ?? '');
  // Draft custom reasoning effort when `draftModelMode === 'custom'` in the create form.
  const [draftCustomEffort, setDraftCustomEffort] = useState<string>(bot.defaultEffort ?? '');
  // Draft remote permission ceiling for a new Slack connection (capped at 'acceptEdits').
  const [draftPermissionMode, setDraftPermissionMode] = useState<ImRemotePermissionMode>('acceptEdits');
  // Identifies which target ('draft' or an existing `connectionId`) currently owns the open `UnifiedModelPicker`.
  const [pickerTarget, setPickerTarget] = useState<string | null>(null);
  // True while submitting a new connection.
  const [saving, setSaving] = useState(false);

  const { catalog: modelCatalog, loading: modelsLoading } = useProviderModelCatalog(
    BOT_COORDINATOR_PROVIDERS,
    true,
  );
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();

  useEffect(() => {
    if (pickerTarget !== null) {
      void refreshProviderAuthStatuses([...BOT_COORDINATOR_PROVIDERS]);
    }
  }, [pickerTarget, refreshProviderAuthStatuses]);

  const resolveModelPresentation = useCallback(
    (provider: BotCoordinatorProvider, rawModel: string | null | undefined) => {
      const catalogEntry = modelCatalog[provider];
      const effectiveModelId = rawModel?.trim()
        || catalogEntry?.DEFAULT
        || PROVIDER_FALLBACK_CATALOG[provider]?.defaultModel
        || '';
      const option = findCatalogModelOption(catalogEntry?.OPTIONS ?? [], effectiveModelId);
      const displayLabel = option?.label || effectiveModelId || t('im.modelDefaultFallback');
      return { effectiveModelId, option, displayLabel };
    },
    [modelCatalog, t],
  );

  // True while running a draft or saved Slack `auth.test` probe.
  const [testingKey, setTestingKey] = useState<string | null>(null);
  // Latest connectivity probe result keyed by `'draft'` or `connectionId`.
  const [testResultByKey, setTestResultByKey] = useState<Record<string, ImConnectionTestResult>>({});
  // Per-connection input state for adding a new authorized Slack User ID.
  const [newBindingUserByConn, setNewBindingUserByConn] = useState<Record<string, string>>({});
  // Tracks which connection or action is currently mutating to prevent duplicate clicks.
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);

  const loadConnectionDetails = useCallback(async (connectionId: string) => {
    const [bindingsRes, convsRes, issuesRes] = await Promise.all([
      api.imChannels.listBindings(connectionId),
      api.imChannels.listConversations(connectionId),
      api.imChannels.listIssues(connectionId),
    ]);
    const bindingsData = bindingsRes.ok
      ? ((await bindingsRes.json()) as { bindings?: ImIdentityBindingRecord[] })
      : { bindings: [] };
    const convsData = convsRes.ok
      ? ((await convsRes.json()) as { conversations?: ImConversationRecord[] })
      : { conversations: [] };
    const issuesData = issuesRes.ok
      ? ((await issuesRes.json()) as {
          reconciliationItems?: ImInboxIssueRecord[];
          failedOutboxItems?: ImOutboxIssueRecord[];
        })
      : { reconciliationItems: [], failedOutboxItems: [] };

    setDetailsByConn((prev) => ({
      ...prev,
      [connectionId]: {
        bindings: bindingsData.bindings ?? [],
        conversations: convsData.conversations ?? [],
        reconciliationItems: issuesData.reconciliationItems ?? [],
        failedOutboxItems: issuesData.failedOutboxItems ?? [],
      },
    }));
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.imChannels.listByBot(bot.botId);
      if (!response.ok) {
        const message = await readBotApiErrorMessage(response, 'Failed to load IM connections');
        setError(message);
        setConnections([]);
        return;
      }
      const data = (await response.json()) as {
        connections?: ImConnectionSummary[];
        health?: ImModuleHealthStatus;
      };
      const list = data.connections ?? [];
      setConnections(list);
      setHealth(data.health ?? null);
      await Promise.all(list.map((conn) => loadConnectionDetails(conn.connectionId)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load IM connections');
    } finally {
      setLoading(false);
    }
  }, [bot.botId, loadConnectionDetails]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleTestDraft = async () => {
    if (!botToken.trim() || !appToken.trim()) {
      setError('Bot Token and App Token are required to test the connection.');
      return;
    }
    setError(null);
    setTestingKey('draft');
    try {
      const res = await api.imChannels.testDraft({
        platform: 'slack',
        botToken: botToken.trim(),
        appToken: appToken.trim(),
      });
      const data = (await res.json()) as { result?: ImConnectionTestResult; error?: string };
      const result: ImConnectionTestResult = data.result ?? {
        ok: false,
        platform: 'slack',
        error: data.error ?? 'Test failed',
      };
      setTestResultByKey((prev) => ({ ...prev, draft: result }));
      if (result.ok && result.workspaceId && !workspaceId.trim()) {
        setWorkspaceId(result.workspaceId);
      }
    } catch (err) {
      setTestResultByKey((prev) => ({
        ...prev,
        draft: {
          ok: false,
          platform: 'slack',
          error: err instanceof Error ? err.message : 'Test failed',
        },
      }));
    } finally {
      setTestingKey(null);
    }
  };

  const handleCreateConnection = async () => {
    if (isReadOnly) return;
    setError(null);
    if (!botToken.trim() || !appToken.trim()) {
      setError('Please fill in Bot Token and App Token.');
      return;
    }
    const timeoutMin = Math.max(1, Math.min(60, Number(approvalTimeoutMinutes) || 10));
    const queueDepth = Math.max(1, Math.min(50, Number(maxQueueDepth) || 5));

    setSaving(true);
    try {
      const trimmedDisplayName = displayName.trim();
      const trimmedWorkspaceId = workspaceId.trim();
      const res = await api.imChannels.create(bot.botId, {
        platform: 'slack',
        ...(trimmedDisplayName ? { displayName: trimmedDisplayName } : {}),
        ...(trimmedWorkspaceId ? { workspaceId: trimmedWorkspaceId } : {}),
        botToken: botToken.trim(),
        appToken: appToken.trim(),
        approvalTimeoutMs: timeoutMin * 60_000,
        maxQueueDepth: queueDepth,
        remotePermissionMode: draftPermissionMode,
        ...(draftModelMode === 'custom'
          ? {
              modelMode: 'custom',
              customProvider: draftCustomProvider,
              customModel: draftCustomModel.trim() || null,
              customEffort: draftCustomEffort.trim() || null,
            }
          : {}),
      });
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to create Slack connection'));
        return;
      }
      setDisplayName('');
      setWorkspaceId('');
      setBotToken('');
      setAppToken('');
      setDraftModelMode('bot_default');
      setDraftCustomProvider(bot.defaultProvider);
      setDraftCustomModel(bot.defaultModel ?? '');
      setDraftCustomEffort(bot.defaultEffort ?? '');
      setDraftPermissionMode('acceptEdits');
      setShowCreateForm(false);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create Slack connection');
    } finally {
      setSaving(false);
    }
  };

  const handleTestSaved = async (connectionId: string) => {
    setTestingKey(connectionId);
    try {
      const res = await api.imChannels.testConnection(connectionId);
      const data = (await res.json()) as { result?: ImConnectionTestResult; error?: string };
      setTestResultByKey((prev) => ({
        ...prev,
        [connectionId]: data.result ?? {
          ok: false,
          platform: 'slack',
          error: data.error ?? 'Test failed',
        },
      }));
    } catch (err) {
      setTestResultByKey((prev) => ({
        ...prev,
        [connectionId]: {
          ok: false,
          platform: 'slack',
          error: err instanceof Error ? err.message : 'Test failed',
        },
      }));
    } finally {
      setTestingKey(null);
    }
  };

  const handleUpdateConnectionPermission = useCallback(
    async (connectionId: string, remotePermissionMode: ImRemotePermissionMode) => {
      if (isReadOnly) return;
      setBusyActionKey(`perm:${connectionId}`);
      setError(null);
      try {
        const res = await api.imChannels.update(connectionId, { remotePermissionMode });
        if (!res.ok) {
          setError(await readBotApiErrorMessage(res, 'Failed to update remote permission ceiling'));
          return;
        }
        const data = (await res.json()) as { connection?: ImConnectionSummary };
        if (data.connection) {
          setConnections((prev) =>
            prev.map((item) => (item.connectionId === connectionId ? data.connection! : item)),
          );
        } else {
          await loadAll();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to update remote permission ceiling');
      } finally {
        setBusyActionKey(null);
      }
    },
    [isReadOnly, loadAll],
  );

  const handleUpdateConnectionModel = useCallback(
    async (
      connectionId: string,
      patch: {
        modelMode: ImConnectionModelMode;
        customProvider?: BotCoordinatorProvider | null;
        customModel?: string | null;
        customEffort?: string | null;
      },
    ) => {
      if (isReadOnly) return;
      setBusyActionKey(`model:${connectionId}`);
      setError(null);
      try {
        const res = await api.imChannels.update(connectionId, patch);
        if (!res.ok) {
          setError(await readBotApiErrorMessage(res, 'Failed to update channel model'));
          return;
        }
        const data = (await res.json()) as { connection?: ImConnectionSummary };
        if (data.connection) {
          setConnections((prev) =>
            prev.map((item) => (item.connectionId === connectionId ? data.connection! : item)),
          );
        } else {
          await loadAll();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to update channel model');
      } finally {
        setBusyActionKey(null);
      }
    },
    [isReadOnly, loadAll],
  );

  const handlePickerSelect = useCallback(
    (nextProvider: LLMProvider, nextModel: string) => {
      if (!pickerTarget) return;
      if (pickerTarget === 'draft') {
        const resolvedProvider = COORDINATOR_SET.has(nextProvider)
          ? (nextProvider as BotCoordinatorProvider)
          : draftCustomProvider;
        setDraftCustomProvider(resolvedProvider);
        setDraftCustomModel(nextModel);
        const nextOption = findCatalogModelOption(modelCatalog[resolvedProvider]?.OPTIONS ?? [], nextModel);
        const supportedEfforts = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
        if (draftCustomEffort && !supportedEfforts.has(draftCustomEffort)) {
          setDraftCustomEffort('');
        }
        return;
      }

      const targetConn = connections.find((item) => item.connectionId === pickerTarget);
      if (!targetConn) return;
      const fallbackProvider = targetConn.customProvider && COORDINATOR_SET.has(targetConn.customProvider)
        ? targetConn.customProvider
        : bot.defaultProvider;
      const resolvedProvider = COORDINATOR_SET.has(nextProvider)
        ? (nextProvider as BotCoordinatorProvider)
        : fallbackProvider;
      const nextOption = findCatalogModelOption(modelCatalog[resolvedProvider]?.OPTIONS ?? [], nextModel);
      const supportedEfforts = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
      const existingEffort = targetConn.customEffort?.trim() ?? '';
      const preservedEffort = existingEffort && supportedEfforts.has(existingEffort) ? existingEffort : null;

      void handleUpdateConnectionModel(targetConn.connectionId, {
        modelMode: 'custom',
        customProvider: resolvedProvider,
        customModel: nextModel.trim() || null,
        customEffort: preservedEffort,
      });
    },
    [
      bot.defaultProvider,
      connections,
      draftCustomEffort,
      draftCustomProvider,
      handleUpdateConnectionModel,
      modelCatalog,
      pickerTarget,
    ],
  );

  const botDefaultPresentation = resolveModelPresentation(bot.defaultProvider, bot.defaultModel);
  const draftCustomPresentation = resolveModelPresentation(draftCustomProvider, draftCustomModel);
  const activePickerConn = pickerTarget && pickerTarget !== 'draft'
    ? connections.find((item) => item.connectionId === pickerTarget) ?? null
    : null;
  const activePickerProvider: BotCoordinatorProvider = pickerTarget === 'draft'
    ? draftCustomProvider
    : activePickerConn?.customProvider && COORDINATOR_SET.has(activePickerConn.customProvider)
      ? activePickerConn.customProvider
      : bot.defaultProvider;
  const activePickerPresentation = resolveModelPresentation(
    activePickerProvider,
    pickerTarget === 'draft' ? draftCustomModel : activePickerConn?.customModel,
  );

  const handleToggleEnabled = async (conn: ImConnectionSummary) => {
    if (isReadOnly) return;
    setBusyActionKey(`toggle:${conn.connectionId}`);
    setError(null);
    try {
      const res = await api.imChannels.update(conn.connectionId, { enabled: !conn.enabled });
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to update connection'));
        return;
      }
      await loadAll();
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleDeleteConnection = async (connectionId: string) => {
    if (isReadOnly) return;
    setBusyActionKey(`delete:${connectionId}`);
    setError(null);
    try {
      const res = await api.imChannels.delete(connectionId);
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to delete connection'));
        return;
      }
      await loadAll();
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleAddBinding = async (connectionId: string) => {
    if (isReadOnly) return;
    const externalUserId = (newBindingUserByConn[connectionId] ?? '').trim();
    if (!externalUserId) return;
    setBusyActionKey(`bind:${connectionId}`);
    setError(null);
    try {
      const res = await api.imChannels.createBinding(connectionId, {
        externalUserId,
        scope: 'dm_only',
      });
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to authorize Slack user'));
        return;
      }
      setNewBindingUserByConn((prev) => ({ ...prev, [connectionId]: '' }));
      await loadConnectionDetails(connectionId);
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleRemoveBinding = async (connectionId: string, bindingId: string) => {
    if (isReadOnly) return;
    setBusyActionKey(`unbind:${bindingId}`);
    setError(null);
    try {
      const res = await api.imChannels.deleteBinding(connectionId, bindingId);
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to remove authorized user'));
        return;
      }
      await loadConnectionDetails(connectionId);
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleResetConversation = async (connectionId: string, conversationId: string) => {
    if (isReadOnly) return;
    setBusyActionKey(`reset:${conversationId}`);
    setError(null);
    try {
      const res = await api.imChannels.resetConversation(connectionId, conversationId);
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to reset conversation'));
        return;
      }
      await loadConnectionDetails(connectionId);
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleAcknowledgeInboxIssue = async (connectionId: string, inboxId: string) => {
    if (isReadOnly) return;
    setBusyActionKey(`ack-inbox:${inboxId}`);
    setError(null);
    try {
      const res = await api.imChannels.acknowledgeInboxIssue(connectionId, inboxId);
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to acknowledge reconciliation item'));
        return;
      }
      await loadConnectionDetails(connectionId);
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleAcknowledgeOutboxIssue = async (connectionId: string, outboxId: string) => {
    if (isReadOnly) return;
    setBusyActionKey(`ack-outbox:${outboxId}`);
    setError(null);
    try {
      const res = await api.imChannels.acknowledgeOutboxIssue(connectionId, outboxId);
      if (!res.ok) {
        setError(await readBotApiErrorMessage(res, 'Failed to acknowledge delivery failure'));
        return;
      }
      await loadConnectionDetails(connectionId);
    } finally {
      setBusyActionKey(null);
    }
  };

  return (
    <div className="min-w-0 space-y-3.5 overflow-x-hidden px-4 py-4 text-sm sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquare className="h-4 w-4 shrink-0 text-primary" />
          <h3 className="truncate text-sm font-semibold text-foreground">{t('im.title')}</h3>
          <HelpTip content={`${t('im.subtitle')} ${t('im.toggleHint')}`} />
        </div>
        {!isReadOnly && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={cn(
                'h-8 rounded-lg text-xs',
                showCreateForm && 'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-300',
              )}
              onClick={() => {
                setShowWeixinPanel(false);
                setShowCreateForm((current) => !current);
              }}
            >
              <ImPlatformIcon platform="slack" className="mr-1.5 h-3.5 w-3.5" />
              {t('im.addConnection')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={cn(
                'h-8 rounded-lg text-xs',
                showWeixinPanel && 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300',
              )}
              onClick={() => {
                setShowCreateForm(false);
                setReauthConnectionId(null);
                setShowWeixinPanel((current) => !current);
              }}
            >
              <ImPlatformIcon platform="weixin" className="mr-1.5 h-3.5 w-3.5" />
              {t('im.wxAdd')}
            </Button>
          </div>
        )}
      </div>

      {health?.status === 'disabled_error' && (
        <div className="rounded-lg border border-red-300/80 bg-red-50/80 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          {t('im.healthDisabledError', { reason: health.reason ?? '' })}
        </div>
      )}

      {health?.status === 'disabled_by_env' && (
        <div className="rounded-lg border border-amber-300/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
          {t('im.healthDisabledByEnv', { reason: health.reason ?? '' })}
        </div>
      )}

      {bot.permissionMode === 'bypassPermissions' && (
        <div className="flex items-start gap-1.5 rounded-lg border border-amber-300/70 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>{t('im.bypassCeilingNotice')}</span>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}

      {showWeixinPanel && !isReadOnly && (
        <WeixinLoginCard
          key={bot.botId}
          botId={bot.botId}
          autoStart
          onClose={() => setShowWeixinPanel(false)}
          onSaved={async () => {
            setShowWeixinPanel(false);
            await loadAll();
          }}
        />
      )}
      {showCreateForm && !isReadOnly && (
        <div className="space-y-3 rounded-lg border border-violet-200/80 bg-violet-50/20 p-3.5 dark:border-violet-900/50 dark:bg-violet-950/15">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <ImPlatformIcon platform="slack" />
              <span>{t('im.addConnection')}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => setShowCreateForm(false)}
            >
              {t('actions.cancel')}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="im-bot-token" className="block text-xs font-medium text-foreground">
                {t('im.botTokenLabel')}
              </label>
              <Input
                id="im-bot-token"
                type="password"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder="xoxb-..."
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="im-app-token" className="block text-xs font-medium text-foreground">
                {t('im.appTokenLabel')}
              </label>
              <Input
                id="im-app-token"
                type="password"
                value={appToken}
                onChange={(e) => setAppToken(e.target.value)}
                placeholder="xapp-..."
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="im-display-name" className="block text-xs font-medium text-foreground">
                {t('im.displayNameLabel')}
              </label>
              <Input
                id="im-display-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t('im.displayNamePlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="im-workspace-id" className="block text-xs font-medium text-foreground">
                {t('im.workspaceIdLabel')}
              </label>
              <Input
                id="im-workspace-id"
                value={workspaceId}
                onChange={(e) => setWorkspaceId(e.target.value)}
                placeholder={t('im.workspaceIdPlaceholder')}
              />
            </div>
          </div>

          {/* Per-channel response model selector for new Slack connection */}
          <div className="space-y-2 rounded-lg border border-border/60 bg-background/70 p-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              <span>{t('im.modelSectionLabel')}</span>
            </div>
            <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/75 bg-muted/40 p-1">
              {(
                [
                  { value: 'bot_default', label: t('im.modelFollowBot') },
                  { value: 'custom', label: t('im.modelCustom') },
                ] as const
              ).map((option) => {
                const selected = draftModelMode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={saving}
                    aria-pressed={selected}
                    onClick={() => setDraftModelMode(option.value)}
                    className={cn(
                      'min-w-0 truncate rounded-md px-2 py-1.5 text-center text-xs font-medium transition-colors disabled:opacity-60',
                      selected
                        ? 'bg-background text-primary shadow-xs ring-1 ring-border/70'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            {draftModelMode === 'bot_default' ? (
              <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
                <span className="shrink-0">{t('im.modelInheritingSummary')}</span>
                <LLMProviderLogo provider={bot.defaultProvider} className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-medium text-foreground/85">
                  {getProviderDisplayName(bot.defaultProvider)} · {botDefaultPresentation.displayLabel}
                  {inheritedEffortLabel ? ` · ${inheritedEffortLabel}` : ''}
                </span>
              </div>
            ) : (
              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setPickerTarget('draft')}
                  aria-label={t('im.modelPickerTitle')}
                  className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-input bg-background px-2.5 py-1.5 text-left transition-colors hover:border-border hover:bg-accent/40 disabled:opacity-60"
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/40">
                    <LLMProviderLogo provider={draftCustomProvider} className="h-3.5 w-3.5" />
                  </span>
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-xs">
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {getProviderDisplayName(draftCustomProvider)}
                    </span>
                    <span className="truncate font-medium text-foreground">
                      {draftCustomPresentation.displayLabel}
                    </span>
                  </div>
                  <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                </button>
                <ReasoningEffortControl
                  key={`draft:${draftCustomProvider}:${draftCustomPresentation.effectiveModelId}`}
                  variant="compact"
                  value={draftCustomEffort || DEFAULT_EFFORT_VALUE}
                  options={draftCustomPresentation.option?.effort?.values ?? []}
                  modelDefaultEffort={draftCustomPresentation.option?.effort?.default}
                  onChange={(nextEffort) => {
                    setDraftCustomEffort(nextEffort === DEFAULT_EFFORT_VALUE ? '' : nextEffort);
                  }}
                  label={t('im.modelEffortLabel')}
                  disabled={saving}
                  className="pt-1"
                />
              </div>
            )}
          </div>

          {/* Remote permission ceiling selector for new Slack connection */}
          <div className="space-y-2 rounded-lg border border-border/60 bg-background/70 p-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <ShieldCheck className="h-3.5 w-3.5 text-primary" />
              <span>{t('im.permissionCeilingLabel')}</span>
            </div>
            <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/75 bg-muted/40 p-1">
              {(
                [
                  { value: 'acceptEdits', label: t('im.permissionAcceptEdits') },
                  { value: 'default', label: t('im.permissionDefault') },
                ] as const
              ).map((option) => {
                const selected = draftPermissionMode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={saving}
                    aria-pressed={selected}
                    onClick={() => setDraftPermissionMode(option.value)}
                    className={cn(
                      'rounded-md px-2 py-1.5 text-center text-xs font-medium transition-colors disabled:opacity-60',
                      selected
                        ? 'bg-background text-primary shadow-xs ring-1 ring-border/70'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {draftPermissionMode === 'acceptEdits'
                ? t('im.permissionAcceptEditsHint')
                : t('im.permissionDefaultHint')}
            </p>
            {(draftModelMode === 'custom' ? draftCustomProvider : bot.defaultProvider) === 'codex'
              && draftPermissionMode === 'acceptEdits' && (
                <div className="flex items-start gap-1.5 rounded-md border border-amber-300/70 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>{t('im.codexAcceptEditsWarning')}</span>
                </div>
              )}
          </div>

          <div className="rounded-lg border border-border/60 bg-background/60">
            <button
              type="button"
              aria-expanded={showAdvancedSlackFields}
              onClick={() => setShowAdvancedSlackFields((current) => !current)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <span className="flex items-center gap-1 font-medium">
                {showAdvancedSlackFields ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {t('im.advancedOptions')}
              </span>
              <span className="truncate text-[11px] tabular-nums">
                {t('im.advancedSummary', {
                  timeout: approvalTimeoutMinutes || '10',
                  queue: maxQueueDepth || '5',
                })}
              </span>
            </button>
            {showAdvancedSlackFields && (
              <div className="grid grid-cols-1 gap-3 border-t border-border/50 p-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="im-approval-timeout" className="block text-xs font-medium text-foreground">
                    {t('im.approvalTimeoutLabel')}
                  </label>
                  <Input
                    id="im-approval-timeout"
                    type="number"
                    min={1}
                    max={60}
                    value={approvalTimeoutMinutes}
                    onChange={(e) => setApprovalTimeoutMinutes(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="im-queue-depth" className="block text-xs font-medium text-foreground">
                    {t('im.maxQueueDepthLabel')}
                  </label>
                  <Input
                    id="im-queue-depth"
                    type="number"
                    min={1}
                    max={50}
                    value={maxQueueDepth}
                    onChange={(e) => setMaxQueueDepth(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>

          {testResultByKey.draft && (
            <div
              className={cn(
                'rounded-md border px-3 py-2 text-xs',
                testResultByKey.draft.ok
                  ? 'border-emerald-300/80 bg-emerald-50/70 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200'
                  : 'border-red-300/80 bg-red-50/70 text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300',
              )}
            >
              {testResultByKey.draft.ok
                ? t('im.testSuccess', {
                    team: testResultByKey.draft.teamName ?? testResultByKey.draft.workspaceId ?? 'Slack',
                    botUser: testResultByKey.draft.botUserId ?? 'ok',
                  })
                : t('im.testFailed', { error: testResultByKey.draft.error ?? 'Unknown error' })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={testingKey === 'draft'}
              onClick={() => void handleTestDraft()}
            >
              {testingKey === 'draft' ? t('im.testing') : t('im.testConnection')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void handleCreateConnection()}
            >
              {saving ? t('im.saving') : t('im.saveConnection')}
            </Button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading…</span>
        </div>
      ) : connections.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/75 bg-muted/10 px-4 py-8 text-center">
          <div className="mx-auto mb-3 flex items-center justify-center gap-2">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-violet-200/80 bg-violet-50/70 dark:border-violet-900/60 dark:bg-violet-950/30">
              <ImPlatformIcon platform="slack" className="h-4 w-4" />
            </span>
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-200/80 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30">
              <ImPlatformIcon platform="weixin" className="h-4 w-4" />
            </span>
          </div>
          <p className="text-xs text-muted-foreground">{t('im.empty')}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {connections.map((conn) => {
            const details = detailsByConn[conn.connectionId] ?? {
              bindings: [],
              conversations: [],
              reconciliationItems: [],
              failedOutboxItems: [],
            };
            const testResult = testResultByKey[conn.connectionId];
            const weixin = conn.platform === 'weixin';
            const connModelMode: ImConnectionModelMode = conn.modelMode === 'custom' ? 'custom' : 'bot_default';
            const connCustomProvider: BotCoordinatorProvider =
              conn.customProvider && COORDINATOR_SET.has(conn.customProvider)
                ? conn.customProvider
                : bot.defaultProvider;
            const connCustomPresentation = resolveModelPresentation(connCustomProvider, conn.customModel);
            const effectiveConnProvider: BotCoordinatorProvider =
              connModelMode === 'custom' ? connCustomProvider : bot.defaultProvider;
            const modelBusy = busyActionKey === `model:${conn.connectionId}`;
            const permissionBusy = busyActionKey === `perm:${conn.connectionId}`;
            const hasCrossEngineActiveConv = details.conversations.some(
              (conv) =>
                conv.status === 'active'
                && Boolean(conv.sessionProvider)
                && conv.sessionProvider !== effectiveConnProvider,
            );
            const statusDotClass = conn.status === 'connected'
              ? 'bg-emerald-500'
              : conn.status === 'error'
                ? 'bg-red-500'
                : 'bg-muted-foreground/50';
            return (
              <div
                key={conn.connectionId}
                className={cn(
                  'min-w-0 space-y-3 overflow-hidden rounded-xl border p-3.5 transition-colors',
                  conn.enabled
                    ? 'border-border bg-card'
                    : 'border-border/60 bg-muted/15 opacity-85',
                )}
              >
                <div className="flex items-center gap-2.5">
                  <div
                    className={cn(
                      'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
                      weixin
                        ? 'border-emerald-200/80 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30'
                        : 'border-violet-200/80 bg-violet-50/70 dark:border-violet-900/60 dark:bg-violet-950/30',
                    )}
                  >
                    <ImPlatformIcon platform={conn.platform} className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 truncate text-sm font-semibold text-foreground" title={conn.displayName}>
                        {conn.displayName}
                      </span>
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium',
                          conn.status === 'connected'
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : conn.status === 'error'
                              ? 'bg-red-500/12 text-red-700 dark:text-red-300'
                              : 'bg-muted text-muted-foreground',
                        )}
                      >
                        <span className={cn('h-1.5 w-1.5 rounded-full', statusDotClass)} />
                        {t(`im.status.${conn.status}`, { defaultValue: conn.status })}
                      </span>
                    </div>
                    <p
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={`${weixin ? t('im.wxAccount') : 'Workspace'}: ${conn.workspaceId} · ${conn.credentialMask}`}
                    >
                      {conn.workspaceId} · {conn.credentialMask}
                    </p>
                    {conn.lastError && (
                      <p className="break-words text-[11px] text-red-600 dark:text-red-400">{conn.lastError}</p>
                    )}
                  </div>
                  {!isReadOnly && (
                    <BotSettingsSwitch
                      size="sm"
                      checked={conn.enabled}
                      disabled={busyActionKey === `toggle:${conn.connectionId}`}
                      ariaLabel={t('im.toggleConnectionAria', { name: conn.displayName })}
                      onChange={() => void handleToggleEnabled(conn)}
                    />
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!weixin && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2.5 text-xs"
                        disabled={testingKey === conn.connectionId}
                        onClick={() => void handleTestSaved(conn.connectionId)}
                      >
                        {testingKey === conn.connectionId ? t('im.testing') : t('im.testConnection')}
                      </Button>
                    )}
                    {weixin && !isReadOnly && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={cn(
                          'h-7 px-2.5 text-xs',
                          conn.status === 'error' && 'border-amber-300 text-amber-700 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300',
                        )}
                        onClick={() => {
                          setShowWeixinPanel(false);
                          setReauthConnectionId((current) =>
                            current === conn.connectionId ? null : conn.connectionId,
                          );
                        }}
                      >
                        {t('im.wxReauth')}
                      </Button>
                    )}
                  </div>
                  {/* 删除仅在连接停用后出现，避免误删启用中的连接 */}
                  {!isReadOnly && !conn.enabled && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={t('im.delete')}
                      className="h-7 w-7 p-0"
                      disabled={busyActionKey === `delete:${conn.connectionId}`}
                      onClick={() => void handleDeleteConnection(conn.connectionId)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-destructive" />
                    </Button>
                  )}
                </div>

                {testResult && (
                  <div
                    className={cn(
                      'flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs',
                      testResult.ok
                        ? 'border-emerald-300/80 bg-emerald-50/70 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200'
                        : 'border-red-300/80 bg-red-50/70 text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300',
                    )}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>
                      {testResult.ok
                        ? t('im.testSuccess', {
                            team: testResult.teamName ?? testResult.workspaceId ?? 'Slack',
                            botUser: testResult.botUserId ?? 'ok',
                          })
                        : t('im.testFailed', { error: testResult.error ?? 'Unknown error' })}
                    </span>
                  </div>
                )}

                {weixin && !isReadOnly && reauthConnectionId === conn.connectionId && (
                  <WeixinLoginCard
                    botId={bot.botId}
                    connectionId={conn.connectionId}
                    autoStart
                    onClose={() => setReauthConnectionId(null)}
                    onSaved={async () => {
                      setReauthConnectionId(null);
                      await loadAll();
                    }}
                  />
                )}

                {/* Per-connection response model configuration */}
                <div className="space-y-2 border-t border-border/60 pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Sparkles className="h-3.5 w-3.5 text-primary" />
                      <span>{t('im.modelSectionLabel')}</span>
                    </div>
                    {modelBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                  </div>
                  <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/75 bg-muted/40 p-1">
                    {(
                      [
                        { value: 'bot_default', label: t('im.modelFollowBot') },
                        { value: 'custom', label: t('im.modelCustom') },
                      ] as const
                    ).map((option) => {
                      const selected = connModelMode === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          disabled={isReadOnly || modelBusy}
                          aria-pressed={selected}
                          onClick={() => {
                            if (selected) return;
                            if (option.value === 'bot_default') {
                              void handleUpdateConnectionModel(conn.connectionId, {
                                modelMode: 'bot_default',
                              });
                              return;
                            }
                            const initialProvider: BotCoordinatorProvider =
                              conn.customProvider && COORDINATOR_SET.has(conn.customProvider)
                                ? conn.customProvider
                                : bot.defaultProvider;
                            const initialModel = conn.customProvider
                              ? (conn.customModel ?? null)
                              : (bot.defaultModel ?? null);
                            const initialEffort = conn.customProvider
                              ? (conn.customEffort ?? null)
                              : (bot.defaultEffort ?? null);
                            void handleUpdateConnectionModel(conn.connectionId, {
                              modelMode: 'custom',
                              customProvider: initialProvider,
                              customModel: initialModel,
                              customEffort: initialEffort,
                            });
                          }}
                          className={cn(
                            'min-w-0 truncate rounded-md px-2 py-1.5 text-center text-xs font-medium transition-colors disabled:opacity-60',
                            selected
                              ? 'bg-background text-primary shadow-xs ring-1 ring-border/70'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>

                  {connModelMode === 'bot_default' ? (
                    <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
                      <span className="shrink-0">{t('im.modelInheritingSummary')}</span>
                      <LLMProviderLogo provider={bot.defaultProvider} className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate font-medium text-foreground/85">
                        {getProviderDisplayName(bot.defaultProvider)} · {botDefaultPresentation.displayLabel}
                        {inheritedEffortLabel ? ` · ${inheritedEffortLabel}` : ''}
                      </span>
                    </div>
                  ) : (
                    <div className="space-y-2 pt-1">
                      <button
                        type="button"
                        disabled={isReadOnly || modelBusy}
                        onClick={() => setPickerTarget(conn.connectionId)}
                        aria-label={t('im.modelPickerTitle')}
                        className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-input bg-background px-2.5 py-1.5 text-left transition-colors hover:border-border hover:bg-accent/40 disabled:opacity-60"
                      >
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/40">
                          <LLMProviderLogo provider={connCustomProvider} className="h-3.5 w-3.5" />
                        </span>
                        <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-xs">
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {getProviderDisplayName(connCustomProvider)}
                          </span>
                          <span className="truncate font-medium text-foreground">
                            {connCustomPresentation.displayLabel}
                          </span>
                        </div>
                        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                      </button>
                      <ReasoningEffortControl
                        key={`${conn.connectionId}:${connCustomProvider}:${connCustomPresentation.effectiveModelId}`}
                        variant="compact"
                        value={conn.customEffort || DEFAULT_EFFORT_VALUE}
                        options={connCustomPresentation.option?.effort?.values ?? []}
                        modelDefaultEffort={connCustomPresentation.option?.effort?.default}
                        onChange={(nextEffort) => {
                          void handleUpdateConnectionModel(conn.connectionId, {
                            modelMode: 'custom',
                            customProvider: connCustomProvider,
                            customEffort: nextEffort === DEFAULT_EFFORT_VALUE ? null : nextEffort,
                          });
                        }}
                        label={t('im.modelEffortLabel')}
                        disabled={isReadOnly || modelBusy}
                        className="pt-1"
                      />
                    </div>
                  )}

                  {hasCrossEngineActiveConv && (
                    <div className="flex items-start gap-1.5 rounded-md border border-amber-300/70 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>
                        {t('im.crossEngineSwitchHint', {
                          provider: getProviderDisplayName(effectiveConnProvider),
                        })}
                      </span>
                    </div>
                  )}
                </div>

                <div className="space-y-2 border-t border-border/60 pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                      <span>{t('im.permissionCeilingLabel')}</span>
                    </div>
                    {permissionBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                  </div>
                  <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/75 bg-muted/40 p-1">
                    {(
                      [
                        { value: 'acceptEdits', label: t('im.permissionAcceptEdits') },
                        { value: 'default', label: t('im.permissionDefault') },
                      ] as const
                    ).map((option) => {
                      const selected = conn.remotePermissionMode === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          disabled={isReadOnly || permissionBusy}
                          aria-pressed={selected}
                          onClick={() => {
                            if (selected) return;
                            void handleUpdateConnectionPermission(conn.connectionId, option.value);
                          }}
                          className={cn(
                            'rounded-md px-2 py-1.5 text-center text-xs font-medium transition-colors disabled:opacity-60',
                            selected
                              ? 'bg-background text-primary shadow-xs ring-1 ring-border/70'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {conn.remotePermissionMode === 'acceptEdits'
                      ? t('im.permissionAcceptEditsHint')
                      : t('im.permissionDefaultHint')}
                  </p>
                  {effectiveConnProvider === 'codex' && conn.remotePermissionMode === 'acceptEdits' && (
                    <div className="flex items-start gap-1.5 rounded-md border border-amber-300/70 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>{t('im.codexAcceptEditsWarning')}</span>
                    </div>
                  )}
                </div>

                <div className="space-y-2 border-t border-border/60 pt-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                    <span>{t(weixin ? 'im.wxOwner' : 'im.bindingsTitle')}</span>
                  </div>
                  {details.bindings.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('im.bindingsEmpty')}</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {details.bindings.map((binding) => (
                        <span
                          key={binding.bindingId}
                          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-xs"
                        >
                          <span className="min-w-0 truncate" title={binding.externalUserId}>
                            {binding.externalUserId}
                          </span>
                          {!weixin && !isReadOnly && (
                            <button
                              type="button"
                              aria-label={`${t('im.removeBinding')} ${binding.externalUserId}`}
                              disabled={busyActionKey === `unbind:${binding.bindingId}`}
                              onClick={() => void handleRemoveBinding(conn.connectionId, binding.bindingId)}
                              className="shrink-0 text-muted-foreground hover:text-destructive"
                            >
                              ×
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                  {!weixin && !isReadOnly && (
                    <div className="flex items-center gap-2">
                      <Input
                        value={newBindingUserByConn[conn.connectionId] ?? ''}
                        onChange={(e) => setNewBindingUserByConn((prev) => ({
                          ...prev,
                          [conn.connectionId]: e.target.value,
                        }))}
                        placeholder={t('im.bindingPlaceholder')}
                        className="h-8 text-xs"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busyActionKey === `bind:${conn.connectionId}`}
                        onClick={() => void handleAddBinding(conn.connectionId)}
                      >
                        <UserPlus className="mr-1 h-3.5 w-3.5" />
                        {t('im.addBinding')}
                      </Button>
                    </div>
                  )}
                </div>

                {/* Active IM conversations */}
                <div className="space-y-1.5 border-t border-border/50 pt-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
                    <span>{t('im.conversationsTitle')}</span>
                    <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                      {details.conversations.length}
                    </span>
                  </div>
                  {details.conversations.length > 0 && (
                    <div className="space-y-1.5">
                      {details.conversations.map((conv) => (
                        <div
                          key={conv.conversationId}
                          className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5 overflow-hidden">
                            <div
                              className="truncate font-mono text-[11px] text-foreground"
                              title={conv.canonicalThreadKey}
                            >
                              {conv.canonicalThreadKey}
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              → {conv.sessionId.slice(0, 8)} ({conv.status})
                            </div>
                          </div>
                          {!isReadOnly && conv.status === 'active' && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 shrink-0 whitespace-nowrap px-2 text-xs"
                              disabled={busyActionKey === `reset:${conv.conversationId}`}
                              onClick={() => void handleResetConversation(conn.connectionId, conv.conversationId)}
                            >
                              <RefreshCw className="mr-1 h-3 w-3" />
                              {t('im.resetConversation')}
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* V1b Reconciliation & Permanent Delivery Failure Review */}
                {(details.reconciliationItems.length > 0 || details.failedOutboxItems.length > 0) && (
                  <div className="space-y-2 border-t border-border/60 pt-2.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>{t('im.issuesTitle')}</span>
                    </div>
                    <div className="space-y-1.5">
                      {details.reconciliationItems.map((item) => (
                        <div
                          key={item.inboxId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300/70 bg-amber-50/70 px-2.5 py-1.5 text-xs dark:border-amber-800/60 dark:bg-amber-950/30"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="truncate font-medium text-amber-900 dark:text-amber-200">
                              {t('im.reconciliationBadge')}
                              {item.sessionId ? ` · ${item.sessionId.slice(0, 8)}` : ''}
                            </div>
                            <p className="break-words text-[11px] text-amber-800/90 dark:text-amber-200/80">
                              {item.errorMessage || item.errorCode || t('im.reconciliationDefaultHint')}
                            </p>
                          </div>
                          {!isReadOnly && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busyActionKey === `ack-inbox:${item.inboxId}`}
                              onClick={() => void handleAcknowledgeInboxIssue(conn.connectionId, item.inboxId)}
                            >
                              {t('im.acknowledgeIssue')}
                            </Button>
                          )}
                        </div>
                      ))}
                      {details.failedOutboxItems.map((item) => {
                        const isUncertain = item.status === 'uncertain';
                        return (
                          <div
                            key={item.outboxId}
                            className={cn(
                              'flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs',
                              isUncertain
                                ? 'border-amber-300/70 bg-amber-50/70 dark:border-amber-800/60 dark:bg-amber-950/30'
                                : 'border-red-300/70 bg-red-50/70 dark:border-red-900/60 dark:bg-red-950/30',
                            )}
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div
                                className={cn(
                                  'truncate font-medium',
                                  isUncertain
                                    ? 'text-amber-900 dark:text-amber-200'
                                    : 'text-red-900 dark:text-red-200',
                                )}
                                title={item.segmentKey}
                              >
                                {t(isUncertain ? 'im.uncertainOutboxBadge' : 'im.failedOutboxBadge')} · {item.segmentKey}
                              </div>
                              <p
                                className={cn(
                                  'break-words text-[11px]',
                                  isUncertain
                                    ? 'text-amber-800/90 dark:text-amber-200/80'
                                    : 'text-red-800/90 dark:text-red-300/80',
                                )}
                              >
                                {item.lastError || (isUncertain ? t('im.uncertainOutboxHint') : 'Delivery failed permanently')}
                              </p>
                            </div>
                            {!isReadOnly && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={busyActionKey === `ack-outbox:${item.outboxId}`}
                                onClick={() => void handleAcknowledgeOutboxIssue(conn.connectionId, item.outboxId)}
                              >
                                {t(isUncertain ? 'im.discardUncertainReply' : 'im.acknowledgeIssue')}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <UnifiedModelPicker
        wrapperClassName="z-[10000]"
        open={pickerTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPickerTarget(null);
          }
        }}
        provider={activePickerProvider}
        model={activePickerPresentation.effectiveModelId}
        providerModelCatalog={modelCatalog}
        allowedProviders={BOT_COORDINATOR_PROVIDERS}
        providerAuthStatus={providerAuthStatus}
        loading={modelsLoading}
        onSelect={handlePickerSelect}
        dialogTitle={t('im.modelPickerTitle')}
      />
    </div>
  );
}
