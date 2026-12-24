# Bot 接入 IM 方案（Vercel Chat SDK · Slack 优先）

> 状态：设计待评审（阶段 0 / 阶段 1 待实施）
> 关联：Issue #87
> 基准：c124b72c / 2026-12-24

## 目标

为 CloudCLI 中已创建的项目专属 Bot（具备独立工作区、人设、分层记忆与受管 MCP 工具能力的 Agent）提供自托管的 IM 对话入口：

1. **复用单一 Agent 内核，仅引入 IM 协议适配层**：采用 Vercel Chat SDK（`vercel/chat`：`chat` + `@chat-adapter/slack`）承接平台长连接、事件标准化、线程回复/编辑与平台限流处理；不引入第二套 Agent 运行时、第二份对话转录或第二套记忆系统。
2. **Web / Desktop 与 IM 同源会话观察**：用户在 Slack 私聊已授权的 Bot（或在受控频道 `@Bot`）即可触发真实的 CloudCLI Bot Session，连续追问稳定命中同一会话，且可在 CloudCLI 页面实时观察同一 `runId` 的流式输出、工具调用与权限审批。
3. **存储物理隔离与故障域隔离**：新增独立的 `im.db` 存放 IM 连接、身份映射、收件箱、投递队列与 SDK 状态，零侵入 `auth.db`；单个 IM 连接断网或 `im.db` 异常时仅降级停用 IM 通道，不阻塞主进程启动、网页手动聊天与定时任务调度。
4. **严格的远程信任与权限边界**：默认拒绝一切未显式绑定的外部账号；IM 触发回合强制执行远程权限上限钳制，绝不因网页端曾开启高权限而隐式提权，也不反向污染覆盖网页端已保存的会话权限档位。

**非目标**：

- 不强制依赖公网 Webhook、Vercel 云服务、Redis/Postgres 或独立网关进程，保持当前 Node/Express + SQLite + PM2/Electron 单机自托管部署形态；
- 不将 IM 消息简单包装为一次性定时任务，也不将一个 Bot 强行压扁为全局唯一 Session；
- V1 不开放由 IM 直接选择 `bypassPermissions`、不开放 IM 卡片一键放行高危工具审批（首期审批统一回跳已鉴权的 CloudCLI 页面），也不向 Agent 注入可往任意频道主动广播消息的开放工具。

## 范围

### 分阶段交付边界

- **阶段 0：供应链准入与独立最小 PoC（不改业务代码）**
  - 锁定 `chat` 与 `@chat-adapter/slack >= 4.33.0`（规避早期版本丢弃 `retry_num > 0` 重投事件问题），按 `AGENTS.md` 外部安全门完成安装脚本、锁文件摘要、出网域名与零遥测核查；
  - 用独立测试 Slack App（Socket Mode）在常驻 Node 进程中实测长连接建连、主动断线 Listener 释放、Socket Mode ACK 时序、`post + edit` 节流限流以及 `HTTPS_PROXY` 代理环境穿透能力。
- **阶段 1（V1 核心交付）：Slack 单工作区私聊（DM）闭环**
  - 连接拓扑收敛为 **`1 个 IM Connection = 1 个 Slack App 安装身份（Socket Mode）= 1 个目标 Bot`**（同一 Bot 可挂载多个不同连接，会话按 `connection_id` 严格隔离；首期禁止同一 Slack App 安装身份绑定多个 Bot）；
  - 落地独立 `im.db`、本地 `0600` 凭据文件与 `env:` 引用、显式管理员身份绑定、DM 会话映射、持久 `im_inbox` / `im_outbox`、Bot 单飞排队、`/stop` 中断、流式节流预览 + 终态分段可靠投递、审批提示回跳 CloudCLI 以及 Bot 设置页 IM 管理面板。
- **阶段 1.5：受控群聊扩展**
  - 仅限管理员显式确认过信任边界的专属群聊工作区 Bot 开启（私人工作区 Bot 默认禁止群聊）；同时校验频道白名单 + 发送者白名单，仅响应明确 `@Bot` 或已绑定线程追问，按群 `thread_ts` 独立建 Session。
