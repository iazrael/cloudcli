# IM 消息合并与阶段感知打断

> 状态：实施中 · 基准：f6b5a525a / 2026-12-29

## 目标

解决微信、Slack 等 IM 私聊连发消息时「超过 2s 就拆成多轮」「排队消息串行跑 N 轮」「刚发出去补充一句却不能打断旧思考」的问题，同时避免强杀正在改文件/跑命令的回合。

已确认的产品默认值：
1. **打断策略**：阶段感知打断（未进入工具/审批/进度/出件阶段可自动打断；已进入则排队合并）。
2. **微信短防抖**：`WeixinBatchInbox` 的 `debounceMs` 从 SDK 默认 `2000ms` 调至 `3000ms`（`maxWaitMs` 显式保持 `8000ms`）。

**非目标**：
- 不做跨用户、跨会话、跨 `config_version` 或混入斜杠命令的消息合并。
- 不做引擎级 mid-turn steering（无需 abort 的运行中插话）；注：核对代码发现 `ProviderRuntimeGateway` 已声明 `steer` 方法，但各家引擎实际支持与 IM 语义适配尚未验证，留待后续单独评估。
- 不改变 `/stop`、`/new`、`/clear`、`/btw`、`/compact` 和 Skill 透传的既有语义与权限边界。
- 不改前端界面与 `auth.db` 表结构。

## 现状（已核实）

- **微信短防抖**：`server/modules/im-channels/im-weixin-transport.service.ts` 构造 `WeixinBatchInbox` 时未传 `debounceMs`/`maxWaitMs`，使用 `@azrael/chat-adapter-weixin` 默认值 `debounceMs = 2000`、`maxWaitMs = 8000`、`maxMessages = 10`（`dist/index.js`）。
- **Slack 等平台无入口防抖**：`server/modules/im-channels/im-connection-manager.service.ts` 的 `onDirectMessage` / `onNewMention` 收到事件即写入 `im_inbox`。
- **公共调度层无合批、无自动打断**：
  - `im-database.service.ts` 当前 `im_schema_migrations` 为 `v4`；`claimNextQueuedInboxForBot` 每次只 `LIMIT 1` 取一条。
  - `im-dispatcher.service.ts` 调 `runDetachedChatTurn` 写死 `interruptActiveRun: false`；`executeSingleInbox` 持有按 `botId` 的单飞租约（`botsRuntime.runRegistry.tryAcquire`），单纯把该参数改 `true` 无法打断正在执行的 IM 回合。
  - `im-dispatcher.service.ts` 终态判定只要 `turnResult.terminalStatus === 'interrupted'` 就发 `当前回合已中止。` 通知。
  - 微信媒体读取仅取单行 `claimed.source_message_ts` 对应的 `conn:<connectionId>:wx-in` 快照；`purgeRetentionData` 通过 `im_inbox.status NOT IN ('completed','failed','cancelled')` 保护附件快照不被回收。
- **网关中止入口**：`server/modules/websocket/services/chat-websocket.service.ts` 的 `abortDetachedChatTurn` 支持按 `expectedRunId` 核验并安全中止，但目前写死 `reason: 'client_abort'`；`chat-run-registry.service.ts` 的 `RunOutcomeReason` 已包含 `'superseded'`。

**未知项（实施前需实测核实）**：各家引擎（Claude / Codex / ZCode / OpenCode / Antigravity）在 `abort` 时，是否已经把本轮 user message 写入 provider session transcript。这直接决定被自动打断后的下一轮是「只发新补充」还是「重发合并文本」。

## 方案

采用三层配合：**短防抖（兜底连敲回车）→ 队列合批（零额外延迟）→ 阶段感知打断（思考期及时接话）**。

```mermaid
flowchart TD
    A[IM 新消息入站] --> B{是否指令 / 命令}
    B -->|是| C[保持屏障语义, 立即入队/执行, 不参与合并]
    B -->|否| D[短防抖 3s / 上限 8s]
    D --> E[写入 im_inbox]
    E --> F{当前会话有无运行中 IM 回合?}
    F -->|无| G[到期后 claim 连续排队普通消息合并派发]
    F -->|有| H{旧回合阶段?}
    H -->|engine_launched=0 或未产生工具/审批/进度/出件| I{冷却与打断次数未超限?}
    I -->|是| J[abortDetachedChatTurn reason=superseded<br/>静默跳过中止通知, 释放后与排队消息接续]
    I -->|否| K[留在队列等本轮结束合并]
    H -->|已调工具/等待审批/已发进度或工具出件| K
```

