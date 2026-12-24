/**
 * Inbound IM conversation router enforcing default-deny authorization, DM
 * canonical thread keying, L1 control command execution, and idempotent
 * `im_inbox` persistence.
 *
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */

import { randomUUID } from 'node:crypto';

import { botsService } from '@/modules/bots/index.js';
import type { BotsRuntime } from '@/modules/bots/index.js';
import { projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { BotRecord, LLMProvider } from '@/shared/types.js';

import type { ImCommandRouter } from './im-command-router.service.js';
import type { ImConnectionManager, ImInboundEvent } from './im-connection-manager.service.js';
import type { ImConnectionRow, ImDatabaseService } from './im-database.service.js';
import { splitMarkdownSegments } from './im-dispatcher.service.js';

export type ImConversationRouterDispatcherBridge = {
  poke(botId: string): void;
  pokeOutbox(): void;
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
}) {
  const sendDirectFeedback = async (
    connectionId: string,
    channelId: string,
    threadTs: string | null,
    markdown: string,
    recipient?: { externalUserId?: string | null; principalUserId?: number | null },
  ): Promise<void> => {
    const result = await dependencies.connectionManager.postMessage(connectionId, {
      channelId,
      threadTs,
      markdown,
    });
    if (!result.ok) {
      // Fall back to persistent outbox so transient rate limits never drop control replies.
      const syntheticInboxId = `ctrl_${randomUUID()}`;
      dependencies.db.enqueueOutboxIdempotent({
        inboxId: syntheticInboxId,
        connectionId,
        segmentKey: 'control_reply',
        channelId,
        threadTs,
        externalUserId: recipient?.externalUserId ?? null,
        principalUserId: recipient?.principalUserId ?? null,
        contentMarkdown: markdown,
      });
      dependencies.dispatcher.pokeOutbox();
    }
  };

  const isStillAuthorized = (
    connectionId: string,
    workspaceId: string,
    externalUserId: string,
    principalUserId: number,
  ): boolean => {
    const conn = dependencies.db.getConnectionById(connectionId);
    if (!conn || conn.enabled !== 1) {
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
    if (!event.messageTs || event.eventId?.startsWith('slash:')) {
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
            '[ImConversationRouter] Could not add eyes reaction (missing Slack Bot Token Scope `reactions:write`).',
          );
        }
      })
      .catch(() => undefined);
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
      `**${bot.name}** 可用指令（Slack 私聊可用 \` /指令\`（前面加空格）、\`!指令\` 或 \`/bot 指令\`）：`,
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
      lines.push(`**${bot.name}**（${provider}）可用 Skills（共 ${skills.length} 个，Slack 私聊可用 \` /skill\` 或 \`!skill\` 调用）：`);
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
      if (connection.workspace_id && event.workspaceId !== connection.workspace_id) {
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

      const canonicalThreadKey = buildDmThreadKey(
        event.workspaceId,
        event.channelId,
        event.externalUserId,
      );
      const idempotencyKey = buildIdempotencyKey(event);
      const replyThreadTs = event.replyThreadTs;
      const recipientMeta = {
        externalUserId: event.externalUserId,
        principalUserId: binding.principal_user_id,
      };

      const existingConv = dependencies.db.getConversationByKey(
        connection.connection_id,
        canonicalThreadKey,
      );
      const activeSession = existingConv && existingConv.status === 'active'
        ? sessionsDb.getSessionById(existingConv.session_id)
        : null;
      const effectiveProvider: LLMProvider = (
        activeSession && !activeSession.isArchived && activeSession.bot_id === bot.botId
          ? (activeSession.provider as LLMProvider)
          : bot.defaultProvider
      );

      const routed = await dependencies.commandRouter.route({
        rawText: event.text,
        provider: effectiveProvider,
        workspacePath: bot.projectPath,
        stripLeadingMention: !event.isDM,
      });

      if (routed.kind === 'web_only' || routed.kind === 'unknown_command') {
        await sendDirectFeedback(connection.connection_id, event.channelId, replyThreadTs, routed.replyText);
        return { accepted: true, reason: routed.kind };
      }

      if (routed.kind === 'side_question') {
        if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
          return { accepted: false, reason: 'duplicate_event' };
        }
        if (!activeSession || activeSession.isArchived) {
          await sendDirectFeedback(
            connection.connection_id,
            event.channelId,
            replyThreadTs,
            '当前还没有活跃会话可供 `/btw` 旁问，请先发送一条普通消息建立会话。',
            recipientMeta,
          );
          return { accepted: true, reason: 'side_question_no_session' };
        }
        if (!dependencies.runtime?.askSideQuestion) {
          await sendDirectFeedback(
            connection.connection_id,
            event.channelId,
            replyThreadTs,
            '当前运行环境未启用 `/btw` 旁问服务。',
            recipientMeta,
          );
          return { accepted: true, reason: 'side_question_unavailable' };
        }
        const askSideQuestion = dependencies.runtime.askSideQuestion;
        const targetSessionId = activeSession.session_id;
        const targetProviderSessionId = activeSession.provider_session_id || activeSession.session_id;
        const canReact = Boolean(event.messageTs && !event.eventId?.startsWith('slash:'));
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
              .catch(() => undefined);
          }
          if (toEmoji) {
            await dependencies.connectionManager
              .addReaction(connection.connection_id, {
                channelId: event.channelId,
                threadTs: replyThreadTs,
                messageTs: event.messageTs,
                emoji: toEmoji,
              })
              .catch(() => undefined);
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
                model: bot.defaultModel ?? null,
                signal: AbortSignal.timeout(90_000),
              },
              { delta: () => {} },
            );
            // Re-verify user authorization before sending the async `/btw` answer (P1-2).
            if (!isStillAuthorized(connection.connection_id, event.workspaceId, event.externalUserId, binding.principal_user_id)) {
              return;
            }
            if (outcome.status === 'done' && outcome.answer.trim()) {
              const chunks = splitMarkdownSegments(outcome.answer.trim());
              for (const chunk of chunks) {
                await sendDirectFeedback(connection.connection_id, event.channelId, replyThreadTs, chunk, recipientMeta);
              }
              await swapBtwReaction('thinking_face', 'ok_hand');
            } else {
              const errDetail = outcome.status === 'error' ? outcome.error : '未返回回答。';
              await sendDirectFeedback(
                connection.connection_id,
                event.channelId,
                replyThreadTs,
                `旁问执行失败：${errDetail || '未返回回答。'}`,
                recipientMeta,
              );
              await swapBtwReaction('thinking_face', 'x');
            }
          } catch (error) {
            if (!isStillAuthorized(connection.connection_id, event.workspaceId, event.externalUserId, binding.principal_user_id)) {
              return;
            }
            const msg = error instanceof Error ? error.message : String(error);
            await sendDirectFeedback(
              connection.connection_id,
              event.channelId,
              replyThreadTs,
              `旁问执行异常：${msg}`,
              recipientMeta,
            );
            await swapBtwReaction('thinking_face', 'x');
          }
        })();
        return { accepted: true, reason: 'side_question' };
      }

      if (routed.kind === 'control') {
        if (routed.command === 'help') {
          const text = await formatHelpReply(bot, effectiveProvider);
          await sendDirectFeedback(connection.connection_id, event.channelId, replyThreadTs, text);
          return { accepted: true, reason: 'control_help' };
        }
        if (routed.command === 'skills') {
          const text = await formatSkillsReply(bot, effectiveProvider);
          await sendDirectFeedback(connection.connection_id, event.channelId, replyThreadTs, text);
          return { accepted: true, reason: 'control_skills' };
        }
        if (routed.command === 'status') {
          const queuedCount = dependencies.db.countPendingInboxForBot(bot.botId);
          const running = dependencies.botsRuntime.runRegistry.getActiveRun(bot.botId);
          const sessionDesc = activeSession && !activeSession.isArchived
            ? `${activeSession.custom_name || activeSession.session_id} (${activeSession.provider})`
            : '尚未建立（发送消息将自动创建）';
          const text = [
            `**${bot.name}** 状态：`,
            `- 当前会话：${sessionDesc}`,
            `- 远程权限上限：\`${connection.remote_permission_mode}\``,
            `- 运行状态：${running ? `运行中（来源: ${running.source}）` : '空闲'}`,
            `- 排队消息数：${queuedCount}`,
          ].join('\n');
          await sendDirectFeedback(connection.connection_id, event.channelId, replyThreadTs, text);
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
          await sendDirectFeedback(connection.connection_id, event.channelId, replyThreadTs, reply, recipientMeta);
          return { accepted: true, reason: 'control_stop' };
        }
        if (routed.command === 'new') {
          // Deduplicate redelivered `/new` or `/bot new` events before creating a new Session (P2-2).
          if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
            return { accepted: false, reason: 'duplicate_event' };
          }
          const activeInbox = dependencies.db.findActiveRunningInbox(
            connection.connection_id,
            canonicalThreadKey,
          );
          if (activeInbox || dependencies.botsRuntime.runRegistry.isBotRunning(bot.botId)) {
            await sendDirectFeedback(
              connection.connection_id,
              event.channelId,
              replyThreadTs,
              '当前 Bot 正在运行中，请等待当前回合结束或先发送 ` /stop` 后再开启新会话。',
              recipientMeta,
            );
            return { accepted: true, reason: 'control_new_busy' };
          }

          const previousSessionId = activeSession?.session_id ?? null;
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
              // Keep intent row so restart recovery can clean up the orphan session.
            }
            throw error;
          }
          if (previousSessionId) {
            dependencies.botsRuntime.autoConsolidator.scheduleIdleConsolidation(bot.botId, previousSessionId);
          }
          await sendDirectFeedback(
            connection.connection_id,
            event.channelId,
            replyThreadTs,
            `已为 **${bot.name}** 开启新会话（\`${created.provider}\`），后续消息将发送至新会话；旧会话已保留在 CloudCLI 历史记录中。`,
            recipientMeta,
          );
          return { accepted: true, reason: 'control_new' };
        }
        if (routed.command === 'clear') {
          if (!dependencies.db.claimControlIdempotency(connection.connection_id, idempotencyKey)) {
            return { accepted: false, reason: 'duplicate_event' };
          }
          if (!activeSession || activeSession.isArchived) {
            await sendDirectFeedback(
              connection.connection_id,
              event.channelId,
              replyThreadTs,
              '当前还没有活跃会话可清空，直接发送消息即可开始新对话。',
            );
            return { accepted: true, reason: 'control_clear_empty' };
          }
          const caps = dependencies.commandRouter.getCapabilities(effectiveProvider);
          if (!caps.supportsContextClearing) {
            await sendDirectFeedback(
              connection.connection_id,
              event.channelId,
              replyThreadTs,
              `当前引擎 (${effectiveProvider}) 不支持 \`/clear\`，请发送 \` /new\` 或 \`!new\` 开启新会话。`,
            );
            return { accepted: true, reason: 'control_clear_unsupported' };
          }
          try {
            const cleared = await sessionsService.clearSessionContext(activeSession.session_id);
            await sendDirectFeedback(
              connection.connection_id,
              event.channelId,
              replyThreadTs,
              cleared.cleared
                ? '已清空当前会话上下文，后续对话将在同一会话中重新开始。'
                : '当前会话尚未产生可清空的上下文。',
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            await sendDirectFeedback(
              connection.connection_id,
              event.channelId,
              replyThreadTs,
              `无法清空上下文：${msg}`,
            );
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

      if (!promptText.trim()) {
        return { accepted: false, reason: 'empty_prompt' };
      }

      const pendingCount = dependencies.db.countPendingInboxForBot(bot.botId);
      if (pendingCount >= connection.max_queue_depth) {
        await sendDirectFeedback(
          connection.connection_id,
          event.channelId,
          replyThreadTs,
          `当前 Bot 排队消息已达上限（${connection.max_queue_depth} 条），请稍后再试或发送 \` /stop\` 清理队列。`,
        );
        return { accepted: false, reason: 'queue_full' };
      }

      const { inserted, row } = dependencies.db.insertInboxIdempotent({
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
        sessionId: activeSession && !activeSession.isArchived ? activeSession.session_id : null,
        promptText,
        allowSlashPassthrough,
        configVersionAtAccept: connection.config_version,
        expiresAt: Date.now() + connection.inbox_ttl_ms,
      });

      if (!inserted) {
        return { accepted: false, reason: 'duplicate_event', inboxId: row.inbox_id };
      }

      reactReceivedBestEffort(connection.connection_id, event);
      dependencies.dispatcher.poke(bot.botId);
      return { accepted: true, inboxId: row.inbox_id };
    },
  };
}

export type ImConversationRouter = ReturnType<typeof createImConversationRouter>;