- **阶段 2：多模态与多平台增强（另行立项）**
  - 限额附件安全下载与类型校验、一次性签名 Nonce 平台卡片审批、飞书长连接适配器（`@larksuite/vercel-chat-adapter`）与 Teams/Telegram 接入。

### 代码与文档触及范围

- **新增后端模块**：`server/modules/im-channels/`（遵循 `$backend-module-standards`，仅经 `index.ts` 暴露模块装配入口）。
- **既有后端最小正交衔接**：
  - `server/shared/types.ts`：扩展 `BotRunSource` 与跨模块 IM 共享类型；
  - `server/modules/bots/bots-runtime.service.ts`：支持 `'im'` 运行来源（复用交互态 L0 快照/自动联想/空闲巩固，同时强制钳制远程权限上限），抽取共享的 `createVerifiedBotSession`；
  - `server/modules/websocket/services/{chat-websocket.service.ts,chat-run-registry.service.ts,chat-session-writer.service.ts}`：为 `runDetachedChatTurn` 补充进程内 `onRunCreated` 与 `onOutboundEvent` 观察回调，且在 `botRunSource === 'im'` 时跳过回写 `sessions.permission_mode`；
  - `server/index.ts`：挂载 `/api/im-channels` 受保护路由，串联 Bot / Project / Session 失效生命周期钩子与启停清理。
- **前端模块**：`src/modules/bots/`（Bot 设置中的 IM 连接配置、连通性测试、身份绑定管理、异常与待核对记录面板）及对应 `src/modules/i18n/locales/` 翻译。
- **核心架构活文档（代码落地阶段同步更新）**：`docs/core/overview.md`、`docs/core/chat.md`、`docs/core/providers.md`（若触及 `server/shared/types.ts`）、`docs/core/frontend.md`（若触及 `src/shared/`）。

## 方案

### 1. 架构分层与模块边界

```mermaid
flowchart LR
  Slack[Slack Socket Mode] <--> Adapter["@chat-adapter/slack + Chat"]
  Future[后续飞书 / Teams / Telegram] -.-> Adapter
  Adapter <--> ConnMgr[im-connection-manager.service.ts]
  ConnMgr --> Router[im-conversation-router.service.ts]
  Router --> ImDB[(im.db)]
  Router --> Dispatcher[im-dispatcher.service.ts]
  Dispatcher <--> ImDB
  Dispatcher --> Gateway["runDetachedChatTurn (websocket barrel)"]
  Gateway --> BotsRT["botsRuntime.prepareSessionTurn (bots barrel)"]
  BotsRT --> AuthDB[(auth.db)]
  Gateway --> RunReg[chatRunRegistry / ChatSessionWriter]
  RunReg -- "onRunCreated / onOutboundEvent" --> Dispatcher
  Dispatcher --> Outbox[Outbox Worker]
  Outbox --> ConnMgr
```

| 能力域 | 权威归属 | 边界约束 |
| :--- | :--- | :--- |
| 平台 Socket 建连、事件解包、原生格式转换、线程发送/编辑、平台限流头解析 | `chat` + `@chat-adapter/slack` | 封装在 `im-connection-manager.service.ts` 内，业务层不散落 Slack 专有字段判断 |
| 连接启停、凭据隔离、外部身份授权、会话映射、收发幂等队列、重启对账 | `server/modules/im-channels/` + `im.db` | 不复制第二份 Bot / Project / Session 实体，不建立第二份聊天转录 |
| Session 创建、Bot 单飞互斥、人设/记忆注入、引擎调用、工具审批与转录归档 | 既有 `websocket` + `bots` + `providers` + `auth.db` | IM 统一走 `runDetachedChatTurn` 共享网关，不绕过 `prepareSessionTurn`、不直接调 Provider Runtime，也不借道 `/api/agent` |

#### `server/modules/im-channels/` 文件组织（遵循 `$backend-module-standards`）

全部采用 TypeScript，不创建模块局部 `types.ts` / `interfaces.ts` / `utils.ts`（单文件私有类型就近声明，多处复用类型放入 `server/shared/types.ts`）：