### 1. 第一层：入口短防抖

- **微信**：在 `im-weixin-transport.service.ts` 构造 `WeixinBatchInbox` 时显式传入 `debounceMs: 3000, maxWaitMs: 8000`（`maxMessages` 保持默认 `10`）。
- **Slack 等无平台批量收件器的连接**：在 `im_inbox` 上引入 `dispatch_after`（Unix ms，默认 `0`）。入站普通消息时：
  - 若同会话已有尚未领取（`status = 'queued'`）且满足合并条件（同用户、同 `config_version`、非命令）的队尾消息：新消息 `dispatch_after = Math.min(firstCreatedAt + 8000, now + 3000)`，并顺延队尾同组待发消息的 `dispatch_after`（不超过首条 `+ 8000`）。
  - 若无待发消息且会话空闲：设置 `dispatch_after = now + 3000`。
  - 若会话当前已有运行中回合且不触发打断：`dispatch_after = 0`（等当前轮结束立刻合并，不额外干等 3s）。
  - 命令（`allow_slash_passthrough = 1` 或 L1 控制命令）不受防抖影响：同时把同会话此前排队的普通消息 `dispatch_after` 清零（屏障语义），保证先发文本先执行。
- `im-dispatcher` 的 `inboxSweepTimer` 现为 `3000ms` 轮询；为避免额外多等一个完整周期，对 `dispatch_after > now` 的行挂一个轻量 `setTimeout` 到点 `poke(botId)`（`unref()`，模块 `stop()` 时清理）。

### 2. 第二层：队列合批

新增 `claimNextQueuedInboxBatchForBot(botId)` 替代单条 `claimNextQueuedInboxForBot`（保留原方法兼容旧测试或同步更新）：

1. 按 `created_at ASC, rowid ASC` 找到该 `botId` 第一条可派发（`status IN ('received', 'queued')` 且 `dispatch_after <= now`）的队头行 `lead`。
2. 若 `lead.coalesce_barrier !== 0`（命令独立成批 `1` 或同步控制命令封口前文队尾 `2`；已与 `allow_slash_passthrough` 解耦）：按屏障语义独立领取，不合并。
3. 否则，继续扫描同一 `connection_id + canonical_thread_key` 下后续连续排队行：
   - 必须同时满足：`status IN ('received', 'queued')`、`principal_user_id === lead.principal_user_id`、`config_version_at_accept === lead.config_version_at_accept`、`allow_slash_passthrough === 0`、`expires_at > now`。
   - 遇到命令、不同用户、配置代次变更或过期行即停止向后吞并（过期行在独立流程按原逻辑取消，不静默丢弃）。
   - 单批上限：`maxMessages = 10`；合并文本超限（如 `16000` 字符）则停止继续吞并，余下留给下一批。
4. 在同一事务内：
   - `lead` 置 `status = 'dispatching'`，`attempt_count += 1`。
   - 被并入的子行置 `status = 'merged'`、`merged_into_inbox_id = lead.inbox_id`。
   - 合并正文：按时间顺序用 `\n` 拼接各条非空 `prompt_text`，并按 `attachment_count` 重排 `[图片/文件 N]` 占位序号。
   - 附件加载经平台驱动 `loadInboundAttachments` 读取平台中立的 `conn:<connectionId>:in-media` 快照，不再直接读 `wx-in`。
5. **附件合并**：
   - `im-dispatcher` 读取 `[lead.source_message_ts, ...mergedSourceKeys]` 中所有命中的 `conn:<connectionId>:wx-in` 快照，按消息顺序合并 `attachments` 数组。
   - 超过现有单轮附件数量/大小上限时，按顺序截取并记录告警，不因单批超限直接崩溃。
