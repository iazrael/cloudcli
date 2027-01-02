/**
 * Inbound IM conversation router enforcing default-deny authorization, DM
 * canonical thread keying, L1 control command execution, and idempotent
 * `im_inbox` persistence.
 *
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */

import { isRetiredProvider } from '@/shared/index.js';
import { randomUUID } from 'node:crypto';

import { botsService, resolveImPermissionCeiling } from '@/modules/bots/index.js';
import type { BotsRuntime } from '@/modules/bots/index.js';
import { projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { BotRecord, ImConnectionRow, ImInboundEvent, ImInboxRow, LLMProvider } from '@/shared/types.js';
import { resolveImConnectionModelTarget } from '@/shared/utils.js';

import type { ImCommandRouter } from './im-command-router.service.js';
import type { ImConnectionManager } from './im-connection-manager.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import { IM_DEFAULT_SEGMENT_LIMITS } from './im-dispatcher.service.js';
import type { ImMetricsService } from './im-metrics.service.js';
import { splitReadableMessage } from './im-message-segments.js';
import { getImPlatformDriver } from './im-platform-registry.service.js';

const DEFAULT_PLAIN_MESSAGE_DEBOUNCE_MS = 3000;
const DEFAULT_PLAIN_MESSAGE_MAX_WAIT_MS = 8000;
const AWAITING_INSTRUCTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AWAITING_INSTRUCTION_REMINDER_MS = 5 * 60 * 1000;
const MAX_AWAITING_INSTRUCTION_BATCHES = 20;

export type ImConversationRouterDispatcherBridge = {
  poke(botId: string): void;
  pokeOutbox(): void;
  onPlainMessageAccepted(row: ImInboxRow): void;
  onAwaitingInstructionAccepted(row: ImInboxRow): void;
  handleStopCommand(input: {
    connection: ImConnectionRow;
    canonicalThreadKey: string;
    channelId: string;
    replyThreadTs: string | null;
    principalUserId: number;
  }): Promise<string>;
};

function buildDmThreadKey(workspaceId: string, channelId: string, externalUserId: string): string {
  return `dm:${workspaceId}:${channelId}:${externalUserId}`;
}

function buildIdempotencyKey(event: ImInboundEvent): string {
  const uniquePart = event.eventId || `${event.channelId}:${event.messageTs}`;
  return `${event.platform}:${event.workspaceId}:${uniquePart}`;
}

/**
 * Creates the inbound IM conversation router.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImConversationRouter(dependencies: {
  db: ImDatabaseService;
  connectionManager: ImConnectionManager;
  commandRouter: ImCommandRouter;
  botsRuntime: BotsRuntime;
  runtime?: ProviderRuntimeGateway;
  dispatcher: ImConversationRouterDispatcherBridge;
  metrics?: ImMetricsService;
  /** Debounce window (ms) for plain messages on platforms using inbox debounce (default 3000; 0 disables). */
  plainMessageDebounceMs?: number;
  /** Hard cap (ms) from the first message in a plain debounce group (default 8000). */
  plainMessageMaxWaitMs?: number;
}) {
  const plainMessageDebounceMs = dependencies.plainMessageDebounceMs ?? DEFAULT_PLAIN_MESSAGE_DEBOUNCE_MS;
  const plainMessageMaxWaitMs = dependencies.plainMessageMaxWaitMs ?? DEFAULT_PLAIN_MESSAGE_MAX_WAIT_MS;
  const isStillAuthorized = (
    connectionId: string,
    workspaceId: string,
    externalUserId: string,
    principalUserId: number,
  ): boolean => {
    const conn = dependencies.db.getConnectionById(connectionId);
    if (!conn || conn.enabled !== 1 || conn.workspace_id !== workspaceId) {
      return false;
    }
    const activeBinding = dependencies.db.findActiveBinding(connectionId, workspaceId, externalUserId);
    if (!activeBinding || activeBinding.principal_user_id !== principalUserId) {
      return false;
    }
    if (!userDb.getUserById(principalUserId)) {
      return false;
    }
    return Boolean(resolveActiveBot(conn.bot_id));
  };

  const reactReceivedBestEffort = (connectionId: string, event: ImInboundEvent): void => {
    const caps = getImPlatformDriver(event.platform)?.capabilities;
    if (!caps?.reactions || !event.messageTs || event.eventId?.startsWith('slash:')) {
      return;
    }
    void dependencies.connectionManager
      .addReaction(connectionId, {
        channelId: event.channelId,
        threadTs: event.replyThreadTs,
        messageTs: event.messageTs,
        emoji: 'eyes',
      })
      .then((res) => {
        if (!res.ok && /missing_scope/i.test(res.error ?? '')) {
          console.warn(
            '[ImConversationRouter] Could not add eyes reaction (missing reaction write scope).',
          );
        }
      })
      .catch(() => console.warn('[IM] Could not update message reaction.'));
  };

  const resolveActiveBot = (botId: string): BotRecord | null => {
    const bot = botsService.getBotById(botId);
    if (!bot || bot.status !== 'active') {
      return null;
    }
    const project = projectsDb.getProjectPath(bot.projectPath);
    if (!project || project.isArchived) {
      return null;
    }
    return bot;
  };

  const formatHelpReply = async (
    bot: BotRecord,
    provider: LLMProvider,
  ): Promise<string> => {
    const [skills, customCommands] = await Promise.all([
      dependencies.commandRouter.listSkills(provider, bot.projectPath),
      dependencies.commandRouter.listCustomCommands(bot.projectPath),
    ]);
    const caps = dependencies.commandRouter.getCapabilities(provider);
    const lines = [
      `**${bot.name}** 可用指令（私聊可用 \`/指令\` 或 \`!指令\`，指令前可加空格）：`,
      '- `help`：查看本帮助',
      '- `skills`：列出当前工作区可用 Skills 与自定义命令',
      '- `status`：查看当前绑定会话、引擎与排队状态',
      '- `stop`：中断当前 IM 回合并撤回排队消息',
      '- `new`：原地开启新会话（旧会话保留在 CloudCLI 历史中）',
      caps.supportsContextClearing
        ? '- `clear`：清空当前会话上下文'
        : '- `clear`：当前引擎不支持，请改用 `new`',
      caps.supportsCompaction
        ? '- `compact`：压缩当前会话上下文'
        : '- `compact`：当前引擎不支持',
      ...(caps.supportsSideQuestions
        ? ['- `btw <问题>`：只读旁问（不打断主对话，直接基于当前会话回答）']
        : []),
    ];
    if (skills.length > 0) {
      const preview = skills.slice(0, 10).map((s) => `\`${s.command}\``).join('、');
      lines.push(`- 已发现 ${skills.length} 个 Skills：${preview}${skills.length > 10 ? ' …（发送 ` /skills` 查看全部）' : ''}`);
    }
    if (customCommands.length > 0) {
      const preview = customCommands.slice(0, 8).map((c) => `\`${c.name}\``).join('、');
      lines.push(`- 已发现 ${customCommands.length} 个自定义命令：${preview}${customCommands.length > 8 ? ' …' : ''}`);
    }
    return lines.join('\n');
  };

  const formatSkillsReply = async (bot: BotRecord, provider: LLMProvider): Promise<string> => {
    const [skills, customCommands] = await Promise.all([
      dependencies.commandRouter.listSkills(provider, bot.projectPath),
      dependencies.commandRouter.listCustomCommands(bot.projectPath),
    ]);
    if (skills.length === 0 && customCommands.length === 0) {
      return `当前 Bot（${bot.name} / ${provider}）未发现可用 Skills 或自定义命令。`;
    }
    const lines: string[] = [];
    if (skills.length > 0) {
      lines.push(`**${bot.name}**（${provider}）可用 Skills（共 ${skills.length} 个，私聊可用 \` /skill\` 或 \`!skill\` 调用）：`);
      for (const skill of skills.slice(0, 30)) {
        const desc = skill.description?.trim() ? ` — ${skill.description.trim().slice(0, 80)}` : '';
        lines.push(`- \`${skill.command}\`${desc}`);
      }
      if (skills.length > 30) {
        lines.push(`… 其余 ${skills.length - 30} 个请在 CloudCLI 页面查看。`);
      }
    }
    if (customCommands.length > 0) {
      lines.push(`自定义 Markdown 命令（共 ${customCommands.length} 个）：`);
      for (const cmd of customCommands.slice(0, 20)) {
        const desc = cmd.description?.trim() ? ` — ${cmd.description.trim().slice(0, 80)}` : '';
        lines.push(`- \`${cmd.name}\`${desc}`);
      }
    }
    return lines.join('\n');
  };

  return {
    async handleInboundEvent(event: ImInboundEvent): Promise<{
      accepted: boolean;
      reason?: string;
      inboxId?: string;
    }> {
      if (event.isSelf || event.isSystemChange) {
        return { accepted: false, reason: 'ignored_event' };
      }
      if (!dependencies.db.isHealthy()) {
        return { accepted: false, reason: 'im_db_unavailable' };
      }

      const connection = dependencies.db.getConnectionById(event.connectionId);
      if (!connection || connection.enabled !== 1) {
        return { accepted: false, reason: 'connection_disabled' };
      }
      if (event.platform !== connection.platform || connection.workspace_id && event.workspaceId !== connection.workspace_id) {
        return { accepted: false, reason: 'workspace_mismatch' };
      }

      // V1a strictly restricts traffic to DMs when group_mode === 'disabled'.
      if (!event.isDM && connection.group_mode === 'disabled') {
        return { accepted: false, reason: 'group_disabled' };
      }

      // Default-deny: only explicitly bound external users backed by an active CloudCLI user.
      const binding = dependencies.db.findActiveBinding(
        connection.connection_id,
        event.workspaceId,
        event.externalUserId,
      );
      if (!binding) {
        return { accepted: false, reason: 'user_not_authorized' };
      }
      const activeUser = userDb.getUserById(binding.principal_user_id);
      if (!activeUser) {
        return { accepted: false, reason: 'principal_user_inactive' };
      }

      const bot = resolveActiveBot(connection.bot_id);
      if (!bot) {
        return { accepted: false, reason: 'bot_inactive' };
      }

      const platformDriver = getImPlatformDriver(event.platform);
      const caps = platformDriver?.capabilities;
      if (!platformDriver || !caps) {
        return { accepted: false, reason: 'unsupported_platform' };
      }
      const canonicalThreadKey = buildDmThreadKey(
        event.workspaceId,
        event.channelId,
        event.externalUserId,
      );
      const idempotencyKey = buildIdempotencyKey(event);
      if (caps?.inboundBackpressure === 'throw_to_retry') {
        const committed = dependencies.db.getInboxByEvent(event.connectionId, idempotencyKey);
        if (committed) return { accepted: false, reason: 'duplicate_event', inboxId: committed.inbox_id };
      }
      const replyThreadTs = event.replyThreadTs;
      // Bind every control reply to the original caller, including retries after rate limits.
      const sendDirectFeedback = async (
        markdown: string,
        options?: { forceOutbox?: boolean; nextRetryAt?: number },
      ): Promise<{ queuedOutbox: boolean; nextRetryAt: number }> => {
        const connectionId = connection.connection_id;
        const principalUserId = binding.principal_user_id;
        const { workspaceId, externalUserId, channelId } = event;
        const authorized = () => isStillAuthorized(connectionId, workspaceId, externalUserId, principalUserId);
        if (!authorized()) return { queuedOutbox: false, nextRetryAt: 0 };
        const message = { channelId, threadTs: replyThreadTs, markdown };
        let retryAt = options?.nextRetryAt ?? 0;
        if (!options?.forceOutbox) {
          const result = await dependencies.connectionManager.postMessage(connectionId, message);
          if (result.ok || !authorized()) return { queuedOutbox: false, nextRetryAt: 0 };
          retryAt = result.rateLimited ? Date.now() + (result.retryAfterMs ?? 5000) : 0;
        }
        dependencies.db.enqueueOutboxIdempotent({
          inboxId: `ctrl_${randomUUID()}`,
          connectionId,
          segmentKey: 'control_reply',
          nextRetryAt: retryAt,
          channelId,
          threadTs: replyThreadTs,
          externalUserId,
          principalUserId,
          contentMarkdown: markdown,
        });
        dependencies.dispatcher.pokeOutbox();
        return { queuedOutbox: true, nextRetryAt: retryAt };
      };

      const targetModel = resolveImConnectionModelTarget(bot, connection);
      const effectiveProvider: LLMProvider = targetModel.provider;
      const readConversationSessionState = () => {
        const existingConv = dependencies.db.getConversationByKey(
          connection.connection_id,
          canonicalThreadKey,
        );
        const activeSession = existingConv && existingConv.status === 'active'
          ? sessionsDb.getSessionById(existingConv.session_id)
          : null;
        const validBoundSession = activeSession && !activeSession.isArchived && activeSession.bot_id === bot.botId
          ? activeSession
          : null;
        const matchingActiveSession = validBoundSession && validBoundSession.provider === targetModel.provider
          ? validBoundSession
          : null;
        return { existingConv, validBoundSession, matchingActiveSession };
      };
      // Do not reinterpret a stored custom Cursor target as the default coordinator, or
      // rotate an old Cursor-owned conversation to another provider on the next DM.
      if (isRetiredProvider(connection.model_mode === 'custom' ? connection.custom_provider : bot.defaultProvider)
        || isRetiredProvider(readConversationSessionState().validBoundSession?.provider)) {
        await sendDirectFeedback('Cursor Agent 已退役，这段对话只能查看，消息未执行。');
        return { accepted: false, reason: 'PROVIDER_RETIRED' };
      }
      const flushConversationDebounceBarrier = (): void => {
        if (dependencies.db.sealConversationCoalesceBarrier(connection.connection_id, canonicalThreadKey) > 0) {
          dependencies.dispatcher.poke(bot.botId);
        }
      };

      const routed = event.hasInstruction === false
        ? { kind: 'plain_prompt' as const, promptText: event.text }
        : await dependencies.commandRouter.route({
            rawText: event.text,
            provider: effectiveProvider,
            workspacePath: bot.projectPath,
            stripLeadingMention: !event.isDM,
          });

      if (routed.kind === 'web_only' || routed.kind === 'unknown_command') {
        flushConversationDebounceBarrier();
        await sendDirectFeedback(routed.replyText);
        return { accepted: true, reason: routed.kind };
      }

      if (routed.kind === 'side_question') {
        if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
          return { accepted: false, reason: 'duplicate_event' };
        }
        flushConversationDebounceBarrier();
        const { validBoundSession, matchingActiveSession } = readConversationSessionState();
        if (!validBoundSession) {
          await sendDirectFeedback('当前还没有活跃会话可供 `/btw` 旁问，请先发送一条普通消息建立会话。');
          return { accepted: true, reason: 'side_question_no_session' };
        }
        if (!matchingActiveSession) {
          await sendDirectFeedback(`当前渠道已切换至 \`${targetModel.provider}\` 引擎，请先发送一条普通消息建立新引擎会话后再使用 \`/btw\` 旁问。`);
          return { accepted: true, reason: 'side_question_provider_changed' };
        }
        if (!dependencies.runtime?.askSideQuestion) {
          await sendDirectFeedback('当前运行环境未启用 `/btw` 旁问服务。');
          return { accepted: true, reason: 'side_question_unavailable' };
        }
        const askSideQuestion = dependencies.runtime.askSideQuestion;
        const targetSessionId = matchingActiveSession.session_id;
        const targetProviderSessionId = matchingActiveSession.provider_session_id || matchingActiveSession.session_id;
        const canReact = Boolean(caps?.reactions && event.messageTs && !event.eventId?.startsWith('slash:'));
        const swapBtwReaction = async (fromEmoji: string | null, toEmoji: string | null): Promise<void> => {
          if (!canReact) return;
          if (!isStillAuthorized(connection.connection_id, event.workspaceId, event.externalUserId, binding.principal_user_id)) {
            return;
          }
          if (fromEmoji) {
            await dependencies.connectionManager
              .removeReaction(connection.connection_id, {
                channelId: event.channelId,
                threadTs: replyThreadTs,
                messageTs: event.messageTs,
                emoji: fromEmoji,
              })
              .catch(() => console.warn('[IM] Could not update message reaction.'));
          }
          if (toEmoji) {
            await dependencies.connectionManager
              .addReaction(connection.connection_id, {
                channelId: event.channelId,
                threadTs: replyThreadTs,
                messageTs: event.messageTs,
                emoji: toEmoji,
              })
              .catch(() => console.warn('[IM] Could not update message reaction.'));
          }
        };
        void (async () => {
          try {
            await swapBtwReaction(null, 'eyes');
            await swapBtwReaction('eyes', 'thinking_face');
            const outcome = await askSideQuestion(
              effectiveProvider,
              {
                appSessionId: targetSessionId,
                providerSessionId: targetProviderSessionId,
                projectPath: bot.projectPath,
                question: routed.question,
                model: targetModel.model,
                signal: AbortSignal.timeout(90_000),
              },
              { delta: () => {} },
            );
            // Re-verify user authorization before sending the async `/btw` answer (P1-2).
            if (!isStillAuthorized(connection.connection_id, event.workspaceId, event.externalUserId, binding.principal_user_id)) {
              return;
            }
            if (outcome.status === 'done' && outcome.answer.trim()) {
              const chunks = splitReadableMessage(outcome.answer.trim(), IM_DEFAULT_SEGMENT_LIMITS);
              let forceOutbox = false;
              let nextRetryAt = 0;
              for (const chunk of chunks) {
                const sent = await sendDirectFeedback(chunk, forceOutbox ? { forceOutbox: true, nextRetryAt } : undefined);
                if (sent.queuedOutbox) {
                  forceOutbox = true;
                  nextRetryAt = Math.max(nextRetryAt, sent.nextRetryAt);
                }
              }
              await swapBtwReaction('thinking_face', 'ok_hand');
            } else {
              const errDetail = outcome.status === 'error' ? outcome.error : '未返回回答。';
              await sendDirectFeedback(`旁问执行失败：${errDetail || '未返回回答。'}`);
              await swapBtwReaction('thinking_face', 'x');
            }
          } catch (error) {
            if (!isStillAuthorized(connection.connection_id, event.workspaceId, event.externalUserId, binding.principal_user_id)) {
              return;
            }
            const msg = error instanceof Error ? error.message : String(error);
            await sendDirectFeedback(`旁问执行异常：${msg}`);
            await swapBtwReaction('thinking_face', 'x');
          }
        })();
        return { accepted: true, reason: 'side_question' };
      }

      if (routed.kind === 'control') {
        if (routed.command === 'help') {
          flushConversationDebounceBarrier();
          const text = await formatHelpReply(bot, effectiveProvider);
          await sendDirectFeedback(text);
          return { accepted: true, reason: 'control_help' };
        }
        if (routed.command === 'skills') {
          flushConversationDebounceBarrier();
          const text = await formatSkillsReply(bot, effectiveProvider);
          await sendDirectFeedback(text);
          return { accepted: true, reason: 'control_skills' };
        }
        if (routed.command === 'status') {
          flushConversationDebounceBarrier();
          const { validBoundSession, matchingActiveSession } = readConversationSessionState();
          const queuedCount = dependencies.db.countPendingInboxForBot(bot.botId);
          const awaitingCount = dependencies.db.countAwaitingInstructionForConversation(
            connection.connection_id,
            canonicalThreadKey,
          );
          const running = dependencies.botsRuntime.runRegistry.getActiveRun(bot.botId);
          const sessionDesc = matchingActiveSession
            ? matchingActiveSession.custom_name || matchingActiveSession.session_id
            : validBoundSession
              ? `${validBoundSession.custom_name || validBoundSession.session_id}（引擎已切换为 ${targetModel.provider}，下一条消息将开启新会话）`
              : '尚未建立（发送消息将自动创建）';
          const effectiveModelLabel = targetModel.model || '引擎默认';
          const effortSuffix = targetModel.effort ? ` · 推理：${targetModel.effort}` : '';
          const sourceLabel = targetModel.isCustom ? '渠道专属' : '跟随 Bot 默认';
          const effectivePermissionMode = resolveImPermissionCeiling(
            bot.permissionMode,
            connection.remote_permission_mode,
            effectiveProvider,
          );
          const permissionSuffix = effectivePermissionMode !== bot.permissionMode
            ? `（连接设置 \`${connection.remote_permission_mode}\`，Bot 配置为 \`${bot.permissionMode}\`）`
            : '';
          const text = [
            `**${bot.name}** 状态：`,
            `- 当前会话：${sessionDesc}`,
            `- 引擎：${targetModel.provider} · 模型：${effectiveModelLabel}${effortSuffix}（${sourceLabel}）`,
            `- 权限模式：\`${effectivePermissionMode}\`${permissionSuffix}`,
            `- 运行状态：${running ? `运行中（来源: ${running.source}）` : '空闲'}`,
            `- 排队消息数：${queuedCount}`,
            ...(awaitingCount > 0 ? [`- 待补充说明文件批次：${awaitingCount}`] : []),
          ].join('\n');
          await sendDirectFeedback(text);
          return { accepted: true, reason: 'control_status' };
        }
        if (routed.command === 'stop') {
          if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
            return { accepted: false, reason: 'duplicate_event' };
          }
          const reply = await dependencies.dispatcher.handleStopCommand({
            connection,
            canonicalThreadKey,
            channelId: event.channelId,
            replyThreadTs,
            principalUserId: binding.principal_user_id,
          });
          await sendDirectFeedback(reply);
          return { accepted: true, reason: 'control_stop' };
        }
        if (routed.command === 'new') {
          // Deduplicate redelivered `/new` or `/bot new` events before creating a new Session (P2-2).
          if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
            return { accepted: false, reason: 'duplicate_event' };
          }
          flushConversationDebounceBarrier();
          if (
            dependencies.db.hasUnsettledInboxForConversation(connection.connection_id, canonicalThreadKey)
            || dependencies.botsRuntime.runRegistry.isBotRunning(bot.botId)
          ) {
            await sendDirectFeedback('当前 Bot 正在运行或仍有待处理消息，请等待当前回合结束或先发送 ` /stop` 后再开启新会话。');
            return { accepted: true, reason: 'control_new_busy' };
          }

          dependencies.db.resetConversationInboundState(
            connection.connection_id,
            canonicalThreadKey,
            'Cleared on /new session switch.',
          );
          const { existingConv, validBoundSession } = readConversationSessionState();
          const previousSessionId = validBoundSession?.session_id ?? null;
          const plannedSessionId = randomUUID();
          dependencies.db.createSessionIntent({
            sessionId: plannedSessionId,
            connectionId: connection.connection_id,
            canonicalThreadKey,
            botId: bot.botId,
          });
          let created: { sessionId: string; provider: LLMProvider };
          try {
            created = dependencies.botsRuntime.createVerifiedBotSession({
              botId: bot.botId,
              sessionId: plannedSessionId,
              provider: targetModel.provider,
              model: targetModel.model,
              effort: targetModel.effort,
              permissionMode: connection.remote_permission_mode,
              permissionCeiling: connection.remote_permission_mode,
              sessionName: `${bot.name} (IM)`,
              initialPrompt: '',
            });
            dependencies.db.commitSessionIntentWithConversation({
              sessionId: created.sessionId,
              connectionId: connection.connection_id,
              workspaceId: event.workspaceId,
              channelId: event.channelId,
              conversationKind: 'dm',
              canonicalThreadKey,
              botId: bot.botId,
              existingConversation: Boolean(existingConv),
            });
          } catch (error) {
            try {
              sessionsDb.deleteSessionById(plannedSessionId);
              dependencies.db.deleteSessionIntent(plannedSessionId);
            } catch {
              console.warn('[IM] Session cleanup failed, retaining intent for recovery:', plannedSessionId);
            }
            throw error;
          }
          if (previousSessionId) {
            void dependencies.botsRuntime.autoConsolidator.triggerImmediate(
              bot.botId,
              previousSessionId,
              'clear',
              { rescheduleOnDefer: true },
            );
          }
          await sendDirectFeedback(`已为 **${bot.name}** 开启新会话（\`${created.provider}\`），后续消息将发送至新会话；旧会话已保留在 CloudCLI 历史记录中。`);
          return { accepted: true, reason: 'control_new' };
        }
        if (routed.command === 'clear') {
          if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
            return { accepted: false, reason: 'duplicate_event' };
          }
          flushConversationDebounceBarrier();
          if (
            dependencies.db.hasUnsettledInboxForConversation(connection.connection_id, canonicalThreadKey)
            || dependencies.botsRuntime.runRegistry.isBotRunning(bot.botId)
          ) {
            await sendDirectFeedback('当前 Bot 正在运行或仍有待处理消息，请等待当前回合结束或先发送 ` /stop` 后再清空上下文。');
            return { accepted: true, reason: 'control_clear_busy' };
          }
          dependencies.db.resetConversationInboundState(
            connection.connection_id,
            canonicalThreadKey,
            'Cleared on /clear context reset.',
          );
          const { existingConv, validBoundSession, matchingActiveSession } = readConversationSessionState();
          if (!validBoundSession) {
            await sendDirectFeedback('当前还没有活跃会话可清空，直接发送消息即可开始新对话。');
            return { accepted: true, reason: 'control_clear_empty' };
          }
          if (!matchingActiveSession) {
            if (existingConv) {
              dependencies.db.invalidateConversationById(existingConv.conversation_id);
            }
            void dependencies.botsRuntime.autoConsolidator.triggerImmediate(
              bot.botId,
              validBoundSession.session_id,
              'clear',
              { rescheduleOnDefer: true },
            );
            await sendDirectFeedback(`当前渠道已切换至 \`${targetModel.provider}\` 引擎，旧会话映射已重置，直接发送消息即可按新引擎开始对话。`);
            return { accepted: true, reason: 'control_clear_provider_changed' };
          }
          const providerCaps = dependencies.commandRouter.getCapabilities(effectiveProvider);
          if (!providerCaps.supportsContextClearing) {
            await sendDirectFeedback(`当前引擎 (${effectiveProvider}) 不支持 \`/clear\`，请发送 \` /new\` 或 \`!new\` 开启新会话。`);
            return { accepted: true, reason: 'control_clear_unsupported' };
          }
          try {
            const cleared = await sessionsService.clearSessionContext(matchingActiveSession.session_id);
            await sendDirectFeedback(cleared.cleared
              ? '已清空当前会话上下文，后续对话将在同一会话中重新开始。'
              : '当前会话尚未产生可清空的上下文。');
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            await sendDirectFeedback(`无法清空上下文：${msg}`);
          }
          return { accepted: true, reason: 'control_clear' };
        }
        return { accepted: true, reason: 'control' };
      }

      const promptText = routed.kind === 'plain_prompt'
        ? routed.promptText
        : routed.kind === 'custom_command_expanded'
          ? routed.expandedPrompt
          : routed.canonicalPrompt;
      const allowSlashPassthrough = routed.kind === 'engine_passthrough' || routed.kind === 'skill_passthrough';
      const hasInstruction = event.hasInstruction !== false;
      const attachmentCount = Math.max(0, event.attachmentCount ?? 0);

      if (!promptText.trim() && attachmentCount === 0) {
        return { accepted: false, reason: 'empty_prompt' };
      }

      const isCommandTurn = routed.kind !== 'plain_prompt';
      // Commands act as barriers: flush any debounced plain messages queued earlier in this thread.
      if (isCommandTurn) {
        flushConversationDebounceBarrier();
      }
      const { validBoundSession, matchingActiveSession } = readConversationSessionState();
      const boundSessionId = validBoundSession ? validBoundSession.session_id : null;

      if (
        !isCommandTurn
        && !hasInstruction
        && attachmentCount > 0
        && (
          Boolean(event.hasFileAttachment)
          || dependencies.db.hasActiveAwaitingInstruction(
            connection.connection_id,
            canonicalThreadKey,
            binding.principal_user_id,
            connection.config_version,
            boundSessionId,
          )
        )
      ) {
        const awaitingBatches = dependencies.db.countAwaitingInstructionForConversation(
          connection.connection_id,
          canonicalThreadKey,
        );
        if (awaitingBatches >= MAX_AWAITING_INSTRUCTION_BATCHES) {
          if (caps.inboundBackpressure !== 'throw_to_retry') {
            await sendDirectFeedback('当前待补充说明的文件批次过多，请先发送文字说明或发送 ` /stop` 清除暂存文件。');
          }
          return { accepted: false, reason: 'queue_full' };
        }
        const { inserted, row } = dependencies.db.insertAwaitingInstructionIdempotent({
          connectionId: connection.connection_id,
          idempotencyKey,
          workspaceId: event.workspaceId,
          channelId: event.channelId,
          replyThreadTs,
          sourceMessageTs: event.eventId?.startsWith('slash:') ? null : (event.messageTs || null),
          externalUserId: event.externalUserId,
          principalUserId: binding.principal_user_id,
          canonicalThreadKey,
          botId: bot.botId,
          boundSessionId,
          promptText,
          attachmentCount,
          configVersionAtAccept: connection.config_version,
          expiresAt: Date.now() + AWAITING_INSTRUCTION_TTL_MS,
          reminderDelayMs: AWAITING_INSTRUCTION_REMINDER_MS,
        });
        if (!inserted) {
          return { accepted: false, reason: 'duplicate_event', inboxId: row.inbox_id };
        }
        dependencies.metrics?.recordInboxAccepted(row.connection_id, row.bot_id);
        reactReceivedBestEffort(connection.connection_id, event);
        dependencies.dispatcher.onAwaitingInstructionAccepted(row);
        return { accepted: true, reason: 'awaiting_instruction', inboxId: row.inbox_id };
      }

      if (!promptText.trim()) {
        return { accepted: false, reason: 'empty_prompt' };
      }

      const pendingCount = dependencies.db.countPendingInboxForBot(bot.botId);
      if (pendingCount >= connection.max_queue_depth) {
        if (caps?.inboundBackpressure !== 'throw_to_retry') {
          await sendDirectFeedback(`当前 Bot 排队消息已达上限（${connection.max_queue_depth} 条），请稍后再试或发送 \` /stop\` 清理队列。`);
        }
        return { accepted: false, reason: 'queue_full' };
      }

      // Platforms whose transport already debounces ingress skip duplicate inbox debounce.
      const applyInboxDebounce = !isCommandTurn
        && caps.ingressDebounce !== 'transport'
        && plainMessageDebounceMs > 0;
      const { inserted, row, absorbedAwaitingCount } = dependencies.db.insertInboxIdempotent({
        connectionId: connection.connection_id,
        idempotencyKey,
        workspaceId: event.workspaceId,
        channelId: event.channelId,
        replyThreadTs,
        sourceMessageTs: event.eventId?.startsWith('slash:') ? null : (event.messageTs || null),
        externalUserId: event.externalUserId,
        principalUserId: binding.principal_user_id,
        canonicalThreadKey,
        botId: bot.botId,
        sessionId: matchingActiveSession ? matchingActiveSession.session_id : null,
        boundSessionId,
        promptText,
        attachmentCount,
        absorbAwaitingInstructions: !isCommandTurn,
        allowSlashPassthrough,
        coalesceBarrier: isCommandTurn,
        configVersionAtAccept: connection.config_version,
        expiresAt: Date.now() + connection.inbox_ttl_ms,
        ...(applyInboxDebounce ? { debounceMs: plainMessageDebounceMs, maxWaitMs: plainMessageMaxWaitMs } : {}),
      });

      if (!inserted) {
        return { accepted: false, reason: 'duplicate_event', inboxId: row.inbox_id };
      }

      dependencies.metrics?.recordInboxAccepted(row.connection_id, row.bot_id);
      if (absorbedAwaitingCount > 0) {
        dependencies.metrics?.recordInboxMerged(row.connection_id, row.bot_id, absorbedAwaitingCount);
      }

      reactReceivedBestEffort(connection.connection_id, event);
      if (isCommandTurn) {
        dependencies.dispatcher.poke(bot.botId);
      } else {
        dependencies.dispatcher.onPlainMessageAccepted(row);
      }
      return { accepted: true, inboxId: row.inbox_id };
    },
  };
}

export type ImConversationRouter = ReturnType<typeof createImConversationRouter>;