- `index.ts`：模块唯一公共出口，导出 `createImChannelsModule(...)`。
- `im-database.service.ts`：管理 `im.db` 连接单例、路径跟随、独立 `im_schema_migrations`、WAL 与 `busy_timeout = 5000`、损坏 Fail-Closed 保护及关闭回调。
- `im-credentials.service.ts`：读写 `~/.cloudcli/im-credentials.json`（强制目录 `0700`、文件 `0600`）与 `env:VAR_NAME` 只读环境变量引用，对外仅输出掩码摘要。
- `im-state-adapter.service.ts`：基于 `im.db` 的 `im_sdk_state` 表实现 Chat SDK `StateAdapter` 薄适配器（承载 SDK 线程订阅与短期锁，不承担业务可靠队列职责）。
- `im-connection-manager.service.ts`：按 `connectionId` 独立持有 `Chat` + `SlackAdapter` 实例，管理启动恢复、运行时热启停、连通性自检（`auth.test`）、断线退避重连及销毁时 Listener 清理。
- `im-conversation-router.service.ts`：执行连接/工作区/用户/频道白名单校验、过滤 Bot 自身回显与编辑/删除系统事件、计算 `canonical_thread_key`、协调受管 Bot Session 绑定与失效校验。
- `im-dispatcher.service.ts`：负责 `im_inbox` 异步领取、Bot 单飞排队等待、`/stop` 中断校验、流式事件聚合节流、审批提示入队、重启崩溃对账及 `im_outbox` 退避投递。
- `im-channels.routes.ts`：薄 Express 路由（挂载于 `/api/im-channels`，由 `authenticateToken` + `parseAuthenticatedBody` 保护），仅做请求参数解析校验与结果格式化。
- `tests/*.test.ts`：模块内单元与集成测试套件。

### 2. 与现网 `main` 代码的四处正交衔接改造

#### 2.1 新增 `BotRunSource = 'im'`：保留交互对话语义，同时强制远程权限钳制且不回写会话权限

核对现网 `bots-runtime.service.ts` 与 `chat-websocket.service.ts` 存在两处关键边界：
- `prepareSessionTurn` 中 `input.source === 'interactive'` 分支走 `resolveInteractivePermissionMode`，允许直接采用 `bypassPermissions`；非 `interactive` 分支走 `buildDetachedWakeupPrompt` 定时唤醒模板且不触发交互后的 `autoConsolidator.scheduleIdleConsolidation`。
- `chat-websocket.service.ts` 在每次起跑时都会执行 `sessionsDb.setSessionPermissionMode(sessionId, permissionMode)`；若同一 Session 在网页端被用户设为高权限，IM 回合钳制降级后会把数据库中的会话权限一并覆写降级。

改造约定：
1. 将 `BotRunSource` 扩充为 `'interactive' | 'scheduled' | 'callback' | 'im'`（`botRunSource` 已位于 `CLIENT_RESERVED_RUNTIME_OPTIONS`，外部客户端无法伪造）。
2. 在 `botsRuntime.prepareSessionTurn` 中将 `'im'` 归入**受限远程交互态**：
   - **对话与记忆同交互态**：同样启用 `bot_l0_snapshot` 首轮冻结、首轮未命名会话标题派生、`buildInteractiveFirstTurnCommand` / `buildInteractiveAutoRecallCommand` 记忆召回，以及回合释放时的空闲/压缩自动巩固（`scheduleIdleConsolidation` / `triggerImmediate(..., 'compact')`）；但禁止由 IM 输入的 `/` 前缀触发本地 CLI 斜杠命令透传（除 IM 模块自身拦截的 `/stop` 外，其余均作为普通用户文本或明确拒绝）。
   - **权限取交集钳制**：有效权限取 `minRank(connection.remotePermissionMode, bot.permissionMode)` 并与 `providerCapabilitiesService.getProviderCapabilities(provider).permissionModes` 对齐；V1 连接级 `remotePermissionMode` 仅允许 `'default' | 'acceptEdits'`（默认 `'default'`），从根源封死经 IM 触发 `bypassPermissions`。
3. 在 `chat-websocket.service.ts` 中，当 `extraRuntimeOptions.botRunSource === 'im'` 时，钳制后的 `permissionMode` 仅作用于本轮 `runtimeOptions` 与 `clampedBotToolsSettings`，**不调用 `sessionsDb.setSessionPermissionMode`**。