6. **保留期与 GC**：
   - `purgeRetentionData` 清理 `wx-in` 快照时，除检查主行未终态外，还检查 `status = 'merged'` 且其 `merged_into_inbox_id` 对应主行尚未进入 `completed / failed / cancelled` 的记录，避免主回合执行中或重试时附件被误删。
   - 7/30 天脱敏和删除语句将 `'merged'` 与 `'superseded'` 视为终态（仅当主行已终态时清理 `merged` 行正文）。

### 3. 第三层：阶段感知打断

在 `im-dispatcher.service.ts` 维护进程内活跃回合状态表 `activeTurns: Map<string, ActiveImTurn>`（key 为 `connectionId + ':' + canonicalThreadKey`）：

```ts
type ActiveImTurn = {
  inboxId: string;
  botId: string;
  sessionId: string;
  runId: string | null;
  principalUserId: number;
  configVersion: number;
  engineLaunched: boolean;
  coalesceBarrier: number;
  hasEnteredExecution: boolean;
  startedAt: number;
  supersededCount: number;
  queuedNoticeSent: boolean;
  abortInFlight: boolean;
};
```

当 `conversationRouter` 将一条普通消息（`allow_slash_passthrough === 0`）写入 `im_inbox` 后，调用 `dispatcher.onPlainMessageAccepted(row)`：

1. 查找该会话对应的 `activeTurn`。不存在则正常 `poke(botId)`。
2. 核对归属与权限：`activeTurn.botId === row.bot_id`、`activeTurn.principalUserId === row.principal_user_id`、`activeTurn.configVersion === row.config_version_at_accept`。任一不满足则不打断，只排队。
3. 核对阶段：
   - **尚未调引擎（`!engineLaunched`）**：标记该行等待被取消/合并（或直接取消并把其 `prompt_text` 视同前序排队项；最稳妥是只在 `onBeforeEngineLaunch` 里拦截，若发现同会话已有更新的普通消息且允许打断，返回 `{ allowed: false }` 并将旧行回退为 `queued` 与新行合并）。
   - **已进入执行阶段（`hasEnteredExecution === true`）**：不自动打断。保持新消息在队列中，并在满足条件时（每回合最多一次，避免刷屏）发送一条轻量提示：`已收到补充，当前操作完成后一起处理。`（微信/Slack 走正常授权复核后入 `im_outbox`，失败只记日志不影响主流程）。
   - **处于思考/纯文本阶段（`engineLaunched && !hasEnteredExecution`）**：
     - 冷却与上限护栏：`Date.now() - activeTurn.startedAt >= 1000`（不足则延后到满 1s 再复核）且 `activeTurn.supersededCount < 3` 且 `!activeTurn.abortInFlight`。
     - 标记 `abortInFlight = true` 并记录 `supersededInboxIds.add(activeTurn.inboxId)`，将 `supersededCount + 1` 传递给接续回合。
     - 调用 `abortDetachedChatTurn({ sessionId, expectedRunId: runId, reason: 'superseded' })`。
     - 只有 `abortResult.aborted === true` 时才保持静默跳过通知；若返回 `run_id_mismatch`（网页端接管）或 `no_active_run`，立即从 `supersededInboxIds` 移除，不误杀也不吞正常终态。
4. **旧回合收尾处理**：
   - `executeSingleInbox` 收到 `turnResult.terminalStatus === 'interrupted'` 且 `inboxId` 在 `supersededInboxIds` 中时：
     - 不发 `当前回合已中止。` 通知。
     - 将该 `im_inbox` 行标记为 `status = 'superseded'`（`error_code = 'SUPERSEDED_BY_NEW_MESSAGE'`）。
     - Slack 端若已发出流式预览 `previewMessageTs`，尝试将其更新为 `_（收到新补充，正在重新思考…）_`；编辑失败仅记日志。
     - 释放租约后由既有 `runRegistry.onReleased` 立即唤醒 `drainBot`，拉取排队的新补充（以及同时期其他排队消息）起下一轮。