#### 2.2 为 `runDetachedChatTurn` 补充进程内 `onRunCreated` 与 `onOutboundEvent` 回调

现网 `runDetachedChatTurn` 传入 `ws = null` 且仅在整轮结束后返回 `{ started, busy, error }`，`chatRunRegistry.attachConnection` 则面向 WebSocket 客户端。为避免伪造假 WebSocket 对象，在网关内部增加两条纯进程内观察回调（同步列入 `CLIENT_RESERVED_RUNTIME_OPTIONS`）：

- `onRunCreated?: (info: { runId: string; appSessionId: string }) => void`：在 `chatRunRegistry.startRun` 分配 `runId` 后、调用引擎 `runtime.run` 前同步触发，供 `im_inbox` 持久化 `run_id` 与 `/stop` 精确映射。
- `onOutboundEvent?: (message: NormalizedMessage) => void`：在 `ChatSessionWriter.send` 完成 `enforceNormalizedMessageContract`、剥离 `[CloudCLI Bot Context]` 信封并经 `decorateOutboundEvent` 编号后同步回调，与网页实时流严格同源同序。

#### 2.3 抽取共享的受管 Bot Session 原子创建入口

将 `bots-runtime.service.ts` 中 `scheduledJobBotHook.createBoundBotSession` 的核心创建与回滚围栏抽取为 `botsRuntime.createVerifiedBotSession(input)` 并通过 `BotsRuntime` 暴露：
- 创建前调用 `verifyBotActiveForRun(botId)` 校验 Bot 处于 `active` 且所属 Project 未归档、未处于强制删除中；
- 执行 `createAppSession` + `bindCreatedBotSession` 后，立即回查 `sessionsDb.getSessionById(createdSessionId)` 确认 `verified.bot_id === bot.botId`；
- 任一步骤抛错时立即 `sessionsDb.deleteSessionById(createdSessionId)` 清理残余，确保任何故障都不会留下未绑定 `bot_id` 的普通可执行会话。

#### 2.4 组合根生命周期钩子多播串联（`server/index.ts`）

在 `server/index.ts` 将单槽钩子串联分发至 `botsRuntime` 与 `imChannelsModule`：
- `setBotDeactivationHook` / `setProjectDeleteLifecycleHook`：Bot 归档/删除或项目归档/强制删除时，IM 模块立即停用关联连接、取消尚未进入引擎的 `im_inbox` 消息、将关联 `im_conversations` 标记为 `invalidated` 并取消待发 `im_outbox`。
- `setSessionInvalidationHook`：当会话被 `archived` 或 `deleted` 时，将对应 `im_conversations` 标记为 `invalidated`（后续新消息将安全新建受管 Bot Session，绝不向已删/已归档会话续写，也不静默降级为普通会话）；当会话在网页端执行 `/clear`（`reason === 'cleared'`）时保留 `im_conversations` 映射，延续清空后的同一 `sessionId`。

### 3. `im.db` 存储架构与跨库一致性

#### 3.1 路径派生、测试防误连与损坏隔离

- **路径派生**：跟随 `getDatabasePath()`：
  - 若 `isInMemoryDatabasePath(getDatabasePath())` 为 `true`（单测与内存沙箱），`im.db` 自动使用独立内存库 `:memory:`，并经 `onConnectionClosed` 注册同步释放钩子，测试间零状态串扰；
  - 文件模式下默认位于 `path.join(path.dirname(getDatabasePath()), 'im.db')`（支持 `IM_DATABASE_PATH` 覆盖），开启 `journal_mode = WAL` 与 `busy_timeout = 5000`。
- **测试与冒烟环境防误连**：当 `NODE_ENV === 'test'`、`CLOUDCLI_DISABLE_IM === '1'` 或处于 `smoke:dev` 时，禁止自动拉起外部 Socket Mode 网络连接。
- **损坏 Fail-Closed 保护**：若磁盘已存在 `im.db` 文件但无法打开、权限不足或迁移失败，IM 模块进入 `disabled_error` 告警态并拒绝启动任何连接，**严禁静默删库重建空库**（防止幂等去重表丢失导致平台重投消息被重复执行）；此时 `auth.db`、Web UI、Bot 手动会话与定时任务照常工作。

#### 3.2 核心表结构（全部位于 `im.db`）

```sql
-- 1. IM 连接表：同一平台安装身份全局唯一绑定单一连接与单一 Bot
CREATE TABLE im_connections (
  connection_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,                      -- V1: 'slack'
  display_name TEXT NOT NULL,
  external_installation_id TEXT NOT NULL,      -- Slack: "{team_id}:{app_id}"
  workspace_id TEXT NOT NULL,                  -- Slack team_id (T...)
  bot_id TEXT NOT NULL,                        -- 逻辑引用 auth.db bots.bot_id
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'disconnected', -- unconfigured | connecting | connected | error | disabled
  last_error TEXT,
  credential_ref TEXT NOT NULL,                -- 本地 0600 凭据条目 ID 或 "env:VAR_PREFIX"
  credential_mask TEXT NOT NULL,               -- 脱敏掩码摘要，禁止存明文
  group_mode TEXT NOT NULL DEFAULT 'disabled', -- V1: 'disabled'；阶段 1.5: 'allowlist_mention'
  allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]',
  remote_permission_mode TEXT NOT NULL DEFAULT 'default', -- 'default' | 'acceptEdits'
  approval_timeout_ms INTEGER NOT NULL DEFAULT 600000,    -- 默认 10 分钟未响应自动拒绝并释放单飞锁
  max_queue_depth INTEGER NOT NULL DEFAULT 5,
  inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000,           -- 排队超 15 分钟过期取消
  config_version INTEGER NOT NULL DEFAULT 1,              -- 每次改权限/解绑/停用自增，供起跑前复核
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (platform, external_installation_id)
);

-- 2. 身份授权映射表：仅认平台稳定 user_id，默认拒绝未绑定账号
CREATE TABLE im_identity_bindings (
  binding_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  external_user_id TEXT NOT NULL,              -- Slack user_id (U...)
  principal_user_id INTEGER NOT NULL,          -- 逻辑引用 auth.db users.id
  scope TEXT NOT NULL DEFAULT 'dm_only',       -- 'dm_only' | 'dm_and_allowlisted_channels'
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, workspace_id, external_user_id)
);

-- 3. 会话映射表：DM 连续复用，群线程按 root thread_ts 独立隔离
CREATE TABLE im_conversations (
  conversation_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL,             -- 'dm' | 'channel_thread'
  canonical_thread_key TEXT NOT NULL,          -- DM: "dm:{workspaceId}:{channelId}:{userId}"；群: "th:{workspaceId}:{channelId}:{rootThreadTs}"
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL,                    -- 逻辑引用 auth.db sessions.session_id
  status TEXT NOT NULL DEFAULT 'active',       -- 'active' | 'invalidated' | 'needs_reconciliation'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, canonical_thread_key)
);

-- 4. 持久收件箱表：幂等去重、FIFO 排队与崩溃边界追踪
CREATE TABLE im_inbox (
  inbox_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,               -- "{platform}:{workspaceId}:{eventId_or_channel_msgTs}"
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  reply_thread_ts TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  principal_user_id INTEGER NOT NULL,
  canonical_thread_key TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  prompt_text TEXT,                            -- 终态保留期后定期清空正文，仅保留幂等键与状态元数据
  status TEXT NOT NULL,                        -- received | queued | dispatching | running | completed | failed | cancelled | needs_reconciliation
  config_version_at_accept INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  engine_launched INTEGER NOT NULL DEFAULT 0,  -- 0: 尚未进引擎；1: onBeforeEngineLaunch 已触发，禁止自动重跑
  error_code TEXT,
  error_message TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX idx_im_inbox_bot_queue ON im_inbox (bot_id, status, created_at);

-- 5. 持久投递队列表：与 Agent 运行解耦，承载分段回复与 429 退避重发
CREATE TABLE im_outbox (
  outbox_id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  run_id TEXT,
  segment_key TEXT NOT NULL,                   -- "approval:{reqId}" | "final:0" | "final:1" | "terminal_notice"
  channel_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  target_message_ts TEXT,
  content_markdown TEXT NOT NULL,
  status TEXT NOT NULL,                        -- pending | sending | sent | failed_permanent | cancelled
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (inbox_id, segment_key)
);
CREATE INDEX idx_im_outbox_pending ON im_outbox (status, next_retry_at);

-- 6. Chat SDK 薄状态表：仅存线程订阅与短期锁
CREATE TABLE im_sdk_state (
  namespace TEXT NOT NULL,
  state_key TEXT NOT NULL,
  state_value TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, state_key)
);
```