5. **上下文去重与未落盘回队契约（五家引擎已全部核实并落地）**：
   - 五家引擎在 `engine_launched = 1` 后均存在一段启动/排队期窗口（Claude CLI 冷启动与 MCP 建连、Codex `thread/queue/delete` 撤回或建连期中止、ZCode `waitForSessionMcpReady` 期间跳过 `sendUserMessage`、OpenCode `eventStream.connected()` 前中止、Antigravity `session/prompt` 前或未写库前 `session/cancel`），此时 `abort()` 返回 `true` 但用户消息与附件尚未写入持久化 transcript。
   - 各 Provider 统一通过网关保留回调 `onUserInputPersisted` 上报确定性落盘状态，且 `dispatchRun` 硬校验 `sessions.provider_session_id` 已绑定后输出 `turnResult.userInputPersisted`：
     - **`userInputPersisted === true`**：旧正文与附件已保存在引擎会话历史中，旧行置 `status = 'superseded'`，下一轮**只发新补充正文与附件**，避免上下文重复。
     - **`userInputPersisted === false`**：旧正文与附件未落盘，`im-dispatcher` 调 `requeueSupersededInbox` 将旧行无损退回 `queued`（重置 `engine_launched = 0, run_id = NULL`，若因批次长度上限不可与后文合并则自动置 `coalesce_barrier = 2` 防重复打断），下一轮自动与排队新补充合并正文、重排附件序号并回滚 `bots-runtime` 未持久化的首轮热快照与记忆去重键。

## 数据库变更（`im.db` schema `v5` → `v7`）

- `v5`（`b520a1de1`）：新增 `dispatch_after`、`merged_into_inbox_id`、`merged_source_keys_json`。
- `v6`（`c3f21cf10`）：新增 `coalesce_barrier`（`0` 普通 / `1` 命令独立成批 / `2` 同步控制命令封口前文队尾），将合批屏障与 `allow_slash_passthrough` 解耦。
- `v7`（`c3f21cf10`）：新增 `attachment_count` 支持占位序号重排；将历史 `conn:*:wx-in` 迁移为平台中立的 `conn:*:in-media`，删除遗留 `conn:*:wx-pending*`；`im_inbox` 新增跨平台无说明文件挂起状态 `awaiting_instruction`。
- 运行中自动打断额外要求 `activeTurn.coalesceBarrier === 0`。

在 `im-database.service.ts` 增加 `v5` 迁移，全部为向后兼容的新增列（旧行自动取默认值）：

```sql
ALTER TABLE im_inbox ADD COLUMN dispatch_after INTEGER NOT NULL DEFAULT 0;
ALTER TABLE im_inbox ADD COLUMN merged_into_inbox_id TEXT;
ALTER TABLE im_inbox ADD COLUMN merged_source_keys_json TEXT;
```

索引：
- 现有 `idx_im_inbox_bot_queue (bot_id, status, created_at)` 保持不变（`status IN ('received', 'queued')` 数据量极小，过滤 `dispatch_after` 足够快）。

## 涉及文件与最小改动

| 文件 | 改动要点 |
| :--- | :--- |
| `server/modules/websocket/services/chat-websocket.service.ts` | `abortDetachedChatTurn` 增加可选 `reason?: 'client_abort' | 'superseded'`，默认 `'client_abort'` |
| `server/modules/im-channels/im-weixin-transport.service.ts` | `WeixinBatchInbox` 显式传入 `debounceMs: 3000, maxWaitMs: 8000` |
| `server/modules/im-channels/im-database.service.ts` | `v5` 迁移；`insertInboxIdempotent` 支持 `dispatchAfter` 与同组队尾顺延；新增 `claimNextQueuedInboxBatchForBot`、`clearPendingDispatchAfterBeforeCommand`；`markInboxTerminal` 支持 `'superseded'`；`purgeRetentionData` 兼容 `'merged'`/`'superseded'` 与 `wx-in` 引用保护；`recoverAfterRestart` 仅重排 `received/queued` |
| `server/modules/im-channels/im-conversation-router.service.ts` | 普通消息入队按平台设置防抖参数并调用 `dispatcher.onPlainMessageAccepted`；命令入队前清零同会话待发 `dispatch_after` |
| `server/modules/im-channels/im-dispatcher.service.ts` | 维护 `activeTurns`、`supersededInboxIds` 和 `dispatchAfterTimers`；改用批量领取与多条 `wx-in` 附件合并；实现阶段感知打断、防风暴护栏、静默跳过 `superseded` 通知及排队补充轻提示 |
| `server/modules/im-channels/tests/*.test.ts` | 新增单测与集成测试（见下节） |
| `docs/core/bots.md` | 实现落地并归档本设计时同步现状 |