#### 3.3 跨库一致性与保留期清理策略

- **无跨库外键、四道实时核验**：在「消息接纳入库 → Dispatcher 领取 → `onBeforeEngineLaunch` 启动前 → Outbox 投递前」四个检查点实时查询核心 `botsService` / `sessionsDb` / `usersDb` 以及 `im_connections.config_version`，确保连接停用、用户解绑或 Bot 归档在竞争窗口内均 Fail-Closed 中止。
- **跨库建会话防孤儿**：两库同处本机同步 SQLite；Dispatcher 为新 `canonical_thread_key` 创建受管 Bot Session 后立即在 `im.db` 写入 `UNIQUE(connection_id, canonical_thread_key)` 映射；若唯一键冲突或写入异常，立即在 `catch` 分支调用 `sessionsDb.deleteSessionById` 销毁新建会话（销毁仍失败则记结构化告警日志并置 `needs_reconciliation`）。
- **独立数据保留期**：定时任务定期将已终态超过 7 天的 `im_inbox.prompt_text` 与已送达 `im_outbox.content_markdown` 置空脱敏，同时保留 `idempotency_key` 至少 30 天以覆盖重投窗口；**清理逻辑严格限定在 `im.db` 表内，禁止级联删除 `auth.db` 会话或 `.bot/` 记忆**。

### 4. 消息收发管线、流式节流与重启对账

```mermaid
sequenceDiagram
    participant U as Slack 授权用户
    participant SDK as Chat SDK (Socket Mode)
    participant In as Inbound Handler
    participant DB as im.db
    participant Disp as IM Dispatcher
    participant RT as runDetachedChatTurn + BotsRuntime

    U->>SDK: 发送私聊消息 (或 /stop)
    SDK->>In: 规范化事件回调
    In->>In: 过滤 Bot 回显/系统事件 + 校验连接与身份白名单
    In->>DB: INSERT OR IGNORE im_inbox (唯一幂等键)
    In-->>SDK: 毫秒级返回 (完成协议 ACK) + 异步添加处理中回执
    Disp->>DB: 按 bot_id 单飞领取最早 queued 记录
    Disp->>RT: 二次核验通过后解析/创建受管 BotSession 并启动 (botRunSource='im')
    RT-->>Disp: onRunCreated(runId) -> 写回 im_inbox.run_id
    RT-->>Disp: onOutboundEvent(text / permission_request / complete)
    Disp-->>SDK: 运行中每 1500ms 节流 edit 预览 (Best-Effort)
    Disp->>DB: 终态/审批卡写入 im_outbox 持久分段
    Disp->>SDK: Outbox Worker 遵循 429 Retry-After 投递至原线程
```

1. **Inbound「快入库、异步跑」硬约束**：
   - Chat SDK 默认 `concurrency` 策略及线程锁不适合包裹长耗时代码任务；Inbound Handler **只做协议过滤、白名单校验与 `im_inbox` 同步落库即刻返回**，绝不在回调内 `await` Agent 运行。
   - 若阶段 0 实测发现 `@chat-adapter/slack` 在 Handler 执行前已提前发送 Socket Mode WebSocket ACK，则在适配器入口挂载薄拦截确保同步 `im_inbox` 落盘处于最前；如 SDK 封装层存在极窄进程崩溃窗口，在文档与运维状态中如实标注，不虚构跨系统“恰好一次”。
2. **控制指令与排队体验**：
   - `/stop`：校验发送者 `principal_user_id`、当前 `connection_id` 与该会话活跃 `im_inbox` 记录一致后，直接调用 `providerRuntimeService.abort(provider, sessionId)` 中断当前 IM 发起的运行（并同步将同会话尚未起跑的排队消息标记取消，或按明确提示反馈）。
   - **忙时排队不抢断**：`interruptActiveRun: false`；若同一 Bot 正忙于网页端对话、定时任务或前一条 IM 消息，`im_inbox` 保持 `queued` 有序等待；超出 `max_queue_depth` 或等待超过 `inbox_ttl_ms` 时明确向原线程回复未执行原因。
3. **跨引擎正文提取与敏感信息隔离**：
   - 严格沿用 `chat-session-writer.service.ts` 现网 `rememberSessionReplyPreview` 同款过滤谓词：`outbound.kind === 'text' && outbound.role === 'assistant' && !outbound.parentToolUseId && !outbound.isCompactSummary && hasVisibleText(outbound.content)`；
   - 按稳定行 `outbound.id` 维护本轮有序段落字典（流式同 `id` 覆盖更新，工具调用前后的不同 `id` 分段用双换行拼接），不暴露 `thinking`、工具原始入参/返回、系统 Prompt、内部绝对路径或凭据；
   - 运行中采用 `1500ms` 节流对线程内单条状态消息做 Best-Effort `edit` 预览；收到终态后按 Slack 安全块长度（约 `3500` 字符，优先按 Markdown 代码围栏与换行切分）写入 `im_outbox` 可靠送达；即使 IM 发送失败，也绝不反向中止已在运行的 Agent 任务，重试仅重发 `im_outbox` 文本而不重新触发 Agent。
   - 网页端对同一 Session 主动发起的异地追问默认不反向广播至 Slack，仅将该 IM 请求自身对应的 `runId` 回复投递回原线程。
4. **审批闭环（V1）**：
   - 监听到 `outbound.kind === 'permission_request'` 时，向 `im_outbox` 写入去重键 `approval:{requestId}` 的提示消息（含工具名与超时分钟数）；若服务端显式配置了可信 `CLOUDCLI_PUBLIC_URL` 则附带无 Token 的标准前端会话入口，否则仅提示打开 CloudCLI 审批；
   - 传入 `unattendedApprovalTimeoutMs: connection.approval_timeout_ms`，超时未审批自动拒绝并释放 Bot 单飞锁，向原线程发送明确终态提示。
5. **崩溃与重启对账矩阵**：
   - `received / queued`（`engine_launched = 0`）：未超 `expires_at` 继续派发，已超时转 `cancelled` 并告知未执行；
   - `dispatching`（`engine_launched = 0`）：尚未进引擎，安全退回 `queued`；
   - `dispatching / running`（`engine_launched = 1`）：进程重启后引擎接管结果未知，**严禁自动重跑有副作用的 Prompt**，统一置为 `needs_reconciliation`，向原线程发送一次运行中断提示并在管理界面暴露人工核对入口；
   - `completed / failed`：仅恢复 `im_outbox` 中未完成分段的投递。

### 5. 凭据安全与前端交互设计

- **固定单一凭据存储方案**：V1 不设计多套抽象后端，直接采用 `~/.cloudcli/im-credentials.json`（权限强制 `0600`，跟随数据根目录派生以隔离测试环境）存储 `botToken`（`xoxb-...`）与 `appToken`（`xapp-...`），并支持只读 `env:SLACK_BOT_TOKEN` / `env:SLACK_APP_TOKEN` 引用；`im.db`、REST API 响应、前端状态、日志以及工作区 `.bot/` 均不出现明文 Token。
- **前端 Bot 设置面板（`src/modules/bots/`）**：
  - 在 Bot 编辑弹窗/设置面板新增 **「IM 连接」** 页签：支持配置 Slack 连接显示名、Workspace ID、Token 录入/更新、远程权限上限（`default` / `acceptEdits`）、审批超时与队列上限；
  - 提供 **「测试连接」**（后端调用 Slack `auth.test` 校验安装工作区与 Bot 身份）、**「启用 / 停用连接」**（明确提示仅开关 IM 入口，不影响网页聊天与定时任务）、显式 **「授权 Slack 用户 ID 白名单」** 增删列表，以及收件/投递异常与 `needs_reconciliation` 记录的查看与确认归档操作。

## 验证

### 阶段 0 PoC 验证项

- 在独立测试脚本中验证 `chat` + `@chat-adapter/slack` 在 Node ESM 与打包产物下的加载、Socket Mode 建连、断线重连与 `disconnect()` 后无残留 EventEmitter / WebSocket 句柄；
- 实测存在/不存在 `HTTPS_PROXY` 时的 Socket Mode WebSocket 与 Web API 连通性；
- 实测重复事件（`retry_num > 0`）、Socket Mode ACK 先后顺序以及高频 `edit` 触发 429 时的 `Retry-After` 表现。