## 风险与回滚

- **风险 1：打断导致引擎重复或丢失旧消息内容**。缓解：实施前先核实五家引擎 abort 后的 transcript 落盘行为，默认只对 `engine_launched = 0` 回拼旧文。
- **风险 2：连续快发触发多次重启风暴**。缓解：1s 冷却 + 连续最多自动打断 3 次 + 3s 短防抖。
- **风险 3：并发竞争误杀网页端/定时任务 run**。缓解：严格走 `abortDetachedChatTurn({ sessionId, expectedRunId })`，核验 `principal_user_id`、`config_version` 与 `bot_id`。
- **风险 4：`max_queue_depth` 误拒正常连发**。调整评估：暂保留现有按待处理行数计数（默认 `5`），合并完成后即腾出额度；若真机体感易触发再单独调大或改为按组计数。
- **回滚**：`v5` 新增列全部带默认值且兼容旧查询。回退代码前先让队列排空，已进入 `merged`/`superseded` 的历史行不会影响旧版本启动，旧版本仍可正常运行。

## 进度与缺口

- [x] 设计定稿
- [x] 实施代码与自动化测试（`im-database` v5→v7 迁移与合批屏障、`im-weixin-transport` 3000ms 防抖、`im-conversation-router` 与 `im-dispatcher` 阶段感知打断、`abortDetachedChatTurn` `superseded` 传播、`in-media` 与 `awaiting_instruction` 跨平台收口）
- [x] 评估是否改用既有 `ProviderRuntimeGateway.steer` 实现无中断插话：**已核实不可作为通用方案**——仅 `claude` 与 `codex` 实现了 `steer()`（且均只在下一工具调用边界读取、Codex `steer` 不支持附件，纯文本回合无法及时打断思考），维持基于 `abortDetachedChatTurn` 的阶段感知打断。
- [x] 核实五家引擎 `abort` 后 user message 落盘边界并落地确定性 `userInputPersisted` 契约：已逐一核对 Claude / Codex / ZCode / OpenCode / Antigravity 源码与竞态窗口，补齐启动期中止拦截、`onUserInputPersisted` 落盘确认、`requeueSupersededInbox` 未落盘无损回队合批与 `bots-runtime` 首轮热快照回滚。
- [ ] 真机微信/Slack 验收后归档至 `docs/archive/`（仓库目前仅见离线端到端测试记录，尚未见微信扫码/Slack 真机验收记录）

## 验证计划

1. **微信防抖参数**：单测断言 `WeixinBatchInbox` 构造参数为 `debounceMs: 3000, maxWaitMs: 8000`。
2. **Slack 防抖与命令屏障**：两句普通消息间隔 1.5s 入队应合为 1 批；第 3 句为 `/status` 或 `/compact` 时不合并进普通文本且立即解除前文等待。
3. **队列合批**：Bot 忙碌期间连发 3 条普通消息 → 释放后一次领取并合并为 1 轮，子行状态为 `merged`，微信多条附件按序合并；中间夹杂 `/compact`、跨用户或过期行时正确断开。
4. **阶段感知打断**：
   - 未调引擎（`engine_launched = 0`）来新消息 → 回退合并，不丢旧文。
   - 思考期（`engine_launched = 1` 且未产生工具/审批/进度/出件）来新消息 → 调用 `abortDetachedChatTurn`（`reason: 'superseded'`），不发 `当前回合已中止。`，紧接着启动新回合。
   - 已发出 `tool_use` 或进入 `permission_request` 时来新消息 → 不打断，只排队并发送一次轻量提示。
   - `run_id_mismatch` 或网页端 run → 绝不打断。
   - 冷却（<1s）与超次（>=3）→ 不再自动打断，改为排队合并。
5. **GC 与恢复**：`merged` 子行的 `wx-in` 附件在主行完成前不被 `purgeRetentionData` 误删；主行终态后正常按保留期清理。
6. **回归**：跑通 `server/modules/im-channels/tests/*.test.ts` 与 `server/modules/websocket/tests/chat-websocket.service.test.ts`、`npm run typecheck`、`npm run lint:server`。