### 阶段 1 必过验收测试（单元 + 集成 + 真机 Slack App）

1. **端到端同源会话**：已绑定 Slack 用户发起 DM 触发真实 Bot 运行，连续追问复用同一 `sessionId`，CloudCLI Web UI 实时看到同一 `runId` 流式过程与历史；不同连接/线程严格隔离。
2. **默认拒绝与高并发幂等**：未绑定用户、非白名单频道、Bot 自身回显、`message_changed`/`message_deleted` 事件均不触发 Agent；同一事件重放 100 次仅产生 1 条 `im_inbox` 执行回合；并发首条消息不产生重复 `im_conversations` 或孤儿 Session。
3. **三路单飞协同**：Web 手动发送、定时任务与 IM 消息同时竞争同一 Bot 时严格遵循单飞锁，IM 消息有序排队不抢断、不丢消息；不同 Bot 之间并行互不阻塞。
4. **权限钳制与不污染验证**：先在 Web 将该 Session 切至 `bypassPermissions`，再从 IM 追问同一 Session，断言当轮实际以远程钳制档位（`default` 或 `acceptEdits`）运行，且回合结束后 `sessions.permission_mode` 仍保持 Web 原值；覆盖审批通过、拒绝、超时自动拒绝，以及领取后/启动前撤销连接或归档 Bot 的竞争拦截。
5. **四点故障注入与重启对账**：分别在「入库后未派发」「建 Session 后映射落库失败」「`onBeforeEngineLaunch` 置位后崩溃」「运行完成但 Outbox 未发出时断网/429」注入故障，验证恢复后零副作用重跑、`needs_reconciliation` 可查可核对、Outbox 恢复后准确补发。
6. **双库隔离与损坏降级**：验证 `im.db` 初始化/迁移/保留期清理不触碰 `auth.db`；模拟 `im.db` 文件损坏或锁死时，IM 模块明确报错停用，主站 Web、Bot 与定时任务全部正常可用。
7. **全量工程门禁**：新增 `server/modules/im-channels/tests/*.test.ts` 与前端组件单测，跑通真实测试 Slack App 端到端回归，并确保 `npm test`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build` 全绿。

## 风险

1. **代理与多网络客户端不一致风险**：`@chat-adapter/slack` 底层同时涉及 `@slack/socket-mode`（`ws`）、`@slack/web-api` 与原生 `fetch`；若宿主机配置了 `HTTPS_PROXY`，不同传输层对环境变量代理的读取行为可能不一致。缓解：在阶段 0 专项实测代理穿透，必要时统一注入 `undici` / `HttpsProxyAgent` 代理配置。
2. **Socket Mode 协议 ACK 与落库之间的极窄崩溃窗口**：若第三方 SDK 在调用业务回调前已向 Slack 发送帧级 ACK，极端断电可能导致单条消息未被重投。缓解：Inbound 回调坚持零异步前置阻塞、第一时间同步写 SQLite WAL；阶段 0 核清 SDK 源码实际 ACK 时序，必要时采用薄 SocketMode Receiver 前置落库后再转交 SDK 标准化。
3. **跨引擎输出形态差异导致的回复拼接噪音**：Claude、Codex、ZCode、Antigravity 在多轮工具调用之间产出的中间说明文本粒度不同。缓解：统一收口到 `ChatSessionWriter` 已标准化的主时间线可见助手行（排除子代理 `parentToolUseId` 与压缩摘要 `isCompactSummary`），并在四套引擎的测试夹具上逐一回归多段文本聚合效果。
4. **运行时热启停的句柄泄漏风险**：用户在 UI 反复修改凭据或开关连接时，若旧 Socket Mode 客户端未彻底关闭，会导致同一 App Token 收到重复分片事件。缓解：`im-connection-manager` 对同一 `connectionId` 的启停操作加串行异步锁，确保旧实例 `shutdown/disconnect` 彻底完成后再启动新实例，并用 `im_inbox` 唯一幂等键兜底防重。
